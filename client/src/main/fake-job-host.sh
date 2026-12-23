#!/bin/bash
# Copyright 2026 JesseFather
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# ==============================================================================
#  fake-job-host.sh —— 假站点里的替身宿主
# ==============================================================================
#
# 它是什么：`cluster/run.sbatch` 里"起服务进程、走控制连接"那一截在客户端的
#    复刻。真站点上，插件的作业侧是被安装器织进作业模板的一大段 shell，
#    跑在计算节点上；测试后端里没有 Slurm、没有计算节点，只有这台开发机 ——
#    于是这里放一个宿主，让那份 `job/start.sh` 片段照样真的跑起来。
#
# 它不是作业模板的第二份实现，而这条界线是承重的。它只复刻契约里
#    承诺给插件的那几条（`docs/CONTRACT.md` §5.1–§5.5）：
#
#      · 分派：函数名 = `<动词>_<短名>`（短名里的 `-` 写作 `_`）
#      · 宿主给的变量（§5.2）与四个函数（§5.3）
#      · 作业向控制器申请服务端口，按槽位接收位置参数调用 `start_<短名>`
#      · 服务进程必须继承宿主的 stdout/stderr（§5.5 的 `svc_stream_ok`）
#      · `wait "$SVC_PID"` —— 服务没了，作业就结束
#
#    资源、分区、排队、ACL、心跳文件、日志保留期、Slurm 查询 —— 那些是站点自己
#    的账，与插件的代码无关，假站点继续用 JS 演（见 backend-fake.js）。
#    控制连接的控制器也住在假后端里，是一条本机 TLS 监听；作业侧这一段只走
#    与真站点同一套协议（引导信息 → hello → 端口申请 → 登记）。
#    这里多写一行，就多一行将来会与 run.sbatch 漂开的东西。
#
# 调用方式：`bash fake-job-host.sh <插件片段路径>`，其余全部走环境变量，
#   而且用的就是真宿主那一套名字（`SLURMATE_*` / `SLURM_JOB_ID` /
#   `SLURMD_NODENAME` / `MY_UID` / `MY_USER`）。
#   片段路径走 `$1` 而不是再造一个 `SLURMATE_FAKE_*`：宿主给插件的名字只有
#     契约里那些，多一个都是假的接口。
#
# 需要 bash，而且这不只是个实现细节：`job/start.sh` 是被 `source` 进来的
#    片段，两个样例都用到了 `[[ ]]`、`local`、关联数组（`PLUGIN_SESSION_FIELDS`）
#    —— 那些是 bash 的，`sh` 跑不了。真宿主的 shebang 也是 `#!/bin/bash`。
#    Windows 上没有 bash，作业侧就起不来，而那必须是一句说得清的话，
#    不是一次静默失败（见 fake-job.js 里那句报错）。
#    控制连接辅助进程要 python3 —— 与真宿主同一条，没有时以 30 结束。

set -uo pipefail

ENTRY="${1:-}"
if [[ -z "$ENTRY" || ! -r "$ENTRY" ]]; then
    printf '替身宿主：读取这个插件的作业侧片段失败（%s）\n' "${ENTRY:-（空）}" >&2
    exit 30
fi

# 契约里的硬断言：缺一个，作业当场死（与 run.sbatch 第 0 节同一批名字）。
_missing=""
for _v in SLURMATE_SESSION_ID SLURMATE_JOB_BOOTSTRAP SLURMATE_SERVICE_KIND \
          SLURMATE_AUTH_MODE SLURMATE_SESS_DIR SLURMATE_LOG_DIR; do
    [[ -n "${!_v:-}" ]] || _missing="$_missing $_v"
done
if [[ -n "$_missing" ]]; then
    printf '替身宿主：作业环境缺了这几个变量：%s\n' "${_missing# }" >&2
    exit 21
fi
# 引导信息只给控制连接辅助进程：先落到私有临时文件，再从环境里清掉。
_job_boot="$SLURMATE_JOB_BOOTSTRAP"
unset SLURMATE_JOB_BOOTSTRAP

JOB_ID="${SLURM_JOB_ID:-${JOB_ID:-0}}"
NODE="${SLURMD_NODENAME:-localhost}"
MY_UID="${MY_UID:-$(id -u 2>/dev/null || echo 0)}"
MY_USER="${MY_USER:-$(id -un 2>/dev/null || echo unknown)}"
NODE_IP="127.0.0.1"
STARTED_AT="$(date +%s)"

# 节点本地的临时落点：唯一官方的临时文件落点，收尾时删掉（与真宿主同一条：
# 那里的东西登录节点看不见，所以删它不会动到作业日志一个字）。
# 它不是日志的落点 —— 日志走下面那两条流。
LOCAL_LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/slurmate-XXXXXX" 2>/dev/null || true)"
if [[ -n "$LOCAL_LOG_DIR" ]]; then
    chmod 700 "$LOCAL_LOG_DIR" 2>/dev/null || true
fi
BOOT_FILE="$LOCAL_LOG_DIR/bootstrap"
if [[ -n "$LOCAL_LOG_DIR" ]]; then
    ( umask 077; printf '%s' "$_job_boot" >| "$BOOT_FILE" ) 2>/dev/null || true
fi
unset _job_boot

# 服务的 pid / 端口。名字是通用的（`SVC_` 而不是某个插件的前缀）—— 心跳的存活门、
# 收尾时的杀进程、最后那个 `wait`，这三处都是插件无关的。
# `SVC_PID` 由插件的 `start_*` 写：这是本契约里最脆弱的一条（§5.4）。
SVC_PID=""
SVC_PORT=""
SVC_PORTS=()
AUTH_MODE="${SLURMATE_AUTH_MODE:-none}"
AUTH_PASSWORD=""
SESSION_STATE_WRITTEN=0
SESSION_PARTITION="${SLURM_JOB_PARTITION:-${SLURMATE_PARTITION:-}}"
JOBCTL_HELPER_PID=""

# 插件往会话文件里加的字段。值由宿主统一转义 —— 让每个插件自己拼 JSON 片段
# 就等于把转义责任推给每一个插件，而转义写错的下场是整份会话文件解析不了。
declare -A PLUGIN_SESSION_FIELDS=()

SESS_FILE="${SLURMATE_SESS_DIR}/job-${JOB_ID}.json"
OUT_LOG="${SLURMATE_LOG_DIR}/slurm-${JOB_ID}.out"
ERR_LOG="${SLURMATE_LOG_DIR}/slurm-${JOB_ID}.err"

# 家目录也要在：真作业里它一定存在，而插件的 `start_*` 会往里写东西
# （两个样例都写）。它由假站点指到沙盒里一处，见 backend-fake.js。
[[ -n "${HOME:-}" ]] && mkdir -p "$HOME" 2>/dev/null || true
mkdir -p "$SLURMATE_SESS_DIR" "$SLURMATE_LOG_DIR" 2>/dev/null || true
chmod 700 "$SLURMATE_SESS_DIR" "$SLURMATE_LOG_DIR" 2>/dev/null || true

# ─── 1. 日志：只有一处，就是这两条流 ────────────────────────────────────
#
# `exec` 这一句是实时性的前提：宿主自己写的每一行、以及服务进程写的每一行，
#    都在产生的那一刻落到这两个文件上。右栏那一栏读的就是它们（`op_job_log`），
#    于是"作业起不来了，为什么"在跑着的时候就看得见，而不是等它结束。
#
# `>>` 开出来的是 O_APPEND，与真宿主那一句逐字同形（那边另一半是 Slurm 的
#   `--open-mode=append`）。
if ! { : >> "$OUT_LOG"; } 2>/dev/null || ! { : >> "$ERR_LOG"; } 2>/dev/null; then
    printf '替身宿主：作业日志打不开：%s，这个目录存在吗、可写吗？\n' \
        "$SLURMATE_LOG_DIR" >&2
    exit 21
fi
exec 1>>"$OUT_LOG" 2>>"$ERR_LOG"

log() {
    printf '%s [slurmate/%s] %s\n' "$(date -Is)" "$JOB_ID" "$*"
}

# 出事的那几行走 stderr（，`.err`）。不是把 `log` 加个前缀：那样两份文件里都会
# 混着同一种行，"打开 `.err` 就能看到全部问题"这条性质就没了。
log_err() {
    printf '%s [slurmate/%s] %s\n' "$(date -Is)" "$JOB_ID" "$*" >&2
}

write_atomic() {
    local dst="$1" content="$2" tmp
    tmp="$(dirname "$dst")/.tmp.$$.$RANDOM"
    printf '%s' "$content" > "$tmp" 2>/dev/null || { rm -f "$tmp"; return 1; }
    mv -f "$tmp" "$dst" 2>/dev/null || { rm -f "$tmp"; return 1; }
    return 0
}

json_escape() {
    printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\t/\\t/g'
}

# 写会话文件。$1=state  $2=exit_code（数字或 null）
#
# 这是作业侧的状态记录与插件字段。控制器不再读它：端口、口令与主机公钥经
#    控制连接登记进假站点的会话表。字段名与 `run.sbatch` 的 `write_session`
#    逐字相同 —— 那边是跨语言契约，这里少一个字段的症状是"记录与真站点对不上"。
write_session() {
    local state="$1" ec="$2"
    local extra="" k
    if (( ${#PLUGIN_SESSION_FIELDS[@]} > 0 )); then
        for k in "${!PLUGIN_SESSION_FIELDS[@]}"; do
            extra="${extra},\"$(json_escape "$k")\":\"$(json_escape "${PLUGIN_SESSION_FIELDS[$k]}")\""
        done
    fi
    local body
    body="$(printf '{"schema":1,"session_id":"%s","job_id":%s,"uid":%s,"user":"%s","partition":"%s","node":"%s","node_ip":"%s","service_port":%s,"tunnel_target":"%s:%s","state":"%s","job_started_at":%s,"written_at":%s,"job_hb_at":%s,"service_kind":"%s","service_pid":%s,"auth_mode":"%s","auth_password":"%s","slurm_restart_number":%s,"exit_code":%s%s}\n' \
        "$(json_escape "$SLURMATE_SESSION_ID")" "$JOB_ID" "$MY_UID" "$(json_escape "$MY_USER")" \
        "$(json_escape "$SESSION_PARTITION")" "$(json_escape "$NODE")" "$NODE_IP" \
        "${SVC_PORT:-0}" "$NODE_IP" "${SVC_PORT:-0}" "$state" "$STARTED_AT" \
        "$(date +%s)" "$(date +%s)" \
        "$(json_escape "$SLURMATE_SERVICE_KIND")" "${SVC_PID:-0}" \
        "$AUTH_MODE" "$(json_escape "$AUTH_PASSWORD")" \
        "${SLURM_RESTART_NUMBER:-0}" "$ec" "$extra")"
    write_atomic "$SESS_FILE" "$body"
}

# ─── 2. 服务进程的输出必须还在作业自己的那条流上 ────────────────────────────
#
# 这一条是"插件想把输出藏起来也藏不成"那个要求的落点，与真宿主那一份
#    （run.sbatch 的 `svc_stream_ok`）同一个判据：`/proc/<pid>/fd/N` 与宿主
#    自己的 `fd/N` 是不是同一个对象。
#
# 判据不是去扫插件的源码：扫 shell 扫不干净（变量、`exec 3>`、命令替换、函数的
#   间接调用，写法无穷无尽），而内核里那张 fd 表骗不过去。
#
# 读不到就不判（进程已经没了、或这台机器没有 /proc）—— 判不了的时候拦住一个
#   合法的插件，比漏掉一个违规的插件更糟。返回 0 = 通过，非 0 = 那个 fd 号。
svc_stream_ok() {
    local pid="$1" n a b
    for n in 1 2; do
        a="$(readlink "/proc/$pid/fd/$n" 2>/dev/null || true)"
        b="$(readlink "/proc/$$/fd/$n" 2>/dev/null || true)"
        [[ -z "$a" || -z "$b" ]] && continue
        [[ "$a" == "$b" ]] && continue
        printf '%s' "$n"
        return 1
    done
    return 0
}

# ─── 3. 分派 ────────────────────────────────────────────────────────────────
#
# 函数名 = `<动词>_<短名>`，短名里的 `-` 写作 `_`。未定义 → 返回 3：
# 「没有这个钩子」与「钩子失败了」必须分开，合并的话一个没有预检的插件会被当成
# 预检失败而被拒。
plugin_call() {
    local fn="${1}_${SLURMATE_SERVICE_KIND//-/_}"; shift
    declare -F "$fn" >/dev/null 2>&1 || return 3
    "$fn" "$@"
}

host_start_service() { plugin_call start "$@"; }

plugin_service_port_count() {
    local out rc
    out="$(plugin_call service_ports 2>/dev/null)"
    rc=$?
    if (( rc == 3 )); then
        printf '1'
        return 0
    fi
    if (( rc != 0 )); then
        return 1
    fi
    out="${out//[[:space:]]/}"
    [[ "$out" =~ ^[0-9]+$ ]] || return 1
    (( out >= 1 )) || return 1
    printf '%s' "$out"
}

gen_password() {
    local n="$1" pw=""
    (( n >= 4 && n <= 64 )) || n=12
    if [[ -r /dev/urandom ]]; then
        pw="$(head -c "$((n * 4))" /dev/urandom | base64 | tr -d '/+=\n' | head -c "$((n * 2))")"
    fi
    if [[ -z "$pw" ]] && command -v openssl >/dev/null 2>&1; then
        pw="$(openssl rand -hex "$n" 2>/dev/null | head -c "$((n * 2))")"
    fi
    printf '%s' "$pw"
}

# ─── 4. 控制连接辅助进程 ────────────────────────────────────────────────────
#
# 与 `run.sbatch` 的辅助进程同一份协议：引导信息里拿端点、CA 与每会话令牌，
# 走 TLS 握手、申报端口数、逐槽位申请与确认、启动失败换号、登记与保活。
# 引导信息不导出、不进命令行、不进日志与会话文件；插件与服务进程不继承它。
json_field_str() {
    local json="$1" key="$2"
    printf '%s' "$json" | sed -n 's/.*"'"$key"'":"\([^"]*\)".*/\1/p' | head -n 1
}

json_field_int() {
    local json="$1" key="$2"
    printf '%s' "$json" | sed -n 's/.*"'"$key"'":\([0-9][0-9]*\).*/\1/p' | head -n 1
}

json_is_ok() {
    [[ "$1" == *'"ok":true'* ]]
}

control_failure_exit() {
    local stage="$1" resp="$2" rc=28
    log_err "控制流程失败（stage=$stage）：$resp"
    case "$stage" in
        count) rc=24 ;;
        port) rc=22 ;;
        register) rc=29 ;;
        *) rc=28 ;;
    esac
    write_session "failed" "$rc" || true
    SESSION_STATE_WRITTEN=1
    exit "$rc"
}

ctl_start_helper() {
    local py
    py="$(command -v python3 2>/dev/null || true)"
    if [[ -z "$py" ]]; then
        log_err "计算节点上没有可执行的 python3，无法建立服务端口控制连接"
        write_session "failed" 30 || true
        exit 30
    fi
    if [[ -z "$LOCAL_LOG_DIR" || ! -d "$LOCAL_LOG_DIR" ]]; then
        log_err "无法创建作业本地临时目录，无法启动控制连接辅助进程"
        write_session "failed" 30 || true
        exit 30
    fi
    cat > "$LOCAL_LOG_DIR/jobctl.py" <<'PYCTL'
import base64
import json
import os
import socket
import ssl
import sys
import time


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False,
                                separators=(",", ":")) + "\n")
    sys.stdout.flush()


class Fatal(Exception):
    def __init__(self, stage, code, detail):
        Exception.__init__(self, detail)
        self.stage = stage
        self.code = code
        self.detail = detail


class Retry(Exception):
    def __init__(self, code, detail):
        Exception.__init__(self, detail)
        self.code = code
        self.detail = detail


class Superseded(Exception):
    pass


BOOT = os.environ.pop("SLURMATE_JOB_BOOTSTRAP", "")
try:
    payload = json.loads(base64.b64decode(BOOT).decode("utf-8"))
except Exception as exc:
    emit({"ok": False, "stage": "connect", "code": "bad_bootstrap",
          "detail": "引导信息解析失败: %s" % exc})
    sys.exit(0)

TOKEN = payload.get("token", "")
ENDPOINTS = payload.get("endpoints") or []
CA_PEM = payload.get("ca", "")
CONNECT_TIMEOUT = float(payload.get("connect_timeout", 10))
HANDSHAKE_TIMEOUT = float(payload.get("handshake_timeout", 10))
START_TIMEOUT = float(payload.get("start_timeout", 30))
PING_INTERVAL = float(payload.get("ping_interval", 30))
SESSION_ID = os.environ.get("SLURMATE_SESSION_ID", "")
JOB_ID = int(os.environ.get("SLURM_JOB_ID", "0") or 0)
RESTART = int(os.environ.get("SLURM_RESTART_NUMBER", "0") or 0)
NODE = os.environ.get("SLURMATE_JOB_NODE", "")
NODE_IP = os.environ.get("SLURMATE_JOB_NODE_IP", "")


class Client(object):
    def __init__(self):
        self.sock = None
        self.inbuf = b""
        self.next_id = 1
        self.deadline = time.monotonic() + START_TIMEOUT

    def remaining(self):
        return self.deadline - time.monotonic()

    def close(self):
        if self.sock is not None:
            try:
                self.sock.close()
            except OSError:
                pass
        self.sock = None
        self.inbuf = b""

    def _connect_tls(self, host, port):
        raw = socket.create_connection((host, int(port)),
                                       timeout=max(1.0, CONNECT_TIMEOUT))
        try:
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            ctx.check_hostname = True
            ctx.verify_mode = ssl.CERT_REQUIRED
            ctx.load_verify_locations(cadata=CA_PEM)
            raw.settimeout(max(1.0, HANDSHAKE_TIMEOUT))
            sock = ctx.wrap_socket(raw, server_hostname=host)
            sock.settimeout(None)
            return sock
        except Exception:
            try:
                raw.close()
            except OSError:
                pass
            raise

    def send(self, msg):
        data = (json.dumps(msg, ensure_ascii=False,
                           separators=(",", ":")) + "\n").encode("utf-8")
        self.sock.sendall(data)

    def read_msg(self, deadline):
        while True:
            if b"\n" in self.inbuf:
                line, self.inbuf = self.inbuf.split(b"\n", 1)
                line = line.strip()
                if not line:
                    continue
                return json.loads(line.decode("utf-8"))
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise socket.timeout("read timeout")
            self.sock.settimeout(rem)
            try:
                data = self.sock.recv(65536)
            except socket.timeout:
                raise
            except ssl.SSLError as exc:
                if "timed out" in str(exc).lower():
                    raise socket.timeout("read timeout")
                raise
            if not data:
                raise ConnectionError("connection closed")
            self.inbuf += data

    def request(self, msg, wait_timeout):
        rid = self.next_id
        self.next_id += 1
        body = dict(msg)
        body["id"] = rid
        self.send(body)
        deadline = time.monotonic() + max(1.0, wait_timeout)
        while True:
            resp = self.read_msg(deadline)
            rtype = resp.get("type")
            if rtype == "event":
                if resp.get("event") == "superseded":
                    raise Superseded()
                continue
            if rtype == "ping":
                self.send({"type": "pong", "id": resp.get("id")})
                continue
            if resp.get("id") == rid:
                return resp

    def connect(self):
        self.close()
        last = None
        for ep in ENDPOINTS:
            if not isinstance(ep, (list, tuple)) or len(ep) != 2:
                continue
            host, port = ep[0], ep[1]
            try:
                self.sock = self._connect_tls(host, port)
                self.inbuf = b""
                self.send({"type": "hello", "id": 0, "v": 1, "token": TOKEN,
                           "session_id": SESSION_ID, "job_id": JOB_ID,
                           "restart": RESTART, "node": NODE,
                           "node_ip": NODE_IP,
                           "caps": ["service_ports/1"]})
                resp = self.read_msg(time.monotonic() + HANDSHAKE_TIMEOUT)
                if resp.get("type") == "hello_ok":
                    self.next_id = 1
                    return ("ok", "", "")
                if resp.get("type") == "error":
                    code = resp.get("code", "internal")
                    detail = resp.get("detail", "")
                    self.close()
                    if code in ("internal", "unavailable"):
                        return ("retry", code, detail)
                    if code in ("bad_version", "auth_failed", "node_mismatch",
                                "job_not_running"):
                        return ("fatal", code, detail)
                    return ("retry", code, detail)
                self.close()
                return ("retry", "bad_response", "握手应答不合法")
            except (OSError, ssl.SSLError, socket.timeout, ValueError) as exc:
                self.close()
                last = (host, port, str(exc))
        detail = "没有可用端点"
        if last:
            detail = "端点 %s:%s 连接失败: %s" % last
        return ("fatal", "connect_failed", detail)

    def ensure(self):
        if self.sock is not None:
            return
        kind, code, detail = self.connect()
        if kind == "retry":
            raise Retry(code, detail)
        if kind == "fatal":
            raise Fatal("connect", code, detail)

    def error_result(self, resp, stage):
        code = resp.get("code", "internal")
        detail = resp.get("detail", "")
        if code in ("internal", "unavailable"):
            raise Retry(code, detail)
        if code == "lease_expired" and stage == "port":
            raise Retry(code, detail)
        if code in ("auth_failed", "bad_version"):
            raise Fatal("connect", code, detail)
        if code in ("job_not_running", "node_mismatch"):
            raise Fatal(stage, code, detail)
        return {"ok": False, "stage": stage, "code": code, "detail": detail}

    def port_free(self, port):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.bind(("0.0.0.0", int(port)))
        except OSError:
            return False
        finally:
            sock.close()
        return True

    def _wait_timeout(self):
        rem = self.remaining()
        if rem <= 0:
            raise socket.timeout("start deadline")
        return max(1.0, min(10.0, rem))

    def _confirm_grant(self, slot, port, attempt):
        while True:
            if self.remaining() <= 0:
                return {"ok": False, "stage": "port", "code": "timeout",
                        "detail": "启动时限已到"}
            if self.port_free(port):
                resp = self.request({"type": "port_result", "slot": int(slot),
                                     "port": int(port), "ok": True},
                                    self._wait_timeout())
                if resp.get("type") == "port_result_ok":
                    return {"ok": True, "port": int(port),
                            "attempt": int(attempt)}
                if resp.get("type") == "error":
                    return self.error_result(resp, "port")
                return {"ok": False, "stage": "port", "code": "bad_response",
                        "detail": "端口确认应答不合法"}
            resp = self.request({"type": "port_result", "slot": int(slot),
                                 "port": int(port), "ok": False,
                                 "reason": "busy"}, self._wait_timeout())
            if resp.get("type") == "port_grant":
                port = int(resp.get("port", 0))
                attempt = int(resp.get("attempt", 1))
                if not (1 <= port <= 65535):
                    return {"ok": False, "stage": "port",
                            "code": "bad_response", "detail": "端口号不合法"}
                continue
            if resp.get("type") == "port_failed":
                return {"ok": False, "stage": "port",
                        "code": resp.get("code", "no_port"),
                        "detail": resp.get("detail", "")}
            if resp.get("type") == "error":
                return self.error_result(resp, "port")
            return {"ok": False, "stage": "port", "code": "bad_response",
                    "detail": "被占报告应答不合法"}

    def _acquire_slot(self, slot):
        resp = self.request({"type": "port_acquire", "slot": int(slot)},
                            self._wait_timeout())
        if resp.get("type") == "port_grant":
            port = int(resp.get("port", 0))
            attempt = int(resp.get("attempt", 1))
            if not (1 <= port <= 65535):
                return {"ok": False, "stage": "port",
                        "code": "bad_response", "detail": "端口号不合法"}
            return self._confirm_grant(slot, port, attempt)
        if resp.get("type") == "port_failed":
            return {"ok": False, "stage": "port",
                    "code": resp.get("code", "no_port"),
                    "detail": resp.get("detail", "")}
        if resp.get("type") == "error":
            return self.error_result(resp, "port")
        return {"ok": False, "stage": "port",
                "code": "bad_response", "detail": "端口申请应答不合法"}

    def acquire_loop(self, count=1):
        while True:
            if self.remaining() <= 0:
                return {"ok": False, "stage": "port", "code": "timeout",
                        "detail": "启动时限已到"}
            try:
                self.ensure()
                resp = self.request({"type": "port_need", "count": int(count)},
                                    self._wait_timeout())
                if resp.get("type") == "error":
                    if resp.get("code") == "bad_count":
                        return {"ok": False, "stage": "count",
                                "code": "bad_count",
                                "detail": resp.get("detail", "")}
                    return self.error_result(resp, "port")
                if resp.get("type") != "port_need_ok":
                    return {"ok": False, "stage": "port",
                            "code": "bad_response", "detail": "端口申报应答不合法"}
                out = []
                for slot in range(int(count)):
                    got = self._acquire_slot(slot)
                    if not got.get("ok"):
                        return got
                    out.append({"slot": slot, "port": got["port"],
                                "attempt": got["attempt"]})
                return {"ok": True, "stage": "port", "ports": out,
                        "port": out[0]["port"], "attempt": out[0]["attempt"],
                        "port_list": ",".join(str(x["port"]) for x in out)}
            except Retry:
                self.close()
                time.sleep(0.5)
            except Fatal as exc:
                return {"ok": False, "stage": exc.stage, "code": exc.code,
                        "detail": exc.detail}
            except Superseded:
                self.close()
                return {"ok": False, "stage": "connect", "code": "superseded",
                        "detail": "连接被新连接顶替"}
            except (OSError, ssl.SSLError, socket.timeout, ValueError,
                    ConnectionError) as exc:
                self.close()
                if self.remaining() <= 0:
                    return {"ok": False, "stage": "port", "code": "timeout",
                            "detail": "启动时限已到: %s" % exc}
                time.sleep(0.5)

    def start_failed(self, ports):
        current = [int(p) for p in (ports or [])]
        count = len(current)
        if count < 1:
            return {"ok": False, "stage": "port", "code": "bad_request",
                    "detail": "缺少需要换号的端口"}
        done = {}
        while True:
            if self.remaining() <= 0:
                return {"ok": False, "stage": "port", "code": "timeout",
                        "detail": "启动时限已到"}
            try:
                self.ensure()
                need = self.request({"type": "port_need", "count": count},
                                    self._wait_timeout())
                if need.get("type") == "error":
                    if need.get("code") == "bad_count":
                        return {"ok": False, "stage": "count",
                                "code": "bad_count",
                                "detail": need.get("detail", "")}
                    return self.error_result(need, "port")
                if need.get("type") != "port_need_ok":
                    return {"ok": False, "stage": "port",
                            "code": "bad_response", "detail": "端口申报应答不合法"}
                for slot in range(count):
                    if slot in done:
                        continue
                    resp = self.request({"type": "port_result", "slot": slot,
                                         "port": int(current[slot]), "ok": False,
                                         "reason": "start_failed"},
                                        self._wait_timeout())
                    if resp.get("type") == "port_grant":
                        got = self._confirm_grant(
                            slot, int(resp.get("port", 0)),
                            int(resp.get("attempt", 1)))
                        if not got.get("ok"):
                            return got
                        current[slot] = got["port"]
                        done[slot] = {"slot": slot, "port": got["port"],
                                      "attempt": got["attempt"]}
                    elif resp.get("type") == "port_failed":
                        return {"ok": False, "stage": "port",
                                "code": resp.get("code", "no_port"),
                                "detail": resp.get("detail", "")}
                    elif resp.get("type") == "error":
                        return self.error_result(resp, "port")
                    else:
                        return {"ok": False, "stage": "port",
                                "code": "bad_response",
                                "detail": "启动失败报告应答不合法"}
                out = [done[i] for i in range(count)]
                return {"ok": True, "stage": "port", "ports": out,
                        "port": out[0]["port"], "attempt": out[0]["attempt"],
                        "port_list": ",".join(str(x["port"]) for x in out)}
            except Retry as exc:
                self.close()
                if exc.code == "lease_expired":
                    return self.acquire_loop(count)
                time.sleep(0.5)
            except Fatal as exc:
                return {"ok": False, "stage": exc.stage, "code": exc.code,
                        "detail": exc.detail}
            except Superseded:
                self.close()
                return {"ok": False, "stage": "connect", "code": "superseded",
                        "detail": "连接被新连接顶替"}
            except (OSError, ssl.SSLError, socket.timeout, ValueError,
                    ConnectionError):
                self.close()
                time.sleep(0.5)

    def register_req(self, data):
        raw = data.get("service_ports")
        ports = []
        if isinstance(raw, list):
            for i, item in enumerate(raw):
                if not isinstance(item, dict):
                    continue
                ports.append({
                    "slot": int(item.get("slot", i)),
                    "port": int(item.get("port", 0))})
        if not ports:
            ports = [{"slot": 0, "port": int(data.get("service_port", 0))}]
        req = {"type": "session_register",
               "node": data.get("node", ""),
               "node_ip": data.get("node_ip", ""),
               "partition": data.get("partition", ""),
               "service_ports": ports,
               "auth_mode": data.get("auth_mode", "none"),
               "service_pid": int(data.get("service_pid", 0)),
               "job_started_at": int(data.get("job_started_at", 0))}
        if data.get("auth_password"):
            req["auth_password"] = data.get("auth_password")
        if data.get("ssh_host_key"):
            req["ssh_host_key"] = data.get("ssh_host_key")
        return req

    def register(self, data):
        while True:
            if self.remaining() <= 0:
                return {"ok": False, "stage": "register", "code": "timeout",
                        "detail": "启动时限已到"}
            try:
                self.ensure()
                resp = self.request(self.register_req(data),
                                    self._wait_timeout())
                if resp.get("type") == "session_registered":
                    return {"ok": True}
                if resp.get("type") == "error":
                    return self.error_result(resp, "register")
                return {"ok": False, "stage": "register",
                        "code": "bad_response", "detail": "登记应答不合法"}
            except Retry:
                self.close()
                time.sleep(0.5)
            except Fatal as exc:
                return {"ok": False, "stage": exc.stage, "code": exc.code,
                        "detail": exc.detail}
            except Superseded:
                self.close()
                return {"ok": False, "stage": "connect",
                        "code": "superseded", "detail": "连接被新连接顶替"}
            except (OSError, ssl.SSLError, socket.timeout, ValueError,
                    ConnectionError):
                self.close()
                time.sleep(0.5)

    def keepalive(self, data):
        next_ping = time.monotonic() + PING_INTERVAL
        while True:
            try:
                if self.sock is None:
                    kind, code, detail = self.connect()
                    if kind != "ok":
                        if code in ("auth_failed", "bad_version",
                                    "node_mismatch", "job_not_running"):
                            return
                        time.sleep(min(5.0, 1.0))
                        continue
                    resp = self.request(self.register_req(data),
                                        HANDSHAKE_TIMEOUT)
                    if resp.get("type") == "error":
                        code = resp.get("code")
                        if code in ("auth_failed", "register_rejected",
                                    "job_not_running"):
                            return
                        self.close()
                        time.sleep(min(5.0, 1.0))
                        continue
                    if resp.get("type") != "session_registered":
                        self.close()
                        time.sleep(min(5.0, 1.0))
                        continue
                    next_ping = time.monotonic() + PING_INTERVAL
                now = time.monotonic()
                if now >= next_ping:
                    resp = self.request({"type": "ping"},
                                        max(1.0, min(PING_INTERVAL, 10.0)))
                    if resp.get("type") == "error":
                        code = resp.get("code")
                        if code in ("auth_failed", "bad_version",
                                    "job_not_running", "unknown_session"):
                            return
                        self.close()
                    next_ping = time.monotonic() + PING_INTERVAL
                else:
                    wait = min(next_ping - now, 10.0)
                    try:
                        msg = self.read_msg(
                            time.monotonic() + max(0.1, wait))
                    except socket.timeout:
                        continue
                    if msg.get("type") == "event" and \
                            msg.get("event") == "superseded":
                        return
                    if msg.get("type") == "ping":
                        self.send({"type": "pong", "id": msg.get("id")})
            except Superseded:
                return
            except (OSError, ssl.SSLError, socket.timeout, ValueError,
                    ConnectionError):
                self.close()
                time.sleep(min(5.0, 1.0))


def main():
    client = Client()
    while True:
        line = sys.stdin.readline()
        if not line:
            return
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception:
            emit({"ok": False, "stage": "connect", "code": "bad_request",
                  "detail": "辅助进程收到非法命令"})
            continue
        op = cmd.get("op")
        if op == "acquire":
            count = cmd.get("count", 1)
            if (not isinstance(count, int) or isinstance(count, bool)
                    or count < 1):
                emit({"ok": False, "stage": "count", "code": "bad_request",
                      "detail": "服务端口数量不合法"})
            else:
                emit(client.acquire_loop(count))
        elif op == "start_failed":
            ports = cmd.get("ports")
            if not isinstance(ports, list):
                ports = ([cmd.get("port")]
                         if cmd.get("port") is not None else [])
            emit(client.start_failed(ports))
        elif op == "register":
            res = client.register(cmd)
            emit(res)
            if res.get("ok"):
                client.keepalive(cmd)
                return
        else:
            emit({"ok": False, "stage": "connect", "code": "bad_request",
                  "detail": "不认识的命令"})


main()
PYCTL
    chmod 700 "$LOCAL_LOG_DIR/jobctl.py" 2>/dev/null || true
    local boot=""
    if [[ -r "$BOOT_FILE" ]]; then
        boot="$(cat "$BOOT_FILE" 2>/dev/null || true)"
    fi
    rm -f "$BOOT_FILE" 2>/dev/null || true
    if [[ -z "$boot" ]]; then
        log_err "引导信息丢失，无法启动控制连接辅助进程"
        write_session "failed" 28 || true
        SESSION_STATE_WRITTEN=1
        exit 28
    fi
    coproc SLURMATE_JOBCTL {
        SLURMATE_JOB_BOOTSTRAP="$boot" \
        SLURMATE_JOB_NODE="$NODE" \
        SLURMATE_JOB_NODE_IP="$NODE_IP" \
        exec "$py" -u "$LOCAL_LOG_DIR/jobctl.py"
    }
    JOBCTL_HELPER_PID="${SLURMATE_JOBCTL_PID:-}"
    unset boot
}

ctl_call() {
    local req="$1" resp="" t="${SLURMATE_JOB_START_TIMEOUT:-30}"
    (( t = t + 15 )) || t=45
    printf '%s\n' "$req" >&"${SLURMATE_JOBCTL[1]}" || return 1
    IFS= read -r -t "$t" resp <&"${SLURMATE_JOBCTL[0]}" || return 1
    printf '%s' "$resp"
}

verify_started_service() {
    local _bad
    if [[ -z "$SVC_PID" ]]; then
        log_err "插件报告启动成功，却没有写 \$SVC_PID。"
        log_err "  契约要求在 start_<短名> 成功时把服务进程的 pid 写进它"
        log_err "  （作业侧心跳的存活门、cleanup 与主流程最后的 wait"
        log_err "  三处都读它）。这个会话不会继续。"
        write_session "failed" 27 || true
        exit 27
    fi
    if ! _bad="$(svc_stream_ok "$SVC_PID")"; then
        log_err "服务进程的 fd ${_bad} 被重定向到了 $(readlink "/proc/$SVC_PID/fd/$_bad" 2>/dev/null || echo '?')，"
        log_err "  而作业自己的 fd ${_bad} 指向 $(readlink "/proc/$$/fd/$_bad" 2>/dev/null || echo '?')。"
        log_err "  契约要求 start_<短名> 起的服务继承宿主的 stdout/stderr，那两条流"
        log_err "  就是作业日志（.out / .err）。这个插件把服务的输出重定向到别处去了，"
        log_err "  于是作业日志里永远不会出现那个服务的输出。拒绝启动。"
        kill -TERM "$SVC_PID" 2>/dev/null || true
        sleep 1
        kill -0 "$SVC_PID" 2>/dev/null && kill -KILL "$SVC_PID" 2>/dev/null || true
        SVC_PID=""
        write_session "failed" 25 || true
        exit 25
    fi
    return 0
}

run_control_flow() {
    local resp stage port attempt reg hk n_ports port_list p joined pjson i
    n_ports="$(plugin_service_port_count)" || {
        log_err "无法取得服务端口数量：service_ports_<短名> 钩子必须输出一个正整数"
        write_session "failed" 24 || true
        exit 24
    }
    ctl_start_helper
    resp="$(ctl_call "{\"op\":\"acquire\",\"count\":$n_ports}")" || {
        log_err "控制连接辅助进程没有响应"
        write_session "failed" 28 || true
        exit 28
    }
    stage="$(json_field_str "$resp" stage)"
    if ! json_is_ok "$resp"; then
        control_failure_exit "${stage:-connect}" "$resp"
    fi
    port_list="$(json_field_str "$resp" port_list)"
    IFS=',' read -r -a SVC_PORTS <<< "$port_list"
    if (( ${#SVC_PORTS[@]} != n_ports )); then
        log_err "控制器返回的端口列表不合法：$resp"
        write_session "failed" 22 || true
        exit 22
    fi
    for p in "${SVC_PORTS[@]}"; do
        if ! [[ "$p" =~ ^[0-9]+$ ]] || (( p < 1 || p > 65535 )); then
            log_err "控制器返回的端口不合法：$resp"
            write_session "failed" 22 || true
            exit 22
        fi
    done
    SVC_PORT="${SVC_PORTS[0]}"
    attempt="$(json_field_int "$resp" attempt)"
    log "已获得服务端口 ${SVC_PORTS[*]}（第 ${attempt:-1} 次尝试）"
    while true; do
        if host_start_service "${SVC_PORTS[@]}"; then
            verify_started_service
            break
        fi
        log "插件在端口 ${SVC_PORTS[*]} 上启动失败，向控制器换号"
        joined="$(IFS=,; printf '%s' "${SVC_PORTS[*]}")"
        resp="$(ctl_call "{\"op\":\"start_failed\",\"ports\":[$joined]}")" || {
            log_err "控制连接辅助进程没有响应"
            write_session "failed" 28 || true
            exit 28
        }
        stage="$(json_field_str "$resp" stage)"
        if ! json_is_ok "$resp"; then
            control_failure_exit "${stage:-port}" "$resp"
        fi
        port_list="$(json_field_str "$resp" port_list)"
        IFS=',' read -r -a SVC_PORTS <<< "$port_list"
        if (( ${#SVC_PORTS[@]} != n_ports )); then
            log_err "控制器换号结果不合法：$resp"
            write_session "failed" 22 || true
            exit 22
        fi
        for p in "${SVC_PORTS[@]}"; do
            if ! [[ "$p" =~ ^[0-9]+$ ]] || (( p < 1 || p > 65535 )); then
                log_err "控制器换号结果不合法：$resp"
                write_session "failed" 22 || true
                exit 22
            fi
        done
        SVC_PORT="${SVC_PORTS[0]}"
        attempt="$(json_field_int "$resp" attempt)"
        log "改用服务端口 ${SVC_PORTS[*]}（第 ${attempt:-1} 次尝试）"
    done
    pjson=""
    i=0
    for p in "${SVC_PORTS[@]}"; do
        if [[ -n "$pjson" ]]; then
            pjson+=","
        fi
        pjson+="{\"slot\":$i,\"port\":$p}"
        i=$((i + 1))
    done
    hk="${PLUGIN_SESSION_FIELDS[ssh_host_key]:-}"
    reg="$(printf '{"op":"register","node":"%s","node_ip":"%s","partition":"%s","service_ports":[%s],"auth_mode":"%s","auth_password":"%s","ssh_host_key":"%s","service_pid":%s,"job_started_at":%s}' \
        "$(json_escape "$NODE")" "$(json_escape "$NODE_IP")" \
        "$(json_escape "$SESSION_PARTITION")" "$pjson" \
        "$(json_escape "$AUTH_MODE")" "$(json_escape "$AUTH_PASSWORD")" \
        "$(json_escape "$hk")" "$SVC_PID" "$STARTED_AT")"
    resp="$(ctl_call "$reg")" || {
        log_err "控制连接辅助进程没有响应"
        write_session "failed" 29 || true
        exit 29
    }
    stage="$(json_field_str "$resp" stage)"
    if ! json_is_ok "$resp"; then
        control_failure_exit "${stage:-register}" "$resp"
    fi
    log "会话登记完成"
}

# ─── 5. 收尾 ────────────────────────────────────────────────────────────────
cleanup() {
    local rc="${1:-$?}"
    trap - EXIT TERM INT HUP

    if [[ -n "${JOBCTL_HELPER_PID:-}" ]]; then
        kill "$JOBCTL_HELPER_PID" 2>/dev/null || true
    fi
    if [[ -n "$SVC_PID" ]] && kill -0 "$SVC_PID" 2>/dev/null; then
        kill -TERM "$SVC_PID" 2>/dev/null || true
        sleep 1
        kill -0 "$SVC_PID" 2>/dev/null && kill -KILL "$SVC_PID" 2>/dev/null || true
    fi

    # 状态记录：只在确实拿到过端口之后才写。控制器不读这份文件，它按作业
    # 终态释放会话；这里留下的是作业侧记录。
    if [[ -n "$SVC_PORT" && "$SESSION_STATE_WRITTEN" -eq 0 ]]; then
        SESSION_STATE_WRITTEN=1
        write_session "exited" "$rc" || true
    fi

    unset PASSWORD
    log "清理完成 rc=$rc"

    # 删掉私有的临时目录。它在日志那一行之后 —— 与真宿主同一个次序。
    [[ -n "$LOCAL_LOG_DIR" && -d "$LOCAL_LOG_DIR" ]] && rm -rf "$LOCAL_LOG_DIR" 2>/dev/null

    # 插件自己的收尾。与日志没有关系 —— 服务的输出从一开始就实时落在
    #   `.out` / `.err` 上，没有"结束时并进来"这一步，因此也没有位置约束。
    # `|| true`：插件钩子出错不该拦住状态记录之后的任何事。
    plugin_call cleanup || true

    exit "$rc"
}

trap 'cleanup $?' EXIT
trap 'log_err "收到 SIGTERM（会话结束了）"; exit 143' TERM
trap 'log_err "收到 SIGINT"; exit 130' INT
trap 'log_err "收到 SIGHUP"; exit 129' HUP

# ─── 6. 主流程（与 run.sbatch 第 6 节同一串，减掉 Slurm 那一半）─────────────
# `SLURMATE_GRES` 在替身宿主里总是空的，那句写的是"未提供"而不是真宿主那句
#   「（不占）」。它是契约里"带缺省"的那一档，作业侧只把它记进日志与会话文件、
#   不做任何判断；而客户端没有那份串的拼法（`gres.js` 只有给人看的那一份）。
#   为了一个日志字段再写一份 `gpu:a100:2`，就是同一个跨语言格式的第二份实现。
log "启动 session=$SLURMATE_SESSION_ID job=$JOB_ID node=$NODE" \
    "partition=${SESSION_PARTITION:-（没有）} cpus=${SLURMATE_CPUS:-?} mem=${SLURMATE_MEM:-?}" \
    "gres=${SLURMATE_GRES:-（未提供）}" \
    "service=$SLURMATE_SERVICE_KIND"
log "服务端口由控制器在作业运行节点上分配"

# ── 插件那一段 ──────────────────────────────────────────────────────────────
#
# 真站点上它不是被 `source` 的：安装器装插件那一刻把这份 `job/start.sh`
#    拼在模板的 `# @@SLURMATE_PLUGIN_BLOCKS@@` 标记处，成品是一个单文件的作业
#    脚本（计算节点因此不需要看得见站点上的任何东西）。假站点没有编织这一步，
#    于是它在这里被读进来 —— 而效果是同一条：插件那几个函数与宿主在同一个
#    shell 里，`plugin_call` 照样靠函数名找到它们。
#
# 于是这个片段里不许有顶层代码（契约里那条"它是一个片段"）。真有的话，
#   它在这里会被执行一次 —— 与真站点上"被拼进脚本、也在顶层"是同一种行为，
#   所以这一条不是替身造成的偏差。
# shellcheck source=/dev/null
source "$ENTRY" || {
    log_err "读不了这个插件的作业侧片段：$ENTRY"
    write_session "failed" 24 || true
    exit 24
}

# 这份片段里必须有请求的那个服务。真站点上这道网兜的是"提交了 A、跑起来的是 B"
# （一个插件一份成品脚本，脚本路径按插件算出来）—— 假站点上没有编织、也没有
# 成品脚本，片段就是站点树上那一份，所以这道网兜的是另一件事：作者的
# `job/start.sh` 里那个函数名写错了。真站点在装的那一刻就断言它
# （编织期检查），假站点没有编织这一步，于是这句话在这里才说出来。
if ! declare -F "start_${SLURMATE_SERVICE_KIND//-/_}" >/dev/null 2>&1; then
    log_err "这个插件的作业侧里没有服务 '$SLURMATE_SERVICE_KIND' 的实现"
    log_err "  要找的函数名是 start_${SLURMATE_SERVICE_KIND//-/_}（短名里的 - 在函数名里写作 _）"
    log_err "  契约见 docs/CONTRACT.md §5.1 与 §5.4"
    write_session "failed" 24 || true
    exit 24
fi

# 插件的预检。放在写 "starting" 之前：一旦不满足，会话根本不该开始。
plugin_call precheck
_pre_rc=$?
if (( _pre_rc == 0 )); then
    :
elif (( _pre_rc == 3 )); then
    log "（「$SLURMATE_SERVICE_KIND」没有预检钩子，跳过）"
else
    log_err "服务种类 '$SLURMATE_SERVICE_KIND' 的预检未通过（rc=$_pre_rc，原因见上）"
    write_session "failed" 24 || true
    exit 24
fi

AUTH_PASSWORD=""
case "$AUTH_MODE" in
    password)
        AUTH_PASSWORD="$(gen_password "${SLURMATE_PASSWORD_BYTES:-12}")"
        if [[ -n "$AUTH_PASSWORD" ]]; then
            export PASSWORD="$AUTH_PASSWORD"
            log "已生成本次会话的口令（auth=password）"
        else
            # 绝不静默降级为 auth=none —— 那恰好会移除唯一的实质保护。
            log_err "无法生成口令（/dev/urandom 不可读且 openssl 缺失）"
            exit 23
        fi
        ;;
    publickey)
        log "认证方式为公钥，不生成口令"
        ;;
    none)
        log "按配置以 auth=none 启动"
        ;;
    *)
        log_err "认证方式 '$AUTH_MODE' 宿主不认识"
        write_session "failed" 24 || true
        exit 24
        ;;
esac

write_session "starting" null || log_err "写会话文件失败"

run_control_flow

write_session "running" null || log_err "写会话文件失败"
log "会话就绪: tunnel_target=${NODE_IP}:${SVC_PORT}"

# 等待服务进程；它退出即结束作业。这一处插件无关 —— 不论哪个插件，
# 都是"服务没了，作业就该结束"。
wait "$SVC_PID"
RC=$?
log "${SLURMATE_SERVICE_KIND} 退出 rc=$RC"
exit "$RC"
