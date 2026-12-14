# 故障排查（会话与客户端）

最危险的故障是「看起来一切正常，只是没有保护」—— 这个项目的设计注释反复在讲这一件
事。本文的写法是「症状 → 原因 → 怎么做」，并且优先给出能区分两种可能原因的那一条
命令。大多数时候排障的难点不是修，而是确定坏在哪一层。

> 插件那一块另有一篇：[PLUGIN-TROUBLESHOOTING.md](PLUGIN-TROUBLESHOOTING.md)。这一篇
> 的读者是会话使用者（IDE 连不上、页面空白、输入法失效），那一篇的读者是装插件的人
> 与被分发的用户。

> 两边都会用到「`slurmate rpc` 没反应」，但只有在一边能查站点上的包。分成两篇的理由
> 只有一个：它们的读者、需要的权限、能跑的命令，没有一样是重合的。

---

## 第 0 步：先看这四个地方

站点那一侧的文件、目录、单元与服务不对时，先用诊断那条命令看一眼（只读）：

```bash
sudo bash slurmate-site-<版本>.run --doctor
```

它逐项对账并给出下一步；修回去用 `--repair`。下面是会话与客户端这一侧的四个地方。

```bash
# 1. 守护进程日志与审计
sudo journalctl -u slurmate-sessiond -n 200 --no-pager
sudo tail -50 /var/log/slurmate/audit.log      # 一行一条 JSON 的审计

# 2. 守护进程与 nft 规则是否一致（普通用户就能跑）
slurmate doctor

# 3. 自己最近的会话记录（含状态与 note）
slurmate list
slurmate status --json

# 4. 作业日志（作业在计算节点上写，日志目录在共享家目录里 —— 登录节点也看得见）
#    两份：.out 是宿主的 log() 与服务的标准输出，.err 是标准错误。
#      它们**实时**写：作业跑着的时候就能看，不必等它结束。
ls -l ~/.slurmate/logs/slurm-*.{out,err}
tail -100 ~/.slurmate/logs/slurm-<job_id>.out
tail -100 ~/.slurmate/logs/slurm-<job_id>.err     # 抱怨都在这一份里

# 5. 全站的会话与连接（要 root）
sudo slurmate admin                             # 全屏界面：会话、连接、服务、插件、设置
sudo slurmate admin sessions                    # 谁有什么作业在哪台节点
sudo slurmate admin conns                       # 此刻谁连着控制通道
sudo slurmate admin stop --session <会话 ID>    # 结束一条
sudo slurmate admin stop --user <用户名或 uid>   # 结束一个用户的全部
```

`admin conns` 是瞬时的，断开就消失；`admin sessions` 看的是占用中的会话。
两者不重合：断开连接不影响作业。

审计日志里的事件名是最快的线索（`audit()`，`cluster/slurmate-sessiond`）：
`submitted` / `enrolled` / `suspect` / `suspect_recovered` / `orphaned` / `releasing` /
`released` / `rejected` / `expired` / `renewed` / `renew_failed` / `renew_exhausted` /
`job_query_failed` / `job_stuck` / `enroll_file_unreadable` / `acl_orphan_removed` /
`acl_reinstalled` / `throttled` / `recovered`。

---

## 一、会话一直停在「等待登记」

症状：客户端停在「排队中 · 作业 12345 · 等待调度与登记」，一直不出隧道目标。

先分清三件事。守护进程只在会话文件校验通过、ACL 装好之后才给 `tunnel_target`
（`try_enroll()`，`cluster/slurmate-sessiond`），所以卡住的原因只有三类：

### 1a. 作业根本没在跑（还在排队，或已经死了）

```bash
squeue -j <job_id>            # 看 ST 列：PD / R / 空
scontrol show job <job_id>
```

从作业回到会话：`squeue` 的 NAME 列给不出会话 ID。作业名是 `sj-<插件短名>`，
`squeue` 默认只显示 8 个字符宽，所以同一个人同时开两个同插件的会话时，那两行
长得一模一样。要认人只能反过来查：

```bash
slurmate list                 # 会话 ID ↔ 作业 ID 的对应关系在这里
slurmate status --json | python3 -c 'import json,sys
for s in json.load(sys.stdin)["sessions"]: print(s["sid"], s.get("job_id"), s.get("service_kind"))'
```

这是已知的取舍：作业名要一眼看出是哪个插件，就装不下会话的可辨认性 ——
`sj-` 那三个字符占掉之后，8 个字符的宽度只够短名的头几个字母，而同一个插件的两份
会话短名完全一样，截出来自然也一样。要同时看名字和作业 ID 用
`squeue -o "%.10i %.16j %.8T"`。

凡是"作业还没结束"的状态，守护进程都刻意什么都不做 —— 保留会话与 ACL，
不释放。判据是"是不是真终态"，不是"是不是 `RUNNING`"，所以 `PENDING`、
`SUSPENDED`、`REQUEUED`、`COMPLETING` 这些都落在保留那一侧
（`job_is_terminal()`，`cluster/slurmate-sessiond`）。

若 `squeue` 已经查不到，那是在走「作业查不到要连续确认」的路径：
`scontrol` 报"没有这个作业"要连续 `job_missing_confirm_ticks` 次（缺省 3）才认定结束。
分区满、资源不足都会让作业长时间挂在 `PD`，这属于 Slurm 侧的问题。

### 1a.1 排队原因：有四类"等下去没有用"

界面在「作业状态」那一行会带上 Slurm 给的排队原因（`Reason=`）。要分清哪一类：

| 原因 | 意思 | 该做什么 |
|---|---|---|
| `Resources` / `Priority` | 在等空闲资源 / 优先级不够 | 等，或者要更少资源 |
| `Dependency` / `Reservation` / `Licenses` | 在等前置作业 / 预约时段 / 许可证 | 等 |
| `ReqNodeNotAvail` / `NodeDown` / `PartitionDown` | 节点或分区不可用 | 等，或换分区 |
| **`JobHeldUser`** | **被用户自己挂起了** | **等没有用**。`scontrol release <job_id>` 放它走，或者取消 |
| **`JobHeldAdmin`** | **被管理员挂起了** | **等没有用**。找管理员 |
| **`AssocGrp*Limit` / `QOS*Limit` / `AssocMax*Limit`** | **账户到了额度上限** | **等没有用**。要等下一个计费周期，或者找管理员调额度 |

判定权在守护进程（它读 `Requeue=` 之类的字段），客户端不做任何状态判定 ——
界面只把 `job_terminal` 与 `job_reason` 译成中文（`client/src/main/jobstate.js`）。
原因名认不出来时界面会原样印出来：Slurm 的原因有几十种、各站点版本不同，
给原文也比什么都不说强。

### 1b. 会话文件还没被守护进程看见（NFS 属性缓存，最长 60 秒）


这是最常见也最容易被误判的一类。作业在计算节点上写好了文件，守护进程在登录
节点上通过 NFS 读，而目录属性的缓存默认是 `acdirmax=60s` —— 会话登记最多延迟
60 秒（`tools/check-cluster.sh` 会专门就这一项给 WARN）。

怎么区分：在登录节点上看文件到底在不在：

```bash
ls -l ~alice/.slurmate/sessions/          # `~alice` 由 NSS 展开，不用拼路径
```

- 文件已经在，只是守护进程还没登记 → 就是属性缓存，等一下即可，不是故障。
- 文件不在，但计算节点上能看到 → 同样的原因，或者共享存储没挂全。
- 两边都没有 → 作业没写成功，去查看日志里有没有
  「警告：写会话文件失败（NFS 不可写？）」（`cluster/run.sbatch`）。

想缩短首连的等待，就往挂载参数里加 `actimeo=5` 之类的显式值。

### 1c. 会话文件写了，但校验不通过

守护进程对每一项校验都有细粒度原因（`load_session_file()` 与
`validate_session()`，`cluster/slurmate-sessiond`）。校验失败会走
`reject()`：日志里立刻有一行 `拒绝会话 … : <原因>`，审计记 `rejected`，并且
留一份取证副本在 `rejected_dir`（默认 `/var/lib/slurmate-session/rejected/<uid>/`），
权限 `0600`、root 只读。

会话随后进 `releasing`，终态名字仍然是 `rejected` —— 但它要等作业
确认停掉之后才落到那里。所以「作业杀不掉」的形态是这条会话停在 `releasing`、审计里
反复出现 `release_waiting`，而不是它已经变成 `rejected` 了 —— 后者会放掉一个还在
占着节点的作业。原始会话文件也在落终态那一刻才删。

常见原因与含义：

| 原因 | 含义 |
|---|---|
| `not_yet` | 文件还不存在（正常的启动窗口） |
| `bad_json` | 写了一半或文件损坏 |
| `mode_too_open` | 会话文件权限不是 `0600` |
| `component_group_or_world_writable` | `.slurmate` 或它下面某一级对组/其他可写（家目录不查）。`chmod 700 ~/.slurmate ~/.slurmate/sessions ~/.slurmate/logs` |
| `hardlinked` | 硬链接数不为 1 |
| `uid_mismatch` | 文件属主不是本人 |
| `port_not_in_candidates` | 端口不在守护进程分配的候选集里 —— 伪造的核心判据 |
| `node_mismatch_with_slurm` / `node_ip_mismatch_with_slurm` | 会话文件声称的落点与 Slurm 的实际情况不符 |
| `schema_mismatch` | 客户端/作业脚本版本与守护进程不匹配 |

注意一个诊断上的空档：在等待期间（`submitted`，还没超时）守护进程不打日志，
只在超时之后才把原因写进 `note`：

```bash
slurmate status --json      # 看 note 字段，形如 enroll_timeout:not_yet
```

超时是哪一个取决于作业当时在做什么（`cluster/slurmate-sessiond` 的两个常量）：

| 作业在做的事 | 超时 | 落进 `note` 的 |
|---|---|---|
| 已经在跑（`RUNNING`），只是会话文件没来 | `ENROLL_TTL` = 1800 秒 | `enroll_timeout:<为什么读不到>` |
| 一直没跑起来（排队 / 被 hold / 暂停 / 在重排） | `QUEUED_TTL` = 86400 秒 | `queued_timeout:<作业状态>` |

超时的处置是记 `expired` 并取消作业。取消不在这两条路里直接做：会话先进
`releasing`，由释放流程确认作业真的停了（`scancel` 失败就一直重试）之后才拆
ACL 与会话文件。所以「超时了但作业还在烧」会表现为会话停在 `releasing`，
日志与会话的 `note` 里都说得出原因 —— 那是对的，不是卡住了。

若这就是预期（比如只想看看为什么），可以盯审计日志与守护进程的
warning 行，它们在 `rejected` 与 `expired` 时都会说话。

---

## 二、点了「结束」之后，会话一直停在「正在释放…」

症状：客户端点了「结束会话并释放资源」，界面停在「正在释放…」不走，
`slurmate list` 里那条会话的状态一直是 `releasing`。

这不是故障，是守护进程在说实话。`released` 的含义是作业确认消失了，而 `releasing`
这段时间里守护进程在等 `scontrol` 给出那个答案。

它只在两种情况下才继续拆（删 ACL / 删会话文件）：查不到这个作业（且控制器可达），
或者它处在真终态。其余一律不动。

它可能一直等下去，而那是故意的 —— 一个杀不掉的作业（epilog 挂住、
控制器拒收 `scancel`）若被静默地宣布"已释放"，作业会继续占着节点到
`TimeLimit`（GPU 分区上那是 12 小时实打实的算力），而会话文件已经删了，再也找不
回来。今天它停在 `releasing` 上，防护一步都没拆，所以：

- 会话仍然连得进去（ACL、口令文件、会话文件都还在），看得见它还在烧；
- 每一轮重试都写在审计日志里（`release_waiting`，含作业当时的状态）；
- 守护进程的日志里有 `会话 … 释放不了：作业还在（<状态>）` 这一行。

怎么做：

```bash
squeue -u alice                          # 作业现在是什么状态
scontrol show job <job_id> | head -20
sudo journalctl -u slurmate-sessiond | grep -i '释放不了\|scancel'
```

如果日志里那一刻 `scontrol` 联系不上控制器（`why=unknown`），那么守护进程
不会重发 `scancel` —— 重发会以同样的方式失败，而那行日志会把真正的原因
（联系不上）埋在一句「取消失败」下面。等控制器回来即可，闸会在下一个 tick 放行。

为什么状态停着而界面还说"已请求释放"：`goodbye` 的 `ok:true` 说的是"这条请求被受理
了"，不是"作业停了"。

而这一次 `scancel` 没成功时，响应里会带一句 `warning`（协议里的 `data.warning`），
客户端与 `slurmate stopjob` 都会把它显示出来。那句话说的是"守护进程会继续重试，
作业被确认消失之前不会标成已释放"。

它故意不诊断原因：作业也可能刚刚正常结束，`scancel` 报的只是「没有这个作业」——
那是一个没核对过的结论。

这不是无限重试的账单：重发 `scancel` 与那行日志之间有 `release_retry_seconds`
（60 秒）的节流。而"看一眼作业还在不在"不节流 —— 作业一真的停了，同一个
tick 就放行。

---

## 三、nft 规则消失

症状：`slurmate doctor` 报的「规则与会话一致」那一行是 `✗`，或者 `rules_count` 小于
`active_sessions`。用户本人通常毫无感觉 —— 因为规则的策略是 `accept`，
规则没了只会悄悄失去保护，不会报错（`reconcile()` 的注释，`cluster/slurmate-sessiond`）。

三个常见成因：

1. `nftables.service` 被 reload。它的 `ExecReload` 是
   `nft 'flush ruleset; include ...'` —— 会清掉整台机器上所有表的规则集，
   包括本服务的（`cluster/slurmate-sessiond.service`）。这也可能是
   `systemctl restart nftables`、或有人手工 `nft flush ruleset` 造成的。
2. 有人只删了链（`nft delete chain inet slurmate output`）而表还在。早期实现
   在这种情况下会直接返回「表在，不用管」，之后所有 `add rule` 都失败、对账每 tick
   提前返回、后续所有清理阶段被跳过 —— 新会话拿不到 ACL、孤儿规则永远不删，
   而进程看起来「健康」、不会重启。现在 `ensure()` 逐项补齐表/链/基础规则
   （`cluster/slurmate-sessiond`）。
3. 有人手工 `nft delete table inet slurmate`。卸载流程不会这么干（它先确认
   服务已停），但手工排障时有可能。

怎么做：

```bash
slurmate doctor
nft list chain inet slurmate output                 # 看规则与两条 slurmate-base-* 还在不在
sudo slurmate service restart                        # 自愈：先反推恢复，再对账收敛
```

自愈机制本身是自动的，正常情况下不需要动手：

- 单元里有 `PartOf=nftables.service`，nftables 重启时本服务会跟着重启，表被重建
  。刻意不用 `BindsTo` —— 那会让 nftables 启动失败时本服务也起不来。
- 每个 tick 都跑一次对账：多出来的规则删掉（fail-secure，宁可少放行），缺失的规则补上
  （`cluster/slurmate-sessiond`）。
- 启动时先 `recover_from_rules()` 从规则 comment 反推重建记录，再对账 ——
  顺序反了的话对账会把它们当孤儿删掉。反推出来的记录标
  `trust='recovered'`，永不参与自动 `scancel`。

预防：部署脚本绝不执行 `nft flush ruleset`，也绝不 reload/restart
`nftables.service`（`cluster/install-base.sh`）。`tools/check-cluster.sh`
会检查 `/etc/nftables.conf`（RHEL 9 上是 `/etc/sysconfig/nftables.conf`）里有没有
`flush ruleset`，有就给出 WARN。

---

## 四、登录后立刻 302 跳回登录页

症状：隧道通了、页面出来了，但立刻跳回登录表单；或者提示
「自动登录失败（HTTP 200，未拿到会话 cookie）」。

原因：这个服务在口令错误时返回的是 HTTP 200，只是没有 `Set-Cookie`。
任何 `if (status === 200) 成功` 的写法都会在口令错时报成功
（`client/src/main/weblogin.js`）。

所以判定成败只能看 cookie jar，不能看状态码，也不能解析响应头的
`set-cookie`（Electron `net` 模块在这件事上不可靠，查 jar 既避开这个坑，
又更贴近真正关心的问题 —— cookie 到底进没进去，`client/src/main/weblogin.js`）。

这条判据留在框架里，而不是插件里：它不是某一个服务的性质，是网页表单登录
这一类协议的陷阱 —— 换个服务（Jupyter 那一类）一模一样。所以基座实现的是
「POST 一个表单、然后查 cookie」这个通用机制，而往哪 POST / 字段叫什么 / 看哪个
cookie 这三条具体值由插件清单里的 `contributes.login` 自述 —— 基座一个字都不知道
对面是哪个服务。

怎么做：

```bash
# 1. 拿到守护进程认为的当前口令
slurmate status --json                     # data.session.auth_password
slurmate wait --session <session_id>       # 人类可读，会直接打印口令

# 2. 与计算节点上的会话文件对照（文件是 0600，属主本人）
cat ~/.slurmate/sessions/job-<job_id>.json

# 3. 直接验一次登录契约
curl -i -X POST -d 'password=<口令>' http://127.0.0.1:<本地端口>/login
#    正确 → 302 + Set-Cookie；错误 → 200 且【没有】Set-Cookie
```

按结果分三种情况：

| 现象 | 原因 | 怎么做 |
|---|---|---|
| 两个口令一致，但仍然登不上 | 那个服务升级后改动了登录端点、表单字段名或 cookie 名 | 客户端与它的版本耦合面**只有**这三样。要改的是**那个插件自己的清单**（`contributes.login` 的 `path` / `field` / `cookie`），**不是客户端源码** —— 具体怎么填见它自己的 README |
| 守护进程返回的口令与作业文件里的不一致 | 作业重启过（`slurm_restart_number`），或会话文件被重新写过 | 用文件里的那份；必要时重启会话 |
| 守护进程**不返回** `auth_password` | 会话不在 `ACL_STATES`（`cluster/slurmate-sessiond`），或 NFS 抖动导致读不到 | 等一个 tick；若持续，按第一节排查会话文件 |

还有一个容易搞混的情况：插件声明成免登录那一档时，客户端不发
`POST /login`（它的 `attach` 就不走那条路）。若服务端实际要口令、而配置里写的是
免登录，用户就会看到一个没人替那个用户登录的登录页。两边对一下：那份插件配置里那个键
写的是什么，与 `status` 返回里同一个键说的是不是一回事。

---

## 五、隧道连上但页面空白

症状：本地端口在监听，`curl` 能连上，但页面一直转圈或全白，没有任何报错。

最可能的原因：`tunnel_target` 变了，客户端还在往旧目标转发。

作业重启/重排后可能换节点或换端口。守护进程会跟着把 ACL 换到新目标
（`refresh_enrollment()`，`cluster/slurmate-sessiond`），客户端也会在状态
轮询里重建隧道。不做这件事的表现正是「页面卡住、没有任何报错」
（`client/src/main/session.js`）。

怎么做：

```bash
# 1. 看守护进程认为的当前目标
slurmate status --json        # data.session.tunnel_target

# 2. 与界面状态条里的「隧道目标」对照
#    不一致 → 等一个 status 周期（30 秒）让它自己重建，或点「重新加载」

# 3. 分清是隧道的问题还是那个服务自己的问题
curl -i http://127.0.0.1:<本地端口>/healthz
```

| `curl` 的结果 | 结论 |
|---|---|
| `200` 且页面仍空白 | 隧道是好的，问题在**那个服务自己的页面**（见下） |
| 连接被拒 / 挂起 | 隧道没建起来。看状态条里「隧道」是不是「断开，重试中」—— 那是遮罩会出现的路径 |
| 连上了但返回 5xx | 那个服务自己的问题，查看日志 |

其他会导致空白的路径：

- 会话页面进程崩了。面板会提示
  「会话页面崩溃了（<reason>）」，点「重新加载」恢复
  （`client/src/main/windows.js`，`client/src/main/index.js`）。
- 换过本地端口。端口变了 `origin` 就变，浏览器按端口隔离本地存储，编辑器的布局
  与最近打开的文件会重置一次。客户端会明确说出这一点，而不是让用户自己纳闷「怎么
  布局又乱了」（`client/src/main/session.js`）。

  端口只会因为两个原因变：它被别的程序占走了（客户端向后顺移，顺移时会跳过其他
  工作区占着的端口），或者这条连接在界面上被切到了另一个工作区（见下节「工作区」）。
- 兜底：重新加载（`Ctrl+Shift+R`，这是外壳自己占用的键，
  `client/src/main/shortcuts.js`）。

---

## 六、中文输入法在会话窗里失效

先分清是「打不出候选」还是「完全没反应」 —— 两者原因完全不同。

### 6a. 完全没反应（按键没到编辑器）

原因：焦点。遮罩（隧道断线提示）移除后必须把焦点还给那个会话页面，
否则用户打字没反应 —— 又一个「看起来正常但就是不工作」的静默失败
（`client/src/main/windows.js`）。

怎么做：用鼠标点一下编辑区；或点状态条上的「重新加载」。
如果点了编辑区就恢复正常，那就是这一条。

### 6b. 拼音组合被吃掉（候选框不出现，或出现即消失）

原因：按键拦截器没有放行组合状态。拦截器的第一行**必须**是
`if (input.isComposing) return;`（`client/src/main/shortcuts.js`）——
否则拼音输入过程中的按键会被吞掉，中文输入法直接废掉。这是这类拦截器最经典的
事故（`client/src/main/shortcuts.js`）。

怎么自查：

| 按什么 | 期望行为 |
|---|---|
| `F12` / `Ctrl+Shift+I` | 被外壳吞掉（诊断面板里会出现一行「已拦截」） |
| `Ctrl+Shift+R` | 被外壳接管 → 重新加载 |
| 中文输入法打拼音 | **什么都不能被吞** —— 组合期间一律放行 |
| `Ctrl+W` / `Ctrl+P` / `F5` | 直达页面，由那个页面自己处理 |

客户端测试里有一个按键回显页，可以直接左右对照（`client/README.md` 的
〈怎么验证快捷键接管〉）：中文输入法打拼音时两栏都不该出现。它只服务测试，
界面上没有入口。

改这条代码时的纪律：黑名单默认方向是放行，每加一条就多一份吃掉输入法或
抢走编辑器快捷键的风险。刻意不加缩放键（`Ctrl+=` / `Ctrl+-` / `Ctrl+0`，
VS Code 自己绑了它们），也不加 `Ctrl+P` / `Ctrl+W` / `Ctrl+R` / `F5`
（`client/src/main/shortcuts.js`）。

---

## 七、`code 9 / kind: "internal"` —— 兜底异常怎么查

症状：某个 op 总是失败，返回 `code 9`、`kind: "internal"`，
`detail` 形如 `'Config' object has no attribute 'job_log_subdir'`。

这是什么：`code 9` 是守护进程的兜底错误码 —— 它表示代码抛了一个没有被
预期处理的异常，不是"你的操作有问题"。所以排查方向是看回溯，不是看配置。

```bash
journalctl -u slurmate-sessiond | grep -A 30 'RPC .* 处理异常'
```

审计日志里对应的事件（如 `submit_failed`）也会带上下文。

历史案例，值得作为模式记住：某版本里 `slurmate.conf` 写了
`job_log_subdir`、`Slurm.submit()` 也读它，唯独 `Config.__init__` 从来没把它
从配置里取出来。于是每一次提交都失败，而错误信息里没有任何与"日志路径"
有关的线索 —— 因为抛出点在使用处，不在读取处。

> 这类缺陷的模式是：一个配置项要在三处对齐 —— 示例配置、读取处、使用处。少任何一处，
> 都会变成一个只在运行时才炸、且错误信息指不到根因的洞。

> 加新配置项时要顺带确认这三处，并在 `cluster/test-sessiond-logic.py` 里加一条断言。
> 这个模式还有个近亲：作业模板读的环境变量。

> 守护进程传了一个变量、作业模板用了它，但两边对"缺失时怎么办"的默认值不一致 ——
> 同样不会报错，只会行为微妙地不对。

---

## 八、其他常见故障

### 提交报「端口池暂时没有可用端口」（code 5 / `no_port`）

端口池被活跃会话的整个候选集占满了。记住 `active_ports()` 把每个会话的
`candidates_per_session` 个候选全部算作占用（`cluster/slurmate-sessiond`），
所以粗略下限是 `池大小 >= 并发会话数 × candidates_per_session`。

```bash
slurmate doctor                      # 看 port_range
# 看有多少端口真被占着
nft list chain inet slurmate output
```

处置：调大 `range_start/range_end`，或调小 `candidates_per_session`，或先收掉
一些陈旧会话。主配置没有段头 —— `range_start` 与 `range_end` 是顶格的键，写成
`[ports]` 会让守护进程整份拒绝。这两个键可以热改，`slurmate service reload` 即可，
不需要重跑安装器。

### 作业起来了但立刻失败，会话变 `expired` / `rejected`

去查看日志，它把失败原因分成了可区分的几类（`pick_port_and_start()`，
`cluster/run.sbatch`）：

```
候选端口全部失败: 共 6 个（区间外 0 / 被占用 6 / 启动失败 0）
```

- 区间外 不为 0 → 候选端口不在 `SLURMATE_PORT_MIN/MAX` 之内（配置不一致）。
- 被占用 占多数 → 同节点上有别的作业占着这些端口。正常情况应该自动试下一个；
  全部被占说明候选太少或池太小。
- 启动失败 占多数 → 看上面的行里那个服务自己的报错。这一段是插件的，
  宿主只负责把端口逐个试过去，所以具体报错格式取决于哪个插件：
  - 可执行文件路径不对（那份插件配置里的 `bin` 要写计算节点上的路径）；
  - 日志里只有一句语焉不详的 IPC 报错 —— 有些服务会去附着到一个已经在跑的实例、
    而不是启动新进程（它的启动脚本没清掉那类环境变量时就会这样）。那属于插件自己的
    事，看它 README 里那一节。
- 每个候选都白等 45 秒再失败 → 那个插件的就绪探测要用 `curl`，而计算节点上
  没有它。每个插件等多久、要不要 `curl`，写在它自己的 README 里（不探测、直接等
  进程起来的那些，窗口短得多）。

### 开第二个会话被拒 —— 而拒绝的那句话分两种，该做的事完全不同

客户端现在能同时挂着几个会话（见 `docs/ARCHITECTURE.md` 的〈一个窗口里可以同时活着
几个会话〉）。第二个起不来时，先说清是哪一种：

① 客户端这一侧：那个「位置」已经被占了。话里会点名是哪一个会话挡着，比如「「开发
环境」正占着「工作区」这个工作区」。

根因是一个工作区 = 一个本地端口 = 一份浏览器存储：同一个工作区的第二条会把第一条的
端口与存储当场抢掉，所以基座在提交之前就拒了。出路是先结束那一个，或者到「工作区」
那一栏换一个工作区。

还有一类不带工作区的插件（比如中转站）：它们共用一个位置（同一个 ssh 别名、
同一个基准端口），所以同一时刻也只能有一个 —— 那句话里说的是「正占着中转站的位置」。

② 控制节点那一侧：`max_sessions_per_user`。话是「已经有 N 个会话占着位置（本站上限
M）」。这是站点的资源政策（见 [CONFIGURATION.md](CONFIGURATION.md)），缺省是 1。

也就是说大多数站点上，第二个会话本来就开不了，要管理员把那个键写大。「占着位置」
包括排队中的：一个还在队列里的会话照样算一个名额。

这两种话长得很像（都是"已有会话"），而该做的事完全不同（一个是"你自己结束
一个"，一个是"去找管理员"）。判据是谁说的：客户端说的那句会点名是哪个插件、
哪个工作区；控制节点说的那句会带上「本站上限」。

### 提交报 `bad_gres`，或者高级选项里没有想要的那张卡

GRES 的名字与型号不是客户端定的 —— 管理员在 `GresTypes` 与 `gres.conf` 里定。
所以这一类问题的第一步永远是看这台集群上到底有什么：

```bash
slurmate partitions                        # 每一列 GRES：有什么、每节点最多几个
sudo slurmate-sessiond --check             # 同一份清单，加上"读不到"时的原因
scontrol show node -o | grep -o 'Gres=[^ ]*' | sort -u   # 原始输出
```

三种表现，分别对应三件事：

| 表现 | 含义 | 处置 |
|---|---|---|
| 高级选项里 GRES 那一格只有「（不占）」 | 服务端**查不到**集群的 GRES（`scontrol show node` 失败/超时） | 看守护进程日志；这不是"集群没有卡"，是"我们没问到" |
| 选项里没有想要的那种，而 `slurmate partitions` 里也没有 | 这台集群**确实没有**那种 GRES | 找管理员（`gres.conf` 里加/改） |
| 能选，但提交回 `2 bad_gres` | 数量超过了那一项**每节点**的上限 | 数量改小，或换一个每节点卡更多的分区 |

> 上限是分区的、而且是"每节点"的。`--gres=gpu:N` 在 Slurm 里是每节点 N 个；一个
> 分区"一共 8 张、每台 4 张"时，一个作业最多只能要 4 张。

> 界面数量那一格的 `max` 就是按这个数填的，而它来自服务端那份清单 —— 不是客户端
> 写死的。

> 超上限是拒绝，不是悄悄截断。要 16 张而它给 4 张的话，看到的是一个"跑得起来但不是
> 想要的那种"作业。分区选错了可以换，资源悄悄变少没法察觉。

> 选了 GRES 就必须填数量（服务端不替用户猜要几个）。不占 GRES 就把那一格
> 留在「（不占）」上。

### 提交超时之后出现了两个作业

原因：`op_submit` 非幂等，每次调用都生成新 `sid`、插新行、提交新作业。

配额只碰巧拦得住：`count_occupying()` 数的是"占着位置的"，排队中的也算，缺省
`max_sessions_per_user = 1` 时第二个提交会被拒。把这一格调大之后它就不拦了，
所以"超时之后再发一次"永远是错的。

正确做法（客户端已经这么做了，`client/src/main/session.js`）：
`submit` 超时绝不重试，改为调一次不带 `session_id` 的 `status` 认领
已创建的会话。

已经发生两个作业时：

```bash
squeue -u alice
slurmate list                    # 看是不是两条记录
scancel <多出来的 job_id>
```

### 会话被 `scancel` 了（状态 `orphaned`）

原因：客户端心跳中断超过 `orphan_after`（默认 1800 秒）。
判活只看客户端经 unix socket 发的心跳，完全不读作业写的 `.jobhb` 文件。

```bash
sudo journalctl -u slurmate-sessiond | grep -i '心跳中断\|orphaned'
```

要区分两种情况：

- 客户端真的不在了（进程被杀、机器断电）→ 这是设计要的行为，资源该回收。
- 客户端还在，但心跳送不出去 → 多半是登录节点不可达或守护进程在重启窗口里。
  200 秒到 1800 秒之间有整整 25 分钟的「`suspect` 但不动作」的窗口，
  就是给这种情况留的。

### 作业被重新排队了（状态 `REQUEUED` / `PREEMPTED` / `SPECIAL_EXIT`）

症状：界面上的「作业状态」先是变成「被抢占，正在重新排队」，过一会儿又变回
「运行中」，而后面的「已重启 N 次」多了一次。

这是正常的，会话不会断。被重新排队的作业还会回来，所以守护进程
保留这个会话与它的 ACL —— 不删规则、不删会话文件（判据是 `Requeue=`）。
作业重新跑起来之后会写一份新的会话文件（可能换了节点或端口），
`refresh_enrollment()` 跟着把 ACL 挪过去。

但有一件事用户必须知道：重新跑起来的是新的进程，原来那个已经没了 ——
在那个服务里没保存的东西不会回来。界面上那句「已重启 N 次」就是为这件事说的。

要注意的边界：作业模板里写着 `--no-requeue`（`cluster/run.sbatch`），
所以正常路径下不会有重排队。真的出现 `REQUEUED` 说明作业是被别的东西重新
提交的（管理员 `scontrol requeue`、或者站点改了 `PreemptMode=REQUEUE`）——
那时上面这套保留逻辑就是唯一让会话活下来的东西。

### 「作业状态」一直不动

症状：界面上的作业状态长时间停在同一个值（尤其是「排队中」或「正在收尾」）。

先按 §1a.1 看排队原因 —— 里面有三类是"等下去没用"的，那才是最可能的情况。

真正的"卡住"只有一种：作业停在一个只该持续几秒的状态上（`COMPLETING` /
`STAGE_OUT` / `SIGNALING` / `RESIZING`），那说明 epilog 挂住了。守护进程会在
`stuck_job_seconds`（缺省 1800 秒）之后写一条 `job_stuck` 审计并打一行 warning：

```bash
sudo tail -50 /var/log/slurmate/audit.log | grep job_stuck
sudo journalctl -u slurmate-sessiond | grep '停留'
```

守护进程不会因此释放会话，这是刻意的：作业是集群的，而拆掉的防护是不可逆的。
要收尾得由人来点：

```bash
slurmate list                      # 找到会话
scancel <job_id>                   # 或者让作业真的结束
```

### 续期一直失败，作业在到期时静默消失

```bash
sudo journalctl -u slurmate-sessiond | grep -i renew
sudo tail -200 /var/log/slurmate/audit.log | grep renew_failed
```

`renew_failed` 说明 `scontrol update JobId=… TimeLimit=+…` 没成功。
最常见的原因是守护进程的 root 没有 Slurm operator 权限 ——
增加 `TimeLimit` 只有 root/Slurm 管理员能做，这正是续期必须由守护进程承担的
原因（`cluster/slurmate-sessiond`）。

注意续期有一条冷却（阈值的五分之一，缺省 120 秒），失败时不会每 tick 重试刷屏，
所以日志里不会很密集。另外 `TimeLimit=UNLIMITED` 的作业不会被续期，
超过 `renew_max_total` 之后会记一条 `renew_exhausted` 并停止。

### 「控制节点记录的心跳已过期 N 秒」

这是客户端做的一条交叉校验（`client/src/main/session.js`）：
`status` 返回的 `last_hb_at` 落后本地最近一次成功心跳超过 90 秒，
说明心跳根本没落地（比如守护进程在写数据库之前崩了）。

看到它就说明：客户端在发、守护进程没记。检查守护进程是否在
`Restart=always` 的循环里反复重启：

```bash
systemctl status slurmate-sessiond
journalctl -u slurmate-sessiond | grep -i '已退出\|daemon_start'
```

### 「控制节点上已找不到该会话，心跳停止」

客户端收到 `code 3`（`session_gone`）后的提示。这时不能因此判定作业已停 ——
它只说明守护进程的数据库里没有这条记录了（可能被 GC 掉了，也可能数据库丢过）。

```bash
squeue -u alice                  # 作业可能还在跑
```

数据库丢过的情况下，守护进程启动时会先从 nft 规则反推恢复
（`recover_from_rules()`，见第三节）。反推出来的记录没有 `job_id` 之外的上下文，
所以不能被客户端「接管」。

### 「这条作业已经被『某台电脑』上的客户端接管了」

那条作业的看护者已经是另一台电脑了（`session_view.keeper` 指向它的 `client.id`）。
这发生在两种情况：另一台电脑上点过【接管】，或者那一台先连上并认领了这条
当时没人在看的会话。

先说最要紧的一句：作业一条都没事。接管只改 `keeper` 那一格 ——
作业、ACL、端口、会话文件、心跳时刻，一个都不动。会话仍然在集群上跑着，另一台
已经在给它续命了。

| 现象 | 怎么回事 |
|---|---|
| 会话详情里多了一行「本机：这条作业已被另一台电脑接管，本机不再看护它（作业仍在运行）」，而「作业状态」**仍然是 running** | 正常。作业还在跑，只是这一台不再管它了。那一行是**这台电脑**的状态，不是这条会话的状态 —— 所以它自己一行，不去改「作业状态」那一行 |
| 点【结束】报一句"这个动作没有发出去" | 设计如此：本机不再管这条会话，所以**一个字都不发给服务端**。那条 `goodbye` 会让守护进程删掉 ACL **并 scancel 作业** |
| 想在这台上接着管 | 点【接管】—— 它把看护者换回这一台，**不动作业**。想两台同时看着是做不到的：一条会话同一时刻只有一个看护者（见 [CONFIGURATION.md](CONFIGURATION.md)） |

一次"没接到心跳"不是接管：连接断了（断网、休眠、关掉客户端）是闪断，`keeper`
保留，回来之后心跳继续算。【临时离开】同样不动它 —— 那个动作只在本机发生，
一个字都不发给服务端。换成别人的只有另一次【接管】。

守护进程那一侧能看到看护者换了谁：

```bash
journalctl -u slurmate-sessiond | grep -i 'taken_over'
# 或审计日志里那条 taken_over 事件（带 was 与 keeper：换之前、换之后）
```

### 「我点了【临时离开】，作业什么时候会停？」

35 分钟（= `suspect_after` 300 秒 + `orphan_after` 1800 秒），从点下去那一刻
起算，而且没有人回来看它就会真的停。

这一句是本条最要紧的一句，因为它的直觉是反的：「临时离开」不是暂停。它不是
"把作业挂起来" —— 它做的是本机走开：停下心跳、拆掉连接、收掉记录，而页面留在
窗口里（只藏起来）。

看护者（`keeper`）仍然是这台电脑。倒计时看的是心跳：心跳一停，
300 / 1800 秒那两条线就开始走。

| 时刻 | 服务端做什么 |
|---|---|
| 点下【临时离开】 | 什么都没做 —— 这个动作一个字都没发给服务端。本机的心跳从这一刻起停了 |
| 300 秒没有心跳 | `suspect`：判定闪断，什么都不做 |
| 1800 秒没有心跳 | `orphaned`：发 `scancel`，然后走释放 |
| 之后 | 真停了才拆（`released` 的含义是**作业确认消失了**） |

在这 35 分钟之内回到这个站点（点它那一行的「连接」）就会把会话直接接回来 ——
看护者一直是本机，所以不需要点【接管】。心跳继续算，倒计时取消。那一格本来就是
为"我换个地方看"设计的。

而断网、合盖、关掉客户端与它没有分别：心跳停了，倒计时同样开始。区别只在本机
这一侧留不留记录 —— 离开把记录收掉了，闪断留着，重连时接着算。

想立刻确认它没事：重新连上去看一眼，或者

```bash
slurmate list                # 看它还在不在、状态是什么
slurmate heartbeat <sid>     # 打一拍，倒计时从头算
```

那一拍只买到下一段：心跳不是"续一次就永久保命"，它把 `last_hb_socket` 推到
此刻，于是 300 秒 / 1800 秒那两条线各自往后挪。要留住它就得持续打 —— 而命令行
心跳不报身份，所以它一律被接受，`keeper` 是谁都不影响。真正在持续打的是客户端：
回到这个站点、把会话接回来，它就接着算。

反过来，若要的是"作业留着、我以后再来"，那就别点【断开】。断开是彻底终止：每一条
会话一条 `goodbye`，跟着一条 `scancel`。两个按钮在界面上挨着，而它们对作业做的事
正好相反。

离开之后那一格仍然是这台电脑的名字：它不是一句假话，看护者确实还是本机，
只是本机暂时没在打心跳。同一个站点上重新接回时，界面上会直接接上，不需要点
【接管】—— 而在别的电脑上看它时，那一格会写「另一台电脑在看」。

### 连不上：`too_many_connections`

先说清哪一条满了 —— 报错里那句 `detail` 会写明是全局满了还是
这个账号的连接到上限了（`max_connections_per_user`，缺省 8）。
两句话不同，是因为根因可能不在客户端这一侧。

- 这个账号到上限了：关掉几个不用的（一次 `slurmate wait`、一个终端里的
  `slurmate rpc` 都算一条），或者让管理员把那一格调大。
- 全局满了（`CONN_MAX`，64 条）：那是整个站点的事，稍后重试。

已经在的那些一条都不会被断。超限被拒的只有这一条新的。这里没有"顶掉"。

### 用户被熔断静默（code 4 / `throttled`）

在 `reject_window`（默认 600 秒）内被拒超过 `reject_threshold`（默认 20 次），
该 uid 进入 `throttle_seconds`（默认 1800 秒）的静默期。

```bash
sudo grep throttled /var/log/slurmate/audit.log
sudo grep rejected  /var/log/slurmate/audit.log | tail -30
```

先解决被拒的原因（见第一节的 1c 表格）—— 静默期只是防止刷屏的熔断，
不是根因。客户端的处理是退避重试（60000 ms），不弹错给用户
（`client/src/main/classify.js`）。

### 面板上「剩余时间」显示「未知」

这是如实反映而不是 bug。守护进程在 `show_job` 失败时会让
`expires_at` / `job_state` / `time_limit` 这几个键整个不存在
（`cluster/slurmate-sessiond`），界面必须容忍 `undefined` 并显示「未知」，
而不是显示 `0` 或 `NaN` —— 后者会让人以为会话要到期了
（`client/src/renderer/panel.js`）。

### 本地监听端口不是首选端口

`tunnel.js` 在首选端口被占时会向后试最多 20 个
（`client/src/main/tunnel.js`）。换端口意味着 `origin` 变了，
编辑器布局会重置一次，客户端会明确说出原因。
在 Windows 上 `EACCES` 很常见（Hyper-V/WSL 会保留大段端口），
所以它对 `EADDRINUSE` 和 `EACCES` 一视同仁地继续试。

首选端口必须是 1–65535 的整数，否则当场失败。这条校验在 `_listen` 的开头
（`client/src/main/tunnel.js`），而它防的是一个安静的错：`preferredPort` 传
`null` 时 `null + 0 === 0`，而 `listen(0)` 在操作系统那边的意思是随便挑一个 ——
它会成功地绑到一个临时端口、`start()` 返回 `{port: 0}`，界面上的「本地地址」那一栏
从此指向一个并不存在的端口。判据是 1–65535 的整数：字符串 `'18080'` 与
`18080.5` 也拒绝（前者会变成 `'180800'`，是另一个安静的错）。

顺移会跳过其他几份数据占着的端口。配置里每一份数据绑着自己的端口；两份数据声称同一
个端口的话，每次启动谁先绑上谁赢、另一个再顺移，会话就会在两个 `origin` 之间反复
横跳，而界面上一切正常。

所以 `_listen` 拿到的排除集是 `usedSpacePorts(cfg, 目标那一份的 id)`。目标那一份自己
不在里面，否则它自己的端口会被当成「别人的」，永远绑不上。

顺移的结果不写回配置。那一份数据的端口是它在被创建时定下来的、此后只读
（`client/src/main/config.js` 的 `nextSpacePort`）—— 模块里根本没有改它的函数。

所以顺移是暂时的：占着首选端口的那个进程退出之后，下一次启动就绑回原来
那个端口，原来那份编辑器布局也跟着回来。客户端在顺移时会明确说出这一点
（不然会以为环境被永久搬走了）。

反过来说，「这次布局又重置了」只发生在这一次会话里。把顺移后的端口记下来
会更糟：那等于把一次暂时的冲突变成永久的 `origin` 变更 —— 冲突消失之后 `origin`
也回不去了，而那份布局本来是可以回来的。

### 「站点状态」或「最近作业」里有几格写着「获取失败」

（这两块的入口：站点状态在窗口最左边那条窄栏上，鼠标停上去滑出来；
最近作业在作业列表那一屏的底部，按一下才拉。）

那不是"没有"，是"我们没问到" —— 两句不同的话，界面上也画成两种样子。
协议里每一格都是三态的（`docs/PROTOCOL.md` 的 `cluster` 一节）：
键缺席 = 获取失败，`null` / `[]` / `{}` = 确实没有。

按格查：

| 哪一格 | 获取失败时先看什么 |
|---|---|
| 控制器 | `scontrol ping` 在登录节点上能不能跑；跑不动就是 Slurm 客户端或 munge 的问题 |
| Slurm 版本 | `sinfo -V` |
| 分区表 / GRES | `scontrol show partition -o` / `scontrol show node -o` |
| 节点忙闲、CPU、可分配内存与 GRES 已用 | **`sinfo -N -h -O "…,Memory:…,AllocMem:…,Gres:…,GresUsed:…,…"`** —— 命令路径写错的话，它在界面上长得就像"这个集群没有节点" |
| 队列深度与排队顺序 | `squeue -h -o "%i\|%P\|%t\|%u"` |
| 公平份额 | `sshare -u <你> -P -o Account,User,FairShare,RawUsage,EffectvUsage` |
| 最近作业 | `sacct -u <你> -S now-7days -o JobID,JobName,State,ExitCode,Elapsed,End,Partition` |

先跑 `slurmate-sessiond --check`。它会打分区、节点忙闲、队列与 GRES 四段，
而那正是判断"是集群的问题还是配置的问题"唯一能一次看清的地方。
这几个命令的路径是在启动时校验的（配置里留空自动查找，写死就必须存在）——
所以"获取失败"通常不是路径问题，而是控制器/账本库真的答不上来。

为什么这几格是"旧"的：它们来自守护进程里那份三层钟的缓存 —— 控制器健康 2 秒刷一次，
节点忙闲与队列 30 秒，分区表 / GRES / 账户 / 公平份额 5 分钟。

所以一格的数最多旧 5 分钟，而每一格都带着"取到它的时刻"（界面按"多久以前"显示）。
这是有意的：一次查询服务所有连接，请求路径上一次 `scontrol` 都不发。代价是
"这一刻"的数永远差着一档，所以每一格都必须带取到它的时刻。

### 「最近作业」报「获取作业历史失败」

它故意不跟着上面那张表刷新：`sacct` 是这一组里最贵的一条查询（账本库要按时间窗
扫描），而它回答的"过去发生了什么"不会自己变新。点一次拉一次。

报错而不是空列表：空列表的意思是"你这几天没有作业"，一句守护进程并不知道的话。
最可能的原因：这个站点上没有开记账（`AccountingStorageType` 是空的），
或者作业比配置的窗口（缺省 7 天）更早。

### 某台客户端连上要一两分钟，登录节点上堆出一堆 `conda`

症状：客户端显示「已连上」，随后长时间停在「正在提交」或直接超时；登录节点的负载
与磁盘都不高；`ps -u <用户> -o stat,comm` 里成堆 `bash` 与 `conda`，其中一部分是
`D` 状态。

先量这一段：

```
journalctl -u sshd --since '-10 min' -o short-precise | grep '<用户>'
```

`Accepted publickey` 到 `pam_unix(sshd:session): session opened` 之间的时间就是嫌疑
区间。几秒以上就看这个用户的 cgroup：

```
cat /sys/fs/cgroup/user.slice/user-<uid>.slice/memory.events
cat /sys/fs/cgroup/user.slice/user-<uid>.slice/memory.current
cat /sys/fs/cgroup/user.slice/user-<uid>.slice/memory.max
```

`high` 很大、`oom_kill` 非零，说明这个用户的额度已经被占满，新会话在等内存回收。
若站着的那条 `sshd` 进程 `wchan` 是 `mem_cgroup_handle_over_high`，就是这一条。

原因在用户的 shell 启动文件里。`conda init` 写入的那一段每被读一次就启动一个
`conda` 进程（几十 MB），在 NFS 上卡住时不会退出，只增不减。

| 文件 | 谁读它 |
|---|---|
| `~/.bashrc` | 0.38-rc2 之前的客户端会在每条命令上读一次；0.38-rc2 起内层 bash 带 `--norc`，不再读 |
| `~/.zshenv` | 外层登录 shell 每次执行命令都读，客户端改不了 |
| `~/.cshrc` | 登录 shell 是 csh/tcsh 时同理，客户端改不了 |

确认：

```
grep -n conda ~/.bashrc ~/.zshenv ~/.cshrc
time zsh -c true
```

`time zsh -c true` 走非交互 zsh，会读 `~/.zshenv`；几十秒就是它。

处理：让用户在对应文件里把那段包进交互判断（bash 用 `[[ $- == *i* ]]`，zsh 用
`[[ -o interactive ]]`），或者把初始化移到 `~/.zshrc`。然后收掉残留会话：

```
loginctl terminate-user <用户>
```

不要靠调大 `MemoryMax` 解决：那只是把同一个问题推迟到下一次占满。

作业不受影响。作业由守护进程提交，环境是固定的那几条，不读用户的启动文件。

---

## 版本

### 报「集群上的服务端是 X，而这个客户端是 Y」

这不是故障，是一条版本要求：同一个大版本内，服务端要求客户端不低于它自己。
两端是一起升的，而这个客户端不保证读得懂更新的一版。

当前是 0.x（内测期），这条要求降级成一句提示：客户端落后时连接照常，只提醒
一声，不论服务端是预览版还是正式版。1.y 及之后才分：预览版放行（发布标识带
`-rcN` 之类后缀），正式版要求客户端不低于自己。

1.y 及之后的正式版还有一道服务端的闸：老客户端不带版本号，客户端侧那条检查
对它们无效，所以正式版服务端在 `submit` 那一关兜，拒掉没有报版本、或版本低于
自己的客户端新建会话。已经在跑的会话的心跳、结束、查看照常。

客户端比服务端新永远正常：管理员可以在同一个大版本内自由升服务端，不会打掉
任何一个客户端。两个大版本不同时（一个 1.28、一个 2.5）也不拦，只会明确说明
一句（"不一定兼容"，不是"不兼容"）—— 一个人连多个集群是正常的，拦住它等于把
"我们不知道"说成"不行"。

该做什么：升级这个客户端，然后重连。

### 报「没有问到站点的基座版本」/「站点答的版本号不合 x.y 的形状」

两句话说的是两件不同的事，都不拦人，但都不许被忽略：

| 报错 | 意思 |
|---|---|
| `没有问到…（对面的守护进程没有 ping 这个 op）` | 对面的守护进程**比这个客户端旧**。这不会让判定变松：一个连 `ping` 都没有的守护进程不可能比客户端新 |
| `站点答的版本号 … 不合 x.y 的形状` | **这条链路上答话的恐怕不是 Slurmate 的守护进程**。这一句**不谈版本** —— 别去查版本，去查那条链路（`slurmate rpc` 跑的是不是本站装的那个程序） |

两者都会明说"这一次没有做版本判定"：那不是"通过了"，是"没判"。这个项目的
纪律是"没有参与校验"必须显式说出来，而不是长得像通过。

## 插件

插件这一块的问题另有一篇：→ [PLUGIN-TROUBLESHOOTING.md](PLUGIN-TROUBLESHOOTING.md)。

拆开的理由是症状域：这一篇查会话与连接（IDE 连不上、页面空白、作业状态），
那一篇查站点上的插件树、安装记录与用户本机的同意台账；后一篇的几条还要 root。
两边都会用到「`slurmate rpc` 没反应」，但查的东西没有一样共用。

## 工作区（一个工作区可以被多条连接共用）

布局 = 那个服务的编辑器窗口布局、打开的标签页、登录状态。它存在浏览器里，
而浏览器按 origin（`http://127.0.0.1:<本地监听端口>`）隔离本地存储 ——
所以「换端口 = 丢布局」是物理事实，不是客户端的实现选择。

客户端把这件事变成可控的：一个工作区 = 一个本地端口 = 一份布局，若干条连接
可以共用一个工作区（多对一），没有任何连接在用的工作区会被自动回收 —— 连同它名下的插件
数据一起（浏览器存储 + 插件写在磁盘上那个目录，见下）。

症状 → 结论：

| 症状 | 原因 |
|---|---|
| 换了一条连接，布局和上次那条一样 | 两条连接落在**同一个工作区**里。默认只有一种情形会这样：新连接与已有连接**同址**（同一台机器的同一个端口）。不同地址的新连接各自新建一份空白工作区；要共享就在表单的「③ 工作区」里显式选那一个 |
| 切换连接后布局变了 | 两条在不同的工作区。工作区的名字和成员在「连接与工作区」那张图上写着 |
| 某个工作区不见了 | 它最后一个使用者被切走或删掉了，引用计数归零 → 回收，连同它的浏览器存储**和插件写在磁盘上的那份数据** |
| 删掉一条 ssh 条目之后，某个插件的设置/缓存也没了 | 那是**最后一条**用那个工作区的连接 —— 那个工作区连同它的数据一起被回收了（删除确认框里写着这一条）。还有别的连接用着那个工作区时，数据留着 |
| 界面上说「本机有 N 份插件数据没人在用」 | 这一档是**"此刻没人用"**，不是"没人会用"：那些数据属于配置里**还留着**的工作区，只是现在没有连接指着它（刚建了一个空白工作区、或者那条连接被暂时切走了）—— **下一次有连接指过去就会读它**，所以它只列不删。认不出名字的那些也会列在这里，而它们**一个删除按钮都没有**。删掉**找不回来**（那个插件下次打开是一份全新的空白存储）；想重置**正在用**的那一份，用工作区下拉里的「＋ 新建空白工作区…」。而"按当前装着的插件再也读不到"的那些**根本不进这张清单** —— 它们由对账自己收掉（见下两行） |
| 界面上说「本次运行清掉了 N 份没人管的数据」 | 那是**自动回收**：启动时的那一次对账把上一行里那类目录**自己收掉了**，理由是"没人管比读错更糟"。只有"按当前装着的插件**再也算不出来**"的那些会被收 —— 上一行里那个清单上还列着的东西（比如某个工作区暂时没有连接用它）**一份都不会动**，仍然要手工点 |
| 一份插件数据**不见了**，而没有点过删除 | 先看上一行：它多半是被**自动回收**收掉的（那个目录已经没有任何活会话认领、也不在按当前插件算得出的清单里）。还有一条路是它正被**一条活着的会话**用着 —— 那一份**绝不会**被自动收，也不在可删清单里 |
| 布局和登录都回到初始 | 分区名的格式与存下来的那一份**对不上**（名字里多了插件 id 与共享组两段），旧的那一份不再被读到。**预定的结局，不是故障**，见下 |
| IDM 的登录状态没了 | 同上，新工作区里那一份数据是**空**的。分区按这段数据的**完整身份**命名（`persist:<插件 id>@<共享组>@<数据 id>`，见 `client/src/main/plugin-data.js`），而数据 id 永不复用 —— 所以新建出来的那一份真的是空白的 |
| 某个插件的设置/登录没了 | 那个插件的清单**两个键都没写**（`inherit` 与 `perVersion`），共享组那一格算出来的就是**另一个目录名**（缺省是**继承**，不是**版本号**），旧的那一份不再被读到。声明了 `inherit` 的插件**不受影响**。见下 |
| 在 `Partitions/` 下**找不到**那份数据 | 目录名是**折叠过**的（插件 id 那一段是小写）—— Electron 那一步是 `MakePartitionName` = `EscapePath(ToLowerASCII(...))`。按小写去找 |

被回收时会发生什么、不会发生什么：

- 会：删掉这个工作区（`pruneWorkspaces`），并把它名下没有任何工作区再引用的那些数据
  一起清掉（`pruneSpaces` / `clearSpaceStorage`）—— 那里面有那个服务的登录 cookie，
  留着是无主的凭据。而一份数据被别的工作区还指着时，它一个字都不动。
- 不会：动正在被任何一块界面用着的那个分区。`clearSpaceStorage` 拿
  `livePartitions()`（一组，不是"前台那一个"）对一下，命中就直接豁免。

  少了这一步，用户当前的 IDE 会连 cookie 带 localStorage 一起被抽掉，而症状只是
  「页面莫名其妙坏了」。多开之后判据必须是"一组"：前台不是它的时候，单个前台分区
  那一版形同虚设。

  用户主动删掉一份数据是另一条路（界面上那个「删掉这一份」）。正在被活会话拿着的那
  一份根本不会出现在那份清单里（对账的 `held` 在算行的时候就挡掉了，两个根都挡），
  所以那条路上根本没有"点了没反应"这一格。反过来说，清单上有的就是真的没人用的。

  "正被用着"这件事不能只看浏览器存储：一个没有界面的插件、以及临时副本，在窗口里
  都没有位置。只按分区去判，它们的那些数据会在活着的时候被摆上删除按钮。
- 不会：动集群上的作业。切换工作区只换本地端口和存储分区，
  不发任何 RPC —— `client/test/boot.test.mjs` 里那条「切换过程中 `backend.rpc`
  调用计数增量为 0」就是这件事的可自动化证明。

### 同一个插件开两份会发生什么

一个插件能不能同时开两份，由插件作者在清单里声明（`contributes.concurrent`）。
声明了能的那一类，同一个插件可以开两次 —— 而第二份与第一份不是一回事，
界面上会明说：

| | 第一份（"持有者"） | 第二份及以后（**临时副本**） |
|---|---|---|
| 什么时候成为第一份 | 点「开始会话」时那个工作区上**没有**这个插件的活会话 | 那个工作区上**已经有**了 |
| 数据 | 那个工作区名下的那份，**持久** | 开局时第一份的**快照**，会话结束就丢 |
| 浏览器存储 | 那个 origin 的（登录、布局都在） | **空的** —— 新的本地端口就是新的 origin |
| 界面上 | 照旧 | 状态条上一条常驻提示「**临时副本 · 改动不会被记录**」（面板里也有一条） |

会出现什么：

| 症状 | 结论 |
|---|---|
| 第二份里要**重新登录一次** | 正常。客户端会自动做（每次会话真的跑起来都会跑一遍自动登录），不需要输入什么 |
| 第二份里编辑器布局是新的 / 什么都没了 | 正常。它的起点是第一份**开局那一刻**的快照；之后两份各写各的，互不影响 |
| 第二份里改的东西，关掉再开就没了 | 正常，而且**这正是那条常驻提示在说的事**。想留住改动，改**第一份**（没有"临时副本"标记的那一条） |
| 第一份关掉之后，还开着的那一份**没有**变成第一份 | **故意的**。"谁持有那一份数据"只在开局那一刻定 —— 一个正在跑的会话手里的分区、数据目录、外面那个 origin 都是从它那个工作区算出来的，中途把身份挪到它头上等于在运行时搬家。关掉第一份之后再**新开**一条，那一条才是新的第一份 |
| 重启客户端之后，有一份数据的旧目录**没人用了** | 临时副本的那个实例键只活在那一次运行里。重启之后接回来的会话会拿一个**新**的实例键，于是重启前那份临时存储成了残留（面板上看得见、删得掉）。这是"临时"的应有之义 |
| 同一个插件只能开一份，第二份被拒 | 那个插件声明的是 `concurrent: false`。提示里会点名**是哪一个**占着那个工作区 —— 先结束它，或者换一个工作区 |

别指望用多开来"开两个工作区各干各的"：只有第一份会攒数据。真正想要"两份各自
攒各自的东西"的插件，这一格今天给不了（作者应当声明 `false`）。

上限不在客户端。客户端只认"能不能"（作者声明的那一格），数量上限由站点
那一侧管（`max_sessions_per_user`）—— 撞上它的时候，提示是服务端那句
「已有 N 个活跃会话（上限 N）」，而不是客户端拒绝。

---

`0.2.0` 那种旧工作区不被继承。它存在 `persist:slot-1` 里、监听在
`slots["1"].port` 上，工作区 id 是字面量 `legacy-1` —— 而今天的工作区 id 由数据的完整身份
算出来，所以从那样的配置上来会得到一个全新的空白工作区：端口回到基址、存储是另一个
目录、编辑器布局是空的。

这是预定的结局，不是故障 —— 界面不会报错，也没有东西"丢了"。

同一件事也会重置一次编辑器布局（连登录 cookie）—— 原因与上面那条同源：
这份数据的身份是三段（插件 id / 共享组 / 实例段），而存下来的那一份只有一段，
于是分区名换了，
那个服务打开的是另一份全新的空白存储。旧的那一份还在磁盘上（在 Electron 的
`Partitions/` 下），只是不再被读到 —— 所以它没有"丢"，是"不再被用"。

这一步是刻意的：那段身份现在由插件自己在清单里声明（`contributes.data`），而不是硬
编码在 `ensureSurface` 的一个三元表达式里。分区名必然要跟着身份的来源一起换。

声明出来的结果是长期行为不变：那个插件仍然是"跨版本共享 + 按实例分"，所以这一次之后
再升级插件不会再重置。

同源的重置还有一次，而它只落在"两个键都没写"的插件上。共享组那一格算出来的是继承而
不是版本号，于是
`<id>@1.0.0` 变成了 `<id>@default`：旧的那一份还在盘上，只是不再被读到。

它下一次打开客户端就会被自动收掉：那种目录按当前装着的插件再也算不出来，属于"没人
管"那一档，启动时的那一次对账会把它清掉，并在插件数据那一节里留下一句「本次运行清掉
了 N 份没人管的数据」。

声明了 `inherit` 的插件一个字节都不受影响。而这一次之后不会再重置 —— 新缺省之下升
版本号不换目录。

---

## 排障命令速查

```bash
# 守护进程
sudo slurmate service status          # 版本、配置摘要、上次重载、会话与插件
sudo slurmate service check           # 配置自检
sudo journalctl -u slurmate-sessiond -f
sudo /usr/local/sbin/slurmate-sessiond --check --config=/etc/slurmate/slurmate.conf

# 会话
slurmate whoami
slurmate partitions
slurmate list
slurmate status --json
slurmate doctor

# nft
nft list chain inet slurmate output
nft list table inet slurmate
slurmate doctor            # 内含「规则与会话一致」

# Slurm
squeue -u alice
scontrol show job <job_id>
scontrol show node <node>
scontrol ping

# 插件与站点分发：那几条要 root（`--check-plugins`、包目录、.keys.json），
#   命令清单在 PLUGIN-TROUBLESHOOTING.md 里 —— 那边查的是另一批东西

# 作业侧（计算节点上写，登录节点上也能通过共享家目录看）
ls -l ~/.slurmate/sessions/
tail -100 ~/.slurmate/logs/slurm-<job_id>.out    # 宿主与服务的标准输出
tail -100 ~/.slurmate/logs/slurm-<job_id>.err    # 标准错误 —— 认证被拒这类都在这
cat ~/.slurmate/sessions/job-<job_id>.json     # 0600，含 tunnel_target 与口令

# 审计
sudo tail -100 /var/log/slurmate/audit.log
```

## 提交问题之前

请把这些一起带上，它们能覆盖绝大多数分层问题：

1. `slurmate doctor` 的完整输出；
2. `slurmate status --json`（先自行确认里面没有不宜公开的口令字段）；
3. `journalctl -u slurmate-sessiond -n 200` 的对应时间段；
4. `~/.slurmate/logs/slurm-<job_id>.out` 与 `.err` 的尾部；
5. `nft list chain inet slurmate output`；
6. 客户端面板上的告警文案（它已经把「隧道断开」「心跳没落地」「会话已不存在」
   区分开了，比一句「连不上」有用得多）。

> 汇报时请遵守仓库的脱敏约定：不要贴真实 IP、域名、用户名、账户名与节点名。

---

## 排查不出来时

这一份按现象组织，只写能从现场判断出来的东西。根因是产品缺陷、而还没有修的那些，
不在这里编一个解释出来。

报之前先留三样，它们是判断的唯一依据：

- `sudo slurmate doctor` 的整份输出；
- 出问题那一刻的 `journalctl -u slurmate-sessiond`；
- `slurmate list` 里那条会话的状态与 sid。
