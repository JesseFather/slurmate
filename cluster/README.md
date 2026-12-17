# 站点端

这个目录是站点管理员那一侧。装完之后它长这样：

```
/usr/local/sbin/slurmate-sessiond    root 守护进程
/usr/local/bin/slurmate              用户 CLI
/etc/slurmate/slurmate.conf          站点配置（主文件）
/etc/slurmate/slurmate.conf.d/       每个插件一份
```

交付给管理员的是一个文件：`slurmate-site-<版本>.run`。仓库打 tag 时，CI 用
`cluster/make-run.sh` 从这一棵树打出一份，与客户端安装包一起挂在 Release 上。

本机现打用同一条命令。拷到控制节点上以 root 跑，它自带守护进程、命令行、作业模板、
systemd 单元、只读自检脚本与这几份文档。

包里的安装逻辑就是 `cluster/install-base.sh`，外面多一层壳。壳比它多两样：
`--extract` 与 `--version`；`--check` 的第一屏环境自检也只在壳里，源码树里直接跑
`cluster/install-base.sh --check` 只走部署预检。

| 动词 | 做什么 |
|---|---|
| （不给） | 安装：按顺序走检查、安装、诊断三步。装过基座时自动按修复走（升级） |
| `--check` | 体检：装之前。环境与前置条件，然后是部署预检。不做任何改动 |
| `--doctor` | 诊断：装之后。文件、目录、单元、服务、数据逐项对账。不做任何改动 |
| `--repair` | 修复：只对装过的机器动手。只增不改，站点配置的取值与状态数据不动 |
| `--dry-run` | 演练：与安装同样的步骤，但只打印「将要」做什么，不写文件、不启动服务、不动 nftables |
| `--rotate-cert` | 与安装或修复合用，部署时强制重签服务器证书；证书失效时安装器会自动重签 |
| （自动 CA 轮换） | 每次安装或修复自动推进一步：没有待轮换就 prepare，有待轮换且过渡期前会话已结束就 finalize，未结束则保持待轮换并提示 |
| `--uninstall` | 卸载（`--purge-state` 连状态数据一起删）。装好的机器上改用 `sudo slurmate-uninstall`，这一条是退路 |
| `--rollback 目录` | 收尾一次没有走完的部署：恢复到运行前（崩溃/断电后用） |
| `--extract 目录` | 只解压出来看。不改动系统，也不需要 root |
| `--version` | 打印包里的版本，不运行任何东西 |

`--extract` 是刻意留的出口：一个要以 root 跑的文件，读的人应当能先看清里面是什么。
脚本顶部那几条命令也能直接解压，与 `--extract` 做的是同一件事。

装完之后，服务的启停用 `slurmate service`，不必自己记 `systemctl`：

| 命令 | 做什么 |
|---|---|
| `slurmate service status` | 看它有没有在跑、版本、配置有没有未生效的改动。不需要 root；`--json` 给界面与脚本 |
| `slurmate service check` | 跑守护进程的配置自检，退出码原样透传 |
| `slurmate service start` | 自检 → 对齐派生物 → 启动 → 等它真的能应答 |
| `slurmate service stop` | 关机式：取消本站全部会话 → 停服务 → 删 nft 表 |
| `slurmate service restart` | 自检 → 排空 → 对齐派生物 → 重启 → 等它就绪并核对配置 |
| `slurmate service reload` | 自检 → 对齐派生物 → 热重载 → 等守护进程报出接受还是拒绝 |
| `slurmate service rotate-cert` | 用当前站点 CA 重签服务器证书并热重载，不断已有连接 |
| `slurmate service rotate-ca prepare` / `finalize` | 两阶段轮换站点 CA；准备工作完成后等旧会话结束再切换 |
| `slurmate service recover-tls` | 收尾被强杀打断的证书轮换事务；systemd 启动服务前也会自动跑 |

`stop` 与 `restart` 不是一回事。`restart` 只换守护进程，作业、会话与 nft
规则都不动。`stop` 会先取消本站提交的 Slurm 作业（用户自己的作业不动），
再停服务、删表。

全站范围的查看与终止用 `slurmate admin`（要 root）。普通用户的
`slurmate list` 只看得到自己的会话：

| 命令 | 做什么 |
|---|---|
| `sudo slurmate admin` | 全屏管理界面：会话、连接、服务、插件、设置五页 |
| `sudo slurmate admin sessions [--user 用户名或 uid]` | 列出全站占用中的会话：用户、作业、状态、节点、端口、插件、看护者、最后心跳 |
| `sudo slurmate admin conns` | 列出此刻连着的客户端：用户、客户端名、连接时长 |
| `sudo slurmate admin stop --session 会话 ID` | 结束一条会话 |
| `sudo slurmate admin stop --user 用户名或 uid` | 结束一个用户的全部会话 |

`admin stop` 走与用户自己 `stopjob`、`service stop` 同一条释放流程：
`scancel` 之后由守护进程确认作业真的消失再拆规则。它不打开排空窗口。

改配置用 `slurmate config`（要 root）。它写的是主文件与 `.d`，与界面里的
「设置」页是同一件事：现状与行号取自守护进程的 `--dump-config`，写入之前
先拿改动后的全文跑一遍同一个自检，不过就一个字节都不写。

| 命令 | 做什么 |
|---|---|
| `sudo slurmate config list` | 列出站点与每个插件的当前值；`--json` 给界面与脚本 |
| `sudo slurmate config set 键 值` | 改一个站点通用键 |
| `sudo slurmate config set 键 值 --plugin 名字` | 改那个插件那一份 |
| `sudo slurmate config unset 键` | 恢复缺省（把那一行注释掉） |
| `sudo slurmate config apply [--reload]` | 从标准输入读一批改动（界面用） |

写入不等于生效：再跑一次 `service reload`，或者给 `set` 加 `--reload`。

卸载用装在本机的 `sudo slurmate-uninstall`（先取消本站全部会话，再停服务、
删表、删文件；会话停不干净时加 `--force`）。安装包的 `--uninstall` 是退路。

开机自启由安装与修复打开，卸载会关掉它。状态数据与日志是数据，`stop` 不动它们。

安装、升级、修复、卸载都是一次事务：中途任何一个失败都恢复到运行前
（文件、配置、单元、开机自启、服务状态、nft 表），成功则连日志带旧副本
一起删掉，`/root` 下不留现场。被 kill -9 或断电打断的现场，下一次会先自动
收尾；也可以手工 `--rollback`。安装、升级、修复结束时默认重启一次（换掉的
是基座）；`--no-restart` 可跳过。

`reload` 覆盖主配置、`.d/*.conf`、插件树、作业模板与已织的作业脚本。二进制与
socket/状态路径的改动要 `restart`。改过 systemd 单元则要重新部署一次（安装器
会做 `daemon-reload`），`service restart` 只重启现有的那个单元。

插件的装、卸、对齐走热重载，连接一条都不断。重启与热重载之前都会先排空：
窗口内的新提交被拒（约 60 秒自动恢复），所以不会切断一次走到一半的提交。

装之前先读 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) 的前置条件清单。每一条都注明
「不满足会怎样失败」，因为那些失败在界面上长得像别的东西。装完之后按
[docs/CONFIGURATION.md](docs/CONFIGURATION.md) 改配置，出了事看下面那两份排障。

| 文档 | 什么时候看 |
|---|---|
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | 装之前先读。前置条件每条都注明「不满足会怎样失败」，然后是部署流程 |
| [docs/CONFIGURATION.md](docs/CONFIGURATION.md) | `slurmate.conf` 的每一个键。改配置之后要看它 |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | 会话与客户端出问题了（连不上、页面空白、登记卡住） |
| [docs/PLUGIN-TROUBLESHOOTING.md](docs/PLUGIN-TROUBLESHOOTING.md) | 插件出问题了（装不上、发不出去、用户那个按钮不见了） |
| [`tools/check-cluster.sh`](../tools/check-cluster.sh) | 部署之前跑一次的那个只读自检（脚本，不是文档）。`--check` 的第一屏就是它 |

> 两份排障分开，理由是「查的东西没有一样共用」。一份查 nft 规则、会话文件与作业日志。
> 另一份查站点上的插件树、安装记录与用户本机的同意台账，后者那几条还要 root。

> 两份的读者在这一侧是同一个人（装这个站点的人），所以分开的理由是症状域，不是读者。

这一侧不带、也不该带插件的名字。插件是独立项目，它们各有一份源码树，而基座
两端都不依赖它们。

这个目录里的文档随站点端分发。那一条路就是上面那个单文件包：它把
`cluster/README.md` 与 `cluster/docs/` 那四份一起带走，`--extract` 就能读。
包里的文档不指向包外 —— 管理员要的结论就写在文档里，不需要再去翻源码仓库。

单文件包是唯一的分发方式，没有再打 deb 的计划。站点自己的笔记属于 `/etc/slurmate/`
或站点自己的目录，不要放进随包分发的文档里 —— 那份文档跟着版本走。
