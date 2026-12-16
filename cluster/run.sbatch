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
#  run.sbatch — Slurmate 会话作业模板
# ==============================================================================
#
#  由 slurmate-sessiond（root）以目标用户身份提交。
#  本文件必须 root 拥有、0644、用户不可写 —— 这是防注入的关键：
#  用户可控的只有 sbatch 的命令行 flag，脚本内容本身固定。
#
#  本文件里没有任何一个插件的名字。作业里跑什么由插件决定，插件的
#    作业侧代码由安装器（`slurmate plugin install` / `sync`）从
#    `<prefix>/share/slurmate/plugins/*/job/start.sh` 编织进下面那个
#    `# @@SLURMATE_PLUGIN_BLOCKS@@` 标记处。契约见 packer/docs/README.md。
#
#  一个插件一份成品：`<prefix>/share/slurmate/jobs/<ULID>.sbatch`。
#    安装器对每个插件用本模板织一次，只放进那一个插件的块。本文件是
#    模板，它自己不提交（标记处是空的，任何 service_kind 都会以 24 结束）。
#
#    为什么一插件一份、不是所有插件共处一份：同处一个文件时，插件里任何一行
#    不在函数里的代码（一个多余的 `set -e`、一个变量赋值）都会待在主流程
#    中间，在每一个作业里执行 —— 不管用的是哪个插件。一份拆一份之后，
#    一个插件的代码连"被另一个插件的作业解析到"的机会都没有了。
#
#    为什么是装插件那一刻编织、不是运行时 source：sbatch 拿到的是路径，但计算
#    节点上的 slurmd 从自己的 spool 取脚本执行 —— 本系统从来没有让计算节点打开过
#    <prefix>/share/slurmate/ 里任何一个文件。改成运行时 source 会引入本项目
#    有史以来第一个「共享目录对计算节点可见」的前置条件，而那个事实在登录节点
#    上永远验证不出来（文件在那儿必然存在）。编织让不确定性归零，并且把失败点
#    前移到装插件那一刻：一个语法错的插件脚本让安装器当场中止，而不是变成用户的
#    一个失败会话。拆成 N 份没有改变这一点 —— 仍然是同一个时刻把内容写进文件。
#
#  契约：
#    - 只读 SLURMATE_* 环境变量，不接受 argv
#    - 不写 /var/lib/slurmate-session（那是守护进程的）
#    - 退出前必须在 KillWait 内写完墓碑（Slurm 默认 30 秒，见你集群的
#      KillWait 配置；trap 里的工作必须能在这个窗口内做完）
#
#  退出码（本文件添补的几位）：20 无法确定节点 IPv4 / 21 作业日志打不开 /
#    22 候选端口全部失败 / 23 配置要口令却生成不出来 / 24 这份脚本里没有请求的
#    那个服务（下面那道守卫）、或插件的预检没过、或认证方式宿主不认识 /
#    25 插件把服务进程的输出重定向走了（见 svc_stream_ok）/
#    26 插件自己的认证 canary 失败（口令没有生效）/
#    27 插件报告启动成功，却没有写 $SVC_PID
#
#  产出：
#    <家目录>/.slurmate/sessions/job-<id>.json   会话身份、隧道目标、口令
#    <家目录>/.slurmate/sessions/job-<id>.jobhb  作业侧心跳（证明作业还活着）
#    <日志目录>/slurm-<id>.out                   作业日志 · 标准输出
#    <日志目录>/slurm-<id>.err                   作业日志 · 标准错误
#
#    日志目录写死在 `<家目录>/.slurmate/logs`，不是配置项。它必须两边都挂得着：
#      写它的是这里（计算节点），读它的是登录节点上的守护进程 —— 而客户端自己
#      没有任何一条读取路径。"位置"由同一个地方说了算；
#      保留期与总量上限是站点的配置（`log_keep_days` / `log_dir_max_bytes`），
#      由守护进程发进环境（见下面第 1b 节）。
#    这两份日志实时写：宿主的每一行与服务进程的每一行都在产生的那一刻落盘，
#      没有"作业结束才并进来"那回事（见下面第 1 节）。
#
#  安全：
#    口令由【作业自己生成】并写进 0600 的会话文件里，守护进程全程不写用户家目录
#    （共享存储在 systemd 下是只读挂载的，见单元里的 ProtectSystem=strict）。这样 NFS 上的写入方只有用户本人，
#    root 守护进程没有"写用户文件"这条攻击面，也避免了 root 被符号链接诱骗。
# ==============================================================================
# 这里没有 `#SBATCH --job-name=`。作业名由守护进程按插件定
#   （`--job-name=sj-<插件短名>`，见 build_sbatch_argv）—— 而 sbatch 的命令行
#   选项覆盖脚本里的 `#SBATCH`，所以这里写一个固定值就是一句永远不生效的
#   假话：读代码的人会以为作业叫那个名字，而 squeue 里显示的是另一个。
# 这里也没有 `--export` 那一行，理由与上面 `--job-name` 逐字相同：环境变量
#   是由 `build_sbatch_argv` 在命令行上传的（`--export=ALL,SLURMATE_SESSION_ID=…`），
#   而命令行的选项覆盖脚本里的 `#SBATCH` —— 写在这里就是一句永远不生效的假话。
#   而这一句假话比上面那一句更贵：下一个读这份模板的人会以为"环境变量是靠这一行
#     传进去的"，于是调 `build_sbatch_argv` 时漏掉那些 `SLURMATE_*`，而症状是
#     作业里 `: "${SLURMATE_SESSION_ID:?…}"` 当场退出、隔着一层作业日志。
#   反过来删命令行那一个不行：`SLURMATE_AUTH_MODE` / `SLURMATE_SSH_PUBKEY`
#     之类会一起丢，而它们不是"能从环境里继承到"的东西（sbatch 默认只导 `ALL`，
#     这些变量在提交方的环境里根本不存在）。
#SBATCH --nodes=1
#SBATCH --ntasks=1
#SBATCH --no-requeue
# @@SLURMATE_JOB_BOOTSTRAP@@

set -uo pipefail
umask 077

# ─── 0. 参数 ────────────────────────────────────────────────────────────────
: "${SLURMATE_SESSION_ID:?缺少 SLURMATE_SESSION_ID}"
if [[ -z "${SLURMATE_JOB_BOOTSTRAP:-}" ]]; then
    : "${SLURMATE_CANDIDATES:?缺少 SLURMATE_CANDIDATES}"
fi
# 这个作业提供哪种服务。由守护进程在提交时定，取值必须是本站装了作业侧实现的
# 插件短名之一。这里没有缺省值 —— 一个缺省值就是"某个插件比较特殊"的另一种写法。
: "${SLURMATE_SERVICE_KIND:?缺少 SLURMATE_SERVICE_KIND}"
# 认证方式。由守护进程按【当前插件】的配置定：password（宿主生成口令）/
# publickey（客户端随提交带上来一把公钥）/ none。同样没有缺省值 —— 少一个变量
# 就静默降级成 none，那是fail-open，而这个会话唯一的实质保护就是认证。
: "${SLURMATE_AUTH_MODE:?缺少 SLURMATE_AUTH_MODE}"

# 分区可能为空串：守护进程在"分区权限查不到"时缺省提交会退化成不带 -p，
# 由 Slurm 的默认分区兜底。也可能是一列（逗号分隔）：那是交给 `-p` 的候选，
# 落到哪个由 Slurm 挑。两种都是"提交那一刻不知道"，不是"没有分区"。
#
# 而作业自己手里有答案：`$SLURM_JOB_PARTITION` 是 Slurm 分给它的那个分区。
# 会话文件与日志记它，不记那个请求 —— 那个文件是"这条会话是什么"的记录，
# 不是"我们当初要了什么"的记录。
SLURMATE_PARTITION="${SLURMATE_PARTITION:-}"
SESSION_PARTITION="${SLURM_JOB_PARTITION:-$SLURMATE_PARTITION}"
SLURMATE_CPUS="${SLURMATE_CPUS:-0}"
SLURMATE_MEM="${SLURMATE_MEM:-}"
# 请求的 GRES，写法就是交给 sbatch 的那个串（`gpu:a100:2` / `mps:100`），
# 空串 = 没要。只是记进日志与会话文件，不做任何判断 —— 请求与分配是
# 两件事，而分配是 Slurm 的事（每个节点实际给了几张，看 `squeue -o "%b"`）。
# 变量名与守护进程 `op_submit` 里那一行是一份契约，改一处就要改两处。
SLURMATE_GRES="${SLURMATE_GRES:-}"
SLURMATE_PASSWORD_BYTES="${SLURMATE_PASSWORD_BYTES:-12}"
SLURMATE_SESS_DIR="${SLURMATE_SESS_DIR:-$HOME/.slurmate/sessions}"
SLURMATE_LOG_DIR="${SLURMATE_LOG_DIR:-$HOME/.slurmate/logs}"
SLURMATE_PORT_MIN="${SLURMATE_PORT_MIN:-61000}"
SLURMATE_PORT_MAX="${SLURMATE_PORT_MAX:-65534}"
# 客户端的公钥（一行 OpenSSH 格式）。宿主不认识它的含义 —— 需要公钥的插件在
# 自己的清单里声明 `contributes.submitPubkey`，作业侧由那个插件自己读这个变量。
# 不需要公钥的插件下它是空串。
#
# 公钥不是秘密，走环境变量没有后果（与"口令绝不走环境变量"是两回事 —— 那条的
#   理由是 `scontrol show job` 会显示 Environment）。这个区别要留在注释里，
#   否则下一个人会把它当成同类问题"修掉"。
SLURMATE_SSH_PUBKEY="${SLURMATE_SSH_PUBKEY:-}"

JOB_ID="${SLURM_JOB_ID:?不在 Slurm 作业环境中}"
NODE="${SLURMD_NODENAME:-$(hostname -s)}"
MY_UID="$(id -u)"
MY_USER="$(id -un)"
SESS_FILE="${SLURMATE_SESS_DIR}/job-${JOB_ID}.json"
JOBHB_FILE="${SLURMATE_SESS_DIR}/job-${JOB_ID}.jobhb"
# 计算节点上唯一的临时文件落点。用 mktemp -d 建私有目录而不是可预测的
# /tmp/slurmate-<jobid>：作业号能从 squeue 公开看到，同一节点上的其他租户可以在
# 作业启动前抢先创建那个路径（做成符号链接或 FIFO），让受害进程往攻击者指定的
# 地方写、或直接挂死。
#
# 它不是日志的落点。日志走 Slurm 抓的那两个文件（见下面第 1 节）——
#   放在这里的东西登录节点看不见，而"作业跑着的时候能看见日志"正是要的东西。
LOCAL_LOG_DIR="$(mktemp -d /tmp/slurmate-XXXXXX 2>/dev/null || true)"
if [[ -n "$LOCAL_LOG_DIR" ]]; then
    chmod 700 "$LOCAL_LOG_DIR" 2>/dev/null || true
fi
STARTED_AT="$(date +%s)"

# 服务的 pid。名字是通用的（`SVC_` 而不是某个插件的前缀），因为心跳的存活门、
# cleanup 的杀进程、以及最后的 `wait` 这三处都是插件无关的 —— 它们只需要一个
# 「服务进程」，不需要知道那是谁。每个插件的 start_* 有义务在成功时写它。
SVC_PID=""
JOBHB_PID=""
SVC_PORT=""
SVC_PORTS=()
NODE_IP=""
AUTH_MODE="none"
AUTH_PASSWORD=""

# 插件往会话文件里加的字段（键 → 值）。值由宿主统一转义 —— 让每个插件自己拼
# JSON 片段就等于把转义责任推给每一个插件，而转义写错的下场是整份会话文件解析
# 不了（会话永远登记不上，而根因在一个字都没提转义的地方）。
#
# 键名是跨语言契约：守护进程按 SESSION_FILE_FIELDS 白名单读它，客户端按
#   键名取用。作业侧加一个新键而守护进程忘了登记，症状是那个字段凭空消失、
#   谁都不报错 —— test-sessiond-logic.py 第 20 节钉着这条。
declare -A PLUGIN_SESSION_FIELDS=()

TOMBSTONE_WRITTEN=0

# ─── 1. 日志 ────────────────────────────────────────────────────────────────
#
# 作业的输出只有一处：Slurm 给的那两个文件。
#
#     sbatch -o <日志目录>/slurm-<作业号>.out \
#            -e <日志目录>/slurm-<作业号>.err --open-mode=append
#
# 宿主自己写的每一行、以及服务进程写的每一行，都落在它们上面，产生的那一刻
# 就落盘。分成两份是按流分：`.out` 是标准输出，`.err` 是标准错误 ——
# "哪一条是抱怨"这件事由流本身说，不靠"行首有『错误：』"那种约定。
#
# 从前不是这样，这里删掉的是一整套机制。从前宿主有"节点本地日志 + 往 NFS
#    补写"两份，而服务进程的输出由插件重定向到它自己的文件、只在作业结束时
#    由 `cleanup_<短名>` 取尾部 200 行并回来。后果是：作业跑着的时候，服务的
#    输出在站点上根本看不到 —— 而"作业起不来了，为什么"恰恰是那十几分钟里
#    最需要回答的问题。那套东西连同它的水位（`NFS_SYNCED_LOCAL`）、
#    `$LOCAL_LOG` / `$NFS_LOG` 两个契约变量、以及"服务进程不许写 LOCAL_LOG"
#    那条禁令（它存在的唯一理由是水位会错位）一起删掉了。
#
# `exec` 这一句是实时性的前提：
#
#   · bash 的 `printf` 一次 `write(2)` 直接落到文件上，中间没有缓冲，也不经过
#     slurmstepd 那一跳。（服务进程自己的 libc 仍然按 4 KiB 块缓冲 —— 那是服务
#     自己的事，与输出接到哪里无关，重定向到文件时也一样。）
#   · `>>` 开出来的是 O_APPEND，而 `sbatch --open-mode=append` 是同一件事的
#     另一半：Slurm 自己也握着这两个文件。两边都必须是 append —— 否则 Slurm 那一侧
#     的 fd 带着自己的偏移量，它收尾时的那一次写会盖掉文件开头。
#
# 目录必须在脚本开始之前就存在（`-o` 是 Slurm 在跑脚本之前打开的）。守护
#   进程建不了它 —— systemd 单元把整个文件系统挂成只读（ProtectSystem=strict），
#   那是"root 身上没有『写用户文件』这条攻击面"那层保护，不该为了这个破掉。所以那一
#   步由客户端在连上站点时做（`backend-ssh.js` 的 `PREPARE_CMD`，一次连接一次）。
#   这里再 `mkdir -p` 一次是兜底 —— 目录被谁删掉之后，下一个作业会把它补回来，
#   而不是让此后每一次提交都起不来。
mkdir -p "$SLURMATE_SESS_DIR" "$SLURMATE_LOG_DIR" 2>/dev/null || true
# `mkdir -p` 只对新建生效：一个从前用宽松 umask 建出来的目录会一直保持原模式。
#   本系统只保证 `.slurmate` 及其子目录，家目录不碰（用户 2026-10-18 拍板）。
chmod 700 "$HOME/.slurmate" "$SLURMATE_SESS_DIR" "$SLURMATE_LOG_DIR" 2>/dev/null || true
OUT_LOG="${SLURMATE_LOG_DIR}/slurm-${JOB_ID}.out"
ERR_LOG="${SLURMATE_LOG_DIR}/slurm-${JOB_ID}.err"

# 先探一次可写性再 `exec`：`exec` 的重定向失败会让整个 shell 当场退出，而那时
# 连一句"为什么"都没地方写。探过之后 `exec` 不可能失败（除非并发有人把目录删了）。
if ! { : >> "$OUT_LOG"; } 2>/dev/null || ! { : >> "$ERR_LOG"; } 2>/dev/null; then
    printf '%s [slurmate/%s] 作业日志打不开：%s，这个目录存在吗、可写吗？\n' \
        "$(date -Is)" "$JOB_ID" "$SLURMATE_LOG_DIR" >&2
    exit 21
fi
exec 1>>"$OUT_LOG" 2>>"$ERR_LOG"

# 宿主自己的日志行。只写一处，不双写 —— 这条流就是文件。
log() {
    printf '%s [slurmate/%s] %s\n' "$(date -Is)" "$JOB_ID" "$*"
}

# 出事的那几行走 stderr（，`.err`）。不是把 `log` 加个前缀：那样两份文件里都会
# 混着同一种行，"打开 `.err` 就能看到全部问题"这条性质就没了。
log_err() {
    printf '%s [slurmate/%s] %s\n' "$(date -Is)" "$JOB_ID" "$*" >&2
}

# ─── 1b. 日志的保留期与总量上限 ─────────────────────────────────────────────
#
# 两条都是插件无关的，也都只碰这个目录里我们自己那两个名字。
#
# ① 7 天：删掉 7 天前的整份。
#    跑在这里而不是守护进程的定时器里，因为它是按用户的策略，而守护进程为了
#    "root 不写用户文件"把共享家目录挂成了只读 —— 它删不掉。放在作业里还顺带对上
#    了"没有新作业，没有新增长"。
#
# ② 整个目录 10 GiB：超了就从最老的开始删，删到不超为止。
#    为什么是"目录总量"而不是"单份文件的上限"：正在被写入的文件截不了。
#      写者握着那个 inode，`mv` 改不了它接下来写哪儿、`truncate` 只会把尾部切掉
#      （我们要留的恰恰是尾部）。所以"单份截断"这条路上没有正确的做法 ——
#      换一条能做的：总量超了就按时间淘汰整份。
#    于是失控的服务最坏只能吃掉这 10 GiB，而这只影响日志目录、不影响用户的
#      家目录配额里别的东西。
#    当前这个作业自己的两份永远不动：它们是正在写的，删掉就等于"作业还在跑，
#      日志凭空没了"。越界时先淘汰别人的，实在只有自己那一份超了，就让它超着。
# 两个数由站点的配置给（`log_keep_days` / `log_dir_max_bytes`，缺省 7 天 / 10 GiB），
#   守护进程在提交时把它们发进作业的环境；`:-` 那两处兜底是给"没经过 op_submit 的
#   调用方"用的（测试里那几节直接跑这个脚本），别删。用户注入不了：作业的环境由
#   守护进程给。
# 环境变量那两个值必须是纯十进制（`(( total > … ))` 吃不下 `10G`）。
JOB_LOG_KEEP_DAYS="${SLURMATE_LOG_KEEP_DAYS:-7}"
JOB_LOG_DIR_MAX_BYTES="${SLURMATE_LOG_DIR_MAX_BYTES:-10737418240}"

# 日志目录里我们自己那些文件的总字节数。
job_log_dir_bytes() {
    local f n=0 sz
    for f in "$SLURMATE_LOG_DIR"/slurm-*.out "$SLURMATE_LOG_DIR"/slurm-*.err; do
        [[ -f "$f" ]] || continue
        sz="$(stat -c %s "$f" 2>/dev/null || echo 0)"
        [[ "$sz" =~ ^[0-9]+$ ]] || continue
        n=$(( n + sz ))
    done
    printf '%s' "$n"
}

log_housekeeping() {
    # ① 7 天前的整份删掉。`-maxdepth 1` + 名字白名单：只碰我们自己那两个形状。
    find "$SLURMATE_LOG_DIR" -maxdepth 1 -type f \
         \( -name 'slurm-*.out' -o -name 'slurm-*.err' \) \
         -mtime "+${JOB_LOG_KEEP_DAYS}" -delete 2>/dev/null || true

    # ② 总量超了就淘汰最老的。
    # 名单只列一次（`ls -1tr` 由旧到新），总量在循环外算一次、每删一个减一次。
    #   在循环条件里重算总量、或者每轮重新 `ls` 一遍的话，第一次撞上限（积了几千份）
    #   会把整个目录反复 stat 几千遍 —— 而那正是最需要它跑得快的一次。
    local total f sz
    total="$(job_log_dir_bytes)"
    (( total > JOB_LOG_DIR_MAX_BYTES )) || return 0
    while IFS= read -r f; do
        (( total > JOB_LOG_DIR_MAX_BYTES )) || break
        sz="$(stat -c %s "$f" 2>/dev/null || echo 0)"
        rm -f -- "$f" 2>/dev/null || continue
        [[ "$sz" =~ ^[0-9]+$ ]] && total=$(( total - sz ))
        log "日志目录超过 ${JOB_LOG_DIR_MAX_BYTES} 字节，删掉了最老的一份：$f"
    done < <(ls -1tr "$SLURMATE_LOG_DIR"/slurm-*.out "$SLURMATE_LOG_DIR"/slurm-*.err \
                 2>/dev/null | grep -v -x -e "$OUT_LOG" -e "$ERR_LOG" || true)
    return 0
}

# 每 60 秒看一眼。周期不影响任何一条判据：保留期是天粒度，总量上限是"超了才动"。
# 它在 cleanup 里被收掉（与 JOBHB_PID 同一个形状），不是靠"父进程死了自己退出"。
HOUSEKEEPING_PID=""
( while sleep 60; do log_housekeeping; done ) &
HOUSEKEEPING_PID=$!

is_ipv4() { [[ "${1:-}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; }

# ─── 2. 原子写（NFSv4 的 RENAME 是服务端原子的）─────────────────────────────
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
# 口令写在这里（文件是 0600、属主本人），同节点其他用户读不到；
# 客户端通过守护进程的 status 或直接读本文件取得它。
write_session() {
    local state="$1" ec="$2"
    local extra="" k
    # 插件加的字段。用 `${#arr[@]}` 而不是直接展开 —— 空数组在 `set -u` 下的展开
    # 在 bash 4.3 及更早是错误，而计算节点的 bash 版本不由我们决定。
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

write_jobhb() {
    [[ -n "$SVC_PID" ]] || return 0
    kill -0 "$SVC_PID" 2>/dev/null || return 0
    write_atomic "$JOBHB_FILE" \
        "$(printf '{"job_id":%s,"at":%s,"service_pid":%s}\n' "$JOB_ID" "$(date +%s)" "$SVC_PID")"
}

# ─── 2a-2. 清扫自己那些已经不在队列里的会话文件 ─────────────────────────────
#
# 控制器不删除用户家目录中的会话文件，过期文件由作业侧在这里清扫。
#   被取消或硬杀的作业留下的文件会一直留着，而会话文件里可能有口令，插件还可能
#   往里塞它自己的字段，所以每个新作业开头扫一遍。
#
# 判据用 Slurm 自己的队列，不用时间：只删【本人】的、且那份作业已经不在
#   `squeue` 里的。时间判据会删掉一个跑得久的会话正在用的文件，而这个集群的
#   TimeLimit 是 183 天，那不是假想的场景。
# 再留一段最小年龄：作业刚退出那一刻，墓碑正等着守护进程来读（它据此立刻释放，
#   而不是干等一个 enroll 周期）。十分钟够它读几百遍。
# 只扫自己那一份清单：家目录是同一个用户自己的，别人的文件名不该出现在这里，
#   出现了也不动它。
SESS_SWEEP_MIN_AGE_MIN=10
sweep_stale_sessions() {
    local live p base jid n=0
    live="$(squeue -h -u "$MY_USER" -o '%i' 2>/dev/null)" || return 0
    # 问不到就当没这回事。列表为空只可能是那条命令失败 —— 我们自己此刻就在
    #   队列里。把"问不到"当成"都不在跑"，下一个条件就会删掉正在用的会话文件。
    [[ -n "$live" ]] || return 0
    for p in "$SLURMATE_SESS_DIR"/job-*.json "$SLURMATE_SESS_DIR"/job-*.jobhb; do
        [[ -e "$p" ]] || continue
        base="${p##*/}"
        jid="${base#job-}"
        jid="${jid%%.*}"
        [[ "$jid" =~ ^[0-9]+$ ]] || continue
        [[ "$jid" == "$JOB_ID" ]] && continue
        grep -qx -- "$jid" <<<"$live" && continue
        [[ -n "$(find "$p" -maxdepth 0 -mmin "+$SESS_SWEEP_MIN_AGE_MIN" 2>/dev/null)" ]] \
            || continue
        rm -f -- "$p" 2>/dev/null && n=$(( n + 1 ))
    done
    (( n > 0 )) && log "清扫：删掉了 $n 份已经不在队列里的会话文件"
    return 0
}

# ─── 2b. 服务进程的输出必须还在作业自己的那条流上 ───────────────────────────
#
# 这一条是"插件想把输出藏起来也藏不成"那个要求的落点。
#
# 契约要求 `start_<短名>` 起的服务继承宿主的 stdout/stderr —— 那两条流就是
# Slurm 抓的 `.out` / `.err`（见第 1 节）。插件若把它们重定向到自己的文件里，
# 服务的输出在站点上就一个字都看不到，而且不报错：界面上是"作业起来了，
# 日志只有宿主那几行"，看起来完全正常。
#
# 判据是 `/proc/<pid>/fd/N` 与宿主自己的 `fd/N` 是不是同一个对象，不是去扫
#   插件的源码：扫 shell 扫不干净（变量、`exec 3>`、命令替换、函数的间接调用，
#   写法无穷无尽），而内核里那张 fd 表骗不过去 —— 重定向之后它就是一个不同的
#   文件，没重定向就逐字相同（管道是 `pipe:[N]`，子进程继承的正是同一个 N）。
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

# ─── 3. 节点 IPv4 ───────────────────────────────────────────────────────────
# 必须是【字面 IPv4】，且要与登录节点解析到的一致 —— 否则 nft 的 ip daddr
# 不匹配，ACL 静默失效（策略是 accept，没有任何人会发现问题）。
#
# 以 Slurm 的 NodeAddr 为权威，【不要】用 DNS / getent：Debian/Ubuntu 系
# 默认的 /etc/hosts 有一条 `127.0.1.1 <本机主机名>`，于是计算节点上
# `getent hosts <自己的节点名>` 会返回回环地址而不是真实的集群地址。
detect_node_ip() {
    local ip=""
    if command -v scontrol >/dev/null 2>&1; then
        ip="$(scontrol show node "$NODE" 2>/dev/null \
              | sed -n 's/.*NodeAddr=\([^ ]*\).*/\1/p' | head -n1)"
    fi
    if ! is_ipv4 "$ip"; then
        # 兜底：本机全局地址里【只有一个】IPv4 时就用它。
        #   从前这一条是按集群网段的前缀去筛（挑落在网段里的那一个），而那个配置
        #   键随 0.23 删掉了 —— 客户端与守护进程都不再有"集群网段"这个概念。
        #   没有网段可筛之后，"只有一个"是唯一站得住的判据：两个以上时挑哪一个
        #   都是猜，而这里猜错的后果是 ACL 落在一个错的地址上（链的策略是
        #   accept，没有报错、没有日志、没有任何人会发现问题）。
        #   多于一个就照旧失败 —— 上面那两句已经把是哪一种说清了。
        local cand n
        cand="$(ip -4 -o addr show scope global 2>/dev/null \
                | awk '{print $4}' | cut -d/ -f1 | sort -u)"
        n="$(printf '%s\n' "$cand" | grep -c '[0-9]')"
        if [[ "$n" == "1" ]]; then
            ip="$cand"
        fi
    fi
    is_ipv4 "$ip" || return 1
    printf '%s' "$ip"
}

# ─── 4. 端口探测 ────────────────────────────────────────────────────────────
port_free() {
    local p="$1"
    if command -v ss >/dev/null 2>&1; then
        ss -Htln "sport = :$p" 2>/dev/null | grep -q . && return 1
    fi
    # 真正 bind 一次确认（能挡掉 ss 看不到的情况）
    if [[ -x /usr/bin/python3 ]]; then
        /usr/bin/python3 -c '
import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
try:
    s.bind(("0.0.0.0", int(sys.argv[1])))
except OSError:
    sys.exit(1)
finally:
    s.close()
' "$p" 2>/dev/null || return 1
    fi
    return 0
}

# ─── 4b. 插件分派（作业侧）──────────────────────────────────────────────────
#
# 下面这个标记之后是 安装器生成的：它把每个插件的 job/start.sh 拼在
#   那里。计算节点因此只读这一个文件。
#
# 契约（packer/docs/README.md 是权威版本）：
#   · 插件必须定义 start_<短名>（短名里的 `-` 写成 `_`）
#   · 可选 precheck_<短名> / cleanup_<短名> / service_ports_<短名>，宿主探测到才调
#   · 其余函数一律用 _<短名>_ 前缀 —— 不许遮蔽宿主自己的函数
#     （log / cleanup / write_session / pick_port_and_start …）。一份作业脚本里
#     只有一个插件，所以这已经不是"插件之间互相覆盖"的问题了；但插件盖掉宿主的
#     函数仍然是静默的，症状会是"清理没跑"「日志丢了」这类指不回任何一个
#     文件的现象。安装器在编织前断言这一条。
#   · 插件往会话文件加的字段写进 PLUGIN_SESSION_FIELDS（宿主负责转义）
#
# 宿主自己的函数都是没有后缀的动词（log / cleanup / write_session /
# pick_port_and_start …），与插件那套后缀命名不会撞。
#
# 未定义 → 返回 3。「没有这个钩子」与「钩子失败了」必须分开：合并的话，一个
# 没有预检的插件会被当成预检失败而被拒。
plugin_call() {
    local fn="${1}_${SLURMATE_SERVICE_KIND//-/_}"; shift
    declare -F "$fn" >/dev/null 2>&1 || return 3
    "$fn" "$@"
}

# 插件要几个服务端口。可选钩子 service_ports_<短名> 往 stdout 打一个正整数；
#   没有这个钩子时按 1 个（老插件）。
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

# 宿主自己的这个函数必须不以 `start_` 开头：`plugin_names` 是靠
#   `compgen -A function start_` 反推这份脚本里有哪个服务的，而这个函数叫
#   `start_service` 时会混进去，让错误信息里多出一个叫 "service" 的假服务；
#   更糟的是它会让下面那道"脚本里有没有请求的服务"的检查在一个
#   `service_kind=service` 时误判通过。
host_start_service() { plugin_call start "$@"; }

# 这份作业脚本里有作业侧实现的服务。从编织进来的函数名反推 —— 它们只可能由
# 安装器生成，所以这就是真相，不需要再传一份下来。
#
# 一个插件一份成品之后，正常情况这里恰好一个名字，而且就等于
#   $SLURMATE_SERVICE_KIND。它因此换了角色：从"本站装了哪几个"变成
#   "这份脚本和请求的服务对不对得上"的判据 —— 下面那道守卫靠它兜住
#   "守护进程选错了脚本"（提交了 A，跑起来的是 B）这个失败模式。
plugin_names() {
    local f out=""
    for f in $(compgen -A function start_); do
        out="$out ${f#start_}"
    done
    printf '%s' "${out# }"
}

# ─── 4c. 控制连接辅助进程（新流程）─────────────────────────────────────────
#
# 引导信息存在一个不导出的 shell 变量里；只传给辅助进程的环境，插件服务不继承。
# 辅助进程写在本作业的私有临时目录里，不写用户家目录。
JOBCTL_HELPER_PID=""
USE_CONTROL=0
if [[ -n "${SLURMATE_JOB_BOOTSTRAP:-}" ]]; then
    USE_CONTROL=1
fi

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


def elog(text):
    sys.stderr.write("jobctl: %s\n" % text)
    sys.stderr.flush()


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
START_TIMEOUT = float(payload.get("start_timeout", 120))
PING_INTERVAL = float(payload.get("ping_interval", 30))
IDLE_TIMEOUT = float(payload.get("idle_timeout", 180))
SESSION_ID = os.environ.get("SLURMATE_SESSION_ID", "")
JOB_ID = int(os.environ.get("SLURM_JOB_ID", "0") or 0)
RESTART = int(os.environ.get("SLURM_RESTART_NUMBER", "0") or 0)
NODE = os.environ.get("SLURMATE_JOB_NODE", "") or (
    os.environ.get("SLURMD_NODENAME", "") or socket.gethostname().split(".")[0])
NODE_IP = os.environ.get("SLURMATE_JOB_NODE_IP", "")


class Client(object):
    def __init__(self):
        self.sock = None
        self.inbuf = b""
        self.next_id = 1
        self.deadline = time.monotonic() + START_TIMEOUT
        self.register_payload = None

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
        resync = False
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
                    if resync:
                        ar = self.request({"type": "port_acquire",
                                           "slot": slot},
                                          self._wait_timeout())
                        if ar.get("type") == "port_grant":
                            current[slot] = int(ar.get("port", 0))
                        elif ar.get("type") == "port_failed":
                            return {"ok": False, "stage": "port",
                                    "code": ar.get("code", "no_port"),
                                    "detail": ar.get("detail", "")}
                        elif ar.get("type") == "error":
                            return self.error_result(ar, "port")
                        else:
                            return {"ok": False, "stage": "port",
                                    "code": "bad_response",
                                    "detail": "端口申请应答不合法"}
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
                resync = False
                out = [done[i] for i in range(count)]
                return {"ok": True, "stage": "port", "ports": out,
                        "port": out[0]["port"], "attempt": out[0]["attempt"],
                        "port_list": ",".join(str(x["port"]) for x in out)}
            except Retry as exc:
                self.close()
                if exc.code == "lease_expired":
                    return self.acquire_loop(count)
                resync = True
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
                resync = True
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
        self.register_payload = data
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

    def keepalive(self):
        data = self.register_payload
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
                    # 空闲等待到点只是该发下一拍了，不是连接断了。把它当成
                    # 断线会让辅助进程每次空闲都重连并重发登记，登记又刷新
                    # 心跳列，于是看护者离线也会一直被续命。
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
                client.keepalive()
                return
        else:
            emit({"ok": False, "stage": "connect", "code": "bad_request",
                  "detail": "不认识的命令"})


main()
PYCTL
    chmod 700 "$LOCAL_LOG_DIR/jobctl.py" 2>/dev/null || true
    local boot="$SLURMATE_JOB_BOOTSTRAP"
    unset SLURMATE_JOB_BOOTSTRAP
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
    local req="$1" resp="" t="${SLURMATE_JOB_START_TIMEOUT:-120}"
    (( t = t + 15 )) || t=135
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

# @@SLURMATE_PLUGIN_BLOCKS@@

pick_port_and_start() {
    local p n_total=0 n_range=0 n_busy=0 n_fail=0
    # 两种分隔符都收：
    #   `;` —— 守护进程现在用的（因为它可以完好穿过 sbatch 的 --export）
    #   `,` —— 滚动升级期间由旧守护进程提交的作业。那些作业的候选表本来就已经
    #          被 Slurm 按逗号截断成一个值了（实测），但至少别让它再炸一次。
    IFS=',;' read -ra _cands <<< "$SLURMATE_CANDIDATES"
    for p in "${_cands[@]}"; do
        n_total=$((n_total + 1))
        [[ "$p" =~ ^[0-9]+$ ]] || { log "候选 '$p' 不是数字，跳过"; n_range=$((n_range + 1)); continue; }
        if (( p < SLURMATE_PORT_MIN || p > SLURMATE_PORT_MAX )); then
            log "候选 $p 不在允许区间 ${SLURMATE_PORT_MIN}-${SLURMATE_PORT_MAX}，跳过"
            n_range=$((n_range + 1)); continue
        fi
        if ! port_free "$p"; then
            log "端口 $p 已被同节点其他作业占用，试下一个"
            n_busy=$((n_busy + 1)); continue
        fi
        if host_start_service "$p"; then
            # 契约：start_ 成功时必须把服务进程的 pid 写进 $SVC_PID。
            #   没写的话，后面每一处（流检查、cleanup、wait）都拿不到它，
            #   而症状是作业安静地起不来 —— 日志里没有一句指回这个文件。
            if [[ -z "$SVC_PID" ]]; then
                log_err "插件报告启动成功，却没有写 \$SVC_PID。"
                log_err "  契约要求在 start_<短名> 成功时把服务进程的 pid 写进它"
                log_err "  （作业侧心跳的存活门、cleanup 与主流程最后的 wait"
                log_err "  三处都读它）。这个会话不会继续。"
                write_session "failed" 27 || true
                exit 27
            fi
            # 服务起来了，但它的输出还在不在作业的那条流上？（见 svc_stream_ok）
            #   不在了就当场判失败并以 25 结束，不试下一个端口 —— 这是插件的
            #   缺陷，换端口不会好，而"悄悄跑起来、日志一个字都没有"才是最难查的。
            local _bad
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
            SVC_PORT="$p"
            return 0
        fi
        n_fail=$((n_fail + 1))
    done
    # 明确区分失败原因，否则只看到一句"全部失败"会很难排查
    log "候选端口全部失败: 共 ${n_total} 个（区间外 ${n_range} / 被占用 ${n_busy} / 启动失败 ${n_fail}）"
    return 1
}

# ─── 5. 清理 ────────────────────────────────────────────────────────────────
# 必须在 KillWait 内完成（Slurm 默认 30 秒）。只做一件要紧事：写墓碑，
# 让守护进程立刻知道会话结束。超时的后果是 SIGKILL，墓碑写不下去，
# 会话要多等一个 orphan 周期才回收。
#
# 日志不在这条路上做任何搬运 —— 它从一开始就是实时写的（见第 1 节）。
#   从前这里有一段"把节点本地日志补齐到 NFS"，那是"日志先写本地、结束才并回来"
#   那套设计的收尾；日志改成 Slurm 直接抓之后，它连同它依赖的水位一起删掉了。
cleanup() {
    local rc="${1:-$?}"
    trap - EXIT TERM INT HUP USR1

    if [[ -n "$JOBHB_PID" ]]; then
        kill "$JOBHB_PID" 2>/dev/null || true
    fi
    if [[ -n "$HOUSEKEEPING_PID" ]]; then
        kill "$HOUSEKEEPING_PID" 2>/dev/null || true
    fi
    if [[ -n "${JOBCTL_HELPER_PID:-}" ]]; then
        kill "$JOBCTL_HELPER_PID" 2>/dev/null || true
    fi
    if [[ -n "$SVC_PID" ]] && kill -0 "$SVC_PID" 2>/dev/null; then
        kill -TERM "$SVC_PID" 2>/dev/null || true
        sleep 2
        kill -0 "$SVC_PID" 2>/dev/null && kill -KILL "$SVC_PID" 2>/dev/null || true
    fi

    # 墓碑：守护进程据此立刻释放。只在确实登记过之后才写。
    if [[ -n "$SVC_PORT" && "$TOMBSTONE_WRITTEN" -eq 0 ]]; then
        TOMBSTONE_WRITTEN=1
        write_session "exited" "$rc" || true
    fi

    # 删除口令：清掉子进程环境里的 PASSWORD（会话文件里的那份由客户端会话结束时
    # 随文件一起失效；作业进程本身即将退出）
    unset PASSWORD

    log "清理完成 rc=$rc"

    # 插件自己的收尾。与日志没有关系了 —— 服务的输出从一开始就实时落在
    #   作业日志上（`.out` / `.err`），没有"结束时并进来"这一步，因此也没有
    #   "必须排在宿主最后一行之后"这种位置约束。留在这里的是插件自己的收尾
    #   （删临时文件、通知某个外部系统之类）。
    # `|| true`：插件钩子出错不该拦住墓碑之后的任何事。而墓碑在上面已经写完了。
    plugin_call cleanup || true

    # 最后再看一眼保留期与总量上限 —— 这个作业自己那两份始终在名单外（见 1b）。
    log_housekeeping

    # 删掉私有的临时目录。这里的东西登录节点看不见（那是它被选作临时落点的
    # 原因），所以删它不会动到作业日志一个字。
    [[ -n "$LOCAL_LOG_DIR" && -d "$LOCAL_LOG_DIR" ]] && rm -rf "$LOCAL_LOG_DIR" 2>/dev/null

    # 这里【不删】会话文件。墓碑就写在它里面，守护进程要读它才知道这个会话
    #   已经结束了（读的是 `state` 与 `exit_code`），删早了那个信号就没了。
    #   控制器不碰用户家目录；过期文件由下一次作业开头那一次清扫兜住，
    #   见 sweep_stale_sessions()。
    exit "$rc"
}

trap 'cleanup $?' EXIT
trap 'log_err "收到 SIGTERM（可能是 scancel）"; exit 143' TERM
trap 'log_err "收到 SIGINT"; exit 130' INT
trap 'log_err "收到 SIGHUP"; exit 129' HUP
# 守护进程在续期失败/即将到期时用 SIGUSR1 通知作业（作业自身无法延长 TimeLimit，
# 只有 root 可以，所以这只是个提示信号，用来让日志和会话文件反映状态）
trap 'log_err "收到 SIGUSR1：作业即将到期"; [[ -n "$SVC_PORT" ]] && write_session "near_expiry" 0' USR1

# ─── 6. 主流程 ──────────────────────────────────────────────────────────────
log "启动 session=$SLURMATE_SESSION_ID job=$JOB_ID node=$NODE" \
    "partition=${SESSION_PARTITION:-（Slurm 默认）} cpus=$SLURMATE_CPUS mem=${SLURMATE_MEM:-?} gres=${SLURMATE_GRES:-（不占）}" \
    "service=$SLURMATE_SERVICE_KIND"
if (( USE_CONTROL )); then
    log "服务端口由控制器在作业运行节点上分配"
else
    log "候选端口: $SLURMATE_CANDIDATES"
fi

NODE_IP="$(detect_node_ip)" || {
    log_err "无法确定节点 IPv4，退出（ACL 依赖字面 IP，宁可不启动）"
    exit 20
}
log "节点 IPv4 = $NODE_IP"

# 这份作业脚本里必须有请求的那个服务。守护进程在提交时就按插件表校验过（不认识、
# 没开、没有作业侧，三种都有自己的错误码），所以这里是最后一道网，兜的是另外两件事：
#
#   · 织作业脚本那一刻选错了 —— 一个插件一份成品，脚本路径是按插件算出来的，
#     但那段接线一旦出错，症状会是"提交了 A、跑起来的是 B"，隔着一层作业日志；
#   · 手工直接 sbatch 本文件（或某一份成品）。
#
# 没有这道网的话，唯一的替代是作业跑完所有候选端口之后报一句"全部失败" ——
# 那指不回根因。
if ! declare -F "start_${SLURMATE_SERVICE_KIND//-/_}" >/dev/null 2>&1; then
    log_err "这份作业脚本里没有服务 '$SLURMATE_SERVICE_KIND' 的作业侧实现"
    log "      这份脚本里有的是：$(plugin_names)（短名里的 - 在函数名里写作 _）"
    log "      一个插件一份作业脚本，文件名是它的 ULID。两者不一致说明"
    log "      提交时选错了脚本，或者这份脚本是旧版本留下的。"
    log "      跑一次 slurmate plugin sync 会按当前插件表重新生成它们。"
    write_session "failed" 24 || true
    exit 24
fi

# 口令生成。宿主只知道这件事：配置要了口令就生成一个 —— 这是通用机制，
# 与是哪个插件无关。
#
# 为什么要有口令：nft ACL 的 hook 点是登录节点的 output 链，拦得住"登录节点上
# 别人连你的端口"，拦不住"另一个作业恰好调度到同一台计算节点后直接 curl
# 你的端口"（那条流量不经过登录节点）。--auth none 意味着同节点任何人一个
# curl 就完整拿到你的服务。站点可把某个插件的 auth_mode 配成 none 退回。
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

# 插件的预检。放在写 "starting" 之前：一旦不满足，会话根本不该开始，而失败原因
# 必须带回给用户（退出码 24），不能让它变成一个"看起来起来了但连不上"的作业。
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
case "$SLURMATE_AUTH_MODE" in
    password)
        AUTH_PASSWORD="$(gen_password "$SLURMATE_PASSWORD_BYTES")"
        if [[ -n "$AUTH_PASSWORD" ]]; then
            export PASSWORD="$AUTH_PASSWORD"
            log "已生成本次会话的口令（auth=password）"
        else
            # 绝不静默降级为 auth=none：那恰好会移除唯一的实质保护
            # （nft ACL 挂在登录节点的 output 链，挡不住同节点的其他作业）。
            # 配置要的是 password，就得给到 password，否则这个会话不该起来。
            log_err "无法生成口令（/dev/urandom 不可读且 openssl 缺失）"
            log "      配置要求 auth_mode=password，拒绝以 auth=none 启动"
            exit 23
        fi
        ;;
    publickey)
        # 认证靠客户端随提交带上来的那把公钥（插件在自己的 precheck 里已经校验过）。
        # 绝不能落进上面那个"生成不了口令就 exit 23"的分支 —— 那会让一个与
        #   /dev/urandom 毫无关系的会话，因为一个它根本不需要的东西起不来。
        log "认证方式为公钥，不生成口令"
        ;;
    none)
        log "按配置以 auth=none 启动（保护仅靠 nft ACL，同节点其他作业可直连）"
        ;;
    *)
        log_err "认证方式 '$SLURMATE_AUTH_MODE' 宿主不认识"
        log "      （宿主只认 password / publickey / none；其余由插件自己定义，"
        log "        而插件定义的认证方式需要插件自己在 start_ 里实现）"
        write_session "failed" 24 || true
        exit 24
        ;;
esac
AUTH_MODE="$SLURMATE_AUTH_MODE"

write_session "starting" null || log_err "写会话文件失败（NFS 不可写？）"

if (( USE_CONTROL )); then
    run_control_flow
else
    _legacy_n_ports="$(plugin_service_port_count)" || {
        log_err "无法取得服务端口数量：service_ports_<短名> 钩子必须输出一个正整数"
        write_session "failed" 24 || true
        exit 24
    }
    if (( _legacy_n_ports != 1 )); then
        log_err "作业没有控制连接引导信息，不支持多个服务端口（插件要求 $_legacy_n_ports 个）"
        write_session "failed" 24 || true
        exit 24
    fi
    if ! pick_port_and_start; then
        log_err "所有候选端口都失败了，退出"
        write_session "failed" 22 || true
        exit 22
    fi
fi

write_session "running" null || log_err "写会话文件失败"
write_jobhb
log "会话就绪: tunnel_target=${NODE_IP}:${SVC_PORT}"

# 扫一遍自己那些已经不在队列里的会话文件（理由见 2a-2）。排在「会话就绪」之后：
#   它是一次 `squeue` 往返，而它清扫的是别人的残骸 —— 把它摆在起服务之前，
#   等于让每个新会话替旧文件付这笔钱（2026-10-25 真机：那几秒是等登记，
#   而作业自己还没走到起服务）。不放在收尾那一段：那里要在 KillWait 里跑完。
sweep_stale_sessions

# 作业侧心跳（每 60 秒），证明"作业还活着，是客户端掉了还是作业没了"
( while sleep 60; do write_jobhb || true; done ) &
JOBHB_PID=$!

# 等待服务进程；它退出即结束作业。这一处插件无关 —— 不论哪个插件，
# 都是"服务没了，作业就该结束"。
wait "$SVC_PID"
RC=$?
log "${SLURMATE_SERVICE_KIND} 退出 rc=$RC"
exit "$RC"
