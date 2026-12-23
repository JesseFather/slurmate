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
 * integration.mjs —— 端到端跑一遍除 Electron 之外的全部链路。
 *
 * 覆盖：假后端 → SessionController 状态机 → Tunnel（真的本地中继）→
 *       插件自己的作业侧（夹具，真的进程、真的 HTTP）→ 登录契约 →
 *       goodbye → 释放。
 *
 * 隧道那头不再是一个内置的假网页：假站点现在真的把插件的 `job/start.sh`
 *    跑起来（见 fake-job.js），于是"服务是谁"这件事在测试后端里也成立 ——
 *    它是这个插件的作业侧，口令由它自己生成、经控制连接登记进会话表。
 *
 * 这台机器上没有 Xvfb，Electron 界面跑不了。但界面之下的每一层都能在这里真跑，
 * 所以这一层出问题一定不是「Electron 的锅」—— 这正是分层验证的意义。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fs = require('fs');
const path = require('path');
const { FakeBackend } = require('../src/main/backend-fake.js');
const { SessionController, State, QUEUED_POLL_MS } = require('../src/main/session.js');
const { Tunnel, probeLocalPort } = require('../src/main/tunnel.js');

// 假后端扮演的是一个具体的站点，"那个站点装了哪些插件"由调用方告诉它 ——
//   它自己不认识任何插件，基座也不认识。这里给它的是测试夹具那一棵。
const HERE = path.dirname(new URL(import.meta.url).pathname);
const REPO = path.join(HERE, '..', '..');
const CS_MANIFEST = JSON.parse(fs.readFileSync(
  path.join(HERE, '..', '..', 'tools', 'fixtures', 'plugins', 'web-demo', 'plugin.json'), 'utf8'));
const LOGIN = CS_MANIFEST.contributes.login;
const SURFACE = CS_MANIFEST.contributes.surface;
const SESSION_COOKIE = LOGIN.cookie;

/**
 * 夹具的站点树：测试夹具那棵树的一份拷贝，只换掉站点侧那一半。
 *
 * 为什么必须换：假站点现在真的把 `job/start.sh` 跑起来，而仓库里那一份
 *    要这台机器上真的有一个那个服务（CI 上没有）。换掉的是 `job/start.sh`
 *    与它旁边的 `job/serve.js` —— 客户端那一半一个字节都不动，清单还是那份
 *    清单，登录契约还是那份契约。
 *
 * 那个 serve.js 跑的是客户端里那个假 web 服务（`demo-server.js`），而契约从
 *   这份插件自己的清单里读：于是一条会话两端都是真的 —— 隧道那头是这段代码
 *   起的进程，登录走的是清单声明的那一套。
 *
 * 它同时是"作业侧那三条硬规矩"的一个真例子：不重定向输出（契约 §5.5）、
 *   等就绪、成功时写 `$SVC_PID`。
 */
function fixtureSiteTree() {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'slurmate-site-'));
  const dest = path.join(root, 'web-demo');
  fs.cpSync(path.join(HERE, '..', '..', 'tools', 'fixtures', 'plugins', 'web-demo'), dest, { recursive: true });
  const short = String(CS_MANIFEST.name).replace(/-/g, '_');
  fs.writeFileSync(path.join(dest, 'job', 'serve.js'), [
    '// 夹具：这个插件的作业侧服务（真站点上这里跑的是那个真程序）。',
    "const fs = require('fs');",
    `const { createDemoWebService } = require(${JSON.stringify(path.join(HERE, '..', 'src', 'main', 'demo-server.js'))});`,
    `const mf = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dest, 'plugin.json'))}, 'utf8'));`,
    'const srv = createDemoWebService({',
    "  password: process.env.PASSWORD || '', port: Number(process.argv[2]) });",
    'srv.setContract({ surface: mf.contributes.surface, login: mf.contributes.login });',
    "srv.listen().then((p) => fs.writeFileSync(process.argv[3], String(p)));",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dest, 'job', 'start.sh'), [
    '#!/bin/sh',
    '# 夹具（见 integration.mjs 的 fixtureSiteTree）：作业侧那三条硬规矩一条不少。',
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
  return root;
}

// 一棵，全程共用：假站点那棵夹具树（与 app 在测试后端下读到的是同一处，
//   见 index.js 的 `samplePluginsDir`；装上去的东西另有一处）。
const SITE_TREE = fixtureSiteTree();
const SITE_PLUGIN_DIR = () => SITE_TREE;

const NO_REDIRECT = { redirect: 'manual' };

/** 拿一个当前空闲的端口，当作「工作区绑定端口」。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

/** 等一个条件成立，超时则抛错。 */
async function until(fn, { timeout = 15000, interval = 60, what = '条件' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等待「${what}」超时（${timeout}ms）`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** session.js 里的定时器都 unref 了（Electron 里这是对的），测试里得自己撑住事件循环。 */
function keepAlive() {
  const t = setInterval(() => {}, 1000);
  return () => clearInterval(t);
}

/**
 * 起一个假后端，并把清理注册到 t.after。
 * 必须在 after 里清理而不是在测试体末尾：断言失败会抛异常，末尾的清理就跑不到，
 * 那个 HTTP 服务会一直挂着，让整个测试进程不退出（我第一版就踩了这个）。
 */
async function makeBackend(t, opts = {}) {
  // 假站点真的起进程，所以它要一处地方放会话文件、作业日志与那个假用户的家
  //   目录 —— 与 app 里那一条一样（index.js 传 `siteJobsDir`）。不给它的症状是
  //   "会话无法启动"，而报出来的话指的是作业目录，不是这一行。
  const jobsRoot = fs.mkdtempSync(path.join(require('os').tmpdir(), 'slurmate-jobs-'));
  const backend = new FakeBackend({
    rpcLatencyMs: 0, samplePluginsDir: SITE_PLUGIN_DIR, jobsDir: () => jobsRoot, ...opts,
  });
  await backend.connect({ user: 'demo' });
  t.after(async () => { await backend.close(); });
  return backend;
}

test('隧道：目标解析必须是字面 IPv4，否则拒绝', () => {
  assert.deepEqual(Tunnel.parseTarget('192.0.2.11:55017'),
    { host: '192.0.2.11', port: 55017, raw: '192.0.2.11:55017' });

  // 这几条是安全关键。解析节点名会让客户端用的地址与 nft 里的 ip daddr 分叉，
  //   而 ACL 失效的表现是「一切正常，只是没有保护」。
  for (const bad of ['node01:55017', 'localhost:55017', 'example.com:55017', '']) {
    assert.throws(() => Tunnel.parseTarget(bad), /IPv4|格式|为空/, `应拒绝 ${JSON.stringify(bad)}`);
  }
  // IPv6 也会被拒 —— 本方案只处理字面 IPv4
  assert.throws(() => Tunnel.parseTarget('::1:55017'), /IPv4/);
  // 端口越界
  assert.throws(() => Tunnel.parseTarget('203.0.113.5:0'), /端口/);
  assert.throws(() => Tunnel.parseTarget('203.0.113.5:99999'), /端口/);
});

test('首选端口必须是 1–65535 的整数：null 会安静地绑到一个随机端口', async () => {
  // `preferredPort + i` 对 null 是合法的 JS（`null + 0 === 0`），而 `listen(0)`
  // 在操作系统那边的意思是"随便选择一个" —— 于是它会成功地绑到一个临时端口、
  // `start()` 返回 `{port: 0}`，`snapshot().localPort` 从此指向一个并不存在的端口、
  // `origin` 是 null。全程没有一处报错。
  //
  // 这一条是潜伏的（三个调用点今天都挡住了），所以它唯一的证据就是这条用例：
  //   把校验拿掉，这里会绿着返回 `{port: 0}` —— 而不是红。
  //
  // 每个候选值一个全新的 Tunnel，而且 `stop()` 放在 `finally` 里。
  //    这不是洁癖 —— 变异验证抓到过：把校验拿掉之后，`start()` 会成功绑到一个
  //    临时端口，于是 `assert.rejects` 变红之前，那个监听器已经起来了，而一条
  //    没人关的监听器会让 node 的事件循环永远不空，整轮用例挂死（TAP 停在
  //    那里不动，0% CPU）。"红"必须是一句判词，不能是一次挂起 —— 在 CI 上它就是
  //    一次超时，而超时指向的从来不是真正的那一行。
  const backend = new FakeBackend();
  for (const bad of [null, undefined, 0, -1, 65536, '18080', 18080.5, NaN]) {
    const t = new Tunnel({ backend });
    try {
      await assert.rejects(
        () => t.start({ preferredPort: bad, target: '203.0.113.9:9999' }),
        /端口/, `应拒绝 ${JSON.stringify(bad)}`);
      // 一次都不许真的绑上去：判"抛了"还不够，还要判没有副作用。
      assert.equal(t.port, null, `失败之后不许留下一个端口号（${JSON.stringify(bad)}）`);
      assert.equal(t.state, 'stopped', '状态也不许变成 listening');
    } finally {
      if (t.server) await t.stop();
    }
  }
});

test('端口探测：问的必须与真绑的是同一件事，而且探完不许占着', async () => {
  // 它是「端口被占了，要不要临时换」那个问题的全部依据（见 index.js 的
  //   `startSession`）：探测与真绑不是同一件事的话，用户答的是一个问题、撞上的是
  //   另一个 —— 而两次都"成功"了，只是中间那个端口不对。
  const port = await freePort();
  assert.deepEqual(await probeLocalPort(port), { free: true, code: null },
    '空着的端口要报空着');

  // 探完必须放开。忘了 `close()` 的话，探测自己就把端口占住了 ——
  //   于是"空着的端口"探测一次之后永远报"被占"，而症状是"每个会话第一次都能起、
  //   第二次起不来"，且每次报的都是同一句关于端口被占的话。
  assert.deepEqual(await probeLocalPort(port), { free: true, code: null },
    '探测过一遍之后那个端口还得是空着的（它不许把自己算成占用者）');

  const squatter = net.createServer();
  await new Promise((r, j) => { squatter.once('error', j); squatter.listen(port, '127.0.0.1', r); });
  try {
    const got = await probeLocalPort(port);
    assert.equal(got.free, false, '真的被占着就要报被占');
    assert.equal(got.code, 'EADDRINUSE');
    // 而它必须与隧道是同一个判据：探测说"被占"的那个端口，隧道也必须绑不上
    //   从而顺移。两边分家的话，用户答的是"端口被占了"，而真绑时换的是另一个
    //   判断 —— 探测就成了一个与事实无关的仪式。
    const t = new Tunnel({ backend: new FakeBackend() });
    try {
      const r = await t.start({ preferredPort: port, target: '203.0.113.9:9999' });
      assert.equal(r.shifted, true, '探测说被占，隧道就必须顺移');
      assert.notEqual(r.port, port);
    } finally {
      if (t.server) await t.stop();
    }
  } finally {
    await new Promise((r) => squatter.close(r));
  }

  // 不合法端口当场抛，不许变成"这个端口被占着"：后者会让用户去关一个
  //   无关的程序。判据与隧道那一份是同一个（`assertPort`）—— 两份实现会漂开，
  //   而漂开的形态是"探测说占着、真绑抛的是另一回事"。
  for (const bad of [null, 0, 65536, '18080', 18080.5]) {
    await assert.rejects(() => probeLocalPort(bad), /端口/,
      `不合法端口 ${JSON.stringify(bad)} 应当当场抛，而不是答"被占着"`);
  }
});

test('隧道：只听 127.0.0.1，不绑所有网卡', async () => {
  const backend = new FakeBackend();
  const t = new Tunnel({ backend });
  const port = await freePort();
  await t.start({ preferredPort: port, target: '203.0.113.9:9999' });

  // 用本机非回环地址去连，必须连不上 —— 否则等于把 IDE 挂在局域网上。
  const addrs = Object.values(require('os').networkInterfaces())
    .flat().filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
  for (const addr of addrs) {
    const reachable = await new Promise((resolve) => {
      const s = net.connect(port, addr);
      s.setTimeout(700);
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
      s.once('timeout', () => { s.destroy(); resolve(false); });
    });
    assert.equal(reachable, false, `隧道不该在非回环地址 ${addr} 上可达`);
  }
  await t.stop();
});

test('隧道连不上：一次断线只广播一次，页面重试多少次都相同', async () => {
  // 断网时插件那块页面一直在重连，每一次失败都走 `_onConnection` 的 catch。
  //   从前那一支不看状态就广播，于是"隧道断了"这一件事被广播了
  //   （浏览器重试次数）遍，而读者每收到一次就把整份会话状态推给面板、
  //   面板把上栏重画一遍 —— 按下的那一刻按钮已经不在了（用户 2026-10-31
  //   报的"提示页出来之后整个软件点不动"）。
  const backend = { dial: async () => { throw new Error('连不上'); } };
  const t = new Tunnel({ backend });
  const port = await freePort();
  const seen = [];
  try {
    await t.start({ preferredPort: port, target: '203.0.113.9:9999' });
    t.on('state', (s) => seen.push(s.state));
    // 模拟那个页面：连着来五条本地连接，全部拨不出去。
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => {
        const s = net.connect(port, '127.0.0.1');
        s.once('error', () => resolve());
        s.once('close', () => resolve());
        // 兜底：拨号那一步是异步的，别让一条不该挂的连接把整轮用例拖住。
        s.setTimeout(2000, () => { s.destroy(); resolve(); });
      });
    }
    assert.deepEqual(seen, ['down'],
      `一次断线只许广播一次，实际：${seen.join(' / ')}`);
  } finally {
    if (t.server) await t.stop();
  }
});

test('全链路：提交 → 登记 → 隧道 → 登录 → 释放', async (t) => {
  t.after(keepAlive());
  const backend = await makeBackend(t, { enrollDelayMs: 300 });

  const workspacePort = await freePort();
  const ctl = new SessionController({ backend, workspaceId: 'w1' });
  const seen = [];
  ctl.on('change', (s) => seen.push(s.state));

  // ── 提交并一路推到 running ──
  // 不传任何资源 = 用服务端默认值（2 核 / 8G / 分区由 Slurm 在有权限的里挑）。
  const snap = await ctl.start({}, { preferredPort: workspacePort, serviceKind: CS_MANIFEST.name });
  assert.ok(snap, '启动应当成功');
  assert.equal(ctl.state, State.RUNNING);
  assert.equal(snap.localPort, workspacePort, '应当用上工作区绑定的端口');
  assert.equal(snap.origin, `http://127.0.0.1:${workspacePort}`);
  assert.match(snap.tunnelTarget, /^127\.0\.0\.1:\d+$/);
  assert.equal(snap.dev, true);

  // 服务端补的默认值必须真的落到会话上 —— 客户端不填，不等于没有值。
  assert.equal(snap.resources.cpus, 2, '默认 2 核应由服务端填');
  assert.equal(snap.resources.mem, '8G', '默认 8G 应由服务端填');
  // 分区是从有权限的列表里随机挑的，所以只能断言「落在合法的那个集合里」，
  //   不能断言具体是哪一个 —— 那正是这条设计的意思。
  assert.ok(['2080TI', 'A6000', 'RTX8000'].includes(snap.partition),
    `分区应当来自有权限的集合，实际：${snap.partition}`);
  assert.notEqual(snap.partition, 'DEBUG', '没有权限的分区绝不能被选中');

  // 状态迁移确实经过了 submitting / queued
  assert.ok(seen.includes('submitting'), '应当经过 submitting');
  assert.ok(seen.includes('queued'), '应当经过 queued');

  // ── 通过真的隧道打 HTTP ──
  //
  // 口令是作业侧自己生成、经控制连接登记进会话表的那一个（真站点上正是这么来的：
  //    宿主 `gen_password` → 导出给服务 → 经 TLS 控制连接登记 → 守护进程给客户端）。
  //    从前这里是一个写死的常量，而它与隧道那头是谁无关 —— 那是这个假站点最
  //    不像真站点的一处。
  const PASSWORD = ctl.session.auth_password;
  assert.ok(typeof PASSWORD === 'string' && PASSWORD.length >= 8,
    `会话登记里该有一个作业侧生成的口令，实际：${JSON.stringify(PASSWORD)}`);

  const base = snap.origin;
  const hz = await fetch(`${base}/healthz`, NO_REDIRECT);
  assert.equal(hz.status, 200, '经隧道访问 /healthz 应为 200');

  const anon = await fetch(`${base}/`, NO_REDIRECT);
  assert.equal(anon.status, 302, '未登录访问 / 应跳登录页');

  const bad = await fetch(`${base}/login`, {
    ...NO_REDIRECT, method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password: 'nope' }).toString(),
  });
  assert.equal(bad.status, 200);
  assert.equal(bad.headers.get('set-cookie'), null);

  const good = await fetch(`${base}/login`, {
    ...NO_REDIRECT, method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password: PASSWORD }).toString(),
  });
  assert.equal(good.status, 302);
  const cookie = good.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=`));

  const app = await fetch(`${base}/`, { ...NO_REDIRECT, headers: { cookie } });
  assert.equal(app.status, 200, '带 cookie 应能进工作区');

  // ── 心跳 ──
  const before = ctl.snapshot().hbAgeMs;
  assert.ok(typeof before === 'number' && before < 10000, '启动后应当立刻打过一次心跳');

  // ── 释放 ──
  const res = await ctl.stop();
  assert.equal(res.ok, true);
  // 返回 releasing 而不是「已结束」—— `ok:true` 的含义是"这一次 scancel 发出去了、
  //   会话进了 releasing"，而不是"作业已经停了"。真守护进程会一直重试到确认作业
  //   消失（`phase_release` 的闸），客户端等不了那么久，所以只能说「已请求释放」。
  assert.equal(res.state, 'releasing');

  // 隧道必须已经关掉：再连应当失败，而不是挂住
  const afterStop = await new Promise((resolve) => {
    const s = net.connect(workspacePort, '127.0.0.1');
    s.setTimeout(1500);
    s.once('connect', () => { s.destroy(); resolve('connected'); });
    s.once('error', () => resolve('refused'));
    s.once('timeout', () => { s.destroy(); resolve('hang'); });
  });
  assert.equal(afterStop, 'refused', '释放后本地端口必须立刻拒绝连接（不能挂住）');
});

test('主动终止就是彻底终止：没有「保持作业运行」这条退路', async (t) => {
  t.after(keepAlive());
  const backend = await makeBackend(t, { enrollDelayMs: 200 });

  const ctl = new SessionController({ backend, workspaceId: 'w1' });
  await ctl.start({}, { preferredPort: await freePort(), serviceKind: CS_MANIFEST.name });
  assert.equal(ctl.state, State.RUNNING);

  // 就算有人传进来一个 `farewell: false`（「只关窗口，作业继续跑」），也必须
  // 被当成一次正常的释放 —— 一个能被用户点击触发的「不释放」开关，只会误伤：
  // 它命中的所有场景都是用户明确表达了终止意图的场景。
  const res = await ctl.stop({ farewell: false });
  assert.equal(res.ok, true);
  assert.equal(res.state, 'releasing', '必须真的走释放，不能把作业留在集群上');

  // 守护进程那边确实收到了 goodbye
  const st = await backend.rpc({ op: 'status', session_id: ctl.sessionId });
  assert.equal(st.ok, true);
  assert.notEqual(st.data.session.state, 'enrolled', '作业不应当还在跑');
});

test('取消失败时，那句「这一次未成功」必须一路走到用户眼前', async (t) => {
  t.after(keepAlive());
  const backend = await makeBackend(t, { enrollDelayMs: 200 });
  // 先跑一遍成功的那条：一个永远失败的夹具，会让下面那条断言
  //   在"warning 是写死的"这种情况下也照样绿。
  const ctlOk = new SessionController({ backend, workspaceId: 'w1' });
  await ctlOk.start({}, { preferredPort: await freePort(), serviceKind: CS_MANIFEST.name });
  const rOk = await ctlOk.stop();
  assert.equal(rOk.ok, true);
  assert.equal(rOk.state, 'releasing');
  assert.ok(!/没有成功/.test(rOk.detail), '取消失败那句话不该在成功时出现：' + rOk.detail);
  assert.ok(!/没有成功/.test(ctlOk.snapshot().warning || ''),
            '成功时不该留下那句警告：' + ctlOk.snapshot().warning);

  // ── 失败那一条 ──
  const backend2 = await makeBackend(t, { enrollDelayMs: 200 });
  backend2.cancelFails = true;
  const ctl = new SessionController({ backend: backend2, workspaceId: 'w1' });
  await ctl.start({}, { preferredPort: await freePort(), serviceKind: CS_MANIFEST.name });
  const res = await ctl.stop();

  // 形状是承重的：仍然 `ok:true`、仍然是 `releasing`。
  //    这条请求被受理了 —— 会话已经进了释放流程，守护进程会一直重试到确认
  //    作业消失。回 `ok:false` 等于说"你的动作未生效"，而它生效了、只是没做完；
  //    客户端还会因此劝用户去重试一件已经在做的事。
  assert.equal(res.ok, true, '取消失败不等于请求被拒绝');
  assert.equal(res.state, 'releasing');
  // 而那句话必须在这儿 —— 协议里 `warning` 这个字段存在的唯一理由就是被显示。
  assert.ok(/没有成功/.test(res.detail), '那句话必须回到调用方：' + res.detail);
  assert.ok(/重试/.test(res.detail), '而且要说清接下来会怎样：' + res.detail);
  // 两条路都要到：`stop()` 的返回值给的是调用点，`snapshot()` 给的是界面。
  assert.ok(/没有成功/.test(ctl.snapshot().warning || ''),
            '还必须进 snapshot().warning —— 界面读的是它：' + ctl.snapshot().warning);
});

test('意外消失（没来得及发 goodbye）时作业必须还在 —— 这才是「保活」唯一该生效的场景', async (t) => {
  t.after(keepAlive());
  const backend = await makeBackend(t, { enrollDelayMs: 200 });

  const ctl = new SessionController({ backend, workspaceId: 'w1' });
  await ctl.start({}, { preferredPort: await freePort(), serviceKind: CS_MANIFEST.name });
  assert.equal(ctl.state, State.RUNNING);

  // 模拟断电/网线被拔：进程直接没了，stop() 根本没机会被调用。
  // 这里只是「不再碰它」，然后从一个新的观察点去看守护进程那边。
  const st = await backend.rpc({ op: 'status', session_id: ctl.sessionId });
  assert.equal(st.ok, true);
  assert.equal(st.data.session.state, 'enrolled', '客户端没说话，作业就必须还活着');
  assert.ok(st.data.session.tunnel_target, '隧道目标仍应在，下次启动才能接上');

  await ctl.stop();
});

test('守护进程不可达时：不判定会话结束，且持续重试', async (t) => {
  t.after(keepAlive());
  const backend = await makeBackend(t, { enrollDelayMs: 150 });

  // 心跳间隔压到 150ms，好在测试里观察到「反复失败但不放弃」
  const ctl = new SessionController({ backend, workspaceId: 'w1', heartbeatMs: 150, statusMs: 150 });
  t.after(() => ctl.stop());
  await ctl.start({}, { preferredPort: await freePort(), serviceKind: CS_MANIFEST.name });
  assert.equal(ctl.state, State.RUNNING);

  // 让守护进程「挂掉」
  backend.debugDaemonDown(1200);
  const probe = await backend.rpc({ op: 'ping' });
  assert.equal(probe.ok, false);
  assert.equal(probe.error.kind, 'daemon_unreachable');

  // 等心跳真的打一轮失败
  await until(() => /心跳/.test(ctl.snapshot().warning || ''),
    { what: '心跳失败被记录', timeout: 3000 });

  // 核心断言：守护进程不可达【绝不能】让客户端以为会话结束了。
  //   作业还在计算节点上跑，只是我们暂时问不到它。
  assert.equal(ctl.state, State.RUNNING,
    '守护进程不可达绝不能判定会话结束');
  assert.equal(ctl.snapshot().tunnelState, 'listening', '隧道不该被拆');
  assert.match(ctl.snapshot().warning, /仍在重试/);

  // 守护进程恢复后，警告应当自己消失（而不是永远挂着）
  await until(() => !/心跳/.test(ctl.snapshot().warning || ''),
    { what: '心跳恢复后警告清除', timeout: 4000 });
});

/** 连一下本地端口，看它是拒绝、挂住、还是通的。 */
function portState(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.setTimeout(1500);
    s.once('connect', () => { s.destroy(); resolve('connected'); });
    s.once('error', () => resolve('refused'));
    s.once('timeout', () => { s.destroy(); resolve('hang'); });
  });
}

test('顺移只影响这一次会话：控制器里没有任何「把端口报告给配置」的回调', async (t) => {
  t.after(keepAlive());
  const backend = await makeBackend(t, { enrollDelayMs: 100 });

  // 让 status 永远报一个不同的 tunnel_target（作业重排到别的节点就是这样）。
  // 用常量而不是翻转一次：翻转的话下一次轮询又会变回真值，触发第二次重建，
  // 而那一次会把我们正要断言的 warning 覆盖掉。
  const realRpc = backend.rpc.bind(backend);
  let armed = false;
  backend.rpc = (req) => realRpc(req).then((resp) => {
    if (armed && req.op === 'status' && resp.ok && resp.data.session) {
      resp.data.session.tunnel_target = '127.0.0.1:1';
    }
    return resp;
  });

  // _listen 从首选端口往后扫 20 个，所以要留出余量
  let spacePort = await freePort();
  while (spacePort > 65500) spacePort = await freePort();

  const ctl = new SessionController({
    backend, spaceId: 's0000000000a1', statusMs: 80,
  });
  t.after(() => ctl.stop());      // 见下方「服务端替用户做的决定」那条的说明
  const snap = await ctl.start({}, { preferredPort: spacePort, serviceKind: CS_MANIFEST.name });
  assert.equal(snap.localPort, spacePort);

  // 这个控制器没有 onTunnelPort —— 顺移后的端口不回报给任何人。写回配置会把
  //   一次暂时的冲突变成永久的 origin 变更：冲突消失之后 origin 也回不去，而
  //   原来那份布局本来是可以回来的（下一会话绑回原端口，那份布局也跟着回来）。
  //   这一条断言就是那道闸：那个钩子在控制器上根本不存在。
  assert.equal(typeof ctl.onTunnelPort, 'undefined',
    '那一份数据的端口是只读属性，控制器里不该有把它报告出去的钩子');

  // 制造确定性的 EADDRINUSE：先停掉隧道（它自己正占着这个端口），
  // 再由测试把端口占住。不这么做的话，重建时端口是空的，永远不会顺移。
  await ctl.tunnel.stop();
  const squatter = net.createServer();
  await new Promise((r, j) => {
    squatter.once('error', j);
    squatter.listen(spacePort, '127.0.0.1', r);
  });
  t.after(() => new Promise((r) => squatter.close(r)));

  armed = true;
  await until(() => ctl.snapshot().localPort !== spacePort,
    { what: '隧道重建并顺移', timeout: 6000 });

  const moved = ctl.snapshot().localPort;
  // 丢掉 Tunnel.start() 返回值的后果：localPort 停在旧值，界面上「本地地址」
  //   那一栏从此指向一个没人监听的端口 —— 而没有任何报错。
  assert.ok(moved >= spacePort + 1 && moved <= spacePort + 19,
    `顺移应当落在扫描区间内，实际 ${moved}`);
  assert.equal(ctl.snapshot().origin, `http://127.0.0.1:${moved}`,
    'origin 必须跟着新端口走');
  assert.match(ctl.snapshot().warning || '', /被占用|已改用/,
    '顺移是丢布局的原因，必须说出来');
  // 还要说清它是暂时的：首选端口没被改掉，冲突消失之后下一会话会绑回原处、
  //   原来那份布局也跟着回来。不说这一句，用户会以为自己被永久搬走了。
  assert.match(ctl.snapshot().warning || '', /回到/,
    '顺移不改写首选端口 —— 要告诉用户下一会话会回到原来的端口');
});

test('控制器不问任何人：答过的顺移不多话，没答过的要说清"为什么没问你"', async (t) => {
  t.after(keepAlive());
  // 这一条守的是那个接缝的位置。「端口被占，要不要临时换」这个问题只能在
  //    提交之前问（见 index.js 的 `startSession`）—— 到了控制器这一层，作业
  //    已经在集群上了，那时问"要不要启动"是骗人的。所以控制器里没有
  //    `resolvePortConflict` 之类的回调，只有"这一趟答过没有"这一个事实。
  //    判据是那句话：答过的不多话，没答过的那一趟必须自己说明白，
  //      否则用户会把一个"提交之后才发现"的窗口当成一条漏掉的询问。
  // 每一趟一个新后端：假后端按真实守护进程的样子给每个 uid 限一个活跃会话，
  //   连着跑两趟会让第二趟撞上配额（拿回一句"已经有 1 个活跃会话"），而那与
  //   端口这件事毫无关系。
  const body = async (portChoice) => {
    const backend = await makeBackend(t, { enrollDelayMs: 100 });
    const port = await freePort();
    const squatter = net.createServer();
    await new Promise((r, j) => { squatter.once('error', j); squatter.listen(port, '127.0.0.1', r); });
    const ctl = new SessionController({ backend, spaceId: 's0000000000b1', statusMs: 80 });
    try {
      await ctl.start({}, { preferredPort: port, serviceKind: CS_MANIFEST.name, portChoice });
      return ctl.snapshot().warning || '';
    } finally {
      await ctl.stop();
      await new Promise((r) => squatter.close(r));
    }
  };

  const answered = await body('shift');
  assert.match(answered, /被占用/, '顺移这件事本身照旧要说出来');
  assert.match(answered, /回到/, '那句"下次会回到原端口"一个字都不能少');
  assert.doesNotMatch(answered, /没有问你/,
    '用户刚答过「启动」，再补一句"没有问你"就是多余的');

  // 答「记住并启动」的那一趟：末两句必须消失 —— "首选端口没有被改掉……
  //    下次启动会回到 X"在这条路上是假的（主进程在绑定成功之后会把新端口记进
  //    配置，见 `index.js` 的 `startSession`）。说了的话，用户会以为改回去还能把
  //    那份布局拿回来。
  const remembered = await body('remember');
  assert.match(remembered, /被占用/, '顺移这件事本身照旧要说出来');
  assert.doesNotMatch(remembered, /回到/,
    '选了「记住新配置」的那一趟不许再说"下次会回到原端口" —— 那是假的');
  assert.doesNotMatch(remembered, /没有问你/, '用户刚答过，那句是多余的');
  // 而"记成了没有"不在这里说：控制器够不着配置，它只说它知道的那一半
  //   （写没写成由主进程那条 notice 说）—— 提前报一个还没发生的结果就是编造。
  assert.doesNotMatch(remembered, /记成/,
    '控制器不许替主进程报一个还没发生的结果');

  const unanswered = await body(null);
  assert.match(unanswered, /没有问/,
    '没人答过的那一趟必须说明白它为什么没问 —— 那时作业已经提交了，'
    + '「取消」不是字面意思，所以只能顺移');

  // 而没有任何别的地方会替它问：那个接缝在控制器上根本不存在。
  //   （判据取的是"没有这个钩子"，不是"钩子返回了什么" —— 一个只有一种返回值的
  //   接缝是走不到的码。）
  const ctl = new SessionController({ backend: await makeBackend(t, {}) });
  for (const name of ['resolvePortConflict', 'onPortConflict', 'askPort', 'onTunnelPort']) {
    assert.equal(typeof ctl[name], 'undefined',
      `控制器上不该有 ${name} —— 提问的位置在提交之前，不在这里`);
  }
});

test('端口报给谁：要工作区的会话一声不吭，不要工作区的必须报实际端口', () => {
  // 这一条守的是 `_announcePort` 里那个取反的判据。写反的后果不是"报错"：
  //   一个中转站会话永远不报端口，用户那份 ssh 配置停在基准端口（或者根本没写），
  //   而面板上会话是绿的、「本地地址」那一栏也对（隧道真的在监听）——
  //   两边的日志里一个字都不提这个回调。
  //
  //   另一头同样要钉住：要工作区的会话什么都不做。端口是那一份数据的只读属性，
  //   实际值就在快照里（`localPort` / `origin`），不需要再回报给谁。
  const seen = [];
  const be = { async rpc() { return { ok: true, code: 0, data: {} }; } };

  const withSpace = new SessionController({
    backend: be, spaceId: 's0000000000a1', onRelayPort: (p) => seen.push(['space', p]),
  });
  const relay = new SessionController({
    backend: be, spaceId: null, onRelayPort: (p) => seen.push(['relay', p]),
  });

  withSpace._announcePort(18080);
  relay._announcePort(18090);

  assert.deepEqual(seen, [['relay', 18090]],
    '要工作区的会话不该把端口报给任何人；不要工作区的必须报 —— 那一份 ssh 配置'
    + '要反映当前真值，而用户认的别名恒定');
});

test('会话被守护进程回收后，本地监听必须一起收掉', async (t) => {
  t.after(keepAlive());
  const backend = await makeBackend(t, { enrollDelayMs: 100 });

  const workspacePort = await freePort();
  const ctl = new SessionController({ backend, workspaceId: 'w1', statusMs: 80 });
  t.after(() => ctl.stop());
  await ctl.start({}, { preferredPort: workspacePort, serviceKind: CS_MANIFEST.name });
  assert.equal(ctl.state, State.RUNNING);
  assert.equal(await portState(workspacePort), 'connected', '跑起来时隧道应当通');

  // 作业被回收（心跳断了 30 分钟后被 scancel 的那种）。
  // 这条路径不会经过 stop() —— 用户什么都没点，是守护进程自己收的。
  backend.debugReap();
  await until(() => ctl.state === State.ENDED,
    { what: '轮询发现会话已被回收', timeout: 6000 });

  // 留着监听的表现是「页面打不开，但也不报错」：浏览器连得上本地端口，
  // 却被 dial 接到一个已经不存在的目标上。
  assert.equal(await portState(workspacePort), 'refused',
    '会话结束后本地端口必须拒绝连接（不能挂住，也不能还接着）');
});

test('服务端替用户做的决定必须显示出来（submit 响应里的 warning）', async (t) => {
  t.after(keepAlive());
  const backend = await makeBackend(t, { enrollDelayMs: 200 });

  // 真实守护进程会在这些情况下回 warning：时间被分区 MaxTime 截断、
  // 填的内存认不出来而回退成默认值、分区权限查不到因而交给了 Slurm 的默认分区。
  // 假后端不产生 warning，所以这里把它包一层 —— 测的是客户端有没有接这个
  // 字段，而不是服务端什么时候产生它。
  const realRpc = backend.rpc.bind(backend);
  backend.rpc = (req) => realRpc(req).then((resp) => {
    if (req.op === 'submit' && resp.ok) {
      resp.data.warning = '请求的 30-00:00:00 超过上限 7-00:00:00，已按上限提交。';
    }
    return resp;
  });

  const workspacePort = await freePort();
  const ctl = new SessionController({ backend, workspaceId: 'w1' });
  // 必须注册清理。隧道是个真的 net.Server，不关掉的话 node --test 的事件循环
  //   永远不会空 —— 而 node 18 的 --test 不会强制退出，于是整个套件挂到超时，
  //   且没有任何测试失败，只有沉默。
  t.after(() => ctl.stop());
  const snap = await ctl.start({}, { preferredPort: workspacePort, serviceKind: CS_MANIFEST.name });

  assert.ok(snap, '启动应当成功 —— 有 warning 不代表失败');
  assert.equal(ctl.state, State.RUNNING);
  // 关键：这句话必须到得了界面。协议里 warning 这个字段存在的唯一理由就是
  //   被显示出来；客户端不接它，它就只是一段写给读代码的人看的注释 ——
  //   而用户会以为自己真的要到了 30 天。
  assert.match(ctl.snapshot().warning || '', /超过上限/,
    'submit 响应里的 warning 必须出现在快照里（界面直接渲染它）');
});

test('submit 不可重试：守门在 classify，不在调用点', async () => {
  const { Action, classify, shouldRetry } = require('../src/main/classify.js');
  const r = classify(
    { ok: false, code: 6, data: null, error: { kind: 'submit_failed', detail: 'sbatch 失败' } },
    { op: 'submit' });
  assert.equal(r.action, Action.FATAL);
  assert.equal(shouldRetry(r), false, 'submit 非幂等，超时重试会产生第二个作业');
});

test('打包器不在时：站点照常报得出插件，而这一份发不出来（而且说得出为什么）', async (t) => {
  const backend = await makeBackend(t);
  const find = async () => {
    const r = await backend.rpc({ op: 'plugins' });
    assert.equal(r.ok, true, '站点照常答得出清单');
    const p = r.data.plugins.find((x) => x.name === CS_MANIFEST.name);
    assert.ok(p, '插件照常出现在清单里 —— 清单与包是两件事');
    return p;
  };

  // 正对照排在最前面：没有它，下面那两条会被"什么都发不出来"一并满足，
  //   而那与"打包器不在时才是这样"在输出里长得一模一样。
  const ok = await find();
  assert.ok(ok.package && typeof ok.package === 'object',
    '打包器在的时候，这一份必须带包（否则下面那条断言证明不了任何事）');
  assert.ok(backend.packerReport().path, '而且说得出打包器在哪');

  // 打包版上漏带了打包器就是这个现场。它是这台机器上造不出来的：
  //   打包器就躺在仓库里，而"跑的是哪一份代码"不是运行期能改的。
  backend.debugNoPacker();
  const p = await find();
  // 三态里的 `null`：站点此刻生产不出来。它不是"这个键根本不出现"（本站不分发
  //   它）—— 两者在协议上是不同的话，而用户能做的事也不同。
  assert.equal(p.package, null,
    '打不出包，`package: null`（此刻生产不出来），不是把那个键抹掉');

  const rep = backend.packerReport();
  assert.equal(rep.path, null, '调试那一屏要能看出"这一份客户端里没有它"');
  assert.match(rep.why, /未找到打包器/,
    `那句提示必须说得出缺的是什么：${rep.why}`);
});

test('假站点支持多服务端口：钩子申报两个槽位，控制器分配两个端口', async (t) => {
  const tree = fixtureSiteTree();
  const jobDir = path.join(tree, 'web-demo', 'job');
  fs.writeFileSync(path.join(jobDir, 'start.sh'), [
    '#!/bin/sh',
    '# 多服务端口夹具：申报两个槽位，两个槽位各起一个服务。',
    'service_ports_web_demo() { printf "2\\n"; }',
    'start_web_demo() {',
    '    local p0="$1" p1="$2"',
    '    log "多端口服务在 ${NODE_IP}:${p0} 与 ${NODE_IP}:${p1} 上起来"',
    '    node "$(dirname "${BASH_SOURCE[0]}")/serve2.js" "$p0" "$p1" '
      + '"${LOCAL_LOG_DIR}/ready" &',
    '    SVC_PID=$!',
    '    local i',
    '    for i in $(seq 1 50); do',
    '        kill -0 "$SVC_PID" 2>/dev/null || { SVC_PID=""; return 1; }',
    '        [[ -f "${LOCAL_LOG_DIR}/ready" ]] && return 0',
    '        sleep 0.1',
    '    done',
    '    kill -TERM "$SVC_PID" 2>/dev/null; sleep 0.2; kill -KILL "$SVC_PID" 2>/dev/null',
    '    SVC_PID=""',
    '    return 1',
    '}',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(jobDir, 'serve2.js'), [
    "const fs = require('fs');",
    "const http = require('http');",
    'const ports = [Number(process.argv[2]), Number(process.argv[3])];',
    'const ready = process.argv[4];',
    'const servers = ports.map((p, i) => http.createServer((q, r) => r.end(String(i)))',
    "  .listen(p, '127.0.0.1'));",
    "Promise.all(servers.map((s) => new Promise((r) => s.once('listening', r))))",
    "  .then(() => fs.writeFileSync(ready, 'ok'));",
    '',
  ].join('\n'));

  const backend = await makeBackend(t, {
    samplePluginsDir: () => tree, enrollDelayMs: 100,
  });
  const sub = await backend.rpc({ op: 'submit', service_kind: CS_MANIFEST.name });
  assert.equal(sub.ok, true, JSON.stringify(sub));
  assert.equal('candidates' in sub.data, false, '提交应答不再带候选端口');
  const sid = sub.data.session_id;
  let sess = null;
  await until(async () => {
    const st = await backend.rpc({ op: 'status', session_id: sid });
    sess = st.ok ? st.data.session : null;
    return sess && sess.state === 'enrolled';
  }, { what: '多端口会话登记上', timeout: 15000 });

  assert.ok(Array.isArray(sess.service_ports), JSON.stringify(sess));
  assert.deepEqual(sess.service_ports.map((x) => x.slot), [0, 1]);
  assert.equal(sess.service_ports[0].port, sess.service_port);
  assert.notEqual(sess.service_ports[0].port, sess.service_ports[1].port);
  for (const slot of sess.service_ports) {
    assert.ok(slot.port >= 55001 && slot.port <= 55999,
      `服务端口要落在站点那个区间里，实际 ${slot.port}`);
    const alive = await new Promise((resolve) => {
      const s = net.connect(slot.port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    assert.equal(alive, true, `槽位 ${slot.slot} 的服务端口 ${slot.port} 上要有人在听`);
  }
  await backend.rpc({ op: 'goodbye', session_id: sid });
});
