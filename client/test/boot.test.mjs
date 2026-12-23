// Copyright 2026 JesseFather
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

/**
 * boot.test.mjs —— 启动路径（index.js + windows.js）。
 *
 * 这两个模块是唯一没被别的测试碰到的，而它们恰恰是「一跑就炸」的地方：
 * require 路径写错、Electron API 名字写错（比如 safeStorage 没有 isAvailable）、
 * 启动顺序不对。这些在真机上表现为白屏或直接退出，排查成本很高。
 *
 * 本机没有 Xvfb 跑不了真 Electron，所以用一个够完整的桩把整个 boot 走一遍。
 * 这不替代真机验证，但能把「根本起不来」这一类和「界面画得对不对」分开。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-boot-'));
/**
 * 假的「家目录」。
 *
 * 不能用 os.tmpdir()：真正模式下的中转站会往 `app.getPath('home')` 写
 *   `~/.ssh/config`，而 `os.tmpdir()` 是一个大家共用、且会被之前的运行留下东西
 *   的目录 —— 拿它当断言目标，「测试后端没碰真家目录」这条会变成一个看运气的用例
 *   （跑过一次真写之后，后面每次都会红）。给一个每次全新的空目录，这条断言就
 *   真的在断言「我们没往那儿写」，而不是在断言「这个目录恰好不存在」。
 */
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-home-'));

// ── 插件池（站点池，唯一的一个）────────────────────────────────────────
//
// 站点池 = `<假家目录>/.slurmate/site-plugins`（见 index.js 的 sitePoolDir）。
//
// 装进去的是两棵夹具树（`tools/fixtures/plugins/`），不是测试里现编的替身。
//   夹具就是基座与插件之间那道接口的全部样本 —— 用现编的替身测等于测了个寂寞，
//   而"基座里一个插件名都没有"这件事也就没有被真正验过。
//
// 布局是 `<id>_<版本>/` 加旁边那张记录表 —— 站点池唯一的形状，也就是安装器
//   写出来的形状（v0.13）。
//   一层布局（`<池>/<名字>/plugin.json`）是"把插件目录拷进去"得到的形状，
//   `PLUGIN-SPEC` §5.1 明文禁止它产生任何效果。要造那个现场的是 §5.1 那条用例，
//   它故意造一层 —— 夹具这里不许再造。
//
// 而且台账里要记一条。站点池每一份都过闸，所以夹具必须像
//   "用户点过同意"那样把台账写上 —— 否则那两个插件会以 `active: false` 进来，
//   而症状是几十条会话用例各红一次在"解析不到插件"上（离夹具十万八千里）。
//
// 必须在 app 起来之前写进去：注册表在启动时扫一次，而 `loadConfig` 在
//   bootstrap 里也只跑一次（index.js 只 require 一次）。
const REPO = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const CFG_DIR = userData;
const SITE_POOL = path.join(fakeHome, '.slurmate', 'site-plugins');
const SAMPLE_PLUGINS = ['relay-demo', 'web-demo'];
/** 本机插件（没有作业侧）只在它自己那几条用例里装上 —— 默认池不变，免得动到计数。 */
const LOCAL_PLUGINS = [...SAMPLE_PLUGINS, 'local-demo'];
/**
 * 测试夹具插件放在两处：`client/test/fixtures/plugins` 给只有客户端一半的，
 * `tools/fixtures/plugins` 给两侧都有作业侧的。
 *
 * 本机插件（`local-demo`）刻意不放 `tools/fixtures/plugins`：那一棵也是
 *   集群侧用例的安装夹具，它们的断言按"每个插件都有作业侧"写的。放进去会
 *   让那条套件红在一整片与它无关的断言上。
 */
const FIXTURE_PLUGINS = path.join(REPO, 'tools', 'fixtures', 'plugins');
const CLIENT_FIXTURE_PLUGINS = path.join(REPO, 'client', 'test', 'fixtures', 'plugins');
function pluginSrcDir(n) {
  const inClient = path.join(CLIENT_FIXTURE_PLUGINS, n);
  if (fs.existsSync(inClient)) return inClient;
  return path.join(FIXTURE_PLUGINS, n);
}
/**
 * 假站点夹具树那一处的固定位置（见 `buildFixtureSiteTree`）。
 * 固定而不是每次 mkdtemp：`setSampleDir` 存的是路径，而用例会在
 *   `cleanupSiteState` 里反复把它指回来 —— 换个路径就等于每次都要重指一遍，
 *   漏一次的症状是"站点报的插件与池里的不一致"。
 */
const SITE_TREE = path.join(userData, 'fixture-site');
/** 夹具的作业侧服务要 require 的那一个（客户端里那个假 web 服务）。 */
const DEMO_SERVER_JS = path.join(REPO, 'client', 'src', 'main', 'demo-server.js');

const require = createRequire(import.meta.url);

/**
 * 把站点池设成指定的几个插件（名字对应夹具树里的目录名），并重扫。
 *
 * 传空数组 = 一个插件都没有、也什么都没同意过 —— 那是基座的正常状态，
 * 也得能被测到。
 *
 * 池与台账一起清、一起写：只清池不清台账的话，站点分发那几条用例会看到
 *   "这两个早就同意过了"，于是 `pendingConsent` 是 0 —— 而失败信息长得像
 *   "同意闸没问"。
 *
 * 台账走 `config.trustPlugin`（产品里那个动词），不在这里手搓一个对象：
 *   它自己校验"摘要必须是 64 位十六进制"并返回 `{ok, error}`，写坏了当场就红。
 *   手搓的话写错一个字段会被 `loadConfig` 静默丢掉，症状同样是"两个插件都是
 *   active:false"，而原因完全指不出来。
 */
/**
 * 夹具的站点树 —— 假站点上"那个管理员装了什么"的答案，而且它必须是一棵
 * 跑得起来的树。
 *
 * 为什么不能直接用夹具里的作业侧：假站点现在真的把插件的作业侧跑起来
 *    （见 fake-job.js）。夹具的 `web-demo/job/start.sh` 要这台机器上真的有一个
 *    `web-demo` —— 开发机上也许有，CI 上一定没有。用原树的话，几十条会话用例
 *    会一起红在"作业侧无法启动"上，而那条报错与它们要验的事情毫无关系。
 *
 * 换掉的是只有站点侧那一半（`job/start.sh`，以及它旁边那个 `job/serve.js`）。
 *    客户端那一半一个字节都不动 —— 池里装的还是夹具树里那两棵
 *    （见 `setSitePlugins` 的拷贝步骤），清单、`client/index.js`、摘要全都逐字相同。
 *    这不是"用替身测了个寂寞"：这个假站点演的正是真站点的分工 ——
 *    作业侧跑在集群上，客户端这一半跑在这里，而夹具只是让集群那一半有个
 *    本机跑得起来的实现。
 *
 * 它同时钉住了一件真事：作业侧不重定向输出（契约 §5.5），起服务之前
 *   等就绪，成功时写 `$SVC_PID`。这三条正是那份契约里最容易写错的地方。
 *
 * @param {string[]} names 夹具树里的目录名
 * @returns {string} 那棵树的根
 */
function buildFixtureSiteTree(names, destRoot = SITE_TREE) {
  fs.rmSync(destRoot, { recursive: true, force: true });
  fs.mkdirSync(destRoot, { recursive: true });
  for (const n of names) {
    const src = pluginSrcDir(n);
    const dest = path.join(destRoot, n);
    fs.cpSync(src, dest, { recursive: true });
    const mf = JSON.parse(fs.readFileSync(path.join(src, 'plugin.json'), 'utf8'));
    // 只换有界面的那一类：没有界面的（中转站）今天的作业侧不跑
    //   （see backend-fake.js 的 `_submit`），换它只是多一份没人读的文件。
    if (!(mf.contributes && mf.contributes.surface)) continue;
    // 没有作业侧的（本机插件）不补 job：补了就把 `can_submit` 变成 true，
    //   而那正是本机入口要演的那个现场。这一条必须在写 `job/serve.js` 之前，
    //   否则 `job/` 目录不存在，写文件当场 ENOENT。
    if (!fs.existsSync(path.join(dest, 'job', 'start.sh'))) continue;
    const short = String(mf.name).replace(/-/g, '_');
    fs.writeFileSync(path.join(dest, 'job', 'serve.js'), [
      '// 夹具：这个插件的作业侧服务（真站点上这里跑的是 web-demo 那个',
      '//   真程序）。它跑的是客户端里那个假 web 服务，而契约从**这份插件自己的',
      '//   清单**里读 —— 于是一条会话两端都是真的。',
      "const fs = require('fs');",
      `const { createDemoWebService } = require(${JSON.stringify(DEMO_SERVER_JS)});`,
      `const mf = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dest, 'plugin.json'))}, 'utf8'));`,
      'const port = Number(process.argv[2]);',
      'const readyFile = process.argv[3];',
      "const srv = createDemoWebService({ password: process.env.PASSWORD || '', port });",
      'srv.setContract({ surface: mf.contributes.surface, login: mf.contributes.login });',
      "srv.listen().then((p) => fs.writeFileSync(readyFile, String(p)));",
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dest, 'job', 'start.sh'), [
      '#!/bin/sh',
      '# 夹具（见 boot.test.mjs 的 buildFixtureSiteTree）。作业侧那三条硬规矩',
      '#   这里一条不少：不重定向输出、等就绪、成功时写 $SVC_PID。',
      `start_${short}() {`,
      '    local p="$1"',
      '    log "夹具的服务在 ${NODE_IP}:${p} 上起来"',
      '    node "$(dirname "${BASH_SOURCE[0]}")/serve.js" "$p" "${LOCAL_LOG_DIR}/ready" &',
      '    SVC_PID=$!',
      '    local i',
      '    for i in $(seq 1 50); do',
      '        kill -0 "$SVC_PID" 2>/dev/null || { SVC_PID=""; return 1; }',
      '        [[ -f "${LOCAL_LOG_DIR}/ready" ]] && return 0',
      '        sleep 0.1',
      '    done',
      '    log "夹具的服务 5 秒没就绪"',
      '    kill -TERM "$SVC_PID" 2>/dev/null; sleep 0.2; kill -KILL "$SVC_PID" 2>/dev/null',
      '    SVC_PID=""',
      '    return 1',
      '}',
      '',
    ].join('\n'));
  }
  return SITE_TREE;
}

function setSitePlugins(names) {
  const config = require('../src/main/config.js');
  const P = require('../src/main/plugins/index.js');

  fs.rmSync(SITE_POOL, { recursive: true, force: true });
  fs.mkdirSync(SITE_POOL, { recursive: true });

  // 必须改 index.js 手里那一个 cfg 对象，不能另 `loadConfig` 一份来改。
  //   同意闸的闭包读的是模块里那个变量指向的对象；另取一份的话磁盘上写对了，
  //   而注册表看不见 —— 症状是"两个插件都 `active: false`"，几十条会话用例各红
  //   一次在"解析不到插件"上，而原因指不出来。
  //
  //   还没 require index.js 的时候（文件顶层那一次）它当然不在，那时 loadConfig
  //   一份正好 —— bootstrap 之后会用同一份磁盘内容重建 cfg。
  const entry = require.cache[require.resolve('../src/main/index.js')];
  const cfg = entry ? entry.exports._test.getCfg() : config.loadConfig(CFG_DIR);

  // 台账整个清空再重记。逐条删会漏掉将来可能存在的第二种键。
  cfg.trustedPlugins = {};
  config.saveConfig(CFG_DIR, cfg);

  for (const n of names) {
    const src = pluginSrcDir(n);
    const mf = JSON.parse(fs.readFileSync(path.join(src, 'plugin.json'), 'utf8'));
    const dest = poolTreeOf(SITE_POOL, mf.id, mf.version);
    assert.ok(dest, `夹具里那个插件的 id 必须是 ULID：${mf.id}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
    writeFixtureRecord(SITE_POOL, dest, mf.id, mf.version);

    // 摘要在目标那棵树上算，不是在源上 —— 闸门那一趟算的是目标那棵树。
    //   两处各算各的话，哪天摘要公式或拷贝行为变了（权限位、符号链接）会分叉，
    //   而症状是"插件明明装着，却要你重新同意"。
    const r = P.inspectDir(dest, 'site');
    assert.ok(!r.error, `夹具铺出去的插件自己不合法：${r.error}`);
    const t = config.trustPlugin(CFG_DIR, cfg, mf.id, mf.version, r.entry.digest, '测试夹具');
    assert.ok(t.ok, `台账没记上：${t.error}`);
  }

  // 只在 index.js 已经加载过的时候重扫。夹具是在文件顶层被调用的，而那时
  //   Electron 桩还没装、index.js 也还没被 require —— 直接 require 它会用一个
  //   不存在的 electron 环境启动整个客户端。
  if (entry) entry.exports._test.getRegistry().reload();
}

/** 跑一段需要一个特定插件集合的代码，跑完恢复成两个都装。 */
async function withSitePlugins(names, fn) {
  setSitePlugins(names);
  try {
    return await fn();
  } finally {
    resetFixture();
  }
}

/**
 * 收尾用：把夹具恢复成缺省。每一条动过站点池的用例都要调它。
 *
 * `withSitePlugins` 的 `finally` 已经恢复过一次，但 `t.after` 是在它之后跑的
 * —— 收尾那一步如果自己删池子而不恢复，从那条用例起后面所有会话用例都会红在
 * "没有可以提交的服务"上，而失败点离夹具十万八千里。
 */
/**
 * 把夹具恢复成缺省：站点池 = 两个插件都装着，而假站点那棵夹具树指回夹具
 * 那一棵。
 *
 * 后一半与 `setSitePlugins` 是两件事，别合并：那份池是本机装了哪几个
 *    （`withSitePlugins([])` 要的正是"本机一个都没有、而站点照样发那两个"），
 *   而夹具树是站点上有什么。合并的话，那一整组用例会红在"站点什么都没报"上。
 *
 * 它也是"夹具树指回来"唯一的地方 —— 用例可以临时把它换掉
 *   （`emptyFakeSite`、以及那几条装插件的用例），而漏掉这一句的症状是：从那条
 *   用例起，后面的会话用例拿仓库里那棵真树去跑作业侧，红在"无法启动"上。
 */
function resetFixture() {
  setSitePlugins(SAMPLE_PLUGINS);
  const entry = idxLoaded();
  if (entry) entry.exports._test.setSampleDir(SITE_TREE);
}

/**
 * 收尾：把夹具恢复成缺省，并复位假后端。
 *
 * 这个函数是唯一允许动站点池收尾的地方。不许裸着写
 *   `fs.rmSync(idx._test.getSitePoolDir(), …)` —— 删完不恢复的话，从那条用例起
 *   后面所有会话用例都会红在"没有可以提交的服务"上，而失败点离夹具十万八千里。
 */
function cleanupSiteState(idx) {
  resetFixture();
  idx._test.getBackend().debugReset();
}

/** index.js 已经加载过吗（没加载过就不能碰注册表，也不能碰它手里那个 cfg）。 */
function idxLoaded() {
  return require.cache[require.resolve('../src/main/index.js')] || null;
}

/**
 * 在台账里记一条"用户同意过这一份"。摘要从磁盘上那棵树算 —— 与闸门那一趟
 * 算的是同一棵树（分两处算的话，公式一漂，症状是"插件明明装着却要重新同意"）。
 */
function trustSitePlugin(dir, id, version) {
  const config = require('../src/main/config.js');
  const P = require('../src/main/plugins/index.js');
  const entry = idxLoaded();
  assert.ok(entry, 'trustSitePlugin 只能用在 index.js 起来之后（它要改它手里那个 cfg）');
  const r = P.inspectDir(dir, 'site');
  assert.ok(!r.error, `这一份自己不合法：${r.error}`);
  const t = config.trustPlugin(CFG_DIR, entry.exports._test.getCfg(), id, version,
    r.entry.digest, '测试夹具');
  assert.ok(t.ok, `台账没记上：${t.error}`);
}

/**
 * 往站点池里放一份插件，并（默认）记一条台账 —— 于是它立刻可用。
 *
 * 摆的是 v0.13 那个形状（`<id>_<版本>/` 加旁边那张记录表）。要造 §5.1 说的
 *   非法形状（`<池>/<任意名>/plugin.json`）不要用这个函数 —— 那条用例自己摆，
 *   因为"摆错了会发生什么"正是它要测的东西。
 *
 * `trust: false` 用来造"有内容、但用户没同意过"的现场（§5.2 那条要用）。
 */
function putSitePlugin({ id, name, version = '1.0.0', over = {}, clientSrc, trust = true }) {
  const dir = poolTreeOf(SITE_POOL, id, version);
  assert.ok(dir, `putSitePlugin 的 id 必须是 ULID：${id}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'),
    JSON.stringify({ id, name, displayName: name, version,
      contributes: { concurrent: false }, ...over }, null, 2));
  if (clientSrc !== undefined) {
    fs.mkdirSync(path.join(dir, 'client'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'client', 'index.js'), clientSrc);
  }
  writeFixtureRecord(SITE_POOL, dir, id, version);
  if (trust) trustSitePlugin(dir, id, version);
  const entry = idxLoaded();
  if (entry) entry.exports._test.getRegistry().reload();
  return dir;
}

/**
 * 往池里摆一份已提交的槽位（v0.13 的形状：`<id>_<版本>/` + `<id>_<版本>.json`）。
 *
 * 记录表由生产代码的形状摆出来：逐份 `path/size/sha256` 从磁盘上那棵树
 *   算（与注册表、与对账算的是同一棵树），`envelope: null` = 这一份没有签名。
 * 为什么不拿打包器现打一个真包来取记录表：这些夹具摆的是"盘上已经有一份"，
 *   不是"刚从站点取回来"；而有签名那条路由 `app:syncPlugins` 那些用例覆盖
 *   （它们走的是真下载）。但形状不能省：记录表是提交点，少了它这一份
 *   在注册表眼里不存在 —— 那时红的会是一堆与夹具无关的用例。
 */
function writeFixtureRecord(root, dir, id, version) {
  const P = require('../src/main/plugins/index.js');
  const SLOT = require('../src/main/plugin-slot.js');
  const PPACK = require('../src/main/plugin-package.js');
  const files = P.readPluginFiles(dir).filter((f) => f.kind === 'f')
    .map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 }));
  const rec = { schema: SLOT.RECORD_SCHEMA, format: PPACK.FORMAT, envelope: null, files };
  const w = SLOT.writeRecordFile(SLOT.recordPathOf(root, id, version), rec);
  assert.ok(w.ok, `夹具的记录表要写得下去：${w.error}`);
  return dir;
}

/** 池里一个槽位的树在哪。走生产代码算路径，不在用例里拼一遍命名规则。 */
const poolTreeOf = (sitePool, id, version) =>
  require('../src/main/plugin-slot.js').treeDirOf(sitePool, id, version);

/** 池里一个槽位的记录表在哪。 */
const poolRecordOf = (sitePool, id, version) =>
  require('../src/main/plugin-slot.js').recordPathOf(sitePool, id, version);

/** 把一个槽位从池里收掉（记录表 + 树）。 */
function dropSlot(sitePool, id, version) {
  const SLOT = require('../src/main/plugin-slot.js');
  SLOT.removeRecordFile(SLOT.recordPathOf(sitePool, id, version));
  fs.rmSync(SLOT.treeDirOf(sitePool, id, version), { recursive: true, force: true });
}

// 全套件的缺省：两个插件都装着，而且都过了同意闸。
setSitePlugins(SAMPLE_PLUGINS);
// 而站点那一侧是另一件事：它给的是真实文件，客户端那一半逐字来自夹具树，
//   只有作业侧换成了本机跑得起来的一份（见 buildFixtureSiteTree）。谁把它指过去，
//   见 `before()` 与 `resetFixture()`。
buildFixtureSiteTree(SAMPLE_PLUGINS);

// ── Electron 桩 ─────────────────────────────────────────────────────────────
const calls = { titles: [], notices: [], ipc: new Map(), menus: 0, windows: [], views: [],
  /** 被 `clearStorageData()` 清过的 partition，按先后顺序。 */
  cleared: [],
  /**
   * 假的鼠标位置（屏幕坐标）。用例直接改它 —— 浮窗的收起判据是几何的
   * （见 windows.js 的 `_startCursorWatch`），所以"鼠标走开了"这件事只能这样造：
   * 没有别的事件可以触发它，那正是它不用 `mouseleave` 的理由。
   */
  cursor: { x: 0, y: 0 },
  /**
   * `setProgressBar()` 收到的每一个值，按先后顺序。
   *
   * 任务栏那颗忙碌指示是 Windows 上唯一一处"这个程序正在做事"的记号，而它
   *   只有这一个出口（见 windows.js 的 `setBusy`）。用例要断言的是"没有活动时
   *   它不许亮" —— 2 = 不定进度（在转），-1 = 灭。
   */
  progress: [],
  /**
   * `flashFrame()` 收到的每一个值。
   *
   * 任务栏那颗橙色闪烁由页面请求注意力触发，而它会一直闪到有人调一次
   *   `flashFrame(false)`。用例要断言的是"页面刷新不许把它点亮"（用户 2026-11-03）。
   */
  flashes: [],
  /**
   * 发出去的系统通知（`{title, body}`），按先后顺序。
   *
   * 下载完成与失败都走这一条 —— 它是用户离开窗口时唯一能看见结果的地方
   *   （见 windows.js 的 `_trackDownload`）。
   */
  notifications: [] };
/** partition → cookie jar。用来验证「登录判定靠 cookie jar 而不是状态码」。 */
const partitionJars = {};

/** partition → 那个 session 桩。同一个分区必须是同一个对象（见 `fromPartition`）。 */
const sessionStubs = {};

class FakeWebContents {
  constructor() { this.handlers = {}; this._destroyed = false; this._url = ''; }
  on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); return this; }
  once(ev, fn) { return this.on(ev, fn); }
  removeListener(ev, fn) {
    this.handlers[ev] = (this.handlers[ev] || []).filter((f) => f !== fn);
  }
  send(ch, payload) { (this.handlers[`send:${ch}`] = this.handlers[`send:${ch}`] || []).push(payload); }
  isDestroyed() { return this._destroyed; }
  close() { this._destroyed = true; }
  isLoading() { return false; }
  getURL() { return this._url; }
  // 数一次数：`_url` 在同址重新加载时前后不变，看不出页面有没有被重开。
  //   临时离开回来时"页面不重新加载"那条判据要靠它（2026-11-03）。
  loadURL(u) { this.loads = (this.loads || 0) + 1; this._url = u; return Promise.resolve(); }
  loadFile(p) { this.loads = (this.loads || 0) + 1; this._url = 'file://' + p; return Promise.resolve(); }
  // 数一次数：用例要断言"网络回来时那块坏掉的页面被重载了一次"，
  //   而 `_url` 在重载前后不变（同址），看不出来。
  reload() { this.reloads = (this.reloads || 0) + 1; }
  focus() {}
  setWindowOpenHandler() {}
  executeJavaScript() { return Promise.resolve(); }
}

class FakeWebContentsView {
  constructor(opts = {}) {
    this.webContents = new FakeWebContents();
    // web-demo 视图必须跑在自己的 partition 里（= 它那份运行时数据的身份，
    // 见 plugin-data.js）。
    // 登录要在这个 partition 的 cookie jar 里查 —— 所以桩也得把 session 接上。
    this.webContents.session =
      electronStub.session.fromPartition(opts.webPreferences && opts.webPreferences.partition);
    this._visible = true;
    this._opts = opts;
    this._bounds = null;
    calls.views.push(this);
  }
  setBounds(b) { this._bounds = b; }
  setVisible(v) { this._visible = v; }
}

class FakeBrowserWindow {
  constructor(opts = {}) {
    this.opts = opts;
    this.webContents = new FakeWebContents();
    this.contentView = {
      addChildView: () => {}, removeChildView: () => {},
    };
    this._destroyed = false;
    this._handlers = {};
    this._size = [1280, 860];
    calls.windows.push(this);
  }
  loadFile() { return Promise.resolve(); }
  once(ev, fn) { (this._handlers[ev] = this._handlers[ev] || []).push(fn);
                 if (ev === 'ready-to-show') fn(); return this; }
  on(ev, fn) { (this._handlers[ev] = this._handlers[ev] || []).push(fn); return this; }
  isDestroyed() { return this._destroyed; }
  getContentSize() { return this._size; }
  // 内容区在屏幕坐标里的位置与大小。浮窗的收起判据要拿鼠标的屏幕坐标减掉它
  // —— 桩里窗口在 (0,0)，于是窗口坐标与屏幕坐标一致，用例算起来直白。
  getContentBounds() { return { x: 0, y: 0, width: this._size[0], height: this._size[1] }; }
  setMenuBarVisibility() {}
  setTitle(t) { calls.titles.push(t); }
  setProgressBar(v) { calls.progress.push(v); }
  flashFrame(v) { calls.flashes.push(v); }
  show() {}
  focus() {}
  // 真机上是窗口是否拥有焦点。失焦期间才跑灭灯循环（见 windows.js 的
  //   `_armQuietLoop`），用例要能把这一格拨来拨去。
  isFocused() { return this._focused !== false; }
  isMinimized() { return false; }
  restore() {}
  close() {}
  destroy() { this._destroyed = true; }
}

/** 下面那个 `getStoragePath` 桩要用它折叠分区名（磁盘上的目录名是折叠过的）。 */
const P = require('../src/main/plugins/index.js');

/**
 * `app.getPath` 认得的那几个键。`setPath` 就地改它 —— 与 Electron 同形。
 *
 * `sessionData` 的默认值就是 `userData`，启动链不再改它（测试后端没有沙盒）。
 *   桩照实模拟之后，"分区到底落在哪棵树里"才是一个可断言的事实。
 */
const appPaths = {
  userData,
  sessionData: userData,
  // 下载统一落在这里（见 windows.js 的 `_wireDownloads`）。放临时目录里，
  //   用例就能真的断言"保存路径在下载目录下、重名会加序号"。
  downloads: path.join(userData, 'Downloads'),
};

const electronStub = {
  app: {
    // 认不得的键若静默返回 `fakeHome`：于是 `app.getPath('sessionData')` 拿到一个
    //   和分区毫无关系的目录，而症状是"本机的插件数据"那一块永远列不出东西
    //   （不报错，只是空）。
    getPath: (k) => (k in appPaths ? appPaths[k] : fakeHome),
    setPath: (k, v) => { appPaths[k] = v; },
    getVersion: () => '0.1.0-test',
    on: () => {},
    // 立刻 resolve：index.js 的启动链挂在 whenReady().then(...) 上，
    // 返回一个永不 settle 的 promise 会让整条链悬住、测试进程直接退出。
    whenReady: () => Promise.resolve(),
    quit: () => { calls.quit = true; },
    exit: () => { calls.exit = true; },
    // Windows 的系统通知认它（见 index.js 顶上那一段）。桩里只要求它存在。
    setAppUserModelId: () => {},
    requestSingleInstanceLock: () => true,
  },
  BrowserWindow: FakeBrowserWindow,
  WebContentsView: FakeWebContentsView,
  Menu: {
    setApplicationMenu: () => { calls.menus++; },
    buildFromTemplate: (tpl) => ({ tpl }),
  },
  ipcMain: {
    handle: (ch, fn) => { calls.ipc.set(ch, fn); },
  },
  // 真的走 HTTP、真的记 cookie 的 session 桩。
  // 如果把 fetch 换成 `async () => ({status:200})`，登录那段逻辑就完全没被测到 ——
  // 而它恰恰是三条「不要改坏」的约束之一。
  session: {
    fromPartition: (partition) => {
      const jar = (partitionJars[partition] = partitionJars[partition] || new Map());
      // 同一个 partition 必须是同一个对象 —— 真机上 Electron 缓存它，而
      //   `_wireDownloads` 靠这个对象去重（见 windows.js）。每次新建的话，
      //   同一个分区会被挂上好几个 `will-download`，一个下载通知好几遍。
      if (sessionStubs[partition]) return sessionStubs[partition];
      const ses = {
        cookies: {
          get: async ({ name }) => (jar.has(name) ? [{ name, value: jar.get(name) }] : []),
        },
        /** 事件挂载点（`will-download` 靠它）。用例用 `fireSession()` 触发。 */
        handlers: {},
        on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); return this; },
        // 回收一个工作区之后的卫生清理。桩里若没有这个方法，那条路就会
        // 每次都抛进 catch 里变成一条没人看的警告 —— 而"清理"正是最容易做错的一格
        // （清错一个分区就是把用户当前那份数据抽掉）。
        //
        // 顺手把 jar 也清掉。不清的话，「删掉之后那份数据还在」这个真机症状
        //   在桩里根本不存在（登录仍然是登录、布局仍然是布局）—— 于是一整类错误
        //   测不出来，而"删了却还在"正是最该被测到的那一类。
        clearStorageData: async () => { calls.cleared.push(partition); jar.clear(); },
        // 分区在磁盘上的目录。名字是折叠过的（`MakePartitionName`，见
        // plugin-data.js 的文件头）—— 桩要如实模拟这一步，否则"拿分区名直接拼路径"
        // 这种错在测试里永远是绿的。
        // 根跟 `app.getPath('sessionData')` 走，不写死 `userData`：两处若各算一遍，
        //   "分区到底落在哪棵树里"这条判据就会在一个假前提上通过。
        getStoragePath: () => path.join(appPaths.sessionData, 'Partitions',
          P.foldAscii(String(partition).replace(/^persist:/, ''))),
        fetch: async (url, opts) => {
          const res = await fetch(url, opts);
          const sc = res.headers.get('set-cookie');
          if (sc) {
            const [k, ...v] = sc.split(';')[0].split('=');
            jar.set(k, v.join('='));
          }
          return res;
        },
      };
      sessionStubs[partition] = ses;
      return ses;
    },
  },
  // 下载完成/失败各发一条（见 windows.js 的 `_notify`）。桩收下每一次 `show()`，
  //   用例据此断言"真的通知了，而且路径在里面"。
  Notification: class {
    constructor(opts) { this.opts = opts; }
    show() { calls.notifications.push(this.opts); }
    static isSupported() { return true; }
  },
  safeStorage: {
    isEncryptionAvailable: () => false,     // 模拟「没有凭据库」，顺便验证降级路径
    encryptString: () => { throw new Error('不该被调用'); },
    decryptString: () => { throw new Error('不该被调用'); },
  },
  // 只有浮窗的收起判据用得到它。桩里如果没有 `screen`，`windows.js`
  //   一 require 就拿到 undefined，而它只在"浮窗开着"时才被调用 ——
  //   于是缺了这一格的表现是"测试全绿，真机上停靠一次就崩"。补上。
  screen: { getCursorScreenPoint: () => ({ x: calls.cursor.x, y: calls.cursor.y }) },
  shell: { openExternal: async () => {} },
  // `showMessageBox` 只被「有会话在跑就别重启」那一条用得到；`showOpenDialog`
  // 只在用例自己把它换掉之后才有人调（见「安装插件…」那一组）—— 这里给一个
  // 默认的"用户按了取消"，于是忘了换的用例不会卡在一个 undefined 上，
  // 而是走到"选空了"那一条（恰好是真实用户最常见的那一下）。
  dialog: {
    showMessageBox: async () => ({ response: 2 }),
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showSaveDialog: async () => ({ canceled: true }),
  },
  clipboard: { writeText: (t) => { calls.clipboard = t; } },
};

const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  return origLoad.call(this, request, ...rest);
};

// ── 让这次启动用测试后端 ──────────────────────────────────────────────────
//
// 这是测试进程那条路：只在非打包版生效，安装包里无论怎么设都不生效。它没有
//   用户界面上的入口，也不读任何设置文件。
//
// 必须在 `require` index.js 之前设好：那个文件在模块加载期只读一次。
process.env.SLURMATE_TEST_BACKEND = '1';
// 把「等待登记」压到 200ms，好在测试里走到 running 态。真实后端不读这个。
process.env.SLURMATE_TEST_ENROLL_MS = '200';

/**
 * 假站点那棵夹具树指向夹具（见 `buildFixtureSiteTree`）。
 *
 * 必须在第一条用例之前、而且要在 index.js 起来之后：
 *   · 文件顶层那时 index.js 还没加载（它的 `_test` 不存在，硬 require 它会在一个
 *     没有 electron 的环境里启动整个客户端 —— 见 `setSitePlugins` 那一段）；
 *   · 而 `setSitePlugins` 里那一句只在"已经加载过"时才生效，第一条用例之前没人
 *     加载过它。
 *
 * 只此一处：指过来之后，换回来由 `setSitePlugins` 负责（每条用例的收尾都会
 *   走到它）。整个套件里"样品树在哪"只有一个答案。
 */
before(() => {
  require('../src/main/index.js')._test.setSampleDir(SITE_TREE);
});

/**
 * session.js 里的定时器全都 unref 了 —— 在 Electron 里这是对的（窗口/应用撑着事件
 * 循环，定时器不该反过来续命），但在测试进程里没有别的东西撑着，事件循环会在
 * 「等待登记」期间直接排空，测试以 "event loop has already resolved" 收场。
 * 所以测试自己撑一根。
 */
const keeper = setInterval(() => {}, 500);
const T0 = Date.now();
setInterval(() => console.error('PROBE', Date.now() - T0), 2000).unref?.();

/**
 * 收尾。
 *
 * 必须把假后端关掉 —— 它真的起了几个进程（每一条会话一个作业侧，每个都在
 * 监听一个端口），不关的话 `node --test` 会一直等它们退出，整个套件就挂住了
 * （表现为：本文件的用例全过，然后没有 summary、没有退出）。
 */
after(async () => {
  console.error('PROBE-after-start', Date.now() - T0);
  clearInterval(keeper);
  Module._load = origLoad;
  try {
    const idx = require('../src/main/index.js');
    const ctl = onlyCtl(idx);
    if (ctl) await ctl.stop();
    const b = idx._test.getBackend();
    if (b) await b.close();
  } catch { /* 尽力而为，不要让收尾本身变成失败 */ }
});

/**
 * 调用一个 IPC 处理器。
 * 注意第一个参数是 event —— 直接调 `handler(payload)` 会把 payload 当成 event，
 * 真正的参数变成 undefined。这个错很难看出来，因为处理器返回的是兜底的错误对象。
 */
const invoke = (ch, ...args) => {
  const h = calls.ipc.get(ch);
  assert.ok(h, `IPC 通道 ${ch} 未注册`);
  return h(null, ...args);
};

/**
 * ── 多开之后用例要用的三个小工具 ───────────────────────────────────────────
 *
 * 会话不再是"那一个"，而是一张表。这些用例绝大多数时候只有一条会话，
 *   所以这里把"唯一那一条"的取法收成三个函数 —— 而不是让每条断言各写一遍
 *   `[...map.values()][0]`（写错了不会报错，只会取到 undefined 然后断言以错误的
 *   理由变绿）。
 */
const onlyRec = (idx) => {
  const m = idx._test.getSessions();
  return m.get([...m.keys()][0]) || null;
};
const onlyCtl = (idx) => { const r = onlyRec(idx); return r && r.controller; };
/** 某一个槽还占着吗（与 index.js 的 `occupied` 同一条判据，经 `live` 暴露）。 */
const occupiedOf = (idx, slot) => {
  const r = idx._test.getSessions().get(slot);
  return Boolean(r) && r.controller
    && !['ended', 'error', 'idle', 'releasing'].includes(r.controller.state);
};
/** 某一个槽那块视图（多开用例要按槽取，不能拿"唯一那一块"）。 */
const viewFor = (w, slot) => {
  const it = w.surfaces.get(slot);
  return it ? it.view : null;
};
/** 假站点上唯一那条会话（用例拿它直接改服务端状态，模拟各种现场）。 */
const onlyFake = (b) => b._occupying()[0] || null;
/** 界面上那一块视图（没有时 null）。 */
const theView = (w) => {
  const it = [...w.surfaces.values()][0];
  return it ? it.view : null;
};
/** 前台的快照（`app:states` 的糖）。 */
const frontSnap = async () => {
  const r = await invoke('app:states');
  const hit = (r.sessions || []).find((x) => x.slot === r.front);
  return (hit && hit.snap) || null;
};
/** 前台那一条的槽 —— 停会话必须指名，不收名字的 stop 会被拒绝。 */
const frontSlotOf = async () => {
  const r = await invoke('app:states');
  return r.front;
};
/**
 * 作业列表里还活着的那些。
 *
 * 为什么要有这一条糖：`op:list` 返回的是服务端记着的每一行，包括已经结束、
 *   还没被 `released_keep` 回收的那些（照实说：真守护进程也是这样，那一行要留
 *   一阵子）。所以 `jobs[0]` 完全可能是上一次用例留下的已结束那一条 ——
 *   直接取下标，红的理由会和想验的事情毫无关系。
 */
const liveJobs = (r) => ((r && r.jobs) || []).filter((j) => j.live);

/** 界面收到的通知（主进程 `win.pushNotice` 推的那一路，形如 `{kind, text}`）。 */
const noticesOf = () =>
  (calls.windows[0] && calls.windows[0].webContents.handlers['send:ui:notice']) || [];

/** 测试后端播种的那条连接的 id（见 index.js 的 `TEST_CONNECTION_ID`）。 */
const TEST_CONN_ID = '__test__';

/**
 * 用户自己配的那些连接 —— 不含测试后端播种的那一条。
 *
 * 条数断言必须走它。写成 `connections.length` 的话，每条用例都要手工把那一条算进去
 *   （算漏一处就是一条看运气的红），而"用户配了几条"这件事本身就与那条夹具连接
 *   无关 —— 这份文件里几乎所有条数断言想说的都是前者。
 */
const mine = (list) => (list || []).filter((c) => c.id !== TEST_CONN_ID);

/** 收尾：把用户自己配的连接删干净。夹具那条留着。 */
async function dropMyConnections() {
  for (const c of mine((await invoke('app:bootstrap')).connections)) {
    await invoke('app:deleteConnection', c.id);
  }
}

async function onlyTestConnection(idx) {
  const cfg = idx._test.getCfg();
  let seed = (cfg.connections || []).find((c) => c.id === TEST_CONN_ID);
  if (!seed) {
    idx._test.seedTestConnection();
    seed = (idx._test.getCfg().connections || []).find((c) => c.id === TEST_CONN_ID);
  }
  assert.ok(seed, '夹具前提：测试后端应当有一条播种的连接');
  for (const c of [...idx._test.getCfg().connections]) {
    if (c.id === seed.id) continue;
    const r = await invoke('app:deleteConnection', c.id);
    assert.equal(r.ok, true, `收尾没删掉 ${c.id}：${JSON.stringify(r)}`);
  }
  await invoke('app:setActiveConnection', seed.id);
  return seed;
}

/**
 * 收成「只剩一条用户自己的连接」（夹具那条当然还在）。返回那条用户连接。
 *
 * 下面那几条用例要的是"把这条连接删掉，看它的工作区与数据跟着走"；夹具那条
 *   留着不管，另建一条用户连接当"那一条"。
 */
async function onlyMyConnection(idx) {
  await onlyTestConnection(idx);
  const r = await invoke('app:saveConnection',
    { user: 'alice', host: '198.51.100.10', port: 10100, workspaceId: null });
  assert.equal(r.ok, true, `夹具没建出用户连接：${JSON.stringify(r)}`);
  const conn = r.connection;
  assert.ok(conn.workspaceId, '夹具前提：新连接要落在一个工作区里');
  await invoke('app:setActiveConnection', conn.id);
  return conn;
}

test('index.js 能加载并完成整个启动流程', async (t) => {
  t.after(() => { Module._load = origLoad; });

  // 这一步就会跑 index.js 的顶层代码（单实例锁 + bootstrap）
  require('../src/main/index.js');
  // 让 whenReady().then(...) 里的 await 链跑完。没有这一步，
  // 下面的断言会在启动流程还没执行时就去查结果。
  await new Promise((r) => setTimeout(r, 500));

  assert.equal(calls.windows.length >= 1, true, '应当创建了窗口');

  const win = calls.windows[0];
  assert.ok((win.webContents.handlers['send:session:states'] || []).length >= 1,
    '应当向面板推过状态');

  // v0.9：启动不自动连。
  //
  //   这一条必须查在这里 —— 这个文件里所有用例共用同一个进程，后面的用例
  //   都会自己连上，那时再查就查不出"启动那一刻连没连"了。而它是这一整版最
  //   要紧的一条行为：接管必须是用户的一个动作，不能是打开客户端的副作用。
  const idx = require('../src/main/index.js');
  assert.equal(idx._test.getBackend().connected, false,
    '启动之后后端必须没有被连上（从前 announceBackend 的最后一句就是 doConnect）');
  assert.equal((await invoke('app:states')).sessions.length, 0,
    '启动时不该有任何会话被接回来');
  // 测试后端启动时就已经播种了那条夹具连接（见 `ensureTestConnection`）——
  //   它不是"下面哪条用例留下的"。
  const seed = (await invoke('app:bootstrap')).connections;
  assert.equal(seed.length, 1, '前置：连接表里只有夹具那一条');
  assert.equal(seed[0].id, TEST_CONN_ID, '而它就是测试后端播种的那条连接');
  assert.ok(seed[0].workspaceId, '它必须播种时就落进一个工作区 —— '
    + '留 null 会被 loadWorkspaces 收束掉，而那条连接下一次启动就没了');
  // 活跃那一格也要收好：`loadConfig` 是在这条连接还不存在的时候跑的，播种不补的话
  //   `cfg` 会停在「有一条连接、却没有活跃连接」这个半截状态里。
  assert.equal((await invoke('app:bootstrap')).activeConnectionId, seed[0].id,
    '播种要一并把活跃连接设成它（列表里唯一的一条）');
  // 旁证：整条启动路径上一次 `connect` 都没发生 —— 界面收到的通知里
  //   不该有那一句（它只在 handleConnectResult 里推）。
  assert.equal(noticesOf().some((n) => /已连接：/.test(n.text || '')), false,
    '启动这一路上不许有过一次成功的连接');

  // IPC 通道注册齐全
  for (const ch of ['app:bootstrap', 'app:probeHosts', 'app:connect', 'app:partitions',
                    'app:start', 'app:states', 'app:doctor', 'app:exportDiagnostics',
                    'app:stop', 'app:reload',
                    // 连接管理：地址必须在界面上可填可删。
                    'app:saveConnection', 'app:deleteConnection', 'app:setActiveConnection',
                    // 主动断开：与「结束会话」同义 —— 用户主动表达的终止，
                    // 一律彻底终止（取消作业 + 释放资源），不留下还在烧的作业
                    'app:disconnect',
                    // 与断开方向相反的那一个：它只放开看护者，
                    // 作业继续在集群上跑。少了这个通道，界面上那颗按钮点了没反应。
                    'app:leave',
                    // 密钥与主机密钥。生成只有两个入口：「新建」时的 app:newKey，
                    // 以及用户显式发起的 app:regenerateKey —— 「保存方式」那个
                    // 下拉框已经删掉，私钥永远加密保存。
                    'app:publicKey', 'app:copyPublicKey', 'app:regenerateKey', 'app:newKey',
                    'app:trustHostKey', 'app:forgetHostKey',
                    // 两条边栏的两格：停靠 / 钉住（`app:hover`），以及对当前那条
                    // 连接测试延迟（`app:probeActive`）。少了它们，那两条栏停上去
                    // 什么都不发生 —— 而"点了没反应"在界面上是查不出原因的。
                    'app:hover', 'app:probeActive',
                    // 右栏那两条：那个「更多」按钮，以及作业屏上按需取一次日志。
                    'app:outMore', 'app:jobLog',
                    // 工作区：一条连接指到一个工作区（多对一），工作区被引用计数回收。
                    // 切走一个「独占」的工作区会让它被删掉，所以主进程会先回
                    // code:'would_discard' 让界面确认 —— 判定权在主进程，不在界面。
                    // （`app:renameWorkspace` 0.23 起不在了：工作区显示成用它的那条
                    //   连接，界面上没有"给它起个名字"这件事。）
                    'app:setConnectionWorkspace',
                    // 测试后端的接缝：这个文件整个跑在测试后端里，所以它们在。
                    // 界面上没有入口，打包版也不注册（见 index.js 的 `testBackend`）。
                    'app:debug', 'app:installSitePlugin', 'app:uninstallSitePlugin']) {
    assert.ok(calls.ipc.has(ch), `缺少 IPC 通道 ${ch}`);
  }
});

test('启动那一路上一次 `doConnect` / `backend.connect` 都不许有', () => {
  // 为什么这条只能查源码：这条判据管的是真后端那一支，而测试进程整个跑在
  //   测试后端里，走不到 `SshBackend`。上面那条用例能验的是"测试后端启动时没被
  //   connect"，而"真后端启动时不会连上上次那条"是行为上验不了的一格。
  //
  //   这确实是弱判据（"源码里有没有这个词"），所以把范围收窄到这个函数体、
  //   把两个词都列上：`doConnect(` 在别的函数里到处都是（`app:connect`、
  //   `app:trustHostKey`），不收紧的话它是一条永远绿的空断言。
  //
  //   这一格的诚实说法是：它是"不许再写回去"的封印，不是"它确实不连"的证明。
  //     要真的验它，得有一台真集群（或一个能演真后端的桩）——那属于账本里
  //     「从未实测过」那一类。
  const src = fs.readFileSync(path.join(REPO, 'client', 'src', 'main', 'index.js'), 'utf8');
  const fn = /async function announceBackend\(\)[\s\S]*?\n\}/.exec(src);
  assert.ok(fn, 'index.js 里应当有 announceBackend() —— 结构变了就更新这条检查');
  assert.equal(/\bdoConnect\s*\(/.test(fn[0]), false,
    'announceBackend 里又出现了 doConnect —— 那正是"打开客户端就自动连上"');
  assert.equal(/backend\.connect\s*\(/.test(fn[0]), false,
    'announceBackend 里又出现了 backend.connect —— 同上');
});

test('app:bootstrap 报告「没有安全存储」，而不是谎报可用', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const b = await invoke('app:bootstrap');
  assert.equal(b.secureStorageAvailable, false);
  // 源码里不许烙进任何真集群的地址：连接表里恰好只有夹具那一条，而它的地址
  //   是留白的那个（环回）。
  assert.ok(Array.isArray(b.connections), 'connections 必须是数组');
  assert.equal(b.connections.length, 1, '连接表里应当恰好有夹具那一条');
  assert.equal(b.connections[0].id, TEST_CONN_ID, '而它必须是测试后端播种的（不是谁手配的一条）');
  assert.equal(b.connections[0].host, '127.0.0.1',
    '夹具那条的地址必须是留白的那个（环回），不许是一个真集群');
  assert.equal(b.connections[0].port, 1, '端口同理 —— 假站点不看它，那三个格子只是必须有值');
  assert.equal(b.connection, undefined, "活动连接不再随 bootstrap 一起下发（它唯一的用途是预填表单，那个行为已删）");
});

test('点开「新建」密钥就已经生成好了，而且每点一次都是一把新的', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const r = await invoke('app:newKey');
  assert.equal(r.ok, true);
  assert.match(r.key.publicKey, /^ssh-ed25519 [A-Za-z0-9+/]+=* slurmate-\d{8}-\d{4}$/,
    '公钥必须是 OpenSSH 一行格式，用户要原样粘到 IDM 里');
  assert.match(r.key.fingerprint, /^SHA256:/);
  // 这台机器没有凭据库 —— 密钥只能留在内存里，绝不该悄悄写明文落盘
  assert.equal(r.key.persisted, false, '没有安全存储时不得自动落盘');
  assert.equal(fs.existsSync(path.join(userData, 'secrets.json')), false,
    '一个字节都不该落盘');

  // 再问一次必须是一把新的。它从前是复用的（"用户可能已经把它注册到 IDM
  //    了"），而那条理由的代价是：点两次「新建」拿到两把一模一样的钥匙，而界面上
  //   除了这个按钮没有别的地方能要一把干净的 —— 新建表单里那个「重新生成密钥」
  //    按钮，除了补这一刀没有别的用处。用户 2026-10-09 定的规矩是：
  //    「新建」永远给一把新的，只有已经保存的连接才留住自己的密钥。
  const again = await invoke('app:newKey');
  assert.notEqual(again.key.publicKey, r.key.publicKey,
    '再点一次「新建」必须换一把新的，不许复用上一把');

  // 也不许把上一把留在「新建位」上：先删后建，那个位上永远只有最后一把
  //   （留着的话，`app:saveConnection` 过户的可能是更早那一把）。
  const pub = await invoke('app:publicKey');
  assert.equal(pub.key.publicKey, again.key.publicKey,
    '「新建位」上只能是最后生成的那一把');
});

test('没有安全存储时，重新生成密钥要明确报告「存不下来」，绝不静默写明文', async (t) => {
  t.after(() => { Module._load = origLoad; });

  const before = await invoke('app:newKey');
  const r = await invoke('app:regenerateKey');       // 不带 connectionId = 「新建」位
  // 密钥本身生成出来了 —— 用户此刻正需要拿它去 IDM 注册，不能因为存不了就什么都不给
  assert.match(r.key.publicKey, /^ssh-ed25519 /);
  assert.notEqual(r.key.publicKey, before.key.publicKey, '重新生成必须真的换一把');
  // 但「存下来了」这件事必须明确否认，界面据此如实告知用户
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_secure_storage');
  assert.equal(fs.existsSync(path.join(userData, 'secrets.json')), false,
    '一个字节都不该落盘 —— 私钥没有「明文保存」这条退路了');

  const after = await invoke('app:publicKey');
  assert.equal(after.key.persisted, false);
  assert.equal(after.key.publicKey, r.key.publicKey,
    '内存里那把必须换成新的，否则界面显示的公钥是旧的');
});

test('密钥按连接隔离：新建那条拿走「新建位」的钥匙，其他连接不受影响', async (t) => {
  t.after(() => { Module._load = origLoad; });

  // 「新建」时用户已经把公钥复制去 IDM 注册了 —— 保存时必须原样把那把交出去
  const pending = (await invoke('app:newKey')).key;
  const a = await invoke('app:saveConnection', { user: 'alice', host: '198.51.100.10', port: 10100 });
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(a.key.publicKey, pending.publicKey,
    '新建时生成的那把公钥必须原样交给这条连接，另生成一把会作废用户刚注册的');

  // 交付之后「新建位」就空了，下一次新建是一把新的钥匙
  const next = (await invoke('app:newKey')).key;
  assert.notEqual(next.publicKey, a.key.publicKey);

  const b = await invoke('app:saveConnection', { user: 'bob', host: '203.0.113.7', port: 10100 });
  assert.equal(b.key.publicKey, next.publicKey);
  assert.notEqual(b.key.publicKey, a.key.publicKey, '两条连接各拿各的钥匙');

  // 作废其中一条，另一条必须原样还在
  const regen = await invoke('app:regenerateKey', { connectionId: a.connection.id });
  assert.notEqual(regen.key.publicKey, a.key.publicKey);
  const aAfter = await invoke('app:publicKey', { connectionId: a.connection.id });
  const bAfter = await invoke('app:publicKey', { connectionId: b.connection.id });
  assert.equal(aAfter.key.publicKey, regen.key.publicKey);
  assert.equal(bAfter.key.publicKey, b.key.publicKey, '重新生成一条不该动到另一条');

  assert.equal((await invoke('app:deleteConnection', a.connection.id)).keyDeleted, true,
    '删掉连接时它的私钥要跟着删');
  assert.equal((await invoke('app:deleteConnection', b.connection.id)).keyDeleted, true);
});

test('连接条目：新增 / 设为活动 / 删除，且落盘', async (t) => {
  t.after(() => { Module._load = origLoad; });

  const saved = await invoke('app:saveConnection',
    { user: 'alice', host: '198.51.100.10', port: 10100, label: '内网' });
  assert.equal(saved.ok, true);
  assert.match(saved.connection.id, /^c[0-9a-f]+$/);

  // 不合法的条目必须被拒绝，而不是补个默认值让用户以为存上了
  const bad = await invoke('app:saveConnection', { user: '', host: 'x', port: 10100 });
  assert.equal(bad.ok, false);

  const b = await invoke('app:bootstrap');
  // `mine()` 是"用户自己配的那些" —— 夹具那条不算（见它的定义处）。
  assert.equal(mine(b.connections).length, 1);
  assert.equal(mine(b.connections)[0].host, '198.51.100.10');
  // 「新建的第一条自动成为活跃连接」这条规矩现在由夹具那条在播种时用掉
  //   （第一次有连接就是它）—— 所以这里不再断言 alice 变成活跃。而活跃那一格
  //   必须指向一条真的存在的连接：悬空的 id 正是这条规矩坏掉的样子。
  assert.equal(b.connections.some((c) => c.id === b.activeConnectionId), true,
    '活跃连接必须指向一条真的存在的连接，不能悬空');

  // 落盘了：重新读配置文件也该看到
  const onDisk = JSON.parse(
    fs.readFileSync(path.join(userData, 'config.json'), 'utf8'));
  assert.equal(mine(onDisk.connections).length, 1);
  // 而夹具那条也落了盘 —— 它要是只在内存里，重启之后连接表就空了。
  assert.equal(onDisk.connections.some((c) => c.id === TEST_CONN_ID), true,
    '夹具那条必须真的写进 config.json');

  // 相同条目检测：界面上的「保存并连接」不改任何字段再点一次，
  //   绝不能又冒出一条 —— 用户看到的是列表越点越长，而分不清该点哪条。
  const again = await invoke('app:saveConnection',
    { user: 'alice', host: '198.51.100.10', port: 10100 });
  assert.equal(again.ok, true);
  assert.equal(again.created, false, '第二次必须报告「复用了已有的那条」');
  assert.equal(mine(again.connections).length, 1, '列表里不能出现第二条相同的');
  assert.equal(again.connection.id, saved.connection.id, '必须复用同一个 id');
  assert.equal(again.connection.label, '内网', '复用不得把已有的备注冲掉');

  // 编辑时把地址改成另一条已有的 —— 拒绝，而不是留下两条同身份、各带一把密钥的
  const other = await invoke('app:saveConnection',
    { user: 'alice', host: '203.0.113.7', port: 10100 });
  const clash = await invoke('app:saveConnection',
    { id: saved.connection.id, user: 'alice', host: '203.0.113.7', port: 10100 });
  assert.equal(clash.ok, false);
  assert.equal(clash.code, 'duplicate');
  assert.match(clash.error, /203\.0\.113\.7/, '要说清楚撞上的是哪个地址');
  assert.equal(mine((await invoke('app:bootstrap')).connections).length, 2, '两条都该原样留着');
  await invoke('app:deleteConnection', other.connection.id);

  const del = await invoke('app:deleteConnection', saved.connection.id);
  assert.equal(del.ok, true);
  assert.deepEqual(mine(del.connections), []);
  assert.equal(del.connections.some((c) => c.id === del.activeConnectionId), true,
    '活跃那一格不能悬空 —— 删掉的正好是活跃连接时，它要落到还剩下的那条上');
});

test('新建连接落在哪个工作区：默认规则 + 表单显式选的那一条', async (t) => {
  t.after(() => { Module._load = origLoad; });

  // ── 第一条连接：没有任何可参照的，新建一个空白工作区 ──
  const a = await invoke('app:saveConnection',
    { user: 'alice', host: '198.51.100.10', port: 10100 });
  assert.equal(a.ok, true);
  const aWs = a.connection.workspaceId;
  assert.ok(aWs, '第一条连接也要落在一个工作区里');
  // 而它不许落进夹具那条的工作区。工作区的含义是"这几条连接算同一个站点"
  //   （一份浏览器存储、一份 origin），而夹具那条指向的是本机的假站点 —— 与用户
  //   真正要连的集群是两个站点。落进去的后果很具体：那个工作区从此永远收不掉
  //   （引用计数永远 ≥1），用户看到的是"删了最后一条连接，数据却还在"。
  //   默认规则由 `isTestWorkspace` 把夹具那一条排除掉。
  const seedWs = (await invoke('app:bootstrap')).connections
    .find((c) => c.id === TEST_CONN_ID).workspaceId;
  assert.notEqual(aWs, seedWs,
    '用户自己的连接不许落进夹具那条的工作区 —— 那会让它永远收不掉');

  // ── 同一台机器再加一条（换个账号）：落到同一个工作区 ──
  //   这是整条规则存在的理由：连同一台集群两次，用户要的是同一份编辑器布局
  //     与登录状态，不是一张白纸。
  const same = await invoke('app:saveConnection',
    { user: 'bob', host: '198.51.100.10', port: 10100 });
  assert.equal(same.connection.workspaceId, aWs, '同址，同一个工作区');

  // ── 换一台机器：再把活跃连接切到"另一台"上，然后新建一条回到第一台的 ——
  //   默认规则要按地址找，而不是按"活跃"。这一格正是两条规则分得开的地方：
  //   按活跃找的话它会落到 203.0.113.7 那个工作区里，而用户拿到的是一张白纸。
  const far = await invoke('app:saveConnection',
    { user: 'alice', host: '203.0.113.7', port: 10100 });
  await invoke('app:setActiveConnection', far.connection.id);
  const back = await invoke('app:saveConnection',
    { user: 'carol', host: '198.51.100.10', port: 10100 });
  assert.equal(back.connection.workspaceId, aWs,
    '同址那条赢过活跃连接那条 —— 活跃在 203.0.113.7 上也不行');

  // ── 而一条不认识的地址：新建一份空白工作区，不跟着活跃连接走 ──
  //   2026-10-20 起这条规则删掉了「活跃连接」那一档：不同机器各自一份布局，
  //     要共享就在表单里显式选。
  const other = await invoke('app:saveConnection',
    { user: 'alice', host: '192.0.2.44', port: 10100 });
  assert.notEqual(other.connection.workspaceId, far.connection.workspaceId,
    '不认识的地址不跟着活跃连接走 —— 那是两台不同的机器');
  assert.ok(other.connection.workspaceId, '它仍然要落在一个工作区里');

  // ── 界面显式选一个（表单里的「③ 工作区」）：它赢过默认规则 ──
  const picked = await invoke('app:saveConnection',
    { user: 'dave', host: '192.0.2.99', port: 10100, workspaceId: aWs });
  assert.equal(picked.connection.workspaceId, aWs);

  // ── 界面要一个新的（`null`）：新建一个空白工作区，不是一个已存在的 ──
  const before = (await invoke('app:bootstrap')).workspaces.length;
  const fresh = await invoke('app:saveConnection',
    { user: 'erin', host: '192.0.2.98', port: 10100, workspaceId: null });
  const after = (await invoke('app:bootstrap')).workspaces;
  assert.equal(after.length, before + 1, '要一个新的就真的多一个');
  assert.ok(after.some((l) => l.id === fresh.connection.workspaceId));
  assert.notEqual(fresh.connection.workspaceId, aWs);

  // ── 一个不存在的工作区：拒，而且不许留下半截改动 ──
  const ghost = await invoke('app:saveConnection',
    { user: 'frank', host: '192.0.2.97', port: 10100, workspaceId: 'wffffffffffff' });
  assert.equal(ghost.ok, false);
  assert.match(ghost.error, /工作区不存在/);
  assert.equal((await invoke('app:bootstrap')).connections.some((c) => c.user === 'frank'), false,
    '被拒的那一条不该留在配置里（查存在性必须排在改配置之前）');

  // ── 界面读默认值的那一句查询：与保存时用的是同一份规则 ──
  const q = await invoke('app:defaultWorkspace', { host: '198.51.100.10', port: 10100 });
  assert.deepEqual(q, { ok: true, workspaceId: aWs },
    '表单显示的默认值就是保存时会落进的那个 —— 两份实现会漂开，而症状是'
    + '「界面说 A、存进去是 B」，两边都不报错');
  // 一个从没见过的地址：给的是 null（新建一份空白），不是"获取失败"，
  //   也不再跟着活跃连接走（2026-10-20 起）。
  const q2 = await invoke('app:defaultWorkspace', { host: '192.0.2.250', port: 10100 });
  assert.equal(q2.ok, true);
  assert.equal(q2.workspaceId, null);

  await dropMyConnections();
  assert.deepEqual(mine((await invoke('app:bootstrap')).connections), [],
    '夹具那条当然还在 —— 收尾只收用户自己配的那些');
});

test('换一份数据：另开一份 / 复用别处的 / 有会话就拒', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);

  // 一个要一份数据的插件（`ports: 1` 它有一份"用哪一份数据"）。
  const id = mintId();
  putSitePlugin({
    id, name: 'space-swap',
    over: { contributes: { ports: 1, concurrent: false, surface: { kind: 'web', path: '/' } } },
  });
  idx._test.getBackend().debugAddSitePlugin('space-swap');

  const wsRefs = (wsId) => {
    const ws = idx._test.getCfg().workspaces.find((l) => l.id === wsId);
    return (ws && ws.refs) || {};
  };
  const wsA = (await invoke('app:bootstrap')).connections[0].workspaceId;
  // 第二条连接另起一个空工作区（显式要一个新的），好试"复用别处的"那一支
  const b = await invoke('app:saveConnection',
    { user: 'bob', host: '198.51.100.20', port: 10100, workspaceId: null });
  const wsB = b.connection.workspaceId;
  assert.notEqual(wsB, wsA);

  // ── ① 界面没表态（键缺席），一个字都不改，也不造数据 ──
  const quiet = await invoke('app:setWorkspaceRef', { workspaceId: wsA, pluginId: id });
  assert.equal(quiet.ok, true);
  assert.equal(quiet.droppedOld, false);
  assert.deepEqual(wsRefs(wsA), {}, '没表态不该凭空造出一份数据来');
  assert.equal(quiet.spaces.length, 0);

  // ── ② 另开一份（`null`），造一份、指过去 ──
  const made = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null });
  assert.equal(made.ok, true);
  const s1 = wsRefs(wsA)[id];
  assert.ok(s1, '另开一份之后引用表要指着它');
  assert.equal(made.droppedOld, false, '第一次没有"旧的那一份"可删');

  // ── ③ 再另开一份：旧那一份会被删掉，没确认之前必须拒，且什么都不动 ──
  const ask = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null });
  assert.equal(ask.ok, false);
  assert.equal(ask.code, 'would_discard');
  // 这句话要说得足够：用户是按它做决定的（不可逆），所以"会被删掉"三个字
  //   必须在里面，而不是一句"会影响一些数据"。
  assert.match(ask.error, /会被删掉/);
  assert.equal(wsRefs(wsA)[id], s1, '没确认之前配置一个字都不许动');
  // 而没确认时也不许已经把新数据造出来（次序：先问，后动手）
  const cfg1 = idx._test.getCfg();
  assert.equal(cfg1.spaces.filter((s) => s.pluginId === id).length, 1,
    '被否掉的那一次不该在配置里留下一份没人要的数据');

  const again = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null, confirmDiscard: true });
  assert.equal(again.ok, true);
  const s2 = wsRefs(wsA)[id];
  assert.notEqual(s2, s1);
  // 而"删掉了"这件事要如实报出来（界面拿它给用户一句话）—— 这一格是事后
  //   数的，不是把上面那个预判原样返回。
  assert.equal(again.droppedOld, true);
  assert.equal(again.spaces.some((s) => s.id === s1), false, '旧那一份真的不在了');

  // ── ④ 复用别的工作区那一份：两个工作区指着同一份数据 ──
  const madeB = await invoke('app:setWorkspaceRef',
    { workspaceId: wsB, pluginId: id, spaceId: null });
  assert.equal(madeB.ok, true);
  const sB = wsRefs(wsB)[id];
  // 这一句钉的是最常见的那条起点：这个工作区还没有这个插件的数据（`oldId`
  //   是 null），而用户要一份新的。少了下面 `null` 那一支的那个判据，这里会返回
  //   `ok: true` 而什么都没发生 —— 一个静默的空操作。
  assert.ok(sB, '从一个空引用表出发也要真的建出一份来');
  const reuse = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: sB, confirmDiscard: true });
  assert.equal(reuse.ok, true);
  assert.equal(wsRefs(wsA)[id], sB, '指过去了 —— 共用同一份');
  assert.equal(reuse.droppedOld, true, '自己那一份 s2 没人指着了，收掉');
  // 这一份被两个工作区指着，它必须还在。这正是"数据与工作区是两层"
  //   那句话的可执行版本：收的是"没人指着的那一份"，不是"我刚换掉的那一份"。
  assert.equal(reuse.spaces.some((s) => s.id === sB), true);
  const plan = reuse.workspaces;
  assert.deepEqual(plan.find((l) => l.id === wsA).refs[id], sB);
  assert.deepEqual(plan.find((l) => l.id === wsB).refs[id], sB);
  assert.equal(plan.find((l) => l.id === wsA).spaces.includes(sB), true);

  // ── ⑤ 三种"指不过去" ──
  const noPlugin = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ', spaceId: sB });
  assert.equal(noPlugin.ok, false);
  assert.match(noPlugin.error, /没有这个插件/);

  const noWs = await invoke('app:setWorkspaceRef',
    { workspaceId: 'wffffffffffff', pluginId: id, spaceId: sB });
  assert.equal(noWs.ok, false);
  assert.match(noWs.error, /工作区不存在/);

  // 一份别的插件的数据：拒。指过去之后这个插件会去读写一份路径中间那段
  //   属于别人的存储 —— 而路径是拼出来的，它读得通，只是里面是别人的文件。
  const other = mintId();
  putSitePlugin({
    id: other, name: 'other-space',
    over: { contributes: { ports: 1, concurrent: false, surface: { kind: 'web', path: '/o' } } },
  });
  const madeOther = await invoke('app:setWorkspaceRef',
    { workspaceId: wsB, pluginId: other, spaceId: null });
  assert.equal(madeOther.ok, true);
  const sOther = wsRefs(wsB)[other];
  const cross = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: sOther });
  assert.equal(cross.ok, false);
  assert.match(cross.error, /不是这个插件/);
  assert.equal(wsRefs(wsA)[id], sB, '拒了之后引用表一个字都没动');

  // 共享组对不上的那一份：拒。指过去只会得到"看起来换好了、开会话时又变回
  //   新的"的假动作 —— 因为 `spaceFor` 发现记着的组与现算的不一致时会另开一份。
  //   这一格够得着：作者改了 `contributes.data.inherit`（或者 `perVersion`）之后，
  //   盘上那一份就永远落在这个判据的"不一致"那一侧。
  idx._test.getCfg().spaces.push(
    { id: 'sffffffffffff', pluginId: id, group: 'old-group', ports: [18099] });
  const stale = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: 'sffffffffffff' });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /共享组/);

  // 不要数据空间的插件没有这一格（界面根本不会画）。这一句留着是因为
  //   少了它会给一个永远不会读它的插件凭空造一份数据。
  const noNeed = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: relayId(), spaceId: null });
  assert.equal(noNeed.ok, false);
  assert.match(noNeed.error, /不要数据空间/);

  // ── ⑥ 这个插件在这个工作区里正跑着，拒（不是提示，是拒）──
  //
  //   理由：跑着的那一条手里攥着的是开局那一刻的那一份。改掉这一格之后它照旧
  //     跑在旧的那一份上，而客户端一重启、`reattachOne` 会按新引用去算分区与数据
  //     目录 —— 那条作业就接不回来了，且看不出为什么。
  await invoke('app:setActiveConnection', (await invoke('app:bootstrap')).connections[0].id);
  const run = await startRunning(idx, 'space-swap');
  const live = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null, confirmDiscard: true });
  assert.equal(live.ok, false);
  assert.equal(live.code, 'session_running');
  assert.match(live.error, /space-swap/, '要说得出是哪个插件、哪个工作区');
  assert.equal(run.ctl.state, 'running', '被拒之后那条会话一动不动');

  await invoke('app:stop', { slot: run.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);

  for (const c of (await invoke('app:bootstrap')).connections) {
    await invoke('app:deleteConnection', c.id);
  }
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('共用的一张表：分叉 / 一起改 / 指名不了就拒', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);

  const id = mintId();
  putSitePlugin({
    id, name: 'shared-ref',
    over: { contributes: { ports: 1, concurrent: false, surface: { kind: 'web', path: '/' } } },
  });
  idx._test.getBackend().debugAddSitePlugin('shared-ref');

  const cfgOf = () => idx._test.getCfg();
  const refsOf = (wsId) => {
    const ws = cfgOf().workspaces.find((l) => l.id === wsId);
    return (ws && ws.refs) || {};
  };
  const wsOf = (connId) =>
    (cfgOf().connections.find((c) => c.id === connId) || {}).workspaceId;

  // 连接表是跨用例共享的（同一个进程、同一份测试配置）。不先收干净，
  //   上一批用例留下的连接会让"这条工作区有几条连接在用"这个前提不成立 ——
  //   而失败信息看着像分叉逻辑坏了。
  const a = await onlyTestConnection(idx);
  const wsA = a.workspaceId;
  assert.equal(cfgOf().connections.filter((c) => c.workspaceId === wsA).length, 1,
    '前提：这条连接一开始独占那张表');

  // 先给这张表建一份数据 —— 要在第二条连接进来之前做：那之后这张表就有
  //   两个共享者了，这一发本身会被 `shared` 拦下（那正是下面要验的东西）。
  const made = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null, connectionId: a.id });
  assert.equal(made.ok, true);
  const s1 = refsOf(wsA)[id];
  assert.ok(s1, '前提：这个工作区里有这个插件的一份数据');

  // 第二条连接显式落进同一个工作区 —— 默认规则做不到这一点（它按地址找同址的）
  const b = await invoke('app:saveConnection',
    { user: 'bob', host: '198.51.100.20', port: 10100, workspaceId: wsA });
  assert.equal(b.connection.workspaceId, wsA, '前提：两条连接共用一张表');
  const bId = b.connection.id;

  // ── ① 没表态 scope，回 `shared`，而且配置一个字都不动 ──
  //   这一问问的不是"会不会删东西"（那是 would_discard），是改动会落到谁头上。
  //     少了它，用户在这条连接上改一格，另外几条跟着一起变 —— 而它们各自的界面上
  //     什么都没发生，要到下一次开会话才发现自己用了别的数据。
  const ask = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null, connectionId: a.id, confirmDiscard: true });
  assert.equal(ask.ok, false);
  assert.equal(ask.code, 'shared');
  // 只回 id：名字由界面取（它才有那条"有备注用备注"的规则）
  assert.deepEqual(ask.others, [bId]);
  assert.match(ask.error, /还有 1 条连接在用/);
  assert.equal(refsOf(wsA)[id], s1, '还没拿定主意之前配置一个字都不许动');

  // ── ② 分叉：先给这条连接复制一张自己的表，在那张上改 ──
  const fork = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null, connectionId: a.id,
      scope: 'fork', confirmDiscard: true });
  assert.equal(fork.ok, true);
  assert.ok(fork.forked, '分叉了就要说得出新表叫什么（界面拿它告诉用户）');
  const wsA2 = wsOf(a.id);
  assert.notEqual(wsA2, wsA, '这条连接要移动到新表上');
  assert.equal(wsOf(bId), wsA, '另一条连接不许被移动');
  assert.equal(refsOf(wsA)[id], s1, '原来那张表的这一格一个字都没动');
  const s2 = refsOf(wsA2)[id];
  assert.ok(s2 && s2 !== s1, '新表里换成了一份新的');
  // 而旧那一份必须还在：原来那张表还指着它。这一格正是"分叉"与"一起改"
  //    的全部差别 —— 分叉不该顺手把别人正在用的东西删掉。
  assert.equal(fork.spaces.some((s) => s.id === s1), true,
    '若分叉把旧那一份删掉，另外那条连接脚下的数据就没了');
  assert.equal(fork.droppedOld, false);

  // ── ③ 「全部一起改」：这一张表上的人一起变 ──
  const c = await invoke('app:saveConnection',
    { user: 'carol', host: '198.51.100.30', port: 10100, workspaceId: wsA });
  const all = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null, connectionId: bId,
      scope: 'all', confirmDiscard: true });
  assert.equal(all.ok, true);
  assert.equal(all.forked, null, '「一起改」不分叉 —— 没有新表可报');
  assert.equal(wsOf(bId), wsA, '一起改不动连接指向哪张表');
  const s3 = refsOf(wsA)[id];
  assert.notEqual(s3, s1);
  assert.notEqual(s3, s2, 's2 在新表上，这张表上要另开一份');
  assert.equal(all.droppedOld, true, 's1 现在没人指着了，收掉');
  assert.equal(c.connection.workspaceId, wsA, '前提：第三条也在这张表上');

  // ── ④ 一个人独占一张表时不问（没有第二个受影响的人）──
  const alone = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA2, pluginId: id, spaceId: null, connectionId: a.id, confirmDiscard: true });
  assert.equal(alone.ok, true, '只有一条连接在用，直接改，不弹框');

  // ── ⑤ 分叉要指名：答不出来就不许猜 ──
  const noName = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null, scope: 'fork' });
  assert.equal(noName.ok, false);
  assert.match(noName.error, /指名/);
  // 指了一条不在这个工作区的连接：同样拒（拿"谁活跃"去猜的话，这一格会
  // 悄悄把活跃那条挪走 —— 而用户按的是另一条连接的插件块）
  const wrongConn = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null, scope: 'fork', connectionId: a.id });
  assert.equal(wrongConn.ok, false);
  assert.match(wrongConn.error, /指名/);
  const badScope = await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null, connectionId: bId, scope: 'maybe' });
  assert.equal(badScope.ok, false);
  assert.match(badScope.error, /all 或 fork/);

  for (const x of (await invoke('app:bootstrap')).connections) {
    await invoke('app:deleteConnection', x.id);
  }
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('分层回收：一份数据被两个工作区引用，删一个工作区不动它', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);

  const id = mintId();
  putSitePlugin({
    id, name: 'two-layer',
    over: { contributes: { ports: 1, concurrent: false, surface: { kind: 'web', path: '/' } } },
  });
  idx._test.getBackend().debugAddSitePlugin('two-layer');

  const cfgOf = () => idx._test.getCfg();
  const refsOf = (wsId) => {
    const ws = cfgOf().workspaces.find((l) => l.id === wsId);
    return (ws && ws.refs) || {};
  };
  const hasWs = (wsId) => cfgOf().workspaces.some((l) => l.id === wsId);
  const hasSpace = (sid) => cfgOf().spaces.some((s) => s.id === sid);

  // 连接表跨用例共享，先把用户那几条收干净，再摆出这一条 `a`。
  //   这条不能是夹具那条：下面要删掉它来看工作区怎么收，而夹具那条是后面
  //     要留着当"活跃连接"用的。
  await onlyTestConnection(idx);
  const aR = await invoke('app:saveConnection',
    { user: 'alice', host: '198.51.100.10', port: 10100, workspaceId: null });
  assert.equal(aR.ok, true, `夹具没建出连接：${JSON.stringify(aR)}`);
  const a = aR.connection;
  const wsA = a.workspaceId;
  const nameA = cfgOf().workspaces.find((l) => l.id === wsA).name;

  const b = await invoke('app:saveConnection',
    { user: 'bob', host: '198.51.100.20', port: 10100, workspaceId: null });
  const wsB = b.connection.workspaceId;
  assert.notEqual(wsB, wsA);

  // wA 里建一份，再让 wB 复用它，一份数据被两个工作区指着
  await invoke('app:setWorkspaceRef',
    { workspaceId: wsA, pluginId: id, spaceId: null, connectionId: a.id });
  const s1 = refsOf(wsA)[id];
  const reuse = await invoke('app:setWorkspaceRef',
    { workspaceId: wsB, pluginId: id, spaceId: s1, connectionId: b.connection.id });
  assert.equal(reuse.ok, true);
  assert.equal(refsOf(wsB)[id], s1, '前提：两个工作区指着同一份');

  // ── ① 删掉第一条连接，wA 那一层收掉，数据那一层一个字都不动 ──
  const before = noticesOf().length;
  const d1 = await invoke('app:deleteConnection', a.id);
  assert.equal(d1.ok, true);
  assert.equal(hasWs(wsA), false, '没有连接在用、也没有会话在跑，这张表该收掉');
  assert.equal(hasSpace(s1), true,
    '还有 wB 指着它 —— 收它就是删活数据。这一格就是"数据不属于任何工作区"那句话');
  // 而且要说出来：这是别的屏幕上才看得见的变化（用户是在连接列表上按的删除）。
  const said = noticesOf().slice(before).map((n) => n.text).join('\n');
  assert.match(said, /没有谁在用了/, `收掉了要出声：${said}`);
  assert.match(said, new RegExp(nameA), `要说清收掉的是哪一个：${said}`);

  // ── ② 删掉最后那条，数据那一层才归零 ──
  const before2 = noticesOf().length;
  const d2 = await invoke('app:deleteConnection', b.connection.id);
  assert.equal(d2.ok, true);
  assert.equal(hasWs(wsB), false);
  assert.equal(hasSpace(s1), false, '这下真的没人指着了');
  const said2 = noticesOf().slice(before2).map((n) => n.text).join('\n');
  assert.match(said2, /没有谁在用了/, `收掉了要出声：${said2}`);
  // 两层要分开报：工作区没了不等于它的数据没了（上面那一格刚验过），而数据
  //   没了也一定伴随一张表没了。合成一句"回收了 N 项"的话，用户分不出自己那份数据
  //   是不是还在 —— 而那是他此刻唯一想问的事。
  assert.match(said2, /的一份数据/, `数据那一层也要说得出是哪一份：${said2}`);

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('活会话护着它那个工作区 —— 连接全移动走了也同理', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);

  const id = mintId();
  putSitePlugin({
    id, name: 'dev-ws',
    over: { contributes: { ports: 1, concurrent: false, surface: { kind: 'web', path: '/' } } },
  });
  idx._test.getBackend().debugAddSitePlugin('dev-ws');

  // 这一条的前提是"一个没有连接指着、却有活会话跑着的工作区不许被回收"。
  //   造法是"把连接从那个工作区移动走"：挪走之后它的引用计数是 0，而那条会话
  //   照样跑在它上面。
  const cfgOf = () => idx._test.getCfg();
  await onlyTestConnection(idx);
  const aR = await invoke('app:saveConnection',
    { user: 'alice', host: '198.51.100.10', port: 10100, workspaceId: null });
  assert.equal(aR.ok, true, `夹具没建出连接：${JSON.stringify(aR)}`);
  const conn = aR.connection;
  const w1 = conn.workspaceId;
  await invoke('app:setActiveConnection', conn.id);

  const run = await startRunning(idx, 'dev-ws');
  const ws = cfgOf().workspaces.find((l) => l.id === w1);
  assert.ok(ws, '会话起来之后那个工作区还在');
  const sid = ws.refs[id];
  assert.ok(sid, '前提：那个工作区里指着这个插件的那一份');

  // 先把活跃连接换成夹具那条（这一步不动引用计数），再把这条连接挪到一个新
  //   工作区 —— 至此 w1 没有任何连接指着它了，而那条会话正跑在上面。
  //   （不先换活跃的话，挪这一下会顺手把会话也搬到新工作区去，那就没得验了。）
  const seed = (await invoke('app:bootstrap')).connections.find((c) => c.id === TEST_CONN_ID);
  await invoke('app:setActiveConnection', seed.id);
  const moved = await invoke('app:setConnectionWorkspace',
    { connectionId: conn.id, workspaceId: null, confirmDiscard: true });
  assert.equal(moved.ok, true, `移动不动：${JSON.stringify(moved)}`);
  assert.equal(cfgOf().connections.some((c) => c.workspaceId === w1), false,
    '前提：已经没有任何连接指着 w1 了（引用计数归零）');

  // 一个与引用计数无关的改动（改这条连接的备注）也会把 commitConfig 叫起来，而那一句
  //    `pruneWorkspaces` 数的是"还有几条连接指着它" —— 此刻是 0。
  //    护住它的是那条活会话（`liveWorkspaceIds`）—— 这正是那条「一条连接都没有
  //    就不回收」的豁免删掉之后，这个场景唯一还站得住的东西。
  //    少了它，每一次改动都会把工作区连同它指着的那些数据收掉，而那条
  //    会话正跑在上面 —— 症状是「布局老是丢」，且没有任何一处会红。
  const rn = await invoke('app:saveConnection', { ...conn, label: '演示连接' });
  assert.equal(rn.ok, true, JSON.stringify(rn));
  assert.equal(cfgOf().workspaces.some((l) => l.id === w1), true,
    '会话还跑在它上面 —— 收掉它就是把那条会话脚下的数据抽掉');
  assert.equal(cfgOf().spaces.some((s) => s.id === sid), true,
    '那份数据也不许动');
  assert.equal(run.ctl.state, 'running', '那条会话一动不动');

  await invoke('app:stop', { slot: run.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await invoke('app:deleteConnection', conn.id);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('主动断开：没开会话时可用，且活动连接不会被忘掉', async (t) => {
  t.after(() => { Module._load = origLoad; });

  const saved = await invoke('app:saveConnection',
    { user: 'alice', host: '198.51.100.10', port: 10100 });
  const r = await invoke('app:disconnect');
  assert.equal(r.ok, true);

  // 断开的是「这一跳」，不是「这条连接」—— 配置里必须还在，
  // 否则用户再点「连接」会发现地址没了，得重填一遍
  const b = await invoke('app:bootstrap');
  assert.equal(mine(b.connections).length, 1, '条目必须留着（断开断的是这一跳）');
  assert.equal(b.connections.some((c) => c.id === b.activeConnectionId), true,
    '活跃那一格不能悬空');
  assert.equal(b.whoami, null, '断开后不能再声称知道对面是谁');

  // 这个文件里所有用例共用同一个 Electron 实例，假后端也被真的关掉了 ——
  // 接回去，否则后面的会话用例会撞上「假后端尚未 connect()」
  const back = await invoke('app:connect', { connectionId: saved.connection.id });
  assert.equal(back.ok, true, '断开之后必须能重新接上，否则「断开」就是个单向门');
  await invoke('app:deleteConnection', saved.connection.id);
});

test('地址探测：一条连接都没有时返回空，不回退到任何预置地址', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const hostsMod = await import('../src/main/hosts.js');
  const hosts = hostsMod.default || hostsMod;

  // probeAll([]) 必须返回空列表 —— 回退会让「用户改了配置但没生效」
  // 表现为「一切正常」，是最难查的一类问题
  assert.deepEqual(await hosts.probeAll([]), []);
  assert.deepEqual(await hosts.probeAll(undefined), []);
  // 字段不全的条目直接跳过，不猜端口
  assert.deepEqual(await hosts.probeAll([{ host: 'x' }]), []);
});

test('对当前那条连接探一次延迟：探到给毫秒数，探不到给原因', async (t) => {
  const hostsMod = await import('../src/main/hosts.js');
  const hosts = hostsMod.default || hostsMod;

  // 真的起一个会说 SSH banner 的 TCP 服务。这一条路从前没有任何用例 ——
  //   唯一碰到 `app:probeActive` 的那条走的是"夹具那条连接"那个提前 return 的
  //   分支，于是 `index.js` 调了一个 hosts.js 根本没导出的函数，整套还是绿的，
  //   而真机上点「测试延迟」收到的是 `hosts.probeHost is not a function`
  //   （真机 2026-10-16）。
  const srv = net.createServer((s) => s.write('SSH-2.0-probe-test\r\n'));
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const port = srv.address().port;
  t.after(() => { try { srv.close(); } catch { /* 已经关了 */ } });

  const ok = await hosts.probeHost({ host: '127.0.0.1', port });
  assert.equal(ok.reachable, true, JSON.stringify(ok));
  assert.equal(typeof ok.rttMs, 'number', '探到了就要给一个毫秒数');

  await new Promise((res) => srv.close(res));
  const bad = await hosts.probeHost({ host: '127.0.0.1', port });
  assert.equal(bad.reachable, false, JSON.stringify(bad));
  assert.equal(bad.rttMs, null,
    '探不到时不许给一个 0 —— 界面上那一位是"延迟 N ms"，0 读起来像"非常快"');
  assert.ok(bad.error, '要说清是超时、被拒、还是端口开着但不是 SSH');
});

test('index.js 在 hosts 上叫得出来的每个名字，hosts.js 都真的导出了', async () => {
  // 跨文件的判据，守的是一类静默的崩：调用点写 `hosts.foo(...)` 而 hosts.js
  //   不再导出 foo 时，只有真跑到那一行才发现 —— 而它跑在一条没有被任何用例
  //   覆盖的分支上。`app:probeActive` 就是这样崩着上线的。
  //   "每条分支都要有用例"做不到，但"叫得出来的名字都存在"做得到。
  const src = fs.readFileSync(new URL('../src/main/index.js', import.meta.url), 'utf8');
  const hostsMod = await import('../src/main/hosts.js');
  const hosts = hostsMod.default || hostsMod;
  const used = new Set([...src.matchAll(/\bhosts\.([A-Za-z_$][\w$]*)\s*\(/g)]
    .map((m) => m[1]));
  assert.ok(used.size > 0, '这条判据要有分母：index.js 里一个 hosts.* 都没找到');
  const missing = [...used].filter((n) => typeof hosts[n] !== 'function');
  assert.deepEqual(missing, [],
    `index.js 里叫了这些名字，而 hosts.js 没导出：${missing.join('、')}`);
});

test('app:debug 在测试后端里可用（真机上造不出来的状态）', async (t) => {
  t.after(() => { Module._load = origLoad; });
  for (const what of ['daemon-down', 'tunnel-down', 'reap', 'reset']) {
    const r = await invoke('app:debug', what);
    assert.equal(r.ok, true, `${what} 应当可用，实际：${JSON.stringify(r)}`);
  }
  // 认不出的动作必须说它认不出，而且要连着那句措辞一起钉住：这一条防的是
  //   一种已经发生过的残留 —— 调用方写了一个已经被删掉的动作、又不看返回值，
  //   于是那一行一直绿着、什么都没做（`boot.test.mjs` 里原来那行 `'packages'`
  //   就是这个形状）。只断言 `ok === false` 不够：有人把兜底改成别的话时，
  //   "认不出"与"临时不可用"会变成同一句话，而它们要用户做的事完全不同。
  const unknown = await invoke('app:debug', 'nonsense');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, '未知的调试动作',
    `认不出的调试动作要明说是认不出，实际：${JSON.stringify(unknown)}`);
});

test('app:state 在没开会话时返回 null，而不是崩', async (t) => {
  t.after(() => { Module._load = origLoad; });
  assert.deepEqual((await invoke('app:states')).sessions, [],
    '没有会话时应当是空表，而不是崩或回 null');
});

test('分区来自 Slurm（不是配置里的「用途」），且没权限的要标出来', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const r = await invoke('app:partitions');
  assert.equal(r.ok, true);
  // 分区是查出来的，客户端不再自己维护一份「用途 → 分区」的声明式配置
  assert.deepEqual(r.partitions.map((p) => p.name).sort(),
    ['2080TI', 'A6000', 'DEBUG', 'RTX8000']);
  // 没权限的分区必须带 allowed:false 与原因，界面据此禁用并说明
  const denied = r.partitions.find((p) => p.name === 'DEBUG');
  assert.equal(denied.allowed, false);
  assert.ok(denied.reason, '禁用必须给出理由，而不是让用户猜');
});

test('开会话：创建 web-demo 视图，并真的自动登录成功', async (t) => {
  t.after(() => { Module._load = origLoad; });

  const before = calls.views.length;
  // 高级选项的临时覆盖：只传真实填了的键。这里模拟用户填了 4 核，
  // 内存不填 → 由服务端用自己的默认值（而不是客户端编一个）。
  await appStart({ cpus: 4 }, 'web-demo');

  // 等登记完成（假后端 200ms）+ 建隧道 + 登录
  const view = await (async () => {
    const deadline = Date.now() + 15000;
    for (;;) {
      const v = calls.views[before];
      if (v && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(v.webContents._url)) return v;
      if (Date.now() > deadline) {
        const snap = await frontSnap();
        assert.fail(`等待 web-demo 视图超时。当前状态：${JSON.stringify(snap)}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  })();

  // 视图必须加载字面 127.0.0.1 的地址 —— 用 localhost 会是另一个 origin，
  // localStorage 不共享，而且可能解析成 ::1。
  assert.match(view.webContents._url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  // partition = 这个插件的完整身份（见 plugin-data.js 的文件头）：插件 id @
  //   共享组 @ 实例。三样缺一不可：
  //   · 末段是工作区 id，不是端口 —— 按端口命名会让「A 工作区被回收后端口被新工作区
  //     复用」时，新工作区的「空白工作区」继承 A 的 localStorage 与登录 cookie；
  //   · 中间那段是清单里写的 `editor`（写死了几个版本共用一份，这正是 web-demo
  //     升级不丢布局的原因）；
  //   · 头一段是插件 id —— 少了它，两个都声明了 ports 的插件共用一个工作区时
  //     会读写同一份存储（今天只有一个这样的插件，所以那是个还没炸的洞）。
  const partition = view._opts.webPreferences.partition;
  assert.match(partition, /^persist:[0-9A-HJKMNP-TV-Z]{26}@editor@s[0-9a-f]{12}$/,
    `实际：${partition}`);
  // 只有测试后端才注入 preload（按键对照）；真实模式注入会污染 IDE
  assert.match(String(view._opts.webPreferences.preload || ''), /demo\.js$/);
  assert.equal(view._opts.webPreferences.backgroundThrottling, false,
    'IDE 不能被 Chromium 节流 —— 那会让终端看起来「卡住」且没有报错');

  // 登录成功的判据是 cookie jar 里有没有 cookie，不是 HTTP 状态码。
  //   注意要等 —— 视图的 loadURL 在自动登录之前就返回了，立刻断言会撞上竞态。
  const jar = partitionJars[partition];
  const ok = await (async () => {
    const deadline = Date.now() + 8000;
    for (;;) {
      if (jar && jar.has('web-demo-session')) return true;
      if (Date.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
  if (!ok) {
    const notices = calls.windows[0].webContents.handlers['send:ui:notice'] || [];
    assert.fail('自动登录应当把会话 cookie 放进该 partition 的 jar 里。外壳通知：\n  '
      + notices.map((n) => `${n.kind}: ${n.text}`).join('\n  ')
      + '\n  jars: ' + JSON.stringify(Object.keys(partitionJars)));
  }

  // 主动断开 = 彻底终止。会话跑着的时候点「断开」，必须先取消作业、释放资源，
  //   而不是把作业留在集群上继续占着节点，界面上却显示「未连接」。
  const dis = await invoke('app:disconnect');
  assert.equal(dis.ok, true);
  assert.ok(dis.released, '断开必须带上是如何释放的，不能只回一句 ok');
  assert.equal(dis.released.ok, true, '释放请求应当被接受');
  assert.equal(dis.released.state, 'releasing', '必须真的走释放，作业不能留在集群上');

  // 断开之后不再声称知道对面是谁，但连接条目本身要留着（下次还得连）
  assert.equal((await invoke('app:bootstrap')).whoami, null);

  // 这个文件里所有用例共用同一个 Electron 实例，假后端刚被真的关掉了 ——
  // 接回来，否则后面的用例会撞上「假后端尚未 connect()」
  const conn = await testConn();
  assert.equal((await invoke('app:connect', { connectionId: conn.id })).ok, true,
    '断开之后必须能重新接上，否则「断开」就成了单向门');
});

test('本机插件：站点报 can_submit=false，点「在本机打开」不提交作业', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-local-site-'));
  buildFixtureSiteTree(LOCAL_PLUGINS, siteDir);
  setSitePlugins(LOCAL_PLUGINS);
  idx._test.setSampleDir(siteDir);
  try {
    await connectDemo(idx);
    // 本机入口是握手之后才知道的（插件代码在独立进程里）。
    await idx._test.getRegistry().ready;
    await waitUntil(() => {
      const x = idx._test.getPluginsView().plugins.find((y) => y.name === 'local-demo');
      return Boolean(x && x.hasLocalEntry);
    }, '握手之后视图里看见本机入口');
    const p = idx._test.getPluginsView().plugins.find((x) => x.name === 'local-demo');
    assert.ok(p, '夹具前提：插件视图里应当有 local-demo');
    assert.equal(p.canSubmit, false, '站点说它没有作业侧');
    assert.equal(p.hasLocalEntry, true, '客户端看见了 startLocal');
    assert.equal(p.runnable, true, '本机入口应当可点');

    // 本机会话一个 RPC 都不该发：submit / status / heartbeat / goodbye 全算。
    const backend = idx._test.getBackend();
    const realRpc = backend.rpc.bind(backend);
    const ops = [];
    backend.rpc = (req) => { ops.push(req.op); return realRpc(req); };
    const beforeViews = calls.views.length;
    let r;
    try {
      r = await appStart({}, 'local-demo');
    } finally {
      backend.rpc = realRpc;
    }
    assert.equal(r.ok, true, JSON.stringify(r));
    const snap = idx._test.sessionAt(r.slot).controller.snapshot();
    assert.equal(snap.onHost, true);
    assert.equal(snap.state, 'running');
    assert.equal(snap.sessionId, null);
    assert.equal(snap.tunnelState, 'local');
    assert.match(snap.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.deepEqual(ops, [], '本机会话一个 RPC 都不发');

    const view = await (async () => {
      const deadline = Date.now() + 10000;
      for (;;) {
        const v = calls.views[beforeViews];
        if (v && v.webContents._url === `${snap.origin}/`) return v;
        if (Date.now() > deadline) {
          assert.fail(`等待本机视图超时：${JSON.stringify(await invoke('app:states'))}`);
        }
        await new Promise((res) => setTimeout(res, 100));
      }
    })();
    assert.ok(view, '本机插件页面应当被加载');

    const ov = calls.views.find((v) => /overlay\.html$/.test(v.webContents._url));
    assert.ok(!ov || ov._visible === false, '本机会话不该挂提示页');

    const port = snap.localPort;
    assert.equal(await portAlive(port), true, '前提：本机服务真的在听');
    const dirName = diskNameOf(idx, 'local-demo', snap.spaceId);
    const mark = path.join(idx._test.getPluginDataRoot(), dirName, 'disposed');

    const stop = await invoke('app:stop', { slot: r.slot });
    assert.equal(stop.ok, true, JSON.stringify(stop));
    await waitUntil(async () => !(await portAlive(port)), '本地端口关闭');
    assert.deepEqual(ops, [], '停止也不发 goodbye');
    assert.equal(fs.readFileSync(mark, 'utf8').trim().split('\n').length, 1,
      'stop 之后 dispose 恰好跑了一次');
  } finally {
    resetFixture();
    fs.rmSync(siteDir, { recursive: true, force: true });
  }
});

/** 等一个新的 web-demo 视图出现。loadURL 在自动登录之前就返回了，所以只能轮询。 */
async function waitForView(fromIndex, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = calls.views[fromIndex];
    if (v && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(v.webContents._url)) return v;
    if (Date.now() > deadline) {
      assert.fail(`等待 web-demo 视图超时。当前状态：${JSON.stringify(await invoke('app:states'))}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('运行中切换工作区：只换本地端口与存储分区，作业一动不动', async (t) => {
  t.after(() => { Module._load = origLoad; });

  // 这个文件里所有用例共用同一个 Electron 实例，状态是累加的 ——
  // 所以自己保证「有一条连接、而且是活跃的」。
  let boot = await invoke('app:bootstrap');
  if (!boot.connections.length) {
    await invoke('app:saveConnection',
      { user: 'demo', host: '198.51.100.10', port: 10100, label: '布局' });
    boot = await invoke('app:bootstrap');
  }
  const conn = boot.connections.find((c) => c.id === boot.activeConnectionId)
            || boot.connections[0];

  const idx = require('../src/main/index.js');
  // 上一个用例「断开」时假后端被 close()，而它那个 1.6 秒的释放定时器在 close() 里
  // 被清掉了 —— 于是那个会话卡在 releasing，_submit 会以 quota_active 拒绝。
  // 真集群上守护进程的 phase_release 会自己收掉它（最多一个 tick），这里手动收。
  // （断开之后的重连不会把它接回来：`tryReattach` 跳过 `releasing`。）
  idx._test.getBackend().debugReap();

  // 前一条用例可能留下了保留的页面（断开、结束不再销毁，见 index.js 的
  //   `keptSurfaces`）。这一条起会话时会复用那一块，而 `waitForView` 判的是
  //   "视图数变多了" —— 它会一直等不到。先清掉，让这一条从干净状态开始。
  idx._test.getWindow().closeAllSurfaces();

  assert.equal((await invoke('app:connect', { connectionId: conn.id })).ok, true,
    '假后端应当连得上');

  const before = calls.views.length;
  const started = await appStart({}, 'web-demo');
  assert.equal(started.ok, true, `开会话应当成功：${JSON.stringify(started)}`);
  const view1 = await waitForView(before);

  const ctl = onlyCtl(idx);
  const sessionId = ctl.sessionId;
  const jobId = ctl.snapshot().jobId;
  const oldGroupId = ctl.snapshot().spaceId;
  const oldPartition = view1._opts.webPreferences.partition;
  const oldWc = view1.webContents;
  /**
   * 一个分区在磁盘上的目录。判据走它，不走"调过哪个方法"：这一版删的就是目录，
   *   而"调过 `clearStorageData`"与"盘上干净了"在 Windows 上根本不是同一件事
   *   （那一步正是让删除失败的原因）。
   */
  const partDirOf = (part) => path.join(appPaths.sessionData, 'Partitions',
    P.foldAscii(String(part).replace(/^persist:/, '')));
  // 先把它摆出来。下面判的是"它真的没了"，而一个从来没建过的路径上那一条
  //   永远成立 —— 少了这一句，那条断言什么也没守。
  fs.mkdirSync(partDirOf(oldPartition), { recursive: true });
  fs.writeFileSync(path.join(partDirOf(oldPartition), 'Cookies'), 'x');

  // ① 切走一个「独占」的工作区（它只被这一条连接用）→ 主进程必须先回 would_discard，
  //    并且配置一个字都不动。判定权在主进程：界面手里那份 refCount 随时可能
  //    已经陈旧（另一条连接刚被删），它只负责弹确认。
  const ask = await invoke('app:setConnectionWorkspace', { connectionId: conn.id, workspaceId: null });
  assert.equal(ask.ok, false);
  assert.equal(ask.code, 'would_discard', '切走独占的工作区必须先要一次确认');
  assert.equal(ctl.snapshot().spaceId, oldGroupId, '没确认之前什么都不该发生');
  assert.equal(calls.views.length, before + 1, '没确认之前不该重建视图');

  // ② 确认之后再切。这一段里数一数发了多少次 RPC —— 这是「作业没动」的可证明形式。
  const backend = idx._test.getBackend();
  const realRpc = backend.rpc.bind(backend);
  let rpcCount = 0;
  backend.rpc = (req) => { rpcCount += 1; return realRpc(req); };
  const r = await invoke('app:setConnectionWorkspace',
    { connectionId: conn.id, workspaceId: null, confirmDiscard: true });
  backend.rpc = realRpc;

  assert.equal(r.ok, true, JSON.stringify(r));
  // 全程不碰 submit / heartbeat / status / goodbye —— Slurm 作业、控制节点那边的
  //   session、sessionId、tunnel_target 都不变，变的只有浏览器这一侧。
  assert.equal(rpcCount, 0, '切换工作区不该向守护进程说任何话');

  // ③ partition 是构造期属性，所以换工作区必须销毁重建 ——
  //   只 loadURL 是没用的，页面会继续跑在旧的存储分区里而看不出来。
  assert.equal(calls.views.length, before + 2, '换 partition 必须重建视图');
  const view2 = calls.views[calls.views.length - 1];
  assert.match(view2._opts.webPreferences.partition,
    /^persist:[0-9A-HJKMNP-TV-Z]{26}@editor@s[0-9a-f]{12}$/);
  assert.notEqual(view2._opts.webPreferences.partition, oldPartition);
  assert.equal(oldWc.isDestroyed(), true, '旧视图必须真的被销毁，不能只是换下去');

  // ④ 会话本身一动不动
  assert.equal(ctl.sessionId, sessionId, 'sessionId 不能变');
  assert.equal(ctl.snapshot().jobId, jobId, '作业号不能变');
  assert.equal(ctl.state, 'running');
  assert.notEqual(ctl.snapshot().spaceId, oldGroupId, '控制器要跟着换工作区');

  // ⑤ 被回收的那个工作区的存储要清掉（它的分区里躺着登录 cookie），换过去的那个不能清。
  //    判据是两个方向：清对了哪一个，且没清新那个。只钉一边的话，"什么都清"
  //      与"什么都不清"各能骗过一条。
  //    这一条钉不是那条"别清正在被界面用着的分区"的守卫 —— 那条守卫今天
  //      够不着（见 clearWorkspaceStorage 的注释），删掉它这里照样是绿的。
  //   两条路都各建一份目录再判（旧的上面建了，新的这里建），于是"没删"与
  //     "删了别人的"各能红一条。换过去的那个分区此刻正被那块视图用着
  //     （`livePartitions()` 护着它），它的目录必须原样在。
  const livePart = view2._opts.webPreferences.partition;
  fs.mkdirSync(partDirOf(livePart), { recursive: true });
  fs.writeFileSync(path.join(partDirOf(livePart), 'Cookies'), 'y');
  assert.equal(fs.existsSync(partDirOf(oldPartition)), false,
    '被回收那一份的分区目录要清掉');
  assert.equal(fs.existsSync(path.join(partDirOf(livePart), 'Cookies')), true,
    '正在显示的那个分区绝不能被删');
  t.after(() => { fs.rmSync(partDirOf(livePart), { recursive: true, force: true }); });

  await invoke('app:disconnect');
});

test('口令错误时不能报成功 —— 这正是「HTTP 200 但没有 cookie」的陷阱', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const { webLogin } = idx;

  // 契约现在由插件给，不由基座写死。这份契约直接从装着的那个插件清单里取
  //   —— 测试因此钉住的是"真插件声明的值"，而不是测试里另抄一份（抄的那份迟早
  //   会与清单分叉，而分叉的表现是"登录莫名其妙失败"）。
  const cs = idx._test.getRegistry().list().find((p) => p.name === 'web-demo');
  assert.ok(cs, '这个用例要先装上 web-demo 插件（见文件头的池设置）');
  const contract = cs.contributes.login;
  assert.ok(contract, 'web-demo 的清单里必须有 contributes.login');

  // 造一个「状态码 200 但 jar 里没有 cookie」的 session，模拟真实服务对口令错误的
  // 响应。任何靠状态码判断的写法都会在这里报成功。
  const ses = {
    fetch: async () => ({ status: 200 }),
    cookies: { get: async () => [] },
  };
  const res = await webLogin(ses, 'http://127.0.0.1:1', 'wrong-password', contract);
  assert.equal(res.ok, false, '没有 cookie 就是没登录成功，不管状态码是多少');
  assert.equal(res.reason, 'no_cookie');
  assert.equal(res.status, 200);

  // 反过来：有 cookie 就是成功，哪怕状态码不是 302
  const ses2 = {
    fetch: async () => ({ status: 200 }),
    cookies: { get: async () => [{ name: 'web-demo-session', value: 'x' }] },
  };
  assert.equal((await webLogin(ses2, 'http://127.0.0.1:1', 'pw', contract)).ok, true);

  // 契约换一个服务就整套换掉 —— 字段名与 cookie 名都来自它，基座一个字不知道。
  const other = { path: '/auth', field: 'token', cookie: 'jupyter-session' };
  const ses3 = {
    fetch: async (url, opts) => {
      assert.match(url, /\/auth$/, 'POST 的路径必须来自契约');
      assert.match(String(opts.body), /^token=/, '表单字段名必须来自契约');
      return { status: 302 };
    },
    cookies: { get: async ({ name }) => (name === 'jupyter-session' ? [{ name, value: 'x' }] : []) },
  };
  assert.equal((await webLogin(ses3, 'http://127.0.0.1:1', 'pw', other)).ok, true,
    '换一份契约就该按那份契约登录 —— 基座里没有"哪个服务"这个概念');

  // 没有契约时明确失败，而不是猜一个默认端点
  assert.equal((await webLogin(ses3, 'http://127.0.0.1:1', 'pw', null)).reason, 'no_contract');
});

// ── 默认资源：服务端通报，客户端只读地用 ────────────────────────────────────

test('服务端通报的默认资源要真的送到界面上，不能又在客户端硬编码一份', async (t) => {
  t.after(() => { Module._load = origLoad; });

  // 默认资源现在是按插件的，所以它跟 `op:plugins` 走，不挂在 `partitions`
  //   的响应上（协议里没有全局的 `defaults` 字段 —— 留一个在那里就是
  //   两份真相：界面显示 2 核 / 8G，而实际提交中转站会话拿到的是 1 核 / 2G，
  //   且没有任何地方会为此报错）。
  //
  //   客户端不自己定一份：界面只读地显示它，提交时靠【省略】cpus/mem 让服务端
  //   填当下那份默认值。回发旧值的客户端会把管理员的改动永远钉死。
  const r = await invoke('app:partitions');
  assert.equal(r.ok, true);
  const codeServer = r.plugins.plugins.find((p) => p.name === 'web-demo');
  assert.ok(codeServer, '代码宿主插件必须出现在可用的插件里');
  // 时限在同一格里 —— 它是"这个插件缺省给多少"的第三个答案，
  //   而不是另一件事。少了它界面就说不出"这个会话能跑多久"，用户只能在作业被
  //   `TimeLimit` 砍掉的那一刻第一次知道。
  assert.deepEqual(codeServer.defaults,
    { cpus: 2, mem: '8G', time: '12:00:00', gpus: null },
    '服务端通报的默认资源必须原样带回来（含时限与卡）');
  // 卡那一格是描述符或 null，而 `null` 是"本站确实没给这个插件配默认卡"
  //   ——一个确定的事实，与"这一格整个不在"（老守护进程）不是一回事。
  assert.equal(codeServer.defaultsGresText, null,
    '没配默认卡，那句话里不说 GRES（不编一个，也不显示一个裸对象）');

  const boot = await invoke('app:bootstrap');
  const cs2 = boot.plugins.plugins.find((p) => p.name === 'web-demo');
  assert.deepEqual(cs2.defaults,
    { cpus: 2, mem: '8G', time: '12:00:00', gpus: null },
    'bootstrap 也要带 —— 界面首次渲染时还没有其他机会拿到它');

  // 而这一份是每个插件一份，来自它自己的清单：另一个夹具的清单里写的是
  //   1 核 / 2G，站点就必须报那一份。全局一份的话，界面上每个插件都显示同一个
  //   数 —— 而"这个站点给这个插件配了多少"在界面上就永远看不到。
  const relay = r.plugins.plugins.find((p) => p.name === 'relay-demo');
  assert.deepEqual(relay.defaults,
    { cpus: 1, mem: '2G', time: '12:00:00', gpus: null },
    '默认资源每个插件一份（来自清单的 site.defaultCpus / defaultMem）');
});

test('站点配了默认卡，那句「默认 …」里出现它，且走唯一那处拼法', async (t) => {
  t.after(() => { Module._load = origLoad; });

  // 卡那一格的文本由主进程译好（`gres.js` 的 `gresText`）再递给界面 ——
  //   与 `session.js` 给会话快照加 `gresText` 是同一条路。渲染层自己拼
  //   `name:type × n` 的话，同一个插件在选择器里与在插件卡片上会有两个拼法，
  //   而两边都没错、只是不一样。所以这里断言的是译好的那一串。
  await invoke('app:debug', 'default-gpus',
    { name: 'gpu', type: 'a6000', count: 1 });
  try {
    const r = await invoke('app:partitions');
    assert.equal(r.ok, true);
    const cs = r.plugins.plugins.find((p) => p.name === 'web-demo');
    assert.deepEqual(cs.defaults.gpus, { name: 'gpu', type: 'a6000', count: 1 },
      '站点报的那个描述符要原样带回来 —— 界面不重排它的形状');
    assert.equal(cs.defaultsGresText, 'gpu:a6000 × 1',
      '译法只能有一处（`client/src/main/gres.js` 的 `gresText`）');
  } finally {
    await invoke('app:debug', 'reset');
  }
});

test('老守护进程的 `defaults` 里没有 time：缺了就是缺了，不许编一个', async (t) => {
  t.after(() => { Module._load = origLoad; });

  // 这一条钉的是三态，不是"老版本兼容"：`defaults.time` 是 v0.11 才加进
  //   那一格的，v0.5 的守护进程只报 cpus / mem。界面必须能在那条路上照常画出
  //   那句话 —— 而"照常"的唯一判据是它不凭空多出一个时限。
  //   写成 `def.time || '12:00:00'` 之类的兜底，用户看到一个他从没被承诺过的
  //   数字，而站点那一侧的真相在别处。
  //
  //   `old-distribute`（有 `plugins`、没有 `limits`）是更细的那一档 ——
  //   `old-daemon` 是整个 op 都没有，那时 `defaults` 根本没有出处，验不到这一格。
  await invoke('app:debug', 'old-distribute');
  try {
    const r = await invoke('app:partitions');
    assert.equal(r.ok, true);
    const cs = r.plugins.plugins.find((p) => p.name === 'web-demo');
    assert.deepEqual(cs.defaults, { cpus: 2, mem: '8G' },
      'v0.5 的守护进程只报这两格 —— 客户端照原样带回来，不补 time / gpus');
    assert.equal(cs.defaults.time, undefined,
      '不许给缺席的那一格编一个值');
    assert.equal(cs.defaultsGresText, null,
      '同上：`gpus` 那一格整个不在是不说话，而不是"不占"' +
      ' —— 两者在界面上碰巧长得相同，但来源不同，不该被合并成一件事');
  } finally {
    await invoke('app:debug', 'reset');
  }
});

test('站点上多了一个插件：对账之后界面立刻知道，不用断开重连', async (t) => {
  t.after(() => { Module._load = origLoad; });

  // 界面手里那份「本站有哪些插件」从前只在连接时取。于是装完一个插件、
  //   点「重新同步」之后，插件那一栏什么都不会变 —— 用户看到的是"同步没用"，
  //   而真相是那一栏问的还是上一次取回来的东西。要断开重连才对。
  //   这一条钉的就是那一格：对账自己取回来的那一份必须喂给界面。
  //
  //   前置要自己立：这条用例在全套里的位置是固定的，而前面那些用例会动连接与
  //   调试开关。少了下面那三句，它单独跑绿、在全套里红（第一版就是这样）。
  await invoke('app:debug', 'reset');
  const conn = await testConn();
  assert.equal((await invoke('app:connect', { connectionId: conn.id })).ok, true,
    '前置：得连着站点 —— 没有连接就没有"对账"这回事');

  const count = (r) => ((r.plugins.missing || []).length
    + (r.plugins.plugins || []).length);
  // 先把界面手里那份对齐到这一轮，`n0` 才是"还没有那个新插件"时的数。
  await invoke('app:syncPlugins');
  const n0 = count(await invoke('app:partitions'));

  await invoke('app:debug', 'extra-plugin');
  try {
    const r = await invoke('app:syncPlugins');
    assert.equal(r.ok, true, JSON.stringify(r));
    const n1 = count(await invoke('app:partitions'));
    assert.equal(n1, n0 + 1,
      `站点上新多出来的那一个必须当场出现在界面那份清单里（${n0} → ${n1}）`);
  } finally {
    await invoke('app:debug', 'reset');
  }
});

test('获取失败分区时必须说出来，不能谎报「这台集群没有分区」', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');

  // 让假后端假装守护进程不可达
  await invoke('app:debug', 'daemon-down');
  try {
    const r = await invoke('app:partitions');
    assert.equal(r.ok, false, '查询失败就不能报 ok');
    assert.ok(r.error, '必须给出原因 —— 否则界面只能显示一个空列表');
    assert.match(r.error, /分区列表/, `错误里要说清是取分区列表失败：${r.error}`);
    assert.deepEqual(r.partitions, [], '失败时列表为空，但区别在 error 上');
    // 插件清单拿不到时不能当成"一个插件都没开"—— 那会让升级客户端的用户
    // 突然一个按钮都看不到。这里只要求它不谎报。
    assert.ok(r.plugins, '插件视图始终要有，界面靠它决定画哪些按钮');

    // 而且不能悄悄留着上一次的值当成本次的结果
    const notices = calls.windows[0].webContents.handlers['send:ui:notice'] || [];
    assert.ok(notices.some((n) => n.kind === 'error' && /分区列表/.test(n.text)),
      '失败要推一条 error 通知，而不是让用户去猜为什么没有分区');
  } finally {
    await invoke('app:debug', 'reset');
    void idx;
  }
});

test('还在排队的会话必须被接上，而不是当成「没有会话」', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');

  // 造一个会话，但不经过 controller —— 这样测试结束时不会留下别的定时器。
  const b = idx._test.getBackend();
  await invoke('app:debug', 'reset');
  const conn = await testConn();
  assert.equal((await invoke('app:connect', { connectionId: conn.id })).ok, true,
    '前置条件：要先连上 —— 没连上时 tryReattach 会（正确地）直接返回');
  await b.rpc({ op: 'submit', cpus: 2, mem: '8G' });
  await new Promise((r) => setTimeout(r, 400));      // 假后端 200ms 登记
  const sid = onlyFake(b) && onlyFake(b).session_id;
  assert.ok(sid, '前置条件：要有一个会话');

  // 把它改回「作业还在队列里」的样子：没有 tunnel_target。
  // 这正是「换了电脑、或客户端重启时作业还没跑起来」的形态。
  onlyFake(b).tunnel_target = null;
  onlyFake(b).state = 'submitted';

  // 重跑启动时那条路。注意不能 await —— 它会一直等登记，而这里永远不会登记。
  const p = idx._test.reattach().catch(() => {});
  await new Promise((r) => setTimeout(r, 600));

  const ctl = onlyCtl(idx);
  assert.ok(ctl,
    '排队中的会话也必须被接管 —— 否则界面照常显示「启动」，用户一点就提交了'
    + '第二个作业，而第一个还在队列里');
  assert.equal(ctl.sessionId, sid, '接上的必须是同一个会话，不能另开一个');
  assert.notEqual(ctl.state, 'running',
    '还没有 tunnel_target，不能假装已经跑起来了');

  // 收尾：结束这个会话，让 _waitForEnroll 的轮询自己走到终态停下
  await invoke('app:stop', { slot: await frontSlotOf() });
  await Promise.race([p, new Promise((r) => setTimeout(r, 5000))]);
  await invoke('app:debug', 'reset');
});

// ── 没有界面的会话 ──────────────────────────────────────────────────────────────
//
// 这个功能的界面在用户的终端里，客户端这边唯一要做的事就是让 `ssh slurmate`
// 能连进来。所以这一节的断言几乎全部落在文件上：写出来的 ssh 配置对不对、
// 有没有动用户别的东西、以及有没有建一个不该建的视图。

test('ULID：铸造出来的标识符，不是名字', (t) => {
  t.after(() => { Module._load = origLoad; });
  const u = require('../src/main/plugins/ulid.js');

  const a = u.mint();
  assert.equal(a.length, 26, '26 个字符');
  assert.ok(u.isId(a), '铸出来的要通过自己的校验');
  assert.equal(u.isId(a.toLowerCase()), false,
    '小写不合法 —— 字母表是大写的 Crockford base32，允许小写会让"同一个 id"有两种写法');

  // 字母表刻意去掉了 I / L / O / U：手抄或口头念给管理员听时不会和 1 / 0 混。
  for (const bad of ['I', 'L', 'O', 'U']) {
    assert.equal(u.isId(bad.repeat(26)), false, `${bad} 不在字母表里`);
  }
  assert.equal(u.isId(a.slice(0, 25)), false, '短一位不合法');
  assert.equal(u.isId(a + 'X'), false, '长一位不合法');

  // 时间在前、随机在后 → 字典序 = 铸造序。池里的目录列表靠它天然有序。
  assert.ok(u.mint(1700000000000) < u.mint(1700000000001), '毫秒递增 → 字典序递增');
  assert.ok(u.mintedAt(a) > Date.UTC(2020, 0, 1), '反解出来的铸造时间要合理');

  // 「生成即唯一」靠的是随机位，不是协调。同一毫秒里铸的也必须互不相同 ——
  //   否则批量铸造（比如一次装一批插件）会撞。
  const batch = Array.from({ length: 200 }, () => u.mint(1700000000000));
  assert.equal(new Set(batch).size, 200, '同一毫秒内铸 200 个不能重样');
});

test('插件注册表：四种输入四种答案，尤其「不知道」不能猜', (t) => {
  t.after(() => { Module._load = origLoad; });
  const { Registry } = require('../src/main/plugins/index.js');
  const u = require('../src/main/plugins/ulid.js');
  // 用真的池（装着仓库里那两个插件），不是 `new Registry()` —— 后者现在
  //   是"一个插件都没有"，而这一条测的是解析语义，得有东西可解析。
  //
  // 这里传 `source: 'site'` 是安全的，而且理由要说清：同意闸是构造参数，
  //   不传就恒真（见 `Registry` 的文档）；`index.js` 那一个传了闸，所以它走台账。
  //   这两件事不能互相类推 —— 把 `index.js` 那个根的 source 改成 site 而
  //   不管台账，会让池里每一份都变成 `active: false`。
  const reg = new Registry([{ dir: SITE_POOL, source: 'site' }]);
  const cs = reg.list().find((p) => p.name === 'web-demo');
  assert.ok(cs, '前置条件：池里有 web-demo');
  const ref = `${cs.id}@${cs.version}`;

  assert.equal(reg.resolve(cs.id, ref).plugin.name, 'web-demo', '解析键查得到就是它');

  // 服务端没说是哪一种服务时，一律不猜 —— 而且是两种"没说"同一个答案：
  //     · `null`     守护进程明说它不知道（会话是从 nft 规则恢复出来的）
  //     · 键不存在   更旧的守护进程根本没有这个字段
  //
  //   这两种"没说"都不许兜到某个默认插件上 —— 兜过去违反这个协议的三态纪律：
  //   缺席不等于可以猜。
  //
  //   这里的"不猜"是承重的：猜 web-demo 会拿口令去 POST 一个 SSH 端口，
  //     猜一个没有界面的插件会拿主机公钥去配一个 HTTP 端口，两种都是系统在声称它并不知道的事。
  assert.equal(reg.resolve(undefined, undefined).plugin, null,
    '键不存在时绝不猜（从前会兜到 legacyDefault 那个插件上）');
  assert.equal(reg.resolve(null, undefined).plugin, null,
    '守护进程明说不知道时绝不猜 —— 猜 web-demo 会拿口令去 POST 一个 SSH 端口');
  // 只给了短名、没有解析键，也不足以定位：池是全局的，两个站点可以各有
  //   一个叫同一个名字的插件，而它们是两个不同的东西。哪怕短名唯一命中也不猜 ——
  //   命中唯一只说明"本机只有一个叫这个名字的"，没说明这个会话用的是哪一版。
  assert.equal(reg.resolve('web-demo', undefined).plugin, null,
    '只有短名时绝不猜 —— 它没有说清这个会话用的是哪一份代码');
  assert.equal(reg.resolve('ssh', undefined).plugin, null, '认不出的短名也不许退回默认');
  assert.equal(reg.resolve('web-demo', 'garbage').plugin, null, '坏掉的解析键不许退回默认');

  // 认得出 id、但本机没有那一版 —— 这是"站点升级了插件而客户端还没跟上"的
  //   形态，也是用户最需要一句话的时候。必须说得出缺的是哪一版，而不是笼统的"未知"。
  const miss = reg.resolve(cs.id, `${cs.id}@99.0.0`);
  // 这条断言必须自己带 message：不带的话失败块里只有一段对象 diff，
  //   看不出是"解析键查询不到"这一条红的 —— 而"红了，但看不出为什么红"与
  //   "因为错误的理由红"在排查时一样难用。（同一个坑这个项目里踩过一次。）
  assert.equal(miss.plugin, null,
    '解析键查询不到时不许退回缺省插件 —— 那等于系统声称了一件它并不知道的事，'
    + '而症状是客户端拿另一个插件的代码去对接这个作业');
  assert.match(miss.why || '', /99\.0\.0/, `要说清缺的是哪一版：${miss.why}`);
  // 本机是哪一版从池里现读 —— 写死一个号的话，插件升一次版本这条就红，
  //   而它要判的其实是"那句话里带上了本机这一版"。
  assert.match(miss.why || '', new RegExp(cs.version.replace(/\./g, '\\.')),
    `也要说清本机有哪一版：${miss.why}`);

  // 完全没见过的 id 也要有话说
  assert.match(reg.resolve(u.mint(), `${u.mint()}@1.0.0`).why || '', /没有/,
    '本机根本没有这个 id 时，要说"没有这个插件"，而不是"版本不对"');

});

test('contributes.defaultService 已经删掉 —— 写了它的清单无法安装，且点名那个键', (t) => {
  // 删它的理由：那一格答的是"本站的缺省服务是哪一个"，而那是站点的事
  //   （配置里的 `default_plugin`，见 cluster/slurmate）。客户端这一侧再存一份的话，
  //   两份可以指向两个不同的插件，而没有任何东西会红（账本 S19）—— 就是本文件
  //   一路在记的那个形状：同一条规矩两份实现，漂开时静默。
  //
  // 这一条钉的是键真的没了，不是"键被忽略了"。静默忽略会让一份写着它的清单
  //   看起来好好的、被收下、被分发出去，而作者以为自己在配置本站的缺省服务 ——
  //   正是这个仓库把"未知键"判成错误而不是忽略的那条理由。
  const { Registry } = require('../src/main/plugins/index.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-def-'));
  try {
    writePlugin(tmp, { name: 'stale', displayName: '还写着旧键的',
      contributes: { concurrent: false, defaultService: true } },
      'module.exports = {};\n');
    const reg = new Registry([{ dir: tmp, source: 'pool' }]);
    assert.equal(reg.list().length, 0,
      '写了 contributes.defaultService，无法安装（不是"忽略这一格"）');
    const why = reg.errors.join('\n');
    assert.match(why, /defaultService/, `报错要点名那个键：${why}`);
    assert.match(why, /认不得的键/, `而且要说清"这个键我不认识"：${why}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('漏传服务名当场拒绝 —— 客户端这一侧没有"缺省插件"', async () => {
  // 省略 serviceKind = 调用方漏了一个实参 —— 客户端这一侧没有"缺省插件"
  //   那个概念（见上一条：缺省服务是站点的事）。
  //
  // 它要挡住的失败方式很具体：兜底那一支删掉之后，什么都不做也能让这段请求
  //   失败（`pickForSubmit(undefined)` 查不到东西）—— 于是这道闸的全部内容
  //   就是那句报错。没有它，用户拿到的是一句关于"服务种类"的"不认识"，
  //   把根因指向站点；而根因在调用方少传了一个实参。所以这一条钉的正是那句话。
  //
  // 界面上走不到这里（`panel.js` 每个启动按钮绑的都是 `startWith(p.name, adv, btn)`，
  //   服务名永远显式传），所以这一条是这段逻辑唯一的守门人。
  const before = noticesOf().length;
  const r = await appStart({ cpus: 1 });
  assert.equal(r.ok, false, '漏传服务名必须被拦住，而不是起一个会话');
  assert.equal(r.slot, null, '而且不许留下一个槽');
  const said = noticesOf().slice(before).map((n) => `${n.kind}: ${n.text}`).join('\n');
  assert.match(said, /error: .*服务种类/, `要说清缺的是"服务种类"这个参数：${said}`);
  assert.match(said, /没有写|漏传/, `而且要指明是这一条请求没写：${said}`);
});

test('去重是按插件分桶的：两个插件各记各的"上次值"', (t) => {
  t.after(() => { Module._load = origLoad; });
  const { Registry, bucketOf } = require('../src/main/plugins/index.js');
  const reg = new Registry([{ dir: SITE_POOL, source: 'site' }]);
  const cs = reg.list().find((p) => p.name === 'web-demo');
  const ss = reg.list().find((p) => p.name === 'relay-demo');
  assert.ok(cs && ss, '前置条件：池里两个插件都在');
  const b1 = bucketOf(cs);
  const b2 = bucketOf(ss);

  // `bucketOf(null)` 不能抛 —— 今天到不了（ctx 只在插件非空时递给插件），
  //   但那是框架里最容易漏写一个守卫的位置，而踩上去的报错会是一个
  //   `TypeError`，读不出任何线索。
  assert.doesNotThrow(() => bucketOf(null), 'bucketOf 必须能接住 null');

  // 状态变化很频繁（心跳、隧道重建、每次 status 回来都会走到渲染），而插件的
  // attach() 多半在写文件或弹通知 —— 不去重用户每 45 秒收到一条一模一样的通知。
  assert.equal(reg.once(b1, 'k1'), true, '第一次要放行');
  assert.equal(reg.once(b1, 'k1'), false, '同一个桶同一个键再来一次要拦住');
  // 关键的一条，而且必须紧接着上面：此刻 b1 的槽里正是 'k1'，
  //   所以另一个插件拿同一个键来问必须放行。共用一个槽的话它会拿到 false ——
  //   症状是其中一个插件的通知永远不出现。
  //   （顺序不能挪：先让槽里换成别的键再问这一条，共享槽也会通过，这条断言就退化成
  //     走过场了。变异验证 C6 第一次就是这么活下来的。）
  assert.equal(reg.once(b2, 'k1'), true, '其他插件有自己的槽，同一个键也要放行');
  assert.equal(reg.once(b2, 'k1'), false, '同一个桶同一个键才拦');

  assert.equal(reg.once(b1, 'k2'), true, '换了键要放行');
  // 重新扫描（模拟装/卸插件）不能把去重状态清掉，否则用户会重看一遍通知。
  reg.reload();
  assert.equal(reg.once(b1, 'k2'), false, '重新扫描后去重状态还在');
});

// ── 装一个插件、卸一个插件，客户端都不许崩 ─────────────────────────────────
//
// 这是这次改动的验收标准，也是整块重构存在的理由。用一个临时目录模拟
// 「站点分发的插件」，逐条验四件事：坏文件不拖垮别人、装上就认得、
// 卸掉之后会话仍然能管（这是"通用层"的核心断言）、名字与文件不一致时宁可跳过。

/**
 * 在一个临时根目录下造一个已提交的槽位。返回 `{dir, slot, id, version}`。
 *
 * 造的是 v0.13 的形状：`<根>/<id>_<版本>/plugin.json` 加旁边那张记录表。
 *   一层布局（`<根>/<名字>/plugin.json`）是"把插件目录拷进池里"得到的形状，
 *   §5.1 明文禁止它产生任何效果 —— 所以夹具也不许再造它。要造那个现场的是
 *   §5.1 那条用例，它故意造一层。
 *
 * 名字里那个 id 与清单里那个是分开算的：名字里总是新铸一个 ULID，而
 *   清单里那个来自 `over.id`（不写就是同一个）。有几条用例正是要造"清单里的 id
 *   不合法 / 与名字对不上"的现场，而那种现场只有在两者可以不同时才摆得出来。
 * 而 `slotNameOf` 拒绝一切不是 ULID 的 id，名字那一半永远是安全的。
 *
 * 版本那一半取 `over.version` 里合形状的那一个，不合形状就用 `1.0.0`：
 *   有几条用例正是要喂坏版本号（`' 1.0.0'`、`'1.0.0\n'` 之类），拿它当目录名
 *   会造出带空格或换行的目录 —— 而那种名字根本不是一个槽位，于是它们会被静静
 *   跳过，用例红在一个与版本号无关的地方。
 */
function writePlugin(root, over = {}, clientSrc = undefined, opts = {}) {
  const SLOT = require('../src/main/plugin-slot.js');
  const mf = {
    id: mintId(), name: 'temp', displayName: '临时', version: '1.0.0',
    // `concurrent` 是必填的（见 plugins/index.js）—— 夹具不写它，每一条用例都会
    // 红在"清单不合法"上，而那个红离它们各自要测的东西十万八千里。
    contributes: { concurrent: false },
    ...over,
  };
  const vdir = /^\d+\.\d+\.\d+$/.test(String(mf.version)) ? String(mf.version) : '1.0.0';
  // 清单里那个 id 与名字里那个：正常形状下它们是同一个。两处会分家的
  //   只有两种现场，各自要显式地说出来：
  //     · 清单里的 id 根本不是 ULID（`{id: 'web-demo'}`），名字那一半只能另铸一个，
  //       否则夹具自己都拼不出一个合法的槽位名，那一份会被静静跳过，用例红在
  //       一个与被测规则无关的地方；
  //     · 要造"名字与清单不一致"（`{nameId: 另一个 ULID}`），显式给。
  const nameId = opts.nameId || (SLOT.slotNameOf(mf.id, vdir) ? mf.id : mintId());
  const slot = SLOT.slotNameOf(nameId, vdir);
  assert.ok(slot, `夹具自己都拼不出一个槽位名：${nameId}_${vdir}`);
  const dir = path.join(root, slot);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(mf, null, 2));
  if (clientSrc !== undefined) {
    fs.mkdirSync(path.join(dir, 'client'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'client', 'index.js'), clientSrc);
  }
  writeFixtureRecord(root, dir, nameId, vdir);
  return { dir, slot, id: mf.id, version: vdir, nameId };
}
let _ulidMod = null;
function mintId() {
  if (!_ulidMod) _ulidMod = require('../src/main/plugins/ulid.js');
  return _ulidMod.mint();
}

/** 夹具里那个没有界面的插件的 id。开关按 id 记，所以测试得拿得到它。 */
function relayId() {
  const idx = require('../src/main/index.js');
  const p = idx._test.getRegistry().list().find((x) => x.name === 'relay-demo');
  assert.ok(p, '这个用例要先装上 relay-demo 夹具（见文件头的池设置）');
  return p.id;
}

test('插件目录：坏插件只影响它自己，其余照常工作', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const { Registry } = require('../src/main/plugins/index.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-plug-'));

  const good = writePlugin(tmp, { name: 'good', displayName: '好的' }, 'module.exports = {};\n');
  // 客户端代码语法错
  const broken = writePlugin(tmp, { name: 'broken' }, 'this is not javascript at all((((\n');
  // 清单不是合法 JSON。手写这一份时也要摆成一个已提交的槽位 —— 摆错了它会
  //   被静静跳过，而这条用例会红在"五个坏插件只报出四个"上，看起来像扫描器漏了。
  const badJson = writePlugin(tmp, { name: 'badjson' });
  fs.writeFileSync(path.join(badJson.dir, 'plugin.json'), '{ not json');
  // id 不是 ULID —— 身份是铸造出来的，编一个名字冒充不了
  const badid = writePlugin(tmp, { id: 'web-demo', name: 'badid' });
  // 未知键：打错一个键名不该静默变成"配了但不生效"
  const badkey = writePlugin(tmp, { contribution: {} });
  // 客户端代码导出里打错了一个钩子名
  const badhook = writePlugin(tmp, { name: 'badhook' }, 'module.exports = { attch() {} };\n');
  // 不是插件目录（没有清单）—— 应当被静静跳过，不是报错
  fs.mkdirSync(path.join(tmp, 'not-a-plugin'), { recursive: true });

  const reg = new Registry([{ dir: tmp, source: 'pool' }]);
  // 导出校验在宿主里跑，所以那一条报错要等握手回来。
  await reg.ready;

  assert.deepEqual(reg.list().map((p) => p.name), ['good'],
    '只有形状完整的那个被收下');
  assert.equal(reg.errors.length, 5, `五个坏插件各记一条：${JSON.stringify(reg.errors, null, 2)}`);
  assert.ok(reg.errors.every((e) => typeof e === 'string' && e.length > 0),
    '每条都要说得出是哪个目录、坏在哪');
  // 报错必须指名道姓。含糊的一句"有插件加载失败"等于没有报错 ——
  //   症状是"加了插件它就是不生效"，而这是用户唯一的线索来源。
  const all = reg.errors.join('\n');
  // 报错里那个"名字"就是槽位名（`<id>_<版本>`）—— 目录名带身份，
  //   所以它就是这一份最准确的地址。
  for (const [what, o] of [['语法错', broken], ['清单坏', badJson],
    ['id 不合法', badid], ['未知键', badkey], ['钩子名打错', badhook]]) {
    assert.match(all, new RegExp(o.slot), `${what} 那条报错要说得出是哪一份：${all}`);
  }
  assert.ok(!all.includes(good.slot), `好的那一份不该出现在报错里：${all}`);
  // 关键：注册表本身可用 —— 一个坏插件不能把客户端带崩。
  assert.equal(reg.latestByName('good').name, 'good');
  assert.equal(reg.resolve('broken', undefined).plugin, null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('本机插件加载失败的那几条，要走到回包里（registry.errors → pluginsView）', async () => {
  // 账本 S29：这一条打的是「线」，不是函数。用例从前只打在 Registry 的
  //   errors 上 —— 而 `pluginsView()` 少抄一格、或者回包里少一个键，
  //   一条都不会红，界面上那块「插件没有加载」就永远空着。
  const idx = require('../src/main/index.js');
  const reg = idx._test.getRegistry();
  const before = reg.errors.slice();
  const why = '夹具：这一份插件坏了';
  reg.errors.push(why);
  try {
    const b = await invoke('app:bootstrap');
    assert.ok(Array.isArray(b.plugins && b.plugins.errors),
      '回包里要带 plugins.errors —— 界面那一块读的就是它');
    assert.ok(b.plugins.errors.includes(why),
      '本机加载失败的每一条都要到界面上；少了它，症状只是"加了插件它就是不生效"');
  } finally {
    reg.errors = before;
  }
});

test('身份是铸造出来的：池里的名字必须与清单逐字相同，不一致的一律不加载', (t) => {
  t.after(() => { Module._load = origLoad; });
  const { Registry } = require('../src/main/plugins/index.js');
  const src = 'module.exports = {};\n';
  const id = mintId();

  // ── 池里的名字带身份（`<id>_<版本>`），而它必须与清单里那个逐字相同。
  //    这条规则换来的是结构性的一条保证：同一个 `(id, 版本)` 在池里
  //    只可能有一份（同名就是同一个路径）。
  //
  //    名字与清单不符时两个都不许加载，因为挑谁都不对：
  //      · 信名字，会话按 `(id, 版本)` 取到一份自报是别的构件；
  //      · 信清单，池里两份不同的东西顶着同一个键，而"哪一份在哪"说不清。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-plug-'));
  const underName = writePlugin(root, { id, name: 'jup', displayName: 'J' }, src);
  const withWrongName = writePlugin(root, { id, name: 'jup', displayName: 'J' },
    'module.exports = { attach() {} };\n',
    { nameId: mintId() });                           // 名字另铸一个，与清单不符

  const reg = new Registry([{ dir: root, source: 'site' }]);
  // 名字对得上的那一份照常装上（旁边有一个错的，不该把好的也带走 —— F22）。
  assert.equal(reg.get(id, '1.0.0').dir, underName.dir, '对得上的那一份正常加载');
  assert.equal(reg.list().length, 1, '而名字不一致的那一份不许顶上来');
  assert.equal(reg.errors.length, 1, `只有错的那一份该报：${JSON.stringify(reg.errors)}`);
  // 报错要指名道姓（槽位名就是地址），而且说清是哪两样对不上。
  const e0 = reg.errors[0];
  assert.match(e0, new RegExp(withWrongName.slot), `要点名是哪一份：${e0}`);
  assert.match(e0, /目录名说的是/, `要说清是哪两样不一致：${e0}`);
  assert.match(e0, /逐字相同/, `而且要给出判据：${e0}`);
  // 而 `underName.slot` 里那个 id 与清单里的 id 是同一个 —— 那才是正常形状。
  assert.equal(underName.id, id);
  assert.ok(underName.slot.startsWith(`${id}_`));

  // ── 同 id 不同版本 → 并存（名字不同，路径不同，天生允许）──
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-v-'));
  const id2 = mintId();
  writePlugin(root2, { id: id2, name: 'jup2', displayName: 'J', version: '1.0.0' }, src);
  writePlugin(root2, { id: id2, name: 'jup2', displayName: 'J', version: '2.0.0' }, src);
  const reg2 = new Registry([{ dir: root2, source: 'site' }]);
  assert.deepEqual(reg2.list().map((p) => p.version), ['1.0.0', '2.0.0'],
    '同一个插件的多个版本并存');
  assert.equal(reg2.latestByName('jup2').version, '2.0.0', '按短名取时给最高的那一版');
  assert.equal(reg2.get(id2, '1.0.0').version, '1.0.0', '按解析键取时给的就是那一版');

  // 去重桶要带上版本：池里并存同一个插件的多个版本是常态（站点更新频繁、
  //   也可能拒绝更新）。只按 id 分桶的话，刚装上的新版本那句话会被旧版本压掉 ——
  //   而"这个版本已经说过这句话了"与"那个版本说过了"是两件事。
  const { bucketOf } = require('../src/main/plugins/index.js');
  assert.notEqual(bucketOf(reg2.get(id2, '1.0.0')), bucketOf(reg2.get(id2, '2.0.0')),
    '去重桶必须区分同一插件的不同版本');

  for (const d of [root, root2]) fs.rmSync(d, { recursive: true, force: true });
});

test('引擎范围不一致就不装 —— 而不是装上之后在某个角落炸', (t) => {
  t.after(() => { Module._load = origLoad; });
  const { Registry, satisfies, hostVersion } = require('../src/main/plugins/index.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-eng-'));
  const host = hostVersion();

  const future = writePlugin(tmp, { name: 'future', engines: { slurmate: '>=99.0' } });
  const ok = writePlugin(tmp, { name: 'ok', engines: { slurmate: '>=0.0 <99.0' } });
  const badrange = writePlugin(tmp, { name: 'badrange', engines: { slurmate: '^1.2' } });

  const reg = new Registry([{ dir: tmp, source: 'pool' }]);
  assert.deepEqual(reg.list().map((p) => p.name), ['ok'],
    `只有引擎范围满足的那个被收下（本客户端 ${host}）`);
  assert.equal(reg.errors.length, 2);
  const all = reg.errors.join('\n');
  assert.match(all, new RegExp(future.slot), '要说是哪一个（槽位名就是它的地址）');
  assert.match(all, new RegExp(host.replace(/\./g, '\\.')), '要说清本客户端是哪一版');
  assert.match(all, new RegExp(badrange.slot),
    '看不懂的范围片段也要报错，不能当成"没限制"');
  assert.ok(!all.includes(ok.slot), `满足的那一份不该出现在报错里：${all}`);

  // 判定函数本身：比较符 + 空格分隔的合取
  assert.equal(satisfies('1.5', '>=1.0 <2.0').ok, true);
  assert.equal(satisfies('2.0', '>=1.0 <2.0').ok, false, '上界是开区间');
  assert.equal(satisfies('1.0', '>=1.0 <2.0').ok, true, '下界是闭区间');
  fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * 版本号：两套方案，一条比较规则 —— 夹具与 Python 读的是同一份。
 *
 * 这个仓库里有两套版本号，它们长得像、纪律共用，但不是一回事：
 *   · 框架版本 `x.y` —— 客户端 / 守护进程 / 协议三合一的那个号
 *     （`client/package.json` 的 version）。`x` 是"可以不兼容"那一档，`y` 是
 *     "加东西但不破坏兼容"那一档 —— 所以同 x 且客户端不低于服务端，保证
 *     兼容。运行期有一条版本握手（客户端连上时问一次 `ping`），判定在
 *     `plugins.versionCheck` 里，闸在 index.js 的 `applyVersionGate`。
 *   · 插件版本 `x.y.z` —— 清单里的 `version`，`(id, 版本)` 那个槽位的键。
 *
 * 夹具在 `tools/version-fixtures.json`，`cluster/test-sessiond-logic.py` 的
 *   19.0b2 节读的是同一个文件。两套实现各写一遍规则，"逐条一致"靠两份抄本
 *   加一条比对 lint 是抓不到漂的（lint 只看得见已经漂了的那部分）。
 */
test('版本号：两套方案 —— 形状 / 大小 / 范围，逐条对上共用夹具', () => {
  const M = require('../src/main/plugins/index.js');
  const fxPath = fileURLToPath(new URL('../../tools/version-fixtures.json', import.meta.url));
  const fx = JSON.parse(fs.readFileSync(fxPath, 'utf8'));

  // 1) 形状。两套方案的形状不同（`0.6` 合法、`0.6.0` 不合法；反过来在插件那边），
  //    所以夹具分两张表，用的正则也是两条。
  for (const [scheme, re] of [['framework', M.FRAMEWORK_VERSION_RE],
    ['plugin', M.VERSION_RE]]) {
    for (const v of fx[scheme].valid) {
      assert.ok(re.test(v), `${scheme} 版本 ${JSON.stringify(v)} 应当合法`);
    }
    for (const v of fx[scheme].invalid) {
      assert.ok(!re.test(v), `${scheme} 版本 ${JSON.stringify(v)} 应当被拒`);
    }
  }

  // 2) 大小。两条都走生产路径的对外比较器（`Registry.list()` 用 cmpPluginVer，
  //    握手用 cmpFramework）。不能用 `satisfies` 的两个闭区间夹出大小比较 ——
  //    那是"拿范围判定去测大小比较"：排序规则一旦写错，夹具跟着一起错，而它
  //    看不出来。所以两侧都要有真的比较器。
  for (const [a, b, want] of fx.order.plugin) {
    const got = M.cmpPluginVer(a, b);
    assert.equal(got, { lt: -1, eq: 0, gt: 1 }[want],
      `插件版本 ${a} 与 ${b}：夹具说 ${want}，得到 ${got}`);
  }
  for (const [a, b, want] of fx.order.framework) {
    const got = M.cmpFramework(a, b);
    assert.equal(got, { lt: -1, eq: 0, gt: 1 }[want],
      `框架版本 ${a} 与 ${b}：夹具说 ${want}，得到 ${got}`);
  }

  // 3) 范围。后半段是「被拒绝的形状」（`>=0.5.0`、`^0.5`、`||`……），它们与
  //    「不满足」都返回 ok:false，但都不能被当成"没限制"放过去。
  for (const c of fx.ranges.cases) {
    assert.equal(M.satisfies(c.host, c.range).ok, c.ok,
      `host=${JSON.stringify(c.host)} range=${JSON.stringify(c.range)}`);
  }

  // 3b) engines 这个键的字段级规则 —— 与守护进程 `engines_problem`
  //     逐条一致：守护进程只认「dict 且 slurmate 是非空字符串」，若其余形状
  //     静默跳过（当成没有限制），而客户端全拒，就成了一侧收下、
  //     另一侧拒了，正是这个仓库点名过的最坏形状。
  //     `ranges` 那一段钉不住它：那一段喂的是 `host + range`，不构造清单。
  fx.engines.cases.forEach((c, i) => {
    const where = `engines 夹具第 ${i} 条：${JSON.stringify(c)}`;
    // 键不出现 = JS 的 undefined（它是通过），null 是出现过的值（拒）。
    const mf = 'engines' in c ? { engines: c.engines } : {};
    const ret = M.enginesProblem(mf, c.host);
    assert.equal(ret === null, c.ok, `${where} 夹具说 ok=${c.ok}，得到 ${JSON.stringify(ret)}`);
    // kind 一并断言。只断言 ok 的话，"读不懂的范围串"（`^0.5`）与"不满足"
    //   会被混成一件事 —— 而它们对作者的含义完全不同：前者是"你这行写错了"
    //   （打包器当场就该拦住），后者才是"这个站点版本低"。
    if (!c.ok) assert.equal(ret.kind, c.kind, `${where} 夹具说 kind=${c.kind}，得到 ${ret.kind}`);
  });

  // 3c) 握手：客户端版本 × 服务端版本 → 一个态。只有客户端读这一段
  //     （守护进程不执行这条检查，它拿不到客户端的版本 —— 见 PROTOCOL）。
  for (const c of fx.check.cases) {
    const client = 'client' in c ? c.client : null;
    // 键不写 = JS 的 undefined："答了，但里面没有一个能用的版本号"。
    //   它与 null（"没问到"）是两件事，而夹具里两条都有。
    const server = 'server' in c ? c.server : undefined;
    const preview = c.preview === true;
    const g = M.versionCheck(client, server, preview);
    const where = `握手夹具 ${JSON.stringify(c)}`;
    assert.equal(g.verdict, c.verdict, `${where} 夹具说 ${c.verdict}，得到 ${g.verdict}`);
    assert.equal(g.blocked, c.blocked, `${where} 夹具说 blocked=${c.blocked}，得到 ${g.blocked}`);
  }
  // 0.y 内测期那条例外必须明确地红一次：整条闸不强制，只说明、不拦。
  //   1.0 发布时那条例外要删掉，而"删掉一行 if"与"手滑删掉一行 if"在代码里
  //   长得一模一样 —— 这两条断言就是那个区别。
  assert.equal(M.versionCheck('0.6', '0.7', true).blocked, false,
    '0.y 内测期：预览版服务端只说明、不拦');
  assert.equal(M.versionCheck('0.6', '0.7', false).blocked, false,
    '0.y 内测期：正式版服务端也不拦 —— 分界从 1.y 起生效');
  // 1.y 起：预览版放行，正式版拦。这一对是同一个判定的两半。
  assert.equal(M.versionCheck('1.4', '1.5', true).blocked, false,
    '1.y 预览版服务端放行更低的客户端');
  assert.equal(M.versionCheck('1.4', '1.5', false).blocked, true,
    '1.y 正式版服务端要求客户端不低于自己');
  assert.equal(M.versionCheck('2.4', '2.5', false).blocked, true,
    '正式版那一半对所有 1.y 及之后的大版本一致');
  assert.equal(M.versionCheck('2.4', '2.5', true).blocked, false,
    '预览版那一半同样一致');

  // 4) 两条"不许静静通过"的路径。
  //    段数不同，抛，而不是把 `0.6` 与 `0.6.0` 比出一个"相等"来；
  //    插件版本不合形状，抛（走到那里说明清单校验漏了）。
  assert.throws(() => M.cmpVer(['0', '6'], ['0', '6', '0']), /段数不同/);
  assert.throws(() => M.cmpPluginVer('1.0', '1.0.0'), /不合形状/);

  // 5) 本客户端自己的版本号必须合框架版本的形状 —— 忘了改 package.json 时
  //    这条会红在本地，而不是等到 CI。（集群侧 19.0b2 有一条同样的。）
  assert.ok(M.FRAMEWORK_VERSION_RE.test(M.hostVersion()),
    `client/package.json 的版本 ${JSON.stringify(M.hostVersion())} 必须是 x.y`);

  // 6) 上面那张表测的是正则，而"清单里的版本号按原串匹配"是另一条
  //    规则 —— 它住在 parseVer / inspectDir 里，而夹具表抓不到它：只要有人先
  //    trim 一下，`" 1.0.0 "` 当然就过正则了（变异验证里这一条真的没红）。
  //    所以这里走一遍真的清单加载。Python 侧同一件事在 19.0b2 的 need_str
  //    那一条上 —— 若先 strip 再匹配，两头带空白的版本号就会被收下。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-ver-'));
  try {
    const badVersions = [' 1.0.0', '1.0.0 ', '1.0.0\n', '1.0'];
    badVersions.forEach((v, i) => writePlugin(tmp, { name: `bad${i}`, version: v }));
    const reg = new M.Registry([{ dir: tmp, source: 'pool' }]);
    assert.deepEqual(reg.list().map((p) => p.version), [],
      '带空白 / 少一段的版本号一个都不许收下');
    assert.equal(reg.errors.length, badVersions.length, '每一个都要有一条自己的报错');
    assert.ok(reg.errors.every((e) => /version/.test(e)), reg.errors.join(' / '));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 7) 上面 3b 钉的是纯函数。这一条钉它真的接在清单那条路上 ——
  //    函数写了却没人调（或者调用点又被内联逻辑取代），3b 那一类是绿的。
  //    这个仓库里"一行包装 + 一份没人验的注释"已经出现过不止一次。
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-eng-'));
  try {
    const cases = [
      [{ engines: { slurmate: '>=0.0' } }, true, '满足，收下'],
      [{ engines: {}, }, true, '空对象，没有范围要判，收下'],
      [{}, true, '根本没有这个键，收下'],
      [{ engines: { slurmate: '>=99.0' } }, false, '不满足，拒'],
      [{ engines: { slurmate: '^0.5' } }, false, '读不懂的范围串，拒'],
      [{ engines: 'slurmate' }, false, 'engines 是字符串，拒'],
      [{ engines: { node: '>=18' } }, false, '认不得的键，拒'],
      [{ engines: null }, false, 'null 是出现过的值，拒（不是"没写"）'],
    ];
    cases.forEach(([over, , ], i) => writePlugin(tmp2, { name: `e${i}`, ...over }));
    const names = new Set(new M.Registry([{ dir: tmp2, source: 'pool' }]).list().map((p) => p.name));
    cases.forEach(([over, want, why], i) => {
      assert.equal(names.has(`e${i}`), want,
        `走清单那一路：engines=${JSON.stringify(over.engines)}，${why}`);
    });
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test('客户端对外的版本号是两段：npm 载体那个第三段不带到界面上', () => {
  // `client/package.json` 的 `version` 必须是三段（npm 与 electron-builder 的要求），
  //   于是 `app.getVersion()` 也是三段。它是整套版本号里唯一绕不过去的三段，
  //   而且只是那个包的载体 —— 带出去会让人以为存在一个"补丁级"。
  // 界面写两段、站点端 `--version` 也写两段，两边才是同一个形状。
  const T = idxLoaded();
  assert.ok(T && T.exports._test.wireVersion,
    'index.js 要已经被加载过（before 钩子做那件事）');
  const wire = T.exports._test.wireVersion;
  assert.equal(wire('0.37.0'), '0.37', '第三段切掉');
  assert.equal(wire('0.37.0-rc1'), '0.37-rc1', '发布后缀留着');
  // 读不到、或者形状不认识时原样给 —— 不猜一个版本出来
  assert.equal(wire(''), '');
  assert.equal(wire(undefined), '');
  assert.equal(wire('0.37'), '0.37');
  // 真包版本也必须切得出两段：忘了改 package.json 时这条会红在本地
  const pkg = require('../package.json').version;
  assert.match(wire(pkg), /^\d+\.\d+(-[0-9A-Za-z.-]+)?$/, pkg);
});

test('无法读取自己的版本号，插件装不得，且说的是"哪一项检查没做"', (t) => {
  // 这一格若是 fail-open，就比"跳过一项检查"更糟：`inspectDir` 里的短路
  //   （`&& host`）在 host 读不到时同时跳过了两项（形状检查与范围检查），
  //   于是 `engines: "slurmate"`（一个字符串）也会被收下。
  //
  // 它还有一句话必须说对：这是客户端自己的安装问题（读不到 package.json），
  //   不是插件的问题。说成"这个插件用不了"会把用户指去找作者或管理员，而他们
  //   什么也做不了。
  const origLoad = Module._load;
  Module._load = function (req, parent, isMain) {
    if (String(req).includes('package.json')) throw new Error('故意造：无法读取 package.json');
    return origLoad.call(this, req, parent, isMain);
  };
  t.after(() => { Module._load = origLoad; });

  // 重新加载，让 hostVersion 走到那条 catch 上（模块级没有缓存这个值）。
  delete require.cache[require.resolve('../src/main/plugins/index.js')];
  const M = require('../src/main/plugins/index.js');
  assert.equal(M.hostVersion(), null, '这条用例自己的前提：这时候真的无法读取版本号');

  const r = M.enginesProblem({ engines: { slurmate: '>=0.0' } }, M.hostVersion());
  assert.notEqual(r, null,
    '判不了就必须拒 —— `>=0.0` 对任何真实 host 都成立，所以它失败的原因是'
    + '"判不了"，而"判不了"绝不许长得像"通过"');
  assert.equal(r.kind, 'unknown_host', JSON.stringify(r));
  assert.match(r.why, /读取自己的版本号失败/);
  assert.ok(!/这个插件用不了/.test(r.why),
    '这是客户端这一侧的安装问题，说成"插件用不了"会把用户指去找作者');

  // 反侧：没有 engines 的插件照样收下 —— 读不到自己的版本不该把能做的事也拦掉。
  assert.equal(M.enginesProblem({}, null), null, '没有这个键，没有范围要判，收下');
  assert.equal(M.enginesProblem({ engines: {} }, null), null, '空对象，同上');

  delete require.cache[require.resolve('../src/main/plugins/index.js')];
});

/**
 * 版本闸：同 x 内客户端落后，拦住，一次会话都不建。
 *
 * 为什么要把 `package.json` 桩掉：今天客户端是 `0.y`，而 `0.y` 是内测期、
 *   不受版本约束（`versionCheck` 里那条带到期条件的例外）。所以"拦住"那一格
 *   用真版本号走不到 —— 而它恰恰是这条规则唯一会拦人的一格。
 *   规则本身（含那条例外）在上一条用例里按夹具逐条钉着；这一条钉的是接线：
 *   index.js 真的调了它、真的在 `blocked` 时停了下来。
 */
test('版本闸：同 x 内客户端落后，拦住；其余各态放行但出声', async (t) => {
  const realLoad = Module._load;
  // 这一格可改：① 那几格用 2.x 走"该拦"的方向；⑤ 那一格要的是 0.x 的
  //   "不拦但要说明"，而真版本号（0.23）服务端得比它更新才走得到。
  let fakeVersion = '2.4';
  Module._load = function (req, parent, isMain) {
    if (String(req).endsWith('package.json')) return { version: fakeVersion };
    return realLoad.call(this, req, parent, isMain);
  };
  t.after(() => { Module._load = realLoad; });

  const idx = require('../src/main/index.js');

  // 前提由这一条用例自己建：手上那张表清空、连在 demo 那条上，然后
  //    连的就是它（一次"重连"，不是换站点）。两件事都得自己说，否则会红在一个
  //    与这道闸无关的地方：
  //    · 这个文件里的用例共用一个 Electron 实例，上一个用例留下的记录会出现在
  //      下面那个"前后对比"里；
  //    · "正连着的那条"可能是已经被删掉的那一条（别的用例会删连接），那时连
  //      任何一条都是换站点，`app:connect` 会先 `leaveSite()` 把记录收掉
  //      （见 index.js 那一段的注释）。
  //    目标也不能随手写 `getCfg().activeConnectionId`：那答的是"下一次要用哪一条"，
  //      而界面是先 `setActiveConnection` 再 `connect` —— 两块事实不一样时，
  //      拿它当目标同样会让这一步变成一次换站点。
  await openUpTo(idx, 1);
  await connectDemo(idx);
  const demo = await onlyTestConnection(idx);
  const here = idx._test.getConnectedConnId();
  assert.equal(here, demo.id, '前提：现在连的是 demo 那条');
  const target = idx._test.getCfg().connections.find((c) => c.id === here);
  assert.ok(target, '前提：正连着的那条还在配置里');

  // "一次会话都不许建"拿前后对比来说：这样它证的是"这一步没让表长出东西来"，
  //   而不是"表恰好是空的"。这道闸的牙齿其实是上面那两条（`code === 'client_behind'`
  //   与"连接已经关掉"）—— 那个 code 只有 `applyVersionGate` 产得出来。
  const sidBefore = (await frontSnap())?.sessionId ?? null;

  // ① 服务端更新、同一个大版本 —— 那条要求咬人的那一格。
  await invoke('app:debug', 'daemon-version', '2.5');
  const r = await invoke('app:connect', { connectionId: target.id });
  assert.equal(r.ok, false, `客户端落后必须被拦住：${JSON.stringify(r)}`);
  assert.equal(r.code, 'client_behind', JSON.stringify(r));
  // 两个版本号都要在：用户唯一能做的动作是升级客户端，他得知道升到哪一版。
  assert.match(r.error, /2\.5/, r.error);
  assert.match(r.error, /2\.4/, r.error);
  assert.equal(idx._test.getBackend().connected, false,
    '拦住时连接必须已经关掉 —— 不许留一条"连上了、但不许用"的连接占着守护进程');
  assert.equal((await frontSnap())?.sessionId ?? null, sidBefore,
    '一次会话都不许建 —— 判定只在连接期做，会话一个字都不该被动到');
  // 注：`whoami` 不能用来说这件事 —— 它是模块级的，上一个用例早就把它填上了。
  // "这道闸真的跑过"由上面的 `code === 'client_behind'` 保证：那个 code 只有
  // `applyVersionGate` 产得出来。

  // ② 反方向：同 x 而客户端更新 —— 这是被承诺过的那一格，必须放行。
  await invoke('app:debug', 'daemon-version', '2.3');
  const r2 = await invoke('app:connect', { connectionId: target.id });
  assert.equal(r2.ok, true,
    `同 x 且客户端更新，必须放行（"同 x 保证兼容"承诺的就是这一格）：${JSON.stringify(r2)}`);

  // ③ 跨大版本：不拦，但要说出来。
  await invoke('app:debug', 'daemon-version', '1.28');
  const r3 = await invoke('app:connect', { connectionId: target.id });
  assert.equal(r3.ok, true,
    '跨大版本不判为不兼容（"不一定，不是绝对不"）—— 拦住它等于把"我们不知道"说成"不行"');

  // ④ 而"答了却没有能用的版本号"是另一件事：不拦，但绝不许被当成"旧"。
  await invoke('app:debug', 'daemon-version', '');
  const r4 = await invoke('app:connect', { connectionId: target.id });
  assert.equal(r4.ok, true, JSON.stringify(r4));

  // ⑤ 预览版服务端：客户端落后不拦，但必须说出来。
  //    预览版是可选的，用户不必为了试预览版去升客户端；正式版则拦
  //    （下一格）。只有 `blocked` 那一半有人测，`说明` 那一半曾经没人管，
  //    于是它整支不存在 —— 用户拿旧客户端连预览版站点，一句提示都没有。
  fakeVersion = '0.22';
  await invoke('app:debug', 'daemon-version', '0.23');
  await invoke('app:debug', 'daemon-preview', true);
  const before5 = noticesOf().length;
  const r5 = await invoke('app:connect', { connectionId: target.id });
  const said5 = noticesOf().slice(before5).map((n) => n.text || '').join('\n');
  assert.equal(r5.ok, true,
    `预览版服务端容忍更低的客户端（0.40-rc 可以忍 0.39）：${JSON.stringify(r5)}`);
  assert.match(said5, /0\.23/, `提示里要有站点版本：${said5}`);
  assert.match(said5, /0\.22/, `提示里要有本客户端版本：${said5}`);
  assert.match(said5, /内测期/, `要说清这是内测期的待遇：${said5}`);
  assert.match(said5, /只提示、不拦/, `要说清这一次放行：${said5}`);

  // ⑤b 0.y 的正式版服务端：仍然不拦（内测期整条闸不强制）。
  await invoke('app:debug', 'daemon-preview', false);
  const r5b = await invoke('app:connect', { connectionId: target.id });
  assert.equal(r5b.ok, true,
    `0.y 内测期：正式版服务端也不拦更低的客户端：${JSON.stringify(r5b)}`);

  // ⑤c 1.y 起才分预览版与正式版：1.4 对 1.5 的正式版拦住，预览版放行。
  fakeVersion = '1.4';
  await invoke('app:debug', 'daemon-version', '1.5');
  await invoke('app:debug', 'daemon-preview', false);
  const r5c = await invoke('app:connect', { connectionId: target.id });
  assert.equal(r5c.ok, false,
    `1.y 正式版服务端要求客户端不低于自己：${JSON.stringify(r5c)}`);
  assert.equal(r5c.code, 'client_behind', JSON.stringify(r5c));
  await invoke('app:debug', 'daemon-preview', true);
  const before5d = noticesOf().length;
  const r5d = await invoke('app:connect', { connectionId: target.id });
  const said5d = noticesOf().slice(before5d).map((n) => n.text || '').join('\n');
  assert.equal(r5d.ok, true,
    `1.y 预览版服务端放行更低的客户端：${JSON.stringify(r5d)}`);
  assert.match(said5d, /预览版/, `1.y 的放行要说清是预览版：${said5d}`);
  fakeVersion = '2.4';

  // 还原现场：这个文件里所有用例共用同一个 Electron 实例。
  await invoke('app:debug', 'daemon-version', null);
  await invoke('app:debug', 'daemon-preview', null);
  const back = await invoke('app:connect', { connectionId: target.id });
  assert.equal(back.ok, true, `还原现场失败（后面的用例都假定连着）：${JSON.stringify(back)}`);
  assert.equal(idx._test.getBackend().connected, true,
    '收尾之后假后端必须还是连着的 —— 这个文件里后面的用例没做重连');
  // 而"连着"还不够：连接之后那一次站点对账是后台跑的（`reconcileSitePlugins`
  //   故意不 await，理由见它自己的注释）。不等它落地，下一条用例的夹具（`setSitePlugins`
  //   会清空站点池那一棵树）就会和它抢同一个目录 —— 症状是后面那条用例红在
  //   "这个站点不分发插件"上，而它排查的是它自己。
  //   走产品里那个动词（`app:syncPlugins` 自己 await 到对账跑完才返回），
  //     不在这里 sleep 一段猜出来的时间。
  await invoke('app:syncPlugins');
});

test('卸载一个插件：立刻认不出来，但已有会话仍然能被管', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const { Registry } = require('../src/main/plugins/index.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-plug-'));
  const id = mintId();
  writePlugin(tmp, { id, name: 'temp', displayName: '临时' },
    'module.exports = {};\n');

  const reg = new Registry([{ dir: tmp, source: 'pool' }]);
  assert.equal(reg.get(id, '1.0.0').name, 'temp', '装上之后认得');

  // 卸载 = 把那个槽位收掉（记录表 + 树）。两样都要删：只删树的话，那一份
  //   仍然"没提交"，而这一条用例要测的是"卸掉之后认不出来"——留一张孤儿记录表
  //   也能过这一关，但它同时会让这条用例对错误的卸载实现说 OK。
  dropSlot(tmp, id, '1.0.0');
  reg.reload();
  assert.equal(reg.get(id, '1.0.0'), null,
    '卸掉之后认不出来 —— 而"认不出来"的归宿是"只解释、不动作"，不是崩溃');
  // 会话本身不受影响：状态/心跳/停止只认 session_id，一次都不查插件。
  //   这条断言是"卸载插件之后用户仍然能停掉作业"的全部依据。
  const { SessionController } = require('../src/main/session.js');
  const sess = new SessionController({
    backend: { rpc: async () => ({ ok: true, data: {} }), dial: async () => {}, close() {} },
    requestedKind: 'temp',
  });
  sess.sessionId = 'sid-1';
  assert.equal(sess.snapshot().state, 'idle');
  await sess.stop();          // 卸载之后照样停得掉（它只发 session_id）
  fs.rmSync(tmp, { recursive: true, force: true });
});




test('零插件：界面拿到的是一份说得通的空态，不是"安装包坏了"', async (t) => {
  t.after(async () => {
    Module._load = origLoad;
    resetFixture();
  });
  await withSitePlugins([], async () => {
    const r = await invoke('app:partitions');
    const pv = r.plugins;

    assert.deepEqual(pv.plugins, [], '一个按钮都不该画出来');
    // 这两条是承重的：界面靠它们把「你还没装插件」与「站点升级了而本机是旧的」
    //   分开 —— 而这两种情况在 `missing` 里长得一模一样。没有它们，零插件时
    //   界面对站点上每一个插件都会喊"升级客户端"。
    assert.equal(pv.installedCount, 0, '要能分辨"池是空的"');
    assert.ok(pv.errors.length === 0, '池空不是错误');
    // 这里断言 `pv.poolDir` 是 undefined：插件只有站点分发一条来的路，用户没有
    //   任何"往目录里放东西"的场合，界面上不许教用户去做那件事。
    assert.equal(pv.poolDir, undefined, '本机池的路径不该再下发给界面');

    // 假站点报的是仓库里那两个真插件（见 backend-fake 的 _siteIndex），
    //   不是"本机池里有什么"（那样「站点有而本机没有」在这里永远走不到）。
    //   于是池空 + 本机没有它们，`missing`
    //   里就是它们，而且每一份都标着 `delivery: 'package'`——
    //   那正是界面该说"去同步"而不是"去升级客户端"的判据。
    assert.deepEqual(pv.missing.map((m) => m.name).sort(), ['relay-demo', 'web-demo'],
      '站点照实报了它要分发的两个插件，而本机一个都没有');
    assert.ok(pv.missing.every((m) => m.delivery === 'package'),
      `每一份都要标出"站点会发它"：${JSON.stringify(pv.missing)}`);

    // 一个插件都没有时，提交必须被明确拦住并给出路，而不是起一个
    //   看起来起来了但连不上的作业，也不是一句"本版支持：（一个都没有）"。
    const started = await appStart({}, 'web-demo');
    assert.equal(started.ok, false, '没有插件就起不了会话 —— 必须在提交前拦住');
    const notices = (calls.windows[0].webContents.handlers['send:ui:notice'] || [])
      .map((n) => n.text).join('\n');
    assert.match(notices, /还没有装上任何插件/, `要说清是"还没装"：${notices}`);
    // 出路只有一条：站点分发 —— 除了"去同步"要说对，还要钉住不许出现
    //   任何让用户"往目录里放东西"的话（本机池不存在）。
    assert.match(notices, /本站会分发插件/, `站点会分发时要说去同步：${notices}`);
    // 这里禁的是"往目录里放东西"这一类句子（"插件目录"/"放进去"/"勾上"）。
    assert.doesNotMatch(notices, /插件目录|打开插件目录|放进去|勾上/,
      `本机池没了，任何一句"把目录放进去"都是让用户去干一件没用的事：${notices}`);
  });
});

// ── 站点分发：端到端走一遍（下载 → 同意 → 换入 → 加载）────────────────────

test('站点分发端到端：下来了但没同意就不加载，同意之后才装上', async (t) => {
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    // 收尾必须把站点池恢复成缺省：这台机器上的其余用例共用同一个 userData，
    //   留下一个装好的站点插件会让它们的 `missing` / `installedCount` 断言
    //   因为错误的理由通过或失败。同一条规矩见文件头的池设置那一段。
    cleanupSiteState(idx);
  });
  await invoke('app:debug', 'reset');
  await withSitePlugins([], async () => {
    // 池子空，本机一个插件都没有，而站点报了两份真文件（夹具树里的，
    //   见 backend-fake 的 _siteIndex）。
    const r = await invoke('app:syncPlugins');
    assert.equal(r.ok, true, JSON.stringify(r));

    const siteSync = idx._test.getSiteSync();
    assert.equal(siteSync.supported, true, '假站点会分发插件');
    const pending = idx._test.getPendingConsent();
    assert.equal(pending.length, 2, `站点那两个插件都要先过同意闸：${JSON.stringify(r.plugins.consent)}`);

    // 换入还没发生 —— 站点池里一个版本都不该有。
    const sitePool = idx._test.getSitePoolDir();
    for (const p of pending) {
      assert.equal(fs.existsSync(poolTreeOf(sitePool, p.id, p.version)), false,
        '没同意的插件不许进站点池 —— 同意闸的落点在"换入之前"');
      assert.equal(fs.existsSync(poolRecordOf(sitePool, p.id, p.version)), false,
        '连记录表都不许有 —— 没有它那一份本来也不可见');
    }
    // 而且它没有被加载（同意闸的全部意义）：池子空着，而它还没换入，
    //   所以注册表里根本查不到它。
    for (const p of pending) {
      assert.equal(idx._test.getRegistry().get(p.id, p.version), null,
        '没同意的插件不许出现在注册表里 —— 出现了就意味着代码已经被加载过');
    }

    // ── 点一下同意 ──
    const first = pending[0];
    const c = await invoke('app:consentPlugin', first.id, first.version);
    assert.equal(c.ok, true, `同意应当成功：${JSON.stringify(c)}`);
    const landed = idx._test.getRegistry().get(first.id, first.version);
    assert.ok(landed, '同意之后要真的装上');
    assert.notEqual(landed.active, false, '而且要是带钩子的那一份');
    assert.equal(fs.existsSync(poolTreeOf(sitePool, first.id, first.version)), true,
      '同意之后它才进站点池');
    assert.equal(fs.existsSync(poolRecordOf(sitePool, first.id, first.version)), true,
      '而"进池"这件事是在记录表写下去那一刻完成的（提交点）');
    // 台账里要有它，而且存的是全长摘要（64 位）—— 拿 16 位当键就是个碰撞面。
    const led = idx._test.getCfg().trustedPlugins[`${first.id}@${first.version}`];
    assert.ok(led, '同意要写进台账');
    assert.equal(led.digest.length, 64, '台账里的摘要必须是全长的，截断只留给显示');

    // ── 不同意的那一个：暂存里那一份要被删掉，站点那边不受影响 ──
    const second = pending[1];
    const rej = await invoke('app:rejectPlugin', second.id, second.version);
    assert.equal(rej.ok, true);
    assert.equal(fs.existsSync(first.stagedDir), false, '同意过的暂存目录要收掉');
    assert.equal(idx._test.getPendingConsent().length, 0, '两个都处理完了');
    assert.equal(idx._test.getRegistry().get(second.id, second.version), null,
      '不同意的那个不许装上');
  });
});

// ── 假站点上那颗「安装插件…」──────────────────────────────────────────────
//
// 这一组验的是一条与真站点同构的路：往站点的插件目录里放进一棵真的插件树，
// 站点当场重扫，然后一切照旧（站点报它 → 客户端取回来 → 过同意闸 → 加载）。
// 判据里最要紧的一条是没有特判：装上去的那一份必须与"站点本来就有的那一份"
//   走逐字相同的那条路。

/**
 * 现打一个 `.splug` —— 整包（站点侧 + 客户端侧都在），也就是真站点上
 * `slurmate plugin install` 收到的那个文件。
 *
 * 走打包器那份实现（`sideDigests` / `signedMessage` / `buildSigBlock`），
 *   不在这里手搓字节：手搓一份就是在用例里又实现了一遍容器格式，而它与真格式
 *   分家的那天，这一组会一起绿着说"装得上"。
 * 签名者是谁不影响结果：假站点收到包之后会用自己的钥匙重签再发给客户端
 *   （见 backend-fake 的 `_pkgOf`），那正是"假站点与真站点同构"的一部分。
 */
function buildSplug(treeDir, outFile) {
  const PACKER = require('../../packer/slurmate-packer.js');
  const P = require('../src/main/plugins/index.js');
  const crypto = require('node:crypto');
  const mf = JSON.parse(fs.readFileSync(path.join(treeDir, 'plugin.json'), 'utf8'));
  const files = P.readPluginFiles(treeDir).filter((f) => f.kind === 'f').map((f) => ({
    path: f.path,
    data: fs.readFileSync(path.join(treeDir, ...f.path.split('/'))),
    sha256: f.sha256,
  }));
  const sd = PACKER.sideDigests(files);
  const quad = { id: mf.id, version: mf.version,
                 digestSite: sd.site, digestClient: sd.client };
  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = crypto.createPublicKey(privateKey)
    .export({ format: 'der', type: 'spki' }).subarray(-32);
  const sigBlock = PACKER.buildSigBlock(Object.assign({
    alg: 1, pubkey: pub,
    sig: crypto.sign(null, PACKER.signedMessage(quad), privateKey),
  }, quad));
  fs.writeFileSync(outFile, PACKER.buildPackage(files, sigBlock));
  return { id: mf.id, version: mf.version, name: mf.name, title: mf.displayName };
}

/**
 * 一棵合法的插件树（真文件，两半都有）。
 *
 * 它必须过得了 `inspectDir`（假站点在装的那一刻就拿它当闸）—— 少一个
 *   `displayName`、id 不是 ULID、版本不是 `x.y.z`，装的当场就会被拒。
 */
function writePluginTree(root, { id, name, title, version = '1.0.0', extra = {} }) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'client'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'job'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
    id, name, displayName: title, version,
    contributes: { concurrent: false },
    ...extra,
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'client', 'index.js'),
    'module.exports = { attach() {} };\n');
  // 站点侧：真站点上那是以提交者本人的身份在集群上跑的脚本，也正是
  // "客户端侧与站点侧是两个方向"这句话的物证。
  fs.writeFileSync(path.join(dir, 'job', 'start.sh'), '#!/bin/sh\necho demo\n');
  return dir;
}

/** 那一棵树里每一份普通文件的 mtime —— 「一个字节都没写」的判据。 */
function treeStamps(dir) {
  const out = {};
  const walk = (abs, rel) => {
    for (const n of fs.readdirSync(abs).sort()) {
      const full = path.join(abs, n);
      const r = rel ? `${rel}/${n}` : n;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full, r);
      else out[r] = `${st.size}:${st.mtimeMs}`;
    }
  };
  walk(dir, '');
  return out;
}

/** 装一个包：换掉文件选择器 → 调那次 IPC → 还原。 */
async function installSplug(t, files) {
  const stub = electronStub.dialog;
  const orig = stub.showOpenDialog;
  const seen = [];
  stub.showOpenDialog = async (_w, opts) => {
    seen.push(opts);
    return { canceled: false, filePaths: files };
  };
  t.after(() => { stub.showOpenDialog = orig; });
  const r = await invoke('app:installSitePlugin');
  r.__dialog = seen[0] || null;
  return r;
}

/**
 * 一个"假站点上什么都没有"的干净现场：本机一个插件都没有，站点那两处都是空的。
 *
 * 两处都要清，而且理由不同：
 *   · `dir`（夹具那一棵）是这条用例自己给的临时目录（真机上那是"换一棵树 + 重启"）；
 *   · `siteInstalledDir`（装上去的那一处）是同一个临时目录，会在同一个文件里
 *     几条用例之间留着 —— 不清的话，前一条装上去的插件会在后一条里"本来就在站上"，
 *     而那个症状是"站点报了它、而夹具说站点是空的"。
 */
async function emptyFakeSite(idx, dir) {
  fs.mkdirSync(dir, { recursive: true });
  idx._test.setSampleDir(dir);
  fs.rmSync(idx._test.getSiteInstalledDir(), { recursive: true, force: true });
  await connectDemo(idx);
  // 连接那一次的对账是不 await 的（真集群上它是几秒的后台事），所以这里
  //   自己再对一次 —— 不然紧接着读视图会读到 `site: null`，而那个失败的形状是
  //   "Cannot read properties of null"，指不回"对账还没跑完"。
  const s = await invoke('app:syncPlugins');
  assert.equal(s.ok, true, `对账失败：${JSON.stringify(s)}`);
  const v = idx._test.getPluginsView();
  assert.equal(v.plugins.length, 0, `夹具前提：本机一个插件都不该有：${JSON.stringify(v.plugins)}`);
  assert.equal(idx._test.getBackend()._sitePlugins().length, 0, '夹具前提：站点也不该报插件');
}

test('往假站点上装一个 .splug：站点当场报它，而客户端走的还是与真站点同一条路',
  async (t) => {
    const idx = require('../src/main/index.js');
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-sitesrc-'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-splug-'));
    t.after(async () => {
      Module._load = origLoad;
      idx._test.setSampleDir(null);
      cleanupSiteState(idx);
      fs.rmSync(idx._test.getSiteInstalledDir(), { recursive: true, force: true });
      fs.rmSync(src, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await withSitePlugins([], async () => {
      await emptyFakeSite(idx, src);
      const tree = writePluginTree(path.join(tmp, 'tree'), {
        id: '01M2JKM1M1M1M1M1M1M1M1M1M7', name: 'demo-box', title: '示例盒子' });
      const pkg = path.join(tmp, 'demo-box.splug');
      const want = buildSplug(tree, pkg);

      const r = await installSplug(t, [pkg]);
      assert.equal(r.ok, true, `无法安装：${JSON.stringify(r)}`);
      assert.deepEqual(r.__dialog.filters[0].extensions, ['splug'],
        '选择的必须是打包器的产物（`.splug`），不是随便什么文件');

      // ── ① 「装上去的东西」那一处真的多了一棵树，而两半都在 ──
      //   落点是临时 userData 里那一处，不是夹具那棵 —— 装什么，都不该动到夹具。
      const dest = path.join(idx._test.getSiteInstalledDir(), want.id);
      assert.equal(fs.existsSync(path.join(dest, 'plugin.json')), true,
        `站点上该多出一棵 ${dest}`);
      assert.equal(fs.existsSync(path.join(dest, 'job', 'start.sh')), true,
        '站点侧必须一起落地 —— 若只铺客户端侧，这个假站点演的是一个'
        + '真站点不可能有的形状');
      assert.deepEqual(fs.readdirSync(src), [],
        '装上去的插件不许落在夹具那一棵里 —— 那是两套件共用的夹具树，'
        + '若用户装什么都会动到它，那两棵树就不再和提交里的一致了');

      // ── ② 站点当场就报它（不用重启）──
      const reported = idx._test.getBackend()._sitePlugins();
      assert.equal(reported.some((p) => p.id === want.id), true,
        '装完站点当场就得报它 —— 少了这一次，用户看到的是"装上了而站点没有它"');

      // ── ③ 客户端走的还是那条路：它在待同意里，一个字节都没进池子 ──
      const pending = idx._test.getPendingConsent();
      assert.equal(pending.length, 1,
        `装上去的那一份要先过同意闸 —— 这条路上没有捷径：${JSON.stringify(pending)}`);
      assert.equal(pending[0].id, want.id);
      const pool = idx._test.getSitePoolDir();
      assert.equal(fs.existsSync(poolTreeOf(pool, want.id, want.version)), false,
        '没同意就不许进池子 —— 连"往站点上装"这条路也不许绕过同意闸');

      // ── ④ 同意之后才可用，而且站点的短名就是界面上的服务名 ──
      const c = await invoke('app:consentPlugin', want.id, want.version);
      assert.equal(c.ok, true, `同意应当成功：${JSON.stringify(c)}`);
      const landed = idx._test.getRegistry().get(want.id, want.version);
      assert.ok(landed, '同意之后要真的用得上');
      assert.equal(landed.name, 'demo-box', '短名要跟着包里的清单走');
      const view = idx._test.getPluginsView();
      assert.equal(view.plugins.some((p) => p.id === want.id), true,
        '它要出现在界面那一列里（可用的那一种，与站点本来就有的那些没有区别）');

      // ── ⑤ 装上去的那一份进得了会话那套解析（这才是"可用"的意思）──
      const st = await invoke('app:states');
      assert.equal(st.sessions.length, 0, '这一条不起会话，只看它有没有被认成服务');
      assert.equal(landed.active === false, false, '同意过的那一份必须带钩子');
    });
  });

test('站点把插件升了一个版本：同意新版之后旧版当场收掉，不用断开重连',
  async (t) => {
    // 2026-10-18 真机：站点分发的新版本装好之后，界面上同时躺着两版，断开再连
    //   才变回一个。根因是回收只在对账的第 6 步里做（`site-plugins.js`），而同意
    //   不是一次对账 —— 旧版"已经没有任何站点要"这个结论只有对账下得了。
    const idx = require('../src/main/index.js');
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-sitesrc-'));
    t.after(async () => {
      Module._load = origLoad;
      idx._test.setSampleDir(null);
      cleanupSiteState(idx);
      fs.rmSync(idx._test.getSiteInstalledDir(), { recursive: true, force: true });
      fs.rmSync(src, { recursive: true, force: true });
    });

    await withSitePlugins([], async () => {
      await emptyFakeSite(idx, src);
      const id = '01M2JKM1M1M1M1M1M1M1M1M1M9';

      // ── 站点上先是 1.0.0 ──
      writePluginTree(src, { id, name: 'demo-box', title: '示例盒子', version: '1.0.0' });
      idx._test.getBackend().forgetSiteIndex();
      assert.equal((await invoke('app:syncPlugins')).ok, true);
      assert.equal((await invoke('app:consentPlugin', id, '1.0.0')).ok, true,
        '夹具前提：1.0.0 装得上');
      const pool = idx._test.getSitePoolDir();
      assert.equal(fs.existsSync(poolTreeOf(pool, id, '1.0.0')), true,
        '夹具前提：池里有 1.0.0');

      // ── 站点把它换成 1.0.1。真站点上是先 uninstall 再 install，这里直接换树。 ──
      fs.rmSync(path.join(src, 'demo-box'), { recursive: true, force: true });
      writePluginTree(src, { id, name: 'demo-box', title: '示例盒子', version: '1.0.1' });
      idx._test.getBackend().forgetSiteIndex();
      assert.equal((await invoke('app:syncPlugins')).ok, true);
      const pend = idx._test.getPendingConsent().find((p) => p.id === id);
      assert.ok(pend, '新版要先过同意闸');
      assert.equal(pend.version, '1.0.1');
      assert.equal(fs.existsSync(poolTreeOf(pool, id, '1.0.0')), true,
        '还没同意新版，旧版当然还在');

      // ── 同意新版：这一次动作自己就要把旧版收掉，不靠下一次连上站点 ──
      const c = await invoke('app:consentPlugin', id, '1.0.1');
      assert.equal(c.ok, true, JSON.stringify(c));
      assert.equal(fs.existsSync(poolTreeOf(pool, id, '1.0.0')), false,
        '旧版已经没有任何站点要了 —— 同意这一步就该收掉它');
      assert.equal(idx._test.getRegistry().get(id, '1.0.0'), null,
        '注册表里也不该再有旧版');
      assert.ok(idx._test.getRegistry().get(id, '1.0.1'), '新版要在用');
      const mine = idx._test.getPluginsView().plugins.filter((p) => p.id === id);
      assert.equal(mine.length, 1, `界面上一颗块：${JSON.stringify(mine)}`);
      assert.equal(mine[0].version, '1.0.1');
    });
  });

test('站点上换了插件、而这台机器上一条会话都没有：点「开始会话」那一趟照样补一次对账',
  async (t) => {
    // 用户 2026-10-27：会话结束那条路只覆盖"有会话在跑"。一条会话都没有的
    //   时候，客户端从前根本不知道站点上换了东西 —— 插件清单只在连接时取一次，
    //   于是新版要断开重连才出现，旧版也要到那一刻才收掉。
    // 这一条直接调那一趟判据（`checkSitePlugins`）；"开始会话时会调它"那一句
    //   由下面那条源码判据钉住 —— 真起一条会话要另有一棵跑得起来的作业侧，
    //   而那与这一格无关。
    const idx = require('../src/main/index.js');
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-sitesrc-'));
    t.after(async () => {
      Module._load = origLoad;
      idx._test.setSampleDir(null);
      cleanupSiteState(idx);
      fs.rmSync(idx._test.getSiteInstalledDir(), { recursive: true, force: true });
      fs.rmSync(src, { recursive: true, force: true });
    });

    await withSitePlugins([], async () => {
      await emptyFakeSite(idx, src);
      const id = '01M2JKM1M1M1M1M1M1M1M1M1M9';

      writePluginTree(src, { id, name: 'demo-box', title: '示例盒子', version: '1.0.0' });
      idx._test.getBackend().forgetSiteIndex();
      assert.equal((await invoke('app:syncPlugins')).ok, true);
      assert.equal((await invoke('app:consentPlugin', id, '1.0.0')).ok, true);
      await waitUntil(() => idx._test.siteSyncIdle(), '对账停下来');
      const pool = idx._test.getSitePoolDir();
      assert.equal(fs.existsSync(poolTreeOf(pool, id, '1.0.0')), true,
        '前置：池里有 1.0.0');

      // ── 站点上换成 1.0.1：这里没有会话、也没有人点「重新同步」 ──
      fs.rmSync(path.join(src, 'demo-box'), { recursive: true, force: true });
      writePluginTree(src, { id, name: 'demo-box', title: '示例盒子', version: '1.0.1' });
      idx._test.getBackend().forgetSiteIndex();
      assert.equal(idx._test.siteSyncIdle(), true, '前置：没有对账在跑');

      // 点「开始会话」时会跑的那一趟（用例直接调它）。
      const src2 = fs.readFileSync(
        path.join(REPO, 'client', 'src', 'main', 'index.js'), 'utf8');
      const atStart = src2.indexOf('async function startSession(');
      assert.ok(atStart > 0, '前置：找得到 `startSession`');
      assert.match(src2.slice(atStart, src2.indexOf('\n}\n', atStart)),
        /checkSitePlugins\(\)/,
        '点「开始会话」那一趟要问一次站点清单 —— 少了它，站点换了插件只有重连才看得见');

      const before = idx._test.getSiteSync().syncedAt;
      assert.equal(await idx._test.checkSitePlugins(), true, '清单变了，要认出来');
      await waitUntil(() => idx._test.getSiteSync().syncedAt !== before,
        '补了一次对账', 20000);
      const pend = idx._test.getPendingConsent().find((p) => p.id === id);
      assert.ok(pend, `新版要走到同意闸：${JSON.stringify(idx._test.getPendingConsent())}`);
      assert.equal(pend.version, '1.0.1');
      assert.equal(fs.existsSync(poolTreeOf(pool, id, '1.0.0')), true,
        '还没同意新版，旧版当然还在');

      // ── 清单没变的时候什么都不做：这一趟大部分时候的答案都是"没变" ──
      await waitUntil(() => idx._test.siteSyncIdle(), '对账停下来');
      const same = idx._test.getSiteSync().syncedAt;
      assert.equal(await idx._test.checkSitePlugins(), false, '清单没变');
      assert.equal(idx._test.getSiteSync().syncedAt, same, '没变就不该再对一次账');
    });
  });

test('两轮对账撞在一起：后来的只记成待办，不是把在飞那一轮作废', async (t) => {
  // 用户 2026-10-27 报的"两个版本同在"有一个来路就在这里：同意插件那一步会补
  //   一次对账，而那一刻常常已经有一轮在飞（连接时那一轮、或者上一次同意那一轮）。
  //   再起一轮会 `++connectGeneration` —— 在飞那一轮随后把自己当成"连接换了一条"
  //   整份丢弃，而新一轮又抢不到对账锁：两轮都白跑，旧版本一个都收不掉。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  await invoke('app:syncPlugins');
  await waitUntil(() => idx._test.siteSyncIdle(), '对账停下来');

  const p1 = idx._test.reconcileSitePlugins();
  const p2 = idx._test.reconcileSitePlugins();
  assert.equal(p2, p1, '第二条请求只是记成待办：它不该另起一轮');
  await p1;
  await waitUntil(() => idx._test.siteSyncIdle(), '补的那一轮跑完');
  const s = idx._test.getSiteSync();
  assert.equal(s.error, null, `两轮都该正常收场，实际：${s.error}`);
  assert.equal(s.supported, true, '前置：这个假站点支持分发');
});

test('会话一结束就补一次对账：没人再引用的旧版本当场消失', async (t) => {
  // 用户 2026-10-27：插件升级之后，旧版本要断开重连才消失。上一条用例守的是
  //   "同意那一刻"（旧版本已经没有任何站点要它）；这一条守的是另一半 ——
  //   旧版本活过了那一刻（它还被一条正在跑的会话用着，换了等于把那条会话脚下的
  //   代码换掉），于是它只在会话结束那一刻才真的没人要。而"会话走完了"
  //   从前不触发对账：旧版本一直躺到下一次连上站点。
  //   现场造的是那一轮对账该看到的形状：同一个 id 在池里有两版，旧的那一版
  //   没有任何站点要它、也没有任何会话用着它。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);
  await invoke('app:syncPlugins');
  await waitUntil(() => idx._test.siteSyncIdle(), '对账停下来');

  const run = await startRunning(idx, 'web-demo');
  const plugin = idx._test.getRegistry().list().find((p) => p.name === 'web-demo');
  assert.ok(plugin, '夹具前提：注册表里应当有 web-demo');

  // 池里同一个 id 多一版，而它自己的引用副本是空的（没有任何站点要它）。
  //   真机上这一版是升级之前的那一份，回收只认引用 —— 所以它是"该收"的那一版。
  const pool = idx._test.getSitePoolDir();
  const cur = `${plugin.id}_${plugin.version}`;
  const old = `${plugin.id}_0.0.1`;
  fs.cpSync(path.join(pool, cur), path.join(pool, old), { recursive: true });
  fs.copyFileSync(path.join(pool, `${cur}.json`), path.join(pool, `${old}.json`));
  fs.writeFileSync(path.join(pool, `.${old}.refs`),
    JSON.stringify({ version: 1, sites: [] }));
  assert.equal(fs.existsSync(path.join(pool, old)), true, '前置：旧版本在池里');
  assert.equal(idx._test.siteSyncIdle(), true,
    '前置：这一刻没有对账在跑（否则它才是那个把旧版收掉的人；"活会话引用着的'
    + '那一版不许回收"由 `client/test/site-plugins.test.mjs` 那两条钉着）');

  await invoke('app:stop', { slot: run.slot });
  await waitUntil(() => !fs.existsSync(path.join(pool, old)),
    '会话结束之后，没人再引用的旧版本当场回收', 20000);
  assert.equal(fs.existsSync(path.join(pool, `${old}.json`)), false,
    '记录表与树一起走 —— 留一张指向空目录的记录表就是另一种残留');
});

test('从假站点上撤掉一个插件：站点当场不报它了，而本机这一份留着',
  async (t) => {
    // 这一条判的是站点那一侧的撤 —— 管理员在真站点上敲的那条
    //   `slurmate plugin uninstall`，在测试里就是这一个动作。它与客户端那一侧的
    //   删除是两件事（见下一条）。
    const idx = require('../src/main/index.js');
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-sitesrc-'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-uninst-'));
    t.after(async () => {
      Module._load = origLoad;
      idx._test.setSampleDir(null);
      cleanupSiteState(idx);
      fs.rmSync(idx._test.getSiteInstalledDir(), { recursive: true, force: true });
      fs.rmSync(src, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await withSitePlugins([], async () => {
      await emptyFakeSite(idx, src);

      // ── 现场：装一个上去、过同意闸，于是它真的可用（与上一条同一套动作）──
      const tree = writePluginTree(path.join(tmp, 'tree'), {
        id: '01M2JKM1M1M1M1M1M1M1M1M1M8', name: 'demo-box', title: '示例盒子' });
      const pkg = path.join(tmp, 'demo-box.splug');
      const want = buildSplug(tree, pkg);
      assert.equal((await installSplug(t, [pkg])).ok, true, '夹具前提：装得上');
      assert.equal((await invoke('app:consentPlugin', want.id, want.version)).ok, true,
        '夹具前提：同意得了');
      const pool = idx._test.getSitePoolDir();
      const slot = poolTreeOf(pool, want.id, want.version);
      const dest = path.join(idx._test.getSiteInstalledDir(), want.id);
      assert.ok(idx._test.getRegistry().get(want.id, want.version) && fs.existsSync(dest),
        '夹具前提：站点上与本机各有一份');

      // ── 撤掉（站点那一侧）──
      const r = await invoke('app:uninstallSitePlugin', want.id, want.version);
      assert.equal(r.ok, true, `撤不掉：${JSON.stringify(r)}`);
      assert.equal(fs.existsSync(dest), false, '站点上那一棵树要没了');
      assert.equal(idx._test.getBackend()._sitePlugins().some((p) => p.id === want.id), false,
        '而且站点当场就不报它了（这一条不重启才对）');

      // 本机那一份一个字都不该动 —— 这是设计，不是遗漏：站点上有没有那一棵树，
      //   与本机装没装它，是两件事（`site-plugins.js` 的决定 3）。真站点上管理员
      //   撤掉之后，客户端这边也正是这个样子。
      assert.equal(fs.existsSync(slot), true, '本机池里那一份要留着');
      assert.ok(idx._test.getRegistry().get(want.id, want.version),
        '它仍然加载着，也仍然能用');
      assert.equal(idx._test.getPluginsView().plugins.some((p) => p.id === want.id), true,
        '界面那一列里也还在（站点那一格会如实变成"未启用"）');
      const config = require('../src/main/config.js');
      const cfgNow = idx._test.getCfg();
      assert.notEqual((cfgNow.trustedPlugins || {})[config.trustKey(want.id, want.version)],
        undefined, '台账那条也不该动 —— 本机仍然认同这一份');

      // ── 再对一次账：站点不报它，而"站点不报"不构成删除本机那一份的理由 ──
      assert.equal((await invoke('app:syncPlugins')).ok, true);
      assert.equal(fs.existsSync(slot), true,
        '对过账之后本机那一份仍然在（决定 3：站点不报一个插件，不构成删掉它的理由）');
    });
  });

test('删掉本机那一份：本机没有它了，而站点还在分发它时下一次对账会重新问一次',
  async (t) => {
    // 这是客户端那一侧的删除（§5.3「删掉本机那一份 = 撤回同意」），两端都有
    //   —— 真站点、假站点一模一样。删掉之后它不是"永久消失"：站点还在分发它，
    //   于是下一次对账重新下来、重新过一遍同意闸。那正是最初设计的那条路。
    const idx = require('../src/main/index.js');
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-sitesrc-'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-uninst-'));
    t.after(async () => {
      Module._load = origLoad;
      idx._test.setSampleDir(null);
      cleanupSiteState(idx);
      fs.rmSync(idx._test.getSiteInstalledDir(), { recursive: true, force: true });
      fs.rmSync(src, { recursive: true, force: true });
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    await withSitePlugins([], async () => {
      await emptyFakeSite(idx, src);
      const tree = writePluginTree(path.join(tmp, 'tree'), {
        id: '01M2JKM1M1M1M1M1M1M1M1M1M8', name: 'demo-box', title: '示例盒子' });
      const pkg = path.join(tmp, 'demo-box.splug');
      const want = buildSplug(tree, pkg);
      assert.equal((await installSplug(t, [pkg])).ok, true, '夹具前提：装得上');
      assert.equal((await invoke('app:consentPlugin', want.id, want.version)).ok, true,
        '夹具前提：同意得了');
      const pool = idx._test.getSitePoolDir();
      const slot = poolTreeOf(pool, want.id, want.version);
      const dest = path.join(idx._test.getSiteInstalledDir(), want.id);
      const landed = idx._test.getRegistry().get(want.id, want.version);

      // ── 有会话在跑时先拦住 ──
      //   它删的是本机那一份代码，而一条跑着的会话正用着它（`registry.reload()`
      //   之后那个插件就从注册表里消失了）。这一条不起真会话：它判的是那道守卫
      //   读的是哪张表，而"作业侧真的跑起来"由〈假站点真的把插件的作业侧跑起来〉
      //   那条盖着。
      const sessMod = require('../src/main/session.js');
      const sessions = idx._test.getSessions();
      sessions.set('slot-occupied',
        { plugin: landed, controller: { state: sessMod.State.RUNNING } });
      const busy = await invoke('app:dropPluginVersion', want.id, want.version);
      sessions.delete('slot-occupied');
      assert.equal(busy.ok, false, '有会话在跑就先拦住');
      assert.equal(busy.code, 'in_use');
      assert.equal(fs.existsSync(slot), true, '被拦住时本机那一份一个字都不许动');

      // ── 删掉（客户端那一侧）──
      const r = await invoke('app:dropPluginVersion', want.id, want.version);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(fs.existsSync(slot), false, '本机池里那一份要没了');
      // `registry.get()` 查不到时回 `null`（不是 `undefined`）。
      assert.equal(idx._test.getRegistry().get(want.id, want.version), null, '注册表里也没了');
      assert.equal(idx._test.getPluginsView().plugins.some((p) => p.id === want.id), false,
        '界面那一列里也没了 —— 用户说的"无法删掉"就是这一格');
      const config = require('../src/main/config.js');
      const cfgNow = idx._test.getCfg();
      assert.equal((cfgNow.trustedPlugins || {})[config.trustKey(want.id, want.version)],
        undefined, '台账那条要清（§5.3：删掉本机那一份 = 撤回同意）');

      // 而站点上那一棵一个字都不该动。
      assert.equal(fs.existsSync(dest), true, '站点上那一棵不受影响 —— 删本机那份不是撤站点');
      assert.equal(idx._test.getBackend()._sitePlugins().some((p) => p.id === want.id), true,
        '站点照旧报它');

      // ── 下一次对账：它重新取回来、重新进待同意 ──
      assert.equal((await invoke('app:syncPlugins')).ok, true);
      const again = idx._test.getPendingConsent().find((p) => p.id === want.id);
      assert.ok(again, '站点还在分发它，所以它重新回来了、重新进待同意 —— '
        + '删除是撤回同意，不是"永远不要了"');
      assert.equal(again.existing, false,
        '而这一次是一份新取回来的草稿，不是"池里那份原地认领" —— 池里那份真的没了');
      assert.equal(fs.existsSync(slot), false,
        '同意之前它不进池子（同意闸的位置就在 rename 之前）');
      assert.equal(idx._test.getPluginsView().plugins.some((p) => p.id === want.id), false,
        '没同意之前它不进那一列（同意闸是必经之路）');
    });
  });

test('撤不掉的那几种，每一种都说得出是哪一种', async (t) => {
  const idx = require('../src/main/index.js');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-sitesrc-'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-uninst-'));
  t.after(async () => {
    Module._load = origLoad;
    idx._test.setSampleDir(null);
    cleanupSiteState(idx);
    fs.rmSync(idx._test.getSiteInstalledDir(), { recursive: true, force: true });
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await withSitePlugins([], async () => {
    // 站点上从"什么都没有"开始，再放一棵夹具进去。
    //   顺序不能反（`emptyFakeSite` 自己断言站点报的是零个），而放进去之后要
    //   重扫一次 —— 真机上那一步是重启。
    await emptyFakeSite(idx, src);
    const sampleId = '01M2JKM1M1M1M1M1M1M1M1M1M9';
    writePluginTree(src, { id: sampleId, name: 'demo-sample', title: '样例盒子' });
    idx._test.setSampleDir(src);
    assert.equal(idx._test.getBackend()._sitePlugins().some((p) => p.id === sampleId), true,
      '夹具前提：站点现在报的就是那一份夹具');

    // ① 夹具撤不掉 —— 它在仓库里，撤它是改仓库。
    const a = await invoke('app:uninstallSitePlugin', sampleId, '1.0.0');
    assert.equal(a.ok, false);
    assert.match(a.error, /夹具/, `要说清它是哪一种：${a.error}`);
    assert.equal(fs.existsSync(path.join(src, 'demo-sample')), true,
      '被拒之后夹具那一棵一个字都不许动 —— 那是开发者的源码树');

    // ② 站点上没有这一份。
    const b = await invoke('app:uninstallSitePlugin', '01M2JKM1M1M1M1M1M1M1M1M1MA', '1.0.0');
    assert.equal(b.ok, false);
    assert.match(b.error, /没有这一份/, `要说清是哪一种：${b.error}`);

    // ③ 参数不是一个字符串。
    const c = await invoke('app:uninstallSitePlugin', null, '1.0.0');
    assert.equal(c.ok, false, 'id 不是一个字符串时要拒，而不是去拼一个路径');
  });
});

test('无法安装的那几种，每一种都说得出是哪一种', async (t) => {
  const idx = require('../src/main/index.js');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-sitesrc-'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-splug-'));
  t.after(async () => {
    Module._load = origLoad;
    idx._test.setSampleDir(null);
    cleanupSiteState(idx);
    fs.rmSync(idx._test.getSiteInstalledDir(), { recursive: true, force: true });
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await withSitePlugins([], async () => {
    await emptyFakeSite(idx, src);

    const idA = '01M2JKM1M1M1M1M1M1M1M1M1M7';
    const treeA = writePluginTree(path.join(tmp, 'a'), {
      id: idA, name: 'demo-box', title: '示例盒子' });
    const pkgA = path.join(tmp, 'a.splug');
    buildSplug(treeA, pkgA);

    // ── ① 装一次：成功 ──
    assert.equal((await installSplug(t, [pkgA])).ok, true);
    const installed = idx._test.getSiteInstalledDir();
    const destA = path.join(installed, idA);
    const before = treeStamps(destA);

    // ── ② 同一份再装一次：一个字节都不写，如实说"站上已经是这一份了" ──
    const again = await installSplug(t, [pkgA]);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.installed.length, 0, '站上已经是这一份了，不该再写一遍');
    assert.equal(again.unchanged.length, 1, `要如实说出"它已经在站上了"：${JSON.stringify(again)}`);
    assert.equal(again.unchanged[0].dir, destA);
    // 判据是盘上那棵树一个字节都没动（mtime 也一起比）—— 只看返回值的话，
    //   "重写了一遍同样内容再报 unchanged" 会全绿。
    assert.deepEqual(treeStamps(destA), before, '说"已经在站上了"就必须真的没碰它');

    // ── ③ 同一个 id 的另一个版本：拒，而且说清那一棵在哪儿 ──
    const treeB = writePluginTree(path.join(tmp, 'b'), {
      id: idA, name: 'demo-box', title: '示例盒子', version: '2.0.0' });
    const pkgB = path.join(tmp, 'b.splug');
    buildSplug(treeB, pkgB);
    const clash = await installSplug(t, [pkgB]);
    assert.equal(clash.ok, false, '一个 id 在站点上只留一棵树 —— 不许覆盖');
    assert.match(clash.error, /2\.0\.0/, '要说清这一份是什么版本');
    assert.match(clash.error, /1\.0\.0/, '也要说清站上该目录是什么版本');
    assert.match(clash.error, new RegExp(destA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      '要指出站上那一棵树在哪个目录 —— 那句话是用户唯一的出路');
    assert.deepEqual(treeStamps(destA), before, '拒了就不许碰站上那一棵');

    // ── ④ 坏包：一个字节都不写 ──
    const bad = path.join(tmp, 'bad.splug');
    fs.writeFileSync(bad, Buffer.from('这不是一个 .splug，只是一串字节'));
    const no = await installSplug(t, [bad]);
    assert.equal(no.ok, false);
    assert.match(no.error, /不是一个合法的插件包/);
    assert.match(no.error, /bad\.splug/, '要说清是哪一个文件');
    assert.deepEqual(fs.readdirSync(installed), [idA], '坏包不许在站点的目录里留下任何内容');

    // ── ⑤ 清单装上去客户端也加载不了，装的当场就拒（不推迟到"同意之后"）──
    const treeC = writePluginTree(path.join(tmp, 'c'), {
      id: '01M2JKM1M1M1M1M1M1M1M1M1M8', name: 'demo-broken', title: '示例',
      version: '不是版本号' });
    const pkgC = path.join(tmp, 'c.splug');
    buildSplug(treeC, pkgC);
    const broken = await installSplug(t, [pkgC]);
    assert.equal(broken.ok, false);
    assert.match(broken.error, /加载不了|version/, `要说清它装上去也用不了：${broken.error}`);
    // 而那句错话里不许出现暂存目录：它此刻已经没了，指着它等于让人去
    //   找一个不存在的地方。
    assert.equal(/\.slurmate-stage-/.test(broken.error), false,
      `暂存目录的路径不该漏到用户那句话里：${broken.error}`);
    assert.deepEqual(fs.readdirSync(installed), [idA], '验不过的包不许落地');

    // ── ⑥ 一次给两个、其中一个是坏的，一条都不装（两遍式）──
    const treeD = writePluginTree(path.join(tmp, 'd'), {
      id: '01M2JKM1M1M1M1M1M1M1M1M1M9', name: 'demo-ok', title: '示例乙' });
    const pkgD = path.join(tmp, 'd.splug');
    buildSplug(treeD, pkgD);
    const mixed = await installSplug(t, [pkgD, bad]);
    assert.equal(mixed.ok, false, '一条不过就一条都不装（与真守护进程同一句话）');
    assert.deepEqual(fs.readdirSync(installed), [idA],
      '好的那一个也不许落地 —— "装了一半"是最坏的那种中间态');

    // ── ⑦ 夹具那一棵里的 id 同样参与"一个 id 只留一棵树" ──
    //   两处必须一起看：只查"装上去的"那一处的话，样例里已经有的那个 id
    //      会被再装一份上去 —— 而站点上从此有两棵同 id 的树，正是这条规矩要挡的形状
    //      （守护进程那边两棵树会互相覆盖，而覆盖是静默的）。
    const sampleId = '01M2JKM1M1M1M1M1M1M1M1M1M2';
    writePluginTree(src, { id: sampleId, name: 'demo-sample', title: '样例盒子' });
    // 换一棵树 = 真机上重启一次（那份启动快照要重建，见 forgetSiteIndex 的注释）
    idx._test.setSampleDir(src);
    const pkgE = path.join(tmp, 'e.splug');
    // 版本要与夹具那一棵不同：两份一模一样的话，站点会如实回"站上已经是这一份
    //   了"（那是另一条路，而且它是对的）—— 那样这一条就验不到"同 id 拒装"。
    buildSplug(writePluginTree(path.join(tmp, 'e'), {
      id: sampleId, name: 'demo-sample', title: '样例盒子', version: '2.0.0' }), pkgE);
    const clashSample = await installSplug(t, [pkgE]);
    assert.equal(clashSample.ok, false, '夹具那一棵里已经有这个 id 了，不许再装一份');
    const sampleDir = path.join(src, 'demo-sample');
    assert.match(clashSample.error,
      new RegExp(sampleDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      '同样要指出那一棵树在哪个目录 —— 这次它在夹具那一处');

    // ── ⑧ 选空了：什么都不发生，也不出提示 ──
    const stub = electronStub.dialog;
    const orig = stub.showOpenDialog;
    stub.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
    t.after(() => { stub.showOpenDialog = orig; });
    const cancel = await invoke('app:installSitePlugin');
    assert.equal(cancel.cancelled, true, '取消要如实回一个 cancelled');
    assert.deepEqual(fs.readdirSync(installed), [idA], '取消什么都不该动');
  });
});

/**
 * 那个端口上还有人在听吗。
 *
 * 判据是内核（能不能连上），不是"我们记着的那个 pid 还在不在" ——
 *   假站点杀的是进程组，而一个 fork 出去的子进程不会被 pid 那一条判据看见。
 */
function portAlive(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.setTimeout(1500);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.once('timeout', () => { s.destroy(); resolve(false); });
  });
}

test('假站点真的把这个插件的作业侧跑起来：隧道那头是它，结束之后它真的没了', async (t) => {
  // 假站点把隧道指向这个插件自己的服务：会话登记那一刻，站点真的把
  //    `job/start.sh` 跑起来，服务真的在听一个端口，日志是它自己说的话。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);

  const run = await startRunning(idx, 'web-demo');
  const sess = run.ctl.session;
  assert.equal(sess.state, 'enrolled', '会话要登记上');

  // ── ① 会话报的那个端口上真的有人听着，而且那一段内容来自作业侧 ──
  const port = sess.service_port;
  assert.match(sess.tunnel_target, /^127\.0\.0\.1:\d+$/, '隧道目标要是字面 IPv4');
  assert.equal(sess.tunnel_target, `127.0.0.1:${port}`);
  assert.ok(port >= 55001 && port <= 55999,
    `服务端口要落在站点那个区间里（假站点对外报的就是它），实际 ${port}`);
  assert.equal(await portAlive(port), true,
    `隧道那头必须真的有一个进程在听（${port}）—— 这正是这一阶段要的效果`);

  const hz = await fetch(`http://127.0.0.1:${port}/healthz`);
  assert.equal(hz.status, 200, '作业侧那个服务要真的应答');

  // ── ② 口令是作业侧生成的，经控制连接登记进会话表 ──
  assert.ok(typeof sess.auth_password === 'string' && sess.auth_password.length >= 8,
    `登记里该有作业侧生成的口令，实际 ${JSON.stringify(sess.auth_password)}`);

  // ── ③ 日志是它自己说的：宿主那几行 + 作业侧那句 log，而且落在一个真的文件上 ──
  const jl = await invoke('app:jobLog', { session_id: sess.session_id, lines: 200 });
  assert.equal(jl.ok, true, JSON.stringify(jl));
  assert.match(jl.data.out.path, /\.slurmate[/\\]logs[/\\]slurm-\d+\.out$/,
    '报出去的路径要是站点上那个真文件（与真站点同形），不是编的');
  assert.match(jl.data.out.text, /会话就绪: tunnel_target=127\.0\.0\.1:\d+/,
    '宿主自己的那几行要在里面');
  assert.match(jl.data.out.text, new RegExp(`夹具的服务在 127\\.0\\.0\\.1:${port} 上起来`),
    '而那一行是这个插件的作业侧打印的 —— 它才算"作业日志"');

  // ── ④ 结束会话，那个进程真的被收掉了（端口上没人听了）──
  const stopped = await invoke('app:stop', { slot: run.slot });
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  await waitUntil(async () => (await portAlive(port)) === false,
    '那个端口上没人听了', 15000);
});

/**
 * 换一份作业侧：拷贝那棵夹具树，把 `job/start.sh` 换成给的那一段（还可以顺带
 * 往那一层里多写几个文件）。
 *
 * 客户端那一半（清单、`client/index.js`）一个字节都不动 —— 站点报的还是同一个
 *   `id@版本`，于是池里那一份照旧对得上，验的就纯粹是作业侧那件事。
 */
function siteTreeWithJobSide(script, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-badjob-'));
  fs.cpSync(SITE_TREE, root, { recursive: true });
  const jobDir = path.join(root, 'web-demo', 'job');
  fs.writeFileSync(path.join(jobDir, 'start.sh'), script);
  for (const [name, text] of Object.entries(extra)) {
    fs.writeFileSync(path.join(jobDir, name), text);
  }
  return root;
}

test('作业侧无法启动，会话不许判成功，而原因要说得出是这个服务说的', async (t) => {
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    // 这一条用例的会话是故意失败的，它在客户端那张表里停在 `error`。
    //    不清掉的话，后面第一个拿 `onlyCtl` 取"唯一那条会话"的用例会取到它，
    //    而症状是那条用例红在"会话没有登记上"上 —— 指不回这里。
    for (const rec of [...idx._test.getSessions().values()]) {
      if (rec.controller) await rec.controller.abandon();
    }
    idx._test.getSessions().clear();
    cleanupSiteState(idx);                    // 顺带把夹具树指回夹具那一棵
  });
  await openUpTo(idx, 2);
  await connectDemo(idx);

  idx._test.setSampleDir(siteTreeWithJobSide([
    '#!/bin/sh',
    'start_web_demo() {',
    '    log "这个插件在这台机器上无法启动：本机没有 web-demo"',
    '    return 1',
    '}',
    '',
  ].join('\n')));
  await invoke('app:syncPlugins');

  const r = await appStart(null, 'web-demo');
  assert.equal(r.ok, true, `提交本身要成功（站点收下了它）：${JSON.stringify(r)}`);
  const ctl = idx._test.sessionAt(r.slot).controller;

  // 判据一：会话不会走到 running。它的归宿由守护进程（假站点）给，
  //   客户端只照着念 —— 所以这里等的是"不再是活的"。
  await waitUntil(() => ['error', 'ended'].includes(ctl.state),
    '会话不许判成功', 30000);
  assert.notEqual(ctl.state, 'running', '无法启动就是无法启动，不许当成起来了');

  // 判据二：站点那一侧也没有登记过（`ctl.session` 是服务端那一份视图）。
  assert.notEqual(ctl.session.state, 'enrolled', '"登记"这一步在站点上必须没有发生');
  assert.equal(ctl.session.tunnel_target, null, '更不许留下一个隧道目标');
  assert.match(String(ctl.snapshot().error || ''), /无法启动|没有起来|已结束/,
    '而界面上那句话要指得出"是作业侧无法启动"，不是一句"未知错误"');

  // 判据二：为什么起不来，在作业日志里，而且是它自己说的。
  const jl = await invoke('app:jobLog', { session_id: ctl.sessionId, lines: 200 });
  assert.equal(jl.ok, true, JSON.stringify(jl));
  assert.match(jl.data.out.text, /这个插件在这台机器上无法启动：本机没有 web-demo/,
    '作者的原话要在日志里 —— 那正是他排查的起点');
  assert.match(jl.data.err.text, /控制流程失败（stage=port）/,
    '宿主那一句也要在（说的是端口申请这一步失败了）');
  assert.match(jl.data.err.text, /端口换号次数用尽/,
    '控制器那句原因也要在（说的是换号次数到了上限）');
  assert.equal(jl.data.out.truncated, false);
});

test('作业侧把服务的输出重定向走，宿主拒绝启动，并说出那两个 fd', async (t) => {
  // 契约 §5.5：服务的 stdout/stderr 必须继承宿主的那两条流 —— 那两条就是作业
  // 日志。重定向走 = 服务的输出在站点上一个字都看不到，而且不报错：界面上是
  // "作业起来了，日志只有宿主那几行"，看起来完全正常。所以宿主当场判失败。
  //
  // 这一条钉的是替身宿主里那一句（`svc_stream_ok`）。没有它，假站点会把一个
  //   真站点上起不来的插件演成"起来了" —— 而在测试里验过、上了真集群才发现
  //   日志是空的。
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    for (const rec of [...idx._test.getSessions().values()]) {
      if (rec.controller) await rec.controller.abandon();
    }
    idx._test.getSessions().clear();
    cleanupSiteState(idx);
  });
  await openUpTo(idx, 2);
  await connectDemo(idx);

  idx._test.setSampleDir(siteTreeWithJobSide([
    '#!/bin/sh',
    'start_web_demo() {',
    '    node "$(dirname "${BASH_SOURCE[0]}")/hidden.js" "$1" >/dev/null 2>&1 &',
    '    SVC_PID=$!',
    '    sleep 0.3',
    '    kill -0 "$SVC_PID" 2>/dev/null || { SVC_PID=""; return 1; }',
    '    return 0',
    '}',
    '',
  ].join('\n'), {
    'hidden.js': 'require("http").createServer((q, r) => r.end("x"))'
      + '.listen(Number(process.argv[2]), "127.0.0.1");\n',
  }));
  await invoke('app:syncPlugins');

  const r = await appStart(null, 'web-demo');
  assert.equal(r.ok, true, JSON.stringify(r));
  const ctl = idx._test.sessionAt(r.slot).controller;
  await waitUntil(() => ['error', 'ended'].includes(ctl.state), '会话不许判成功', 30000);
  assert.equal(ctl.session.tunnel_target, null, '不许登记');

  const jl = await invoke('app:jobLog', { session_id: ctl.sessionId, lines: 200 });
  assert.equal(jl.ok, true, JSON.stringify(jl));
  assert.match(jl.data.err.text, /被重定向到了/,
    '宿主那一句要说得出"服务的 fd 被重定向到了哪儿" —— 那是这件事的根因');
  assert.match(jl.data.err.text, /继承宿主的 stdout\/stderr/,
    '还要说清契约要求的是什么（作者据此知道该删掉哪个重定向）');
});

test('该目录树里没有 `job/start.sh`，站点当场说"提交不了"，不是等提交时才炸', async (t) => {
  // 「这个插件有没有作业侧」的判据是记录表里有没有那一份（与守护进程
  // `plugin_scan` 那一句同形）。少了它，假站点会放行一份真站点上根本提交不出去的
  // 东西 —— 而失败会出现在起会话那一步（"无法读取那个片段"），指不回"它没有作业侧"。
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
  });
  await invoke('app:debug', 'reset');
  const c = await testConn();
  assert.equal((await invoke('app:connect', { connectionId: c.id })).ok, true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-nojob-'));
  fs.cpSync(SITE_TREE, root, { recursive: true });
  fs.rmSync(path.join(root, 'web-demo', 'job', 'start.sh'));
  idx._test.setSampleDir(root);

  const byName = (n) => idx._test.getBackend()._sitePlugins().find((p) => p.name === n);
  const noJob = byName('web-demo');
  assert.ok(noJob, '夹具前提：站点照样要报它（装得上、看得见）');
  assert.equal(noJob.enabled, true, '装了、也开着 —— 与"本站关了它"是两件事');
  assert.equal(noJob.can_submit, false, '没有作业侧，提交不了');
  assert.equal(byName('relay-demo').can_submit, true,
    '一条坏的不许把整张表带下去（另一个照样提交得了）');
});

test('这台机器上没有 bash，那句提示说得清是哪一种无法启动', async (t) => {
  const idx = require('../src/main/index.js');
  const fakeJob = require('../src/main/fake-job.js');
  t.after(async () => {
    Module._load = origLoad;
    idx._test.getBackend().debugNoBash(false);
    // 同上：这条会话也停在 error，别把它留给后面的用例。
    for (const rec of [...idx._test.getSessions().values()]) {
      if (rec.controller) await rec.controller.abandon();
    }
    idx._test.getSessions().clear();
    cleanupSiteState(idx);
  });
  await openUpTo(idx, 2);
  await connectDemo(idx);

  // ── 那两句提示本身：一个纯函数，两种现场各说一句话 ──
  //   这里造的是"PATH 上没有 bash"与"那个 bash 版本过低"两个真现场（临时目录里
  //     放一个假的可执行文件），而不是断言源码里有那几行字。
  const noBash = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-nobash-'));
  assert.equal(fakeJob.findBash([path.join(noBash, 'bash')]).path, undefined);
  assert.match(fakeJob.findBash([path.join(noBash, 'bash')]).why, /没有 bash/);
  const oldBash = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-oldbash-'));
  fs.writeFileSync(path.join(oldBash, 'bash'), '#!/bin/sh\nprintf 3\n', { mode: 0o755 });
  assert.match(fakeJob.findBash([path.join(oldBash, 'bash')]).why, /版本过低/,
    'bash 3 上那句 `declare -A: invalid option` 必须换来一句人话');

  // ── 而它接得上：整条路上真的走到那句，而且会话不许判成功 ──
  idx._test.getBackend().debugNoBash(true);
  const r = await appStart(null, 'web-demo');
  assert.equal(r.ok, true, JSON.stringify(r));
  const ctl = idx._test.sessionAt(r.slot).controller;
  await waitUntil(() => ['error', 'ended'].includes(ctl.state), '会话不许判成功', 30000);
  assert.match(String(ctl.snapshot().error || ''), /没有 bash/,
    '那句话要说出的是"这台机器上没有 bash"，不是"服务没起来" ——'
    + '前者用户能动手解决（换个平台跑），后者他只能去查一个没错的插件');
  assert.equal(ctl.session.tunnel_target, null, '同址也不许登记');
});

test('撤回同意：删掉本机那一份，台账消失，重新问一次（绝不静默装回来）', async (t) => {
  // §5.3。不这么做的话，用户删掉池里那一份之后，下一次对账会按"摘要与台账相符"
  //   静默装回来、一个字都不问 —— 那不是"当作从来没有过"，那是"用户想让它
  //   消失，它自己回来了"。
  const idx = require('../src/main/index.js');
  const sitePlugin = require('../src/main/site-plugins.js');
  // 钉子表是模块级的、而且是跨用例活着的（它在另一个文件里，不在
  //   cfg 里）。这一条会往里塞一把假钥匙，所以跑完必须把整张表还原 —— 不然
  //   下一条用例会拿到一把不属于它的钉子，而症状是"莫名其妙说签名者换了人"。
  const pinsBefore = { ...idx._test.getPinnedKeys() };
  t.after(async () => {
    Module._load = origLoad;
    const pins = idx._test.getPinnedKeys();
    for (const k of Object.keys(pins)) delete pins[k];
    Object.assign(pins, pinsBefore);
    cleanupSiteState(idx);
  });
  await invoke('app:debug', 'reset');

  await withSitePlugins([], async () => {
    const r = await invoke('app:syncPlugins');
    assert.equal(r.ok, true, JSON.stringify(r));
    const first = idx._test.getPendingConsent()[0];
    assert.ok(first, '站点要发两个插件下来');
    assert.ok(first.fingerprint, '假站点发的包是签过名的，指纹要交到界面上');

    const c = await invoke('app:consentPlugin', first.id, first.version);
    assert.equal(c.ok, true, JSON.stringify(c));

    // §5.4：同意那一刻要钉住签名者。它在另一个文件里（不是 config.json）。
    const pins = idx._test.getPinnedKeys();
    assert.equal(pins[first.id] && pins[first.id].fingerprint, first.fingerprint,
      '同意一个签过名的构件 = 记下它的公钥，此后只能相符');

    // 池里两样：解出来的树 + 它的记录表。没有容器 —— 容器只在链路与
    // 内存里活（v0.13）。
    const sitePool = idx._test.getSitePoolDir();
    assert.equal(fs.existsSync(poolTreeOf(sitePool, first.id, first.version)), true);
    assert.equal(fs.existsSync(poolRecordOf(sitePool, first.id, first.version)), true,
      '记录表要跟着一起进池 —— 它是这一份的提交点（也是验签的原料）');
    assert.equal(fs.readdirSync(sitePool).filter((n) => n.endsWith('.splug')).length, 0,
      '池里一个 `.splug` 都不该有');

    // ── 用户把它删了 ──
    dropSlot(sitePool, first.id, first.version);
    const r2 = await invoke('app:syncPlugins');
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(idx._test.getCfg().trustedPlugins[`${first.id}@${first.version}`], undefined,
      '台账那条必须消失 —— 留着就等于"静默装回来"');
    const again = idx._test.getPendingConsent().find((p) => p.id === first.id);
    assert.ok(again, '而且它要重新走一遍同意闸，不是自己回来');
    assert.equal(again.existing, false, '这一份是新取回来的草稿（池里那份已经被删了）');

    // ── 同意 → 撤回 → 再同意：这条路必须是通的 ──
    const c2 = await invoke('app:consentPlugin', again.id, again.version);
    assert.equal(c2.ok, true, `撤回之后必须还能再同意一次：${JSON.stringify(c2)}`);

    // ── §5.4：钉住的那把钥匙与这一份的签名者不符，拒绝，而且两份指纹都说出来 ──
    // 这一条钉的是主进程那一边的接线（`pinnedKey` 有没有真的接进对账）。
    //   site-plugins 那一层自己注入这个回调，所以它测不到"index.js 忘了传"。
    const bogus = 'b'.repeat(64);
    idx._test.getPinnedKeys()[first.id] = { fingerprint: bogus, at: 1 };
    delete idx._test.getCfg().trustedPlugins[`${first.id}@${first.version}`];
    idx._test.getRegistry().reload();
    const r3 = await invoke('app:syncPlugins');
    const bad = (r3.plugins.site && r3.plugins.site.failed || [])
      .find((f) => f.id === first.id);
    assert.ok(bad, `签名者不一致就必须失败，不能只是"再问一次"：${JSON.stringify(r3.plugins.consent)}`);
    assert.match(bad.why, new RegExp(bogus), `要说清钉住的是哪一把：${bad.why}`);
    assert.match(bad.why, new RegExp(first.fingerprint), `也要说清这一份是谁签的：${bad.why}`);
    assert.equal(idx._test.getPendingConsent().some((p) => p.id === first.id), false,
      '签名者不一致时连同意按钮都不该出现 —— 用户同意什么都改不了这一条');

    // ── 而"不同意"那一份：删的是池里那一份（如果它已经在池里）──
    const rest = idx._test.getPendingConsent();
    for (const p of rest) {
      const rej = await invoke('app:rejectPlugin', p.id, p.version);
      assert.equal(rej.ok, true, JSON.stringify(rej));
    }
    assert.equal(idx._test.getPendingConsent().length, 0);
  });
});

test('池里有一份而台账不一致，界面上看得见、能点同意（那个洞）', async (t) => {
  // 在这条路补上之前：插件在注册表里（`active: false`），于是"本站有而本机没有"
  //   那一列不认领它（那边要求注册表里查不到），而插件那一列又滤掉了它 ——
  //   界面上彻底看不见，连"点同意"的入口都没有，重新同步也救不回来。
  //   摘要换一次公式，这件事会对每个用户的每个插件同时成立。
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
  });
  await invoke('app:debug', 'reset');
  await withSitePlugins([], async () => {
    await invoke('app:syncPlugins');
    const first = idx._test.getPendingConsent()[0];
    await invoke('app:consentPlugin', first.id, first.version);

    // 台账那一条不见了（用户换过机器 / 删过配置 / 换过摘要公式）。
    const cfg = idx._test.getCfg();
    delete cfg.trustedPlugins[`${first.id}@${first.version}`];
    idx._test.getRegistry().reload();

    // 洞的样子：它在注册表里，但没有钩子；而"本机没有"那一列也不认领它。
    const p = idx._test.getRegistry().get(first.id, first.version);
    assert.ok(p, '它还在注册表里（这正是"本机没有"那一列不认领它的原因）');
    assert.equal(p.active, false, '而没有钩子 —— 它的代码不许跑');

    const r = await invoke('app:syncPlugins');
    const view = r.plugins;
    const consent = (view.consent || []).find((x) => x.id === first.id);
    assert.ok(consent, `它必须出现在待同意那一列里 —— 这就是那个洞：${JSON.stringify(view.consent)}`);
    assert.equal(consent.existing, true, '而且要标明"本机已经有一份"（出路与草稿不同）');

    // 点同意，原地认领，不重下。
    const c = await invoke('app:consentPlugin', first.id, first.version);
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal(fs.existsSync(poolTreeOf(idx._test.getSitePoolDir(), first.id, first.version)),
      true, '原地认领不能把那一份丢失');
    assert.notEqual(idx._test.getRegistry().get(first.id, first.version).active, false,
      '认领之后它要真的被加载');

    // ── 再来一次，这回点"不同意"：删的必须是池里那一份 ──
    // 不删的话它就是一个"用户在界面上拒绝了、却仍然躺在磁盘上"的插件，而且
    //   下次对账会以同一个形状回来 —— 用户点一百次不同意也去不掉它。
    // 埋一条摘要对不上的旧记录：于是"不同意"那一步除了删构件，还该把它清掉
    // （留着的话，下次对账会按"摘要与台账相符"把这一份静默装回来）。
    cfg.trustedPlugins[`${first.id}@${first.version}`] =
      { digest: 'e'.repeat(64), alg: 1, site: 'old', at: 1 };
    idx._test.getRegistry().reload();
    const r2 = await invoke('app:syncPlugins');
    const again = (r2.plugins.consent || []).find((x) => x.id === first.id);
    assert.equal(again && again.existing, true, JSON.stringify(r2.plugins.consent));
    const rej = await invoke('app:rejectPlugin', first.id, first.version);
    assert.equal(rej.ok, true, JSON.stringify(rej));
    assert.equal(fs.existsSync(poolTreeOf(idx._test.getSitePoolDir(), first.id, first.version)), false,
      '对"已经在池里"的那一份点不同意，删的就是池里那一份');
    assert.equal(cfg.trustedPlugins[`${first.id}@${first.version}`], undefined,
      '而且台账里那条（哪怕摘要不一致）也要一并消失 —— 留着就是"静默装回来"');
  });
});

test('§5.1：往池目录里手工放一份合法的树（一层布局）， 什么也不发生', async (t) => {
  // `packer/docs/PLUGIN-SPEC.md` §5.1 写着：
  //
  //     「往池目录里手工放置内容必须不产生任何效果：那些内容禁止出现在
  //       插件列表里、禁止被加载，禁止被当作"某个站点要给你装的东西"
  //       呈现给用户。」
  //
  //   这条用例把那一整条规范性条款钉成一条正向用例。
  //
  //   同一个形状在站点那一侧是明令报错的（守护进程的 `scan_plugins`：
  //     见到目录要指名道姓地说出来）—— 因为那边那些目录是我们自己的安装器
  //     留下的、root 拥有的一整套副本，不说就永远没人知道。两边读者不同，判断
  //     也不同，理由写在 `plugins/index.js` 的 `findPluginDirs` 上。
  const idx = require('../src/main/index.js');
  t.after(async () => { Module._load = origLoad; cleanupSiteState(idx); });
  await invoke('app:debug', 'reset');

  await withSitePlugins([], async () => {
    // 造一份完全合法的插件：真 id、真版本、真的 `client/index.js`。
    // 唯一的"错"是层次 —— 这正是"用户把插件目录整个拷进去"得到的那个形状。
    const id = mintId();
    const dir = path.join(SITE_POOL, 'my-plugin');       // ← 一层：名字直接挂在池下
    fs.mkdirSync(path.join(dir, 'client'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({
      id, name: 'handplaced', displayName: '手放的', version: '1.0.0',
    }, null, 2));
    fs.writeFileSync(path.join(dir, 'client', 'index.js'), 'module.exports = {};\n');

    const reg = idx._test.getRegistry();
    reg.reload();

    assert.equal(reg.get(id, '1.0.0'), null,
      '§5.1 第一句：手放的内容禁止出现在插件列表里');
    assert.equal(reg.list().filter((p) => p.name === 'handplaced').length, 0,
      '连"看得见"都不许 —— 一层布局不是站点池的形状');

    const pv = (await invoke('app:partitions')).plugins;
    for (const [what, list] of [['可用的', pv.plugins], ['没加载的', pv.inert],
      ['站点没有的', pv.missing]]) {
      assert.equal((list || []).some((p) => p.name === 'handplaced'), false,
        `手放的那一份不许出现在「${what}」那一列里（§5.1 第二、三句）`);
    }

    // 也不许报错。它不是坏插件，它是不存在的东西 —— 为它报一条错，等于
    //   在界面上承认"这个形状有意义"。§5.1 的措辞正是「不产生任何效果」。
    assert.equal(reg.errors.some((e) => /handplaced|my-plugin/.test(e)), false,
      `手放的条目不该产生任何效果，包括一条报错：${JSON.stringify(reg.errors)}`);
  });
});

test('§5.2：客户端只挂一个根，而那个根上的每一份都必须过同意闸', async (t) => {
  // 这里钉的是 §5.2 最后那句：「禁止给任何一类插件开免同意的口子」。
  //   按来源开免同意口子（`entry.source !== 'site' || …`）会把一条没有分支的
  //   规则变成一条有例外的规则 —— 豁免的理由（"用户自己刚放进去的，让他
  //   同意自己是空话"）看着成立，而 §5.2 紧跟那句禁令写着理由：
  //   「规则一有分支，绕过它的路就会长出来」。
  const idx = require('../src/main/index.js');
  t.after(async () => { Module._load = origLoad; cleanupSiteState(idx); });
  await invoke('app:debug', 'reset');

  // ① 根的集合。少一个不少，多一个就多一条绕过的路。
  assert.deepEqual(idx._test.getRegistry().roots.map((r) => r.source), ['site'],
    '多挂一个根就多一条绕过同意闸的路 —— §5.2 禁止任何例外。加之前先回答：'
    + '它上面每一份凭什么免同意？');

  // ② 而"按来源开豁免"这个形状本身也要钉住 —— 退一步做一次文本检查。
  //
  //   为什么行为用例够不着：只剩一个根之后，`entry.source !== 'site'` 这样的句子
  //   永远不会生效（每一份都是 site），所以把它加回去，一条行为用例都不会红
  //   —— 变异验证实测过，加回去之后 51 条用例全绿。
  //
  //   可它正是 §5.2 禁止的那件事的全部形态：口子就是这么开出来的（先有一句
  //   `|| entry.source !== 'site'`，然后那个来源就长出来了）。而 §5.2 自己写着
  //   理由：「规则一有分支，绕过它的路就会长出来」。
  //
  //   这条检查不优雅，它拦的是一个今天不可达、明天会长出路的分支。这个仓库
  //     在别处也这么做（`renderer.test.mjs` 整套都是文本检查）—— 判据是"行为够
  //     不着，而它真的会漂"。
  const mainSrc = fs.readFileSync(path.join(REPO, 'client', 'src', 'main', 'index.js'), 'utf8');
  const at = mainSrc.indexOf('allows:');
  assert.ok(at > 0, '同意闸的落点未找到了 —— 这条文本检查要跟着它改');
  assert.equal(/entry\.source/.test(mainSrc.slice(at, at + 400)), false,
    '同意闸里又出现了 `entry.source` —— 那正是 §5.2 禁止的口子（按来源开豁免）。'
    + '要加一个来源，先回答"它上面每一份凭什么免同意？"');

  // ② 没台账，不加载（新用户的默认状态就是这一格）。
  // ③ 补上台账，加载。
  //    两半都要。只有 ② 的话，一个"永远不加载"的实现全绿 —— 而那是把
  //      插件分发整个关掉，不是"同意闸生效"。
  await withSitePlugins([], async () => {
    const id = mintId();
    // 客户端代码带一个 attach —— 只有这样"接上了没有"才是可观测的。
    //   给一个空模块的话，`attach` 本来就是 null，两半断言都会过，而这条用例
    //   就退化成走过场（它要钉的恰恰是"钩子挂上了没有"）。
    const dir = putSitePlugin({ id, name: 'gated', trust: false,
      clientSrc: 'module.exports = { attach() {} };\n' });
    const reg = idx._test.getRegistry();

    const before = reg.get(id, '1.0.0');
    assert.ok(before, '它在注册表里 —— 用户要看得见它、要能点同意');
    assert.equal(before.active, false, '没同意过，不加载');
    assert.equal(before.attach, null, '而且一个钩子都不许挂上（宁可不做，也不能拿半个插件去接会话）');

    trustSitePlugin(dir, id, '1.0.0');
    reg.reload();
    const after = reg.get(id, '1.0.0');
    assert.notEqual(after.active, false,
      '同意过，要加载。这一半是这条用例的全部价值 —— 少了它，'
      + '一个"永远不加载"的实现也是绿的');
    assert.ok(after.attach, '同意之后客户端代码真的接上了');
  });
});

test('§5.1③：往池里手放条目不生效，但不静默 —— 池里看得见它、下一轮会收掉', async (t) => {
  // 「本机池里有东西，但没有任何站点报过它」是一条真实的状态，而它与
  //   "站点有而本机没有"要做的事完全不同。手工放进去的东西禁止被加载
  //   （§5.1：装插件只有"安装一个包"这一条路）。
  //
  // v0.13 把这一条一分为二，因为"手放的条目"现在有两种，而它们的来历不同
  //    处置也必须不同（见 plugin-slot.js 的文件头那段）：
  //
  //     · 不是槽位的形状（`<任意名>/…`、两层目录），一个字节都不动，
  //       但要把名字数出来交给界面。§5.1 说"不产生任何效果"，而"删掉它"是
  //       一种效果；可"藏起来"也不行 —— 用户会问"我放的那一项去哪了"。
  //     · 槽位名 + 没有记录表，那是我们自己崩在中间留下的（池里唯一的写方
  //       是安装器），收掉。客户端与站点在这一点上方向相反，是刻意的。
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
  });
  await invoke('app:debug', 'reset');
  await withSitePlugins([], async () => {
    const pool = idx._test.getSitePoolDir();

    // ── ① 一个不是槽位的目录（两层的那种）──
    const stray = path.join(pool, 'my-handmade-plugin');
    fs.mkdirSync(path.join(stray, '1.0.0'), { recursive: true });
    fs.writeFileSync(path.join(stray, '1.0.0', 'plugin.json'), JSON.stringify(
      { id: mintId(), name: 'handmade', displayName: '手放的', version: '1.0.0',
        contributes: { concurrent: false } }, null, 2));

    // ── ② 一个槽位名、但没有记录表的树（"没提交"）──
    const halfId = mintId();
    const half = path.join(pool, `${halfId}_1.0.0`);
    fs.mkdirSync(half, { recursive: true });
    fs.writeFileSync(path.join(half, 'plugin.json'), JSON.stringify(
      { id: halfId, name: 'halfmade', displayName: '半份', version: '1.0.0',
        contributes: { concurrent: false } }, null, 2));
    idx._test.getRegistry().reload();

    // 两个都不许加载，而且都不许报错 —— 它们不是坏插件，是"不生效的东西"；
    //   为它们报一条错等于在界面上承认这个形状有意义（§5.1）。
    assert.equal(idx._test.getRegistry().get(halfId, '1.0.0'), null,
      '槽位名 + 没有记录表，提交点不成立，它不存在');
    assert.equal(idx._test.getRegistry().list().some((p) => p.name === 'handmade'), false,
      '不是槽位的条目更不该被加载');
    assert.equal(idx._test.getRegistry().errors.length, 0,
      `不许报错（§5.1 的"不产生任何效果"）：${JSON.stringify(idx._test.getRegistry().errors)}`);

    const view = idx._test.getPluginsView();
    assert.equal((view.plugins || []).some((x) => x.name === 'handmade'), false, '不进"可用"那一列');
    assert.equal((view.missing || []).some((x) => x.name === 'handmade'), false,
      '也不在"站点有而本机没有"里');

    // ── 而它要看得见：池里"不是插件的那几项"数得出来 ──
    const r = await invoke('app:syncPlugins');
    assert.ok(r.ok, JSON.stringify(r));
    const after = r.plugins.site;
    assert.equal(after.strays.includes('my-handmade-plugin'), true,
      `手放的条目必须有一个地方看得见它 —— 否则用户面对的是"我放下的条目凭空消失"：${JSON.stringify(after.strays)}`);
    assert.equal(fs.existsSync(stray), true, '而它一个字节都不许被动');

    // ── 而"半份"那一个：下一轮对账把它清掉（客户端与站点方向相反）──
    assert.equal(fs.existsSync(half), false, '没提交的树要被清掉');
    assert.ok((r.plugins.site.strays || []).includes(`${halfId}_1.0.0`) === false,
      '它不在"不是槽位"那一档里 —— 它是我们自己的半成品，处置是收掉');

    // ── 第三格：一个已提交的槽位，而台账对不上 —— 这是"看得见"那一句真正
    //    管的那一格（它是一条真插件，只是用户没同意过/同意记录丢了）──
    //    出口是"删掉本机这一份"，而那条路要顺手把台账那条也清掉（§5.3）。
    const id = mintId();
    const dir = path.join(pool, `${id}_1.0.0`);
    fs.mkdirSync(path.join(dir, 'client'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(
      { id, name: 'handmade', displayName: '手放的', version: '1.0.0',
        contributes: { concurrent: false } }, null, 2));
    fs.writeFileSync(path.join(dir, 'client', 'index.js'), 'module.exports = {};\n');
    writeFixtureRecord(pool, dir, id, '1.0.0');
    idx._test.getCfg().trustedPlugins[`${id}@1.0.0`] = {
      digest: 'e'.repeat(64), alg: 1, site: 'old', at: 1,
    };
    idx._test.getRegistry().reload();

    const pl = idx._test.getRegistry().get(id, '1.0.0');
    assert.ok(pl, '已提交的槽位在注册表里（要看得见）');
    assert.equal(pl.active, false, '但不许加载 —— 台账不一致（同意闸）');
    assert.equal(pl.attach, null, '一个钩子都不能有');
    const v2 = idx._test.getPluginsView();
    assert.equal((v2.plugins || []).some((x) => x.id === id), false, '不进"可用"那一列');
    assert.equal((v2.missing || []).some((x) => x.id === id), false, '也不在"站点有而本机没有"里');
    assert.ok((v2.inert || []).some((x) => x.id === id),
      `必须有一个地方看得见它 —— 否则用户面对的是"我放下的条目凭空消失"：${JSON.stringify(v2.inert)}`);

    // 出口：删掉本机这一份（记录表与树一起走，台账那条也一起没）。
    const d = await invoke('app:dropPluginVersion', id, '1.0.0');
    assert.equal(d.ok, true, JSON.stringify(d));
    assert.equal(fs.existsSync(dir), false, '树要没');
    assert.equal(fs.existsSync(path.join(pool, `${id}_1.0.0.json`)), false, '记录表要一起走');
    assert.equal(idx._test.getCfg().trustedPlugins[`${id}@1.0.0`], undefined,
      '删掉本机那一份 = 撤回同意：台账里那条（哪怕摘要不一致）也必须消失');
  });
});

test('「站点愿不愿意发这一份」：有 `package` 就算，而且一次都不用真去取', async (t) => {
  // 这条判据是界面上分开两种出路的那道闸（一个去同步、一个去问管理员），而它
  //   换过两次判据：`Array.isArray(p.files)` → "两条路有没有一条能走" → 今天
  //   "`package` 在不在"。三次都是同一个理由：判据必须是协议事实。
  //
  //   它同时钉着一件事：这一步一个字节都不下载 —— `missing` 是拿清单算的，
  //     不是拿对账的结果算的。所以"本机一个都没同意"时，界面照样能说清每一份
  //     到底该走哪条路。
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
  });
  await invoke('app:debug', 'reset');
  // `pluginsView()` 里那份"站点有哪些插件"来自连接时的 `op:plugins`
  //   （`refreshPartitions`），不是对账那一轮 —— 所以开关改完要重新问一次，
  //   否则断言的是一个开关改之前就取到的清单（那样这条用例永远绿）。
  await invoke('app:partitions');
  await withSitePlugins([], async () => {
    const r = await invoke('app:syncPlugins');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(idx._test.getPendingConsent().length, 2,
      `只发包也要能取回来：${JSON.stringify(r.plugins.site && r.plugins.site.failed)}`);
    for (const m of (r.plugins.missing || [])) {
      assert.equal(m.delivery, 'package',
        `站点愿意发它（只是本机还没同意）：${JSON.stringify(m)}`);
    }
    assert.ok((r.plugins.missing || []).length > 0, '前置：本机一个都还没同意，所以它们都在 missing 里');
  });
});

test('F18 回归：改了 client/ 下的文件而不动 plugin.json，摘要必须变', (t) => {
  t.after(() => { Module._load = origLoad; });
  // 改之前这条会红：摘要只算了「清单 + client/index.js」两个文件，于是
  //   `client/sshconfig.js` 被换掉、摘要纹丝不动 —— 而它是真的代码。
  const P = require('../src/main/plugins/index.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-f18-'));
  // 用 `writePlugin` 的返回值，不要自己拼路径 —— 布局是 `<名字>/<版本>/`，
  //   拼错了会红在一个与摘要无关的地方（"文件不存在"）。
  const { dir: aDir } = writePlugin(root, { name: 'a', displayName: 'A' }, 'module.exports = {};\n');
  fs.writeFileSync(path.join(aDir, 'client', 'sshconfig.js'), '// 第一版\n');
  const d1 = P.digestOf(P.readPluginFiles(aDir));
  fs.writeFileSync(path.join(aDir, 'client', 'sshconfig.js'), '// 第二版\n');
  const d2 = P.digestOf(P.readPluginFiles(aDir));
  assert.notEqual(d1, d2, '只改 client/ 下的一个文件，摘要也必须变（F18）');

  // 而"摘要相同，树相同"的另一半：一条符号链接与一个内容恰好等于链接目标串
  //   的普通文件，摘要必须不同（前者加载 y.js，后者导出一个字符串）。
  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-sym-'));
  const a = path.join(root2, 'a'); const b = path.join(root2, 'b');
  for (const d of [a, b]) {
    fs.mkdirSync(path.join(d, 'client'), { recursive: true });
    fs.writeFileSync(path.join(d, 'plugin.json'), '{"id":"x"}');
  }
  fs.writeFileSync(path.join(a, 'client', 'y.js'), 'module.exports = 1;\n');
  fs.symlinkSync('../y.js', path.join(a, 'client', 'x.js'));
  fs.writeFileSync(path.join(b, 'client', 'y.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(b, 'client', 'x.js'), '../y.js');
  assert.notEqual(P.digestOf(P.readPluginFiles(a)), P.digestOf(P.readPluginFiles(b)),
    '链接与"内容等于目标串的普通文件"必须是不同的树');

  // 空目录也要进摘要，否则"只差一个空目录"的两棵树摘要相同
  fs.mkdirSync(path.join(b, 'empty'));
  assert.notEqual(P.digestOf(P.readPluginFiles(a)), P.digestOf(P.readPluginFiles(b)));

  for (const d of [root, root2]) fs.rmSync(d, { recursive: true, force: true });
});

test('摘要公式 v2：固定域串与 UTF-8 字节序都在哈希里', () => {
  // 台账的 alg 从 1 换到 2，公式的两处改动各要一条能被改红的判据：
  //   域串（两个用途的 SHA-256 不会被当成同一个值）与排序（UTF-16 码元序在
  //   非 BMP 路径上与 UTF-8 字节序相反）。下面的黄金值就是这两处的指纹。
  const P = require('../src/main/plugins/index.js');
  const files = [
    { path: 'cases/￿.txt', kind: 'f', mode: 0o644, size: 1,
      sha256: 'a'.repeat(64), link: null },
    { path: 'cases/\u{1F600}.txt', kind: 'f', mode: 0o644, size: 1,
      sha256: 'b'.repeat(64), link: null },
  ];
  assert.equal(P.digestOf(files), P.digestOf([files[1], files[0]]),
    '摘要只依赖内容，与传进来的次序无关');
  assert.equal(P.digestOf(files),
    '44c880725cc123205660d297a65a37902a0f42b1422006c217ab0c63d07d4826',
    '码元序（😀 在前）或少了域串，算出来的都不是这个值');
});

test('`missing` 不说谎：站点关掉的插件不算"本机没有"', async (t) => {
  t.after(async () => {
    Module._load = origLoad;
    const idx = require('../src/main/index.js');
    idx._test.getBackend().debugReset();
  });
  const idx = require('../src/main/index.js');
  await invoke('app:debug', 'reset');
  await withSitePlugins([], async () => {
    // 先把站点池清空。不清的话，前面那条端到端用例已经同意并装上了
    //   web-demo，`registry.get()` 查得到它 —— 于是这条用例会因为错误的理由
    //   通过（"本机已经有它"而不是"站点关掉的不算数"），变异验证 M12 就是这样
    //   漏过去的。
    fs.rmSync(idx._test.getSitePoolDir(), { recursive: true, force: true });
    idx._test.getRegistry().reload();

    const r0 = await invoke('app:partitions');
    assert.ok(r0.plugins.missing.map((m) => m.name).includes('web-demo'),
      '前置：清空之后站点开着、本机没有，它必须在 missing 里');

    // 站点把 web-demo 关掉。`op_plugins` 按协议必须报它（带 enabled:false），
    // 而 `missing` 若不按 enabled 过滤 —— 于是管理员关掉一个插件，界面上会永远挂着
    // 一句"站点有而本机没有，升级客户端"。
    idx._test.getBackend().debugDisableSitePlugin('web-demo');
    const r = await invoke('app:partitions');
    const names = r.plugins.missing.map((m) => m.name);
    assert.equal(names.includes('web-demo'), false,
      `站点关掉的插件不该出现在 missing 里：${JSON.stringify(names)}`);
    assert.ok(names.includes('relay-demo'), '而站点开着、本机没有的那个仍然要在');
  });
});


test('站点装了客户端不认识的插件：不崩，而且说得出该怎么办', async (t) => {
  t.after(() => { Module._load = origLoad; });
  await invoke('app:debug', 'reset');
  // 指名一个短名：这一条要的是"站点上多了一个本机没有的插件"，而它随后
  //   要按名字出现在 `missing` 里。名字由用例给（假站点那个缺省名是它自己编的，
  //   与这一条无关）。
  await invoke('app:debug', 'extra-plugin', 'jupyter');
  try {
    const r = await invoke('app:partitions');
    assert.equal(r.ok, true, '站点有客户端不认识的插件，不影响任何其他查询');

    // 客户端认识的那两个照常
    assert.deepEqual(r.plugins.plugins.map((p) => p.name).sort(),
      ['relay-demo', 'web-demo']);
    // 认不出的那个要被报出来，而不是被过滤掉 —— 它是升级提示的唯一来源。
    //   过滤掉的话，用户面对的就是"按钮凭空少了一个"，而没有任何地方解释为什么。
    const miss = r.plugins.missing.map((p) => p.name);
    assert.deepEqual(miss, ['jupyter'],
      '站点有而本机池里没有那一版的插件必须列出来');

    // 而且它绝不能出现在"能起会话"的那一类里 —— 客户端不知道怎么接它。
    assert.ok(!r.plugins.plugins.some((p) => p.name === 'jupyter'));
  } finally {
    await invoke('app:debug', 'reset');
    await invoke('app:partitions');
  }
});

test('那个调试开关不带名字也造得出来 —— 界面上那颗按钮走的就是这一条', async (t) => {
  // 短名由假站点自己取（`backend-fake.js` 的 DEMO_EXTRA_NAME），因为基座里
  //   不许出现任何真插件的名字。而"缺省值在不在"这件事有一条真实的失败形态：
  //   一个要点名才生效的调试动作，挂在那颗按钮上就是一次静默的什么都没发生 ——
  //   按下去、界面上没有任何变化，也没有任何一句话说为什么。
  const idx = require('../src/main/index.js');
  t.after(() => { Module._load = origLoad; });
  await invoke('app:debug', 'reset');
  try {
    await invoke('app:debug', 'extra-plugin');        // ← 界面上那颗按钮的调法
    const extra = idx._test.getBackend()._extraSitePlugins;
    assert.equal(extra.length, 1, '不带名字也要真的造出那一格');
    assert.equal(typeof extra[0].name, 'string');
    assert.ok(extra[0].name.length > 0, '它得有个短名（界面要按它显示）');
    // 而它必须是本机池里没有的：这一格造的是"本站缺少插件"，
    //   取一个池里已有的短名就等于什么都没造。
    const pool = idx._test.getRegistry().list().map((p) => p.name);
    assert.equal(pool.includes(extra[0].name), false,
      `那个名字不能撞上本机已有的插件（${pool.join('、')}）—— 撞上就不是"本机没有"了`);
    const r = await invoke('app:partitions');
    assert.deepEqual(r.plugins.missing.map((p) => p.name), [extra[0].name],
      '它要出现在「本站有、本机没有」那一列里');
  } finally {
    await invoke('app:debug', 'reset');
    await invoke('app:partitions');
  }
});

test('站点关掉一个插件：客户端看得见它、但起不了 —— 三种状态分得开', async (t) => {
  t.after(() => { Module._load = origLoad; });
  await invoke('app:debug', 'reset');
  await invoke('app:partitions');
  let r = await invoke('app:partitions');
  let relayDemo = r.plugins.plugins.find((p) => p.name === 'relay-demo');
  assert.equal(relayDemo.runnable, true, '站点开着、本机也没关 → 能起');

  await invoke('app:debug', 'site-plugin-off', 'relay-demo');
  try {
    r = await invoke('app:partitions');
    relayDemo = r.plugins.plugins.find((p) => p.name === 'relay-demo');
    assert.equal(relayDemo.siteEnabled, false, '站点关掉了');
    assert.equal(relayDemo.runnable, false, '站点关了就不能起');
    // 但仍然列出来：把它藏掉，用户看到的是"按钮少了一个"，
    //   而不知道该找管理员。留着它，界面才能说清是站点没开。
    assert.ok(relayDemo, '站点关掉的插件仍然要在表里，只是不能起');
  } finally {
    await invoke('app:debug', 'reset');
    await invoke('app:partitions');
  }
});

test('本机关掉一个插件：站点照旧，只是本机不再给按钮', async (t) => {
  t.after(async () => {
    Module._load = origLoad;
    const idx = require('../src/main/index.js');
    await invoke('app:setPluginEnabled', relayId(), true);
    void idx;
  });
  await invoke('app:debug', 'reset');
  await invoke('app:partitions');

  const off = await invoke('app:setPluginEnabled', relayId(), false);
  assert.equal(off.ok, true, JSON.stringify(off));

  const r = await invoke('app:partitions');
  const relayDemo = r.plugins.plugins.find((p) => p.name === 'relay-demo');
  assert.equal(relayDemo.locallyEnabled, false, '本机关了');
  assert.equal(relayDemo.siteEnabled, true, '站点那边一点没动 —— 两件事');
  assert.equal(relayDemo.runnable, false);

  // 开关按 id 记，不按短名：池是全局的，两个站点可以各有一个叫 `jupyter`
  //   的插件而它们是两个不同的东西（两个 id）。按短名记会让一个站点的开关管到
  //   另一个站点的那个。
  const byName = await invoke('app:setPluginEnabled', 'relay-demo', false);
  assert.equal(byName.ok, false, '传短名要被拒绝 —— 短名不是身份');
  const bad = await invoke('app:setPluginEnabled', 'no-such-plugin', false);
  assert.equal(bad.ok, false, '认不出的 id 要被拒绝，而不是静静写进配置');
});

test('站点装了它但没有作业侧实现：看得见、开着的、就是提交不了', async (t) => {
  // 这一格与上一条不是同一件事：那条是管理员的开关没开（开一下就好），
  // 这条是本站的部署没跟上（管理员去开开关没有用，得重新跑 install-base.sh）。
  // 合成一格的话，其中一句话就永远走不到，而用户会照着错的那句去行动。
  t.after(async () => {
    Module._load = origLoad;
    await invoke('app:debug', 'reset');
    await invoke('app:partitions');
  });
  await invoke('app:debug', 'reset');
  await invoke('app:partitions');

  let r = await invoke('app:partitions');
  let relayDemo = r.plugins.plugins.find((p) => p.name === 'relay-demo');
  assert.equal(relayDemo.canSubmit, true, '正常站点上装了的插件就是提交得出去的');

  await invoke('app:debug', 'site-plugin-no-job', 'relay-demo');
  r = await invoke('app:partitions');
  relayDemo = r.plugins.plugins.find((p) => p.name === 'relay-demo');

  assert.equal(relayDemo.siteKnown, true, '站点是答话了的');
  assert.equal(relayDemo.siteEnabled, true, '站点开着它 —— 这一点必须没变');
  assert.equal(relayDemo.locallyEnabled, true, '本机也开着它 —— 这一点也必须没变');
  assert.equal(relayDemo.canSubmit, false, '站点说：装了，但没有作业侧实现');
  assert.equal(relayDemo.runnable, false, '所以按钮是灰的');
  // 仍然要列出来：把它藏掉，用户看到的是"按钮凭空少了一个"。
  assert.ok(relayDemo, '提交不了的插件仍然要在表里，只是不能起');
});

test('三态纪律：老守护进程不报 can_submit，缺席，不是"否"', async (t) => {
  // 两种"缺席"都要能过：
  //   (a) 老守护进程根本没报这个字段（op 在，字段不在）；
  //   (b) 老守护进程连这个 op 都没有（客户端连站点清单都拿不到）。
  //
  // 反过来算（缺席即否）的话，升级一次客户端就会让所有老服务端的插件按钮
  //   在某一刻同时变灰 —— 而用户完全不知道为什么，服务端那边一个字都没变。
  t.after(async () => {
    Module._load = origLoad;
    await invoke('app:debug', 'reset');
    await invoke('app:partitions');
  });
  await invoke('app:debug', 'reset');
  await invoke('app:partitions');

  const idx = require('../src/main/index.js');
  const backend = idx._test.getBackend();

  // (a) op 在、字段不在：把 can_submit 从每一份响应里抹掉
  const origSite = backend._sitePlugins.bind(backend);
  backend._sitePlugins = () => origSite().map((p) => {
    const { can_submit: _drop, ...rest } = p;
    return rest;
  });
  try {
    const r = await invoke('app:partitions');
    const relayDemo = r.plugins.plugins.find((p) => p.name === 'relay-demo');
    assert.equal(relayDemo.siteKnown, true, '站点清单本身是拿得到的');
    assert.equal(relayDemo.canSubmit, true, '字段缺席，按"站点没说"算可以提交');
    assert.equal(relayDemo.runnable, true);
  } finally {
    backend._sitePlugins = origSite;
  }

  // (b) 整个 op 都没有
  await invoke('app:debug', 'old-daemon');
  try {
    const r = await invoke('app:partitions');
    const relayDemo = r.plugins.plugins.find((p) => p.name === 'relay-demo');
    assert.equal(relayDemo.siteKnown, false, '老守护进程连清单都报不出来');
    assert.equal(relayDemo.canSubmit, true, '无法获取站点清单，不能因此判它提交不了');
    assert.equal(relayDemo.runnable, true, '老服务端的用户一个按钮都不能少');
  } finally {
    await invoke('app:debug', 'reset');
    await invoke('app:partitions');
  }
});

test('并发上限那一格：站点报几就是几，而缺席不是「1」', async (t) => {
  // 站点给每个插件设的会话上限（`max_sessions`）—— 与 `can_submit` 同一类：
  //   它说的是站点这一侧的事实，客户端无从推导。主配置里那个全局值不在任何
  //   应答里，所以"插件没写时是多少"客户端算不出来，只能由站点解析好报下来。
  //
  // 而它同样是三态：老守护进程不报这一格时，客户端【一个字都不说】。
  //   补一个 1 的话，那会是一句编出来的政策，而用户会拿它当本站的规定。
  t.after(async () => {
    Module._load = origLoad;
    await invoke('app:debug', 'reset');
    await invoke('app:partitions');
  });
  await invoke('app:debug', 'reset');
  await invoke('app:partitions');

  const idx = require('../src/main/index.js');
  const backend = idx._test.getBackend();

  // 站点报了：假站点按 `maxActive` 报（真站点的缺省与它同值）。
  backend.maxActive = 3;
  try {
    const r = await invoke('app:partitions');
    const cs = r.plugins.plugins.find((p) => p.name === 'web-demo');
    assert.equal(cs.maxSessions, 3, '站点报几就是几');
  } finally {
    backend.maxActive = 1;
  }

  // 而某一个插件自己写了一个数：报出去的是它，别的插件不受影响。
  backend.pluginMaxSessions.set('relay-demo', 2);
  try {
    const r = await invoke('app:partitions');
    const by = Object.fromEntries(r.plugins.plugins.map((p) => [p.name, p]));
    assert.equal(by['relay-demo'].maxSessions, 2, '插件那一份写了就用它');
    assert.equal(by['web-demo'].maxSessions, 1, '没写的跟随全局');
  } finally {
    backend.pluginMaxSessions.delete('relay-demo');
  }

  // 老守护进程不报这一格：缺席 ≠ 1（三态，与上面那条 `can_submit` 同一条纪律）。
  const origSite = backend._sitePlugins.bind(backend);
  backend._sitePlugins = () => origSite().map((p) => {
    const { max_sessions: _drop, ...rest } = p;
    return rest;
  });
  try {
    const r = await invoke('app:partitions');
    const cs = r.plugins.plugins.find((p) => p.name === 'web-demo');
    assert.equal(cs.maxSessions, null,
      '站点没说就是 null —— 界面据此什么都不画，而不是补一个 1');
  } finally {
    backend._sitePlugins = origSite;
  }
});

// ── 搬家：从 ~/.slurmate/ssh/ 挪到框架给的那个数据目录 ──────────────────────

test('会话一结束就要收起 web-demo 视图，把面板还给用户', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = idx._test.getBackend();
  await ensureConnected(idx);

  // 等上一个用例的会话真的被释放（假后端要 1.6 秒，而配额是 1）
  await waitUntil(async () => !onlyFake(b)
    || ['released', 'rejected', 'expired'].includes(onlyFake(b).state), '上一个会话释放');

  // 盯窗口当前那一个视图，不去数 calls.views 的下标。
  //   数下标的话，如果中途有一次「视图被复用了、没有新建」，这个用例会以
  //   「等待超时」收场 —— 红的理由和它想验的事情毫无关系，而真正想验的那条
  //   断言（结束后视图还在不在）根本没被执行到。测试红了不等于测试对了。
  const w = idx._test.getWindow();
  await appStart(null, 'web-demo');
  await waitUntil(() => (theView(w) && !theView(w).webContents.isDestroyed()
    && /^http:\/\/127\.0\.0\.1:\d+\/$/.test(theView(w).webContents._url)
    ? theView(w) : null), '插件声明的那块界面');

  // 结束会话。用户点下按钮之后，隧道在 stop() 的最开头就停了，页面从那一刻起
  //   就是死的 —— 而状态要等下一次 status 轮询（60 秒）才可能从 releasing 变成
  //   ended。所以让开必须发生在 releasing，不能等 ended：否则用户还要盯着
  //   一块打不开的页面最多一分钟，而面板上那几个「重新开始」的按钮全被它盖着。
  //
  // 让开是"藏起来"，不是"销毁"：作业要等守护进程确认消失才算彻底结束，在那之前
  //   它可能被接回来（见 index.js 的 `keptSurfaces`）。
  await invoke('app:stop', { slot: await frontSlotOf() });
  assert.ok(theView(w), '页面还在 —— 保留到确认结束');
  assert.equal(theView(w)._visible, false,
    '会话结束后那一块页面必须让开 —— 它是原生层、覆在面板上方，'
    + '留着可见就是一块盖住面板的死页面，而面板上正是「重新开始」那几个按钮');
});

/** 提示页那一块视图（`calls.views` 里加载 overlay.html 的那个）。 */
const overlayViewOf = () =>
  calls.views.find((v) => /overlay\.html$/.test(v.webContents._url));

/** 手动触发某个 webContents 事件（桩里没有真的 Chromium 去发它）。 */
function fire(wc, ev, ...args) {
  for (const fn of (wc.handlers[ev] || [])) fn({}, ...args);
}

test('提示页跟着它那一槽走：面板、标签、页面销毁三处都让开', async () => {
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  // 手工造两块页面：这一组判据只关心窗口那几层谁在上面，不关心会话怎么起来。
  for (const slot of ['probe-a', 'probe-b']) {
    await w.showSurface({ slot, url: 'http://127.0.0.1:9/',
      partition: `persist:${slot}`, reveal: false });
  }
  w.setFront('probe-a');
  await w.showOverlay('probe-a', {
    title: '连接暂时中断', text: '隧道断开，正在重试。作业未受影响，仍在计算节点上运行。',
  });
  const ov = overlayViewOf();
  assert.ok(ov, '前置：提示页那块视图建出来了');
  assert.equal(ov._visible, true, '前置：有话要说时提示页是露着的');
  // 它占的正是插件页面那一块（`stageRect`）：上面那 30px 状态条、左右各 10px
  //   的两条栏都不归它盖。用户 2026-10-31 定的形状是"只替换插件里面的页面，
  //   面板照样能回"—— 回面板靠的就是那 30px 里那颗「面板」标签。
  assert.deepEqual(ov._bounds, { x: 10, y: 30, width: 1280 - 20, height: 860 - 30 },
    '提示页只替换插件那块页面，不许盖住状态条与两条栏');

  // 用户 2026-10-18 报的那一条：断网时回不到别的页面。提示页与会话页是同一块
  //   矩形上的两层，抬面板只藏了会话页 —— 一整块"连接暂时中断"留在原处，
  //   看起来像状态条上那颗「面板」点了没反应。
  // 直接调窗口那一层：这一条判的是"谁在上面"，不是 `app:showPanel` 那条通道。
  //   走通道的话，它会顺手推一份会话状态，而前台由那一份表决定 —— 表里还有
  //   前面用例留下的会话时，前台会被换成别人的槽。
  w.showPanel();
  assert.equal(w.panelFront, true, '前置：面板抬上来了');
  assert.equal(ov._visible, false,
    '面板抬上来时提示页必须让开，否则用户看见的还是同一句「连接暂时中断」');
  w.setFront('probe-a');
  assert.equal(ov._visible, true, '切回那一块页面，那句话还要在 —— 连接确实没回来');

  // 用户 2026-10-21 报的那一条：提示页从前会跟着前台跑，而它说的只是某一条
  //   会话的那块页面。前台换成另一条时，它必须让开。
  w.setFront('probe-b');
  assert.equal(ov._visible, false, '前台换了，这句话不属于这一块页面');

  w.setFront('probe-a');
  assert.equal(ov._visible, true);
  w.destroySurface('probe-a');
  assert.equal(ov._visible, false, '那一块页面没了，提示页没有可盖的内容');
  w.closeAllSurfaces();
});

test('网络回来时，坏掉的页面重载一次；提示页留到画面真的回来', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  await ensureConnected(idx);
  await openUpTo(idx, 1);

  const started = await appStart(null, 'web-demo');
  assert.equal(started.ok, true, `开会话失败：${JSON.stringify(started)}`);
  const slot = started.slot;
  await waitUntil(() => (w.hasSurface(slot) ? viewFor(w, slot) : null), '那块页面建出来');
  const wc = viewFor(w, slot).webContents;

  // 断网的那一段：页面自己重载了一次，失败，停在一块白屏上。
  fire(wc, 'did-fail-load', -106, 'ERR_INTERNET_DISCONNECTED',
    'http://127.0.0.1:1/', true);

  // 网络回来了（状态里那句警告已经清掉，这一条走的是状态变化那条路）。
  const before = wc.reloads || 0;
  await invoke('app:setFront', { slot });
  assert.equal(wc.reloads, before + 1, '坏掉的页面要在这一刻重载一次');
  const ov = overlayViewOf();
  assert.ok(ov, '重载期间要有提示页解释那一段空白');
  assert.equal(ov._visible, true);
  const shown = ov.webContents.handlers['send:overlay:show'].slice(-1)[0] || {};
  assert.match(shown.title || '', /正在重新打开页面/,
    '这一轮说的是"在重开"，不是"断线了" —— 两件事的出路不同');

  // 画面真的回来了：提示页在同一下收掉，而不是隧道一说通就收。
  fire(wc, 'did-start-loading');
  fire(wc, 'did-stop-loading');
  assert.equal(ov._visible, false, '页面加载完，提示页收起来');
  // 网络波动不换屏：断之前在看页面，恢复之后还在看页面（用户 2026-10-18
  //   的第二种重登录要的正是"恢复上次的页面状态"）。
  assert.equal(w.panelFront, false, '自动重连不把人从页面里拽回面板');

  // 活着的页面一次都不许碰 —— 编辑器里没保存的改动、终端里滚过的内容都在里面。
  const alive = wc.reloads || 0;
  await invoke('app:setFront', { slot });
  assert.equal(wc.reloads, alive, '页面没坏就不许重载它');

  await invoke('app:stop', { slot });
});

test('任务栏的忙碌指示只在页面真的在重载时亮，画面一回来就灭', async (t) => {
  // 用户 2026-10-27（Windows）：离开窗口之后任务栏那颗图标一直在转，提示
  //   "有活动"，而真实的动作一个都没有。它从前在"页面坏了、隧道断着"时也亮 ——
  //   而那一段可以持续到用户下次回来。2 = 不定进度（在转），-1 = 灭。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  await ensureConnected(idx);
  await openUpTo(idx, 1);

  const started = await appStart(null, 'web-demo');
  assert.equal(started.ok, true, `开会话失败：${JSON.stringify(started)}`);
  const slot = started.slot;
  await waitUntil(() => (w.hasSurface(slot) ? viewFor(w, slot) : null), '那块页面建出来');
  const wc = viewFor(w, slot).webContents;
  const last = () => calls.progress[calls.progress.length - 1];

  // ── ① 坏掉的页面正在重载：亮（那是真的在飞的一步）──
  calls.progress.length = 0;
  fire(wc, 'did-fail-load', -106, 'ERR_INTERNET_DISCONNECTED',
    'http://127.0.0.1:1/', true);
  const before = wc.reloads || 0;
  await invoke('app:setFront', { slot });
  assert.equal(wc.reloads, before + 1, '前置：这一刻确实重载了一次');
  assert.equal(last(), 2, '重载在飞时，任务栏那颗灯要亮');

  // ── ② 画面回来了：亮灭在同一刻，不等下一次状态变化 ──
  fire(wc, 'did-start-loading');
  fire(wc, 'did-stop-loading');
  assert.equal(last(), -1, '画面回来就灭 —— 否则它会一直转到下一次状态变化');

  // ── ③ 两次重载都用完、页面停在提示页上：没有动作在飞，灯不许亮 ──
  for (let i = 0; i < 2; i += 1) {
    fire(wc, 'did-fail-load', -106, 'ERR_INTERNET_DISCONNECTED',
      'http://127.0.0.1:1/', true);
    await invoke('app:setFront', { slot });
  }
  fire(wc, 'did-fail-load', -106, 'ERR_INTERNET_DISCONNECTED',
    'http://127.0.0.1:1/', true);
  await invoke('app:setFront', { slot });
  assert.equal(overlayViewOf()._visible, true, '前置：这一轮页面上挂的是提示页');
  assert.equal(last(), -1, '坏着不等于有活动：那一刻已经没有重载在飞');

  await invoke('app:stop', { slot });
});

test('页面刷新不会让任务栏闪：每一次刷新都把那颗灯灭掉', async (t) => {
  // 用户 2026-11-03（Windows）：只要页面有刷新任务栏就闪一下，而插件页面几乎
  //   时刻在刷新。那颗橙色闪烁由页面请求注意力触发，Electron 接到
  //   `flashFrame(true)` 上，只有窗口获得焦点或有人调 `flashFrame(false)` 才停。
  //   判据是"我们只许灭，不许点" —— 从不为 true，且每个落点都要有一下。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  await ensureConnected(idx);
  await openUpTo(idx, 1);

  const started = await appStart(null, 'web-demo');
  assert.equal(started.ok, true, `开会话失败：${JSON.stringify(started)}`);
  const slot = started.slot;
  await waitUntil(() => (w.hasSurface(slot) ? viewFor(w, slot) : null), '那块页面建出来');
  const wc = viewFor(w, slot).webContents;

  calls.flashes.length = 0;
  fire(wc, 'did-start-loading');
  fire(wc, 'did-stop-loading');
  fire(wc, 'did-navigate');
  fire(wc, 'did-navigate-in-page');
  fire(wc, 'page-title-updated');
  assert.equal(calls.flashes.length >= 5, true,
    '每一类刷新事件都要把灯灭一次，少一个落点就留一段闪烁');
  assert.equal(calls.flashes.some((v) => v !== false), false,
    '一次都不许把它点亮');

  // 面板页自己的加载也走同一条。
  calls.flashes.length = 0;
  fire(w.win.webContents, 'did-start-loading');
  fire(w.win.webContents, 'did-stop-loading');
  fire(w.win.webContents, 'page-title-updated');
  assert.equal(calls.flashes.length >= 3, true);
  assert.equal(calls.flashes.some((v) => v !== false), false);

  await invoke('app:stop', { slot });
});

test('窗口在后台时不闪：失焦期间按节拍灭灯，回到前台就停', async (t) => {
  // 2026-12-01 用户报的：0.39-rc1 里那颗灯还是在闪。上一次（上面那条）修的是
  //   加载、导航、换标题三个落点，而插件页面也会在自己的定时器里反复请求
  //   注意力 —— 那一步不产生任何 webContents 事件，一个落点都碰不到它。
  // 判据是循环的开与停：失焦时挂上，回到前台拆掉，窗口关掉也拆掉；挂上之后
  //   真的会按下节拍灭灯。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  // 窗口是 `whenReady()` 那条异步链里建的。单跑这一条（name-pattern）时，
  //   前面那些会先把它等出来的用例全被跳过了，所以这里得自己等。
  await waitUntil(() => idx._test.getWindow(), '窗口建出来');
  const w = idx._test.getWindow();
  const win = w.win;
  const fireWin = (ev) => { for (const fn of (win._handlers[ev] || [])) fn(); };

  win._focused = false;
  fireWin('blur');
  assert.ok(w._quietTimer, '失焦之后灭灯循环要开起来');
  const first = w._quietTimer;
  fireWin('blur');
  assert.equal(w._quietTimer, first, '再失焦一次不许叠出第二个计时器');

  // 真的会灭：等一个节拍。
  calls.flashes.length = 0;
  await new Promise((r) => setTimeout(r, 700));
  assert.ok(calls.flashes.length >= 1, '失焦期间要真的调用 flashFrame(false)');
  assert.equal(calls.flashes.some((v) => v !== false), false,
    '只许灭，一次都不许点亮');

  win._focused = true;
  fireWin('focus');
  assert.equal(w._quietTimer, null, '回到前台就停 —— 看着窗口时不该有空转');

  win._focused = false;
  fireWin('blur');
  assert.ok(w._quietTimer);
  // 关窗那一条不在这里 fire：`closed` 上还挂着 `_destroyViews()`，真执行一遍
  //   会把后面用例共享的那些视图全拆掉（第一次写这一条时就是这么红的四连）。
  //   绑定关系读源码守：那一行必须在，且清的必须是同一个 `_disarmQuietLoop`。
  const srcPath = path.join(path.dirname(fileURLToPath(import.meta.url)),
    '..', 'src', 'main', 'windows.js');
  const src = fs.readFileSync(srcPath, 'utf8');
  assert.match(src, /this\.win\.on\('closed', \(\) => this\._disarmQuietLoop\(\)\)/,
    '关窗要停掉灭灯计时器，否则窗口没了它还在跑');
  w._disarmQuietLoop();
  assert.equal(w._quietTimer, null);

  // 这一格是共享假件上的，恢复原样 —— 后面的用例不该看这一次的失焦。
  win._focused = true;
});

/** 一个够用的 DownloadItem 假件（`will-download` 那一侧）。 */
function fakeDownload(name, total) {
  return {
    name, total, received: 0, savePath: null, dialogOptions: null, handlers: {},
    setSavePath(p) { this.savePath = p; },
    setSaveDialogOptions(opts) { this.dialogOptions = opts; },
    getFilename() { return this.name; },
    getTotalBytes() { return this.total; },
    getReceivedBytes() { return this.received; },
    getSavePath() { return this.savePath; },
    on(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); },
    once(ev, fn) { this.on(ev, fn); },
    fire(ev, ...args) { for (const fn of (this.handlers[ev] || [])) fn({}, ...args); },
  };
}

test('插件页面的下载：弹保存框并预填下载目录，进度上任务栏，结果发通知', async () => {
  // 用户 2026-12-01：文件树右键下载，必须选一个二级目录；选到「文档 / 桌面 /
  //   下载」这些位置报权限不足；失败时页面上一个提示都没有，下载按钮再也
  //   点不动，只能重载窗口。
  // 那一整段是 Chromium 默认的保存对话框在管，而 Electron 这侧没有接管。
  //   现在框照弹（用户要自己挑地方），默认值预填好；成败各发一条通知，
  //   进度接到任务栏。
  const idx = require('../src/main/index.js');
  await waitUntil(() => idx._test.getWindow(), '窗口建出来');
  const w = idx._test.getWindow();
  const ses = electronStub.session.fromPartition('persist:probe-download');

  // 同一个 session 只挂一次：`_wireSurface` 对每块视图都会调到。
  w._wireDownloads(ses);
  const hooked = ses.handlers['will-download'].length;
  assert.equal(hooked, 1, '一块页面挂一次就够了');
  w._wireDownloads(ses);
  assert.equal(ses.handlers['will-download'].length, hooked,
    '同一个分区不许叠出第二份监听');

  calls.progress.length = 0;
  calls.notifications.length = 0;

  const item = fakeDownload('报告.pdf', 100);
  ses.handlers['will-download'][0]({}, item);
  assert.equal(item.savePath, null, '不许绕过对话框写死路径');
  assert.equal(item.dialogOptions.defaultPath,
    path.join(appPaths.downloads, '报告.pdf'), '默认值预填下载目录');

  // 用户在框里挑了别处：路径由对话框定，这一侧跟着它走。
  item.savePath = path.join('/elsewhere', '报告.pdf');

  // 进度：任务栏那颗进度条跟着走。
  item.received = 50;
  item.fire('updated', 'progressing');
  assert.deepEqual(calls.progress.at(-1), 0.5, '一半就是一半');

  // 完成：进度条清掉，发一条带路径的通知。
  item.fire('done', 'completed');
  assert.equal(calls.progress.at(-1), -1);
  assert.equal(calls.notifications.at(-1).title, '下载完成');
  assert.equal(calls.notifications.at(-1).body, item.savePath);

  // 默认目录里已经有同名文件时，建议名加序号，别覆盖上一次那个。
  fs.writeFileSync(item.dialogOptions.defaultPath, '');
  const item2 = fakeDownload('报告.pdf', 100);
  ses.handlers['will-download'][0]({}, item2);
  assert.equal(item2.dialogOptions.defaultPath,
    path.join(appPaths.downloads, '报告 (1).pdf'));
  // 取消：多半是用户在框里按了取消，他知道，不该再弹一条。
  const beforeCancel = calls.notifications.length;
  item2.fire('done', 'cancelled');
  assert.equal(calls.notifications.length, beforeCancel, '取消不发通知');

  // 中断：说清楚，而不是安静地卡住。
  const item3 = fakeDownload('数据.bin', 10);
  ses.handlers['will-download'][0]({}, item3);
  item3.fire('done', 'interrupted');
  assert.equal(calls.notifications.at(-1).title, '下载失败');
  assert.match(calls.notifications.at(-1).body, /重试/);

  // 文件夹下载不走普通下载，走页面的 showDirectoryPicker；那一层接在
  //   真实模式的 preload 上（见 src/preload/fsaccess.js）。这里守两行：
  //   视图装的是它，它接的是那个接口。
  const mainDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  assert.match(fs.readFileSync(path.join(mainDir, 'main', 'windows.js'), 'utf8'),
    /demo \? 'demo\.js' : 'fsaccess\.js'/,
    '真实模式的插件视图要装 fsaccess.js，否则文件夹下载仍然静默失败');
  const pre = fs.readFileSync(path.join(mainDir, 'preload', 'fsaccess.js'), 'utf8');
  assert.match(pre, /executeInMainWorld/);
  assert.match(pre, /showDirectoryPicker/);

  // 这一条不该把进度条留给后面的用例。
  w.setBusy(false);
});

test('提示页只在页面用不了时挂：页面还能用、没有页面，都不挂', async (t) => {
  // 两条用户报过的：
  //   · 2026-10-18：「未知服务」的会话被另一台电脑接管之后，整块窗口主体被
  //     「连接暂时中断」盖住 —— 而那条会话根本没有页面，面板就在底下。提示页
  //     把唯一能操作的面板涂掉了，上栏也没有「面板」那一颗（它只在有页面盖着
  //     时才画）。
  //   · 2026-10-21：心跳限流这类警告时页面照常能用，提示页却整块盖住它 ——
  //     "什么也点不了"。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  await ensureConnected(idx);
  await openUpTo(idx, 2);

  const cs = await appStart(null, 'web-demo');
  assert.equal(cs.ok, true, `开会话失败：${JSON.stringify(cs)}`);
  await waitUntil(() => (w.hasSurface(cs.slot) ? viewFor(w, cs.slot) : null),
    '那一块页面建出来');
  const csView = viewFor(w, cs.slot);
  const csCtl = idx._test.sessionAt(cs.slot).controller;

  // 页面照常能用时的那一类警告：不挂。
  csCtl.warning = '心跳被站点限流（这一秒的请求过多），仍在重试。';
  await invoke('app:setFront', { slot: cs.slot });
  assert.equal(overlayViewOf()._visible, false,
    '页面还能用时不挂提示页 —— 那几句话由状态条那一行说');

  // 页面真的打不开了：挂（正对照，否则"永远不挂"也能让上面绿）。
  fire(csView.webContents, 'did-fail-load', -106, 'ERR_INTERNET_DISCONNECTED',
    'http://127.0.0.1:1/', true);
  csCtl.warning = '隧道断开，正在重试。作业未受影响，仍在计算节点上运行。';
  await invoke('app:setFront', { slot: cs.slot });
  assert.equal(overlayViewOf()._visible, true, '前置：页面用不了时要有一页解释');

  // 没有页面的那一条（中转站那一类）：同一句话，不挂。
  const relay = await appStart(null, 'relay-demo');
  assert.equal(relay.ok, true, `开会话失败：${JSON.stringify(relay)}`);
  const relayCtl = idx._test.sessionAt(relay.slot).controller;
  await waitUntil(() => relayCtl.state === 'running', '中转站会话进入 running', 30000);
  assert.equal(w.hasSurface(relay.slot), false, '前置：这一类没有页面');
  relayCtl.warning = '隧道断开，正在重试。作业未受影响，仍在计算节点上运行。';
  await invoke('app:setFront', { slot: relay.slot });
  assert.equal(overlayViewOf()._visible, false,
    '没有页面可盖时不该挂提示页 —— 那会把唯一能操作的面板涂掉');

  await invoke('app:stop', { slot: cs.slot });
  await invoke('app:stop', { slot: relay.slot });
  await openUpTo(idx, 1);
});

test('带着提示页点【临时离开】：提示页收掉，页面留着回来接着用', async (t) => {
  // 用户 2026-10-21 实测到的那一格：断开之后第一屏在，而那句提示留在原处，
  //   从 y=30 往下铺满窗口主体 —— 连接列表在它底下，什么也点不了。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  await ensureConnected(idx);
  await openUpTo(idx, 1);

  const started = await appStart(null, 'web-demo');
  assert.equal(started.ok, true, `开会话失败：${JSON.stringify(started)}`);
  const slot = started.slot;
  await waitUntil(() => (w.hasSurface(slot) ? viewFor(w, slot) : null), '那一块页面建出来');
  const ctl = idx._test.sessionAt(slot).controller;
  // 让提示页真的露出来：一块加载失败的页面。
  fire(viewFor(w, slot).webContents, 'did-fail-load', -106, 'ERR_INTERNET_DISCONNECTED',
    'http://127.0.0.1:1/', true);
  ctl.warning = '隧道断开，正在重试。作业未受影响，仍在计算节点上运行。';
  await invoke('app:setFront', { slot });
  assert.equal(overlayViewOf()._visible, true, '前置：离开之前提示页是露着的');

  const before = viewFor(w, slot);
  const r = await invoke('app:leave');
  assert.equal(r.ok, true, `临时离开失败：${JSON.stringify(r)}`);

  // 页面不销毁：用户回来重连同一个站点时，同一块视图接着用，页面不重新加载
  //   （用户 2026-11-03）。它此刻脚下没有隧道，所以显示断线、自己重连。
  assert.equal(w.hasSurface(slot), true,
    '临时离开要把页面留着 —— 回来重连时同一个页面接着用');
  assert.equal(viewFor(w, slot), before, '而且是同一块视图对象，不是重建出来的');
  assert.equal(before._visible, false, '页面要藏起来，不能盖住回来的第一屏');
  assert.equal(w.front, null, '没有页面可看，前台是空的');
  assert.equal(overlayViewOf()._visible, false,
    '提示页必须跟着一起收，否则它盖住的就是用户要点的连接列表');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

/** 轮询等一个条件成立。失败时把最后看到的东西说出来，而不是干等超时。 */
async function waitUntil(fn, what, ms = 15000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) assert.fail(`等待「${what}」超时`);
    await new Promise((r) => setTimeout(r, 120));
  }
}

/**
 * 等一个 JSON 文件可读。`existsSync` 不够：写方可能先建出 0 字节的文件，
 *   而这里读到的是一个空串（CI 上实测过一次 `Unexpected end of JSON input`）。
 *   解析成功才算数。
 */
async function waitForJson(file, what, ms = 5000) {
  let last = null;
  await waitUntil(() => {
    try {
      last = JSON.parse(fs.readFileSync(file, 'utf8'));
      return true;
    } catch (e) {
      return false;
    }
  }, what, ms);
  return last;
}

test('声明式插件：没有一行客户端代码，照样开界面', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = idx._test.getBackend();
  await ensureConnected(idx);
  await waitUntil(async () => !onlyFake(b)
    || ['released', 'rejected', 'expired'].includes(onlyFake(b).state), '上一个会话释放');

  // 这一条测的是框架与插件的分工，也是下一阶段（站点分发声明式插件）的形状：
  //   界面由框架按 `contributes.surface` 打开，不由插件代码打开。所以一个
  //   没有 `client/index.js` 的插件也能开界面 —— 开界面本来就不需要代码。
  //
  //   没有这一条的话，「按 contributes.surface 分派」与「按插件有没有 attach 分派」
  //   在内建的两个插件上行为完全一样（两个都有 attach，而 relay-demo 的 surface 是
  //   空、两种写法都不建视图），于是那条分派线根本没有被验到。
  // 装进站点池（`<id>_<版本>/` + 记录表）并记一条台账 —— 池里每一份都过同意闸，
  //   没有台账的会以 `active: false` 进来，而这条用例要的是它能真的跑起来。
  //
  //   这一条测的是框架与插件的分工，与"它是怎么装进来的"无关 —— 装法走闸，
  //     测的东西一个字没变（往本机池里拷一棵树属于 §5.1 禁止的那件事，见下面
  //     §5.1 那条用例）。
  putSitePlugin({
    id: '01M2JKM1M1M1M1M1M1M1M1M1M1',
    name: 'jupyter',
    over: {
      displayName: 'Jupyter',
      description: '没有客户端代码的声明式插件。',
      // 一个端口都不要 → 身份里没有第三段，于是它只有一份存储，
      // 与工作区无关。那一条分支在内建的两个插件上走不到（一个要端口，
      // 另一个根本不要界面）。
      contributes: { surface: { kind: 'web', path: '/lab' }, ports: 0,
        concurrent: false },
    },
  });

  const p = idx._test.getRegistry().get('01M2JKM1M1M1M1M1M1M1M1M1M1', '1.0.0');
  assert.ok(p, '池里的插件要被扫到');
  assert.equal(p.hasClientCode, false, '前置条件：它没有客户端代码');
  assert.equal(p.attach, null, '所以也没有 attach 钩子');
  assert.deepEqual(p.contributes.surface, { kind: 'web', path: '/lab' },
    '但它声明了一块界面');

  await invoke('app:debug', 'reset');
  await invoke('app:debug', 'extra-plugin', 'jupyter');   // 假站点"也开了它"
  const conn = await testConn();
  assert.equal((await invoke('app:connect', { connectionId: conn.id })).ok, true);

  const w = idx._test.getWindow();
  const started = await appStart(null, 'jupyter');
  assert.equal(started.ok, true, `提交失败：${JSON.stringify(started.snapshot || started)}`);
  const ctl = onlyCtl(idx);
  await waitUntil(() => ctl.state === 'running' && ctl.snapshot().origin, '会话进入 running', 20000);

  // 界面开了，而且开的是声明里那个路径 —— 框架读的是 contributes，不是插件名。
  await waitUntil(() => (theView(w) && !theView(w).webContents.isDestroyed()
    && /\/lab$/.test(theView(w).webContents._url) ? theView(w) : null),
  '声明式插件的界面');
  assert.match(theView(w).webContents._url, /^http:\/\/127\.0\.0\.1:\d+\/lab$/,
    'URL = 隧道 origin + 声明里的 path');
  // 分区按插件走 —— 一个网页应用自己的状态该跟它自己走。它不要数据空间
  //   （`ports: 0`，缺省也是 0），所以身份是两段：插件 id @ 共享组。而它两个键
  //   都没写，那一段是缺省那个常量（缺省是"继承"）。
  //
  // 这条断言手写那个名字、不引 `pluginData.DEFAULT_GROUP`：它进的是磁盘
  //   目录名，改一个字就是所有人的那份数据重置一次 —— 那条契约值得在这里
  //   也钉一遍（单测里那几条钉的是"算得对不对"，这一条钉的是"真跑一条会话时
  //   落盘的确实是它"）。
  //
  // 而它真的起来了 —— 这是「一个端口都不要的插件照常起」那一格：
  //   不要数据空间不是一条残缺的配置，它是这一类插件的正常形态（没有浏览器，
  //   就没有 origin 可言）。两条断言把它钉死：没有第三段，配置里也没有为它
  //   造一份数据。
  assert.equal(ctl.snapshot().spaceId, null,
    '一个端口都不要，没有第三段（不是"分到了一个空的"）');
  //   查的是为它那一份，不是"配置里空着"：这个套件里所有用例共用一份
  //     配置目录，前面那些用例留下的数据都还在（夹具比想象中脏）—— 写成
  //     `deepEqual(spaces, [])` 的话，红的会是别人留下的那一份，而指不回这里。
  const mine = require('../src/main/config.js').loadConfig(CFG_DIR).spaces
    .filter((x) => x.pluginId === p.id);
  assert.deepEqual(mine, [],
    '而配置里不该为它多出一份数据 —— 端口是数据空间存在的理由，没有端口就没有它');
  assert.equal(w.surfacePartition(w.front),
    'persist:01M2JKM1M1M1M1M1M1M1M1M1M1@default',
    `不要数据空间的插件要用按插件的分区，实际是 ${w.surfacePartition(w.front)}`);

  // 而没有客户端代码就没有登录那一步。证据看它那个存储分区里的 cookie jar：
  //   登录成功会往里塞一个会话 cookie，没登录就一个都没有。框架不会去猜一个
  //   口令该怎么用 —— 它手里根本没有"这个插件要 POST 什么"的知识。
  const jar = partitionJars[w.surfacePartition(w.front)];
  assert.equal(jar ? jar.size : 0, 0,
    '没有客户端代码的插件不该有任何登录 —— 没人告诉过框架该拿什么去登录');

  await invoke('app:stop', { slot: await frontSlotOf() });
  await waitUntil(async () => !onlyFake(b)
    || ['released', 'rejected', 'expired'].includes(onlyFake(b).state), '会话释放', 20000);
  cleanupSiteState(idx);
});

test('中转站：起 relay-demo 会话不建视图，attach 拿到的是这条会话的连接', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await ensureConnected(idx);

  // 等上一个用例的会话真的被释放。假后端的 goodbye 要 1.6 秒才落地，而配额是 1 ——
  // 不等的话这里会拿到一句「已有 1 个活跃会话」，而那是上一个用例的会话，
  // 排查起来会以为是中转站本身的问题。
  const b = idx._test.getBackend();
  await waitUntil(async () => !onlyFake(b)
    || ['released', 'rejected', 'expired'].includes(onlyFake(b).state), '上一个会话释放');

  const conn = await testConn();
  assert.equal((await invoke('app:connect', { connectionId: conn.id })).ok, true);

  const viewsBefore = calls.views.length;
  const started = await appStart(null, 'relay-demo');
  assert.equal(started.ok, true, `提交中转站会话失败：${JSON.stringify(started.snapshot)}`);

  // 等它跑到 running，而且隧道真的在监听（假后端 200ms 登记；`origin` 与端口
  //   是两个先后落地的事实，只看 running 会偶尔读到还没绑上的那一刻）。
  let snap = null;
  const deadline = Date.now() + 20000;
  for (;;) {
    snap = await frontSnap();
    if (snap && snap.state === 'running' && snap.localPort > 0) break;
    if (Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(snap && snap.state === 'running' && snap.localPort > 0,
    `没跑到 running 或隧道还没监听：${JSON.stringify(snap)}`);
  assert.equal(snap.serviceKind, 'relay-demo');
  // 客户端发上去的是 OpenSSH 的一整行（带注释，那正是用户能分辨「哪把是哪把」
  // 的唯一依据），由服务端规范化掉注释 —— 注释里的逗号会劈开 `--export=ALL,k=v,…`，
  // 而那是服务端那边要挡的事（见 test-sessiond-logic.py 19.9）。
  assert.match(idx._test.getBackend()._relayPubkey, /^ssh-ed25519 [A-Za-z0-9+/]{68}$/,
    '公钥到了服务端要已经规范化：只有类型和 base64，注释被丢掉');
  assert.equal(snap.spaceId, null,
    '中转站不要数据空间（`contributes.ports: 0`）：数据空间是给浏览器用的'
    + '（端口 = origin = 一份浏览器存储），而中转站没有浏览器');

  // 这一条是整节的重点：没有 `contributes.surface` 的插件不该建视图。
  //   建了的话窗口主体会被一块加载不出来的页面盖住，而用户要的东西
  //   （他终端里的那条连接）一点都看不见。
  assert.equal(calls.views.length, viewsBefore,
    '中转站不需要 WebContentsView —— 用户要看的输出在他自己的终端里');

  // 假家目录里只有基座自己建的站点池；夹具只写框架给的数据目录，不往家目录里
  //   发明位置（`ctx.dataDir()` 之外的地方它一件都不碰）。
  assert.deepEqual(fs.readdirSync(path.join(fakeHome, '.slurmate')).sort(),
    ['.site-staging', 'site-plugins'], '假家目录里只该有基座自己建的那两处');
  assert.equal(fs.existsSync(path.join(fakeHome, '.ssh')), false,
    '夹具只写数据目录 —— 插件不该在家目录里另开一处');

  // 数据目录按身份算：没有实例段（`ports: 0`），只有 `<id>@<共享组>`。
  // 这条断言用的路径是从框架现算的（`getPluginDataRoot` + 身份），而插件是
  //   通过 `ctx.dataDir()` 写的 —— 两边算出来必须是同一个目录，否则"界面上说没有、
  //   插件却在写"这件事会从这里开始。
  const P = require('../src/main/plugin-data.js');
  const dataRoot = idx._test.getPluginDataRoot();
  assert.ok(dataRoot.startsWith(userData),
    '插件数据目录要落在测试的临时 userData 里 —— 绝不能读写用户真实的那一份');
  const relayPlugin = idx._test.getRegistry().list().find((p) => p.name === 'relay-demo');
  const dataDir = path.join(dataRoot, P.dataDirNameOf(P.identityOf(relayPlugin)));
  // 夹具的 `attach` 把这次拿到的连接写在这里。它是"接缝被调到了"的唯一证据：
  //   没有界面的插件不会留下别的东西。
  //   `attach` 是异步的，而 `running` 那一格先出现 —— 文件可能还差一拍才落地。
  const recordedPath = path.join(dataDir, 'attach.json');
  const recorded = await waitForJson(recordedPath, '夹具把连接记下来');
  assert.equal(recorded.user, 'demo', '插件拿到的必须是这条会话所属连接的用户名');
  assert.equal(recorded.serviceKind, 'relay-demo');

  // 收尾
  await invoke('app:stop', { slot: await frontSlotOf() });
});


// ── 未知服务的会话：接上隧道，但只解释、不动作 ──────────────────────────────
//
// 这条是"站点装了本客户端不认识的插件"在会话层的表现。它要同时成立两件看起来
// 相反的事：隧道要接起来（那是用户唯一的出路 —— 他能直接连上去看看那是什么，
// 也能结束它），而"怎么用它"一件都不能做（那个端口上跑的可能是任何东西，
// 拿口令去 POST 或者给它配主机公钥都是在声称一件我们并不知道的事）。

test('配置里认不出的 enabled 值按「跟着站点走」处理，不读成「关掉」', (t) => {
  t.after(() => { Module._load = origLoad; });
  const config = require('../src/main/config.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-cfg-'));
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({
    schema: config.SCHEMA,
    plugins: { 'relay-demo': { enabled: 'no' }, 'web-demo': { enabled: true } },
  }));
  const cfg = config.loadConfig(tmp);

  // 认不出的形状（这里是字符串 'no'）丢掉，回到"跟着站点走" ——
  //   而"跟着站点走"是 true。读成 false 的话，配置文件里一个笔误就让一个功能
  //   凭空消失，而界面上只会少一个按钮、没有任何地方解释为什么。
  assert.equal(config.pluginEnabledLocally(cfg, 'relay-demo'), true,
    '认不出的值按「跟着站点走」处理，不读成「关掉」');
  // 认得出的照旧生效
  assert.equal(config.pluginEnabledLocally(cfg, 'web-demo'), true);
  assert.equal(config.pluginEnabledLocally(cfg, '从没听过的插件'), true,
    '没表过态 = 跟着站点走');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('未知服务的会话：接上隧道、不建视图，并说清该升级客户端', async (t) => {
  t.after(async () => {
  await ensureConnected(idx);
    Module._load = origLoad;
    // 这一条不只是打扫卫生：如果 tryReattach 提前返回（正是 C10 那个变异），
    //   controller 会是 null 而隧道还活着 —— 事件循环被它撑住，
    //   整轮 `node --test` 不会结束。收尾要能覆盖"没有 controller"那种情况。
    const c = onlyCtl(idx);
    if (c) { try { await c.stop(); } catch (e) { /* 收尾失败不该改变结论 */ } }
    await invoke('app:debug', 'reset');   // 它会把假站点那两个插件恢复成开着的
  });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  const b = idx._test.getBackend();

  // 先把上一个用例可能留下的会话收干净 —— 「单一启动」是服务端强制的，
  // 带着一个在跑的会话去开新的只会拿到「已有 1 个活跃会话」。
  // 假后端的 _goodbye 只把 state 置成 released、不把对象清掉（真守护进程也是
  // 这样：终态记录会留着），所以判据是状态而不是对象在不在。
  const dead = () => !onlyFake(b)
    || ['released', 'rejected', 'expired'].includes(onlyFake(b).state);
  if (!dead()) {
    await invoke('app:stop', { slot: await frontSlotOf() });
    await waitUntil(dead, '上一个会话释放', 20000);
  }

  // 起一个正常会话 —— 认不出的那种也要接隧道，所以这里必须有一个真的在监听
  // 的端口。起完再把这个会话的 service_kind 换成客户端不认识的名字，正是
  // "别人用 CLI 提交了一个本站新插件"在客户端眼里的样子。
  const started = await appStart({ cpus: 2 }, 'web-demo');
  assert.equal(started.ok, true,
    `开会话失败：${JSON.stringify(started.sessions || started)}`);
  // 取刚起的这一条的 controller（`onlyCtl` 取的是表里第一个，而多开之后
  //   表里可能还留着别的槽的记录 —— 拿错了不会报错，只会以错误的理由变绿）。
  const ctl = idx._test.sessionAt(started.slot).controller;
  await waitUntil(() => ctl.state === 'running' && ctl.snapshot().origin,
    '会话进入 running', 20000);

  await invoke('app:debug', 'extra-plugin', 'jupyter');
  await invoke('app:partitions');
  // 假站点"装了 jupyter，而本客户端没有它" —— 拿它的 id 当作那个会话的解析键。
  const siteJup = idx._test.getBackend()._extraSitePlugins.find((p) => p.name === 'jupyter');
  assert.ok(siteJup, '前置条件：假站点要有一个客户端不认识的插件');
  const ref = `${siteJup.id}@${siteJup.version}`;

  // ── 不变量一：跑了之后改站点状态也不影响这个会话 ──
  //
  // 插件对象是在会话创建时捕获的，之后所有状态变化都用它、不再查注册表。
  // 所以就算这个会话的 service_kind 凭空变成别的，客户端也照旧按它起时那个插件
  // 渲染 —— 这正是"站点升级插件不该弄坏正在跑的会话"的落点。
  w.destroySurface(w.front);
  const viewsBefore = calls.views.length;
  onlyFake(b).service_kind = 'jupyter';
  onlyFake(b).service_plugin = ref;
  ctl.session.service_kind = 'jupyter';
  ctl.session.service_plugin = ref;
  ctl.emit('change', ctl.snapshot());
  await new Promise((r) => setTimeout(r, 300));
  // 判据必须是行为（界面还按不按那个插件渲染），不能只看 `controller.plugin`
  //   那个字段：在"捕获了但不用"的实现里那个字段照样是对的，于是断言会因为错误的
  //   理由变绿。所以强的那一条放在前面。
  assert.equal(calls.views.length, viewsBefore + 1,
    '会话跑起来之后改这些字段不该换掉它的插件 —— 框架用的仍是它起时捕获的那一个'
    + '（那个插件声明了 surface，所以界面会被重新建起来）');
  // 插件对象住在记录上（`rec.plugin`），不在 controller 上 —— 多开之后
  //   "这个 controller 属于谁"必须由表来回答，controller 自己不该认识插件。
  const recNow = idx._test.sessionAt(started.slot);
  assert.equal(recNow.plugin && recNow.plugin.name, 'web-demo', '而且攥着的确实还是它');
  w.destroySurface(w.front);

  // ── 不变量二：走客户端重启那条路时，认不出的插件要接隧道、不建视图 ──
  //
  // 这才是"站点装了新插件而客户端没跟上"在现实里的样子：会话是别人提交的，
  // 客户端是刚启动的。上一段用的 controller 隧道是现成的，那条"隧道在"的断言
  // 会因为错误的理由变绿；这一段把 controller 清掉重建，隧道必须由这条路
  // 接起来。
  const viewsNow = calls.views.length;
  // 通知走的是 webContents 的 'ui:notice' 通道（外壳把它渲染成提示条），
  // 不是 calls.notices —— 后者是别处用的记录。
  const notices = calls.windows[0].webContents.handlers['send:ui:notice'] || [];
  const before = notices.length;

  await idx._test.reattach();
  const ctl2 = onlyCtl(idx);
  assert.notEqual(ctl2, null, '接上已有会话这条路不能因为插件认不出就放弃');
  assert.equal(idx._test.sessionAt(idx._test.getSessions().keys().next().value).plugin, null,
    '认不出的插件应当明说认不出（null），不是硬塞一个');
  await waitUntil(() => ctl2.snapshot().origin, '认不出的会话也把隧道接起来', 20000);
  assert.equal(calls.views.length, viewsNow,
    '认不出的插件绝不能新建一个 WebView 去加载它 —— 那个端口上可能是任何内容');
  assert.equal(Boolean(theView(w)), false, '窗口里不该留下任何视图');

  const said = notices.slice(before).map((n) => `${n.kind}: ${n.text}`).join('\n');
  // 要害二：点名是哪个插件、并说清该怎么办。用户该升级客户端，不是找管理员 ——
  //   不说这一句，他只能去猜。
  assert.match(said, /jupyter/i, `提示里要点名是哪个插件：${said}`);
  assert.match(said, /升级客户端/, `而且要说出该怎么办：${said}`);
  // 要害三：隧道在（用户有出路）。
  assert.ok(ctl2.snapshot().origin, '隧道要接起来，否则用户连那个端口都够不着');

  await invoke('app:stop', { slot: await frontSlotOf() });
  await waitUntil(dead, '会话释放', 20000);
});

/**
 * `panel.js` 的 `renderPluginData(d)` 里读到的那些 `d.xxx`。
 *
 * 这份清单是现读出来的，不是在这里手抄一份 —— 手抄的那份会在 panel.js 新增一个
 *   `d.xxx` 时照样绿，而那正是下面那条用例要拦的形状。
 */
function fieldsReadFromPluginData() {
  const src = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'renderer', 'panel.js'),
    'utf8');
  const start = src.indexOf('function renderPluginData(d) {');
  assert.ok(start >= 0, '前提：panel.js 里还有 renderPluginData');
  // 那个函数的结尾是第 0 列的 `}`（里面每一层都缩进着）。
  const end = src.indexOf('\n}', start);
  assert.ok(end > start, '前提：找得到那个函数的结尾');
  const out = new Set();
  for (const m of src.slice(start, end).matchAll(/\bd\.([A-Za-z_$][\w$]*)/g)) out.add(m[1]);
  return out;
}

test('`app:pluginData` 的回包里带着界面要读的那几个字段', async (t) => {
  // 这一条判的是线，不是函数 —— 与 `plugin-data-audit.test.mjs` 那条并存：
  // 那条判 `audit()` 算出来的值对不对，这一条判那个值到不到得了界面。
  //
  // 为什么必须有这一条：`allUnknown` 若算出来了、却没进回包，界面读到的就是一个
  //   永远不存在的字段 —— `Boolean(undefined)` 是 `false`，于是那句提示永远不出现。
  //   而全程没有任何东西会红：算的那一半有用例（绿），丢的那一半没有。
  //   见 KNOWN-ISSUES 的 F35。
  t.after(() => { Module._load = origLoad; });
  require('../src/main/index.js');
  await new Promise((r) => setTimeout(r, 400));

  const d = await invoke('app:pluginData');
  assert.equal(d.ok, true, JSON.stringify(d));

  // `error` 只在失败回包那一支里（`d.ok === false`），成功回包不欠它。
  const onFailureOnly = new Set(['error']);
  const want = [...fieldsReadFromPluginData()].filter((f) => !onFailureOnly.has(f));
  assert.ok(want.includes('allUnknown'), '前提：界面确实在读它（否则这一条测的是其他内容）');
  for (const f of want) {
    assert.ok(f in d, `界面读 \`d.${f}\`，而回包里没有这个键 —— `
      + `界面会读到 undefined，然后安静地走另一条分支。回包的键：${Object.keys(d).join('、')}`);
  }
  // 类型也要对：`Boolean(undefined)` 与 `false` 在 `if` 里是同一件事，但在
  // 「查不了」与「没有」之间不是 —— 这一格必须是算出来的真布尔。
  assert.equal(typeof d.allUnknown, 'boolean',
    '`allUnknown` 必须是一个算出来的布尔，不是"缺了这个键"');

  // 另一半（值对不对）在 `plugin-data-audit.test.mjs` 里：那一条拿一棵摆好的
  //   假目录树去问 `audit()`，而这里问的是真磁盘。这一条只保证"送到"，不保证"送对了"。
  // 两根都查，所以 `diskChecked` 恒真 —— 它曾经在某个模式下恒假（那时分区
  //   那一根不查，见 `auditPluginData` 里那段）。
  assert.equal(d.diskChecked, true, '前提：两根都查');
});

test('删除之后的回包与 `app:pluginData` 同一个形状', async () => {
  // 界面拿这份回包重画同一块（`panel.js` 的 `dropPluginData` 最后一句就是
  // `renderPluginData(res)`），少一个字段，症状与上面那一条逐字相同。
  // 这一条是读源码（测试里那两份数据都是临时造的，走不到"真的删掉"那条回包）。
  const src = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main', 'index.js'),
    'utf8');
  for (const ch of ['app:pluginData', 'app:deletePluginData']) {
    const start = src.indexOf(`send('${ch}'`);
    assert.ok(start >= 0, `前提：index.js 里还有 ${ch}`);
    const end = src.indexOf('\n  });', start);
    assert.ok(end > start, `前提：找得到 ${ch} 那个处理器的结尾`);
    // 只看最后那个 `return {`（回包本身）—— 处理器中间还有别的 return
    // （`stale` 那一条），拿整个函数体去搜会让"写在别处、没进回包"也绿。
    const whole = src.slice(start, end);
    const body = whole.slice(whole.lastIndexOf('return {'));
    assert.ok(body.startsWith('return {'), `前提：${ch} 的最后一句是回包`);
    const want = [...fieldsReadFromPluginData()].filter((f) => f !== 'error');
    for (const f of want) {
      // `f:`/`f` 两种写法都认（`{ rows: a.rows }` 与 `{ rows }`）。
      assert.match(body, new RegExp(`\\b${f}\\b`),
        `${ch} 的回包里没有 \`${f}\` —— 界面读它，见上面那条用例`);
    }
  }
});

// ── 多开（并发层）───────────────────────────────────────────────────────────
//
// 这一组用例是唯一能验多开的地方：真集群上要造出"两个会话同时活着"极难，
//   而假后端本来就是为这种现场存在的（见 `tryReattach` 那段注释里的教训 ——
//   一条路在"唯一能测它的地方"不可达，等于没有验过）。
//   `maxActive` 就是真集群上的 `max_sessions_per_user`（站点可配，缺省 1）。

/**
 * 把假站点的上限放开到 n（真集群上等价于配置里写 `max_sessions_per_user = n`），
 * 并把上一个用例可能留下的会话收干净。
 *
 * 配额是跨用例累积的（同一个进程、同一个假站点），所以少了这一步的后果不是
 *   "这条用例红"，而是下一条红 —— 而那时排查的人看的是另一条用例。
 */
async function openUpTo(idx, n) {
  const b = idx._test.getBackend();
  b.maxActive = n;
  b.debugReap();
  // 客户端那一侧也要清：假站点把它的会话标成 released 了，而客户端手里的
  //   controller 还停在 running，而"这个槽被占了"是客户端的判据
  //   （`occupied`）。只清服务端的话，下一个用例会拿到一句"工作区被占着"，
  //   而它排查的是自己。
  for (const rec of [...idx._test.getSessions().values()]) {
    if (rec.controller) await rec.controller.abandon();
  }
  idx._test.getSessions().clear();
  // 【临时离开】会把页面留在窗口里（见 index.js 的 `keptSurfaces`）。用例结束时
  //   没接回去的那些会留到下一轮，而下一轮的 `theView(w)` 会拿到上一条用例的
  //   页面 —— 红在一个与它无关的地方。
  const w = idx._test.getWindow();
  if (w) w.closeAllSurfaces();
  await new Promise((r) => setTimeout(r, 150));
  return b;
}

/**
 * 测试后端播种的那条连接（`TEST_CONN_ID`）。
 *
 * 它由主进程在启动时播种；用例要的是"找到它"，而不是"造一条" —— 再存一条
 *   同地址的连接会与它撞上。
 */
async function testConn() {
  let b = await invoke('app:bootstrap');
  let c = (b.connections || []).find((x) => x.id === TEST_CONN_ID);
  if (!c) {
    // 某条用例把它删掉了（它现在是一条普通连接，删得掉）—— 再播一次。
    require('../src/main/index.js')._test.seedTestConnection();
    b = await invoke('app:bootstrap');
    c = (b.connections || []).find((x) => x.id === TEST_CONN_ID);
  }
  assert.ok(c, '夹具前提：测试后端应当有一条播种的连接');
  return c;
}

async function connectDemo(idx) {
  await invoke('app:debug', 'reset');
  const conn = await testConn();
  const r = await invoke('app:connect', { connectionId: conn.id });
  assert.equal(r.ok, true, `连接失败：${JSON.stringify(r)}`);
}

/**
 * 保证「连着」这件事成立 —— 不清假站点的状态。
 *
 * 为什么这一条需要每个用例自己说：启动不自动连。用例若依赖
 *   "bootstrap 已经替它连上了"这种隐含前提，症状是"改了启动序列，一堆用例以
 *   `app:start` 失败收场，而报出来的原因指不回启动序列"。
 *
 * 它与 `connectDemo` 的差别只有一处：不 reset。`connectDemo` 用来开一个
 *   干净的现场（服务端状态 + 客户端记录一起清），而这一条只补上"连上"那一步 ——
 *   对着一个已经摆好现场的用例调用它，reset 会把现场一起抹掉。
 */
async function ensureConnected(idx) {
  const b = idx._test.getBackend();
  if (b.connected) return b;
  const boot = await invoke('app:bootstrap');
  const conn = boot.connections.find((c) => c.id === boot.activeConnectionId)
            || boot.connections[0];
  assert.ok(conn, '夹具前提：连接表不会是空的（测试后端播种了夹具那条）');
  const r = await invoke('app:connect', { connectionId: conn.id });
  assert.equal(r.ok, true, `补一次连接失败：${JSON.stringify(r)}`);
  return b;
}

test('多开：一个开发会话与一个中转站会话同时活着，互不打扰', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  await openUpTo(idx, 2);
  await connectDemo(idx);

  // ── 起甲：web-demo（有界面）──
  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `甲提交失败：${JSON.stringify(a)}`);
  const ctlA = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctlA.state === 'running' && ctlA.snapshot().origin,
    '甲进入 running', 20000);
  await waitUntil(() => (viewFor(w, a.slot) && !viewFor(w, a.slot).webContents.isDestroyed()
    ? viewFor(w, a.slot) : null), '甲那块界面');
  const viewA = viewFor(w, a.slot);

  // ── 起乙：中转站（不要界面）──
  const bs = await appStart(null, 'relay-demo');
  assert.equal(bs.ok, true, `乙提交失败：${JSON.stringify(bs)}`);
  assert.notEqual(bs.slot, a.slot,
    '要工作区与不要工作区的是两个槽 —— 那条能力（IDE + 终端中转）靠它');
  const ctlB = idx._test.sessionAt(bs.slot).controller;
  await waitUntil(() => ctlB.state === 'running', '乙进入 running', 20000);

  // 判据一：两条都在跑，本地端口不同（同一个端口的两条隧道会互相抢）。
  const pA = ctlA.snapshot().localPort;
  const pB = ctlB.snapshot().localPort;
  assert.ok(pA && pB, `两条都该有本地端口：${pA} / ${pB}`);
  assert.notEqual(pA, pB, '两个隧道的本地端口必须不同');

  // 判据二（本阶段最贵的一处）：甲那块页面没有被乙收掉。
  //    若 `_renderSession` 里那句 `win.hideSurface()` 收的是"窗口里那唯一一块"，
  //    起中转站（以及它每次心跳）就会把用户的编辑器页面销毁掉，而日志里一个字都没有。
  assert.equal(w.hasSurface(a.slot), true, '甲那块界面必须还在');
  assert.equal(viewFor(w, a.slot), viewA, '而且是同一块视图对象，不是重建出来的');
  assert.equal(w.hasSurface(bs.slot), false, '中转站不该有界面');

  // 判据三：两条都在 `app:states` 里（不是"最后动过的那一条"）。
  const st = await invoke('app:states');
  assert.equal(st.sessions.length, 2, `界面上应当看得见两条：${JSON.stringify(st.sessions)}`);
  assert.ok(st.sessions.every((x) => x.live), '两条都该是"活着"的');
  assert.ok(st.sessions.every((x) => x.service), '每条都要报得出是哪个插件');

  // 判据四：结束甲，乙完全不受影响。
  await invoke('app:stop', { slot: a.slot });
  assert.equal(ctlB.state, 'running', '结束甲不该动到乙');
  assert.equal(idx._test.getSessions().has(bs.slot), true);
  // 记录留着（界面要显示"已结束"那一屏），只是它不再占着那个槽 ——
  //   判据是 `occupied`（与 index.js 同一个口径），不是"记录还在不在"。
  assert.ok(idx._test.getSessions().get(a.slot), '甲那条记录该留着（界面要显示"已结束"）');
  assert.equal(occupiedOf(idx, a.slot), false, '甲那个槽要能被下一轮用起来');
  // 结束是一个过程：releasing 时页面留着（作业还没确认消失），ended 之后才销毁。
  await waitUntil(() => !w.hasSurface(a.slot),
    '甲那块界面在确认结束之后要收掉', 20000);

  await invoke('app:stop', { slot: bs.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '两条都释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('面板被插件页面盖住之后，三条路都要能把它抬回来', async (t) => {
  // 这一条守的是那颗「调试」标签的意义（2026-10-11 加）：会话那块页面是原生
  //   视图，从 y=30 往下盖住整个窗口主体 —— 面板上任何属于自己的按钮（包括那些
  //   调试开关）那时一个都够不着。而"抬回来"有三条路，一条都不许少。
  //
  //   ②③ 两条各自堵的是一格不同的缝，而它们常常被当成同一件事：
  //     · ② 前台换了个槽名（旧记录被 `reapSessions` 收掉，新的那条落在别的槽上）；
  //     · ③ 同一个槽被下一轮复用 —— 那时前台从头到尾都是同一个槽名，②判不出来。
  //   少了③的症状正是"我点了开始会话，什么都没出来"（单开的人碰到的都是这一格）。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  const b = await openUpTo(idx, 3);
  await connectDemo(idx);

  // ── 甲：一条有页面的会话 ──
  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `甲提交失败：${JSON.stringify(a)}`);
  const ctlA = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctlA.state === 'running' && ctlA.snapshot().origin, '甲进入 running', 30000);
  const viewA = await waitUntil(() => viewFor(w, a.slot) || null, '甲那块界面');
  assert.equal(viewA._visible, true, '前置：那块页面本来就盖在面板上面');
  assert.equal(w.panelFront, false, '前置：面板本来不在前面');
  assert.equal(w.front, a.slot, '前置：它就是前台');

  // ── 抬面板：那颗「调试」标签走的就是这一条 ──
  assert.equal((await invoke('app:showPanel')).ok, true);
  assert.equal(w.panelFront, true);
  assert.equal(viewA._visible, false, '面板要露出来 —— 那一块原生视图整块让开');
  assert.equal(viewFor(w, a.slot), viewA, '而它是藏起来，不是拆掉');
  assert.equal(viewA.webContents.isDestroyed(), false,
    '页面没有被销毁：抬回来之后切回去还是同一个页面（编辑器里那些没保存的'
    + '改动还在）。若销毁重建表现是"我的数据不见了"，而日志里一个字都没有');

  // ── 路①：点某条会话的标签 ──
  await invoke('app:setFront', { slot: a.slot });
  assert.equal(viewA._visible, true, '路①：点了会话标签，页面要回来');
  assert.equal(w.panelFront, false);

  // ── 路③：同一个槽被下一轮复用（前台一个字都没变）──
  //   结束甲之后，前台仍然指着它那个槽（记录留着，界面要显示"已结束"）—— 然后再
  //   起同一个插件、同一份数据，槽名与前台都是同一个。
  await invoke('app:stop', { slot: a.slot });
  await waitUntil(() => !occupiedOf(idx, a.slot), '甲那个槽松开', 20000);
  // 假站点那边也要真的放开这个名额（`releasing` 仍然占着位置，1.6 秒后才释放）。
  //   不等它的话，后面第 4 次提交会撞上「已经有 3 个会话占着位置」，而这一条
  //   断言的却是界面上那块页面 —— 两件事无关，失败信息却指不到这里。
  b.debugReap();
  // 界面那一份 `front` 仍旧是那个槽（记录留着，界面要显示「已结束」）；窗口里
  //   那一块页面是藏着的（`_front` 为 null，见 windows.js 的 `hideSurface`）。
  //   路③ 说的是"下一轮复用同一个槽时面板必须让开"，判据是槽名没变。
  const statesOf = () => (calls.windows[0].webContents.handlers['send:session:states'] || []);
  const lastStates = statesOf().slice(-1)[0] || {};
  assert.equal(lastStates.front, a.slot,
    '前置：界面那份前台仍旧是那个槽（记录留着，界面要显示"已结束"）');
  // 用户又点了一次那颗「调试」（面板本来就露着 —— 那条会话已经没了），这一步只是
  //   把标志重新立起来。而这正是③要守的现场：前台一个字没变，而页面是新的一块。
  await invoke('app:showPanel');
  assert.equal(w.panelFront, true, '前置：标志立着，而那个槽上此刻没有页面');

  const a3 = await appStart(null, 'web-demo');
  assert.equal(a3.ok, true, `甲′提交失败：${JSON.stringify(a3)}`);
  assert.equal(a3.slot, a.slot,
    '前置：同一个插件 + 同一份数据，同一个槽（这条用例的整个意义就在这里）');
  const ctlA3 = idx._test.sessionAt(a3.slot).controller;
  await waitUntil(() => ctlA3.state === 'running' && ctlA3.snapshot().origin, '甲′进入 running', 30000);
  const viewA3 = await waitUntil(() => viewFor(w, a3.slot) || null, '甲′那块界面');
  assert.equal(w.panelFront, false,
    '路③：这一块页面刚建出来，而前台一个字都没变 —— 面板必须让开。'
    + '少了这一格的症状就是"我点了开始会话，什么都没出来"');
  assert.equal(viewA3._visible, true, '页面要自己上来');

  // ── 路②：前台换了（那条会话结束之后，新的一条落在别的槽上）──
  await invoke('app:showPanel');
  assert.equal(w.panelFront, true);
  await invoke('app:stop', { slot: a3.slot });
  await waitUntil(() => !occupiedOf(idx, a3.slot), '甲′那个槽松开', 20000);
  b.debugReap();
  const b2 = await appStart(null, 'relay-demo');          // 另一个插件，另一个槽
  assert.equal(b2.ok, true, `乙提交失败：${JSON.stringify(b2)}`);
  assert.notEqual(b2.slot, a.slot, '前置：它落在另一个槽上');
  // 界面那份 `front` 换到乙的槽上（窗口里那一块是 relay，没有页面）。
  await waitUntil(() => {
    const st = (calls.windows[0].webContents.handlers['send:session:states'] || [])
      .slice(-1)[0] || {};
    return st.front === b2.slot;
  }, '界面前台换到乙那个槽上', 20000);
  // 乙是 relay，没有页面 —— 窗口这一层没有可见的会话页面，而甲′那块必须让开。
  //   `panelFront` 在"没有页面可盖"时没有意义，不再拿它当判据。
  await waitUntil(() => w.front !== a3.slot, '前台不再指着甲′那个槽', 20000);
  assert.equal(viewA3._visible, false, '路②：前台换了，旧那块页面要让开');

  // ── 反过来：起一条后台会话时，面板不许被顶掉 ──
  //   判据是"这一块是不是前台"（见 windows.js 的 `showSurface`）。少了这一半的话，
  //   用户站在调试那一屏上起第二条会话，冒出来的是第一条那个旧页面。
  await invoke('app:stop', { slot: b2.slot });
  await waitUntil(() => !occupiedOf(idx, b2.slot), '乙那个槽松开', 20000);
  b.debugReap();
  const c1Before = noticesOf().length;
  const c1 = await appStart(null, 'web-demo');
  assert.equal(c1.ok, true, `丙提交失败：${JSON.stringify(c1)}　通知：`
    + noticesOf().slice(c1Before).map((n) => n.text).join(' | '));
  const ctlC1 = idx._test.sessionAt(c1.slot).controller;
  await waitUntil(() => ctlC1.state === 'running' && ctlC1.snapshot().origin, '丙进入 running', 30000);
  await waitUntil(() => w.front === c1.slot, '前台是丙', 20000);
  await invoke('app:showPanel');
  assert.equal(w.panelFront, true);
  const c2 = await appStart(null, 'web-demo');   // 同一个插件开第二份 = 临时副本
  assert.equal(c2.ok, true, `丁提交失败：${JSON.stringify(c2)}`);
  assert.notEqual(c2.slot, c1.slot, '两份数据，两个槽');
  const ctlC2 = idx._test.sessionAt(c2.slot).controller;
  await waitUntil(() => ctlC2.state === 'running' && ctlC2.snapshot().origin, '丁进入 running', 30000);
  const backView = await waitUntil(() => viewFor(w, c2.slot) || null, '丁那块界面');
  assert.equal(w.front, c1.slot, '前置：前台没有换（用户没有点过任何标签）');
  assert.equal(w.panelFront, true,
    '后台那条起来了不该把面板顶掉 —— 用户还在调试那一屏上');
  assert.equal(backView._visible, false,
    '而后台那一条的页面不许自己顶上来（那会让用户以为"我起的是它吗"）');

  // 收尾：两条都结束，把现场还给后面的用例
  await invoke('app:stop', { slot: c1.slot });
  await invoke('app:stop', { slot: c2.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '两条都释放', 30000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('同一个槽不许两条：拒绝，而且说得出是哪一个挡住了', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  await openUpTo(idx, 2);
  await connectDemo(idx);

  // 这条用例用的是合成插件，理由必须写下来：它要的是
  //    「要工作区、但不能多开」这一格 —— 而那正是"认领"与"槽闸"唯一分得开
  //    的地方。
  //    · 拿 web-demo 来测会测到一句不再成立的话：它今天是
  //      `concurrent: true`，于是第二个会话会正常起来（见下一条用例），
  //      而这条用例断言的是"必须在提交之前被拒"。
  //    · 拿 relay-demo 来测则相反 —— 它不要工作区，`spaceId` 在 `claimSpace`
  //      之前就已经是 null，于是认领那一步根本走不到：去掉认领这条用例照样
  //      绿，那半边就是装饰。
  //    它不需要假站点认识它：被拒发生在提交之前，这个插件到不了后端。
  //    两条会话用同一个插件：槽是按那一份数据分的，而两个不同的插件
  //      天然是两份数据（各拿各的槽）—— 那是这次重做故意放开的，见下一条用例。
  //      拿两个插件来测这一条，测到的会是"它放行了"，而那正是它该做的事。
  const id = mintId();
  putSitePlugin({
    id, name: 'single-slot',
    over: {
      contributes: {
        ports: 1, concurrent: false, surface: { kind: 'web', path: '/' },
      },
    },
  });
  // 而它要让假站点认识：这一次它真的会提交上去（从前一次都不提交，
  //   所以那句"它不需要假站点认识它"当时成立、现在不成立了）。
  idx._test.getBackend().debugAddSitePlugin('single-slot');

  const a = await appStart(null, 'single-slot');
  assert.equal(a.ok, true, `甲没起来：${JSON.stringify(a.sessions)}`);
  const ctlA = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctlA.state === 'running', '甲进入 running', 30000);
  const sidA = ctlA.sessionId;
  const viewA = viewFor(w, a.slot);

  // 再起一条同一个槽的（同一个插件、同一个工作区，同一份数据）—— 必须被
  // 客户端拦住，而不是提交到服务端之后才拿到一句 quota_active。理由：一份数据 =
  // 一个本地端口 = 一份浏览器存储，同一份数据上的第二条会把第一条的端口与存储当场抢掉。
  const b2 = await appStart(null, 'single-slot');
  assert.equal(b2.ok, false, '同一个槽的第二个会话必须在提交之前就被拒');
  assert.equal(ctlA.state, 'running', '甲必须一动不动');
  assert.equal(ctlA.sessionId, sidA, '甲连会话号都不该变');
  assert.equal(viewFor(w, a.slot), viewA, '甲那块视图一个字都不该动');
  // 说得出是哪一个挡住了（这才是这条提示存在的理由）—— 而不是一句
  //   「会话已在进行中」。名字取的是挡着的那一条的插件。
  const said = noticesOf().filter((n) => n.kind === 'error').map((n) => n.text);
  const last = said[said.length - 1] || '';
  assert.match(last, /single-slot/, `提示里要点名是哪一个挡着：${last}`);
  assert.match(last, /那一份数据/, `而且要说清占的是那一份数据：${last}`);
  // 而不能走到提交：那说明被拒的时机错了（服务端只会回一句 quota_active，
  //   而那时第二条已经占住了那一份数据的端口与存储）。
  assert.equal(idx._test.getBackend()._occupying().length, 1,
    '必须在提交之前就拒掉 —— 后端不该多出一条会话');

  await invoke('app:stop', { slot: a.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('同一个工作区里，两个不同的要数据空间的插件可以同时活着', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 3);
  await connectDemo(idx);

  // 这条是这次重做的中心收益，而它从前做不到：槽名里带的是工作区 id，
  //    于是"同一个工作区的第二条会话"一律被拒 —— 哪怕它是另一个插件。
  //    而那条拒绝自己写的理由两半都不成立：端口有 `excludedPortsFor` 排开，
  //    分区名里本来就带着插件 id（`<插件 id>@<共享组>@<数据 id>`）。
  //
  //    现在槽是按那一份数据分的，而数据是按插件分的：两个插件天然两份数据。
  //      下面的断言就钉这件事：两个槽、两个端口、两个分区，而两条都活着。
  const id = mintId();
  putSitePlugin({
    id, name: 'second-space',
    over: {
      contributes: {
        ports: 1, concurrent: false, surface: { kind: 'web', path: '/second' },
      },
    },
  });
  idx._test.getBackend().debugAddSitePlugin('second-space');

  const a = await startRunning(idx, 'web-demo');
  const b = await startRunning(idx, 'second-space');

  // 判据一：两个槽。同一个工作区、同一个连接，而它们不是同一条会话。
  assert.notEqual(b.slot, a.slot, '两个插件两份数据，两个槽，可以同时活着');

  // 判据二：两份数据（第三段不是一个），而它们落在同一个工作区里
  //   —— 那正是"数据与工作区是两层"的直接体现。
  const cfg = idx._test.getCfg();
  const conn = cfg.connections.find((c) => c.id === cfg.activeConnectionId) || cfg.connections[0];
  const wsr = cfg.workspaces.find((l) => l.id === conn.workspaceId);
  const sidA = wsr.refs[idx._test.getRegistry().list().find((p) => p.name === 'web-demo').id];
  const sidB = wsr.refs[id];
  assert.ok(sidA && sidB, `夹具前提：两个插件在这个工作区里各有一份数据：${JSON.stringify(wsr.refs)}`);
  assert.notEqual(sidA, sidB, '两个插件各有各的一份 —— 不是共用一份');
  assert.equal(a.ctl.spaceId, sidA);
  assert.equal(b.ctl.spaceId, sidB);

  // 判据三：两个本地端口。一份数据一个端口（端口 = origin = 一份浏览器存储），
  //   共用端口就等于两份浏览器的数据落在同一份存储里。
  const pA = a.ctl.snapshot().localPort;
  const pB = b.ctl.snapshot().localPort;
  assert.ok(pA && pB, `两条都该有本地端口：${pA} / ${pB}`);
  assert.notEqual(pA, pB, '两条隧道的本地端口必须不同');

  // 判据四：两个存储分区，而且分区名里能看出是两个插件。
  const w = idx._test.getWindow();
  const partA = w.surfacePartition(a.slot);
  const partB = w.surfacePartition(b.slot);
  assert.notEqual(partA, partB, '两份必须是两个存储分区');
  assert.notEqual(partA.split('@')[0], partB.split('@')[0], '头一段是插件 id，必须不同');

  // 判据五：结束其中一个，另一个完全不受影响（两条各有各的记录）。
  await invoke('app:stop', { slot: a.slot });
  assert.equal(b.ctl.state, 'running', '结束甲不该动到乙');
  assert.equal(w.hasSurface(b.slot), true, '乙那块界面必须还在');

  await invoke('app:stop', { slot: b.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '两条都释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

// ── 阶段 7：第二份从哪来（认领 + 临时实例）──────────────────────────────────
//
// 这一组用例的共同前提：同一个插件（web-demo）要能同时开两份，所以
// `openUpTo(idx, 2)` 是配额，`connectDemo` 给出那条连接 —— 而第一份认领它。

/**
 * 提交一条会话 —— 首选端口被占着时，按用户会按的那一下答。
 *
 * 为什么夹具要替用户答一下：这一版起，首选端口被别的程序占着时不再静默顺移，
 *    而是先问一句「启动 / 记住并启动 / 取消」（见 `index.js` 的 `startSession`）。而
 *    这台开发机上 18080 就是被占着的 —— 那是这台机器的别的东西（不是我们的
 *    会话、也不在任何配置里，探测只能看见"占着"）。于是那个端口上的每一条"起会话"
 *    用例都会撞上那一问，而它与那条用例要验的事情毫无关系。
 * 这一层把那一问答掉，用的就是界面上那颗「启动」发出去的
 *    `portChoice:'shift'`，与用户在真机上会做的事逐字相同。
 * 而「记住并启动」那一条不走这一层：它要验的正是"配置真的被改了"，
 *      所以那几条用例直接调 IPC（见下面那一条）。
 *
 * 判据是主进程回的那一格（`code === 'port_conflict'`），不是"这台机器是不是
 *   开发机"：在 18080 空着的机器上（CI）它一次都不会触发，重发的路径也走不到。
 *
 * 那一问本身由两条专门用例看着（〈首选端口被占住：先问…〉与〈临时副本那一份：
 *    端口被占不问…〉）—— 它们直接调 `invoke('app:start')`，一个字节都不经过这里。
 * 这一层替用户答的是"起得起来吗"那一路，挡不住"它还问不问"那一路。
 */
async function appStart(resources, serviceKind) {
  const r = await invoke('app:start', resources, serviceKind);
  if (r && r.code === 'port_conflict') {
    return invoke('app:start', resources, serviceKind, 'shift');
  }
  return r;
}

/** 起一条会话并等它真的跑起来。返回 `{slot, ctl}`。 */
async function startRunning(idx, name, ms = 30000) {
  const r = await appStart(null, name);
  assert.equal(r.ok, true, `${name} 没起来：${JSON.stringify(r.sessions)}`);
  const ctl = idx._test.sessionAt(r.slot).controller;
  await waitUntil(() => ctl.state === 'running', `${name} 进入 running`, ms);
  return { slot: r.slot, ctl };
}

/** 某一份数据在磁盘上的目录名（两个根同名，见 plugin-data.js）。 */
function diskNameOf(idx, pluginName, spaceId) {
  const P = require('../src/main/plugin-data.js');
  const plugin = idx._test.getRegistry().list().find((p) => p.name === pluginName);
  assert.ok(plugin, `夹具前提：注册表里应当有 ${pluginName}`);
  // 不要工作区的插件没有第三段（relay-demo 那份就只有一个 `<id>@<共享组>`）——
  //   那时不传 `spaceId` 正是对的，传了反而会把一个不存在的身份算出来。
  if (!spaceId) return P.dataDirNameOf(P.identityOf(plugin));
  const space = idx._test.getCfg().spaces.find((x) => x.id === spaceId)
    || idx._test.getTempSpaces().get(spaceId);
  assert.ok(space, `夹具前提：${spaceId} 应当是一份真的数据`);
  return P.dataDirNameOf(P.identityOf(plugin, space));
}

/** 活跃连接那个工作区里，某个插件那一份数据（引用表指着的那一份）。 */
function refSpaceOf(idx, pluginName) {
  const cfg = idx._test.getCfg();
  const conn = cfg.connections.find((c) => c.id === cfg.activeConnectionId) || cfg.connections[0];
  const wsr = cfg.workspaces.find((l) => l.id === (conn || {}).workspaceId);
  const plugin = idx._test.getRegistry().list().find((p) => p.name === pluginName);
  assert.ok(wsr && plugin, `夹具前提：应当有一条连接与一个 ${pluginName}`);
  const id = (wsr.refs || {})[plugin.id];
  assert.ok(id, `夹具前提：${pluginName} 在那个工作区里应当有一份数据`);
  return cfg.spaces.find((x) => x.id === id);
}

/** 一份数据（持久的或临时的）的首选端口。 */
function spacePort(idx, spaceId) {
  const t = idx._test.getTempSpaces().get(spaceId);
  if (t) return t.ports[0];
  const s = idx._test.getCfg().spaces.find((x) => x.id === spaceId);
  return s ? s.ports[0] : null;
}

test('同一个插件开两份：第二份是临时实例（另一个端口、另一份分区）', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const config = require('../src/main/config.js');
  const P = require('../src/main/plugin-data.js');
  const w = idx._test.getWindow();
  await openUpTo(idx, 3);
  await connectDemo(idx);

  const a = await startRunning(idx, 'web-demo');
  const idA = a.ctl.spaceId;
  const partA = w.surfacePartition(a.slot);
  const cfg = idx._test.getCfg();
  const refSpace = refSpaceOf(idx, 'web-demo');

  // 判据一：第一份仍然是持久的，一个字都没变。它认领的就是引用表指着的那一份
  //   （与这个机制存在之前逐字相同），分区名也就是那一份算出来的那一个。
  assert.equal(idA, refSpace.id, '第一份认领的是连接那个工作区里这个插件的那一份');
  assert.equal(partA, P.partitionOf(P.identityOf(
    idx._test.getRegistry().list().find((p) => p.name === 'web-demo'), refSpace)),
  '第一份的分区名与从前逐字相同');

  const b = await startRunning(idx, 'web-demo');
  const idB = b.ctl.spaceId;

  // 判据二：两份落在两个槽、两个实例键上 —— 而第二份那个键
  //   不在配置里（它只活在内存里，这就是"临时"的全部含义）。
  assert.notEqual(b.slot, a.slot, '两份必须是两个槽（同一个槽就是同一个端口）');
  assert.notEqual(idB, idA, '两份的实例键必须不同');
  assert.equal(config.findSpace(cfg, idB), null, '第二份那份数据不在配置里');
  assert.equal(idx._test.getTempSpaces().has(idB), true, '它在内存那张表里');
  assert.equal(idx._test.getTempSpaces().size, 1, '而只有它一个是临时的');

  // 判据三：另一个端口、另一份浏览器存储（新 origin，localStorage 天然
  //   是空的，这正是"临时副本"在浏览器那一侧的样子）。
  const temp = idx._test.getTempSpaces().get(idB);
  assert.notEqual(temp.ports[0], spacePort(idx, idA), '端口不能是持有者那个');
  for (const sp of cfg.spaces) {
    assert.equal(sp.ports.includes(temp.ports[0]), false,
      `也不能撞上配置里任何一份数据的端口（${sp.id}）`);
  }
  const partB = w.surfacePartition(b.slot);
  assert.notEqual(partB, partA, '两份必须是两个存储分区');
  assert.equal(partB, P.partitionOf(P.identityOf(
    idx._test.getRegistry().list().find((p) => p.name === 'web-demo'), temp)));
  assert.equal(refSpace.id === idB, false, '而第二份不属于任何工作区');

  // 判据四：界面上两条都看得见，而只有第二份带 `temporary`（那个标记是
  //   常驻提示唯一的数据来源，见 sessionViews）。
  const st = await invoke('app:states');
  const vA = st.sessions.find((x) => x.slot === a.slot);
  const vB = st.sessions.find((x) => x.slot === b.slot);
  assert.equal(vA.temporary, false, '持有者不是临时的');
  assert.equal(vB.temporary, true, '第二份是');

  // 判据五：实际监听端口必须分开，而首选端口必须来自它自己那个工作区。
  //
  //   为什么不是简单的一句"不许有顺移警报"：`assignSpacePorts` 是确定性的、
  //     不探测 OS —— 所以一台机器上只要有个无关进程占着 18080，会话就会顺移，
  //     而那是设计好的行为（顺移只影响这一次会话），不是故障。在那种机器上
  //     "不许有警报"会假红（本机就是这种情况）。真正要钉的是首选端口从哪来：
  //     临时那一份必须用它自己那个端口，而不是回落到 `SPACE_PORT_BASE`
  //     （18080 = 持有者那个端口）—— 那正是"每一次开局都推一条假警报 + 同一份配置
  //     在不同启动顺序下得到不同 origin"那条路。
  const wantOf = (ctl) => {
    const m = /首选端口 (\d+)/.exec(ctl.snapshot().warning || '');
    return m ? Number(m[1]) : null;
  };
  // 必须到三条会话才守得住上面那条"没有回落"。回落值是
  //    `SPACE_PORT_BASE`（18080），而至多一条会话能真的绑上 18080 ——
  //    两份临时的里有回落时，必然有一条要顺移（或者被排除集跳过），而那一步的
  //    警报里报的会是 18080，与它自己那个端口对不上，于是这条断言当场红。
  //    只查两条的话，回落值恰好等于某一份临时数据自己的端口时什么都看不出来——
  //    而那不是假想：夹具里配置的端口是跨用例累积的，新算出来的临时端口
  //    真的会回到 18080（变异验证抓到过这一格）。
  //
  //    顺带把"两份临时的绝不能拿到同一个首选端口"也钉住（`usedSpacePortsAll`
  //    漏掉一个来源时唯一的可观测后果：前两条恰好一个 18080 一个 18081，看不出来；
  //    第三条才会与第二条撞上）。
  const c3 = await startRunning(idx, 'web-demo');
  const xs = [[a.ctl, idA], [b.ctl, idB], [c3.ctl, c3.ctl.spaceId]];
  assert.equal(new Set(xs.map(([, id]) => id)).size, 3,
    `三条三个实例键：${JSON.stringify(xs.map(([, id]) => id))}`);
  const ports3 = xs.map(([c]) => c.snapshot().localPort);
  assert.equal(new Set(ports3).size, 3, `三条三个本地端口：${JSON.stringify(ports3)}`);
  for (const [ctl, id] of xs) {
    const want = wantOf(ctl);
    // 没顺移就是最干净的形态；顺移了的话，报出来的"首选端口"必须是它自己那个工作区
    // 的端口（回落的话这里会是 18080）。
    if (want !== null) {
      assert.equal(want, spacePort(idx, id),
        `顺移警报里的首选端口必须是它自己那一份的（${id}）。警报：${ctl.snapshot().warning}`);
    }
  }
  const tempPorts = [...idx._test.getTempSpaces().values()].map((t) => t.ports[0]);
  assert.equal(new Set(tempPorts).size, 2, `两份临时数据两个首选端口：${JSON.stringify(tempPorts)}`);

  await invoke('app:stop', { slot: a.slot });
  await invoke('app:stop', { slot: b.slot });
  await invoke('app:stop', { slot: c3.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('临时实例的插件数据目录是持有者那一份的快照', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);

  // 先在持有者那个身份下放一份"用户攒出来的数据"。
  const { dir: baseDir, space } = makePluginDataDir(idx, 'web-demo');
  fs.writeFileSync(path.join(baseDir, 'settings.json'), '{"theme":"dark"}');
  fs.mkdirSync(path.join(baseDir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(baseDir, 'nested', 'deep.txt'), 'deep');

  const a = await startRunning(idx, 'web-demo');
  assert.equal(a.ctl.spaceId, space.id, '夹具前提：第一份认领的就是引用表指着的那一份');
  const b = await startRunning(idx, 'web-demo');

  // 起点是持有者那一份（整个目录，含嵌套），而且是开局就有的 ——
  //   不是"插件第一次写的时候才去拿"。少了这一步，第二份看到的是一间空屋子，
  //   而用户会以为自己的设置丢了。
  const tempDir = path.join(idx._test.getPluginDataRoot(), diskNameOf(idx, 'web-demo', b.ctl.spaceId));
  assert.equal(fs.readFileSync(path.join(tempDir, 'settings.json'), 'utf8'),
    '{"theme":"dark"}', '临时实例开局就该看见持有者那份的内容');
  assert.equal(fs.readFileSync(path.join(tempDir, 'nested', 'deep.txt'), 'utf8'), 'deep',
    '嵌套目录也要跟着走（`recursive`）');

  // 两份是两份：在临时那一份里改一个字节，持有者那一份一个字都不能动。
  //   （拷贝而不是共享 —— 共享的话两边会互相踩，而症状是"我改了它，它自己变回去了"。）
  fs.writeFileSync(path.join(tempDir, 'settings.json'), '{"theme":"light"}');
  assert.equal(fs.readFileSync(path.join(baseDir, 'settings.json'), 'utf8'),
    '{"theme":"dark"}', '临时那一份是副本，不是同一个目录');

  await invoke('app:stop', { slot: a.slot });
  await invoke('app:stop', { slot: b.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('持有者结束之后，还开着的那一份不接任；下一个新开的才认领', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const cfg = () => idx._test.getCfg();
  await openUpTo(idx, 2);
  await connectDemo(idx);

  // 持有者名下有"用户攒出来的数据"——它必须活过这一次会话（那个工作区是持久的，
  //   下一次开会话还要用它）。这条断言同时守着 `releaseEphemeral` 那两个前提里的
  //   后一个：只回收临时实例（把 `Map.delete` 那道守卫去掉，它就会连持久的
  //   那份一起清掉 —— 而症状是"关掉一个会话，另一个的编辑器设置没了"）。
  const { dir: baseDir } = makePluginDataDir(idx, 'web-demo');

  const a = await startRunning(idx, 'web-demo');
  const refSpace = refSpaceOf(idx, 'web-demo');
  assert.equal(a.ctl.spaceId, refSpace.id, '夹具前提：甲是持有者');
  assert.equal(fs.existsSync(path.join(baseDir, 'marker')), true, '夹具前提：那份数据在');

  const b = await startRunning(idx, 'web-demo');
  const idB = b.ctl.spaceId;
  assert.equal(idx._test.getTempSpaces().has(idB), true, '夹具前提：乙是临时实例');

  // 持有者结束。乙一个字都不许变：它手里攥着的那个数据 id 就是它的分区、它的
  //   数据目录、外面那个 origin —— 把"持有者"这个身份挪到一个正在跑的会话头上，
  //   等于在运行时迁移一份被活进程持有的存储（做不到；硬做的症状是页面忽然空掉）。
  const sidA = a.ctl.sessionId;
  await invoke('app:stop', { slot: a.slot });
  await waitUntil(() => occupiedOf(idx, a.slot) === false, '甲真的结束', 20000);
  // 还要等服务端也真的释放它：客户端那一侧进入终态是立刻的，而假后端
  //   照真实守护进程的样子延迟才把它移出「占着位置」那一档（`_goodbye` 里那个
  //   定时器，最多 2 秒）。不等的话，下面那条新开的会话会撞上配额，拿回一句
  //   "已经有 N 个会话占着位置"，而失败信息看着像"多开坏了"。
  await waitUntil(() => !idx._test.getBackend()._occupying()
    .some((x) => x.session_id === sidA), '甲在服务端也真的释放了', 20000);
  assert.equal(b.ctl.spaceId, idB, '乙没有接任 —— 它的实例键一个字都不该变');
  assert.equal(idx._test.getTempSpaces().has(idB), true, '乙仍然是临时的');
  assert.equal(b.ctl.state, 'running', '而且它还在跑');
  assert.equal(fs.existsSync(path.join(baseDir, 'marker')), true,
    '持有者那份数据必须原样在 —— 回收只该回收临时那一份');

  // 而下一个新开的会话认领持有者那一份 —— 认领只在开局那一刻发生。
  const c = await startRunning(idx, 'web-demo');
  assert.equal(c.ctl.spaceId, refSpace.id,
    '新开的那一条才认领持有者（那个槽已经空了）');

  await invoke('app:stop', { slot: b.slot });
  await invoke('app:stop', { slot: c.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('临时实例结束，它的两份数据一起没，而持久那一份一个字节都不动', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const P = require('../src/main/plugin-data.js');
  const w = idx._test.getWindow();
  await openUpTo(idx, 2);
  await connectDemo(idx);

  const { dir: baseDir } = makePluginDataDir(idx, 'web-demo');
  const a = await startRunning(idx, 'web-demo');
  const b = await startRunning(idx, 'web-demo');
  const idB = b.ctl.spaceId;
  const partB = w.surfacePartition(b.slot);
  const tempDir = path.join(idx._test.getPluginDataRoot(), diskNameOf(idx, 'web-demo', idB));
  assert.equal(fs.existsSync(tempDir), true, '夹具前提：临时那一份真的建出来了');
  // 分区那一半也要先摆出来（判据是"盘上那个目录没了"，见下面）。
  const partDirB = path.join(appPaths.sessionData, 'Partitions',
    P.foldAscii(String(partB).replace(/^persist:/, '')));
  fs.mkdirSync(partDirB, { recursive: true });
  fs.writeFileSync(path.join(partDirB, 'Cookies'), 'x');

  // 结束临时那一份（持有者继续跑）。
  await invoke('app:stop', { slot: b.slot });
  await waitUntil(() => !idx._test.getTempSpaces().has(idB), '临时实例被回收', 20000);

  // 三样一起没：注册表那一格、磁盘上那份目录、浏览器存储那个分区。
  //    次序是承重的（回收必须排在 `destroySurface` 之后）—— 排在前面的话
  //    `livePartitions()` 还看得见那块视图，分区那一半被静默跳过，而症状是
  //    "每次回收都在盘上留一份垃圾"。
  assert.equal(fs.existsSync(tempDir), false, '临时那份数据目录要跟着会话一起走');
  // 判据在盘上，而且它比"调过清除"更强：被清的那一份里躺着登录 cookie，
  //   而"调过一个方法"从来不代表盘上干净了（Windows 上它连删除都没走到）。
  assert.equal(fs.existsSync(partDirB), false, '临时那份的分区目录也要跟着走');
  assert.equal(calls.cleared.includes(partB), false,
    `清一份数据不该去唤醒那个分区（唤醒过的：${JSON.stringify(calls.cleared)}）`);

  // 反过来：持久那一份一个字节都不许动（这是这条用例的另一半，不是顺带）。
  assert.equal(fs.existsSync(path.join(baseDir, 'marker')), true,
    '持有者那份数据必须原样在');
  assert.equal(w.surfacePartition(a.slot) !== null, true, '持有者那块视图也还在');
  assert.equal(a.ctl.state, 'running', '而且持有者还在跑');

  await invoke('app:stop', { slot: a.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('断开（= 客户端退出前走的那条路）也要把临时实例收干净', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);

  const a = await startRunning(idx, 'web-demo');
  const b = await startRunning(idx, 'web-demo');
  const idB = b.ctl.spaceId;
  const tempDir = path.join(idx._test.getPluginDataRoot(),
    diskNameOf(idx, 'web-demo', idB));
  assert.equal(idx._test.getTempSpaces().has(idB), true, '夹具前提：乙是临时实例');

  // 走的是 `stopAllSessions` —— `before-quit` 与关窗收尾的同一条路。
  //    那条路紧接着就是 `app.exit(0)`：等不到事件循环再去跑 `_renderSession`，
  //    所以回收在 `stopAllSessions` 里还有一次后备（同一个函数，第二次是 no-op）。
  await invoke('app:disconnect');
  await waitUntil(() => !idx._test.getTempSpaces().has(idB), '临时实例被清空', 20000);

  assert.equal(idx._test.getTempSpaces().has(idB), false, '退出前必须一条都不剩');
  await waitUntil(() => !fs.existsSync(tempDir), '临时那份数据目录也没了', 5000);

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('对账的 `held` 必须两个根都收（只收分区那一半是一个删活数据的口子）', () => {
  // 行为那一半在 `plugin-data-audit.test.mjs`（`held` 护住整行、而没拿着照旧进），
  //   这里守的是接线：两个根都要有人报，否则那一半的行为永远收不到名字 ——
  //   而症状是一个活会话脚下的数据能被面板删掉。
  //   变异「去掉 liveDataDirs」打红的就是这一条。
  const src = fs.readFileSync(path.join(REPO, 'client', 'src', 'main', 'index.js'), 'utf8');
  const m = /held:\s*\[([^\]]*)\]/.exec(src);
  assert.ok(m, 'index.js 应当把 held 交给 auditPluginData');
  assert.match(m[1], /livePartitions\(\)/,
    '浏览器存储分区由窗口持有 —— 不收它，前台那块页面脚下的存储就没人护');
  assert.match(m[1], /liveDataDirs\(\)/,
    '插件数据目录由会话持有 —— 不收它，一个没有界面的插件（以及临时实例）'
    + '活着的时候那份数据就能被面板删掉');
});

test('自动回收：没人认领的孤儿清掉，而活会话正用着的那一份一个字节都不动',
  async (t) => {
    // 这是本版唯一会删用户数据的一步，而这一条钉的是它两个方向：
    //    该清的清了（不然孤儿越攒越多），不该碰的一个字节没动（不然用户正在写的
    //    那份数据就没了，而症状只是"那个页面忽然坏了"）。
    //
    // 为什么造得出这个现场：把那个插件从池里撤掉 —— 于是对账那张"该有的"
    //   表（照当前注册表算）里没有这个身份了，而盘上那一份正被一条活会话写着。
    //   真机上这条路的两个走法都落在同一格上：用户卸掉了那个版本，或者作者升了
    //   版本而新版改掉了共享组（第二段的名字就此变了）。
    //   那种处境下唯一还护着它的就是 `held`，所以 `held` 必须认得出
    //     一条活会话用过的每一个落点。
    t.after(() => { Module._load = origLoad; });
    const idx = require('../src/main/index.js');
    const P = require('../src/main/plugin-data.js');
    const root = idx._test.getPluginDataRoot();
    await openUpTo(idx, 2);
    await connectDemo(idx);

    // ── 一份真的没人认领的孤儿：一个本机不存在的插件留下的目录 ──
    //    第二段取 `default`（不写 `data` 的插件在 0.12 之后就是这个名字）。
    const ghost = `${mintId().toLowerCase()}@${P.DEFAULT_GROUP}`;
    fs.mkdirSync(path.join(root, ghost), { recursive: true });
    fs.writeFileSync(path.join(root, ghost, 'marker'), 'x');

    // ── 一条活着的会话，它正用着一份目录（中转站：身份里没有实例段）──
    await startRunning(idx, 'relay-demo');
    const liveName = diskNameOf(idx, 'relay-demo');
    const liveDir = path.join(root, liveName);
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, 'marker'), 'x');

    setSitePlugins(['web-demo']);
    idx._test.getRegistry().reload();
    t.after(() => { resetFixture(); idx._test.getRegistry().reload(); });
    assert.equal(idx._test.getRegistry().list().some((p) => p.name === 'relay-demo'), false,
      '夹具前提：注册表真的算不出它了 —— 否则这一条测的是其他内容');

    // ── 对账（`app:pluginData` 就是那个时机：客户端启动时拉一次）──
    const d = await invoke('app:pluginData');
    assert.equal(d.ok, true, JSON.stringify(d));

    // 该清的：那份孤儿没了，而且留下了一条界面读得到的记录。
    assert.equal(fs.existsSync(path.join(root, ghost)), false,
      '没人认领的孤儿要清掉 —— 若不清它永远不会有人管');
    assert.ok(d.reclaimed && d.reclaimed.count >= 1,
      `清掉了几份必须回给界面（"删的是自动化，不是可见性"）：${JSON.stringify(d.reclaimed)}`);
    assert.ok((d.reclaimed.items || []).some((i) => i.name === ghost),
      `而且要说得出清掉的是哪一份：${JSON.stringify(d.reclaimed)}`);

    // 承重格：活会话那一份一个字节都不许动。
    assert.equal(fs.existsSync(path.join(liveDir, 'marker')), true,
      '一条活会话正用着的目录被删了 —— 它写的数据就这么没了，而用户只看到'
      + '"那个页面忽然坏了"。它已经不在"该有的"那张表里（插件从池里撤了），'
      + '唯一还护着它的就是 `held`。');
    assert.equal((d.reclaimed.items || []).some((i) => i.name === liveName), false,
      '那一份根本不该进"清掉了"的名单');
    assert.equal(d.rows.some((r) => r.name === liveName), false,
      '也不该出现在"没人用"的清单里 —— 否则界面上同样会给它一个删除按钮');

    await invoke('app:disconnect');
    await openUpTo(idx, 1);
    cleanupSiteState(idx);
  });

test('会话换过工作区之后，两个落点都护着 —— 被交给过的那个与现在这个',
  async (t) => {
    // 这条钉的是 `liveDataDirs()` 那两个来源各自是承重的（少一个都红）：
    //   · 被交给过的（认领）：插件进程手里攥着的是它那一次拿到的那个路径 ——
    //     我们这边算出"它现在应该在别处"，不等于那个进程不在旧路径上写；
    //   · 现在这个（推论）：会话刚被挪到另一个实例键、插件还没来得及问
    //     `ctx.dataDir()` 的那一小段窗口。
    //
    // 造法走的是那个状态本身：把这条会话的实例键换掉
    //   （`controller.setSpace` —— `relisten` 成功之后做的也正是这一句，见
    //   `session.js`）。刻意不走 `relisten` 那一趟：它要真的再绑一个端口，
    //   而这条用例判的是 `held` 里有没有那两个名字，与端口毫无关系 ——
    //   绑了反而在这台机器上留一根线，把后面某条用例的端口撞掉。
    t.after(() => { Module._load = origLoad; });
    const idx = require('../src/main/index.js');
    await openUpTo(idx, 1);
    await connectDemo(idx);

    const a = await startRunning(idx, 'web-demo');
    const instA = a.ctl.spaceId;
    assert.ok(instA, '前提：这条会话落在一份数据上');

    // 换到另一份真的数据上（另一个工作区里 web-demo 的那一份）。
    //   一份真的数据才算出得了名字 —— 而这条用例判的就是那个名字在不在 `held` 里。
    //   那个新工作区没有任何连接，所以下一轮 `commitConfig` 会把它连同这一份
    //     数据一起回收掉；用例末尾本来就走了一次收尾，这里不必额外造一个连接。
    const cfg = idx._test.getCfg();
    const config = require('../src/main/config.js');
    const otherWs = { id: config.newWorkspaceId(), name: '移动过去的工作区', refs: {} };
    cfg.workspaces = [...cfg.workspaces, otherWs];
    const cs = idx._test.getRegistry().list().find((p) => p.name === 'web-demo');
    const moved = config.spaceFor(cfg, otherWs.id, cs.id, 'editor', 1).space;
    const instB = moved.id;
    a.ctl.setSpace(instB);
    assert.equal(a.ctl.spaceId, instB, '前提：这条会话的那一份真的换了');

    const live = idx._test.getLiveDataDirs();
    assert.ok(live.includes(diskNameOf(idx, 'web-demo', instA)),
      `会话被交给过的那个落点要护着（它可能还在那儿写）：`
      + `${JSON.stringify(live)}`);
    assert.ok(live.includes(diskNameOf(idx, 'web-demo', instB)),
      `会话现在这个落点也要护着（它下一秒就要往里写）：`
      + `${JSON.stringify(live)}`);

    // 而不相干的那一份照样不在 —— 少了这一条，一个"把什么都报一遍"的实现
    //   也能让上面两条通过，而它会让所有垃圾都收不掉。
    assert.equal(live.includes(`${'0'.repeat(26)}@editor@sffffffffffff`), false,
      '没被任何活会话碰过的名字不该在 `held` 里');

    await invoke('app:stop', { slot: a.slot });
    await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
    await openUpTo(idx, 1);
    cleanupSiteState(idx);
  });

test('重连：N 条会话各拿一个实例，不会只剩第一条', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);

  const a = await startRunning(idx, 'web-demo');
  const b = await startRunning(idx, 'web-demo');
  const idB = b.ctl.spaceId;
  assert.notEqual(a.ctl.spaceId, idB, '夹具前提：两条各有各的实例');

  // 模拟"客户端整个进程没了再起来"。
  await idx._test.reattach();

  // 判据是两条都在，而不是"接回了一条"。
  //    临时工作区只活在上一个进程的内存里 —— 不重新认领的话，两条都会算成
  //    "连接那个工作区"，落进同一个槽，只接回第一条，另一条在控制节点上继续跑、
  //    心跳没了，300 秒 suspect、1800 秒 scancel（用户的作业被悄悄杀掉）。
  await waitUntil(() => idx._test.getSessions().size === 2, '两条都接回来', 30000);
  const ids = [...idx._test.getSessions().values()].map((r) => r.controller.spaceId);
  assert.equal(new Set(ids).size, 2, `两条必须落在两个实例键上：${JSON.stringify(ids)}`);
  // 而接回来的临时实例拿到的是新的 id（旧那个只活在死掉那个进程里）——
  //   于是旧的 localStorage 变成孤儿。这是"临时"的应有之义，账本 S26 记着。
  //   判据是"新的那个在表里、旧的不在"，而不是"表里恰好一条"：
  //     `reattach()` 会清空那张表（真机上重启就是这个效果），所以这条用例
  //     守的是"重新认领了"，不是某个绝对数字。
  assert.equal(ids.includes(idB), false, '旧的临时 id 已经不存在了');
  assert.equal(idx._test.getTempSpaces().has(ids.find((x) => x !== a.ctl.spaceId)), true,
    '接回来的那一条又重新认领了一个临时实例');

  // 收尾走逐条 stop，不走 `app:disconnect`：后者会 `backend.close()`，而假后端
  //   的 `close()` 会 `_clearTimers()` —— 那些"已发 goodbye、还在释放中"的会话于是
  //   永远停在 releasing，`_occupying()` 再也不会空。那是夹具的性质（真机上客户端
  //   退出之后不需要服务端把状态走完），不是被测行为。"断开那条路也要收干净"由
  //   另一条用例守着（那里等的是临时实例那张表，不是服务端的会话状态）。
  const after = await invoke('app:states');
  for (const x of after.sessions) await invoke('app:stop', { slot: x.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('prepare 失败的会话：不留记录，也不留临时实例', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const config = require('../src/main/config.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);

  // 一个「能多开 + 带 prepare」的插件，而它的 prepare 永远失败。它不需要
  // 假站点认识它：prepare 跑在提交之前，这个插件到不了后端。
  //
  // 而它失败的理由故意是 `ctx.dataDir()` 的结果（把那个路径原样当 message）——
  //    这一句话同时钉住两件事：
  //      · 失败信息原样传给用户（下面断言它出现了）；
  //      · `prepare()` 看得到实例段。`ctx.dataDir()` 从 `rec.controller.spaceId`
  //        现算那一格，而 `prepare()` 若跑在 controller 构造之前，这条会变成
  //        `identityOf` 那个"没有给出实例"的抛（`app:start` 把它变成一句 error），
  //        于是下面那条"路径的第三段是一个临时实例键"当场变红。
  //        少了这句 `ctx.dataDir()`，把 controller 挪回去这个变异打不红任何东西
  //        —— 那正是"一条看起来在守什么、什么也没守的用例"。
  putSitePlugin({
    id: mintId(), name: 'prep-fail',
    over: {
      contributes: {
        ports: 1, concurrent: true, surface: { kind: 'web', path: '/' },
      },
    },
    clientSrc: 'module.exports = { prepare: (ctx) => ({ ok: false, message: ctx.dataDir() }) };',
  });

  // 让 web-demo 先跑起来：它证明"同一时刻还有其他会话在跑"，而 prep-fail
  //   落到的是它自己那份数据。
  //   注意它不再把 prep-fail 挤成"临时的"：槽是按那一份数据分的，
  //     而两个不同的插件天然是两份数据 —— 那是这次重做故意放开的
  //     （见上面「两个不同的要布局的插件可以同时活着」那一条）。
  const a = await startRunning(idx, 'web-demo');
  const prepFail = idx._test.getRegistry().list().find((p) => p.name === 'prep-fail');
  const before = idx._test.getSessions().size;
  // 用差集而不是"表是空的"：这条用例要说的是"这一次什么都没留下"，
  //   而"表里一条都没有"多断言了别人的家务事（上一条用例万一留下过什么，
  //   这一条会红在一个与它无关的地方）。
  const tempsBefore = new Set(idx._test.getTempSpaces().keys());

  const r = await appStart(null, 'prep-fail');
  assert.equal(r.ok, false, 'prepare 失败必须拦住这次提交');

  // 三样都不许留下：会话表里那一格（留着的话那个槽再也开不了新的，而提示会说
  //    "某某正占着那份数据" —— 而那个会话根本不存在）、临时那份那张注册表里的一格、
  //    以及它在磁盘上那份起点目录（永远没人回收）。
  assert.equal(idx._test.getSessions().size, before, '不许留下一条假记录');
  assert.deepEqual([...idx._test.getTempSpaces().keys()].filter((k) => !tempsBefore.has(k)),
    [], '这一次认领的临时实例要一起撤掉');
  assert.equal(a.ctl.state, 'running', '持有者一动不动');

  // 失败原因（= 那个数据目录的路径）原样说出来，而且它的第三段就是这一次的
  //   那一份 —— 一份临时数据（不在配置里、与持有者那一份不同）。这一条就是
  //   "prepare 看得到第三段"的可自动化证明。
  const said = noticesOf().filter((n) => n.text.startsWith(idx._test.getPluginDataRoot()));
  assert.equal(said.length, 1, `prepare 失败的原因要原样说出来：${JSON.stringify(noticesOf())}`);
  const seg = said[0].text.split('@');
  assert.equal(seg.length, 3, `dataDir 的目录名是三段身份：${said[0].text}`);
  assert.match(seg[2], /^s[0-9a-f]{12}$/, '第三段是一份数据的 id');
  assert.notEqual(seg[2], a.ctl.spaceId, '而且是它自己那一份（不是 web-demo 那份）');
  const itsSpace = config.findSpace(idx._test.getCfg(), seg[2]);
  assert.ok(itsSpace, '那一份稳稳地在配置里（这个插件在这个工作区里的那一份）');
  assert.equal(itsSpace.pluginId, prepFail.id, '而且记的正是这个插件');

  await invoke('app:stop', { slot: a.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('并发两次开始：槽在等待之前就占住了，第二条得到占用提示', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);

  putSitePlugin({
    id: mintId(), name: 'race',
    over: { contributes: { ports: 0, concurrent: false } },
    // prepare 故意慢一点：插件现在跑在独立进程里，认领与写表之间会经过一次
    //   等待。少了槽预留，两条 app:start 会都看到「没有持有者」。
    clientSrc: `
      module.exports = { async prepare() {
        await new Promise((r) => setTimeout(r, 80));
        return { ok: true };
      } };
    `,
  });
  idx._test.getBackend().debugAddSitePlugin('race');

  const [a, b] = await Promise.all([appStart(null, 'race'), appStart(null, 'race')]);
  const okCount = [a, b].filter((r) => r && r.ok).length;
  assert.equal(okCount, 1,
    `只能有一条拿到槽（a=${JSON.stringify(a && a.ok)} b=${JSON.stringify(b && b.ok)}）`);
  assert.match(JSON.stringify(noticesOf()), /正占着中转站的位置/,
    '被拒的那一条要说清是谁占着');

  const won = [a, b].find((r) => r && r.ok);
  if (won) await invoke('app:stop', { slot: won.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('崩溃重连要接回全部会话，而不是最新那一条', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `甲没起来：${JSON.stringify(a.sessions)}`);
  const b2 = await appStart(null, 'relay-demo');
  assert.equal(b2.ok, true, `乙没起来：${JSON.stringify(b2.sessions)}`);
  await waitUntil(() => idx._test.sessionAt(b2.slot)
    && idx._test.sessionAt(b2.slot).controller.state === 'running',
  '两条都跑起来', 20000);

  // 模拟"客户端整个进程没了再起来"：清表 + abandon，然后走启动那条路。
  await idx._test.reattach();

  const after = await invoke('app:states');
  assert.equal(after.sessions.length, 2,
    '两条都要接回来 —— 若只接回一条，另一条在控制节点上继续跑而客户端不知道，'
    + '没有心跳，1800 秒后被 scancel。那是用户的作业被悄悄杀掉。');

  // 清理：两条都停掉
  for (const s of after.sessions) await invoke('app:stop', { slot: s.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('关窗确认要数全部活着的会话（若说一句不成立 = F13 同一类）', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  await openUpTo(idx, 2);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `甲没起来：${JSON.stringify(a.sessions)}`);
  const b2 = await appStart(null, 'relay-demo');
  assert.equal(b2.ok, true, `乙没起来：${JSON.stringify(b2.sessions)}`);
  await waitUntil(() => idx._test.sessionAt(b2.slot)
    && idx._test.sessionAt(b2.slot).controller.state === 'running',
  '两条都跑起来', 20000);

  // 打桩那个确认框：把弹出来的话记下来，并回"取消"（不真的关窗）。
  //
  // 用模块作用域里那个桩对象，不要 `require('electron')` —— 每个用例结束时
  //   `Module._load` 都被还原了，而 `require` 的缓存里只有本仓源码那几个模块；
  //   在用例体里现 require 一次会真的去解析 `node_modules/electron`，而这个仓库
  //   里没有 Electron 二进制（症状是一句 "failed to install correctly"，
  //   指向一个跟本用例毫无关系的东西）。
  const dialogs = [];
  const origDialog = electronStub.dialog.showMessageBox;
  electronStub.dialog.showMessageBox = async (_win, opts) => {
    dialogs.push(opts);
    return { response: 1 };                 // 1 = 取消
  };
  try {
    await w._confirmClose();
  } finally {
    electronStub.dialog.showMessageBox = origDialog;
  }

  assert.equal(dialogs.length, 1, '有会话在跑就一定要问一句');
  const d = dialogs[0];
  assert.match(d.message, /2|两个/, `要说出几条：${d.message}`);
  // 不能只念一条插件的话 —— 那等于把"你的编辑器里有没保存的改动"这件
  //   只对其中一条成立的事说成对两条都成立。
  assert.match(d.detail, /Web 示例|web-demo/, `要念到第一条：${d.detail}`);
  assert.match(d.detail, /中转站/, `也要念到第二条：${d.detail}`);

  for (const s of (await invoke('app:states')).sessions) {
    await invoke('app:stop', { slot: s.slot });
  }
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('收尾要停全部会话（关窗 / 退出 / 断开走的是同一份实现）', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `甲没起来：${JSON.stringify(a.sessions)}`);
  const b2 = await appStart(null, 'relay-demo');
  assert.equal(b2.ok, true, `乙没起来：${JSON.stringify(b2.sessions)}`);
  await waitUntil(() => idx._test.sessionAt(b2.slot)
    && idx._test.sessionAt(b2.slot).controller.state === 'running',
  '两条都跑起来', 20000);

  // 主动断开 = 彻底终止，而它与关窗、退出收尾共用同一个 `stopAllSessions`。
  //   在这里钉住它，等于同时钉住那三条路 —— 而"只在其中一条里少停一个"正是
  //   「关掉窗口会结束会话」这句话不成立的形状（账本 F13 的同一类）。
  const dis = await invoke('app:disconnect');
  assert.equal(dis.ok, true, JSON.stringify(dis));
  assert.equal(dis.released.state, 'releasing', '要有释放的结果回给界面');

  // 判据放在服务端那一侧：每条会话都必须收到过一句 goodbye。
  const bs = idx._test.getBackend();
  const left = bs._sessions.filter((s) => !['releasing', 'released'].includes(s.state));
  assert.deepEqual(left.map((s) => s.session_id), [],
    '每一条都要发 goodbye —— 少发一条，那个作业就在集群上继续烧到 TimeLimit');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

// ════════════════════════════════════════════════════════════════════════════
//  阶段 5：端口只读 / ctx.connection() / 删连接删数据
// ════════════════════════════════════════════════════════════════════════════

test('首选端口被占住：先问「启动 / 记住并启动 / 取消」，答了才动，而顺移仍然不写回', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const config = require('../src/main/config.js');
  const net = require('net');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  const conn = await onlyTestConnection(idx);

  // 这条连接那个工作区里、web-demo 那一份数据的端口 = 这次会话的首选端口。
  // 它得先有一次会话才会被建出来 —— 这份夹具在这一行之前跑过一次
  //   `connectDemo`，而数据的 id 是开会话时铸的（`spaceFor`）。所以这里在
  //   `app:start` 之前先问：那一份在不在，不在就说明夹具的前提不成立。
  const cfgNow = idx._test.getCfg();
  const wsRef = (cfgNow.workspaces.find((l) => l.id === conn.workspaceId) || {}).refs || {};
  const csPlugin = idx._test.getRegistry().list().find((p) => p.name === 'web-demo');
  const wantSpace = config.loadConfig(CFG_DIR).spaces.find((x) => x.id === wsRef[csPlugin.id]);
  assert.ok(wantSpace, '夹具应当已经建出那一份数据（那条连接的工作区里 web-demo 的那一份）');
  const want = wantSpace.ports[0];
  assert.ok(want > 0, '那一份数据应当有一个首选端口');

  // 由测试把首选端口占住。不这么做的话，"顺移了"可能是这台机器上恰好有
  //   别的东西在用那个端口 —— 而那时这条用例验的是运气，不是代码。
  // 这台机器上那个端口可能本来就被别的程序占着 —— 那正是这条用例要的场景，
  //   不必自己再占一次（占不上说明它已经占着了）。占得上才需要收尾。
  const squatter = net.createServer();
  const held = await new Promise((resolve, reject) => {
    squatter.once('error', (e) => (e.code === 'EADDRINUSE' ? resolve(null) : reject(e)));
    squatter.listen(want, '127.0.0.1', () => resolve(squatter));
  });
  t.after(() => (held ? new Promise((r) => squatter.close(r)) : Promise.resolve()));

  // ── ① 被占住，什么都不提交，先问一句 ────────────────────────────────
  //   这一支是整条路存在的理由：探测发生在提交之前，所以此刻作业还没有
  //     上集群 —— 界面上那个「取消」才是字面意思。等绑定那一刻再问，作业
  //      已经在跑了，用户答"取消"是一句空话。
  const ask = await invoke('app:start', null, 'web-demo');
  assert.equal(ask.ok, false, `被占住时不该报成功：${JSON.stringify(ask)}`);
  assert.equal(ask.code, 'port_conflict',
    '被占住要作为一件事问出来，而不是悄悄顺移');
  assert.equal(ask.port.want, want, '念出来的必须是这一份数据的端口');
  assert.equal(ask.port.spaceId, wantSpace.id);
  assert.match(ask.error || '', new RegExp(String(want)),
    `那句理由里要念出端口号：${ask.error}`);
  assert.deepEqual(ask.sessions, [], '不许有会话记录');
  assert.equal(idx._test.getBackend()._occupying().length, 0, '集群上不许有作业');
  assert.equal(idx._test.getTempSpaces().size, 0, '不许留下一份临时数据');
  const stillThere = config.loadConfig(CFG_DIR).spaces.find((x) => x.id === wantSpace.id);
  assert.equal(stillThere.ports[0], want, '被挡下的这一趟一个字都不许写进配置');

  // ── ② 用户答「取消」，就到这里（界面上那一行收掉，没有别的动作）──
  //   那一下在界面上是 `clearPortAsk()`（renderer-dom 有它自己的用例），主进程
  //   这一侧没有对应的 IPC —— 因为此刻本来就没有东西要撤。这一条断言就是
  //   那句话的证据：①之后系统仍然是一个干净的"什么都没发生"。

  // ── ③ 用户答「启动」，带上作答重发，走既有的顺移扫描 ──
  const a = await invoke('app:start', null, 'web-demo', 'shift');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running' && ctl.snapshot().localPort,
    '进入 running', 20000);

  const snap = ctl.snapshot();
  assert.notEqual(snap.localPort, want, '首选端口被占，必须顺移');
  assert.ok(snap.localPort > want && snap.localPort <= want + 20,
    `顺移要落在扫描区间 ${want + 1}–${want + 20}，实际 ${snap.localPort}`);
  // 实际端口必须走到快照里 —— 界面和插件都靠它（`origin` 是给浏览器的那一个）。
  assert.equal(snap.origin, `http://127.0.0.1:${snap.localPort}`,
    'origin 必须跟着实际端口走');
  // 而这一趟是答过的：那句"没有问你"只属于"提交之后才发现"那个窗口
  //   （见 session.js 的 `_portChoice`）。答过还补一句，就是在编造一次对话。
  assert.doesNotMatch(snap.warning || '', /没有问你/,
    '用户刚答过「启动」，那句说明里不许再补一句"没有问你"');
  assert.match(snap.warning || '', /回到/, '顺移仍然要说清"下次会回到原端口"');

  // 本阶段的重点：配置里那个端口一个字都不动。
  //    写回会把一次暂时的冲突变成永久的 origin 变更 —— 冲突消失之后 origin
  //    也回不去，而原来那份编辑器布局本来是可以回来的。
  const onDisk = config.loadConfig(CFG_DIR).spaces.find((x) => x.id === snap.spaceId);
  assert.ok(onDisk, '那一份数据不该被一并回收');
  assert.equal(onDisk.ports[0], want,
    `顺移绝不能写回配置（配置里应当还是 ${want}，实际 ${onDisk.ports[0]}）——`
    + '写回等于把一次暂时的冲突永久化');

  await invoke('app:stop', { slot: a.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('答「记住并启动」， 那份数据的端口真的改了，而下次不再问', async (t) => {
  // 2026-10-11：那一行从二选一变成三选一。中间那一颗是全界面唯一会改配置的
  //    按钮（"这份数据的端口以后就用这个"），而它写的是隧道真正绑上的那一个
  //    （`snap.localPort`）—— 不是自己按顺移规则重算一遍：同一条规则两份实现迟早
  //    漂开，而漂开的形态是"记下来的端口没人在用"。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const config = require('../src/main/config.js');
  const net = require('net');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  const conn = await onlyTestConnection(idx);

  const cfgNow = idx._test.getCfg();
  const wsRef = (cfgNow.workspaces.find((l) => l.id === conn.workspaceId) || {}).refs || {};
  const csPlugin = idx._test.getRegistry().list().find((p) => p.name === 'web-demo');
  const wantSpace = config.loadConfig(CFG_DIR).spaces.find((x) => x.id === wsRef[csPlugin.id]);
  assert.ok(wantSpace, '夹具应当已经建出那一份数据（那条连接的工作区里 web-demo 的那一份）');
  const want = wantSpace.ports[0];

  // 由测试把首选端口占住（这台机器上它可能本来就被占着 —— 那也一样）。
  const squatter = net.createServer();
  const held = await new Promise((resolve, reject) => {
    squatter.once('error', (e) => (e.code === 'EADDRINUSE' ? resolve(null) : reject(e)));
    squatter.listen(want, '127.0.0.1', () => resolve(squatter));
  });
  t.after(() => (held ? new Promise((r) => squatter.close(r)) : Promise.resolve()));

  // ── ① 先问一句（与上一条同形：被占就什么都不提交）──
  const ask = await invoke('app:start', null, 'web-demo');
  assert.equal(ask.code, 'port_conflict', '被占住仍然要先问，不许自己决定');

  // ── ② 用户选「记住并启动」，带 `'remember'` 重发 ──
  const a = await invoke('app:start', null, 'web-demo', 'remember');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running' && ctl.snapshot().localPort,
    '进入 running', 20000);
  const snap = ctl.snapshot();
  assert.notEqual(snap.localPort, want, '这一次仍然顺移 —— "记住"不等于"不顺移"');

  // 而配置里那份数据的端口已经改成隧道真正绑上的那一个。
  const after = config.loadConfig(CFG_DIR).spaces.find((x) => x.id === snap.spaceId);
  assert.ok(after, '那一份数据不该被一并回收');
  assert.equal(after.ports[0], snap.localPort,
    '用户选的是「记住并启动」，配置里就该是那个实际端口'
    + `（期望 ${snap.localPort}，实际 ${after.ports[0]}）`);
  assert.match(snap.warning || '', /被占用/, '顺移这件事照旧要说出来');
  assert.doesNotMatch(snap.warning || '', /回到/,
    '这一趟不许再说"下次会回到原端口" —— 配置已经改了，那句话是假的');

  await invoke('app:stop', { slot: a.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);

  // ── ③ 再开一次：不再问（首选端口现在就是那个新端口，而它空着）──
  //   占住者占的是旧端口，与新的首选端口无关 —— 这正是"记住"要买到的东西：
  //     那个程序一直占着的时候，用户只在第一次被问一遍。
  const b = await invoke('app:start', null, 'web-demo');
  assert.equal(b.code, undefined,
    `记住之后不该再问：${JSON.stringify({ code: b.code, port: b.port })}`);
  assert.equal(b.ok, true, `再开一次失败：${JSON.stringify(b)}`);
  const ctl2 = idx._test.sessionAt(b.slot).controller;
  await waitUntil(() => ctl2.state === 'running' && ctl2.snapshot().localPort,
    '第二次进入 running', 20000);
  assert.equal(ctl2.snapshot().localPort, snap.localPort,
    '而它绑的就是记下来的那个端口 —— origin 从此稳定，那份布局不用再重置');

  await invoke('app:stop', { slot: b.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('那个端口归别人（配置里另一份数据声称着它）， 照旧静默顺移，不问', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const net = require('net');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  await onlyTestConnection(idx);

  const { space, workspaceId } = makePluginDataDir(idx, 'web-demo');
  const want = space.ports[0];
  const ws = idx._test.getCfg().workspaces.find((l) => l.id === workspaceId);

  // 这一条守的是那道闸里最容易被漏掉的一半：与隧道顺移时用的是同一份
  //   排除集（`excludedPortsFor`）—— 凡是"分配器会负责跳过"的端口，都不该再问用户
  //    一遍。问了的后果不是报错：用户答「启动」，而那本来就是这一趟必然会
  //    发生的事（隧道扫描会跳过它），于是那一问成了一个没有信息量的问题。
  //    造现场：配置里另一份数据也声称着同一个端口。它挂在那个工作区的
  //      `spaces` 里，`pruneSpaces` 不会把它收走（"活工作区持有的"就是活的）。
  const ghost = { id: 'sffffffffffff', pluginId: space.pluginId,
                  group: space.group, ports: [want] };
  idx._test.getCfg().spaces.push(ghost);
  if (!Array.isArray(ws.spaces)) ws.spaces = [];
  ws.spaces.push(ghost.id);
  const drop = () => {
    const c = idx._test.getCfg();
    c.spaces = c.spaces.filter((x) => x.id !== ghost.id);
    const w = c.workspaces.find((l) => l.id === workspaceId);
    if (w && Array.isArray(w.spaces)) w.spaces = w.spaces.filter((x) => x !== ghost.id);
  };

  // 由测试把那个端口占住（这台机器上它可能本来就被占着 —— 那也一样）。
  const squatter = net.createServer();
  const held = await new Promise((resolve, reject) => {
    squatter.once('error', (e) => (e.code === 'EADDRINUSE' ? resolve(null) : reject(e)));
    squatter.listen(want, '127.0.0.1', () => resolve(squatter));
  });
  t.after(() => { drop(); });
  t.after(() => (held ? new Promise((r) => squatter.close(r)) : Promise.resolve()));

  // 直接调 IPC：这一条要看见的正是"它没有问"，而夹具那一层会把问答题掉。
  const a = await invoke('app:start', null, 'web-demo');
  assert.equal(a.code, undefined,
    '那个端口归别人，照旧静默顺移，不许问：'
    + JSON.stringify({ code: a.code, port: a.port }));
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running' && ctl.snapshot().localPort,
    '进入 running', 20000);
  assert.ok(ctl.snapshot().localPort > want,
    `顺移照旧（不问 ≠ 不顺移），实际 ${ctl.snapshot().localPort}`);

  await invoke('app:stop', { slot: a.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('临时副本那一份：端口被占不问，照旧避让（它是这一次会话里当场选择的）', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const net = require('net');
  await openUpTo(idx, 2);
  await connectDemo(idx);

  // 只对持久的那份数据问（见 index.js 的 `startSession`）。临时副本是框架
  //   事实（多开的第二份），它的端口是当场从空位里挑的、只活在这一次会话里 ——
  //   为它摆一行"启动 / 记住并启动 / 取消"是问一个没有代价的问题。
  //
  // 怎么把"它没问"变成可判的：临时那份的端口是确定性算出来的
  //   （`assignSpacePorts` 只看配置里用掉了哪些），所以同一个现场下两次拿到的是
  //   同一个端口。先起一遍把那个号记下来、收掉，再把那个号占住重起一次 ——
  //   若它也走"问一句"那条路，第二次就会拿回 `port_conflict`。
  const a = await startRunning(idx, 'web-demo');       // 持有者（持久那份）
  const b = await startRunning(idx, 'web-demo');       // 临时副本
  assert.equal(idx._test.getTempSpaces().has(b.ctl.spaceId), true,
    '夹具前提：第二份是临时的');
  const tempPort = idx._test.getTempSpaces().get(b.ctl.spaceId).ports[0];
  assert.ok(Number.isInteger(tempPort), '夹具前提：临时那份有一个首选端口');

  await invoke('app:stop', { slot: b.slot });
  await waitUntil(() => !idx._test.getBackend()._occupying()
    .some((x) => x.session_id === b.ctl.sessionId), '乙在服务端也放掉了', 20000);

  // 同上面那一条：它可能本来就被占着，那正是要的场景。
  const squatter = net.createServer();
  const held = await new Promise((resolve, reject) => {
    squatter.once('error', (e) => (e.code === 'EADDRINUSE' ? resolve(null) : reject(e)));
    squatter.listen(tempPort, '127.0.0.1', () => resolve(squatter));
  });
  t.after(() => (held ? new Promise((r) => squatter.close(r)) : Promise.resolve()));

  const again = await invoke('app:start', null, 'web-demo');
  assert.equal(again.code, undefined,
    `临时副本上不许问"要不要临时换" —— 它是这一次会话当场选择的端口：`
    + `${JSON.stringify({ code: again.code, port: again.port })}`);
  assert.equal(again.ok, true, `提交失败：${JSON.stringify(again)}`);
  const c2 = idx._test.sessionAt(again.slot).controller;
  await waitUntil(() => c2.state === 'running' && c2.snapshot().localPort,
    '第三份进入 running', 20000);
  const snap = c2.snapshot();
  assert.ok(snap.localPort > tempPort && snap.localPort <= tempPort + 20,
    `照旧顺移（落在扫描区间 ${tempPort + 1}–${tempPort + 20}），实际 ${snap.localPort}`);
  assert.match(snap.warning || '', /被占用/, '顺移这件事照旧要说出来（不问 ≠ 不说）');

  for (const s of [a, { slot: again.slot }]) await invoke('app:stop', { slot: s.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('中转站的端口绝不能落进任何一份数据', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const config = require('../src/main/config.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);

  const RELAY = config.RELAY_PORT_BASE;
  const spacePorts = config.loadConfig(CFG_DIR).spaces.flatMap((x) => x.ports);
  assert.ok(spacePorts.length, '夹具应当已经建出一份数据');
  assert.ok(spacePorts.every((p) => Number.isInteger(p)),
    `那些端口要是数（端口从工作区搬到数据上之后，这一条曾经静默失效过 —— `
    + `工作区上没有 \`port\` 了，\`map\` 出来一串 undefined，而 \`includes\` 于是恒为假）`);
  const b = await appStart(null, 'relay-demo');
  assert.equal(b.ok, true, `提交失败：${JSON.stringify(b)}`);
  const ctl = idx._test.sessionAt(b.slot).controller;
  await waitUntil(() => ctl.state === 'running' && ctl.snapshot().localPort,
    '中转站进入 running', 20000);

  const snap = ctl.snapshot();
  assert.equal(snap.spaceId, null, '中转站没有第三段');
  // 端口的键归基座之后，这里最容易踩的是"忘了判 spaceId 是不是 null"：
  //   取端口一旦回落，答案就是 SPACE_PORT_BASE(18080)，于是中转站会话去抢
  //   某一份数据的 origin。那条路不报错，症状是"浏览器那一块打到 ssh 端口上，
  //   页面打不开"，而日志里一个字都不提端口。
  assert.ok(snap.localPort >= RELAY,
    `中转站必须从中转基准端口（${RELAY}）起，实际 ${snap.localPort} —— `
    + '落到数据那一段就等于抢了某一份数据的 origin');
  assert.equal(spacePorts.includes(snap.localPort), false,
    '更不能正好压在配置里某一份数据占着的端口上');

  await invoke('app:stop', { slot: b.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('ctx.connection() 只回这一条会话所属的那条连接 —— 切活跃连接不影响它', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const P = require('../src/main/plugin-data.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);                       // C1：user=demo
  await onlyTestConnection(idx);

  const b = await appStart(null, 'relay-demo');
  assert.equal(b.ok, true, `提交失败：${JSON.stringify(b)}`);
  const ctl = idx._test.sessionAt(b.slot).controller;
  await waitUntil(() => ctl.state === 'running' && ctl.snapshot().localPort,
    '中转站进入 running', 20000);

  const relayPlugin = idx._test.getRegistry().list().find((p) => p.name === 'relay-demo');
  const dataDir = path.join(idx._test.getPluginDataRoot(),
    P.dataDirNameOf(P.identityOf(relayPlugin)));
  const conf = path.join(dataDir, 'attach.json');
  const recordedUser = () => JSON.parse(fs.readFileSync(conf, 'utf8')).user;
  assert.equal((await waitForJson(conf, '夹具把连接记下来')).user, 'demo',
    '前提：先记下的是 C1 的用户');

  // 再配一条另一个用户的连接，并把它设为活跃。这一步不停任何会话 ——
  // 那正是"按当前活跃连接去取"会出错的地方。
  const c2 = await invoke('app:saveConnection',
    { user: 'other', host: '127.0.0.2', port: 1 });
  assert.equal(c2.ok, true, JSON.stringify(c2));
  await invoke('app:setActiveConnection', c2.connection.id);
  assert.equal(idx._test.getCfg().activeConnectionId, c2.connection.id);

  // 逼一次重新渲染。真实的那条路是心跳（45 秒）或状态轮询（60 秒）——
  // 用例等不了那么久，而 `emit('change')` 触发的正是同一个回调
  // （`session.js` 的 `_emit()` 就是这个形状）。
  ctl.emit('change', ctl.snapshot());
  // `attach` 是异步的，而 `emit` 不等它 —— 必须给它一点时间落地（写的是本地
  //   文件，没有网络）。不等的后果是这条用例形同虚设：文件还没被改写就去读，
  //   于是"没变"这个答案永远拿到，而它证明不了任何事。
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(idx._test.getCfg().activeConnectionId, c2.connection.id,
    '前提：活跃连接真的切过去了');

  // 这份记录属于这条会话，而这条会话属于 C1。按"当前活跃"去取会把
  //    C2 的用户名写进去 —— 而症状是"连上了，但不是你要的那台机器"，
  //    用户完全看不出为什么。
  assert.equal(recordedUser(), 'demo',
    '切活跃连接不该改到这条会话拿到的值 —— 它属于 C1，不属于"当前活跃的那条"');

  await invoke('app:stop', { slot: b.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('插件动作失败：界面照常更新，同一句只说一遍', async (t) => {
  // 现场（用户 2026-10-26）：隧道断开时 attach 等到超时才回来，而它从前是渲染
  //   里的一行 await —— 失败就把整轮更新一起扔掉，并报一句「更新界面时出错」。
  //   浏览器每重连一次就是一条同样的错误，日志刷屏。
  // 三条判据：① 那句渲染层的错误不许出现；② 同一条失败只说一遍；③ 界面那一轮
  //   真的走完了（会话视图照常推过去）。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  const { slot, ctl } = await startRunning(idx, 'web-demo');
  const rec = idx._test.sessionAt(slot);

  // 造一次「attach 没有回来」。真实那一条要等隧道拨号（二十秒才超时），
  //   而这里要验的是框架那一侧的处理，不是隧道。
  rec.plugin = { ...rec.plugin, attach: async () => {
    throw new Error('attach 超过 20000 毫秒没有返回');
  } };

  const sent = () => calls.windows[0].webContents.handlers['send:session:states'] || [];
  const before = noticesOf().length;
  const pushed = sent().length;
  // 三次状态变化挨着发：第二、三次到达时第一次还没回来 —— 正是断网时
  //   「浏览器每重连一次就发一次」那个形状。
  for (let i = 0; i < 3; i += 1) ctl.emit('change', ctl.snapshot());
  await new Promise((r) => setTimeout(r, 300));

  const said = noticesOf().slice(before).map((n) => `${n.kind}: ${n.text}`);
  assert.equal(said.some((s) => /更新界面时出错/.test(s)), false,
    `attach 不是渲染，它失败不许把这一轮更新扔掉：${said.join(' / ')}`);
  assert.equal(said.filter((s) => /插件动作未能完成/.test(s)).length, 1,
    `同一条错误只说一遍：${said.join(' / ')}`);
  assert.ok(sent().length > pushed, '界面那一轮真的走完了（会话视图照常推给界面）');

  await invoke('app:stop', { slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

// ── 契约 §4 的「用例」：每一格一条能改红的判据 ────────────────────────────────
//
// 这四条的读者是 `docs/CONTRACT.md` §4.4。它们是"框架递给插件的值"那几格的
//   守卫：改坏 `pluginContext` 里的接线，这里当场红。
//
// 观察靠夹具插件自己写文件，不用返回值（`attach` 的返回值按契约被忽略），
//   也不用 `ctx.notice`（那是界面上的东西，而这里要的是结构化的事实）。

/** 一段探针插件的源码：`attach` 时把 §4 那几格写进 `out`。 */
function ctxProbeSrc(out) {
  return `
const fs = require('fs');
const path = require('path');
let recorded = false;
module.exports = {
  async attach(ctx) {
    if (recorded) return;
    recorded = true;
    const c = ctx.connection();
    const d = ctx.dataDir();
    fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({
      surfaceSessionType: typeof ctx.win.surfaceSession,
      surfaceSessionPath: (ctx.win.surfaceSession && ctx.win.surfaceSession.getStoragePath)
        ? ctx.win.surfaceSession.getStoragePath() : null,
      connectionKeys: Object.keys(c || {}).sort(),
      connectionFrozen: Object.isFrozen(c),
      connectionSame: ctx.connection() === c,
      dataDir: d,
      dataDirAbsolute: path.isAbsolute(d),
      dataDirExists: fs.existsSync(d),
      home: ctx.home(),
      homeAbsolute: path.isAbsolute(ctx.home()),
      keys: Object.keys(ctx.keys).sort(),
      keysFrozen: Object.isFrozen(ctx.keys),
      reloadType: typeof ctx.win.reloadSurface,
    }));
  },
};
`;
}

test('ctx 的成员：surfaceSession 绑在会话上，connection 与 keys 是冻结的副本', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const started = [];
  // 断言中途红了也要把会话收掉：否则测试进程留着心跳定时器，整条套件会挂住，
  //   而"红了"与"跑了六分钟才被杀"在 CI 上是两种完全不同的信号。
  t.after(async () => {
    for (const slot of started) await invoke('app:stop', { slot });
    await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
    await openUpTo(idx, 1);
    cleanupSiteState(idx);
  });
  await openUpTo(idx, 3);
  await connectDemo(idx);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-ctx-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const outA = path.join(tmp, 'a.json');
  const outB = path.join(tmp, 'b.json');
  for (const [name, id, out] of [['ctx-a', mintId(), outA], ['ctx-b', mintId(), outB]]) {
    putSitePlugin({
      id, name,
      over: { contributes: { ports: 1, concurrent: true,
        surface: { kind: 'web', path: '/' } } },
      clientSrc: ctxProbeSrc(out),
    });
    idx._test.getBackend().debugAddSitePlugin(name);
  }

  const a = await startRunning(idx, 'ctx-a');
  started.push(a.slot);
  await waitUntil(() => fs.existsSync(outA), '第一份观察写出');
  const b = await startRunning(idx, 'ctx-b');
  started.push(b.slot);
  await waitUntil(() => fs.existsSync(outB), '第二份观察写出');

  const oa = JSON.parse(fs.readFileSync(outA, 'utf8'));
  const ob = JSON.parse(fs.readFileSync(outB, 'utf8'));

  // surfaceSession：是取值器（不是方法），并且两份会话拿到的是两个不同的分区。
  //   把 getter 改成方法时它是 `function`；拿窗口当前那块视图时两份会相同。
  // 活的 Electron session 不再过进程边界（S2）：插件要登录就走 ctx.login(origin)。
  assert.equal(oa.surfaceSessionType, 'undefined',
    'ctx.win.surfaceSession 已经不再是契约的一部分');
  assert.equal(ob.surfaceSessionType, 'undefined');

  // connection：恰好五个字段、冻结、每次给新副本。
  assert.deepEqual(oa.connectionKeys, ['host', 'id', 'label', 'port', 'user']);
  assert.equal(oa.connectionFrozen, true, '副本必须是冻结的 —— 插件改它不该写回配置');
  assert.equal(oa.connectionSame, false, '每次现取，不能把同一个对象递两次');
  assert.equal(ob.connectionFrozen, true);

  // dataDir：绝对路径，而且交出来的时候还没有被创建。
  assert.equal(oa.dataDirAbsolute, true, '数据目录必须是绝对路径');
  assert.equal(oa.dataDirExists, false, '交出来时目录不该已经被建好 —— 它可能还不存在');
  assert.notEqual(oa.dataDir, ob.dataDir, '两个插件两份数据');

  // home：用户的家目录（测试进程里是临时目录）。
  assert.equal(oa.home, electronStub.app.getPath('home'));
  assert.equal(oa.homeAbsolute, true);

  // keys：只有契约 §4.2 的六个函数，而且是冻结的。
  //   直接递模块对象的话会多出 `_internal`（那是本仓库用例用的）。
  assert.deepEqual(oa.keys,
    ['fingerprintOf', 'generate', 'isUsablePrivatePem', 'isValidPublicKeyLine',
      'publicKeyLine', 'publicKeyLineFromPrivatePem']);
  assert.equal(oa.keysFrozen, true, '插件不许改写这把共用工具箱');
  assert.equal(oa.reloadType, 'function');
});

test('ctx.win.reloadSurface() 只在登录路径上重载', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const started = [];
  t.after(async () => {
    for (const slot of started) await invoke('app:stop', { slot });
    await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
    await openUpTo(idx, 1);
    cleanupSiteState(idx);
  });
  await openUpTo(idx, 4);
  await connectDemo(idx);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-reload-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 三段：无契约（必须重载）、有契约而页面不在登录路径（不许重载）、
  //   有契约且页面就在登录路径（必须重载）。少了第三段，"有契约就永远不重载"
  //   这个错误一条都抓不到。
  const cases = [
    ['rl-none', { kind: 'web', path: '/' }, null, 1],
    ['rl-other', { kind: 'web', path: '/' },
      { path: '/login', field: 'password', cookie: 'sessid' }, 0],
    ['rl-login', { kind: 'web', path: '/login' },
      { path: '/login', field: 'password', cookie: 'sessid' }, 1],
  ];
  for (const [name, surface, login, want] of cases) {
    const out = path.join(tmp, `${name}.json`);
    const contributes = { ports: 1, concurrent: true, surface };
    if (login) contributes.login = login;
    putSitePlugin({
      id: mintId(), name, over: { contributes },
      clientSrc: `
const fs = require('fs');
let called = false;
module.exports = { async attach(ctx) {
  if (called) return;
  called = true;
  await ctx.win.reloadSurface();
  fs.writeFileSync(${JSON.stringify(out)}, '1');
} };
`,
    });
    idx._test.getBackend().debugAddSitePlugin(name);
    const r = await startRunning(idx, name);
    started.push(r.slot);
    await waitUntil(() => fs.existsSync(out), `${name} 调过 reloadSurface`);
    const v = viewFor(idx._test.getWindow(), r.slot);
    assert.ok(v, `${name} 必须有一块视图`);
    assert.equal(v.webContents.reloads || 0, want,
      `${name}：期望重载 ${want} 次`);
  }
});

test('ctx.home() 是用户的家目录；不是绝对路径就抛', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-home-'));
  const out = path.join(tmp, 'calls.jsonl');
  const started = [];
  t.after(async () => {
    for (const slot of started) await invoke('app:stop', { slot });
    await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
    await openUpTo(idx, 1);
    cleanupSiteState(idx);
  });
  t.after(() => {
    electronStub.app.setPath('home', fakeHome);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  putSitePlugin({
    id: mintId(), name: 'home-probe',
    over: { contributes: { ports: 1, concurrent: true,
      surface: { kind: 'web', path: '/' } } },
    clientSrc: `
const fs = require('fs');
module.exports = { async attach(ctx) {
  let line;
  try { line = JSON.stringify({ ok: true, home: ctx.home() }); }
  catch (e) { line = JSON.stringify({ ok: false, message: e.message }); }
  fs.appendFileSync(${JSON.stringify(out)}, line + '\\n');
} };
`,
  });
  idx._test.getBackend().debugAddSitePlugin('home-probe');
  const r = await startRunning(idx, 'home-probe');
  started.push(r.slot);

  const lines = () => (fs.existsSync(out)
    ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((s) => JSON.parse(s))
    : []);
  await waitUntil(() => lines().some((x) => x.ok), '第一次取家目录');
  assert.equal(lines().find((x) => x.ok).home, fakeHome);

  // 桩把家目录换成一个相对路径：那是插件拼路径时唯一真正危险的那一态。
  // 上下文在每次钩子调用前刷新，所以逼一次状态变化就能让它读到新值。
  const ctl = idx._test.sessionAt(r.slot).controller;
  electronStub.app.setPath('home', 'relative-home');
  ctl.emit('change', ctl.snapshot());
  await waitUntil(() => lines().some((x) => !x.ok), '坏家目录被拒绝');
  const bad = lines().find((x) => !x.ok);
  assert.match(bad.message, /绝对路径/, '抛出来的消息要说清是哪一格不成立');
});

test('ctx.login 的边界：origin 必须是这条会话的，口令不过进程边界', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const started = [];
  t.after(async () => {
    for (const slot of started) await invoke('app:stop', { slot });
    await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
    await openUpTo(idx, 1);
    cleanupSiteState(idx);
  });
  await openUpTo(idx, 3);
  await connectDemo(idx);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-login-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const outC = path.join(tmp, 'with-contract.json');
  const outN = path.join(tmp, 'no-contract.json');
  const LOGIN = { path: '/auth-x', field: 'secret-x', cookie: 'sess-x' };

  putSitePlugin({
    id: mintId(), name: 'login-probe',
    over: { contributes: { ports: 1, concurrent: true,
      surface: { kind: 'web', path: '/' }, login: LOGIN } },
    clientSrc: `
const fs = require('fs');
module.exports = { async attach(ctx, snap) {
  fs.writeFileSync(${JSON.stringify(outC)}, JSON.stringify({
    badOrigin: await ctx.login('http://127.0.0.1:1'),
    noPassword: await ctx.login(snap.origin),
    sessionKeys: Object.keys(ctx.session() || {}),
  }));
} };
`,
  });
  putSitePlugin({
    id: mintId(), name: 'login-none',
    over: { contributes: { ports: 1, concurrent: true,
      surface: { kind: 'web', path: '/' } } },
    clientSrc: `
const fs = require('fs');
module.exports = { async attach(ctx, snap) {
  fs.writeFileSync(${JSON.stringify(outN)}, JSON.stringify(await ctx.login(snap.origin)));
} };
`,
  });
  idx._test.getBackend().debugAddSitePlugin('login-probe');
  idx._test.getBackend().debugAddSitePlugin('login-none');

  const a = await startRunning(idx, 'login-probe');
  started.push(a.slot);
  await waitUntil(() => fs.existsSync(outC), '有契约那一份写出观察');
  const b = await startRunning(idx, 'login-none');
  started.push(b.slot);
  await waitUntil(() => fs.existsSync(outN), '无契约那一份写出观察');

  const withC = JSON.parse(fs.readFileSync(outC, 'utf8'));
  assert.equal(withC.badOrigin.reason, 'bad_origin',
    '不是这条会话的 origin 一律拒 —— 否则插件能让主进程拿口令去 POST 任意地址');
  assert.equal(withC.noPassword.reason, 'no_password',
    '假会话里没有口令，插件只给 origin');
  assert.equal(withC.sessionKeys.includes('auth_password'), false,
    '口令不随 session() 过进程边界');

  const noC = JSON.parse(fs.readFileSync(outN, 'utf8'));
  assert.equal(noC.reason, 'no_contract',
    '没声明登录契约的插件调 ctx.login，要得到 no_contract，而不是发一次请求');
});

test('诊断材料导出：只写客户端知道的事实，口令与密钥一个字都不进', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-diag-'));
  const out = path.join(tmp, 'diag.txt');
  const saved = electronStub.dialog.showSaveDialog;
  electronStub.dialog.showSaveDialog = async () => ({ canceled: false, filePath: out });
  t.after(() => {
    electronStub.dialog.showSaveDialog = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const r = await invoke('app:exportDiagnostics');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.path, out);
  const text = fs.readFileSync(out, 'utf8');
  assert.match(text, /客户端版本：/);
  assert.match(text, /## 连接/);
  assert.match(text, /## 插件/);
  assert.match(text, /## 会话/);
  assert.match(text, /## 插件宿主日志/);
  // 诊断材料会被人贴进问题单，凭据一个字都不能在里面。
  assert.doesNotMatch(text, /auth_password/);
  assert.doesNotMatch(text, /BEGIN [A-Z ]*PRIVATE KEY/);

  // 用户按取消：不写文件，也不报错。
  electronStub.dialog.showSaveDialog = async () => ({ canceled: true });
  const c = await invoke('app:exportDiagnostics');
  assert.equal(c.ok, false);
  assert.equal(c.canceled, true);

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('换一条连接 = 离开上一个站点：本机那些记录一条都不留，而作业一个字不动', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);                        // C1
  await onlyTestConnection(idx);

  const b = await appStart(null, 'relay-demo');
  assert.equal(b.ok, true, `提交失败：${JSON.stringify(b)}`);
  const ctl = idx._test.sessionAt(b.slot).controller;
  await waitUntil(() => ctl.state === 'running' && ctl.snapshot().localPort,
    '中转站进入 running', 20000);
  const sid = ctl.sessionId;
  assert.ok(sid, '前提：这条会话在服务端有号了');

  // 换一条连接（C2）。这一步不停作业 —— 它只是让本机不再看着上一个站点那些
  // 会话。而正是"不停"决定了本机手上那份记录必须当场丢掉：
  const c2 = await invoke('app:saveConnection', { user: 'other', host: '127.0.0.2', port: 1 });
  assert.equal(c2.ok, true, JSON.stringify(c2));
  // 两步都要走，而且次序照界面上那条路（`doConnectTo`：先设活跃、再连）。
  //    只走第二步的话，这条用例就漏掉了判据最容易写错的那一格 —— 那一刻
  //    `cfg.activeConnectionId` 已经等于目标了，拿它去判"换没换"永远判不出来，
  //    于是这条收尾在界面上一次都不会发生（而别的入口照常发生）。
  await invoke('app:setActiveConnection', c2.connection.id);
  const r = await invoke('app:connect', { connectionId: c2.connection.id });
  assert.equal(r.ok, true, JSON.stringify(r));

  // 那一条记录不许还留在表里。它带着上一个站点的 session_id，而
  //    session_id 是各个守护进程各自编的 —— 留着它，接下来的心跳、以及用户
  //    点【结束】时那条 `goodbye`，就会拿旧站点的号去打新站点的守护进程；
  //    两个站点上同一个 uid 是常事，撞上了就是一次打在别人作业上的 scancel。
  for (const rec of idx._test.getSessions().values()) {
    assert.notEqual(rec.controller, ctl,
      '旧站点那条会话的 controller 不许还留在表里 —— 它带着旧站点的 session_id');
  }
  // 而它是被 `abandon()` 收掉的（隧道拆了、心跳停了、一个字都没发给服务端），
  //   不是被 `stop()` —— 那会发 `goodbye`，而 `goodbye` 会让守护进程 scancel 作业。
  assert.equal(ctl.snapshot().tunnelState, 'stopped',
    '走的是 abandon 那条路（隧道拆掉），不是 stop');

  // 服务端那一条一个字都没动：这是"离开"（回列表 / 换站点）与"断开"的分界。
  //    判据是 `state === 'enrolled'`（还在跑）而不是"没有 released" ——
  //    走错成 `stop()` 时守护进程收到的是 `goodbye`，它先把会话推进 `releasing`
  //    （`phase_release` 里 scancel 作业），而 'releasing' 并不在
  //    `['released','rejected','expired']` 里，那种写法会放它过去。
  const onSite = onlyFake(idx._test.getBackend());
  assert.ok(onSite, '作业在服务端还在 —— 换个站点不等于把作业停掉');
  assert.equal(onSite.session_id, sid, '前提：还是刚才那一条');
  assert.equal(onSite.state, 'enrolled',
    `会话还在跑（当时的 state=${onSite.state}）—— 用户只是换了个站点看，`
    + '这一步绝不能发 goodbye（`abandon()` 一个字都不发给服务端）');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('导出 preferredPort 的插件会被拒绝 —— 那个钩子已经收掉了', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const reg = idx._test.getRegistry();

  // 为什么是"拒绝"而不是"忽略"：静默忽略会让一个旧插件看起来装上了，而它的
  //   选择从头到尾没生效 —— 症状是"我明明写了 18099，它却听在 18080"。
  //   一个导出了不再存在的钩子的插件，就是需要作者改一版的插件。
  putSitePlugin({
    id: mintId(), name: 'stale', version: '1.0.0',
    over: { contributes: { ports: 0, concurrent: false } },
    clientSrc: 'module.exports = { preferredPort() { return 18099; } };\n',
  });
  await reg.reload();

  const hit = reg.errors.find((e) => /preferredPort/.test(e));
  assert.ok(hit, `应当有一条指名 preferredPort 的报错：${JSON.stringify(reg.errors)}`);
  assert.match(hit, /认不得的键/, '而且要说清是"这个键不认识了"');
  assert.equal(reg.list().some((p) => p.name === 'stale'), false,
    '它不该被当成一个可用的插件加载进来');

  resetFixture();
  await reg.reload();
});

// ── 丙组：一个工作区被回收时，它名下的数据一起删 ─────────────────────────────

/**
 * 造一份"插件写在磁盘上的数据"，并返回它在临时 userData 里那个目录。
 *
 * 路径现算（`getPluginDataRoot` + 身份），与 `ctx.dataDir()` 同源 ——
 *   另拼一遍的话，用例守着的会是用户永远拿不到的一个路径。
 *
 * 那一份数据要先真的进配置（工作区那张引用表里的一格）。它不是在
 *    "每个工作区 × 每个插件"上推出来的 —— 数据是开会话时按需建的。少了这一步，
 *    那个工作区名下一份数据都没有，而"删连接该清掉的那一份"根本不存在，
 *    这条用例守的东西就整个落空了（它还会照常绿）。
 */
function makePluginDataDir(idx, pluginName) {
  const P = require('../src/main/plugin-data.js');
  const config = require('../src/main/config.js');
  const cfg = idx._test.getCfg();
  // 取活跃那条，不是列表里第一条：下面那几条用例的现场是
  //   `onlyMyConnection` 摆出来的（用户那条是活跃的），而列表第一条是夹具那条
  //   —— 它自己的工作区跟这些用例要删的东西无关。
  const conn = cfg.connections.find((c) => c.id === cfg.activeConnectionId)
    || cfg.connections[0] || {};
  const plugin = idx._test.getRegistry().list().find((p) => p.name === pluginName);
  assert.ok(plugin && conn.workspaceId, `夹具前提：应当有一个 ${pluginName} 与一个工作区`);
  const made = config.spaceFor(cfg, conn.workspaceId, plugin.id, P.groupOf(plugin), 1);
  assert.ok(made, '夹具前提：那条连接指着的工作区还在');
  const dir = path.join(idx._test.getPluginDataRoot(),
    P.dataDirNameOf(P.identityOf(plugin, made.space)));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'marker'), 'x');
  return { dir, workspaceId: conn.workspaceId, space: made.space, plugin };
}

test('删掉最后一条用某个工作区的连接，那个工作区的两份数据一起清掉', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const P = require('../src/main/plugin-data.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  const conn = await onlyMyConnection(idx);

  const { dir, workspaceId, space, plugin } = makePluginDataDir(idx, 'web-demo');
  const partition = P.partitionOf(P.identityOf(plugin, space));
  assert.equal(space.id, (idx._test.getCfg().spaces.find((x) => x.id === space.id) || {}).id,
    '那一份数据真的在配置里');

  // 分区那一半也要先摆出来。判据（下面）是"盘上那个目录没了"，而一个从来没
  //   建过的路径上，"没了"是永远成立的 —— 少了这一句，那条断言什么也没守。
  // 根跟 `app.getPath('sessionData')` 走，不写死 `userData`：两处各算一遍的话，
  //   这条断言会在一个没人会去碰的目录上通过。
  const partDir = path.join(appPaths.sessionData, 'Partitions',
    P.foldAscii(String(partition).replace(/^persist:/, '')));
  fs.mkdirSync(partDir, { recursive: true });
  fs.writeFileSync(path.join(partDir, 'Cookies'), 'x');

  const r = await invoke('app:deleteConnection', conn.id);
  assert.equal(r.ok, true, JSON.stringify(r));
  await waitUntil(() => !fs.existsSync(dir), '插件数据目录被清掉', 5000);

  assert.equal(fs.existsSync(dir), false, '那份数据目录要跟着工作区一起走');
  // 分区那一半：判据是盘上那个目录没了。从前这里判的是"调过 `clearStorageData`"，
  //   而清一份数据本来就不该去唤醒那个分区 —— 唤醒它正是让 Chromium 攥住目录、
  //   让 Windows 上紧接着的删除必然失败的那一步（用户 2026-10-15 报的那一条）。
  assert.equal(fs.existsSync(partDir), false, '浏览器存储那一半也要清');
  assert.equal(calls.cleared.includes(partition), false,
    `清一份数据不该去唤醒那个分区（唤醒过的：${JSON.stringify(calls.cleared)}）`);

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('会话跑着的时候，它脚下那份数据目录不能被回收清掉', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  await onlyTestConnection(idx);

  const { dir, workspaceId } = makePluginDataDir(idx, 'web-demo');
  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '进入 running', 30000);

  // 这条路径今天够得着，而且每一步都是用户做得到的：
  //   ① 会话跑在 C1 的工作区上 → ② 把活跃连接切成 C2（不动引用计数、不停会话）
  //   → ③ 给 C1 换一个工作区：`isActive` 是假，于是不走 relisten，而 C1 原来那个
  //   工作区的连接引用计数归零。
  //
  //   C2 必须落在另一个工作区上，否则它替 C1 撑着引用计数（新连接默认落进
  //     活跃连接的工作区，所以这里要显式给它一个）。
  //
  //   而"连接引用计数归零"不等于"那个工作区没人用"：那条会话还跑在它指着
  //      的某一份数据上。两层回收各有一条"活会话拿着"的守卫（`pruneWorkspaces` 收
  //      `liveWorkspaceIds`、`pruneSpaces` 收 `liveSpaceIds`），所以那张表和
  //      它指着的那一份都不许动。少了上面那一条，表会在会话脚下消失（数据靠下面
  //      那一条侥幸留着）；少了下面那一条，数据直接没 —— 而症状都只是"页面莫名
  //      其妙坏了"。
  const c2 = await invoke('app:saveConnection',
    { user: 'demo', host: '127.0.0.3', port: 1 });
  await invoke('app:setConnectionWorkspace',
    { connectionId: c2.connection.id, workspaceId: null, confirmDiscard: true });
  await invoke('app:setActiveConnection', c2.connection.id);

  const c1Id = idx._test.getCfg().connections.find((c) => c.id !== c2.connection.id).id;
  const sw = await invoke('app:setConnectionWorkspace',
    { connectionId: c1Id, workspaceId: null, confirmDiscard: true });
  assert.equal(sw.ok, true, JSON.stringify(sw));
  // 换了工作区是那条连接的事 —— 那个工作区本身还在，因为会话还拿着它。
  //    （这条断言从前是反的：那时工作区会被收掉、只剩数据靠 `liveSpaceIds` 留着。
  //      现在两层由同一条规则管，表也不在会话脚下消失了。）
  assert.equal(idx._test.getCfg().workspaces.some((l) => l.id === workspaceId), true,
    '会话还跑在那张表指着的一份数据上 —— 表也不许收');
  assert.equal(ctl.state, 'running', '前提：那条会话还跑着');

  // 少了守卫的后果是静默的：一条正在跑的会话脚下的数据被删掉
  //    （`ssh slurmate` 忽然认证失败、编辑器状态没了），而用户只点过"换工作区"。
  assert.equal(fs.existsSync(path.join(dir, 'marker')), true,
    '会话还跑着，它脚下那份数据一个字节都不能动');

  await invoke('app:stop', { slot: a.slot });
  await waitUntil(async () => !idx._test.getBackend()._occupying().length, '释放', 20000);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('而会话结束之后，同一份必须清得掉（反向的那一半）', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  await onlyTestConnection(idx);

  const { dir, workspaceId } = makePluginDataDir(idx, 'web-demo');
  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '进入 running', 30000);

  await invoke('app:stop', { slot: a.slot });
  await waitUntil(() => !occupiedOf(idx, a.slot), '会话结束', 20000);

  // C2 要落在另一个工作区上（新连接默认落进活跃连接的工作区），否则它替 C1 撑着
  // 引用计数、那个工作区根本不会被回收。
  const c2 = await invoke('app:saveConnection',
    { user: 'demo', host: '127.0.0.3', port: 1 });
  await invoke('app:setConnectionWorkspace',
    { connectionId: c2.connection.id, workspaceId: null, confirmDiscard: true });
  await invoke('app:setActiveConnection', c2.connection.id);

  const c1Id = idx._test.getCfg().connections.find((c) => c.id !== c2.connection.id).id;
  const sw = await invoke('app:setConnectionWorkspace',
    { connectionId: c1Id, workspaceId: null, confirmDiscard: true });
  assert.equal(sw.ok, true, JSON.stringify(sw));
  assert.equal(idx._test.getCfg().workspaces.some((l) => l.id === workspaceId), false,
    '前提：那个工作区真的被回收了');
  await waitUntil(() => !fs.existsSync(path.join(dir, 'marker')), '数据被清掉', 5000);

  // 与上一条必须成对：只钉"跑着的时候留着"，一个"什么都不清"的实现照样绿。
  assert.equal(fs.existsSync(path.join(dir, 'marker')), false,
    '会话结束了，那份数据就该跟着工作区一起走');

  await invoke('app:deleteConnection', c2.connection.id);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('没声明分实例的那一份不跟着任何工作区走', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const P = require('../src/main/plugin-data.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  const conn = await onlyMyConnection(idx);

  // 第三种：要工作区、却没有界面的插件。它照样在磁盘上留一份，
  //   而"属于这一份数据"的判据是 `needsSpace`，不是 `hasSurface`
  //   （后者多一条"有界面"）。抄错那个判据的后果是这一份永远不被回收 ——
  //   而它不会在审计里露头（那张"该有的"表用的正是 `needsSpace`）。
  const headless = putSitePlugin({
    id: mintId(), name: 'headless', version: '1.0.0',
    over: { contributes: { ports: 1, concurrent: true } },
  });
  t.after(() => { resetFixture(); idx._test.getRegistry().reload(); });
  const headlessPlugin = idx._test.getRegistry().list().find((p) => p.name === 'headless');
  assert.ok(headlessPlugin, `夹具没装进去：${JSON.stringify(idx._test.getRegistry().errors)}`);
  assert.equal(fs.existsSync(headless), true, '前提：它真的装上了');
  // 它在那个工作区里也有一份数据（引用表里的一格）—— 判据是 `needsSpace`。
  const { space: headlessSpace } = makePluginDataDir(idx, 'headless');
  const headlessDir = path.join(idx._test.getPluginDataRoot(),
    P.dataDirNameOf(P.identityOf(headlessPlugin, headlessSpace)));
  fs.mkdirSync(headlessDir, { recursive: true });
  fs.writeFileSync(path.join(headlessDir, 'marker'), 'x');

  // web-demo 那一份：属于这个工作区，会被清。
  const cs = makePluginDataDir(idx, 'web-demo');

  // relay-demo 那一份：身份里没有实例段，它不属于任何一个工作区。
  const relayPlugin = idx._test.getRegistry().list().find((p) => p.name === 'relay-demo');
  const relayDir = path.join(idx._test.getPluginDataRoot(),
    P.dataDirNameOf(P.identityOf(relayPlugin)));
  fs.mkdirSync(relayDir, { recursive: true });
  fs.writeFileSync(path.join(relayDir, 'marker'), 'x');

  assert.equal((await invoke('app:deleteConnection', conn.id)).ok, true);

  // 三个方向一起断言 —— 只钉一边的话，"什么都不清"与"什么都清"各能骗过一条。
  assert.equal(fs.existsSync(path.join(cs.dir, 'marker')), false,
    '属于那个工作区的、有界面的那一份要跟着走');
  assert.equal(fs.existsSync(path.join(headlessDir, 'marker')), false,
    '属于那一份数据、但没有界面的那一份也要跟着走 —— 判据是 needsSpace，'
    + '抄成 hasSurface 会让它永远留着，而且审计里看不出来');
  assert.equal(fs.existsSync(path.join(relayDir, 'marker')), true,
    '而不属于任何工作区的那一份绝不能跟着走 —— 它只有一份（relay-demo 的钥匙与 '
    + 'ssh 配置就在里面），删掉它等于把 `ssh slurmate` 改坏');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('磁盘删不动时不把删除本身判成失败，并把它排到下一次启动时清', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  const conn = await onlyMyConnection(idx);

  const { dir } = makePluginDataDir(idx, 'web-demo');
  const dataRoot = idx._test.getPluginDataRoot();
  // 让那个目录删不动：把它的父层设成不可写。
  fs.chmodSync(dataRoot, 0o500);
  const restore = () => { try { fs.chmodSync(dataRoot, 0o700); } catch { /* 尽力而为 */ } };
  // 待删清单跨用例活着（index.js 只 require 一次），所以收尾要把它清干净 ——
  //   留着的话，后面每一条用例都会在一个凭空多出来的待删目录上跑。
  t.after(() => { restore(); idx._test.getPendingRemovals().length = 0; });

  const r = await invoke('app:deleteConnection', conn.id);
  // 抛出去的后果：`commitConfig` 抛穿 IPC，用户看到"删除失败"，而配置其实
  //   已经删了、也存了 —— 一句指不回根因的话，而界面上那一条已经不见了。
  assert.equal(r.ok, true, `清理失败不该把删除本身变成失败：${JSON.stringify(r)}`);
  assert.equal(idx._test.getCfg().connections.some((c) => c.id === conn.id), false,
    '配置那一侧必须真的删掉了');
  assert.equal(fs.existsSync(dir), true, '前提：它真的没被删掉（父层不可写）');

  // 没删掉的那一份要有一条出路 —— 这是这一条用例真正守的东西。
  //   从前它只报一句"未能清干净"就完了：那份数据从此没有任何人去清（下一次对账
  //   会把它再列出来，而用户再点一次拿到的还是同一句）。
  await waitUntil(() => idx._test.getPendingRemovals().some((x) => x.name === path.basename(dir)),
    '要把它登记成"下一次启动时清"', 5000);
  const scheduled = idx._test.getPendingRemovals().find((x) => x.name === path.basename(dir));
  assert.equal(scheduled.place, 'data', '登记的是插件数据那一根');
  assert.ok(scheduled.label, '要带上给人看的那一句（下一次启动那一刻，配置里已经没有它了）');
  await waitUntil(() => noticesOf().some((n) => /下一次启动时清掉/.test(n.text || '')),
    '要有一条说清它被推迟了的提示', 5000);

  // 而它不再出现在下面那份清单里 —— 登记过的东西挪到"还欠着什么"那一格里去了。
  //   少了这一条，界面会死循环：用户点删除、目录没删掉但登记上了、下一轮对账
  //   照旧把它列出来、用户再点一次，而每一次拿到的都是同一句"下一次启动时清掉"。
  const listing = await invoke('app:pluginData');
  assert.equal(listing.rows.some((row) => row.name === path.basename(dir)), false,
    `已登记的目录不再列出来（清单：${JSON.stringify(listing.rows.map((r) => r.name))}）`);
  assert.equal((listing.deferred.items || []).some((x) => x.name === path.basename(dir)), true,
    '而它必须出现在"还欠着什么"那一格里 —— 否则它就成了用户看不见的');

  // 下一次启动那一刻：它不再被占着（这一头由 chmod 演），于是真的删掉。
  //   这一半是"推迟"这个答复的全部兑现处 —— 少了它，登记的只是一张永远不兑现的单子。
  restore();
  const swept = idx._test.sweepPendingRemovals();
  assert.ok(swept.count >= 1, `补删要真的把它删掉：${JSON.stringify(swept)}`);
  assert.equal(fs.existsSync(dir), false, '补删之后那份数据真的没了');
  assert.equal(idx._test.getPendingRemovals().some((x) => x.name === path.basename(dir)), false,
    '删掉了就要从单子上划掉 —— 留着它，每一次启动都会去删一个不存在的目录');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('补删排在启动那一刻，而且排在任何一块界面之前', () => {
  // 这一条判的是次序，而次序是那一手成立的唯一理由：Chromium 只要醒着
  //   （某块插件界面被显示过，或者问过一次分区根），它就攥着那个分区目录里的
  //   句柄到进程结束（Electron 没有销毁 session 的 API），Windows 上被打开的文件
  //   删不掉（EPERM）。启动这一路上还没有任何会话、任何界面，所以那一刻它们是
  //   自由的 —— 挪到窗口之后，这一手就什么也删不掉了。
  //
  // 行为上够不到它：`index.js` 只 require 一次，启动那一趟在测试进程里只发生
  //   一次，而现场要在那之前就摆好。所以这一条读源码，理由写在这里。
  const src = fs.readFileSync(path.join(REPO, 'client', 'src', 'main', 'index.js'), 'utf8');
  const ready = src.indexOf('app.whenReady()');
  assert.ok(ready > 0, '前提：index.js 里还有 whenReady');
  const sweep = src.indexOf('sweepPendingRemovals();', ready);
  const window_ = src.indexOf('new ShellWindow(', ready);
  assert.ok(sweep > ready, '启动那一刻要跑一次补删');
  assert.ok(window_ > ready, '前提：窗口也是那一刻建的');
  assert.ok(sweep < window_,
    '补删必须排在任何一块界面之前 —— 排在后面，被唤醒的分区一个都删不掉');
});

test('删除那条路上不许去唤醒分区（唤醒它正是 Windows 上删不掉的原因）', () => {
  // 用户 2026-10-15 报的现场：点「删除」，拿回的是
  //   `未能清干净：目录未能删掉：EPERM, Permission denied: …\Partitions\…`。
  //   根因是次序 —— 那时删除先 `session.fromPartition(p).clearStorageData()`
  //   再 `rmSync`，而 `fromPartition` 正是让 Chromium 打开那个目录、攥住里面句柄
  //   的动作，于是紧接着的那次删除在 Windows 上必然失败。
  //
  // 这一条守的是"那个动作不许回来"：删除那一簇里不该出现 `fromPartition` 或者
  //   `clearStorageData`。行为上的对照在「删掉最后一条用某个工作区的连接」与
  //   「临时实例结束」两条里（它们断言删除之后 `clearStorageData` 一次都没被调过，
  //   而盘上那个目录真的没了）。
  const src = fs.readFileSync(path.join(REPO, 'client', 'src', 'main', 'index.js'), 'utf8');
  for (const fn of ['removePlaceAt', 'clearOneRow', 'sweepPendingRemovals', 'removeDirChecked']) {
    const at = src.indexOf(`function ${fn}(`);
    assert.ok(at > 0, `前提：index.js 里还有 ${fn}`);
    const end = src.indexOf('\n}\n', at);
    assert.ok(end > at, `前提：找得到 ${fn} 的结尾`);
    assert.ok(!/fromPartition|clearStorageData/.test(src.slice(at, end)),
      `${fn} 里出现了唤醒分区的动作 —— 那正是 Windows 上删不掉的原因`);
  }
});

// ════════════════════════════════════════════════════════════════════════════
//  v0.9 阶段 5：三屏（连接 → 插件 → 作业）
//
//  "不自动连"那一条查在第一个用例里（必须在那儿 —— 启动那一刻只发生一次）。
//    这里查的是第三屏的数据与那三个动作。
// ════════════════════════════════════════════════════════════════════════════

test('作业列表来自服务端（`op:list`），不是本机那张会话表', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);

  // ── 一条活着的都没有时：确实没有（空的），不是"获取失败"（那要报错）──
  let r = await invoke('app:jobs');
  assert.equal(r.ok, true, `这份查询本身应当成功：${JSON.stringify(r)}`);
  assert.ok(Array.isArray(r.jobs), 'jobs 必须是一个数组（不是 null）');
  assert.deepEqual(liveJobs(r), [],
    '还没有活着的作业时，活的那一批是空的（已经结束的那些会照旧留着 —— 服务端也是这样）');

  // ── 起一条，再看 ──
  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  r = await invoke('app:jobs');
  assert.equal(r.ok, true);
  assert.equal(liveJobs(r).length, 1, `应当刚好一条活着的：${JSON.stringify(r.jobs)}`);
  const j = liveJobs(r)[0];

  // 每一格都是界面要用的那一格，而且名字与 panel.js 读的逐字相同。
  for (const k of ['session_id', 'state', 'state_text', 'live', 'job_id', 'partition',
                   'node', 'expires_at', 'job_state', 'service', 'service_kind',
                   'attached', 'slot', 'keeper', 'keeper_text', 'keeper_is_me']) {
    assert.ok(k in j, `作业那一行缺了 ${k}`);
  }
  assert.equal(j.live, true);
  assert.equal(j.attached, true, '刚提交的这一条本机接着它');
  assert.ok(j.slot, '接着的必须给出 slot —— 结束那条路要指名停哪一个');
  // 会话状态译成人话（与作业状态是两张表，见 src/main/sessionstate.js）
  assert.match(j.state_text, /[一-鿿]/, `state_text 要是人话：${j.state_text}`);
  assert.notEqual(j.state_text, j.state, '不该把状态原文当译文发出去');
  // 「谁在看」：提交这条连接就是它的第一个看护者（与守护进程的
  //   `op_submit(client_id)` 同一个位置）。
  assert.equal(j.keeper_is_me, true, `提交者应当是看护者：${JSON.stringify(j)}`);
  assert.equal(j.keeper_text, '本机在看');

  // 决定性的一格：这一屏问的是服务端，不是本机手上那张表。
  //
  //   只把客户端这一侧清掉（模拟"这条作业是在别处提交的、本机还没接上它"），
  //   服务端那条作业一个字不动。作业列表必须照样看得见它 —— 拿本机那张表当答案
  //   的话，用户在这里看到的是"我没有作业了"，而作业正在集群上烧着 GPU。
  for (const rec of [...idx._test.getSessions().values()]) {
    if (rec.controller) await rec.controller.abandon();   // 一个字都不发给服务端
  }
  idx._test.getSessions().clear();
  assert.equal((await invoke('app:states')).sessions.length, 0, '前置：本机手上已经没有它了');

  r = await invoke('app:jobs');
  assert.equal(liveJobs(r).length, 1,
    `作业列表问的是服务端 —— 本机没接着它也必须在：${JSON.stringify(r.jobs)}`);
  assert.equal(liveJobs(r)[0].attached, false, '而 attached 要如实说"本机没接着它"');
  assert.equal(liveJobs(r)[0].slot, null, '没接着就没有槽 —— 动作按钮靠这一格灰掉');

  // 收尾：把它接回来再停掉，免得留给下一条用例。
  await invoke('app:connect', {});
  for (const s of (await invoke('app:states')).sessions) {
    if (s.live) await invoke('app:stop', { slot: s.slot });
  }
  await openUpTo(idx, 1);
});

test('排队中的作业：作业那一屏看得见它，【结束】取消的就是它', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);
  // 夹具的登记延迟默认 8 秒（真集群上的样子）—— 正好把会话按在「排队」上。
  b.enrollDelayMs = 5000;

  // 不 await：`app:start` 只等一小段登记预算（`ENROLL_WAIT_BUDGET_MS`），
  //   而这一条要看的是"还排着队"那一段，先在它返回之前把现场查完。
  const starting = appStart(null, 'web-demo');
  let ctl = null;
  for (let i = 0; i < 200 && !(ctl && ctl.sessionId); i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    ctl = onlyCtl(idx);
  }
  assert.ok(ctl && ctl.sessionId, '前置：提交已经返回 session_id');
  assert.equal(ctl.state, 'queued', '前置：它还在排队');

  const r = await invoke('app:jobs');
  assert.equal(r.ok, true, JSON.stringify(r));
  const row = r.jobs.find((j) => j.session_id === ctl.sessionId);
  assert.ok(row, `排队中的作业必须在作业那一屏上：${JSON.stringify(r.jobs)}`);
  assert.equal(row.state, 'submitted');
  assert.equal(row.live, true);
  assert.equal(row.attached, true, '本机提交的这一条，本机接着它');
  assert.ok(row.slot, '结束那条路要指名停哪一个');
  assert.match(row.state_text, /等待调度/, `状态要照实译：${row.state_text}`);
  assert.equal(row.job_state, 'PENDING', '作业那一侧它还没有开始跑');

  // 【结束】走的就是这一个槽 —— 排队中的也一样。
  const stop = await invoke('app:stop', { slot: row.slot });
  assert.equal(stop.ok, true, JSON.stringify(stop));
  assert.equal(['releasing', 'ended'].includes(ctl.state), true,
    '结束之后它不该还停在排队上：' + ctl.state);
  b.enrollDelayMs = 8000;
});

test('被站点拒掉的提交：不留下一颗死标签，也不留下一份临时数据', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);
  b.debugReap();
  const first = await startRunning(idx, 'web-demo');
  const tempBefore = idx._test.getTempSpaces().size;
  const said = noticesOf().length;

  // 夹具的并发上限是 1（与真站点缺省相同）：第二次提交会被站点拒掉。
  const r = await appStart(null, 'web-demo');
  assert.equal(r.ok, false, `第二次提交应当失败：${JSON.stringify(r)}`);

  const st = await invoke('app:states');
  assert.equal(st.sessions.length, 1,
    `不许留下第二条记录（那是一颗点开才知道为什么的死标签）：${JSON.stringify(st.sessions)}`);
  assert.equal(idx._test.getTempSpaces().size, tempBefore,
    '被拒的那一趟造的临时数据要收掉 —— 留着它一直占着一个端口');
  const msg = noticesOf().slice(said).map((n) => n.text || '').join('\n');
  assert.match(msg, /占着位置|上限/, `站点那句原因要进提示流：${msg}`);

  await invoke('app:stop', { slot: first.slot });
});

test('【接管】只换看护者那一格，会话其余部分一动都不动', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true);
  const before = await invoke('app:jobs');
  const row = liveJobs(before)[0];
  assert.equal(row.keeper_is_me, true, '前置：先得是自己在看');

  // 服务端那一行逐字段记下来 —— 接管之后要比对的是它，不是作业列表
  //   加工过的那一份。作业列表只带客户端要用的那几格，而"接管一个字都不动会话"
  //   这条不变量说的是服务端那一行：`last_hb_at`、`job_id`、`node`、
  //   `service_port`、`tunnel_target`、`state`、`partition` 一个都不许动。
  const srvBefore = { ...onlyFake(b) };

  // ── 造出「另一台电脑在看」（真集群上要两台电脑才看得到这一幕）──
  await invoke('app:debug', 'foreign-keeper');
  let r = await invoke('app:jobs');
  assert.equal(liveJobs(r)[0].keeper_is_me, false);
  assert.equal(liveJobs(r)[0].keeper_text, '另一台电脑在看',
    `三句话里的第二句：${JSON.stringify(liveJobs(r)[0])}`);

  // 第三句：没人在看 —— `keeper` 为空是合法状态（会话是 CLI 提交的
  //   那种），不是"不知道"。它与第二句必须画得不一样：一件是"那台电脑在看着"，
  //   一件是"倒计时已经在跑，谁先认领就是谁的"。
  await invoke('app:debug', 'foreign-keeper', '');
  r = await invoke('app:jobs');
  assert.equal(liveJobs(r)[0].keeper, null, 'keeper 为空就是为空（不是空串、不是 unknown）');
  assert.equal(liveJobs(r)[0].keeper_text, '没人在看',
    `三句话里的第三句：${JSON.stringify(liveJobs(r)[0])}`);
  assert.equal(liveJobs(r)[0].keeper_is_me, false);
  await invoke('app:debug', 'foreign-keeper');            // 换回"另一台电脑在看"

  // ── 接管 ──
  const tk = await invoke('app:takeover', { sessionId: row.session_id });
  assert.equal(tk.ok, true, `接管失败：${JSON.stringify(tk)}`);
  assert.equal(tk.data.keeper, b._client.id);
  assert.equal(tk.data.was, 'demo-other-machine-0001');

  r = await invoke('app:jobs');
  const after = liveJobs(r)[0];
  assert.equal(after.keeper_is_me, true, '接管之后看护者是本机');
  assert.equal(after.keeper_text, '本机在看');

  // 接管只动一格。逐字段比对会话行 —— 动了别的任何一个字，这条功能的
  //   语义就从"换一台电脑看同一个作业"变成"结束并重开"，而那是另一个按钮
  //   （用户已明确："布局之类的不同无所谓，但后台作业是同一个是根本原则"）。
  for (const k of ['session_id', 'state', 'state_text', 'live', 'job_id', 'partition',
                   'node', 'expires_at', 'job_state', 'service', 'service_kind',
                   'attached', 'slot']) {
    assert.deepEqual(after[k], row[k], `接管动了 ${k} —— 它只该动 keeper`);
  }

  // 而服务端那一行是更严的那一半：作业列表里根本没有 `last_hb_at`、
  //   `service_port`、`tunnel_target` 这几格，所以"接管一并把其他条目也改了"
  //   在上面那一轮比对里看不出来。
  //
  //   这里允许两个字段变，而且只有这两个：`keeper`（接管的内容本身）与
  //     `last_hb_at`（客户端在接管成功之后补的那一次心跳 —— 守护进程刻意
  //     没有在 op 里顺手刷新它，代价是"在 1800 秒大限前 40 秒才点接管"有一个窄
  //     窗口，那一半补在客户端，见 index.js 的 app:takeover）。
  const srvAfter = onlyFake(b);
  const changed = Object.keys(srvBefore).filter(
    (k) => k !== 'last_hb_at' && !k.startsWith('_')
      && JSON.stringify(srvBefore[k]) !== JSON.stringify(srvAfter[k]));
  assert.deepEqual(changed, [],
    `接管动了服务端那一行的这几个字段：${changed.join('、')} —— 它只该动 keeper 与那一次心跳`);
  // `keeper` 不在上面那个清单里，因为「另一台电脑在看」是覆盖层
  //   （`debugForeignKeeper`），它不写进会话行 —— 所以行上那一格从头到尾都是本机。
  //   "它真的换人了"这件事由下一段（走 op 本身、行上那一格真的是别人）来证。
  assert.equal(onlyFake(b).keeper, b._client.id, '这一层的覆盖撤掉之后，行上是本机');
  assert.ok(srvAfter.last_hb_at >= srvBefore.last_hb_at,
    '客户端补的那一次心跳只能让时刻往前走，不能往回拨');

  // 而"接管本身只动一格"要单独验一次 —— 走服务端那条 op，
  //   不经过客户端那层包装。这两件事必须分得开：
  //     · op 只改 keeper（连 `last_hb_socket` 都不碰）—— 守护进程那一侧的
  //       不变量。碰了的话，"新看护者要等它自己下一次心跳才真的接手"这件事
  //       就被掩盖了，而那条窄窗口正是客户端要补的那一格。
  //     · 客户端补心跳是另一条请求，不是接管的一部分。
  //   这一段的看护者是真的写在会话行上（不是那一层覆盖）：直接改掉它，
  //     于是"这一格换人了没有"在行本身上看得出来。
  onlyFake(b).keeper = 'demo-other-machine-0001';
  //   心跳时刻也要先按到一个一眼看得出是旧的值上。不这么做的话，
  //     "接管一并把 `last_hb_socket` 刷成现在"这个改动在这一秒里看不出来
  //     （`nowSec()` 是一秒的分辨率，而这一整段跑在同一秒内）—— 变异验证实测：
  //     用当前时刻当基准时，那条变异一次都不红。按到一小时前之后，任何"一并刷新"
  //     都会留下一个差一小时的痕迹。
  onlyFake(b).last_hb_at = Math.floor(Date.now() / 1000) - 3600;
  const srv2Before = { ...onlyFake(b) };
  const raw = await b.rpc({ op: 'takeover', session_id: row.session_id });
  assert.equal(raw.ok, true, `直接调 op 失败：${JSON.stringify(raw)}`);
  assert.equal(raw.data.was, 'demo-other-machine-0001');
  const srv2After = onlyFake(b);
  const changed2 = Object.keys(srv2Before).filter(
    (k) => k !== 'keeper' && !k.startsWith('_')
      && JSON.stringify(srv2Before[k]) !== JSON.stringify(srv2After[k]));
  assert.deepEqual(changed2, [],
    `\`takeover\` 这条 op 动了这几个字段：${changed2.join('、')} —— `
    + '它只该动 keeper（连 last_hb_socket 都不许碰）');
  assert.equal(srv2After.keeper, b._client.id, '而那一格必须真的换了人');

  await invoke('app:debug', 'foreign-keeper', false);
  await openUpTo(idx, 1);
});

test('端到端：点「连接」之后，作业列表里就看得见那些还在跑的作业', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);

  // ── 模拟"客户端进程没了再起来"：只清客户端这一侧，服务端那条作业还在跑 ──
  //   （这与「崩溃重连」那条用例的前半段是同一件事，只是这里不走 reattach()，
  //    走的是用户点「连接」那条路。）
  for (const rec of [...idx._test.getSessions().values()]) {
    if (rec.controller) await rec.controller.abandon();   // 一个字都不发给服务端
  }
  idx._test.getSessions().clear();
  assert.equal((await invoke('app:states')).sessions.length, 0, '前置：本机手上已经没有它了');

  // 给假后端的每一次 RPC 加一点延迟。这一格是这条用例的全部要害：
  //   没有它，"连接先返回、接回在后台"与"两件事一起做完"在几十微秒里分不出来。
  const latency0 = b.rpcLatencyMs;
  b.rpcLatencyMs = 40;
  let res;
  try {
    res = await invoke('app:connect', {});
  } finally {
    // 还原成它原来的值，不是写死一个 0 —— 假后端的缺省就是 40ms（贴近真实的
    // exec channel 开销），写死 0 会把后面那些用例一起加速，而它们的时间假设
    // 是照着 40ms 定的。
    b.rpcLatencyMs = latency0;
  }
  assert.equal(res.ok, true, `连接失败：${JSON.stringify(res)}`);

  // 连接一成功就交还界面（用户 2026-10-19：不要再停在主页上等会话）。
  //   此刻接回还在后台，上栏是空的 —— 这正是要的，界面已经可用。
  const st0 = await invoke('app:states');
  assert.equal(st0.sessions.filter((x) => x.live).length, 0,
    '连接返回时接回还没做完 —— 它不该排在用户点「连接」这条路前面');

  // 而它会自己接上来；接上之后作业列表里也看得见、并且是本机接着的。
  await waitUntil(() => idx._test.getSessions().size === 1
    && [...idx._test.getSessions().values()]
      .some((r) => r.controller.state === 'running'), '后台把会话接回来', 20000);

  // 而作业列表那一屏（第三屏的数据）也应当看得见它，且是本机接着的。
  const j = await invoke('app:jobs');
  assert.equal(j.ok, true);
  assert.equal(j.jobs.filter((x) => x.live && x.attached).length, 1,
    `作业列表里也应当看得见、并且是本机接着的：${JSON.stringify(j.jobs)}`);

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('连着的时候再点一次「连接」：已经在手上的那几条不会再接一遍', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 2);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);

  const map = idx._test.getSessions();
  const slotsBefore = [...map.keys()].sort();
  const sidsBefore = [...map.values()]
    .map((r) => r.controller && r.controller.sessionId).sort();

  // 再连一次 —— 用户在连接列表上又点了一下「连接」，或者换了一条连接又换回来。
  //   服务端那条会话从头到尾都在跑，所以 `op:list` 一定会列出它；而本机已经在
  //   管它了。这正是 v0.9 新加的那道守卫要拦的现场。
  const r = await invoke('app:connect', {});
  assert.equal(r.ok, true, `再连一次失败：${JSON.stringify(r)}`);

  assert.deepEqual([...map.keys()].sort(), slotsBefore,
    '本机已经在管的那几条不许再接一遍：接第二遍时 `reattachOne` 会看到基础槽'
    + '已被占，于是给它发一个临时实例（另一个工作区、另一个端口、另一份存储）——'
    + '同一个 session_id 上从此挂着两个 controller、两条心跳，标签栏多一条，'
    + '而两边看起来都对');
  assert.deepEqual([...map.values()].map((x) => x.controller && x.controller.sessionId).sort(),
    sidsBefore, 'session_id 也不许多出一个');
  assert.equal(idx._test.sessionAt(a.slot).controller, ctl,
    '原来那条 controller 必须原样留着 —— 换掉它等于把它那条心跳丢了');

  await openUpTo(idx, 1);
});

test('没连上的时候问作业列表，说"获取失败"，不是"你没有作业"', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);

  // 守护进程不可达 —— 真集群上这一幕是登录节点抽风，而它最容易犯的错就是
  // 把失败吞成一个空数组（于是界面说"你没有作业"，而作业还在跑）。
  await invoke('app:debug', 'daemon-down');
  try {
    const r = await invoke('app:jobs');
    assert.equal(r.ok, false, `获取失败就不能报 ok：${JSON.stringify(r)}`);
    assert.ok(r.error, '必须带上原因 —— 否则界面只能显示一个空列表');
  } finally {
    await invoke('app:debug', 'reset');
  }
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

// ════════════════════════════════════════════════════════════════════════════
//  v0.9 阶段 6：四个动作里剩下的那两个（【临时离开】/【断开】）
//
//  【结束】与【接管】在阶段 5 就接上了（它们住在作业列表那一屏上）。这里查的是
//  连接级那一对，加上"闪断不算离开"那条分工。
//
//  这三条用例守的是同一件事的三种问法：一条作业在服务端归谁看着，以及
//     "本机不再看着它"之后它会不会被误杀。
// ════════════════════════════════════════════════════════════════════════════

test('【临时离开】：本机走开，看护者与作业一个字都没动', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);

  // 先显式打一拍，而且等它落地，再记基准。
  //    入会时那一次心跳是异步的（`_startHeartbeat()` 里那次 `_beat()` 没人
  //    await），所以"state 变成 running"并不等于"心跳已经落过地"。不等它，
  //    下面那次逐字段比对会把那一次心跳算成"临时离开干的事"—— 症状是本条
  //    用例红在 `last_hb_at` 上，而它指的方向完全是错的。
  await ctl.heartbeatNow();
  const before = { ...onlyFake(b) };
  assert.equal(before.keeper, b._client.id,
    '前置：提交这条连接的就是它第一个看护者（守护进程 `op_submit(client_id)` 那一格）');

  const r = await invoke('app:leave');
  assert.equal(r.ok, true, `临时离开失败：${JSON.stringify(r)}`);
  assert.deepEqual(r.left.cleared, [], '离开不再向服务端取得或放开任何一格');

  // ── 服务端那一行：一个字都没动 ──
  const after = onlyFake(b);
  assert.ok(after, '作业必须还在 —— 临时离开不是结束');
  assert.equal(after.keeper, before.keeper,
    '看护者仍然是本机 —— 临时离开只是本机走开，不是把管理权交出去'
    + '（2026-10-21 用户定：回来重连要直接接回，不该再点一次接管）');
  assert.equal(after.state, 'enrolled',
    '会话还在跑 —— 这就是它与【断开】的全部差别');
  const changed = Object.keys(before).filter((k) => !k.startsWith('_')
    && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  assert.deepEqual(changed, [],
    `临时离开动了这几格：${changed.join('、')} —— 它一格都不该动`
    + '（本机走开，服务端那边没有任何事发生）');

  // ── 本机这一侧：记录一条都不留，连接也拆了 ──
  assert.equal((await invoke('app:states')).sessions.length, 0,
    '用户已经回到列表了，本机不该还留着一个没有心跳在跑的记录');
  assert.equal(b.connected, false, '离开＝回列表，连接不该还挂着');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('闪断（连接掉了，没点任何按钮）， 看护者保留，重连之后接着续命', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  const sid = onlyFake(b).session_id;
  assert.equal(onlyFake(b).keeper, b._client.id, '前置：提交者就是看护者');

  // ── 闪断：连接直接掉了，客户端一个字都没发出去 ──
  //   这是断电 / 合盖 / 网线被拔 / sshd 抖一下在客户端这一侧的形状，也是它与
  //     【临时离开】的全部分工：那边有一条显式的 `leave`，这边什么都没有。
  //
  //   说清这条用例证得了什么、证不了什么：它证的是"连接掉了一次之后，
  //     服务端那一格没有被本机动过"（本机没有可以清空它的代码路径 —— 唯一
  //     会发 `leave` 的地方是 `app:leave`）。它证不了"闪断期间心跳发不出去"：
  //     假后端的 `rpc()` 不看 `_connected`，所以那条路上的心跳照旧成功。那一半
  //     在 `suspended.test.mjs` 里单独验（传输失败，不接管、继续重试）。
  await b.close();

  assert.equal(b.connected, false, '前提：连接真的断了');
  assert.equal(onlyFake(b).keeper, b._client.id,
    '闪断不清空看护者 —— 若清了，一次网络抖动就等于一次"我不看了"，'
    + '而用户回来时作业已经在回收路上了');
  assert.equal(onlyFake(b).state, 'enrolled', '会话本身也一个字都不动');

  // ── 重连：心跳必须接着续，而不是从此没有人在看这条作业 ──
  await ensureConnected(idx);
  const ctl2 = idx._test.sessionAt(a.slot).controller;
  assert.ok(ctl2, '重连之后那条 controller 应当还在本机手上（闪断不动本机的记录）');
  onlyFake(b).last_hb_at = Math.floor(Date.now() / 1000) - 3600;
  await ctl2.heartbeatNow();

  assert.ok(onlyFake(b).last_hb_at > Math.floor(Date.now() / 1000) - 60,
    '重连之后心跳必须继续推进 —— 停在这里的后果是 1800 秒之后作业被 scancel，'
    + '而界面上一切正常（"上次心跳"会越走越远，而那是唯一看得见的痕迹）');
  assert.equal(onlyFake(b).keeper, b._client.id, '看护者从头到尾都是本机');
  assert.equal(onlyFake(b).session_id, sid, '还是同一条会话，不是新提交的');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('被接管之后又点【接管】：本机是真的把它拿回来了', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  const sid = onlyFake(b).session_id;

  // ── 造出「另一台电脑把它拿走了」，而且走心跳那条真路 ──
  //   `foreign-keeper` 只改服务端那一格，本机还照常心跳，它会收到 `ignored:
  //   not_keeper` —— 这正是真集群上发生的那件事（也是客户端认出"我被接管了"的
  //   唯一信号）。
  await invoke('app:debug', 'foreign-keeper');
  await ctl.heartbeatNow();
  assert.match(ctl.suspended || '', /接管/, '前置：本机先认出被接管');

  // ── 点【接管】把它拿回来 ──
  onlyFake(b).last_hb_at = Math.floor(Date.now() / 1000) - 3600;
  const tk = await invoke('app:takeover', { sessionId: sid });
  assert.equal(tk.ok, true, `接管失败：${JSON.stringify(tk)}`);

  assert.equal(ctl.suspended, null,
    '接管成功之后本机必须真的把它拿回来 —— `suspend()` 是一个终态，'
    + '若不撤销它，界面会一直说"已被另一台电脑接管"，而心跳一直不发');
  assert.notEqual(ctl._hbTimer, null, '心跳必须回来');
  assert.ok(onlyFake(b).last_hb_at > Math.floor(Date.now() / 1000) - 60,
    '而且接管成功之后立刻补的那一拍要真的落地 —— 它被 `_beat()` 顶上那道'
    + '若闸挡掉，"在 1800 秒大限前 40 秒才点接管"那个窄窗口就原样留着');
  assert.equal(onlyFake(b).keeper, b._client.id, '服务端那一格也换回来了');

  await invoke('app:debug', 'foreign-keeper', false);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('常驻通道没建起来时，接管在本地就说明白', async (t) => {
  // 2026-11-02 真机：降级到 exec 之后，接管必然失败 —— 身份（client）只在
  //   常驻通道上报。用户看到的是守护进程那句内部术语（「这条连接没有自报
  //   身份」），既不知道原因，也不知道下一步该做什么。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);
  // 真实后端上 resident 是三态属性；假后端只有一个 getter，所以在这里
  //   盖一个自有属性上去 —— 之后 app:takeover 就走那一道闸。
  Object.defineProperty(b, 'resident', { value: false, configurable: true });
  t.after(() => { delete b.resident; });

  const tk = await invoke('app:takeover', { sessionId: 'no-such-session' });
  assert.equal(tk.ok, false);
  assert.equal(tk.error.kind, 'no_resident',
    `要让用户看到原因，而不是站点那边的内部术语：${JSON.stringify(tk)}`);
  assert.match(tk.error.detail, /常驻通道/);
  assert.match(tk.error.detail, /重试/, '还要说清它会不会自己好');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('被接管的那条在那边结束了：本机跟着走到「已结束」，那句话也跟着换', async (t) => {
  // 用户 2026-10-28 的现场：在另一台电脑上接管，那边把作业结束掉之后，
  //   这台一直写着「被接管」与「运行中」。根因是 `suspend()` 把对账跟心跳一起
  //   停了 —— 而这台机器从此再没有一条路能知道那边结束了。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);

  // 另一台电脑把它拿走了，本机从心跳应答里认出来。
  await invoke('app:debug', 'foreign-keeper');
  await ctl.heartbeatNow();
  assert.ok(ctl.suspended, '前置：本机认出它归另一台电脑');
  assert.match(ctl.snapshot().suspended, /运行中|仍在运行/,
    '前提：刚放手时作业还在跑');

  // 那边把作业结束掉：服务端那一行到终态（`status` 仍然按会话号答得出来，
  //   这是本机还能知道这件事的前提 —— 那一格不认看护者）。
  await invoke('app:debug', 'reap');
  const row = b._sessions.find((s) => s.session_id === ctl.sessionId);
  assert.equal(row.state, 'released', '前置：服务端那一行已经是终态');

  // 对账的钟每 60 秒叫它一次；这里直接叫那一趟，验的是它之后一路到界面。
  await ctl._statusOnce();

  const snap = ctl.snapshot();
  assert.equal(snap.state, 'ended', '那边结束了，本机也要走到结束');
  assert.match(snap.suspended, /结束/, `那句话要换成"结束了"：${snap.suspended}`);
  assert.equal(/仍在运行/.test(snap.suspended), false,
    '「作业仍在运行」此刻是一句假话 —— 用户会照着它去重新提交一个');
  assert.equal(snap.error, null, '别人正常的收尾不是一次出错');

  const w = idx._test.getWindow();
  await waitUntil(() => w._sessions.every((x) => !x.live),
    '窗口那一层把这条会话算成「已结束」');

  await invoke('app:debug', 'foreign-keeper', false);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('另一台电脑正在看的作业：关窗不数它，断开也不碰它', async (t) => {
  // 用户 2026-10-18 的第三种重登录：在一台电脑上接着站点、开着插件，到另一处
  //   用另一台电脑连上来。接管是作业级的 —— 没被接管的那些仍然归老电脑，
  //   这台机器关窗、断开都不该碰它们。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);

  // 造出「另一台电脑在看它」，走心跳那条真路。
  await invoke('app:debug', 'foreign-keeper');
  await ctl.heartbeatNow();
  assert.ok(ctl.suspended, '前置：本机认出它归另一台电脑');

  const w = idx._test.getWindow();
  assert.ok(w._sessions.length > 0, '前置：窗口那一层收到了会话');
  // 窗口那一份是异步推过去的（`onSessionChange`），等它反映出来再判。
  await waitUntil(() => w._sessions.every((x) => !x.live),
    '窗口那一层把这条会话算成「本机没在看」');
  assert.equal(w._sessions.every((x) => !x.live), true,
    '本机没在看的会话不该被数进「关窗会结束」—— 关掉这台电脑不会结束老电脑的作业');

  // 断开走的是同一个 `stopAllSessions`：一条 goodbye 都不许发。
  const dis = await invoke('app:disconnect');
  assert.equal(dis.ok, true, JSON.stringify(dis));
  assert.equal(['releasing', 'released', 'expired', 'rejected']
    .includes(onlyFake(b).state), false,
    '被另一台电脑看着的作业仍在集群上跑 —— 这台机器断开不许 goodbye 它');

  // 重连之后再点【临时离开】：服务端那一格一个字都不该动。
  await connectDemo(idx);
  await waitUntil(() => idx._test.getSessions().size > 0, '重新接上那条会话');
  const keeperBefore = onlyFake(b).keeper;
  const lv = await invoke('app:leave');
  assert.equal(lv.ok, true, JSON.stringify(lv));
  assert.equal(onlyFake(b).keeper, keeperBefore,
    '临时离开不许动看护者（无论那是本机的还是另一台的）');

  await invoke('app:debug', 'foreign-keeper', false);
  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('【断开】是【临时离开】的反面：它真的把作业停掉', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);

  const r = await invoke('app:disconnect');
  assert.equal(r.ok, true, `断开失败：${JSON.stringify(r)}`);

  // 紧接着查，不等任何东西：假站点把 `releasing` 置成 `released` 是 1.6 秒之后
  //   的事，而这里要的是那一刻的行（`_occupying()` 会把已结束的滤掉）。
  const row = onlyFake(b);
  assert.ok(row, '断开之后那条会话应当还在释放流程里 —— 马上查，别等那个 1.6 秒的定时器');
  assert.ok(['releasing', 'released'].includes(row.state),
    `断开必须把作业停掉（它发的是 goodbye）：${row.state}`);
  // 而看护者还在本机名下 —— 这一格是"断开没有一并走 leave 那条路"的
  //    证据，也是这两个按钮唯一一个能把它们分开、又不依赖"数一数发了几条请求"
  //    的判据（数请求在任何一次重试或改道之后都会失效）。
  assert.equal(row.keeper, b._client.id,
    '断开不许连带发一条 leave —— 发了它，断开就和【临时离开】长得完全相同了');
  assert.equal(b.connected, false);

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

// ── v0.11 阶段 2+3 · 第三层：站点侧的插件问题与同名 ─────────────────────────
//
// 这四条的判据都是那条线通没通，不是某个函数的返回值。账本 F35 的教训：
//   `audit()` 算出 `allUnknown`、用例绿着，而那一句提示永远到不了界面 ——
//   因为 `app:pluginData` 的回包里根本没有那个字段。变异打红的是函数，不是线。

test('F22：站点报的 `problems` 必须一路到界面（算出来了没送出去 = 又一个 F35）', async (t) => {
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
  });
  await invoke('app:debug', 'reset');

  // 站点上有一条没能加载的包。文案照守护进程 `scan_plugins()` 那一条的形状写
  // （多行、带站点上的路径）—— 界面原样显示它，一个字都不改写。
  const line = '/opt/slurmate/plugins/old：这是一个目录，不是一个插件包。'
    + '站点上的插件只能是 *.splug 文件 —— 它既不会被分发、也不会被读到。';
  idx._test.getBackend().debugPluginProblems([line]);

  // 走真的那条线：`op_plugins` → `loadPlugins()` → `sitePlugins` →
  //   `pluginsView()` → 回包。分段断言（比如直接读 `getPluginsView()`）会漏掉
  //   "中间某一节把它丢了" —— 而那正是 F35 的形状。
  const r = await invoke('app:partitions');
  assert.deepEqual(r.plugins.problems, [line],
    '站点报的 problems 必须出现在递到界面的那份视图里。'
    + `实际拿到 ${JSON.stringify(r.plugins.problems)}。少了它，运维在客户端上看到的`
    + '仍然只是「本站没有这个插件」，而真相是「本站有个包装坏了」——'
    + '排查方向从第一步就是错的。');
});

test('同名不同 id 的两条站点插件都进视图 —— 按短名收表会静默丢一条', async (t) => {
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
  });
  await invoke('app:debug', 'reset');

  // 造"同名、不同 id"的现场：短名撞上仓库里真的 web-demo，id 是假站点
  //   自己那一个（`DEMO_EXTRA_ID`）。这是合法的一种站点 ——
  //   两个不同的插件可以同名，配置文件名写 `<id>.conf` 就分得开。
  idx._test.getBackend().debugAddSitePlugin('web-demo', '另一个示例');

  await withSitePlugins([], async () => {
    const r = await invoke('app:partitions');
    const cs = (r.plugins.missing || []).filter((m) => m.name === 'web-demo');
    assert.equal(cs.length, 2,
      `站点报了两条 web-demo（两个 id），本机一条都没有，两条都该在 missing 里。`
      + `实际 ${cs.length} 条：${JSON.stringify(cs)}。`
      + '按短名收表，后一条会盖掉前一条 —— 界面上凭空少一个插件，'
      + '而没有任何一句话解释它去哪了（`missing` 也用的是同一张表，所以它同样少报）。');
    assert.equal(new Set(cs.map((x) => x.id)).size, 2,
      '前置：这两条的 id 必须真的不同（同 id 是另一件事，见 scan_plugins）');
  });
});

test('短名有歧义时不替用户选择一个，而是把那几个 id 摆出来', async (t) => {
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
  });
  await invoke('app:debug', 'reset');
  idx._test.getBackend().debugAddSitePlugin('web-demo', '另一个示例');

  // 先让 `sitePlugins` 带上那两条（它来自连接时的 `op:plugins`，不是现算的）。
  await invoke('app:partitions');

  const before = noticesOf().length;
  const r = await appStart({}, 'web-demo');
  assert.equal(r.ok, false, '短名指不出是哪一个，必须在提交之前拦下，不许选择一个');
  const said = noticesOf().slice(before).map((n) => n.text).join('\n');
  assert.match(said, /都叫/, `要说清是短名撞了（不是"不认识这个插件"）：${said}`);
  assert.match(said, /01M2/,
    `而且要把那几个 id 摆出来 —— 用户/管理员只有靠它才分得清是哪两个：${said}`);
});

test('站点版本漂移那句话按 id 认亲 —— 若短名撞了它会指错对象', async (t) => {
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
  });
  await invoke('app:debug', 'reset');

  // 池里装着另一个插件：短名也叫 web-demo，但 id 与站点报的那个不是一回事
  //   —— 这是合法的（两个不同的插件可以同名，配置里用 id 各配一块）。
  const mine = '01M2JKM1M1M1M1M1M1M1M1M1M9';
  setSitePlugins([]);                       // 先清干净：池里只留下面这一个
  putSitePlugin({ id: mine, name: 'web-demo', version: '2.0.0' });

  // 站点报的是它那个 web-demo（仓库里的真插件，1.0.0）。
  await invoke('app:partitions');

  const before = noticesOf().length;
  await appStart({}, 'web-demo');
  const said = noticesOf().slice(before).map((n) => n.text).join('\n');

  assert.doesNotMatch(said, /站点那边/,
    '本机这一份与站点报的那个 web-demo 是两个不同的插件（id 不同），'
    + '只是短名撞了。按短名若认亲，这里会拿站点那条的版本号说出'
    + '「站点那边是 1.0.0 版，本机这一份是 2.0.0 版」—— 那是一句指错对象的提示，'
    + '它把用户指去升级一个本来没问题的插件。'
    + `实际说了：${said}`);
  // 这条判据不是在说"没跑到也对"：它要真的走到 `warnVersionDrift` 那一格，
  //   而"走到了"由变异验证回答 —— 把那一处改回按短名找，这条当场红。
});

test('两条边栏：停靠滑出、移开收起、点一次钉住（钉住之后鼠标走了也留着）', async (t) => {
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
    calls.cursor.x = 0; calls.cursor.y = 0;
  });
  await invoke('app:debug', 'reset');

  const before = calls.views.length;
  await invoke('app:hover', { side: 'left' });
  assert.equal(calls.views.length, before + 1, '浮窗那一层是懒建的：头一次停靠才建');
  const view = calls.views[calls.views.length - 1];
  assert.equal(view._visible, true, '停靠之后它要露出来');

  // 摆位是算出来的（`layout.js`）而不是写死的：窗口 1280×860，左栏 10px，
  //   浮窗 340px。这一条把"算式"与"真的发了这个 bounds"接上 ——
  //   `layout.test.mjs` 判的是算式本身。
  assert.deepEqual(view._bounds, { x: 10, y: 30, width: 340, height: 830 },
    '浮窗要贴着左栏的内侧、在状态条下面');
  // 而它自己的页面收到了"开着"这一句 —— 少了它，那一页是空的。
  const st = (view.webContents.handlers['send:hover:state'] || []).pop();
  assert.ok(st && st.open === true && st.side === 'left', '要告诉浮窗那一页它开着');

  // 鼠标走开 → 收起。这条判据只能这样造：浮窗是原生视图，鼠标一进它，
  //   边栏那一格就再也收不到事件了 —— 靠 `mouseleave` 关的话浮窗会闪一下就没了。
  calls.cursor.x = 640; calls.cursor.y = 400;
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(view._visible, false, '鼠标移开之后要收起来');

  // 钉住：再停靠一次，然后点一下（`pin: true`），鼠标走开也不收。
  await invoke('app:hover', { side: 'left' });
  await invoke('app:hover', { side: 'left', pin: true });
  assert.equal(view._visible, true);
  calls.cursor.x = 640; calls.cursor.y = 400;
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(view._visible, true,
    '钉住之后鼠标走了也要留着 —— 输出那一块要滚动、要选中复制，'
    + '鼠标一移开就没了，那两件事都做不了');

  // 而它仍然收得掉：再点一下（`pin: true` 是切换）。
  await invoke('app:hover', { side: 'left', pin: true });
  assert.equal(view._visible, false, '再点一次要能收起来');
});

test('浮窗的收 / 放，窗口那一侧记得住（`hoverOpenSide` 是"要不要推数据"的判据）', async (t) => {
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
    calls.cursor.x = 0; calls.cursor.y = 0;
  });
  await invoke('app:debug', 'reset');
  const shell = idx._test.getWindow();

  assert.equal(shell.hoverOpenSide(), null, '没停靠过任何一边时是收着的');
  await invoke('app:hover', { side: 'left' });
  // 这一格是承重的：`refreshSite` / 后端状态变化都拿它判"要不要把数据推过去"。
  //   它答错的表现是"浮窗开着，而里面永远是空的" —— 因为推的时候以为没人看。
  assert.equal(shell.hoverOpenSide(), 'left');
  await invoke('app:hover', { side: null });
  assert.equal(shell.hoverOpenSide(), null, '收起之后要答 null');

  // 不认的边：拒绝，而不是当成左边。含混地兜底会让一个拼错的 side 静默地
  // 打开另一半，而"打开的不是我要的那块"在界面上看起来像数据错了。
  const bad = await invoke('app:hover', { side: 'middle' });
  assert.equal(bad.ok, false);
  assert.equal(shell.hoverOpenSide(), null);
});

test('左栏那个圆点的三态：正常 / 获取失败 / 断开 —— 而且"获取失败"不许画成"正常"', async (t) => {
  const idx = require('../src/main/index.js');
  t.after(async () => { Module._load = origLoad; cleanupSiteState(idx); });
  await invoke('app:debug', 'reset');

  /** 左栏那个点的三态是主进程算好推来的（`ui:site`）。取最后一条。 */
  const dot = () => {
    const all = calls.windows[0].webContents.handlers['send:ui:site'] || [];
    return all.length ? all[all.length - 1].state : null;
  };

  const c = await testConn();
  assert.equal((await invoke('app:connect', { connectionId: c.id })).ok, true,
    '前置：连上假站点');

  // ① 一切正常
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(dot(), 'ok', '链路活着、站点也答得上话 —— 绿灯');

  // ② 站点答得上话、但那几格获取失败 —— 这一点必须是"没问到"，不是"正常"
  //
  // 这一条是这一格存在的理由：把"没问到"画成"正常"，用户看到的是一颗
  //    安稳的绿点，而底下那几格写着「获取失败」。而真正的原因（守护进程问不到
  //    控制器）在界面上一个字都没有。
  //
  //    这一条真的抓到过缺陷：第一版的判据是"有没有 data" —— 而
  //      `debugClusterMissing()` 让守护进程照常答 `ok:true`、只是少了
  //      `health` 那一格，于是那颗点绿灯照亮。修法在 `siteDotState()` 里：
  //      控制器那一格缺席判 `na`。
  //
  //    怎么让它重问一次：轮询是 30 秒一拍，用例等不起；而"打开浮窗补一次"
  //      那条路（`refreshSiteIfStale`）有 5 秒的陈旧阈值 —— 刚连上就打开，
  //      它故意不重问。所以这里走重连：断、连，链路那一次 false→true
  //      会补问一次（`backend.on('state')` 里那一句）。那是真的代码路径，
  //      不是为用例开的缝。
  const back = idx._test.getBackend();
  back.debugClusterMissing();
  await invoke('app:disconnect');
  assert.equal((await invoke('app:connect', { connectionId: c.id })).ok, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(dot(), 'na',
    '站点答话但那几格获取失败 —— 这一点必须是"没问到"，不是"正常"');

  // ③ 断开 —— 与"获取失败"是两句话（一个是对面真的没了，一个是我们没问到）
  await invoke('app:hover', { side: null });
  await invoke('app:disconnect');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(dot(), 'bad', '断开之后那个点必须是红的');
});

test('建作业日志目录：连接时不说，提交那一步才说 —— 而且只有站点明确说建不出来才拦', async (t) => {
  // 这一步挡的是一个只能由真集群回答的失败：`sbatch -o <日志目录>/slurm-%j.out`
  //    的父目录是 Slurm 在跑作业脚本之前打开的，而作业脚本自己那一次
  //    `mkdir -p` 排在它后面。目录不存在，那一次提交连启动都启动不了。
  //    守护进程建不了它（共享家目录对它只读），所以这一步落在客户端：
  //    `backend-ssh.js` 的 `prepare()`，在 `_openOnce` 的 ready 里。
  //
  // 这一条只验"谁在说、拦不拦"那一半。而"真的发了那条命令"、"发起但不等它"
  //   在 `backend-ssh.test.mjs` 里 —— 那里有 SSH 那一层的桩，这里没有。
  const idx = require('../src/main/index.js');
  const ssh = require('../src/main/backend-ssh.js');
  const back = idx._test.getBackend();
  t.after(async () => {
    Module._load = origLoad;
    // 下面是"这一次答什么"的替身 —— 删掉这个自有属性，原型上那个默认实现就回来了。
    delete back.ensurePrepared;
    cleanupSiteState(idx);
  });

  // 两个后端都必须有这个方法。写成"调用方去 typeof 一下"的话，
  //   下一个忘了实现它的后端会静默地跳过这一步 —— 而症状要到用户提交
  //   作业时才出现，隔着一个失败作业。
  const { Backend } = require('../src/main/backend.js');
  assert.equal(typeof Backend.prototype.ensurePrepared, 'function',
    '接口上要有它，子类才有内容可覆盖');
  assert.equal(typeof back.ensurePrepared, 'function', '假后端也要有（继承的默认实现即可）');
  assert.equal(typeof ssh.SshBackend.prototype.ensurePrepared, 'function');
  // 而"真的把那条命令发出去"是 SSH 后端自己的事：连接那一刻发起
  //   （`beginPrepare()`），提交之前等它（`ensurePrepared()`）。
  assert.equal(typeof ssh.SshBackend.prototype.prepare, 'function');
  assert.equal(typeof ssh.SshBackend.prototype.beginPrepare, 'function');

  await openUpTo(idx, 2);
  await connectDemo(idx);
  const c = await testConn();

  // ── 一、连接那一刻：一个字都不说 ──
  //
  // 连接时那一次是【热身】（`backend-ssh.js` 的 `_openOnce` 里那个
  //   `beginPrepare()`），它的结果没有人收。在那一刻报的症状是：用户看到一条
  //   "失败"，而目录其实是有的 —— 真机 2026-10-16 就是这样（客户端报超时，
  //   而目录真的建出来了）。所以这里用最坏的那种替身来证：连"站点明确说了建不
  //   出来"这一种都不在连接时说，别的更不必说。
  back.ensurePrepared = async () => ({ ok: false, definite: true,
    error: '建作业日志目录失败（rc=1）：mkdir: Permission denied，家目录可写吗？' });
  const before = noticesOf().length;
  await invoke('app:disconnect');
  assert.equal((await invoke('app:connect', { connectionId: c.id })).ok, true,
    '建不出目录不算连接失败 —— 连上了就是连上了');
  await new Promise((r) => setTimeout(r, 10));   // 真要说，它是异步冒出来的，等它一拍
  assert.equal(noticesOf().slice(before).some((n) => /作业日志目录/.test(n.text)), false,
    '连接那一刻一个字都不说 —— 该说话的地方是提交那一步，因为那一步才是"目录必须在"的那一步');

  // ── 二、提交那一刻：站点明确说了建不出来 → 拦住 ──
  //
  // 判据挂在【后端交回来的结果】上（`definite`），不是挂在某个字段上：假后端
  //   这一格本来就什么都不做（本地没有远端目录可建），所以这里替它答。
  // 而"拦住"的判据是【一个作业都没提交出去】—— 那才是用户真正得失的东西。
  //   原因走提示流：这一趟没有建出任何会话记录（见 startSession 那一支 ——
  //   服务端什么都没留下时不留"死标签"），所以提示流是它唯一显示的地方。
  const before2 = back._sessions.length;
  const before2n = noticesOf().length;
  const r1 = await appStart(null, 'web-demo');
  assert.equal(back._sessions.length, before2, '建不出目录时不许提交 —— 一个作业都不该出去');
  assert.equal(r1.ok, false, `这一趟要如实报失败：${JSON.stringify(r1)}`);
  assert.equal((r1.sessions || []).length, 0, '服务端什么都没建，本机也不许留下一条记录');
  const said1 = noticesOf().slice(before2n).map((n) => n.text || '').join('\n');
  assert.match(said1, /作业日志目录/, `要说清拦住的原因：${said1}`);
  assert.match(said1, /Permission denied/, '根因（远端那句原话）也要带上');

  // ── 三、提交那一刻：没等到 → 照常提交 ──
  //
  // 「没回来」不等于「没有」：一条没响应的 `mkdir` 不能证明目录不在（真机
  //   2026-10-16 就是这样）。为一句没拿到的结论把一条本来跑得起来的提交拦下来，
  //   代价比放过一条会起不来的作业更大 —— 所以这一种只放行、不说话。
  await openUpTo(idx, 2);        // 收尾：与其它用例同一个动作（这一趟本来就没有留下记录）
  const before3 = back._sessions.length;
  back.ensurePrepared = async () => ({ ok: false, error: null, definite: false });
  const r2 = await appStart(null, 'web-demo');
  assert.equal(r2.ok, true, `没等到就不许拦：${JSON.stringify(r2)}`);
  assert.equal(back._sessions.length, before3 + 1, '它照常提交出去了');
});

test('右栏：停靠就起轮询，而它自己会停（收起之后不再白花 RPC）', async (t) => {
  // 「收起」走的是窗口那一层（鼠标几何 / Esc），主进程拿不到回调 —— 所以
  //    "停"这件事只能由那个定时器自己发现（它每拍看一眼 `hoverOpenSide()`）。
  //    靠别处记得来停一次的话，一次没停住的后果是永远每 1.5 秒问一次站点。
  const idx = require('../src/main/index.js');
  t.after(async () => {
    Module._load = origLoad;
    cleanupSiteState(idx);
    calls.cursor.x = 0; calls.cursor.y = 0;
  });
  await invoke('app:debug', 'reset');
  const c = await testConn();
  assert.equal((await invoke('app:connect', { connectionId: c.id })).ok, true);
  await new Promise((r) => setTimeout(r, 50));

  // 判据是发出去的 RPC 条数，不是"推了多少份数据"。
  //    推那一头本来就有一道闸（`pushOutToHover` 自己看 `hoverOpenSide()`），
  //    所以"收起之后不再推"在没停轮询的代码上也成立 —— 用推来判的话，
  //    这条判据对"定时器还在跑"这件事完全失明（实测：变异 R8 就是这么逃过去的）。
  //    而真正要紧的代价在 RPC 上：1.5 秒一次，一直问下去。
  // 起一条会话：没有 `session_id` 时那条 op 根本不会被发出去
  // （`jobLog()` 在登记之前就返回了），于是"问了多少次"这个判据恒为 0 ——
  // 一条永远绿的断言。
  // 夹具的登记延迟默认是 8 秒（真集群上的样子）。这条用例不考它，压到 300 毫秒。
  idx._test.getBackend().enrollDelayMs = 300;
  // 这条用例不走 `openUpTo`（它自己连、自己 reset），所以"没有其他会话占着位置"
  //   这条前提要自己确立：前面某条用例可能留了一条本机已经不看了的会话在
  //   站点上（`abandon()` 是不告诉服务端的），而名额上限是 1 —— 提交会被
  //   「已经有 1 个会话占着位置」挡掉，症状是"这条会话没有登记上"。
  //   与下面那条（`back0.debugReap()`）同一条理由，同一个动词。
  idx._test.getBackend().debugReap();
  assert.equal((await appStart({}, 'web-demo')).ok, true);
  const ctl = onlyCtl(idx);
  for (let i = 0; i < 60 && !ctl.sessionId; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ctl.sessionId, '前置：这条会话要真的登记上');

  const back = idx._test.getBackend();
  const realRpc = back.rpc.bind(back);
  let jobLogCalls = 0;
  back.rpc = (req) => {
    if (req && req.op === 'job_log') jobLogCalls += 1;
    return realRpc(req);
  };
  t.after(() => { back.rpc = realRpc; });

  // 用钉住而不是"停靠一下就松手"：浮窗是懒建的、而且整个用例文件共用同一个
  //   窗口，`calls.views` 里还压着前面几十条用例建的插件视图 —— 拿"最后一个"
  //   当浮窗会拿到别的东西。这里按它收到的通道找它。
  //   钉住还顺带免掉鼠标看门狗：不钉的话，夹具的鼠标坐标（上一条用例留下的 0,0）
  //   落在左边那条栏上，120 毫秒之后浮窗就被收掉了。
  await invoke('app:hover', { side: 'right', pin: true });
  const hv = calls.views.find((v) => v.webContents.handlers['send:hover:state']);
  assert.ok(hv, '浮窗那一层要建出来');
  const rd = () => (hv.webContents.handlers['send:hover:data'] || [])
    .filter((m) => m && m.side === 'right');
  // 那一份是问出来的，而 `app:hover` 不等它（主进程那边 `startOutPoll` 立刻返回，
  //   数据到了才推）。当场断言的话，判据变成"IPC 的回程比一次 RPC 还慢"。
  await new Promise((r) => setTimeout(r, 400));

  assert.ok(rd().length >= 1, '一停靠就该推一份（那时右栏是空的，看起来像坏了）');
  assert.ok('out' in rd()[rd().length - 1], '推的是作业输出那一份');
  assert.ok(jobLogCalls >= 1, '而那一份是问出来的');
  await new Promise((r) => setTimeout(r, 2000));
  assert.ok(jobLogCalls >= 2, '开着的时候它一直在问（1.5 秒一拍）');

  // 收起，一拍之后它自己停
  await invoke('app:hover', { side: null });
  assert.equal(idx._test.getWindow().hoverOpenSide(), null, '前置：确实收起来了');
  const n1 = jobLogCalls;
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(jobLogCalls, n1,
    '收起之后一次都不许再问 —— 没有读者的轮询只是在两个进程之间搬字节，'
    + '而退化成 exec 时那还是每 1.5 秒一个 sshd fork');

  // 另一条路（不钉住，只是停靠）也要起轮询。
  //    两条路在界面上看起来一模一样，而代码里是两个分支 —— 只给其中一条加上
  //    `startOutPoll()` 的话，另一条的症状是"点一次钉住，右栏永远是空的"。
  //    （实测：这一条正是写这段时抓出来的 —— 钉住那条路漏掉了。）
  calls.cursor.x = 1275; calls.cursor.y = 400;      // 落到右边那条栏上
  const n2 = jobLogCalls;
  await invoke('app:hover', { side: 'right' });
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(jobLogCalls > n2, '不钉住那条路也要起轮询');
  assert.equal(idx._test.getWindow().hoverOpenSide(), 'right', '前置：它还开着');
  await invoke('app:hover', { side: null });
});

test('作业屏「查看日志」：没连站点时如实说，而不是画一个空框', async (t) => {
  const idx = require('../src/main/index.js');
  t.after(async () => { Module._load = origLoad; cleanupSiteState(idx); });
  await invoke('app:debug', 'reset');
  // 先断开：上一条用例可能刚连过，而"没连站点"这一支只在真的没连时走得到
  //   （不显式断的话它会落到 RPC 上，报一句 `not_found` —— 而那条路是另一件事）。
  await invoke('app:disconnect');
  const r = await invoke('app:jobLog', { session_id: 'whatever' });
  assert.equal(r.ok, false);
  assert.match(r.error, /没有连着的站点/);

  // 连上之后：这条 op 走的是直连 RPC，不经过"前台是哪一条" —— 作业结束之后
  // 右栏就收了，而"为什么失败"恰恰在那一刻最该看得见。
  const c = await testConn();
  assert.equal((await invoke('app:connect', { connectionId: c.id })).ok, true);
  const r2 = await invoke('app:jobLog', { session_id: 'nope', lines: 50 });
  assert.equal(r2.ok, false, '假站点里没有这条会话，not_found，而不是一份编出来的日志');
  assert.equal(await invoke('app:outMore').then((x) => x.ok), true);
});

test('作业一结束，右栏自己收起来（那时它没有内容可说）', async (t) => {
  // 判据与面板上那个点、以及那个轮询自己停下来的判据同源（有没有作业在跑）。
  //   三处各写一份的话，漂的那一处表现为"作业停了，浮窗还挂在那儿显示旧内容" ——
  //   用户看到的是"它还在跑"。
  const idx = require('../src/main/index.js');
  t.after(async () => { Module._load = origLoad; cleanupSiteState(idx); });
  await invoke('app:debug', 'reset');
  const c = await testConn();
  assert.equal((await invoke('app:connect', { connectionId: c.id })).ok, true);
  const back0 = idx._test.getBackend();
  back0.enrollDelayMs = 300;   // 同上：这条用例不考登记延迟
  // 先清掉站点上还占着位置的会话：本站上限是 1，而前面那条用例开的会话
  //    一直跑着 —— 不清的话这一次 `app:start` 会被站点拒（"已经有 1 个会话占着位置"），
  //    而症状是"这条用例的前置条件永远不成立"，指不回原因。
  back0.debugReap();
  assert.equal((await appStart({}, 'web-demo')).ok, true);
  // 按槽取那一条，不用 `onlyRec`（它取的是 map 里的第一个，
  //   而前面几条用例可能还留着一条没被回收的记录 —— 于是这条判据会去问一个
  //   根本不是刚起来的那条会话，症状是"前置不成立"）。
  const shell = idx._test.getWindow();
  const rec = idx._test.getSessions().get(shell.front);
  assert.ok(rec && rec.controller, '前置：刚起来的那条会话要在表里');
  const ctl = rec.controller;
  for (let i = 0; i < 60 && !ctl.sessionId; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ctl.sessionId, '前置：这条会话要真的登记上');
  await invoke('app:hover', { side: 'right', pin: true });
  assert.equal(shell.hoverOpenSide(), 'right', '前置：右栏开着');

  const live = () => {
    const all = calls.windows[0].webContents.handlers['send:session:states'] || [];
    const last = all[all.length - 1];
    return Boolean(last && (last.sessions || []).some((x) => x.live));
  };
  await invoke('app:stop', { slot: shell.front });
  for (let i = 0; i < 80 && live(); i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(live(), false, '前置：作业确实停了');
  assert.equal(shell.hoverOpenSide(), null,
    '作业停了右栏就该收 —— 挂在那儿显示旧内容，看起来像它还在跑');
});


// ════════════════════════════════════════════════════════════════════════════
//  临时离开之后的重连
//
//  2026-10-18 真机：点【临时离开】、关掉客户端、再打开连上同一个站点之后，
//    作业列表里那一行仍然写着「本机没接着它」，接管与结束都点不动，日志只有一句
//    「发现一个还没结束的会话，正在重新接上」。那条会话接不回来，而站点上它的作业
//    还在跑 —— 1800 秒之后会被当作孤儿 scancel 掉。
//
//  当时没有一条用例从"离开"走到"再连上"：上面对【临时离开】的用例到"看护者交回去"
//    就结束了。这两条把它补上，并且钉住两条出路：接得回来；接不回来时必须说话。
// ════════════════════════════════════════════════════════════════════════════

test('【临时离开】之后重连：直接接回，不需要点接管', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  await ctl.heartbeatNow();
  const sid = onlyFake(b).session_id;

  const lv = await invoke('app:leave');
  assert.equal(lv.ok, true, `临时离开失败：${JSON.stringify(lv)}`);
  assert.equal(idx._test.getSessions().size, 0, '前提：离开之后本机一条记录都不留');
  assert.equal(onlyFake(b).keeper, b._client.id,
    '前提：看护者仍然是本机 —— 临时离开不是交权');

  const conn = await testConn();
  const rc = await invoke('app:connect', { connectionId: conn.id });
  assert.equal(rc.ok, true, `重连失败：${JSON.stringify(rc)}`);

  // 连上之后落在面板上（界面随后切到插件页），不是被推进那条会话的页面里。
  //   用户 2026-10-18 的模型：临时离开之后回来，选哪个插件由用户点。
  const w = idx._test.getWindow();
  assert.equal(w.panelFront, true,
    '接回来之后面板要在前面 —— 页面不该把用户推进某一条会话里');

  // 看护者是本机，所以 `tryReattach` 直接接回 —— 不需要点「接管」。
  //   2026-10-21 用户定：接管的时机只有"管理权被抢走了"。
  await waitUntil(() => onlyRec(idx), '那条会话被接回来', 20000);
  const rec = onlyRec(idx);
  assert.ok(rec, '临时离开之后重连要直接接回 —— 若接不回来，它的作业会在 '
    + '1800 秒后被当作孤儿 scancel');
  assert.equal(rec.controller.sessionId, sid, '接回来的必须是同一条会话');
  await waitUntil(() => rec.controller.state === 'running', '接回来的会话进入 running', 20000);
  assert.equal(onlyFake(b).keeper, b._client.id, '看护者一直是本机，一个字都没变');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('【临时离开】之后重连：同一个页面接着用，一次都不重新加载', async (t) => {
  // 用户 2026-11-03：临时离开再接回来，页面会重新加载一次，code-server 里的
  //   Claude 会提示"这段对话在别处还开着"—— 一个页面被关掉又新开了一个，
  //   服务端分不清那是同一个人。
  //
  // 判据是视图对象与 loadURL 的次数，不是 URL：同址重载前后 URL 一字不差。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  await waitUntil(() => (w.hasSurface(a.slot) ? viewFor(w, a.slot) : null),
    '页面建出来', 20000);

  const viewBefore = viewFor(w, a.slot);
  const wcBefore = viewBefore.webContents;
  const urlBefore = wcBefore._url;
  const loadsBefore = wcBefore.loads || 0;

  const lv = await invoke('app:leave');
  assert.equal(lv.ok, true, `临时离开失败：${JSON.stringify(lv)}`);
  assert.equal(w.hasSurface(a.slot), true, '前提：离开之后页面留着');
  assert.equal(viewFor(w, a.slot), viewBefore, '前提：还是离开前那块视图');

  const conn = await testConn();
  const rc = await invoke('app:connect', { connectionId: conn.id });
  assert.equal(rc.ok, true, `重连失败：${JSON.stringify(rc)}`);

  await waitUntil(() => onlyRec(idx), '那条会话被接回来', 20000);
  const rec = onlyRec(idx);
  assert.equal(rec.slot, a.slot, '同一个工作区接回来还是同一个槽 —— 页面才有归属');
  await waitUntil(() => rec.controller.state === 'running', '接回来的会话进入 running', 20000);

  assert.equal(w.hasSurface(rec.slot), true, '接回来之后页面还在');
  assert.equal(viewFor(w, rec.slot), viewBefore, '同一个页面接着用，不是重建出来的');
  assert.equal(wcBefore.isDestroyed(), false, '离开期间那块 webContents 没有被关掉');
  assert.equal(wcBefore._url, urlBefore, '页面没有被重新指向');
  assert.equal(wcBefore.loads || 0, loadsBefore,
    '离开再回来一次 loadURL 都没有 —— 页面重新加载就是「对话在别处还开着」的根源');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('【临时离开】之后换一条连接：同一个工作区的页面还是那一块', async (t) => {
  // 用户 2026-11-03：页面跟工作区走，不跟连接条目走。同一个工作区被两条连接
  //   用着时，从一条切到另一条，不应该重新加载一次页面。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);
  const connA = await testConn();

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  await waitUntil(() => (w.hasSurface(a.slot) ? viewFor(w, a.slot) : null),
    '页面建出来', 20000);

  const viewBefore = viewFor(w, a.slot);
  const wcBefore = viewBefore.webContents;
  const loadsBefore = wcBefore.loads || 0;

  const lv = await invoke('app:leave');
  assert.equal(lv.ok, true, `临时离开失败：${JSON.stringify(lv)}`);

  // 第二条连接，再显式绑到 A 那个工作区。测试夹具那条连接的工作区不参与
  //   默认规则（`ensureConnectionWorkspace` 会把它挑掉），所以要先建、再切。
  const saved = await invoke('app:saveConnection', {
    user: 'demo-other', host: 'other.example', port: 22, label: '另一条连接',
  });
  assert.equal(saved.ok, true, `建第二条连接失败：${JSON.stringify(saved)}`);
  const bound = await invoke('app:setConnectionWorkspace', {
    connectionId: saved.connection.id, workspaceId: connA.workspaceId,
    confirmDiscard: true,
  });
  assert.equal(bound.ok, true, `绑定工作区失败：${JSON.stringify(bound)}`);

  const rc = await invoke('app:connect', { connectionId: saved.connection.id });
  assert.equal(rc.ok, true, `切到第二条连接失败：${JSON.stringify(rc)}`);
  await waitUntil(() => onlyRec(idx), '那条会话被接回来', 20000);
  const rec = onlyRec(idx);
  assert.equal(rec.slot, a.slot, '同一个工作区接回来还是同一个槽');
  await waitUntil(() => rec.controller.state === 'running', '接回来的会话进入 running', 20000);

  assert.equal(w.hasSurface(rec.slot), true, '页面还在');
  assert.equal(viewFor(w, rec.slot), viewBefore, '切连接不重建页面');
  assert.equal(wcBefore.isDestroyed(), false, '那块 webContents 没有被关掉');
  assert.equal(wcBefore.loads || 0, loadsBefore, '切连接一次 loadURL 都没有');

  // 清理：先把会话收掉（删连接会拒绝"工作区里还有会话"），再删第二条连接。
  await openUpTo(idx, 1);
  const del = await invoke('app:deleteConnection', saved.connection.id);
  assert.equal(del.ok, true, `删第二条连接失败：${JSON.stringify(del)}`);
  cleanupSiteState(idx);
});

test('【临时离开】之后作业结束了：那块留着的页面在重连时收掉', async (t) => {
  // 留下的页面不是无条件保留的：它只对"接得回来"的那条有用。作业在离开期间
  //   结束之后，隧道不会再建起来 —— 留着一块永远断线的页面没有意义，而且
  //   它的存储分区会一直被算作"正被用着"。
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const w = idx._test.getWindow();
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  await waitUntil(() => (w.hasSurface(a.slot) ? viewFor(w, a.slot) : null),
    '页面建出来', 20000);

  const lv = await invoke('app:leave');
  assert.equal(lv.ok, true, `临时离开失败：${JSON.stringify(lv)}`);
  assert.equal(w.hasSurface(a.slot), true, '前提：离开之后页面留着');

  // 离开期间作业在集群上结束了（超时、被 scancel、或者自己退出）。
  b.debugReap();

  const conn = await testConn();
  const rc = await invoke('app:connect', { connectionId: conn.id });
  assert.equal(rc.ok, true, `重连失败：${JSON.stringify(rc)}`);

  await waitUntil(() => !w.hasSurface(a.slot),
    '接不回来的那条，它留下的页面要收掉', 20000);

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('接回本机看护的会话：面板留在前面，页面不自动盖上来', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  await ctl.heartbeatNow();
  const w = idx._test.getWindow();
  w.showPanel();                       // 前置：用户站在面板上
  assert.equal(w.panelFront, true);

  // 模拟客户端重启：本地记录清掉，`tryReattach` 重跑；看护者仍是本机
  //   （没有 leave 过），所以这一条会被接回来。
  await idx._test.reattach();
  await waitUntil(() => onlyRec(idx), '那条会话被接回来', 20000);
  const rec = onlyRec(idx);
  assert.equal(w.panelFront, true,
    '接回来的会话不许把面板收走 —— 用户没有点它的标签（2026-10-20 报的'
    + '「连接之后直接进插件页面」）');
  if (w.hasSurface(rec.slot)) {
    assert.equal(viewFor(w, rec.slot)._visible, false,
      '页面可以建出来，但它要让开；用户点上面的标签再过去');
  }

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('被接管之后：这一端的插件页面藏起来，不能再操作', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  await ctl.heartbeatNow();
  const w = idx._test.getWindow();
  assert.equal(w.hasSurface(a.slot), true, '前置：页面已经建出来');

  // 服务端说看护者换成了另一台电脑。本机下一次心跳被回 `ignored`，
  //   于是进入「已被接管」—— 这一端要把页面交出去，而不是留着一层遮罩
  //   让用户继续用（2026-10-20 报的"上栏说被接管，但我完全可以正常使用"）。
  await invoke('app:debug', 'foreign-keeper');
  await ctl.heartbeatNow();
  assert.match(ctl.suspended || '', /接管/, '前提：本机进入了被接管');
  // 页面藏起来，但不销毁：作业在别人手上继续跑，本机随时可能再接管回来，
  //   那时同一块视图接着用（用户 2026-11-03）。
  await waitUntil(() => !viewFor(w, a.slot)._visible,
    '被接管之后那一槽的页面要藏起来', 5000);
  assert.equal(w.hasSurface(a.slot), true, '页面留着 —— 接管回来时接着用');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('连上站点不替没有看护者的会话续命：不接回，也不发心跳', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  await ctl.heartbeatNow();
  const sid = onlyFake(b).session_id;

  // 临时离开：本机记录清掉，作业还在集群上跑，看护者仍指向本机。
  const lv = await invoke('app:leave');
  assert.equal(lv.ok, true, `临时离开失败：${JSON.stringify(lv)}`);
  assert.equal(idx._test.getSessions().size, 0, '前提：离开之后本机一条记录都不留');

  // 把这一条变成「没有看护者」：真集群上那是 CLI 提交的会话（keeper 为 NULL），
  //   作业的倒计时正在跑。本机连上站点不能替它续命。
  await invoke('app:debug', 'foreign-keeper', '');
  const hbBefore = onlyFake(b).last_hb_at;

  let beats = 0;
  const realRpc = b.rpc.bind(b);
  b.rpc = async (req) => {
    if (req && req.op === 'heartbeat' && req.session_id === sid) beats += 1;
    return realRpc(req);
  };
  t.after(() => { b.rpc = realRpc; });

  const before = noticesOf().length;
  const conn = await testConn();
  const rc = await invoke('app:connect', { connectionId: conn.id });
  assert.equal(rc.ok, true, `重连失败：${JSON.stringify(rc)}`);
  await waitUntil(() => noticesOf().slice(before).some((n) => /没有接回来/.test(n.text || '')),
    '要说出那条会话没有接回来', 20000);
  // 旧实现会在连上那一刻立刻补一拍心跳；多等几百毫秒，让那一拍有地方落。
  await new Promise((r) => setTimeout(r, 500));

  assert.equal(idx._test.getSessions().size, 0, '看护者不是本机，不接回');
  assert.equal(beats, 0, '连上站点不替没有看护者的会话发心跳');
  assert.equal(onlyFake(b).last_hb_at, hbBefore,
    '心跳时刻不能被这个客户端往前推 —— 作业只由看护者保活');
  const said = noticesOf().slice(before).map((n) => n.text).join('\n');
  assert.match(said, /没有看护者/, `要说清它为什么没有接回：${said}`);
  assert.match(said, /不为它们续命/, `要说明本机不替它保活：${said}`);
  assert.equal(/替它保活|替它们保活/.test(said), false, '不能再出现替它保活这句假话');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('站点上没有 Slurmate：忘掉会话、藏起页面、回连接屏', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  const w = idx._test.getWindow();
  await waitUntil(() => w.hasSurface(a.slot), '前置：页面已经建出来', 10000);

  // 这条通道整份文件共用一条数组：前面的用例也可能往这里推过一份。
  //   所以「有没有收到」必须比基线，`length > 0` 会被旧记录直接满足 ——
  //   断言于是读到别人的理由，而这一次的收尾还在路上（`handleSiteGone` 先关页面，
  //   再 `await backend.close()`，最后才回连接屏）。
  const closedOf = () => calls.windows[0].webContents.handlers['send:ui:siteClosed'] || [];
  const closedBefore = closedOf().length;

  // 后端在 rpc 那条路上认出来之后发的那一条：不是网络抖动，重试不会变好。
  //   站点被卸载（或被换成了没有基座的机器）走的就是这里。
  b.emit('state', { kind: 'ssh', connected: false, definitive: true,
                    detail: '站点上没有 Slurmate 的命令（可能刚被卸载或没有装好）。' });

  // 页面藏起来，但不销毁：作业可能还在集群上跑，下次连上这个站点时按那份
  //   清单确认它结束了没有（用户 2026-11-03）。
  await waitUntil(() => !viewFor(w, a.slot)._visible, '页面要藏起来', 5000);
  assert.equal(w.hasSurface(a.slot), true, '作业可能还在跑 —— 页面留着');
  await waitUntil(() => closedOf().length > closedBefore, '要回连接屏（ui:siteClosed）', 5000);
  const closed = closedOf().slice(closedBefore);
  assert.equal(closed.length, 1, `这一次断开只回一次连接屏，实际回了 ${closed.length} 次`);
  assert.match(closed[0].reason, /没有 Slurmate 的命令/);
  assert.match(closed[0].reason, /作业可能还在跑/,
    '断开那句话要说明作业可能还在跑');
  assert.ok(!idx._test.sessionAt(a.slot), '会话记录要忘掉');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('接管时引用表里那一格不在了：照样接得回来，而且要说清楚', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  await ctl.heartbeatNow();
  const sid = onlyFake(b).session_id;

  const lv = await invoke('app:leave');
  assert.equal(lv.ok, true, `临时离开失败：${JSON.stringify(lv)}`);

  // 把工作区里 web-demo 那一格删掉。真机上它可能来自"工作区换过"、
  //   "那份数据被删过"、或者手改过的配置 —— 而会话在服务端活得好好的。
  const cfg = idx._test.getCfg();
  const conn = cfg.connections.find((c) => c.id === cfg.activeConnectionId);
  const ws = cfg.workspaces.find((w) => w.id === conn.workspaceId);
  const plugin = idx._test.getRegistry().list().find((p) => p.name === 'web-demo');
  assert.ok(ws && plugin, '夹具前提：工作区与插件都得在');
  const oldSpace = ws.refs[plugin.id];
  delete ws.refs[plugin.id];

  const rc = await invoke('app:connect', { connectionId: conn.id });
  assert.equal(rc.ok, true, `重连失败：${JSON.stringify(rc)}`);
  assert.equal(idx._test.getSessions().size, 0, '前提：重连不接回没在看护的会话');

  const before = noticesOf().length;
  const tk = await invoke('app:takeover', { sessionId: sid });
  assert.equal(tk.ok, true, `接管失败：${JSON.stringify(tk)}`);
  await waitUntil(() => onlyRec(idx), '接管之后那条会话回到本机手上', 20000);
  const said = noticesOf().slice(before).map((n) => n.text).join('\n');

  const rec = onlyRec(idx);
  assert.ok(rec, '那一格不在了也要接得回来 —— 从前这里是一句静默的 return，'
    + `作业只能等死。实际收到的通知：${said}`);
  assert.equal(rec.controller.sessionId, sid);
  await waitUntil(() => rec.controller.state === 'running', '接回来的会话进入 running', 20000);

  assert.match(said, /引用表里不在了/, '要说出那一份数据是本机补出来的，不能装作没有这回事');
  assert.match(said, /作业一个字都没动/, '同时要说清作业没受影响');
  const nowSpace = ws.refs[plugin.id];
  assert.ok(nowSpace && nowSpace !== oldSpace, '引用表里要补上一份新的数据');
  assert.ok(cfg.spaces.some((s) => s.id === nowSpace), '补出来的那一份必须是配置里真的存在的一格');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('【临时离开】之后重连：排队中的那条照样接回，不把连接卡住', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  // 作业一直排在队列里（真集群上可以是几小时）。提交要能在等登记的预算
  //   用完就回来，重连也一样（用户 2026-10-19 真机：重连停在「连接中…」，
  //   上栏已经有标签，点它没有任何反应）。
  b.enrollDelayMs = 20000;
  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  assert.equal(ctl.state, 'queued', '前置：作业还排着队');
  const sid = ctl.sessionId;

  const lv = await invoke('app:leave');
  assert.equal(lv.ok, true, `临时离开失败：${JSON.stringify(lv)}`);
  assert.equal(idx._test.getSessions().size, 0, '前提：离开之后本机一条记录都不留');

  const conn = await testConn();
  const rc = await Promise.race([
    invoke('app:connect', { connectionId: conn.id }),
    new Promise((resolve) => setTimeout(
      () => resolve({ ok: false, timeout: true }), 12000)),
  ]);
  assert.equal(rc.ok, true,
    `重连不许卡在排队上：${JSON.stringify(rc)}`);

  // 连上之后落在面板上，界面照常可用；那条会话挂在上栏，作业开始之后自己打开。
  const w = idx._test.getWindow();
  assert.equal(w.panelFront, true, '连上之后落在面板，不进任何一条会话的页面');
  await waitUntil(() => onlyRec(idx), '排队的那条会话回到本机手上', 20000);
  const rec = onlyRec(idx);
  assert.ok(rec, '排队中的会话也要接回来 —— 不接就既看不见、也停不掉');
  assert.equal(rec.controller.sessionId, sid, '接回来的必须是同一条会话');
  assert.equal(['queued', 'running'].includes(rec.controller.state), true,
    '接回来之后它仍然停在排队上（或者已经跑起来了）');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('一次只连一条：第一条还在飞的时候，第二条被拒绝，活跃连接不动', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);
  // 一条排着队的会话会让 `tryReattach` 在预算里停住，于是第一条连接真的在飞。
  b.enrollDelayMs = 20000;
  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const connA = await testConn();

  const saved = await invoke('app:saveConnection',
    { user: 'bob', host: '203.0.113.7', port: 10100, label: '第二条' });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const connB = saved.connection;

  await invoke('app:leave');
  // 把拨号拖慢一点：连接本身只要几十毫秒，不拖慢的话第一条可能在第二下
  //   之前就返回了，这一条就测不到"同时在飞"那一格。
  const realConnect = b.connect.bind(b);
  b.connect = async (...args) => {
    await new Promise((r) => setTimeout(r, 300));
    return realConnect(...args);
  };
  t.after(() => { b.connect = realConnect; });
  const first = invoke('app:connect', { connectionId: connA.id });
  await new Promise((r) => setTimeout(r, 80));   // 让第一条真的进入 in-flight

  const second = await invoke('app:connect', { connectionId: connB.id });
  assert.equal(second.ok, false, `第二条连接必须被拒绝：${JSON.stringify(second)}`);
  assert.equal(second.code, 'busy');
  assert.equal(idx._test.getCfg().activeConnectionId, connA.id,
    '被拒绝的第二下不许改活跃连接 —— 用户 2026-10-19 真机：两次同时在飞，'
    + '退出之后连回的是哪一条全看谁后返回');

  const done = await first;
  assert.equal(done.ok, true, `第一条照常连上：${JSON.stringify(done)}`);

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('重连时撞上限流：等一拍再取，而不是安静地跳过那条会话', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  const b = await openUpTo(idx, 1);
  await connectDemo(idx);

  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);
  await ctl.heartbeatNow();
  const sid = onlyFake(b).session_id;

  // 连上站点那一刻是一串突发请求，守护进程的限流桶是按 uid 的 1 秒滑窗。
  //   真机上"`list` 过了、紧跟着的 `status` 被回 rate_limited"正是边界上最
  //   典型的样子（2026-10-18，0.25）。这里把那一次拒绝造出来。
  const realRpc = b.rpc.bind(b);
  let denied = 0;
  let alwaysDeny = false;
  b.rpc = async (req) => {
    if (req.op === 'status' && (alwaysDeny || denied === 0)) {
      denied += 1;
      return { ok: false, code: 7, data: null,
               error: { kind: 'rate_limited', detail: null } };
    }
    return realRpc(req);
  };
  t.after(() => { b.rpc = realRpc; });

  const lv = await invoke('app:leave');
  assert.equal(lv.ok, true, `临时离开失败：${JSON.stringify(lv)}`);
  const conn = await testConn();
  const rc = await invoke('app:connect', { connectionId: conn.id });
  assert.equal(rc.ok, true, `重连失败：${JSON.stringify(rc)}`);
  // 接回在后台：连接返回时那一次 `status` 还没有发出去。
  await waitUntil(() => denied === 1, '前提：`status` 被拒过一次', 20000);

  await waitUntil(() => onlyRec(idx), '接回的那条会话回到本机手上', 20000);
  const rec = onlyRec(idx);
  assert.ok(rec, '若被限流一次就放弃，那条作业会在 1800 秒后被当作孤儿 scancel');
  assert.equal(rec.controller.sessionId, sid);
  await waitUntil(() => rec.controller.state === 'running', '接回来的会话进入 running', 20000);

  // 一直拒绝：接不上就必须说出来，别再让用户对着"正在重新接上"猜。
  const lv2 = await invoke('app:leave');
  assert.equal(lv2.ok, true);
  alwaysDeny = true;
  const before = noticesOf().length;
  const rc2 = await invoke('app:connect', { connectionId: conn.id });
  assert.equal(rc2.ok, true);
  await waitUntil(() => noticesOf().slice(before)
    .some((n) => /没读到它的完整信息/.test(n.text || '')),
  '一直拒绝时要把那句话说出来', 20000);
  const said = noticesOf().slice(before).map((n) => n.text).join('\n');
  assert.match(said, /没读到它的完整信息/, `没接回来时要说清是哪一步卡住了：${said}`);
  assert.match(said, /rate_limited|限流|没有说明原因/, '要带上站点那句错误，或者如实说它没给');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});

test('面板抬起来 / 会话标签切回来：每一份会话状态都带上 panelFront', async (t) => {
  t.after(() => { Module._load = origLoad; });
  const idx = require('../src/main/index.js');
  await openUpTo(idx, 1);
  await connectDemo(idx);
  const a = await appStart(null, 'web-demo');
  assert.equal(a.ok, true, `提交失败：${JSON.stringify(a)}`);
  const ctl = idx._test.sessionAt(a.slot).controller;
  await waitUntil(() => ctl.state === 'running', '会话跑起来', 20000);

  const last = () => {
    const all = calls.windows[0].webContents.handlers['send:session:states'] || [];
    return all[all.length - 1] || null;
  };

  // 点「面板」只改"屏幕上看得见谁"，会话数据一个字都不变 —— 从前它一条推送
  //   都不发，界面于是停着会话页面时的样子（2026-10-18 真机）。
  const r1 = await invoke('app:showPanel');
  assert.equal(r1.ok, true);
  assert.equal(last() && last().panelFront, true,
    '点「面板」之后要推一次：界面靠这一格收起「重新加载 / 停止该作业」');

  const r2 = await invoke('app:setFront', { slot: a.slot });
  assert.equal(r2.ok, true);
  assert.equal(last() && last().panelFront, false,
    '切回会话标签之后要推一次：那两颗跟着回来');

  await openUpTo(idx, 1);
  cleanupSiteState(idx);
});
