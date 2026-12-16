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
#  check-cluster.sh — Slurmate 前置环境自检（只读）
# ==============================================================================
#
#  【在部署 Slurmate 之前先跑这个】。它把守护进程与作业模板所依赖的环境事实
#  逐条查出来并打印，让你在动手之前就知道哪些条件满足、哪些不满足。
#
#  它检查的正是那些「不满足也不会报错，只会在几小时后以奇怪的方式失败」的东西：
#    - 登录节点自己的 IPv4，以及 Slurm 报的 NodeAddr 是不是 IP（决定 nft 的
#      ip daddr 能不能成立 —— 这一项从前是"登录与计算节点是否同一网段"，那个
#      参数随 0.23 删掉了，见〈登录节点地址〉那一节）
#    - 用户的家目录路径是否能由 uid 反查（决定会话文件能不能被读到）
#    - 用户的 Slurm association 与分区权限（决定 sbatch 能不能提交）
#    - 候选端口区间是否干净、是否与别的端口管理系统冲突
#    - NSS 是否开启枚举（决定守护进程能不能用枚举查用户 —— 答案是不能）
#
#  安全性：
#    本脚本【只读】。不修改任何系统配置、不重启服务、不碰机器上任何既有服务。
#    默认在 /root 下临时建一个快照目录（放 nft 规则快照与沙箱脚本），
#    退出时删掉 —— 系统里不留中转站。显式给目录时保留，那是调用方要的产物。
#
#  用法：
#    sudo bash check-cluster.sh
#    # 或指定快照目录（给了就保留）
#    sudo bash check-cluster.sh /root/slurmate-probe
#    # 或指定配置文件（默认自动找 /etc/slurmate/slurmate.conf，退回仓库里的示例）
#    SLURMATE_CONF=/path/to/slurmate.conf sudo -E bash check-cluster.sh
#
#  输出：
#    报告打到 stdout（可直接全选复制）
#    nft 快照存到 <快照目录>/nft-ruleset.before（默认目录退出时删除）
#
# ==============================================================================

set -uo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
    echo "请以 root 运行：sudo bash $0" >&2
    exit 1
fi

# 默认目录退出时删掉；显式传入的目录保留（要留部署后比对基线的人走这一支）。
SNAP_GIVEN=0
if [[ -n "${1:-}" ]]; then
    SNAP_DIR="$1"
    SNAP_GIVEN=1
else
    SNAP_DIR="/root/slurmate-probe-$(date +%Y%m%d-%H%M%S)"
fi

_cleanup_snap() {
    [[ "$SNAP_GIVEN" -eq 0 && -n "${SNAP_DIR:-}" ]] && rm -rf -- "$SNAP_DIR"
}
trap '_cleanup_snap' EXIT

mkdir -p "$SNAP_DIR" 2>/dev/null || true
chmod 700 "$SNAP_DIR" 2>/dev/null || true

# ─── 输出helper ────────────────────────────────────────────────────────────
SECTION=0
sec() {
    SECTION=$((SECTION + 1))
    echo
    echo "═══════════════════════════════════════════════════════════════"
    echo " [$SECTION] $*"
    echo "═══════════════════════════════════════════════════════════════"
}
# 结论行：PASS / FAIL / WARN / INFO
r() { printf '  [%-4s] %s\n' "$1" "$2"; }

# 安全执行：超时 + 吞掉非零退出，输出截断
run() {
    local t="${RUN_TIMEOUT:-10}"
    timeout "$t" "$@" 2>&1 || true
}

# ─── 报告头 ────────────────────────────────────────────────────────────────
echo "Slurmate 登录节点环境探测报告"
echo "生成时间: $(date -Is)"
echo "主机名:   $(hostname -f 2>/dev/null || hostname)"
if [[ "$SNAP_GIVEN" -eq 1 ]]; then
    echo "快照目录: $SNAP_DIR"
else
    echo "快照目录: $SNAP_DIR（退出时删掉，系统里不留中转站）"
fi

# ==============================================================================
sec "操作系统"
# ==============================================================================
r INFO "发行版: $(cat /etc/redhat-release 2>/dev/null || cat /etc/os-release 2>/dev/null | grep -E '^PRETTY_NAME' | cut -d= -f2- | tr -d '\"')"
r INFO "内核:   $(uname -r)"
r INFO "架构:   $(uname -m)"
VIRT="$(systemd-detect-virt 2>/dev/null | head -n1)"; VIRT="${VIRT:-unknown}"
r INFO "虚拟化: $VIRT"

# ==============================================================================
sec "SELinux（最关键：决定守护进程能否 setuid 后 sbatch / 调 nft / 读 NFS）"
# ==============================================================================
if command -v getenforce >/dev/null 2>&1; then
    ENFORCE="$(getenforce 2>/dev/null)"
    r INFO "getenforce = $ENFORCE"
    case "$ENFORCE" in
        Enforcing) r WARN "Enforcing，必须验证下面的 AVC 与域转换行为" ;;
        Permissive) r INFO "Permissive，不阻断，但会记 AVC，仍应查看" ;;
        Disabled)  r PASS "已禁用，SELinux 不构成风险" ;;
    esac
else
    r PASS "无 getenforce（SELinux 未安装）"
fi

echo "  --- /etc/selinux/config ---"
run grep -E '^[[:space:]]*SELINUX' /etc/selinux/config | sed 's/^/    /'

echo "  --- 本机自定义策略模块（找 slurmate / codeserver 相关）---"
if command -v semodule >/dev/null 2>&1; then
    MODS="$(run semodule -l | awk '{print $1}' | grep -iE 'slurmate|codeserver|port' || true)"
    [[ -n "$MODS" ]] && echo "$MODS" | sed 's/^/    /' || echo "    （无相关模块）"
else
    echo "    semodule 不可用"
fi

echo "  --- 最近 7 天的 AVC 拒绝（若有，说明已有组件在被拦）---"
if command -v ausearch >/dev/null 2>&1; then
    AVC="$(run ausearch -m AVC,USER_AVC -ts recent 2>/dev/null | tail -n 40 || true)"
    if [[ -n "$AVC" ]]; then echo "$AVC" | sed 's/^/    /'; else echo "    （无近期 AVC）"; fi
else
    echo "    ausearch 不可用（audit 未安装）"
fi

echo "  --- 关键相关布尔值 ---"
if command -v getsebool >/dev/null 2>&1; then
    for b in use_nfs_home_dirs nfs_export_all_rw httpd_use_nfs; do
        v="$(run getsebool "$b")"
        [[ -n "$v" ]] && echo "    $v" || echo "    $b = (不存在)"
    done
else
    echo "    getsebool 不可用（SELinux 未安装）"
fi

echo "  --- systemd 服务的默认域（自定义 unit 通常是 unconfined_service_t）---"
N_UNCONFINED="$(ps -eZ 2>/dev/null | awk '$1 ~ /unconfined_service_t/ {c++} END {print c+0}')"
if [[ "$N_UNCONFINED" -gt 0 ]]; then
    echo "    unconfined_service_t 正在使用中（$N_UNCONFINED 个进程）→ 自定义 unit 很可能不被 SELinux 拦截"
else
    echo "    未见 unconfined_service_t，需确认自定义 unit 会落到哪个域"
fi

# ==============================================================================
sec "防火墙 / nftables 管理方式（RHEL 9 默认 firewalld，PORT-DAEMON 却依赖 nftables.service）"
# ==============================================================================
for s in firewalld nftables iptables; do
    a="$(systemctl is-active "$s" 2>/dev/null | head -n1)"; a="${a:-n/a}"
    e="$(systemctl is-enabled "$s" 2>/dev/null | head -n1)"; e="${e:-n/a}"
    r INFO "$s: active=$a enabled=$e"
done

echo "  --- nftables.service 单元是否存在 ---"
if systemctl cat nftables.service >/dev/null 2>&1; then
    r PASS "nftables.service 存在"
    echo "    --- ExecStart / ExecStop / ExecReload ---"
    systemctl cat nftables.service 2>/dev/null | grep -E '^(ExecStart|ExecStop|ExecReload|Type)' | sed 's/^/    /'
else
    r FAIL "nftables.service 不存在，port-daemon 的 BindsTo 依赖会失败（但它现在在跑，需查明原因）"
fi

echo "  --- /etc/nftables.conf（RHEL9 实际用的是 /etc/sysconfig/nftables.conf）---"
for f in /etc/nftables.conf /etc/sysconfig/nftables.conf; do
    if [[ -f "$f" ]]; then
        echo "    [$f]"
        run head -n 25 "$f" | sed 's/^/      /'
        if grep -qE '^[[:space:]]*flush ruleset' "$f" 2>/dev/null; then
            r WARN "$f 含 flush ruleset，nftables 重载会清掉动态表，必须做自愈"
        else
            r PASS "$f 无 flush ruleset"
        fi
    else
        echo "    [$f 不存在]"
    fi
done
echo "  --- SELinux 运行时与配置不一致时的重启风险 ---"
run cat /proc/cmdline | tr ' ' '\n' | grep -iE 'selinux|enforcing' | sed 's/^/    cmdline: /'
echo "    （若 /etc/selinux/config 写 enforcing 而运行时是 Disabled，说明靠 cmdline 关的；"
echo "      一旦有人带默认 cmdline 重启，SELinux 会重新生效，届时应能拦住本方案）"

echo "  --- firewalld 状态与后端 ---"
if command -v firewall-cmd >/dev/null 2>&1; then
    run firewall-cmd --state | sed 's/^/    /'
    run firewall-cmd --get-backends | sed 's/^/    /'
else
    echo "    firewall-cmd 不可用（未安装 firewalld）"
fi

# ==============================================================================
sec "nft 版本与能力"
# ==============================================================================
if command -v nft >/dev/null 2>&1; then
    r PASS "nft 路径: $(command -v nft)"
    r INFO "版本: $(nft --version 2>&1 | head -1)"
    # 关键：-j 的用法是把 -j 放在 list 之前。先区分"没权限"与"不支持 -j"
    if ! nft list tables >/dev/null 2>&1; then
        r WARN "无权读取 nft 规则集（需 root），本次无法判定 -j 支持情况"
    elif nft -j list tables >/dev/null 2>&1; then
        r PASS "nft -j list tables 可用（JSON 对账方案可行）"
    else
        r FAIL "nft -j 不可用，对账需改用文本解析"
    fi
    echo "  --- 关键规则语法预检（在独立表中试建后立即删除，不留痕）---"
    if nft add table inet slurmate_probe 2>/dev/null; then
        nft add chain inet slurmate_probe output '{ type filter hook output priority filter; policy accept; }' >/dev/null 2>&1
        RULE_ERR="$(nft add rule inet slurmate_probe output \
            ip daddr 192.0.2.11 tcp dport 55017 ct state new \
            meta skuid != 1001 meta skuid != 0 drop comment "slurmate-probe" 2>&1)"
        if [[ -z "$RULE_ERR" ]]; then
            r PASS "目标规则语法（ct state new + meta skuid != + drop）被接受"
        else
            r FAIL "目标规则语法被拒绝，需要调整规则写法"
            echo "$RULE_ERR" | sed 's/^/      /'
        fi
        nft delete table inet slurmate_probe 2>/dev/null && r INFO "探测表已删除，未留痕"
    else
        r WARN "无法创建探测表（需 root），跳过语法预检"
    fi
else
    r FAIL "nft 不存在"
fi

echo "  --- 现有 nft 表清单 ---"
nft list tables 2>/dev/null | sed 's/^/    /' || echo "    （读取失败）"

echo "  --- 规则快照（供部署后非干扰比对）---"
if nft list ruleset > "$SNAP_DIR/nft-ruleset.before" 2>/dev/null; then
    r PASS "已保存: $SNAP_DIR/nft-ruleset.before ($(wc -l < "$SNAP_DIR/nft-ruleset.before") 行)"
else
    r FAIL "无法保存 nft 规则快照"
fi

# ==============================================================================
sec "现有三件套是否在运行（旧端口管理设施，与 Slurmate 插件无关；新系统必须与它们零耦合）"
# ==============================================================================
echo "  --- nft 表 ---"
for t in "inet codeserver" "ip port-daemon"; do
    if nft list table $t >/dev/null 2>&1; then
        n="$(nft list table $t 2>/dev/null | grep -c 'handle\|[0-9]' || echo '?')"
        r PASS "表 $t 存在"
    else
        r FAIL "表 $t 不存在（基线不完整，或本机不是登录节点）"
    fi
done

echo "  --- 文件 ---"
for f in /usr/local/bin/codeserver-nft-helper \
         /usr/local/bin/codeserver-guard \
         /usr/local/bin/my-port \
         /etc/ssh/sshd_config.d/99-codeserver-guard.conf \
         /etc/sudoers.d/codeserver-guard \
         /usr/local/sbin/user-session-cleanup; do
    if [[ -e "$f" ]]; then r PASS "$f"; else r INFO "$f 不存在"; fi
done

echo "  --- 服务 ---"
for s in port-daemon port-query codeserver-port-cleanup; do
    a="$(systemctl is-active "$s" 2>/dev/null | head -n1)"; a="${a:-n/a}"
    [[ "$a" == "active" ]] && r PASS "$s: active" || r WARN "$s: $a"
done

echo "  --- 锁目录 ---"
if [[ -d /tmp/codeserver-ports ]]; then
    r PASS "/tmp/codeserver-ports 存在，权限 $(stat -c '%a %U:%G' /tmp/codeserver-ports 2>/dev/null)"
    r INFO "当前条目数: $(ls -A /tmp/codeserver-ports 2>/dev/null | wc -l)"
else
    r INFO "/tmp/codeserver-ports 不存在"
fi

echo "  --- inet codeserver output 链现状（Slurmate 绝不能碰这个表）---"
nft list chain inet codeserver output 2>/dev/null | sed 's/^/    /' || echo "    （读取失败）"

# ==============================================================================
sec "Python（守护进程语言）"
# ==============================================================================
for p in /usr/bin/python3 /usr/bin/python3.9 /usr/bin/python3.11 /usr/bin/python3.12; do
    if [[ -x "$p" ]]; then
        r INFO "$p → $("$p" -V 2>&1)"
    fi
done
if [[ -x /usr/bin/python3 ]]; then
    PY=/usr/bin/python3
    echo "  --- 关键能力（绝对路径调用，与 systemd 一致）---"
    "$PY" - <<'PYEOF' 2>&1 | sed 's/^/    /'
import sys
print(f"    sys.version_info = {sys.version_info[:3]}")
try:
    import socket
    print(f"    socket.SO_PEERCRED = {socket.SO_PEERCRED}  (必需)")
except Exception as e:
    print(f"    socket.SO_PEERCRED 不可用: {e}  <<< 致命")
for m in ("sqlite3", "json", "subprocess", "selectors", "fcntl", "pwd", "grp", "signal"):
    try:
        __import__(m); print(f"    模块 {m}: OK")
    except Exception as e:
        print(f"    模块 {m}: 缺失 ({e})")
PYEOF
else
    r FAIL "/usr/bin/python3 不存在，守护进程需要另选实现语言"
fi

# ── 谁是这个站点上的用户，以及他们的家目录根在哪 ────────────────────────────
#
# 这两件都【不写死路径】。家目录前缀是站点定的（`/shared/home`、`/mnt/nas`、
#   `/home` 都见过），写死一个的后果不是"少列几行"，而是：本站一个人都找不出
#   来，于是下面每一节都空着 —— 而那与"这个站点真的没有用户"长得一模一样。
#   第一版就是写死 `/shared/home`，用户 2026-10-16 在真机上指出来了。
#
# 推法：用户名从 Slurm 的 association 里取（那是"能提交作业的人"，而且读的是
#   Slurm 的库、不经过 NSS），再 `getpwnam` 直查拿家目录，取它的父目录。
# 为什么不枚举 `getent passwd` 全量列表：很多集群的 NSS（SSSD/LDAP）没有开启
#   枚举，全量列表里只有本地账号，通过目录服务登录的用户一个都不在里面 ——
#   而漏掉这件事本身没有任何报错。
home_roots() {
    sacctmgr -n -P show assoc format=User 2>/dev/null | sort -u \
        | while read -r _u; do
            [[ -n "$_u" && "$_u" != "root" ]] || continue
            _h="$(getent passwd "$_u" 2>/dev/null | cut -d: -f6)"
            [[ -n "$_h" ]] || continue
            dirname "$_h"
        done | sort -u | grep -v '^/$'
}
HOME_ROOTS="$(home_roots)"

# 有家目录、且能由 uid 反查到的账号。输出完整 passwd 行：
#   uname:pw:uid:gid:gecos:home:shell（按用户名去重）
#
# 判据是"这一格【就是】他的家"（`getpwnam(uid).pw_dir` 与目录逐字相同），不是
#   "这一格的属主是个用户"。共享存储的根下面常常还摞着别的东西（项目目录、
#   镜像、别人的东西），只看属主会把它们全算成人。
# 顺带一条：这条路天然暴露"目录名 ≠ 用户名"的大小写问题。
real_users() {
    local r d u entry h
    for r in $HOME_ROOTS; do
        for d in "$r"/*/; do
            d="${d%/}"
            [[ -d "$d" ]] || continue
            u="$(stat -c %u "$d" 2>/dev/null)" || continue
            [[ "$u" =~ ^[0-9]+$ ]] || continue
            (( u >= 1000 )) || continue
            entry="$(getent passwd "$u" 2>/dev/null)" || continue
            [[ -n "$entry" ]] || continue
            h="$(printf '%s' "$entry" | cut -d: -f6)"
            [[ "$h" == "$d" ]] || continue
            printf '%s\n' "$entry"
        done
    done | sort -t: -k3 -n | awk -F: '!seen[$1]++'
}

# ==============================================================================
sec "systemd 版本与加固指令支持（决定单元怎么写）"
# ==============================================================================
r INFO "systemd: $(systemctl --version 2>&1 | head -n1)"

# 加固指令只有一个来源：真要装上去的那份单元。下面两节都从它里面抽，而不是在这里
#   再抄一份 —— 抄一份的后果是探针测的是"某一天写的那一套"，而单元改了它不知道，
#   于是这一节永远绿（`readonly_paths` 那一版就是这么过来的）。
UNIT_SRC="$(dirname "$0")/../cluster/slurmate-sessiond.service"

# 抽出 [Service] 段里【除少数几条之外】的全部指令。
#
# 方向是刻意选的：反过来（列一串前缀去认"像沙箱的那些"）的话，将来往单元里加一条
#   不匹配那串前缀的指令，探针会少测一条而仍然全绿 —— 测的比发的少，正是这一节
#   要防的那件事。这里只有一张很短的排除表，多出来的东西自动进沙箱。
# 排除的是与沙箱无关的那几类：怎么起进程（Type/Exec*/Restart*/User/UMask/…）与
#   systemd 自己托管的那几个目录（*Directory / *DirectoryMode）—— 后面那几个由
#   下面单独按探针自己的名字加，免得动到真服务在用的目录。
_hm_extract() {
    awk '
        /^\[/ { in_service = ($0 == "[Service]"); next }
        !in_service { next }
        /^[[:space:]]*#/ { next }
        /^[[:space:]]*$/ { next }
        {
            key = $0; sub(/=.*$/, "", key)
            gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
            if (key ~ /^(Type|Exec[A-Za-z]*|User|Group|UMask|Restart|RestartSec|StartLimit[A-Za-z]*|PartOf|Environment|WorkingDirectory|Standard[A-Za-z]*)$/) next
            if (key ~ /Directory$|DirectoryMode$/) next
            print
        }
    ' "$1"
}
# 顺带判一件事：抽出来的条数不该是"某一个固定数字"，但它必须覆盖住沙箱那几件
#   要紧的事。少了一条要紧的（比如 ProtectSystem 被谁删了），下面那次实测里的
#   "该只读的地方真的只读吗"会红 —— 所以这里不另立一条判据，只留这句话。

echo "  --- 关键加固指令是否被这个 systemd 接受（用 systemd-analyze verify 真校验）---"
VERIFY_UNIT="$SNAP_DIR/slurmate-verify.service"
if [[ ! -r "$UNIT_SRC" ]]; then
    r FAIL "读取失败：单元文件 ${UNIT_SRC}，这一节与下一节都没有结论"
else
{
    echo '[Unit]'
    echo 'Description=slurmate directive verification'
    echo '[Service]'
    echo 'Type=oneshot'
    echo 'ExecStart=/bin/true'
    _hm_extract "$UNIT_SRC"
    echo 'RuntimeDirectory=slurmate-session'
    echo 'StateDirectory=slurmate-session'
    echo 'LogsDirectory=slurmate'
} > "$VERIFY_UNIT"
echo "      指令取自 $(basename "$UNIT_SRC")，共 $(wc -l < "$VERIFY_UNIT") 行"
# 注意：systemd-analyze verify 会连带检查它引用的所有单元，输出里混着全系统的既有告警。
# 只保留提到【本单元】的行，否则会把 slurmd.service / munge.service 的陈旧问题当成我们的。
VERIFY_OUT="$(systemd-analyze verify "$VERIFY_UNIT" 2>&1 | grep -F "$VERIFY_UNIT" || true)"
if [[ -z "$VERIFY_OUT" ]]; then
    r PASS "全部加固指令被接受，计划的 systemd 单元可直接用"
elif echo "$VERIFY_OUT" | grep -qiE 'unknown (key|lvalue)|failed to parse|invalid'; then
    r FAIL "有指令不被识别，需删掉后重试"
    echo "$VERIFY_OUT" | sed 's/^/      /' | head -n 15
else
    r PASS "指令均被接受（有非致命告警，见下）"
    echo "$VERIFY_OUT" | sed 's/^/      /' | head -n 10
fi
fi

# ==============================================================================
sec "沙箱可行性实测（加固后 scontrol/munge/nft 还能不能跑，只读是不是真的生效）"
# ==============================================================================
# 这一节要同时回答两件相反的事：
#   · 加固没有把守护进程弄瞎：它照样要能问 slurmctld、走 munge、管 nft；
#   · 加固真的生效了：该只读的地方写不进去。
# 少问第二件的话，一套什么都没拦住的指令也会得到 PASS。
#
# 指令照单元文件抽（见上一节），所以这里测的就是将要装上去的那一套。
r INFO "用一个带同一套加固指令的瞬时单元跑一遍（跑完销毁，系统里不留痕迹）"
SANDBOX_OUT="$SNAP_DIR/sandbox-test.txt"
SANDBOX_PROBE="$SNAP_DIR/sandbox-probe.sh"
cat > "$SANDBOX_PROBE" <<'PEOF'
echo "--- scontrol ping ---"
scontrol ping; echo "rc=$?"

echo "--- munge 走一遍（socket 连不连得上，比 ls 有说服力）---"
if ! command -v munge >/dev/null 2>&1; then
    echo "MUNGE-SKIP（这台机器上没有 munge 命令）"
else
    printf 'slurmate-probe' | munge 2>/dev/null | unmunge >/dev/null 2>&1
    if [[ "${PIPESTATUS[1]}" == "0" ]]; then echo "MUNGE-OK"; else echo "MUNGE-BAD"; fi
fi

echo "--- nft list ---"
if nft list tables >/dev/null 2>&1; then echo "NFT-OK"; else echo "NFT-BAD"; fi

echo "--- 挂载表（加固之后这些挂载点各是什么状态）---"
findmnt -rno TARGET,SOURCE,FSTYPE,OPTIONS 2>/dev/null \
    | grep -vE '^/(proc|sys|dev)(/| |$)' | head -n 20

# 只读要测【两个】地方，因为它们归两条不同的指令管：
#   · /root —— ProtectHome=read-only（/home、/root、/run/user 那三个）
#   · 共享存储的挂载根 —— ProtectSystem=strict。而 man 里有一句要命的
#     caveat：这些按路径设的只读"不延伸到后来才出现的子挂载"。共享存储通常
#     正是一个独立挂载点，所以这件事必须实测，不能照文档推断。
# 两处都是"试着写、立刻删"，不碰任何人的文件。共享存储那一处若写成功，
#   说明保护没盖到它 —— 那才是这一节最要紧的一条。
echo "--- /root 只读吗（ProtectHome=read-only 那一档）---"
if touch /root/.slurmate-sandbox-probe 2>/dev/null; then
    rm -f /root/.slurmate-sandbox-probe
    echo "ROOT-READONLY-BAD"
else
    echo "ROOT-READONLY-OK"
fi

echo "--- 共享存储那一棵树只读吗（ProtectSystem=strict 那一档）---"
echo "      测的是：${SLURMATE_PROBE_SHARE_ROOT:-（没找到，跳过）}"
if [[ -z "${SLURMATE_PROBE_SHARE_ROOT:-}" || ! -d "${SLURMATE_PROBE_SHARE_ROOT:-}" ]]; then
    echo "SHARE-SKIP"
elif touch "${SLURMATE_PROBE_SHARE_ROOT}/.slurmate-sandbox-probe-$$" 2>/dev/null; then
    rm -f "${SLURMATE_PROBE_SHARE_ROOT}/.slurmate-sandbox-probe-$$"
    echo "SHARE-READONLY-BAD"
else
    echo "SHARE-READONLY-OK"
fi

echo "--- 托管目录还写得进去吗（StateDirectory=/RuntimeDirectory= 那一族）---"
if touch "${RUNTIME_DIRECTORY:-/nonexistent}/probe" 2>/dev/null; then
    echo "WRITABLE-OK"
else
    echo "WRITABLE-BAD"
fi
PEOF
if [[ ! -r "$UNIT_SRC" ]]; then
    r FAIL "读取失败：单元文件 ${UNIT_SRC}，本项没有结论"
elif ! command -v systemd-run >/dev/null 2>&1; then
    r FAIL "systemd-run 不存在，无法实测"
else
    # 共享存储的根：从真实用户 getpwnam 推（见开头 home_roots()）。推不出来
    #   时下面会响亮地说"没测到"，而不是静默地绿 —— 那是这一节最要紧的一条判据。
    _share_root="$(printf '%s\n' $HOME_ROOTS | head -n 1)"

    _props=()
    while IFS= read -r _l; do
        [[ -n "$_l" ]] && _props+=("--property=$_l")
    done < <(_hm_extract "$UNIT_SRC")
    echo "      带上了 ${#_props[@]} 条指令，取自 $(basename "$UNIT_SRC")"
    # 一条都抽不到 = 抽取规则与单元不一致了（指令改了写法）。那会让下面那个
    #   数组在 `set -u` 下展开报错，更要紧的是：测一个空沙箱得到的是假绿。
    if (( ${#_props[@]} == 0 )); then
        r FAIL "从 $(basename "$UNIT_SRC") 里一条沙箱指令都没抽到：抽取规则与单元不一致了，本项没有结论"
        _props=("--property=Type=oneshot")
    fi
    # 不用 `--collect`：失败时那个单元要留着，`journalctl` 里才有 systemd 自己
    #   那句"哪一步没做成"。跑完由下面那条 reset-failed 收干净。
    _sb_t0="$(date '+%Y-%m-%d %H:%M:%S')"
    _env=()
    [[ -n "$_share_root" ]] && _env+=("--setenv=SLURMATE_PROBE_SHARE_ROOT=$_share_root")
    # 标准输入必须接 /dev/null：`systemd-run --pipe` 在标准输入是终端时会把
    #   那个终端的属性改掉（erase 从 ^H 变 ^?、打开 imaxbel 与 echoprt），
    #   退格键随后失灵，而且要退出整个会话才恢复。探针不读标准输入，接走它
    #   不影响任何判定。
    timeout 60 systemd-run --wait --pipe --unit=slurmate-sandbox-probe \
        --property=Type=oneshot \
        --property=RuntimeDirectory=slurmate-probe \
        ${_env[@]+"${_env[@]}"} \
        "${_props[@]}" \
        /bin/bash "$SANDBOX_PROBE" </dev/null > "$SANDBOX_OUT" 2>&1

    _why=""
    grep -q "is UP" "$SANDBOX_OUT" || _why="scontrol ping 没通"
    grep -q "MUNGE-BAD" "$SANDBOX_OUT" && _why="${_why:+${_why}；}munge 走不通（socket 连不上）"
    grep -q "NFT-OK" "$SANDBOX_OUT" || _why="${_why:+${_why}；}nft list 不可用"
    grep -q "ROOT-READONLY-OK" "$SANDBOX_OUT" || _why="${_why:+${_why}；}/root 写得进去"
    grep -q "SHARE-READONLY-OK" "$SANDBOX_OUT" || _why="${_why:+${_why}；}共享存储那一棵树写得进去"
    grep -q "WRITABLE-OK" "$SANDBOX_OUT" || _why="${_why:+${_why}；}托管目录写入失败"

    if grep -qE "Interactive authentication required|Failed to start transient service unit|Failed to connect to bus" "$SANDBOX_OUT" 2>/dev/null; then
        r WARN "无法创建瞬时单元（非 root 或 polkit 拒绝），本项必须由 root 运行才有结论"
    elif grep -qE "status=226" "$SANDBOX_OUT" 2>/dev/null; then
        r FAIL "沙箱根本没搭起来：单元在应用加固指令时就失败了（226 = EXIT_NAMESPACE，命名空间没建成）"
        r INFO "是这一套指令里的某一条在这台机器上无法应用，逐条筛，见下面那条 journalctl"
    elif [[ -n "$_why" ]]; then
        r FAIL "沙箱内跑不通：${_why}（详见下方与快照）"
    else
        r PASS "scontrol / munge / nft 全通，而且该只读的确实只读、托管目录确实可写"
    fi
    # 最要紧的那一条没测到就【不许】静默：用户家目录那一棵树盖没盖住，是这一
    #   整节存在的理由。找不到一个真实家目录时要说出来是哪一步断的。
    if grep -q "SHARE-SKIP" "$SANDBOX_OUT" 2>/dev/null; then
        r WARN "共享存储那一棵树没测到：这台机器上未找到一个真实用户的家目录。"
        r INFO "  守护进程读会话文件靠的就是它。这台要是登录节点，先把它挂上再谈其他。"
    fi
    # 先印判定那几行。它们才是这一节的结论，而它们排在挂载表【后面】——
    #   从前这里从头截 30 行，挂载表一长就把结论整段吃掉，屏上看着像"跑到一半
    #   断了"（用户 2026-10-16 那一屏就是这样）。判据没丢，丢的是给人看的那一份。
    echo "    --- 判定（这一节就看这几行）---"
    grep -E "^(MUNGE|NFT|ROOT-|SHARE-|WRITABLE-)" "$SANDBOX_OUT" 2>/dev/null | sed 's/^/      /'
    echo "    --- 沙箱里那几棵树是什么状态（/run 下面那一堆噪音滤掉了）---"
    sed -n '/--- 挂载表/,/--- \/root/p' "$SANDBOX_OUT" 2>/dev/null \
        | grep -vE '^--- ' \
        | grep -vE '^/run/(user|credentials|systemd)|^/run/[a-z-]+ +tmpfs|^/dev |^/proc|^/sys' \
        | head -n 14 | sed 's/^/      /'
    echo "    --- scontrol / munge 那几行 ---"
    sed -n '1,12p' "$SANDBOX_OUT" 2>/dev/null | sed 's/^/      /'
    echo "    --- systemd 自己说了什么（失败时这一节是根因所在）---"
    journalctl -u slurmate-sandbox-probe --no-pager --since "$_sb_t0" 2>/dev/null | sed 's/^/      /'
    systemctl reset-failed slurmate-sandbox-probe 2>/dev/null
    echo "    （完整输出: $SANDBOX_OUT 与 $SANDBOX_PROBE）"
fi

# ==============================================================================
sec "Slurm 客户端与集群状态"
# ==============================================================================
for c in scontrol squeue sbatch scancel sacctmgr sinfo srun; do
    printf '  %-10s %s\n' "$c" "$(command -v $c 2>/dev/null || echo '缺失')"
done
echo "  --- scontrol ping ---"
run scontrol ping | sed 's/^/    /'
echo "  --- 分区与时间上限 ---"
run sinfo -h -o '%P|%l|%a|%D|%N' | sed 's/^/    /'
echo "  --- 关键配置 ---"
run scontrol show config | grep -E "^(ClusterName|AccountingStorageEnforce|KillWait|MaxJobId|MinJobAge|ProctrackType|SlurmctldHost|SlurmUser)" | sed 's/^/    /'
echo "  --- 节点地址 ---"
run scontrol show nodes -o | grep -oE 'NodeName=[^ ]+|NodeAddr=[^ ]+' | paste - - 2>/dev/null | sed 's/^/    /' | head -n 10

# ==============================================================================
sec "关联账号（sbatch 必须带 -A）"
# ==============================================================================

echo "  --- SSSD 枚举能力自检（决定守护进程能怎么查用户）---"
ENUM_TOTAL="$(getent passwd 2>/dev/null | wc -l)"
r INFO "getent passwd 全量枚举返回 $ENUM_TOTAL 条"
# 判据不写死任何路径：拿一个真有 Slurm 记录的用户，看它出不出现在全量枚举里。
_ENUM_PROBE="$(sacctmgr -n -P show assoc format=User 2>/dev/null | sort -u | grep -vE '^$|^root$' | head -n 1)"
if [[ -n "$_ENUM_PROBE" ]] && getent passwd 2>/dev/null | cut -d: -f1 | grep -qx -- "$_ENUM_PROBE"; then
    r PASS "全量枚举里有 Slurm 用户（${_ENUM_PROBE}）；仍建议按 uid 直查"
else
    r WARN "全量枚举里没有 Slurm 用户（取的是 ${_ENUM_PROBE:-连一个用户名都没取到}）：守护进程必须 getpwnam(uid) 直查，禁止任何枚举式做法"
fi
r INFO "用户家目录的根（推出来的）: ${HOME_ROOTS:-（一个都没推出来）}"
r INFO "真实用户数（按家目录反查）: $(real_users | wc -l)"

echo "  --- 抽样 5 个真实用户的 association（sbatch 必须带 -A）---"
real_users | head -n 5 | while IFS=: read -r uname _ uid _ _ _ _; do
    echo "    用户 $uname (uid=$uid):"
    sacctmgr -n -P show assoc user="$uname" format=Account,Partition,QOS 2>/dev/null \
        | sed 's/^/      /' || echo "      （查询失败）"
done

echo "  --- 没有任何 association 的活跃用户（会导致提交失败）---"
NOASSOC=0
while IFS=: read -r uname _ uid _ _ _ _; do
    acct="$(sacctmgr -n -P show assoc user="$uname" format=Account 2>/dev/null | tr -d '[:space:]')"
    if [[ -z "$acct" ]]; then
        printf '    %s -> <无 association>\n' "$uname"
        NOASSOC=$((NOASSOC + 1))
        (( NOASSOC >= 5 )) && { echo "    （仅列出前 5 个）"; break; }
    fi
done < <(real_users)
[[ "$NOASSOC" -eq 0 ]] && echo "    （未发现，但新用户仍需注意）"

echo "  --- 分区精确名称（Slurm 分区名【大小写敏感】）---"
scontrol show partition -o 2>/dev/null | grep -oE 'PartitionName=[^ ]+' | sed 's/PartitionName=/    /'

echo "  --- association 里的 Partition 字段与实际分区名交叉核对 ---"
sacctmgr -n -P show assoc format=Account,Partition 2>/dev/null \
    | awk -F'|' '$2!=""{print $2}' | sort -u | while read -r ap; do
    [[ -n "$ap" ]] || continue
    if scontrol show partition "$ap" >/dev/null 2>&1; then
        printf '    [OK]       %s\n' "$ap"
    else
        printf '    [MISMATCH] association 写了 %s，但该分区不存在（多为大小写不一致）\n' "$ap"
        printf '               注意：Slurm 分区名大小写敏感，这会影响 -p 参数与权限校验\n'
        printf '               改它要在控制节点上按账户逐个来（分区名是 association 的键，改不了只能增删）：\n'
        printf '                 sacctmgr -nP show assoc format=Account,User,Partition | grep -i "|%s$"\n' "$ap"
        printf '                 sacctmgr -i add association account=<上面那个账户> partition=<正确大小写>\n'
        printf '                 sacctmgr -i delete association where account=<上面那个账户> partition=%s\n' "$ap"
        printf '               改之前先确认这件事只影响 Slurm 的记账：这台机器上其他读 association 的组件也会看到它\n'
    fi
done

echo "  --- 权限覆盖度（有家目录 ≠ 有 Slurm 权限）---"
N_SLURM_USER="$(sacctmgr -n -P show assoc format=User 2>/dev/null | grep -vE '^$|^root$' | sort -u | wc -l)"
N_HOME_USER="$(real_users | wc -l)"
echo "    有 Slurm user 记录的用户: $N_SLURM_USER"
echo "    有家目录的真实用户:       $N_HOME_USER"
if (( N_SLURM_USER < N_HOME_USER )); then
    r WARN "相差 $(( N_HOME_USER - N_SLURM_USER )) 个：有家目录但无法提交作业。Slurmate 必须在首次设置阶段就明确提示，而不是等到点「开始开发」才失败"
fi

# ==============================================================================
sec "家目录路径与 NFS（绝不能用拼用户名的方式构造路径）"
# ==============================================================================
echo "  --- 真实用户的家目录（前 12 个）---"
real_users | head -n 12 | awk -F: '{printf "    %-22s uid=%-6s %s\n", $1, $3, $6}'
echo "  --- 名字与家目录大小写不一致的用户（Slurmate 必须用 getpwnam）---"
MISMATCH=0
while IFS=: read -r uname _ _ _ _ uhome _; do
    base="${uhome##*/}"
    if [[ "$uname" != "$base" ]]; then
        printf '    %s -> %s\n' "$uname" "$uhome"
        MISMATCH=$((MISMATCH + 1))
    fi
done < <(real_users)
if [[ "$MISMATCH" -eq 0 ]]; then
    echo "    （本次抽样未发现，但仍必须用 getpwnam）"
else
    r WARN "发现 $MISMATCH 个不一致，证实绝不能用拼用户名的方式构造路径"
fi
echo "  --- 共享家目录的挂载参数（关注 actimeo / acregmin / acdirmax）---"
if [[ -z "$HOME_ROOTS" ]]; then
    echo "    （一个根都没推出来，这一节没有结论）"
else
    for _r in $HOME_ROOTS; do
        echo "    ${_r}：$(findmnt -no SOURCE,TARGET,FSTYPE "$_r" 2>/dev/null || echo '不是一个独立挂载点')"
        findmnt -no OPTIONS "$_r" 2>/dev/null | tr ',' '\n' | sed 's/^/      /'
        if findmnt -no OPTIONS "$_r" 2>/dev/null | grep -qE 'actimeo|acdirmax|acregmax'; then
            echo "      ↑ 已显式设置缓存参数"
        elif findmnt -no SOURCE "$_r" >/dev/null 2>&1; then
            r WARN "${_r} 未显式设置 actimeo，默认 acdirmax=60s，会让会话登记最多延迟 60 秒"
        fi
    done
fi
echo "  --- 家目录权限（决定跨用户隔离强度）---"
real_users | head -n 3 | while IFS=: read -r _ _ _ _ _ uhome _; do
    stat -c '    %a %U:%G %n' "$uhome" 2>/dev/null
done
echo "  --- getent hosts 是否可靠 ---"
# 这一项要连着 NodeAddr 一起看。Debian/Ubuntu 系的 /etc/hosts 里有一条
# `127.0.1.1 <本机主机名>`，所以节点上 `getent hosts <自己的节点名>` 可能返回
# 回环地址。守护进程与作业模板都以 Slurm 的 NodeAddr 为权威，不用 DNS ——
# 这里只是把两者并排列出来，方便你确认自己的集群有没有这个坑。
for n in $(scontrol show nodes -o 2>/dev/null | grep -oE 'NodeName=[^ ]+' | cut -d= -f2 | head -n 8); do
    printf '    %-10s getent=%-16s\n' "$n" \
        "$(getent hosts "$n" 2>/dev/null | head -1 | awk '{print $1}' || echo '解析失败')"
done

# ==============================================================================
sec "端口占用：候选端口区间是否干净"
# ==============================================================================
# 区间取自 slurmate.conf 的 range_start/range_end；读不到就用默认值并说明。
_cf="${SLURMATE_CONF:-/etc/slurmate/slurmate.conf}"
if [[ ! -r "$_cf" ]]; then
    _cf="$(dirname "$0")/../cluster/slurmate.conf.example"
fi
_pmin="$(sed -nE 's/^[[:space:]]*range_start[[:space:]]*=[[:space:]]*([0-9]+).*/\1/p' "$_cf" 2>/dev/null | head -1)"
_pmax="$(sed -nE 's/^[[:space:]]*range_end[[:space:]]*=[[:space:]]*([0-9]+).*/\1/p' "$_cf" 2>/dev/null | head -1)"
_pmin="${_pmin:-55001}"; _pmax="${_pmax:-55999}"
r INFO "端口区间取自 ${_cf}：${_pmin}-${_pmax}"
echo "  --- 现有监听端口（落在该区间内的）---"
run bash -c "ss -Htlnp 2>/dev/null | awk '{print \$4}' | grep -oE '[0-9]+\$' | sort -un | awk -v a=${_pmin} -v b=${_pmax} '\$1>=a && \$1<=b'" | sed 's/^/    /'
echo "  --- 现有监听端口（55000 以上）---"
run bash -c "ss -Htlnp 2>/dev/null | awk '{print \$4}' | grep -oE '[0-9]+\$' | sort -un | awk -v a=${_pmin} '\$1>=a'" | sed 's/^/    /'
echo "  --- ip_local_reserved_ports ---"
run sysctl -n net.ipv4.ip_local_reserved_ports 2>/dev/null | sed 's/^/    /'
echo "  --- 候选区间的占用数 ---"
OCC="$(run bash -c "ss -Htln 2>/dev/null | awk '{print \$4}' | grep -oE '[0-9]+\$' | awk -v a=${_pmin} -v b=${_pmax} '\$1>=a && \$1<=b'" | wc -l)"
[[ "$OCC" -eq 0 ]] && r PASS "${_pmin}-${_pmax} 当前无监听" || r WARN "${_pmin}-${_pmax} 有 $OCC 个监听，需换区间"

# ==============================================================================
sec "登录节点地址（内网/公网自动选择要用）"
# ==============================================================================
echo "  --- 本机所有 IPv4 ---"
run bash -c "ip -4 -o addr show scope global | awk '{print \"    \"\$2\" \"\$4}'"
echo "  --- 默认路由 / 网关 ---"
run bash -c "ip route show default | sed 's/^/    /'"
echo "  --- sshd 监听地址与端口 ---"
# 这一行是人要在客户端「端口」那一格里照填的那个数：客户端新建连接时预填 22
#   （SSH 自己的默认），而本站的 SSH 如果不在 22 上，用户得知道填几。
run bash -c "ss -Htlnp 2>/dev/null | grep -E 'sshd' | sed 's/^/    /'"
echo "  --- sshd 相关配置（AllowTcpForwarding / ForceCommand / PubkeyAuthentication）---"
run bash -c "sshd -T 2>/dev/null | grep -iE '^(allowtcpforwarding|permitopen|x11forwarding|pubkeyauthentication|passwordauthentication|gatewayports|permitlisten|forcecommand|allowagentforwarding)' | sed 's/^/    /'"

# ==============================================================================
sec "插件"
# ==============================================================================
#
# 本脚本不假设装了哪个插件 —— 插件是独立项目，站点装了什么由它自己决定。
#   要查的是两件事：
#     ① 插件安装目录里有什么（守护进程扫的就是它）
#     ② 配置里的 default_plugin 指向谁（它决定 bin 去哪个插件的配置里找）
#
# 作业里可执行文件的路径只能在计算节点上确认：登录节点上有没有这个文件，
# 对计算节点不是证据。这里能做的只是把配置里解析出来的值如实打出来，让你拿着
# 它去计算节点核对。
_plugdir="/usr/local/share/slurmate/plugins"
_daemon="/usr/local/sbin/slurmate-sessiond"
# 站点上的一个插件是一棵树 + 一份记录表：
#       <plugins_dir>/<ULID>/        负载原样铺开
#       <plugins_dir>/<ULID>.json    记录表（这次安装的「提交点」）
#   容器（`.splug`）装完就不在盘上了 —— 它只在「作者→站点」与「站点→客户端」
#   这两段路上活着。所以这里不再找 `*.splug`，也不再自己解析那个格式：
#   "这一份对不对"要由守护进程那份实现来答（`--check-plugins`），本脚本只列事实。
if [[ -d "$_plugdir" ]]; then
    n_pl="$(find "$_plugdir" -mindepth 1 -maxdepth 1 -type d ! -name '.*' 2>/dev/null | wc -l)"
    if (( n_pl == 0 )); then
        r INFO "${_plugdir} 里没有插件目录，本站没有安装任何插件"
        r INFO "  这是合法状态（会话能查、能停，只是没有可提交的服务）"
    else
        r PASS "${_plugdir} 里有 ${n_pl} 个插件"
        # 这里同时打 id（ULID）和它在 jobs/ 里那一份作业脚本在不在。
        #
        #   为什么非要打 id：作业脚本一个插件一份，文件名就是 ULID —— 而 ULID 是
        #   一串随机字符，光看 jobs/ 的目录列表认不出谁是谁。这张表就是那份对照，
        #   没有它，"作业脚本到底装齐了没有"在一台真机上无法核对。
        #
        #   「作业侧 （无）」不是故障：那种插件装得上、看得见，但提交不了
        #   （守护进程报 service_kind_no_job）。它对应的状态是合法的。
        #
        #   短名与版本从那棵树里的 plugin.json 读（它就是安装时解出来的
        #     那一份），不经过任何解析器 —— `sed` 抠两个字段不需要懂容器格式。
        _jobsdir="/usr/local/share/slurmate/jobs"
        echo "  --- 各插件的身份 / 记录表 / 作业侧 / 对应的作业脚本 ---"
        run bash -c "for d in '$_plugdir'/*/; do
            [ -d \"\$d\" ] || continue
            i=\$(basename \"\$d\")
            mf=\"\$d/plugin.json\"
            n=\$(sed -n 's/.*\"name\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p' \"\$mf\" 2>/dev/null | head -1)
            v=\$(sed -n 's/.*\"version\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p' \"\$mf\" 2>/dev/null | head -1)
            [ -n \"\$n\" ] || n='（读取失败）'
            [ -n \"\$v\" ] || v='（读取失败）'
            if [ -f '$_plugdir/'\$i'.json' ]; then rec='在'; else rec='没有'; fi
            if [ -f \"\$d/job/start.sh\" ]; then j='有'; else j='（无）'; fi
            s='（没有那份脚本）'
            [ -f '$_jobsdir/'\$i'.sbatch' ] && s='在'
            printf '    %-16s %-9s %-24s 记录表 %-8s 作业侧 %-8s 作业脚本 %s\n' \"\$n\" \"\$v\" \"\$i\" \"\$rec\" \"\$j\" \"\$s\"
        done"
        # 记录表不在 = 那次安装没提交（或者有人手放了一棵树）。这一条
        #    与守护进程对账时的处置逐字同源，所以这里只报、不删。
        # 这一条要真的执行 find：外层若写成 "$(…)"，里面 sh -c 的 $1 会被
        #   本脚本先展开（set -u 下就是「未绑定的变量」）；写成 '\$(…)' 又只
        #   存下一段文本。所以命令替换不裹双引号，由内层 sh 自己取 $1。
        _no_rec="$(
            find "$_plugdir" -mindepth 1 -maxdepth 1 -type d ! -name '.*' \
                -exec sh -c 'test -f "$1.json" || echo "$1"' _ {} \; 2>/dev/null
        )"
        if [[ -n "$_no_rec" ]]; then
            r FAIL "下面这几个插件目录没有记录表（那一次安装没提交完，或者它是人手放进去的）："
            printf '%s\n' "$_no_rec" | sed 's/^/      /'
            r INFO "  它们不会被分发、也不会被读到。重装一次那个插件即可；"
            r INFO "  若那是你手放的源码树，在作者机器上 packer build 打成包再装。"
            r INFO "  本脚本不删它们，那一格可能有你自己放的内容。"
        fi
        _nj="$(ls -1 "$_jobsdir"/*.sbatch 2>/dev/null | grep -c . || true)"
        r INFO "${_jobsdir} 里有 ${_nj} 份作业脚本（应当等于上面「作业侧 有」的个数）"
        # 无主脚本：jobs/ 里有、但没有任何插件的 id 对得上。它仍然是可以被提交的 ——
        # 所以必须被看见，而不是留在那儿等某天有人问"这份是哪个插件的"。
        run bash -c "for jf in '$_jobsdir'/*.sbatch; do
            [ -f \"\$jf\" ] || continue
            b=\$(basename \"\$jf\" .sbatch)
            [ -d '$_plugdir/'\$b ] \
              || printf '    无主的作业脚本（没有插件认领）：%s\n' \"\$jf\"
        done"
        # 这一屏只是事实。判"这一份对不对"（逐份 sha256 + 摘要 + 验签）是
        #   守护进程那份实现的事 —— 判据只能有一份，这里不抄第二遍。
        if [[ -x "$_daemon" ]]; then
            echo "  --- 对账（由守护进程自己的实现判）---"
            run "$_daemon" --check-plugins --plugins-dir "$_plugdir"
        else
            r INFO "判不了「这一份对不对」：${_daemon} 不在（还没部署？）"
        fi
    fi
    # 不该在这儿的东西：一个散落的 `.splug`（放错的成品包）、一个普通文件。
    #   守护进程只认 `<ULID>/` 与 `<ULID>.json`，所以那些东西既不会
    #   被分发、也不会被扫到 —— 留着它们的后果是"一份 root 拥有的、含客户端代码的
    #   副本永久残留而界面上看不见"。
    _stray="$(find "$_plugdir" -mindepth 1 -maxdepth 1 ! -name '.*' ! -name '*.json' -not -type d 2>/dev/null)"
    if [[ -n "$_stray" ]]; then
        r FAIL "${_plugdir} 里有不是插件的东西（站点只认 `<ULID>/` 目录与 `<ULID>.json`）："
        printf '%s\n' "$_stray" | sed 's/^/      /'
        r INFO "  如果是 `.splug`，用 slurmate plugin install 装一次就变成新形状；"
        r INFO "  如果是插件的源码树里的一份，在作者机器上 packer build 打成包；"
        r INFO "  别的什么都要人工确认后删掉，没有任何东西会自动清它们。"
    fi
else
    r INFO "${_plugdir} 不存在，还没部署，或本站没有安装任何插件"
fi

# ==============================================================================
echo
echo "═══════════════════════════════════════════════════════════════"
echo " 探测完成"
echo "═══════════════════════════════════════════════════════════════"
if [[ "$SNAP_GIVEN" -eq 1 ]]; then
    echo " 快照目录: $SNAP_DIR"
    echo "   - nft-ruleset.before  （部署后非干扰比对基线）"
    echo "   - sandbox-test.txt    （沙箱加固可行性实测输出）"
    echo "   - sandbox-probe.sh    （上面那一节在沙箱里跑的那个脚本，原样留着）"
else
    echo " 快照目录已删除（${SNAP_DIR}）：系统里不留中转站。"
    echo "   要留一份部署后比对基线：bash check-cluster.sh <目录>"
fi
echo
echo " 请把以上全部输出复制回传。"
echo "═══════════════════════════════════════════════════════════════"

