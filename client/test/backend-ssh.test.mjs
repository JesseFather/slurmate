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
 * backend-ssh.test.mjs —— 真实后端里不需要真连一台服务器的那部分。
 *
 * 中心断言是主机密钥裁决，因为那是这一层唯一的安全属性：
 *   ssh2 默认【不校验】主机密钥，只走公钥认证却不校验对端，
 *   就退化成一个「不校验身份的加密连接」—— 比口令认证更糟。
 *
 * 真握手、exec channel、forwardOut 这三条只能在真集群上验（Phase 0），
 * 这里不假装测过它们。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const sshBackend = require('../src/main/backend-ssh.js');
const keys = require('../src/main/keys.js');
const { Action, classify } = require('../src/main/classify.js');

/** 造一个 ssh2 风格的主机密钥 blob（string(算法名) + string(公钥)）。 */
function hostKeyBlob(algorithm = 'ssh-ed25519', raw = crypto.randomBytes(32)) {
  const { sshString } = keys._internal;
  return { blob: Buffer.concat([sshString(Buffer.from(algorithm)), sshString(raw)]), raw };
}

test('RPC 命令行是编译期常量，不含任何插值', () => {
  // 这条既是防注入，也是穿过 sshd 那个 ForceCommand 守卫的必要条件
  // （命令串里不能出现 web-demo 字面量）。它一旦变成拼出来的字符串，
  // 两条性质同时失效。
  assert.equal(typeof sshBackend.RPC_CMD, 'string');
  assert.equal(sshBackend.RPC_CMD, "/bin/bash --norc -c '/usr/local/bin/slurmate rpc'");
  assert.ok(!/[$`{}]/.test(sshBackend.RPC_CMD), '不得含任何模板/变量语法');
  assert.ok(!/web-demo/.test(sshBackend.RPC_CMD), '不得含 web-demo 字面量');

  // 解释器必须是钉死的 bash，不能交给登录 shell 去挑。
  //   sshd 用 `$SHELL -c "<命令串>"` 执行 exec 请求，而 $SHELL 来自 /etc/passwd ——
  //   HPC 登录节点上常是 zsh，与 bash 并非完全互通。少了这一层，同一份客户端
  //   在不同集群上会跑出不同结果，且失败时只看得到「认证失败」。
  assert.match(sshBackend.RPC_CMD, /^\/bin\/bash --norc -c /, '必须显式指定 bash');

  // `--norc` 不是保险，是必需的：2026-11-03 真机上，一个用户的 ~/.bashrc 里有
  //   conda init 那一段，每条命令都会起一个约 40 MB 的 conda 去算 shell hook，
  //   卡在 NFS 上不退，几十条之后把该用户的 cgroup 占满，登录要等两分钟。
  //   这一条判据少掉，那次故障就会原样回来。
  assert.match(sshBackend.RPC_CMD, /--norc/,
    '必须带 --norc：否则用户 ~/.bashrc 里的初始化会跟着每一条命令跑一遍');
  // 内层命令整体被单引号包住：否则登录 shell 会把参数拆开，`rpc` 会变成 $0
  assert.match(sshBackend.RPC_CMD, /'[^']+'$/, '内层命令必须整体加引号');
});

test('命令通道没有应答也有尽头（exec 那条路的兜底）', async () => {
  // 现场：网络断掉的那一刻 `conn.exec` 的回调永远不来。`prepare()` 早就为
  //   同一条性质加了兜底，而 `rpc()` 这条路上没有 —— 一条送出去就没有下文的
  //   status 会让调用方永远等下去，对账那层是"在飞的还在飞"的闩，于是会话
  //   再也收不到"作业结束了"（用户 2026-10-26 报的现场）。
  let closed = false;
  // 一条 ssh2 通道该有的样子（`on` / `stderr` / `close`）：缺了它们，兜底那条
  //   判据还没轮到出手，测试就先被一个 TypeError 打红了 —— 红的理由会与想验的
  //   事情无关。
  const late = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    close() { closed = true; },
  });
  const b = new sshBackend.SshBackend({});
  b._profile = { user: 'u', host: 'h', port: 22 };
  b._closed = false;
  // 回调迟到 120 毫秒；预算是 40 毫秒。两个数差得够开，慢机器上也分得出来。
  b._conn = { exec(cmd, cb) { setTimeout(() => cb(null, late), 120); } };

  const t0 = Date.now();
  const resp = await b.rpc({ op: 'status' }, 40);
  assert.equal(resp.ok, false, '超时必须回一个信封，而不是抛异常（契约不许抛）');
  assert.equal(resp.error.kind, 'transport', '超时是传输层失败，由 classify 统一分档');
  assert.match(resp.error.detail, /没有应答/, `那句话要说清发生了什么：${resp.error.detail}`);
  assert.ok(Date.now() - t0 < 1000, `40 毫秒的预算不该等这么久：${Date.now() - t0} 毫秒`);

  // 迟到的那个回调：不许把通道挂上来，也不许再 resolve 一次。
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(closed, true, '迟到的通道要当场关掉，否则它在登录节点上一直开着');
});

test('握手超时之后：空转命令把「shell 起不来」与「命令自己卡住」分开', async () => {
  // 现场：界面上写「已连上 <host>，但无法执行 slurmate rpc：登录节点上的
  //   命令超过 180 秒没有应答」。这一句至少有三种原因 ——
  //   登录 shell 的启动脚本卡住、家目录所在的共享盘卡死、命令本身起不来 ——
  //   而三种修法完全不同。这里钉住的那条判据是：再问一条空转命令（/bin/true）。
  const b = new sshBackend.SshBackend({});

  // 1) 空转命令也没有回音：结论在登录 shell 这一侧。
  const stuck = { exec() { /* 回调永远不来 —— 与真机上那条 exec 相同 */ } };
  // 探针的超时定时器是 unref 的（生产上程序退出时不该为它多等 8 秒）。
  //   用例里没有别的句柄，得自己撑住事件循环，否则这条 await 永远不回来。
  const keep = setTimeout(() => {}, 500);
  const r1 = await b._probeShell(stuck, 40);
  clearTimeout(keep);
  assert.equal(r1.timedOut, true, `没回音要判成超时：${JSON.stringify(r1)}`);
  const h1 = sshBackend.shellProbeHint(r1, { user: 'u', host: 'h' });
  assert.match(h1, /卡住的是登录节点上的 shell 启动脚本/,
    `要指向 shell 的启动脚本，而不是笼统地再说一次超时：${h1}`);
  assert.match(h1, /ssh u@h true/, '要给一条能自己核对的命令');
  // `.profile` 必须点名：2026-11-03 那位用户的 conda 就写在 `.profile` 里，
  //   而 `--norc` 管不到它。只提 `.bashrc` 与 `.zshenv` 会让他查错文件。
  assert.match(h1, /\.profile/, '要列出登录 shell 真正会读的那几个文件');

  // 2) 空转命令立刻回 0：shell 是好的，卡住的是 slurmate 命令本身。
  const fine = {
    exec(_cmd, cb) {
      const s = new EventEmitter();
      s.end = () => { s.emit('exit', 0); s.emit('close'); };
      cb(null, s);
    },
  };
  const r2 = await b._probeShell(fine);
  assert.equal(r2.ok, true, `一条立刻退出的命令应当判成正常：${JSON.stringify(r2)}`);
  assert.match(sshBackend.shellProbeHint(r2, { user: 'u', host: 'h' }),
    /卡住的是 slurmate 命令本身/,
    '结论要指向命令那一侧，而且要给手工核对的入口');

  // 3) 通道在问它的这一下断了：第三种结论，不许冒充前两种。
  const broken = { exec(_cmd, cb) { cb(new Error('通道断了')); } };
  const r3 = await b._probeShell(broken);
  assert.match(sshBackend.shellProbeHint(r3, { user: 'u', host: 'h' }),
    /通道断了/, '问不到也要如实说问不到');

  // 没有结论时一个字都不追加（调用方直接拼在错误后面）。
  assert.equal(sshBackend.shellProbeHint(null, { user: 'u', host: 'h' }), '');
});

test('常驻通道失败几次之后仍然会再试：暂时性故障要能自己回来', () => {
  // 2026-11-02 真机：登录节点在大量文件复制期间把三次重开都耗掉，此后这条
  //   SSH 连接永久走 exec —— 接管做不了（身份只在常驻通道上报），提交与
  //   对账也变成一条命令一个 channel。节点恢复之后客户端再也不会自己回来。
  // 2 / 4 / 8 / 16 / 32 / 60 秒，之后封顶一分钟 —— 不再有"试够就算了"。
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 500].map(sshBackend.streamReopenDelay),
    [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000],
    '指数退避涨到一分钟就停在那里');
  assert.equal(sshBackend.streamReopenDelay(-1), 2000, '坏输入按第一次算');

  // 而排重开这件事本身：次数用完之后仍然要排下一次。
  const b = new sshBackend.SshBackend({});
  b._closed = false;
  b._conn = {};
  b._streamAttempt = 50;
  b._scheduleStreamReopen();
  assert.ok(b._streamTimer,
    '三次之后该慢下来，而不是停下 —— 停下的那天这条连接再也回不到常驻通道');
  clearTimeout(b._streamTimer);
});

test('连着开不出命令通道：第三次之后结束这条 SSH 连接，让重连接手', async () => {
  // 现场（2026-11-02）：接管失败，原话是「无法在登录节点上执行命令：
  //   (SSH) Channel open failure: open failed」，而此后每一条 RPC 都撞同一句 ——
  //   连接已经不能再起命令，客户端却一直对着它重试。
  const b = new sshBackend.SshBackend({});
  b._profile = { user: 'u', host: 'h', port: 22 };
  b._closed = false;
  let ended = 0;
  const conn = {
    exec(_cmd, cb) { cb(new Error('(SSH) Channel open failure: open failed')); },
    end() { ended += 1; },
  };
  b._conn = conn;

  const r1 = await b.rpc({ op: 'status' }, 1000);
  assert.equal(r1.ok, false);
  assert.equal(ended, 0, '一次可能只是这一下会话数到顶，先别动连接');
  assert.equal(b._channelOpenFailures, 1);

  await b.rpc({ op: 'status' }, 1000);
  assert.equal(ended, 0, '第二次仍然可能只是刚才那一下的余波');

  await b.rpc({ op: 'status' }, 1000);
  assert.equal(ended, 1, '连续三次开不出通道，这条连接就不能再用了');

  // 成功开出一次通道就清零 —— 否则一次偶尔撞上的会话数上限会攒到三次。
  const b2 = new sshBackend.SshBackend({});
  b2._conn = {
    exec(_cmd, cb) {
      const s = new EventEmitter();
      s.stderr = new EventEmitter();
      s.end = () => { s.emit('exit', 1); s.emit('close'); };
      cb(null, s);
    },
  };
  b2._channelOpenFailures = 2;
  await b2.rpc({ op: 'status' }, 1000);
  assert.equal(b2._channelOpenFailures, 0);
});

// ── 应答解析：这道缝挡的是「登录节点的 shell 环境不干净」──────────────────────
//
// sshd 用登录 shell 解释我们发过去的命令串，所以 rc 文件（zsh 的 ~/.zshenv 连 `-c`
// 都会读，bash 不会）可能在应答前后打印东西。取「最后一行」是碰巧够用，
// 规则必须写死并测住。

test('应答解析：干净的输出', () => {
  const r = sshBackend.pickEnvelope('{"ok":true,"code":0,"data":{"x":1}}\n');
  assert.equal(r.found, true);
  assert.equal(r.envelope.data.x, 1);
});

test('★ 应答解析：rc 文件在【前面】打印了东西也不受影响', () => {
  // 现场长这样：一句欢迎语 / 一段 module 加载信息，然后才是真正的应答
  const out = 'Welcome to node01\n'
            + 'Modules: gcc/12.2 loaded\n'
            + '{"ok":true,"code":0,"data":{"session_id":"abc"}}\n';
  const r = sshBackend.pickEnvelope(out);
  assert.equal(r.found, true, 'rc 的噪声不该让一个合法应答变成「解析失败」');
  assert.equal(r.envelope.data.session_id, 'abc');
});

test('★ 应答解析：应答【后面】还有噪声也照样找得到', () => {
  const r = sshBackend.pickEnvelope('{"ok":true,"code":0,"data":null}\nlogout\n');
  assert.equal(r.found, true);
});

test('★ 应答解析：不带布尔 ok 的 JSON 一律不认 —— 那是噪声，不是应答', () => {
  // rc 文件里打印一段 JSON（配置、状态、随便什么）是真实存在的。
  // 认了它，它就会被塞进 classify() 当成守护进程的应答，然后被解释成一个
  // 关于协议的错误 —— 而真正的原因（shell 环境不干净）连提都不会被提到。
  for (const junk of ['{"theme":"dark"}', '[1,2,3]', '"just a string"', '{}}']) {
    const r = sshBackend.pickEnvelope(junk + '\n');
    assert.equal(r.found, false, `${junk} 不该被当成应答`);
    assert.deepEqual(r.lines, [junk]);
  }
});

test('应答解析：完全不是 JSON 时把原始输出带回来（现场比结论重要）', () => {
  const r = sshBackend.pickEnvelope('bash: /usr/local/bin/slurmate: No such file\n');
  assert.equal(r.found, false);
  assert.equal(r.lines.length, 1, '要把原始行给出来，调用方才能报出真正的现场');
});

test('应答解析：空输出', () => {
  assert.deepEqual(sshBackend.pickEnvelope(''), { found: false, lines: [] });
  assert.deepEqual(sshBackend.pickEnvelope('\n  \n'), { found: false, lines: [] });
});

test('主机密钥指纹与 ssh-keygen -lf 同款：对 blob 取 SHA256', () => {
  const { blob, raw } = hostKeyBlob();
  const expected = 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '');
  assert.equal(sshBackend.hostKeyFingerprint(blob), expected);
  // 指纹算的是整个 blob（含算法名），不是那 32 字节裸公钥 ——
  // 算错了会与管理员公布的指纹对不上，用户核对时会被误导
  assert.notEqual(sshBackend.hostKeyFingerprint(blob), sshBackend.hostKeyFingerprint(raw));
  assert.equal(sshBackend.hostKeyFingerprint(null), null);
  assert.equal(sshBackend.hostKeyFingerprint(Buffer.alloc(0)), null);
});

test('从主机密钥 blob 里取算法名', () => {
  assert.equal(sshBackend.hostKeyAlgorithm(hostKeyBlob('ssh-ed25519').blob), 'ssh-ed25519');
  assert.equal(sshBackend.hostKeyAlgorithm(hostKeyBlob('ssh-rsa').blob), 'ssh-rsa');
  assert.equal(sshBackend.hostKeyAlgorithm(Buffer.from([0, 0, 0])), null, '截断的输入要返回 null');
});

test('★ 第一次见到的未知主机：拒绝，并把指纹交回界面', () => {
  const b = new sshBackend.SshBackend({ hostKeyCheck: () => 'new' });
  const { blob } = hostKeyBlob();
  const verdict = b._judgeHostKey(blob);

  assert.notEqual(verdict, 'accept', '未知主机不得直接放行');
  assert.equal(verdict.code, 'host_key_unknown');
  assert.equal(verdict.hostKey.fingerprint, sshBackend.hostKeyFingerprint(blob));
  assert.equal(verdict.hostKey.algorithm, 'ssh-ed25519');
});

test('★ 用户刚确认过的那个指纹：放行 —— 且只放行这一个', () => {
  const { blob } = hostKeyBlob();
  const fp = sshBackend.hostKeyFingerprint(blob);

  const b = new sshBackend.SshBackend({ hostKeyCheck: () => 'new', trustHostKey: fp });
  assert.equal(b._judgeHostKey(blob), 'accept');

  // 换一个指纹（模拟另一台主机冒用同一次确认）必须仍被拒
  const other = hostKeyBlob();
  assert.notEqual(b._judgeHostKey(other.blob), 'accept',
    'trustHostKey 只该放行用户确认的那一个指纹');
});

test('★ 主机密钥变了：永远拒绝，且报出原指纹', () => {
  const { blob } = hostKeyBlob();
  const b = new sshBackend.SshBackend({
    hostKeyCheck: () => 'changed',
    expectedHostKey: 'SHA256:OLDFINGERPRINT',
  });
  const verdict = b._judgeHostKey(blob);

  assert.notEqual(verdict, 'accept', '变更的主机密钥绝不放行');
  assert.equal(verdict.code, 'host_key_changed');
  assert.match(verdict.error, /SHA256:OLDFINGERPRINT/, '要把原指纹给出来，用户才能判断是重装还是中间人');

  // 即使调用方误传了 trustHostKey 也不能放行 —— 变了就是变了
  const b2 = new sshBackend.SshBackend({
    hostKeyCheck: () => 'changed',
    trustHostKey: sshBackend.hostKeyFingerprint(blob),
  });
  assert.notEqual(b2._judgeHostKey(blob), 'accept',
    '「变了」不接受信任，只接受用户显式地忘掉旧指纹');
});

test('已知且一致的主机：放行', () => {
  const { blob } = hostKeyBlob();
  const b = new sshBackend.SshBackend({ hostKeyCheck: () => 'known' });
  assert.equal(b._judgeHostKey(blob), 'accept');
});

test('没提供 hostKeyCheck 时按「未知」处理，不默认放行', () => {
  const b = new sshBackend.SshBackend({});
  const verdict = b._judgeHostKey(hostKeyBlob().blob);
  assert.notEqual(verdict, 'accept', '缺少裁决函数时的默认必须是拒绝，不是放行');
  assert.equal(verdict.code, 'host_key_unknown');
});

test('连接前缺私钥/缺字段时明确失败，不去尝试握手', async () => {
  const b = new sshBackend.SshBackend({});
  const r = await b.connect({ user: 'a', host: 'h', port: 22 });
  assert.equal(r.ok, false);
  assert.match(r.error, /私钥/);

  const b2 = new sshBackend.SshBackend({ privateKey: 'x' });
  assert.equal((await b2.connect({})).ok, false);
  assert.match((await b2.connect({})).error, /不完整/);
  assert.equal((await b2.connect({ user: 'a', host: 'h', port: 0 })).ok, false);
});

test('★ 私钥解析不了时返回明确的错误，而不是抛异常穿出去', async () => {
  // 缺陷形态：ssh2 的 Client.connect() 对无法解析的私钥同步抛异常，而它在
  // Promise 执行器里 —— 于是变成 rejection 穿出「不抛异常」的契约，在真机上表现为
  // 主进程一个没人处理的 rejection，界面什么都不显示。
  const bogus = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n';
  const b = new sshBackend.SshBackend({ privateKey: bogus });
  const r = await b.connect({ user: 'a', host: 'h', port: 22 });   // 必须 resolve，不能 reject
  assert.equal(r.ok, false);
  assert.equal(r.code, 'bad_private_key');
  assert.match(r.error, /私钥无法解析/);

  // 连一把真的密钥都不能让这条路径去碰网络：本用例里 host 是无效的，
  // 若真去握手会超时。用一把正常密钥验证它会走到握手那一步（返回的不是 bad_private_key）。
  const good = keys.generate().privateKeyPem;
  const b2 = new sshBackend.SshBackend({ privateKey: good });
  const r2 = await Promise.race([
    b2.connect({ user: 'nobody', host: '127.0.0.1', port: 1 }),
    new Promise((res) => setTimeout(() => res({ ok: false, error: '连不上' }), 3000)),
  ]);
  assert.notEqual(r2.code, 'bad_private_key', '合法私钥不该被判成格式错误');
});

test('已实现（isImplemented 为真）—— 后端选择没有"退回假站点"这一支', () => {
  // 这一条守的是 `createBackend` 的形状：假站点只由测试进程进入，
  //   而"真后端没实现"不再是一条静默的退路（真发生的时候，用户会以为连上了
  //   集群、其实在跟一个本地假服务打交道）。
  //   今天 `isImplemented()` 恒为真，所以那一支是死的 —— 但死的那一支也要
  //   说得出它为什么死，而这一条就是它被翻出来时会红的地方。
  assert.equal(sshBackend.isImplemented(), true);

  // 同时钉住选择器的形状（本机跑不起真集群，所以这一条只能读源码文本）：
  //   一个没有 SSH 后端的构建必须响亮地坏，而不是悄悄给一个假站点。
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'backend.js'), 'utf8');
  assert.equal((src.match(/new FakeBackend/g) || []).length, 1,
    '假站点只许在一个地方被构造');
  const atTest = src.indexOf('if (opts.test) {');
  const atFake = src.indexOf('new FakeBackend');
  assert.ok(atTest > 0 && atFake > atTest,
    '假站点必须只由 `opts.test`（测试进程）那一支进来 —— 它是唯一一条路');
  const tail = src.slice(src.indexOf('if (!ssh.isImplemented())'));
  assert.match(tail, /throw new Error/,
    '没有 SSH 后端时要**响亮地坏**，不许静默退回假站点');
});

// ── 传输层失败的信封 ─────────────────────────────────────────────────────────
test('★ kind=transport 的信封被 classify 归为传输层，而不是「守护进程说了不行」', () => {
  // 后端的契约是「rpc 不抛异常」，所以传输层失败要表达成一个信封。
  // 少了这条规则，它会掉进 FATAL —— 而 FATAL 不重试。
  // 那意味着一次网络抖动就会被当成终局错误，心跳也会停。
  const env = { ok: false, code: null, data: null,
                error: { kind: 'transport', detail: '命令无法运行' } };
  const c = classify(env, { op: 'heartbeat' });
  assert.equal(c.action, Action.TRANSPORT);
  assert.match(c.message, /命令无法运行/, '要带上具体原因，而不是笼统的「没有返回应答」');
});

test('★ kind=cli_missing 归为 FATAL：站点上没有命令，重试不会变好', () => {
  const env = { ok: false, code: null, data: null,
                error: { kind: 'cli_missing',
                         detail: '站点上没有 Slurmate 的命令（可能刚被卸载或没有装好）。' } };
  const c = classify(env, { op: 'status' });
  assert.equal(c.action, Action.FATAL);
  assert.match(c.message, /没有 Slurmate 的命令/);
});

test('★★ 命令不在（退出 127 + No such file）：rpc 报 cli_missing，并把重连停掉',
  async (t) => {
    const b = connectedBackend();
    b._conn.exec = (cmd, cb) => {
      const s = new EventEmitter();
      s.stderr = new EventEmitter();
      s.close = () => {};
      s.end = () => {};
      setImmediate(() => {
        s.stderr.emit('data', Buffer.from(
          'bash: /usr/local/bin/slurmate: No such file or directory\n', 'utf8'));
        s.emit('exit', 127);
        s.emit('close');
      });
      cb(null, s);
    };
    const states = [];
    b.on('state', (s) => states.push(s));
    const r = await b.rpc({ op: 'status' });
    assert.equal(r.ok, false);
    assert.equal(r.error.kind, 'cli_missing',
      '不能退化成 transport：那会被当成一次网络抖动，一直重试');
    assert.equal(b._definitive, true);
    assert.equal(states.length, 1);
    assert.equal(states[0].definitive, true);
    assert.equal(states[0].connected, false);
    t.after(() => { if (b._reconnectTimer) clearTimeout(b._reconnectTimer); });
  });

test('★ 主动 close 也广播断开（左栏与浮窗那一行不许停在「已连接」）', async () => {
  const b = connectedBackend();
  const states = [];
  b.on('state', (s) => states.push(s));
  await b.close();
  assert.equal(states.length, 1);
  assert.equal(states[0].connected, false);
  assert.match(states[0].detail, /关闭/);
});

test('★ 退出码正常但输出不是应答：仍然是 transport，不误判成命令不在', async () => {
  const b = connectedBackend();
  b._conn.exec = (cmd, cb) => {
    const s = new EventEmitter();
    s.stderr = new EventEmitter();
    s.close = () => {};
    s.end = () => {};
    setImmediate(() => {
      s.stderr.emit('data', Buffer.from('something else\n', 'utf8'));
      s.emit('exit', 1);
      s.emit('close');
    });
    cb(null, s);
  };
  const r = await b.rpc({ op: 'status' });
  assert.equal(r.error.kind, 'transport');
  assert.equal(b._definitive, false);
});

test('★★ 连上去但命令不在：connect 回 cli_missing，界面拿到的是能读懂的那一句',
  async (t) => {
    const ssh2 = require('ssh2');
    const realClient = ssh2.Client;
    class MissingClient extends EventEmitter {
      connect() { setImmediate(() => this.emit('ready')); }
      end() {}
      exec(cmd, cb) {
        if (cmd === sshBackend.STREAM_CMD) {
          return setImmediate(() => cb(new Error('用例里不建常驻通道')));
        }
        const s = new EventEmitter();
        s.stderr = new EventEmitter();
        s.close = () => {};
        s.end = () => {};
        cb(null, s);
        setImmediate(() => {
          s.stderr.emit('data', Buffer.from(
            'bash: /usr/local/bin/slurmate: No such file or directory\n', 'utf8'));
          s.emit('exit', 127);
          s.emit('close');
        });
      }
    }
    ssh2.Client = MissingClient;
    t.after(() => { ssh2.Client = realClient; });

    const b = new sshBackend.SshBackend({ privateKey: keys.generate().privateKeyPem });
    const r = await b.connect({ user: 'u', host: 'h', port: 22 });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'cli_missing');
    assert.match(r.error, /没有 Slurmate 的命令/);
    assert.equal(b._definitive, false,
      '手动连接不广播收尾 —— 界面本来就停在连接屏，只差一句能读懂的原因');
  });

// ── 认证失败：把 ssh2 的原话翻译成能指向根因的话 ─────────────────────────────
//
// 这一节存在的理由很具体：真机上「All configured authentication methods failed」
// 是用户唯一看得到的东西，而它完全不提用的是哪把钥匙——于是唯一能做出的反应
// 是反复重试。这句话的真实含义很窄：服务器不认这把公钥。

test('★ ssh2 的认证失败原话被认出来', () => {
  assert.equal(sshBackend.AUTH_FAILED_RE.test('All configured authentication methods failed'), true);
  assert.equal(sshBackend.AUTH_FAILED_RE.test('all configured authentication methods failed'), true,
    '大小写不该决定识别与否');
  // 别的错误不能被误判成认证失败 —— 它们的修法完全不同
  assert.equal(sshBackend.AUTH_FAILED_RE.test('Timed out while waiting for handshake'), false);
  assert.equal(sshBackend.AUTH_FAILED_RE.test('Host verification failed'), false);
  assert.equal(sshBackend.AUTH_FAILED_RE.test('connect ECONNREFUSED'), false);
});

test('★ 认证失败的说明必须带指纹与公钥 —— 否则用户无从核对', () => {
  const { publicKeyLine, fingerprint } = keys.generate('slurmate-20260914');
  const msg = sshBackend.authFailureDetail({
    user: 'alice', host: '198.51.100.10', port: 10100,
    keyType: 'ssh-ed25519', keyFingerprint: fingerprint, publicKeyLine,
  });

  assert.match(msg, /alice@198\.51\.100\.10:10100/, '要说是对哪台机器、哪个账户被拒了');
  assert.ok(msg.includes(fingerprint), '指纹是用户唯一能拿去和 IDM 对照的东西');
  assert.ok(msg.includes(publicKeyLine), '公钥要原样给出来，用户可直接复制去核对');
  assert.match(msg, /ssh-keygen -lf/, '给一条能自己跑的核对命令，而不是让他去猜');
  // 「拒绝」而不是「连不上」—— 这两件事的下一步动作完全不同
  assert.match(msg, /拒绝/);
  assert.ok(!/无法连接|网络/.test(msg), '别把它说成网络问题');
});

test('缺字段时不抛异常，而是如实说「未知」', () => {
  const msg = sshBackend.authFailureDetail({ user: 'u', host: 'h', port: 22 });
  assert.match(msg, /u@h:22/);
  assert.match(msg, /指纹 未知/);
  assert.match(msg, /未能获取公钥/);
});

test('★ 已经连着时再连一次：返回值里**仍然**要带着 daemonVersion', async () => {
  // 这一格是握手落地时才浮出来的真缺陷：`_open()` 在"已经连着"时短路返回，
  //   而那一支没有 `daemonVersion` —— 于是调用方（index.js 的版本闸）拿到
  //   `undefined`，而 `undefined` 在那条判定的三态里是"答了却没有版本号"，
  //   每一次重连都误报一句"对面不是我们的守护进程"。它连的明明就是上一次
  //   那一台，而这个误报还会顺带把用户的注意力引到链路上（那句话不谈版本）。
  const b = new sshBackend.SshBackend({});
  b._conn = {};                       // 假装连着（这一支不碰网络）
  b._whoami = { user: 'x' };
  b._daemonVersion = '2.5';
  b._daemonPreview = true;
  const r = await b._open();
  assert.equal(r.ok, true);
  assert.equal(r.daemonVersion, '2.5',
    '短路那一支漏了 daemonVersion ⇒ 每次重连都误报"对面不是我们的守护进程"');
  assert.equal(r.daemonPreview, true,
    '短路那一支漏了 daemonPreview ⇒ 预览版被当成正式版，重连时误拦更低的客户端');
});

test('★★ 换一台机器再 connect：**必须真的拨号**，不许拿上一台的身份冒充', async () => {
  // 这一格是「系统报告成功，而事情没成」里最坏的一种，因为连"未成功"都看不出来：
  //    `_open()` 在"已经连着"时是短路返回上一条连接的 whoami / daemonVersion 的
  //    （那是给同一台的第二次 connect 准备的），可它不看要连的是哪一台。
  //    于是"换一条连接"的真实后果是：拨号 0 次、`_conn` 还是旧的那条、`_profile`
  //    已经写成新的 —— 三种事实互相矛盾，而返回的是上一台的身份。
  //    调用方（index.js 的 doConnect）据此认定"连上了新站点"：窗口标题写新站点、
  //    界面上新站点显示「已连接」，而每一次 RPC 都发给旧站点。
  const b = connectedBackend();               // _conn 在，_profile = u@h:1
  b._whoami = { user: 'u' };
  b._daemonVersion = '0.8';
  const oldConn = b._conn;
  let dialed = 0;
  b._openOnce = () => {
    dialed += 1;
    b._conn = fakeConn();                     // 真拨号会把 _conn 换成新的那条
    return Promise.resolve({ ok: true, whoami: { user: 'bob' }, daemonVersion: '0.9' });
  };
  const r = await b.connect({ user: 'bob', host: '192.0.2.9', port: 22 },
    { privateKey: keys.generate().privateKeyPem });

  assert.equal(dialed, 1, '换一台必须真的去拨号 —— 短路返回上一条就是"报告成功而事情未成功"');
  assert.equal(r.whoami.user, 'bob', '回来的必须是**新那一台**的身份');
  assert.equal(r.daemonVersion, '0.9', '版本号也必须是新那一台的 —— 拿它去过版本闸');
  assert.notEqual(b._conn, oldConn, '`_conn` 要换成新那条，旧的必须已经拆掉');
  assert.deepEqual(b._profile, { user: 'bob', host: '192.0.2.9', port: 22 });

  // 判据是三元组，不是"主机名变了没有"：同一个登录节点上的另一个端口
  //   是另一台守护进程（端口是配置里那条连接的一部分），它同样必须真拨号。
  let dialed2 = 0;
  b._openOnce = () => {
    dialed2 += 1;
    b._conn = fakeConn();
    return Promise.resolve({ ok: true, whoami: { user: 'bob' }, daemonVersion: '0.9' });
  };
  const r2 = await b.connect({ user: 'bob', host: '192.0.2.9', port: 2222 },
    { privateKey: keys.generate().privateKeyPem });
  assert.equal(dialed2, 1, '★ 只有端口不同也是**另一台** —— 照样要真拨号');
  assert.deepEqual(b._profile, { user: 'bob', host: '192.0.2.9', port: 2222 });

  // 反侧：同一台再 connect 一次仍然短路（不重复拨号）—— 这条语义不能被上面
  //   那一改顺手去掉，每一次重连都真拨一次号是白花的。
  let again = 0;
  b._openOnce = () => { again += 1; return Promise.resolve({ ok: true }); };
  const r3 = await b._open();
  assert.equal(again, 0, '同一台的重连照旧走短路那一支');
  assert.equal(r3.ok, true);
});

test('★ 断开之后 daemonVersion 跟着清掉（下一条连接不许报上一条的号）', async () => {
  // 它是这一条连接的事实，所以要与 `_conn` 同生共死：留着的话，下一条连接
  // 会拿着上一条的版本号去做判定 —— 而"上一条是哪一台"在两条连接之间没有任何保证。
  const b = new sshBackend.SshBackend({});
  b._conn = {};
  b._daemonVersion = '2.5';
  b._daemonPreview = true;
  await b.close();
  assert.equal(b._daemonVersion, null, '断开之后它必须回到"不知道"');
  assert.equal(b._daemonPreview, null, '预览版那一格同生共死');
  assert.equal(b.connected, false);
});

// ── 两条链路：什么时候走常驻通道，什么时候退回 exec ────────────────────────
//
// 这一层验的是选择，不是字节层 —— 字节层在 resident-channel.test.mjs 里
//   （那边不需要 SSH）。真握手仍然只能在真集群上验，这里不假装测过。

const { EventEmitter } = require('node:events');

/** 测试进程要自己撑住事件循环 —— 这里的定时器都 unref 了（理由见 session.js）。 */
function keepLoop(t) {
  const h = setInterval(() => {}, 1000);
  t.after(() => clearInterval(h));
}

test('常驻通道超时（登录 shell 卡住）：后面的握手一条都不发', async (t) => {
  // 2026-11-03 真机：登录 shell 激活 `.profile` 里的 conda，卡在 NFS 上。
  //   每一条 exec 都再起一份 shell —— 连接一次就起四五个，进程越堆越多。
  //   超时说明登录节点上的 shell 根本起不来，后面那几条不是"还有机会"。
  const ssh2 = require('ssh2');
  const realClient = ssh2.Client;
  const made = [];
  class FakeClient extends EventEmitter {
    constructor() { super(); this.execs = []; made.push(this); }
    connect() { setImmediate(() => this.emit('ready')); }
    end() {}
    exec(cmd, cb) { this.execs.push(cmd); /* 永不回调：shell 卡住 */ }
  }
  ssh2.Client = FakeClient;
  t.after(() => { ssh2.Client = realClient; });
  keepLoop(t);

  const b = new sshBackend.SshBackend({ privateKey: keys.generate().privateKeyPem });
  b._streamProbeMs = 20;
  t.after(() => { try { b.close(); } catch { /* 尽力 */ } });

  const r = await b.connect({ user: 'u', host: 'h', port: 22 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'shell_stuck', '要说清是 shell 卡住，不是 CLI 旧');
  assert.match(r.error, /\.profile/, '提示要指向登录 shell 会读的文件');
  assert.equal(made[0].execs.length, 1,
    '只发常驻通道那一条；ping / whoami / 建目录一条都不许再发');
});

test('常驻通道开出来了但 ping 不答：同样早停，不再发后面的 exec', async (t) => {
  // 与上一条只差一层：`conn.exec` 的回调来了（通道开出来了），但通道上的
  //   `ping` 在探针预算内没答。登录 shell 卡住时两种形态都会出现，而两种都
  //   不该让后面那几条握手再各起一份 shell。
  const ssh2 = require('ssh2');
  const realClient = ssh2.Client;
  const made = [];
  class FakeClient extends EventEmitter {
    constructor() { super(); this.execs = []; made.push(this); }
    connect() { setImmediate(() => this.emit('ready')); }
    end() {}
    exec(cmd, cb) {
      this.execs.push(cmd);
      if (cmd === sshBackend.STREAM_CMD) return setImmediate(() => cb(null, new FakeDuplex()));
      return undefined;
    }
  }
  ssh2.Client = FakeClient;
  t.after(() => { ssh2.Client = realClient; });
  keepLoop(t);

  const b = new sshBackend.SshBackend({ privateKey: keys.generate().privateKeyPem });
  b._streamProbeMs = 20;
  t.after(() => { try { b.close(); } catch { /* 尽力 */ } });

  const r = await b.connect({ user: 'u', host: 'h', port: 22 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'shell_stuck');
  assert.equal(made[0].execs.length, 1,
    '只发常驻通道那一条；ping / whoami / 建目录一条都不许再发');
});

test('认证成功但还没握手完：重连计数不清零', async (t) => {
  // 2026-11-03 真机：登录节点的登录 shell 会激活用户 `.profile` 里的 conda，
  //   而 conda 卡在 NFS 上不退。SSH 认证能过，随后的 ping / whoami 全卡住，
  //   直到 keepalive 把连接杀掉。重连计数原先在 `ready` 清零，于是每一轮都从
  //   1 秒重新排 —— 连接一条接一条地建，每一条都在登录节点上起一套 shell 与
  //   conda，进程越堆越多，用户只能关掉软件。
  const ssh2 = require('ssh2');
  const realClient = ssh2.Client;
  const made = [];
  class FakeClient extends EventEmitter {
    constructor() { super(); made.push(this); }
    connect() { setImmediate(() => this.emit('ready')); }
    end() {}
    exec() { /* 永不回调：登录 shell 卡在 conda 上 */ }
  }
  ssh2.Client = FakeClient;
  t.after(() => { ssh2.Client = realClient; });
  keepLoop(t);

  const b = new sshBackend.SshBackend({ privateKey: keys.generate().privateKeyPem });
  t.after(() => { try { b.close(); } catch { /* 尽力 */ } });
  b._profile = { user: 'u', host: 'h', port: 22 };
  b._closed = false;
  b._attempt = 4;

  b._open();                                  // 不 await：握手会挂在 exec 上
  await new Promise((res) => setImmediate(res));
  assert.equal(b._attempt, 4, 'ready 不是清零点：认证成功不等于这条连接能用');

  made[0].emit('close');
  assert.equal(b._attempt, 5, '断开之后照常递增 —— 退避不能每次退回 1 秒');
});

/** exec 那条路的假 channel：`end(body)` 之后回一条应答并关闭。 */
class FakeExecStream extends EventEmitter {
  constructor(reply) {
    super();
    this.stderr = new EventEmitter();
    this.sentBody = null;
    this._reply = reply;
  }

  end(body) {
    this.sentBody = body;
    setImmediate(() => {
      if (this._reply !== null) this.emit('data', Buffer.from(this._reply + '\n', 'utf8'));
      this.emit('exit');
      this.emit('close');
    });
  }

  close() { /* 用例不关心 */ }
}

/** 常驻通道那条路的假 duplex。 */
class FakeDuplex extends EventEmitter {
  constructor() {
    super();
    this.written = '';
    this.closed = false;
    // 通道的 stderr 是命令串里那一段 shell 回话的地方（建目录的回执）。
    this.stderr = new EventEmitter();
  }

  write(s) { this.written += s; return true; }
  close() { this.closed = true; this.emit('close'); }
  feed(s) { this.emit('data', Buffer.from(s, 'utf8')); }
  feedErr(s) { this.stderr.emit('data', Buffer.from(s, 'utf8')); }

  /**
   * 回一条应答，rid 回填成最后那条请求的 —— 守护进程就是这么做的
   * （`handle_line` 里 `resp["rid"] = rid`）。
   * 夹具这里省掉 rid 的话，应答会被当成噪声丢掉，而症状是"探针超时"——
   *   一句指向通道的话，而问题在夹具。
   */
  answer(payload) {
    const last = this.written.split('\n').filter(Boolean).pop();
    const rid = last ? JSON.parse(last).rid : null;
    this.feed(JSON.stringify({ ...payload, rid }) + '\n');
  }
}

/** 探针与 whoami 都会用的一个正常应答。 */
const PONG = { ok: true, code: 0, data: { pong: true, version: '0.8' }, error: null };

function fakeConn() {
  const c = {
    execs: [],
    streamChannel: null,
    execStream: null,
    // 常驻通道那条 exec 给一个 duplex；其余给一条一次性的假 channel。
    exec(cmd, cb) {
      c.execs.push(cmd);
      if (cmd === sshBackend.STREAM_CMD) {
        c.streamChannel = c.streamChannel || new FakeDuplex();
        cb(null, c.streamChannel);
      } else {
        c.execStream = new FakeExecStream(JSON.stringify(PONG));
        cb(null, c.execStream);
      }
    },
  };
  return c;
}

/**
 * `prepare()` 用的假 channel：按给定退出码关掉。
 *
 * 与 `FakeExecStream` 分开写，是因为它那条 `close` 不带退出码（RPC 那条路
 *   不看退出码，只看有没有解析出信封）。而 `prepare()` 的判据恰恰是退出码 ——
 *   复用那一份的话，"rc≠0 要报失败"这条永远走不到，而它会静默地通过。
 */
function prepareConn(code, stderrText = '') {
  return {
    execs: [],
    exec(cmd, cb) {
      this.execs.push(cmd);
      const s = new EventEmitter();
      s.stderr = new EventEmitter();
      s.close = () => {};
      setImmediate(() => {
        if (stderrText) s.stderr.emit('data', Buffer.from(stderrText, 'utf8'));
        s.emit('close', code);
      });
      cb(null, s);
    },
  };
}

/** 造一个"已经连着 SSH"的后端（这一层不碰网络）。 */
function connectedBackend() {
  const b = new sshBackend.SshBackend({});
  b._conn = fakeConn();
  b._profile = { user: 'u', host: 'h', port: 1 };
  b._closed = false;
  return b;
}

test('★★★ 连接这条路**真的**会去建它（不是"有这个函数"）', async (t) => {
  // 上面那条只证明 `prepare()` 本身对。没人调它的话目录照样不存在，
  //    而失败要到用户提交作业时才出现（作业起来了又立刻没了，隔着一层作业日志）。
  //    所以这一条把 `connect()` 整条路真的跑一遍 —— 用一个假的 ssh2 Client 顶掉
  //    真握手（本机连不了集群），其余一步都不跳。
  const ssh2 = require('ssh2');
  const realClient = ssh2.Client;
  const made = [];
  class FakeClient extends EventEmitter {
    constructor() { super(); this.execs = []; made.push(this); }
    connect() { setImmediate(() => this.emit('ready')); }
    end() {}
    exec(cmd, cb) {
      this.execs.push(cmd);
      // 常驻通道起不来（这条用例不考它）—— 让它快速退回 exec 那条路。
      if (cmd === sshBackend.STREAM_CMD) {
        return setImmediate(() => cb(new Error('用例里不建常驻通道')));
      }
      const s = new FakeExecStream(JSON.stringify(PONG));
      return setImmediate(() => cb(null, s));
    }
  }
  ssh2.Client = FakeClient;
  t.after(() => { ssh2.Client = realClient; });

  const b = new sshBackend.SshBackend({ privateKey: keys.generate().privateKeyPem });
  const r = await b.connect({ user: 'u', host: 'h', port: 22 });
  assert.equal(r.ok, true, r.error);
  assert.ok(made.length === 1, '夹具该只造一个 Client');
  assert.ok(made[0].execs.includes(sshBackend.PREPARE_CMD),
    '★★ 连上之后必须**真的**发这条命令 —— 少了它，"目录一定存在"这条前提没了，'
    + '而症状是提交的作业无法启动（`sbatch -o` 的父目录不存在）');
  // 而它排在握手那两条之前：ping/whoami 是"这条链路通不通"的判据，
  //   它们失败会让整次连接失败；而建目录失败不影响"连上了"。次序反了的话，
  //   一个建不出目录的家目录会报成"无法执行 slurmate rpc"—— 一句指错方向的话。
  assert.ok(made[0].execs.indexOf(sshBackend.PREPARE_CMD)
    < made[0].execs.indexOf(sshBackend.RPC_CMD),
    `次序不对：${JSON.stringify(made[0].execs)}`);
  // 而它是【发起】不是【等】—— 判据就是这一条用例本身跑到了这里：那个假
  //   channel 的 `close` 永远不会来（`FakeExecStream` 只在 `end()` 里发它，
  //   而建目录这一步不发），所以 `connect()` 能返回就说明它没有等这一步。
  //   真机 2026-10-16 正是这一步把「已连接」整整卡住 15 秒，然后报了一条超时。
  assert.ok(b._prepareP,
    '而它必须真的发起过 —— "不等"不等于"不做"（不做的话目录就不存在了）');
  assert.equal(b._prepareRetried, false, '新连接上还没重试过');
});

test('★★ 连上之后先把作业日志目录建出来（提交之前它必须存在）', async () => {
  // 这一条挡的是一个只能由真集群回答的失败：`sbatch -o <日志目录>/slurm-%j.out`
  //    的父目录是 Slurm 在跑作业脚本之前打开的，而作业脚本自己那一次
  //    `mkdir -p` 排在它后面。目录不存在，那一次提交连启动都启动不了。
  //    守护进程建不了它（共享家目录对它只读，那是"root 不写用户文件"那层保护），
  //    所以这一步只能落在客户端。
  //
  // 判据是"连接那条路上真的发了这条命令"，不是"常量长得对"—— 后者由下一条判。
  const b = new sshBackend.SshBackend({});
  b._conn = prepareConn(0);
  b._closed = false;
  const r = await b.prepare();
  assert.equal(r.ok, true);
  assert.deepEqual(b._conn.execs, [sshBackend.PREPARE_CMD],
    'prepare() 要发的正是那一条常量命令');
  assert.equal(r.error, null, '成了就没有原因可说');
  assert.equal(r.definite, false, '成了也没有"站点明确说建不出来"这回事');
});

test('★★ 建不出来时不抛异常，只回一句原因（连上了就是连上了）', async () => {
  // 与常驻通道同一条纪律：这一步失败不算连接失败。算的话，一个建不出目录的
  // 家目录会让用户连都连不上 —— 而他真正失去的是提交，不是连接。
  const b = new sshBackend.SshBackend({});
  b._conn = prepareConn(1, 'mkdir: cannot create directory: Permission denied\n');
  b._closed = false;
  let r = null;
  await assert.doesNotReject(async () => { r = await b.prepare(); });
  assert.equal(r.ok, false);
  // `definite` 是与"没拿到结论"的分界，也是提交那一步唯一看的判据
  //   （`session.js` 只拦这一种）：退出码不是 0，就是站点真的跑了那条命令、
  //   并明确失败了。
  assert.equal(r.definite, true, '退出码不是 0 = 站点明确说了建不出来');
  assert.match(r.error, /rc=1/);
  assert.match(r.error, /Permission denied/, '把远端那句原话带上 —— 那才是根因');
  // 而它说的是后果与出路，不是一句"失败了"：界面直接把这一句转给用户。
  assert.match(r.error, /家目录可写吗/);
});

test('★★ 提交之前那一次：第一次没成会再试一次，第二次成了就算成了', async () => {
  // 真机 2026-10-16：家目录在共享盘上，冷挂载的第一次访问要几十秒，连接时那一次
  //   `mkdir` 超时了。而超时之后目录的元数据已经在缓存里 —— 再来一次通常几百
  //   毫秒就回来。所以"提交之前再确认一遍"这件事里，"再试一次"是它有用的一半。
  const b = new sshBackend.SshBackend({});
  let n = 0;
  b._conn = {
    execs: [],
    exec(cmd, cb) {
      this.execs.push(cmd);
      const s = new EventEmitter();
      s.stderr = new EventEmitter();
      s.close = () => {};
      const code = (n++ === 0) ? 1 : 0;          // 第一次失败，第二次成
      setImmediate(() => {
        if (code) s.stderr.emit('data', Buffer.from('mkdir: Permission denied\n', 'utf8'));
        s.emit('close', code);
      });
      cb(null, s);
    },
  };
  b._closed = false;

  const r = await b.ensurePrepared();
  assert.equal(r.ok, true, `第二次成了就该算成：${JSON.stringify(r)}`);
  assert.equal(b._conn.execs.length, 2, '两次尝试各发一条命令');
  assert.equal(b._conn.execs[0], sshBackend.PREPARE_CMD, '发的是那条常量命令');
});

test('★ 而同一条连接上只重试一次：第三次提交不许再等一遍', async () => {
  // 不设这个位的话，一个真的建不出来的家目录会在【每一次提交之前】都白等满
  //   一个 PREPARE_TIMEOUT_MS —— 那是一个恒定的、每次提交都要交的税，
  //   而它换不来任何东西（前两次都不成，第三次不会不一样）。
  const b = new sshBackend.SshBackend({});
  b._conn = prepareConn(1, 'mkdir: cannot create directory\n');
  b._closed = false;

  const r1 = await b.ensurePrepared();
  assert.equal(r1.ok, false);
  assert.match(r1.error, /rc=1/, '要把远端那句话带上');
  assert.equal(b._conn.execs.length, 2, '第一次调用 = 发起的那一次 + 重试那一次');

  const r2 = await b.ensurePrepared();
  assert.equal(r2.ok, false);
  assert.equal(b._conn.execs.length, 2, '第二次调用不再发命令 —— 复用上一次的结论');

  // 换一条连接就重新开始（`connect()` 清的就是下面这两格，那一步由
  //   "连接这条路真的会去建它"那一条钉着）：新连接上必须重新发起。
  b._conn = prepareConn(0);
  b._prepareP = null;
  b._prepareRetried = false;
  const r3 = await b.ensurePrepared();
  assert.equal(r3.ok, true);
  assert.equal(b._conn.execs.length, 1, '新连接上发一条、成了就不再试');
});

test('★ 还没连上时 `ensurePrepared()` 不给原因，也不给「建不出来」', async () => {
  // 两格都要分得开：`error` 有值 = 建不出来（提交那一步要拦住、并把这一句转给
  //   用户）；`error` 是 null 而且 `definite` 是 false = 没拿到结论（还没连上，
  //   或者没等到），一个字都不该编。
  const b = new sshBackend.SshBackend({});
  b._conn = null;
  const r = await b.ensurePrepared();
  assert.equal(r.ok, false);
  assert.equal(Boolean(r.error), false, `没连上不该给一句原因：${JSON.stringify(r)}`);
  assert.equal(r.definite, false, '没连上更不是"站点明确说了建不出来"');
});

test('★ 预算到点就放行：没等到不等于「建不出来」', async () => {
  // 提交那一次是有预算的（`PREPARE_SUBMIT_BUDGET_MS`）：用户按完「开始会话」在
  //   等，而等满那条命令自己的 90 秒是不可接受的。
  // 到点给的结论必须是"没拿到结论"，不是"建不出来" —— 真机 2026-10-16 就是
  //   这样：客户端报超时，而目录真的建出来了。判据是 `definite`：调用方
  //   （`session.js`）只拦 true 那一种，这一种必须是 false，否则一条本来跑得
  //   起来的提交会被一句没拿到的结论拦住。
  const b = new sshBackend.SshBackend({});
  b._conn = {
    execs: [],
    exec(cmd) { this.execs.push(cmd); /* 那条命令永远不回来 */ },
  };
  b._closed = false;
  const t0 = Date.now();
  const r = await b.ensurePrepared({ budgetMs: 40 });
  assert.equal(r.ok, false);
  assert.equal(r.error, null, '没等到不该编一句原因出来');
  assert.equal(r.definite, false, '没等到不等于站点说了建不出来');
  assert.ok(Date.now() - t0 < 2000, '它按预算回来，不是等那条命令自己超时');
  assert.equal(b._conn.execs.length, 1, '而那条命令确实发出去了 —— 放行不是没做');
});

// ── 建目录并进常驻通道之后的两条走法 ────────────────────────────────────────
//
// 正常路径下目录由 `STREAM_CMD` 那一条 exec 建（后台跑、回执走 stderr），客户端
//   不再单开一条 exec。退路（通道建不起来）仍旧是 `PREPARE_CMD` 那一条 ——
//   上面那几条用例管的就是它。

/** 把一条常驻通道真的建起来的后端（探针已经答过）。 */
async function residentBackend() {
  const b = connectedBackend();
  const opened = b._openStream();
  b._conn.streamChannel.answer(PONG);
  assert.equal(await opened, true);
  return b;
}

test('常驻通道在时，建目录不开 exec —— 回执从那条通道的 stderr 回来', async (t) => {
  keepLoop(t);
  // 用户 2026-10-17 问的就是这一条：那条 mkdir 只有 3 毫秒，贵的是开一条新的
  //   exec。有常驻通道时它不该再开一条 —— 目录已经在通道那条命令里建了。
  const b = await residentBackend();
  const before = b._conn.execs.length;
  const p = b.beginPrepare();
  assert.equal(b._conn.execs.length, before, '有通道就不许再开一条 exec');
  b._conn.streamChannel.feedErr(sshBackend.PREPARE_OK + '\n');
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(r.definite, false);
});

test('回执说失败就是「站点明确说建不出来」，退出码带出来', async (t) => {
  keepLoop(t);
  const b = await residentBackend();
  const p = b.beginPrepare();
  b._conn.streamChannel.feedErr(sshBackend.PREPARE_FAIL + ' 1\n');
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.definite, true, '提交那一步只认这一档');
  assert.match(r.error, /rc=1/);
});

test('stderr 上的噪声不被当成结论（mkdir 自己那句、rc 文件里的话）', async (t) => {
  keepLoop(t);
  const b = await residentBackend();
  const p = b.beginPrepare();
  b._conn.streamChannel.feedErr('mkdir: cannot create directory\n');
  // 以那句开头但退出码不是数字：它只是长得像，不是回执。
  b._conn.streamChannel.feedErr(sshBackend.PREPARE_FAIL + ' badly\n');
  b._conn.streamChannel.feedErr(sshBackend.PREPARE_OK + '\n');
  const r = await p;
  assert.equal(r.ok, true, '只有对得上的那一句算数');
});

test('回执比等待者还早到也算数（后台 mkdir 可能跑在前面）', async (t) => {
  keepLoop(t);
  const b = await residentBackend();
  b._conn.streamChannel.feedErr(sshBackend.PREPARE_OK + '\n');
  const r = await b.beginPrepare();
  assert.equal(r.ok, true);
  assert.equal(b._conn.execs.length, 1, '通道那条 exec 之外一条都不发');
});

test('通道在回执之前断了：当场收账，不陪它等满 90 秒', async (t) => {
  keepLoop(t);
  const b = await residentBackend();
  const p = b.beginPrepare();
  b._teardownStream();
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.definite, false, '断了不等于站点说了建不出来');
  assert.match(r.error, /常驻通道/);
});

test('常驻通道建得起来时，连接路上只有它那一条 exec', async (t) => {
  keepLoop(t);
  // 那一条用例（★★★「连接这条路真的会去建它」）验的是退路：通道建不起来时
  //   必须真的发 `PREPARE_CMD`。这一条验的是反侧 —— 通道建得起来时，
  //   用的是同一条 exec，一条连接上不该再有第二条。
  const ssh2 = require('ssh2');
  const realClient = ssh2.Client;
  const made = [];
  class FakeClient extends EventEmitter {
    constructor() { super(); this.execs = []; made.push(this); }
    connect() { setImmediate(() => this.emit('ready')); }
    end() {}
    exec(cmd, cb) {
      this.execs.push(cmd);
      if (cmd !== sshBackend.STREAM_CMD) {
        const s = new FakeExecStream(JSON.stringify(PONG));
        return setImmediate(() => cb(null, s));
      }
      // 探针、版本 ping、whoami 全都走这条通道 —— 每一条请求都答一声。
      const s = new FakeDuplex();
      let seen = 0;
      const tick = setInterval(() => {
        const lines = s.written.split('\n').filter(Boolean);
        for (; seen < lines.length; seen++) {
          const req = JSON.parse(lines[seen]);
          s.feed(JSON.stringify({ ...PONG, rid: req.rid }) + '\n');
        }
      }, 1);
      t.after(() => clearInterval(tick));
      return setImmediate(() => cb(null, s));
    }
  }
  ssh2.Client = FakeClient;
  t.after(() => { ssh2.Client = realClient; });

  const b = new sshBackend.SshBackend({ privateKey: keys.generate().privateKeyPem });
  const r = await b.connect({ user: 'u', host: 'h', port: 22 });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(made[0].execs, [sshBackend.STREAM_CMD],
    '一条连接只开一条 exec：建目录并进它里面了');
  assert.ok(b._prepareP, '而那一句回执有人在等（结果由它回来）');
});

test('★ PREPARE_CMD 也是编译期常量，而且与作业那侧指的是同一个目录', () => {
  const cmd = sshBackend.PREPARE_CMD;
  assert.equal(typeof cmd, 'string');
  // 与另外两条不同：这一条故意带一个 shell 变量。客户端从来不知道远端的
  //   家目录是什么（那是 NSS 的事），所以命令串里写 `$HOME`、由远端的 bash
  //   展开 —— 客户端一个路径都不拼。禁止的是客户端这一侧的插值。
  assert.ok(!/`/.test(cmd) && !/\$\{/.test(cmd), '不得含模板语法（`` ` `` 或 `${…}`）');
  assert.deepEqual(
    [...new Set([...cmd.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))],
    ['HOME'],
    '命令串里唯一的变量必须是 $HOME —— 客户端拼不出远端家目录');
  assert.match(cmd, /^\/bin\/bash --norc -c /,
    '必须显式指定 bash 并跳过用户的 rc（登录 shell 可能是 zsh）');
  assert.match(cmd, /'[^']+'$/, '内层命令必须整体加引号');
  assert.match(cmd, /umask 077/, '与作业脚本里那个 umask 一致 —— 目录要是 0700');
  assert.match(cmd, /mkdir -p/);
  // 目录名是跨文件契约：作业脚本按 `$HOME/.slurmate/logs` 算 `-o/-e` 的落点
  //    （守护进程的 `job_log_dir_for()` 也是同一个），而这里建的是同一个。
  //    两处漂开的表现是"客户端建了一个没人用的目录，作业写去另一个不存在的地方" ——
  //    提交照样失败，而错误信息一个字都不提这里的目录。
  assert.match(cmd, /\.slurmate\/logs/, '必须与守护进程的 JOB_LOG_SUBDIR 是同一个');
  // 家目录归用户处置，本系统只能保证自己那三格（用户 2026-10-18 拍板）。
  //   `mkdir -p` 不改已存在的目录，所以除了建，还要把模式钉回 0700。
  assert.match(cmd, /mkdir -p "\$HOME\/\.slurmate\/sessions"/,
    '会话文件目录也要建出来（客户端不写它，但要保证它存在且私有）');
  assert.match(
    cmd, /chmod 700 "\$HOME\/\.slurmate" "\$HOME\/\.slurmate\/logs" "\$HOME\/\.slurmate\/sessions"/,
    '自己那三格必须钉成 0700 —— 守护进程只保证这一段的私有性');
  const daemon = fs.readFileSync(
    path.join(ROOT, '..', 'cluster', 'slurmate-sessiond'), 'utf8');
  const m = daemon.match(/^JOB_LOG_SUBDIR = "([^"]+)"/m);
  assert.ok(m, '守护进程里未找到 JOB_LOG_SUBDIR');
  assert.ok(cmd.includes(m[1]),
    `命令串里的目录（${cmd}）与守护进程的 JOB_LOG_SUBDIR（${m[1]}）不一致`);
});

test('STREAM_CMD 是编译期常量，建目录那一段也在它里面', () => {
  // 一条 SSH 连接上的执行只用这一条 exec（见文件头那一段）：它从连上起活到
  //   断开为止，作业日志目录也由它建出来。所以这一串里必须两件事都在 ——
  //   少了建目录那半截，正常路径上目录就不存在了，而失败要到提交时
  //   才以"作业起不来"的样子出现。
  const cmd = sshBackend.STREAM_CMD;
  assert.equal(typeof cmd, 'string');
  assert.match(cmd, /^\/bin\/bash --norc -c /,
    '必须显式指定 bash 并跳过用户的 rc（登录 shell 可能是 zsh）');
  assert.match(cmd, /'[^']+'$/, '内层命令必须整体加引号');
  assert.ok(!/`/.test(cmd) && !/\$\{/.test(cmd), '不得含模板语法（`` ` `` 或 `${…}`）');
  assert.ok(!/web-demo/.test(cmd), '不得含 web-demo 字面量');

  // 建目录那一句必须与退路那条（`PREPARE_CMD`）逐字相同：一份规矩只有一处实现。
  const core = 'mkdir -p "$HOME/.slurmate/logs"';
  assert.ok(sshBackend.PREPARE_CMD.includes(core), '退路那条里是这一句');
  assert.ok(cmd.includes(core), '常驻通道那条里必须也是同一句');

  // 后台跑是承重的：这条通道是握手要走的路，而 mkdir 的第一次访问可能落在
  //   冷挂载上（几十秒）。等它就是把「已连接」卡在一条 mkdir 上。
  assert.match(cmd, />\/dev\/null & /, '建目录必须在后台跑，且不许写 stdout');
  assert.match(cmd, /exec \/usr\/local\/bin\/slurmate stream'$/,
    '建完之后必须原地换成 stream —— 不是再开一条 exec、也不是再 fork 一个');

  // 回执走 stderr，两句话与客户端读它们的那一处同源（导出给这里钉住）。
  assert.ok(cmd.includes(sshBackend.PREPARE_OK), '成功那一句在命令串里');
  assert.ok(cmd.includes(sshBackend.PREPARE_FAIL), '失败那一句在命令串里');
  assert.match(cmd, />&2/, '两句都写在 stderr 上 —— stdout 是守护进程的协议');
});

test('两条命令同一个解释器、同一个二进制路径', () => {
  // 分头写死是有意的（上面那几条用例要求它们是常量），代价就是路径写了几遍
  //   —— 那就有漂的可能，而漂的表现是"其中一条链路连不上"，看起来像守护进程
  //   的问题。
  const { RPC_CMD: rpc, STREAM_CMD: stream, PREPARE_CMD: prep } = sshBackend;
  assert.equal(rpc, "/bin/bash --norc -c '/usr/local/bin/slurmate rpc'");
  for (const c of [rpc, stream, prep]) {
    assert.match(c, /^\/bin\/bash --norc -c '/, '三条都显式指定 bash 并跳过 rc');
    assert.ok(c.endsWith("'"), '内层命令都要整体加引号');
  }
  assert.ok(rpc.includes('/usr/local/bin/slurmate rpc'));
  assert.ok(stream.includes('/usr/local/bin/slurmate stream'));
  // 这一条防的是"顺手把 stream 写成 `slurmate stream; slurmate rpc`"这类拼接：
  //   路径出现两次就说明这一串里有超过一个命令在跑。
  assert.equal(stream.split('/usr/local/bin/slurmate').length - 1, 1);
});

test('exec 那条路上永远不发 rid（调用方传了也删掉）', async (t) => {
  keepLoop(t);
  // rid 在守护进程那边是"这条连接从此收推送"的判据，而这条连接是一次性的：
  // 发了它，守护进程会把推送写进一条马上要被关掉的连接，而推送与响应
  // 共用同一个输出队列 —— 一次恰好落在 tick 上的推送会被读成这条请求的应答。
  const b = connectedBackend();
  // 先 await 再看：`rpc()` 的第一个 `await`（`_ensure()`）之前什么都没发生，
  //   同步读 `sentBody` 读到的是 null。
  const r = await b.rpc({ op: 'ping', rid: 99 });
  const sent = JSON.parse(b._conn.execStream.sentBody);
  assert.equal(sent.op, 'ping');
  assert.equal('rid' in sent, false, 'exec 那条路不许带 rid');
  assert.equal(r.ok, true);
});

test('`client` 与 `rid` 只在同一条路径上发出去', async (t) => {
  keepLoop(t);
  // 两件事同一个理由：守护进程认身份（register_client）与订阅推送（handle_line）
  //    的判据都是"这条连接发过带 rid 的请求"。
  //
  //    带上 `client` 的后果是具体的：看护者那一格会跟着一条一次性的连接走 ——
  //    它刚认领的会话下一秒就变成"没人看"，倒计时开始跑。而症状是
  //    「作业莫名其妙开始倒计时」，两边各自都自洽。
  const CLIENT = { id: 'm-aaaa', name: '甲机' };
  const b = new sshBackend.SshBackend({ client: CLIENT });
  b._conn = fakeConn();
  b._profile = { user: 'u', host: 'h', port: 1 };
  b._closed = false;

  // ① 常驻通道：每一条请求都带着身份
  //    必须回一条应答：常驻通道上的请求会一直等（默认 180 秒），
  //      不回的话这条用例挂在那里，而症状是"整个文件跑了三分钟"。
  const opened = b._openStream();
  b._conn.streamChannel.answer(PONG);
  assert.equal(await opened, true, '前提：常驻通道建起来了');
  const pending = b.rpc({ op: 'ping' });
  b._conn.streamChannel.answer(PONG);
  await pending;
  const asked = JSON.parse(
    b._conn.streamChannel.written.split('\n').filter(Boolean).pop());
  assert.deepEqual(asked.client, CLIENT);
  assert.equal(typeof asked.rid, 'number');

  // ② exec 退路：一个都不带
  //
  //    调用方必须显式把这两个都传进去。写成 `{op:'ping'}` 的话，
  //       `rpc()` 里那两行 `delete` 删的是本来就不存在的东西 —— 于是删掉它们
  //       不会有任何断言变红（一条等价变异，也就是没人守着的代码）。
  b._resident = null;
  b._teardownStream();
  b._conn.execStream = null;
  await b.rpc({ op: 'ping', rid: 999, client: CLIENT });
  const body = JSON.parse(b._conn.execStream.sentBody);
  assert.equal(body.rid, undefined, 'rid 是订阅的判据，一次性连接上带了它就会收到推送');
  assert.equal(body.client, undefined, 'exec 退路上带身份 = 看护者跟着一次性的连接走');
});

test('调用方传的 req 对象本身不被改写（删的是副本）', async (t) => {
  keepLoop(t);
  const b = connectedBackend();
  const req = { op: 'ping', rid: 7 };
  await b.rpc(req);
  assert.equal(req.rid, 7, '不许为了发出去而改调用方的对象');
});

test('常驻通道在的时候，rpc 一次 exec 都不发', async (t) => {
  keepLoop(t);
  const b = connectedBackend();
  const opened = b._openStream();
  b._conn.streamChannel.answer(PONG);                 // 探针的应答
  assert.equal(await opened, true);
  assert.equal(b.resident, true);
  const before = b._conn.execs.length;

  const p = b.rpc({ op: 'whoami' });
  b._conn.streamChannel.answer({ ok: true, code: 0, data: { user: 'u' }, error: null });
  assert.equal((await p).data.user, 'u');
  assert.equal(b._conn.execs.length, before, '走通道就不该再 exec');
});

test('探针失败：不建通道、记下原因、并排一次重开', async (t) => {
  keepLoop(t);
  // "通道起来了"与"通道能用"是两件事：旧 CLI 上 `slurmate stream` 会立刻以
  //   argparse 的退出码 2 结束，而那条通道在客户端看来与正常的别无二致。
  const b = connectedBackend();
  const opened = b._openStream();
  b._conn.streamChannel.emit('close');                // 立刻死了，没有应答
  assert.equal(await opened, false);
  assert.equal(b.resident, false);
  assert.match(b.residentError, /关闭/);
  assert.ok(b._streamTimer, '失败之后要排一次重开（覆盖"守护进程正在重启"）');
  b._teardownStream();
});

test('重开没有上限：失败再多次，下一分钟仍然会试', async (t) => {
  keepLoop(t);
  // 从前这里是「三次之后就不再试」，它把"CLI 是旧的"（永久）与"登录节点
  //   一时卡住"（会自己好）放在同一个判据下。2026-11-02 真机上，登录节点在
  //   大量文件复制期间把三次都耗掉，此后这条连接永久走 exec —— 接管做不了，
  //   节点恢复之后客户端也不会自己回来。
  // 现在退避封顶一分钟，但永不停止：旧 CLI 的代价是每分钟一次立刻退出的
  //   python，而暂时性故障最多一分钟就回来。
  const b = connectedBackend();
  b._streamAttempt = 3;
  b._scheduleStreamReopen();
  assert.ok(b._streamTimer, '到了第三次也不该停 —— 停下的那天这条连接回不到常驻通道');
  b._teardownStream();
});

test('一次成功会把重开计数清零（曾经好用的通道永远有配额）', async (t) => {
  keepLoop(t);
  const b = connectedBackend();
  b._streamAttempt = 2;
  const opened = b._openStream();
  b._conn.streamChannel.answer(PONG);
  assert.equal(await opened, true);
  assert.equal(b._streamAttempt, 0);
  assert.equal(b.residentError, null, '建起来了就把上一条失败的原因清掉');
});

test('通道断了会排重开；拆掉之后不再排', async (t) => {
  keepLoop(t);
  const b = connectedBackend();
  const opened = b._openStream();
  b._conn.streamChannel.answer(PONG);
  await opened;

  b._conn.streamChannel.emit('close');                // 对端关了（不是我们关的）
  assert.equal(b.resident, false);
  assert.ok(b._streamTimer, '对端关的必须要重开');

  b._teardownStream();
  assert.equal(b._streamTimer, null);
  // 拆掉通道之后 `resident` 是 false 而不是 null：SSH 还连着，
  //   "连上了、但没有通道"与"还没连上"是两件事（见 resident 的三态）。
  assert.equal(b.resident, false);
  assert.equal(b._resident, null);
});

test('后端自己 close() 之后不重开（也不许报"还连着"）', async (t) => {
  keepLoop(t);
  const b = connectedBackend();
  const opened = b._openStream();
  b._conn.streamChannel.answer(PONG);
  await opened;
  await b.close();
  assert.equal(b._resident, null);
  assert.equal(b._streamTimer, null, '拆了就不该再排重开');
  // resident 的三态：连接没了，null（"还没试过/没有连接"），不是 false。
  assert.equal(b.resident, null);
});

test('resident 的三态分得开：还没连 / 连了但没有通道 / 通道在', async (t) => {
  keepLoop(t);
  // 合成两态的话，启动阶段的日志会说出一句当时并不成立的话
  //   （"常驻通道不可用" vs "还没试过"）。
  const fresh = new sshBackend.SshBackend({});
  assert.equal(fresh.resident, null, '还没连上登录节点');
  const b = connectedBackend();
  assert.equal(b.resident, false, '连上了、但还没有通道');
  const opened = b._openStream();
  b._conn.streamChannel.answer(PONG);
  await opened;
  assert.equal(b.resident, true);
});
