# 文档地图

一份文档的「家」等于它的读者拿到的那个分发单元。

这个仓库有四个分发单元。客户端不带文档；站点端带；打包器只发一个文件。

客户端的 `files:` 白名单是 `src/**` 与 `package.json`，测试后端那几个模块排除在外
（见 `client/electron-builder.yml`）。站点端的单文件包把 `cluster/README.md` 与
`cluster/docs/` 那四份一起带走（`cluster/make-run.sh` 的 `PAYLOAD`）。打包器以
`slurmate-packer-<版本>.js` 单文件随版本发布，那三份文档嵌在脚本里
（`packer/make-packer.js`），`docs` 动词把它们写出来。

| 单元 | 谁拿 | 带文档吗 | 文档在哪 |
|---|---|---|---|
| 客户端 | 用集群的人 | 不带 | 步骤与提示全在界面上。用户要的是直观、易用 |
| 站点端 | 站点管理员 | 带：`cluster/README.md` 与四份 | [`cluster/docs/`](../cluster/docs/)，`--extract` 即可读 |
| 打包器 | 插件作者 | 带：三份嵌在脚本里 | [`packer/docs/`](../packer/docs/)，`docs` 动词写出来 |
| 插件 | 站点 | 不带 | 包里只有代码 |

四条推论，它们管着「一份新文档该放哪」：

| # | 推论 | 理由 |
|---|---|---|
| P1 | 一个家，别处指路。仓库里禁止同一份文档存在两份 | 手抄的第二份先漂，而漂了不会红任何东西 |
| P2 | 必须自包含时用构建期拼接，不手抄 | 先例已经有了：安装器把插件片段织进 `run.sbatch` |
| P3 | 一篇有多个读者时，先看能不能拆（按节 / 按列），拆不动的才两边都带 | 拆比带便宜，带比抄便宜 |
| P4 | 随包分发的文档不指向包外 | 读者手上只有那一份包。一条指到仓库的死链，与写错一个字是同一件事。判据在 `cluster/test-run-package.py` 与 `packer/test-packer.mjs` |

> 给管理员那一侧，文件数只减不增。今天四份 + 一份入口 README。

> 不为一个小主题开新文件。「分碎」不是一次发生的，是一篇一篇长出来的。

搬完不回填「从前在哪」。搬完就是搬完了；留一句「本文件原在 `docs/`」，读者读到的是
一个已经不存在的位置。

这与「过时架构要整个删掉」是同一条纪律。

---

## 这个目录里有什么

`docs/` 是实现者与维护者那一侧。扁平的七份，不加第二层。

| 文档 | 是什么 |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | 为什么是这个形状：五个组件、状态机、nft 规则、信任模型、对账与自愈 |
| [PROTOCOL.md](PROTOCOL.md) | 契约：传输、信封、错误码、三态区分、每个 op |
| [SERVICE-PORT-PROTOCOL.md](SERVICE-PORT-PROTOCOL.md) | 服务端口与控制连接协议：按节点端口账本、TLS 令牌通道、数据库迁移；第一期支持单服务端口 |
| [IMPLEMENTING.md](IMPLEMENTING.md) | 写一个新后端 / 换一门语言的清单，每一条对应一个具体的静默失败 |
| [CONTRACT.md](CONTRACT.md) | 每一格接口的承诺等级（稳定 / 试验 / 内部）× 保证方式（机器 / 用例 / 一句话 / 无） |
| [RELEASING.md](RELEASING.md) | 发布流程：版本与 tag、四个作业、三样产物与手写的 notes |
| [KNOWN-ISSUES.md](KNOWN-ISSUES.md) | 账本：已核实的缺陷、没有完整实测过的、结构性欠账 |

## 别处还有

| 在哪 | 讲什么 | 读者 |
|---|---|---|
| 根 [README.md](../README.md) | 这个项目是什么、怎么开始 | 所有人 |
| 根 [CONTRIBUTING.md](../CONTRIBUTING.md) | 怎么改它：提交信息、检查必须能真的失败、文档体例、不写行号、脱敏 | 贡献者 |
| 根 [SECURITY.md](../SECURITY.md) | 威胁模型、四条护栏的逐条对账、不在威胁模型内的东西 | 维护者 + 管理员 |
| [cluster/README.md](../cluster/README.md) | 站点端的入口与索引 | 管理员 |
| [packer/README.md](../packer/README.md) | 打包器的每个动词（`init` / `keygen` / `build` / `sign` / `verify` / `inspect`） | 作者 |
| [packer/docs/README.md](../packer/docs/README.md) | 插件怎么做（目录形状、清单的每个键、作业侧钩子、打包那几条命令） | 作者 |
| [client/README.md](../client/README.md) | 客户端：认证模型、测试后端、打包、代码结构，以及四条不要改坏的约束 | 维护者 |
| [tools/conformance/README.md](../tools/conformance/README.md) | 三份实现在同一批字节上的对账（输入树、期望的包字节、坏包、签名夹具） | 实现者 |

---

## 想知道「有什么是坏的」：只有一处

已核实的缺陷、还没有完整实测过的假设、以及结构性欠账，全在
[KNOWN-ISSUES.md](KNOWN-ISSUES.md) 里。那是这个仓库唯一的账本，一条离开它的唯一方式
是修掉它，并附上一条能真的红的用例。

它不是一份愿望清单：每一条都写了位置、后果与修法。

按编号（`F12` / `U7` / `S2` …）引用，不要把条目复述到别处。编号是稳定的，复述不是：
同一件事写两遍，第二遍先漂，而漂了不会红任何东西。这条纪律适用于这个仓库的每一份
文档，包括这一份。
