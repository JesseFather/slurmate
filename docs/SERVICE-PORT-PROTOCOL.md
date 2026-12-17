# 服务端口协议

> 状态：已实现。支持 1 到 `max_service_ports_per_session` 个服务端口。
> 读者：实现者与维护者。

> 这一份定的是作业与控制器之间的窄控制通道、控制器的端口账本、
> 数据库版本与自动迁移。客户端与守护进程之间的 RPC 仍按
> [PROTOCOL.md](PROTOCOL.md)。

---

## 0. 术语与边界

| 术语 | 含义 |
|---|---|
| 服务端口 | 作业在计算节点上监听的端口，由控制器分配 |
| 数据端口 | 客户端插件清单 `contributes.ports` 声明的本地来源端口，与服务端口无关 |
| 控制器 | `slurmate-sessiond` |
| 作业 | `cluster/run.sbatch` 及其调用的插件作业侧 |
| 控制连接 | 作业主动连到控制器的 TLS 连接，只做服务端口分配与登记 |
| 端口账本 | 数据库里按计算节点记的占用表 |
| 引导信息 | 提交时注入每作业批处理脚本的一小段数据，含有序端点、站点 CA 与每会话令牌 |

一条会话可申请 1 到 `max_service_ports_per_session` 个服务端口，按槽位
0 到 `count - 1` 分配；`count` 在一条会话里固定，重复申报只接受相同数量。

服务端口与控制器的监听端口不是同一个东西。服务端口只属于计算节点；
控制器的作业监听端口是登录节点上的一个固定入口。

作业日志仍由控制器只读用户家目录。作业没能连上控制器时，日志是唯一
能说明原因的地方。

---

## 1. 不变量

以下每一条都必须被实现守住。违反其中一条时，症状是静默的资源冲突或
安全缺口。

1. 服务端口只由控制器分配。作业不得自选端口后上报。
2. 同一节点上的 `(node_ip, port)` 同时只有一条活跃租约。不同节点
   可以分配同一个端口号。
3. 排队中的作业不占服务端口。只有已申请或已使用的作业出现在端口账本里。
4. 会话登记时报告的服务端口必须等于账本分给这条会话的端口。
5. 删除候选集与全站候选池。端口号段按节点分别记账，`range_start`
   与 `range_end` 是每台节点的号段模板。
6. 作业不参与控制器所有权判断。控制器只认自己的租约；作业只做幂等的
   申请、重试与登记。
7. Slurm 决定节点。Slurmate 不指定节点，不做端口不足的自动重新提交。
8. 数据库是会话与端口账本的唯一权威。nft 规则与会话文件是派生物或
   恢复证据。
9. 控制器不创建、不写入、不删除用户家目录中的文件。新会话的登记信息
   经控制连接写入数据库。旧会话文件只作兼容与恢复用途，过期会话文件与
   日志的清理由作业侧完成。
10. 控制器仍只读用户家目录里的作业日志与旧会话文件。
11. 令牌不进入 `sbatch` 命令行、作业全局环境、日志、审计与会话文件。
    它只出现在每作业批处理脚本的引导信息里，并且只传给辅助进程。
12. 作业登记时报告的口令与主机公钥写入数据库。新会话不再依赖会话文件
    取得这些字段，旧会话与恢复态除外。

---

## 2. 监听与认证

控制器在登录节点上另开一个 TCP 监听端口，仅向计算节点提供控制连接。

| 配置键 | 缺省值 | 说明 |
|---|---|---|
| `job_listener_bind` | `0.0.0.0` | 监听地址 |
| `job_listener_port` | `6850` | 监听端口，避开 Slurm 的 6817 到 6819 |
| `job_endpoints` | 空 | 作业按顺序尝试的端点列表，`host:port` 逗号分隔；空时用本机 FQDN 与监听端口 |
| `job_tls_cert` | `/etc/slurmate/tls/job-service.crt` | 服务端证书 |
| `job_tls_key` | `/etc/slurmate/tls/job-service.key` | 服务端私钥 |
| `job_tls_ca` | `/etc/slurmate/tls/job-service-ca.crt` | 作业校验用的站点 CA |

连接必须走 TLS。服务端证书与站点私有 CA 一起放在站点目录，由安装器生成。
私钥权限 0600，证书目录权限 0700。

站点 CA 不加入系统信任库，只交给 Slurmate 作业在引导信息里使用。卸载站点时
连同证书目录一起删除。该通道不要求客户端证书。

连接证书按以下方式轮换：

- 服务器证书：`slurmate service rotate-cert` 用当前站点 CA 重签服务器证书与
  私钥，原子替换后热重载。已建立的控制连接不受影响，新握手使用新证书。
- CA 两阶段轮换：`rotate-ca prepare` 生成新 CA 并加入 `job_tls_ca` 信任包，
  新提交的作业同时信任旧 CA 与新 CA，服务器证书仍由旧 CA 签发；过渡期前
  开始的会话全部结束后，`rotate-ca finalize` 用新 CA 重签服务器证书并把
  信任包换成新 CA。
- 待轮换文件与 `job_tls_ca` 同目录，文件名为其基名加 `.next.crt`、
  `.next.key` 与 `.next.since`。过渡期前开始的占用中会话仍存在时，
  `finalize` 拒绝执行。守护进程不可达时，`finalize` 只读打开数据库核对会话，
  因此停止服务时也能收尾。
- `--check` 以 root 运行时会加载证书与私钥、核对证书由站点 CA 信任且未过期；
  缺失、不匹配或过期都算配置错误。证书剩余 30 天内给出临近过期提示。
- 安装器在部署时校验已有证书；服务器证书缺失、不匹配或过期时自动用当前 CA
  重签；`--rotate-cert` 可强制重签。
- 每次安装或修复会自动推进一步站点 CA 轮换：没有待轮换时执行 `prepare`；
  有待轮换时执行等价的 `finalize`，若还有过渡期前开始的会话则保持待轮换并
  提示，下次部署再试。0.42 安装后自动开始，旧会话结束后下一次部署
  （例如 0.43）自动完成切换。
- 多文件替换先写持久化事务记录 `<job_tls_ca 基名>.txn`，记录旧文件副本与
  新内容摘要，全部写完并重载成功后才记为提交。进程被强杀后，
  `slurmate service recover-tls` 或 systemd 启动前的恢复步骤按记录收尾：
  新文件组完整就保留并清理，否则恢复整组旧文件。
- 未收尾的轮换事务在守护进程 `--check` 与启动检查中算配置错误。
  `--check-tls` 只检查证书、私钥与 CA 并打印有效期，供安装器判断是否重签。

每会话令牌由控制器在提交时生成，长度至少 256 位。数据库只存 SHA-256
哈希，比较使用常数时间。令牌只授予这条会话的服务端口操作能力，不保护
服务数据与口令。

令牌在提交时注入每作业批处理脚本的引导信息，位置在所有 `#SBATCH` 指令
之后。模板文件与每个插件一份的成品作业脚本保持不变，外部程序读取其前面
`#SBATCH` 部分不受影响。控制器把注入后的脚本通过 `sbatch` 标准输入提交。

引导信息是一个不导出的 shell 变量，内容为 base64 编码的 JSON，字段为
`v`（引导版本，第一版为 1）、`endpoints`（有序 `host:port` 数组）、
`ca`（站点 CA 的 PEM 文本）、`token`（令牌原文）以及 `connect_timeout`、
`handshake_timeout`、`start_timeout`、`ping_interval`、`idle_timeout`
五个时限。作业脚本只在启动辅助进程时把它作为该子进程的环境变量传入。
插件与服务进程不继承它。

令牌不得写入日志、命令行参数、作业全局环境、审计记录或会话文件。作业脚本
不得把令牌变量展开到日志里。

作业侧在批处理脚本里读到引导信息时走控制连接流程。没有引导信息时走旧的
候选端口流程，以覆盖旧控制器提交的作业与升级窗口。

Slurm 会保存批处理脚本。作业属主与管理员可以通过 `scontrol write batch_script`
读到脚本，其他普通用户读不到。令牌出现在脚本后半段，这一点是已知边界。

同一条会话同时只保留一条已认证连接。新认证连接到来时，旧连接收到
`superseded` 后关闭。

连接断开不等于释放租约。租约由作业状态与超时回收。

作业侧客户端使用计算节点上的 `python3` 与标准库 `ssl`。计算节点没有
可执行的 `python3` 时，作业以退出码 30 结束并在日志里点名原因。

---

## 3. 线上协议

### 3.1 帧与信封

传输使用一行一条 UTF-8 JSON，单行上限 64 KiB。每行是一个对象。
空行忽略。解析失败或超长时关闭连接。

请求带 `id` 与 `type`。响应带同一个 `id` 与 `type`。服务端主动事件
不带 `id`，带 `event` 字段。

错误统一使用：

```json
{"type": "error", "id": 3, "code": "no_port", "detail": "节点暂时没有空闲服务端口"}
```

`code` 是机器判据，`detail` 是给作业日志看的中文。

### 3.2 握手

作业在插件预检通过后连接控制器。第一条消息必须是 `hello`。

```json
{"type": "hello", "id": 0, "v": 1, "token": "…", "session_id": "…",
 "job_id": 12345, "restart": 0, "node": "node01", "node_ip": "192.0.2.11",
 "caps": ["service_ports/1"]}
```

| 字段 | 含义 |
|---|---|
| `v` | 控制连接协议版本，第一版为 1 |
| `token` | 每会话令牌原文 |
| `session_id` | 会话 id |
| `job_id` | Slurm 作业号 |
| `restart` | 作业重启序号，取 `SLURM_RESTART_NUMBER` |
| `node` | 作业当前所在节点名 |
| `node_ip` | 作业当前所在节点 IPv4 |
| `caps` | 可选的扩展能力名列表 |

控制器校验令牌哈希、会话记录、作业号、作业运行状态、节点与节点 IP 后回：

```json
{"type": "hello_ok", "id": 0, "v": 1, "caps": ["service_ports/1"]}
```

节点与节点 IP 以 Slurm 的 `NodeList` 与 `NodeAddr` 为权威。作业上报的
值只用于核对，不作为分配依据。控制器无法从 Slurm 解析节点地址时回可重试的
`internal`，不得分配端口。

同一会话收到新的 `hello` 时，控制器比较 `restart` 与已记录值，并比较当前
节点与记录节点。重启序号变化或节点变化表示作业被重新执行或换节点，控制器
作废旧租约、删除旧 nft 规则、清空节点与端口缓存，会话回到 `submitted`。
同一重启序号且节点未变表示辅助进程重连，保留租约。

协议版本不在支持范围时回 `error` 的 `bad_version` 后关闭连接。令牌或
身份不匹配时回 `auth_failed` 后关闭连接。`internal` 与 `unavailable`
不关闭连接，作业可以退避重试。

### 3.3 消息

`count` 取 1 到 `max_service_ports_per_session`，`slot` 取 0 到
`count - 1`。槽位独立申请、探测、换号与确认。

| 方向 | `type` | 字段 | 作用 |
|---|---|---|---|
| 作业到控制器 | `port_need` | `id`, `count` | 申报需要的服务端口数 |
| 控制器到作业 | `port_need_ok` | `id`, `count` | 接受申报 |
| 作业到控制器 | `port_acquire` | `id`, `slot` | 为槽位申请端口 |
| 控制器到作业 | `port_grant` | `id`, `slot`, `port`, `attempt` | 分配结果或换号结果 |
| 作业到控制器 | `port_result` | `id`, `slot`, `port`, `ok`, `reason` | 报告端口可用、被占或启动失败 |
| 控制器到作业 | `port_result_ok` | `id` | 接受可用报告 |
| 控制器到作业 | `port_grant` | `id`, `slot`, `port`, `attempt` | 被占或启动失败后换同一个槽位的新号 |
| 控制器到作业 | `port_failed` | `id`, `code`, `detail` | 换号次数用尽或节点端口耗尽 |
| 作业到控制器 | `session_register` | 见下 | 服务启动后的登记 |
| 控制器到作业 | `session_registered` | `id` | 登记成功 |
| 双向 | `ping` / `pong` | `id` | 保活 |

`port_acquire` 对已分配槽位幂等。重复申请返回同一个端口与尝试次数，无论
租约处于 `assigned` 还是 `in_use`。

`port_result` 带 `ok: true` 时，租约从 `assigned` 进入 `in_use`。已经是
`in_use` 且端口一致时重复报告也按成功回。

`port_result` 带 `ok: false` 时必须有 `reason`。`reason` 取值为 `busy`
或 `start_failed`。`busy` 表示端口绑定探测发现被同节点其他进程占用，
控制器把旧端口记为节点冲突。`start_failed` 表示插件启动返回非 0，控制器
不写冲突表。两种都消耗一次尝试：次数未到上限就换新号并返 `port_grant`，
到达上限返 `port_failed` 并删除该槽位租约。

`session_register` 的字段：

| 字段 | 必填 | 含义 |
|---|---|---|
| `node` | 是 | 节点名 |
| `node_ip` | 是 | 节点 IPv4 |
| `partition` | 是 | 实际分区 |
| `service_ports` | 是 | `[{"slot": 0, "port": 61234}, ...]`，覆盖全部槽位 |
| `auth_mode` | 是 | 插件认证方式 |
| `auth_password` | 口令模式必填 | 服务口令 |
| `ssh_host_key` | 否 | 服务主机公钥 |
| `service_pid` | 是 | 服务进程 pid |
| `job_started_at` | 是 | 作业开始时间 |

控制器核对作业仍在运行、节点与节点 IP 与 Slurm 一致、登记端口集合与
租约逐项一致后，安装 nft 规则并在事务里写入登记字段，把会话置为
`enrolled`。安装规则失败回可重试的 `internal`，作业重发登记。

校验不通过回 `register_rejected`，会话走拒绝与释放流程。重复登记同一份
数据幂等，并在缺少规则时补齐规则。

插件自己的会话字段继续写在作业的会话文件里，不进入 `session_register`，
也不写入数据库。控制器的正常路径不读取它们。

### 3.4 错误码

| `code` | 含义 |
|---|---|
| `bad_request` | 消息形状或字段不合法 |
| `bad_version` | 协议版本不支持 |
| `auth_failed` | 令牌、会话或作业号不匹配 |
| `unknown_session` | 会话不存在 |
| `job_not_running` | 作业不在运行状态 |
| `node_mismatch` | 上报节点或节点 IP 与 Slurm 不一致 |
| `bad_count` | 端口数量不合法或超过 `max_service_ports_per_session` |
| `bad_slot` | 槽位不合法 |
| `no_port` | 作业所在节点的号段暂时没有空闲端口 |
| `port_mismatch` | 登记端口与账本不一致 |
| `lease_expired` | 报告对应的租约已过期或不存在 |
| `attempts_exhausted` | 单槽位换号次数用尽 |
| `register_rejected` | 登记校验失败 |
| `unsupported` | 不认识的必需消息类型 |
| `unavailable` | Slurm 查询暂时不可用，可重试 |
| `internal` | 控制器内部错误，可重试 |

`count` 不在 1 到 `max_service_ports_per_session` 之间回 `bad_count`；
`slot` 越界回 `bad_slot`。`session_register` 的 `service_ports` 必须每个槽位
出现一次且端口互不重复，每个端口必须等于同槽位租约；否则回 `bad_request`
或 `register_rejected`。

---

## 4. 数据库 schema 版本 2

当前数据库没有版本表。实现这一协议时新增 `meta` 表，把版本 2 作为
第一份有迁移记录的 schema。

### 4.1 `meta`

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
```

至少写入 `schema_version = "2"`。

### 4.2 `sessions` 的变化

- 删除 `candidates`。
- 新增 `legacy_candidates TEXT`，仅迁移来的旧会话使用，新会话为空。
- 新增 `token_hash TEXT`，新会话写入，旧会话为空。
- 新增 `service_port_count INTEGER`，作业申报后写入，旧会话迁移为 1。
- 新增 `job_restart INTEGER`，记录已见到的作业重启序号。
- 新增 `auth_password TEXT`、`ssh_host_key TEXT`、`service_pid INTEGER`。
- `service_port` 保留为槽位 0 的缓存列，写入与租约同事务。端口分配
  以租约表为准。
- 删除 `node_ip/service_port` 上的唯一索引，唯一性交给租约表。

### 4.3 `port_leases`

```sql
CREATE TABLE port_leases (
  node_ip      TEXT NOT NULL,
  port         INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
  session_id   TEXT NOT NULL,
  job_id       INTEGER NOT NULL,
  slot         INTEGER NOT NULL CHECK (slot >= 0),
  state        TEXT NOT NULL CHECK (state IN ('assigned', 'in_use')),
  attempt      INTEGER NOT NULL DEFAULT 1,
  assigned_at  INTEGER NOT NULL,
  expires_at   INTEGER,
  PRIMARY KEY (node_ip, port)
);
CREATE UNIQUE INDEX idx_port_leases_slot ON port_leases(session_id, slot);
CREATE INDEX idx_port_leases_session ON port_leases(session_id);
```

`assigned` 带 `expires_at`，过期由 tick 回收。`in_use` 不带租约超时，
随会话终态清理。

### 4.4 `port_conflicts`

```sql
CREATE TABLE port_conflicts (
  node_ip TEXT NOT NULL,
  port    INTEGER NOT NULL,
  until   INTEGER NOT NULL,
  PRIMARY KEY (node_ip, port)
);
```

分配时跳过未过期的冲突号。冲突号到期后由 tick 清理。

### 4.5 事务

分配、换号、登记、重排清理、释放这些多行操作必须在同一个
`BEGIN IMMEDIATE` 事务里完成。对外响应在事务提交之后发出。连接对象不得
持有任何影响判断的主状态。

---

## 5. 状态转换

会话面向客户端的状态名不变。租约状态独立维护。

| 触发 | 守卫 | 结果 |
|---|---|---|
| `op_submit` | 参数、配额合法 | 建 `reserved` 行，生成令牌哈希，不建租约；提交成功后进入 `submitted` |
| `hello` | 令牌、会话、作业合法 | 绑定连接，不改会话状态 |
| `hello` 重连 | 重启序号与节点均未变 | 保留租约，不改会话状态 |
| `hello` 重排或换节点 | 重启序号变化或 Slurm 节点变化 | 删除旧租约与旧规则，清节点与端口缓存，会话回 `submitted`，保留令牌与申报数量 |
| `port_need` | 作业运行中，数量合法 | 写 `service_port_count`；重复申报相同数量幂等 |
| `port_acquire` | 已申报，槽位租约不存在且有可用端口 | 插入 `assigned` 租约，回 `port_grant` |
| `port_acquire` | 槽位已有租约 | 返回同一端口与尝试次数，篡改状态的请求回 `port_mismatch` |
| `port_result` 可用 | 租约存在且端口匹配 | `assigned` 转 `in_use` |
| `port_result` 被占或启动失败 | 租约存在且端口匹配，尝试次数未满 | `busy` 时旧号入 `port_conflicts`；同事务换号，`attempt` 加一 |
| `port_result` 被占或启动失败 | 尝试次数已满 | 删除该槽位租约，回 `port_failed` |
| 租约过期 | `assigned` 且超过 `port_assign_timeout` | tick 删除租约，端口可再分配；作业重连后重新申请 |
| `session_register` | 作业、节点、端口集合全部匹配 | 安装 nft 规则，事务写登记字段，进入 `enrolled` |
| 登记失败 | 校验不通过 | 回 `register_rejected`，走现有拒绝与释放流程 |
| 释放完成 | 作业确认消失 | 同事务删除该会话全部租约、清口令与公钥等登记字段、落终态 |

作业重排由 Slurm 或管理员触发，Slurmate 不自动提交新作业。旧会话文件
路径的会话没有令牌，继续按会话文件登记和刷新；新会话只走控制连接。

旧会话保留旧路径：`legacy_candidates` 非空的会话接受会话文件中的
端口属于旧候选集。登记成功时插入一条 `in_use` 租约，若端口已被新流程
占用则按拒绝处理；刷新会话时作废旧节点租约与规则，按新节点与端口重建。

迁移时，旧活跃会话的 `(node_ip, service_port)` 直接生成 `in_use`
租约。旧排队会话的候选端口进入全局避让集合，在所有节点上都不可分配，
直到该会话进入终态，避免新流程提前分走旧作业即将使用的端口。

---

## 6. 作业流程与插件兼容

作业侧流程：

1. 原有守卫、插件预检与口令生成完成。
2. 读取引导信息，启动 Python 辅助进程并建立 TLS 连接，完成 `hello`。
3. 调用插件 `service_ports_<短名>()` 取数量，未定义时按 1 个；向控制器申报。
4. 逐槽位申请端口并用绑定探测确认可用。某个槽位被占或启动失败时只替换
   该槽位。
5. 全部槽位确认后按槽位顺序把端口作为位置参数调用 `start_<短名>`。
6. 服务起来后发送 `session_register`，携带全部槽位的端口，等待
   `session_registered`。
7. 运行、保活、退出清理沿用现有骨架；辅助进程维持连接并负责重连。

引导信息通过 `sbatch` 标准输入提交的每作业脚本注入。静态模板与插件成品
脚本保持不变。控制器在模板标记处插入不导出的引导变量，位置在所有
`#SBATCH` 指令之后。

模板在没有引导信息时仍走旧候选端口流程，供旧控制器提交与升级窗口使用。
辅助进程运行在作业本地临时目录，不写入用户家目录。辅助进程与宿主之间用
管道传 JSON 行。

令牌从引导信息传给辅助进程，不进入命令行参数、日志、全局环境或会话文件。

失败与重连语义：

- 作业按端点列表顺序尝试连接。全部失败或收到永久认证错误时退出 28。
  控制器回 `internal` 或 `unavailable` 时辅助进程退避重试，不视为认证失败。
- 连接在申请、探测或登记阶段断开时，辅助进程重连后幂等重放对应消息。
  租约已过期的槽位重新申请。
- 从连接开始到登记完成的整体时限为 `job_start_timeout`。超时后端口与
  启动阶段退出 22，登记阶段退出 29。
- 登记成功后连接只做保活与重连。断线不影响服务运行，辅助进程在后台
  按端点列表重连。辅助进程按 `job_ping_interval` 发心跳，控制器按
  `job_idle_timeout` 断开空闲连接。
- 数据库丢失后恢复出的会话没有令牌。辅助进程收到永久认证错误后停止
  重连，服务继续运行到作业结束，租约由作业终态释放。
- 探测发现端口被占时报告 `ok: false` 与 `reason: busy`。插件
  `start_<短名>` 返回非 0 时对全部槽位报告 `ok: false` 与
  `reason: start_failed`。两种都按 `port_attempts` 上限换号。
- `svc_stream_ok` 失败仍直接退出 25，不换号。`SVC_PID` 为空仍退出 27。
  这些属于插件契约失败，不是端口问题。
- 登记校验被拒后作业清理并以 29 退出，控制器走拒绝与释放流程。安装
  nft 规则暂时失败属于可重试错误，作业重发登记。

第一版对旧插件的兼容要求：

- 旧插件兼容保留一两个发布版本，之后旧插件架构不再更新。
- 老插件默认只申请一个服务端口。
- `start_<短名>` 仍以 `$1` 收到唯一端口。
- `start_<短名>` 返回非 0 时按旧契约换端口重试，重试次数由
  `port_attempts` 控制。
- 宿主仍提供 `log`、`json_escape`、`write_atomic`、`write_session`。
- `precheck_`、`cleanup_`、`$SVC_PID`、流检查、三种认证方式与
  `PLUGIN_SESSION_FIELDS` 保持原语义。插件字段继续写入会话文件，
  控制器新路径不读取。
- 作业继续写家目录里的会话文件，新增字段为附加项。控制器正常路径
  不读它。
- 客户端会话视图保留全部旧字段，`service_port`、`tunnel_target`、
  `auth_password`、`host` 等含义不变。

多端口插件在作业侧定义可选钩子 `service_ports_<短名>()`，向标准输出写一个
正整数表示所需端口数；没有该钩子时数量为 1。

`start_<短名>` 按槽位顺序接收全部端口作为位置参数；只读 `$1` 的老插件
行为不变。`$SVC_PORT` 始终等于槽位 0 的端口。

作业侧退出码：

| 退出码 | 含义 |
|---|---|
| 22 | 服务端口申请、确认或启动失败 |
| 24 | 原脚本守卫、预检或数量申报失败 |
| 25 | 插件把服务输出重定向离开作业流 |
| 26 | 插件认证 canary 失败 |
| 27 | 插件报告启动成功却没有写 `$SVC_PID` |
| 28 | 控制连接建立或认证失败 |
| 29 | 会话登记被拒或登记超时 |
| 30 | 计算节点没有可用的 `python3` |

---

## 7. nft、恢复与自动迁移

### 7.1 nft 与恢复

每个槽位一条会话规则。comment 形状为
`slurmate-sess-<uid>-<job>-<port>[-s<slot>][-<id>@<版本>]`；槽位 0 不写
`-s0`，与单端口旧规则一致。

`recover_from_rules()` 按 `(uid, job_id)` 合并同一作业的多条规则，恢复成
一条会话，并为恢复出的每个槽位插入 `in_use` 租约。同组槽位冲突或端口
已被其他租约占用的组跳过并记日志。

恢复出的会话 `token_hash` 为空，作业重连不会通过认证；服务本身与其规则
继续运行。

数据库丢失时口令字段随之丢失。旧会话文件存在时仍可按旧路径读取
口令；新会话的会话文件不存在时，恢复态不提供口令。

控制器不再尝试删除用户家目录中的会话文件。过期会话文件由作业侧的
清扫逻辑处理，日志的保留期与总量上限也由作业侧执行。

### 7.2 自动迁移

数据库启动时检查 `meta.schema_version`。支持最近 5 个发布版本的
自动迁移。

没有 `meta` 表、但列集与 0.40 一致的数据库认定为版本 1。缺少 0.40
必需列的更老数据库视为超出窗口，拒绝启动并给出备份与删库说明。版本 2
起每个版本都写入 `schema_version`。

迁移顺序：

1. 获取部署锁与单实例锁。
2. 使用 SQLite 备份接口复制当前库，保存为
   `claims.db.pre-v<目标版本>-<时间>`，权限 0600。
3. 在事务中逐级执行迁移函数。
4. 成功后写入新的 `schema_version`。
5. 任一步失败则回滚事务、拒绝启动并报告备份位置。

版本 1 到版本 2 的迁移以 0.40 的库为起点：

- 处于 `enrolled`、`suspect`、`orphaned`、`releasing` 的会话按已有
  `node_ip/service_port` 生成 `in_use` 租约。
- 处于 `reserved`、`submitted` 的旧会话把 `candidates` 搬到
  `legacy_candidates`，`token_hash` 留空。
- 终态会话不生成租约。
- 旧配置里的 `candidates_per_session` 解析时给出警告，不再生效。

版本号低于支持窗口或高于本程序认知的库拒绝启动，并给出处理说明。
升级失败回滚基座时，安装器必须恢复迁移前的数据库备份。

---

## 8. 配置项与缺省值

所有运行参数都进入站点配置，并给出缺省值。协议的帧上限与连接语义
不进入配置。

| 配置键 | 缺省值 | 说明 |
|---|---|---|
| `range_start` / `range_end` | `61000` / `65530` | 每节点服务端口号段 |
| `reserved_ranges` | 空 | 需避让的端口区间 |
| `max_service_ports_per_session` | `10` | 单会话服务端口上限（1 到该值） |
| `port_attempts` | `6` | 单槽位换号尝试上限 |
| `port_conflict_cooldown` | `300` | 冲突号冷却秒数 |
| `port_assign_timeout` | `60` | `assigned` 租约超时秒数 |
| `job_listener_bind` | `0.0.0.0` | 控制连接监听地址 |
| `job_listener_port` | `6850` | 控制连接监听端口 |
| `job_endpoints` | 空 | 有序端点列表，逗号分隔；空时用本机 FQDN 与监听端口 |
| `job_tls_cert` | `/etc/slurmate/tls/job-service.crt` | 服务端证书路径 |
| `job_tls_key` | `/etc/slurmate/tls/job-service.key` | 服务端私钥路径 |
| `job_tls_ca` | `/etc/slurmate/tls/job-service-ca.crt` | 站点 CA 路径 |
| `job_connect_timeout` | `10` | 单个作业端点连接超时秒数 |
| `job_handshake_timeout` | `10` | 握手超时秒数 |
| `job_start_timeout` | `120` | 连接开始到登记完成的整体时限秒数 |
| `job_ping_interval` | `30` | 保活间隔秒数 |
| `job_idle_timeout` | `180` | 空闲断开秒数 |
| `job_max_connections` | `4096` | 控制连接总数上限 |

监听地址、监听端口、端点列表与证书路径属于重启生效的冷键。号段、超时、
上限与启动总时限属于可热改并在日志里说明影响的键。

`candidates_per_session` 在过渡期保留解析警告，后续版本删除。

---

## 9. 实施分期与待定事项

整体预期在三个大版本内完成。

第一期范围：控制连接与令牌、引导信息注入、按节点端口账本、数据库权威、
会话登记走连接、5 个版本的自动迁移、旧插件一两个版本的兼容、作业侧重排
与清理、站点自包含证书生成。

多服务端口阶段已实现：多端口插件钩子、`start_<短名>` 多位置参数、槽位
注释与恢复、客户端辅助端口隧道与插件侧 `servicePorts` 快照。

后续阶段与未决事项：

1. 多登录节点与控制器高可用：全连接控制面、会话归属、接管租约、
   多数派与围栏、客户端多入口站点模型、站点产物一致性。
2. 作业日志不搬上控制连接。作业启动失败时没有连接，日志必须继续
   从用户家目录读取。
3. 管理面的 Slurm 操作不在本协议范围内。
