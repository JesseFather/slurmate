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
 * fs-access.test.mjs —— 插件页面下载文件夹时的落点。
 *
 * 页面下载文件夹只走浏览器的目录选择接口，而 Chromium 禁止选
 *   「下载」「桌面」「文档」的根本身（用户 2026-12-01）。主进程这一侧把它
 *   换成自己的对话框，并把每个文件的创建与写入按句柄完成。
 *
 * 这一份钉三件事：
 *   ① 名字只认单段，拼出来的路径必须还在用户选的那一棵目录里；
 *   ② 一条完整的下载（选目录、建子目录、建文件、写、关）真的落盘；
 *   ③ 未知句柄与越界名字一律拒绝，而不是猜一个路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fsa = require('../src/main/fs-access.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'slurmate-fs-'));
const PICKED = path.join(TMP, '下载');
fs.mkdirSync(PICKED);

let nextPick = { canceled: false, filePaths: [PICKED] };
const dialogCalls = [];

/** 一个只认 handle 的 ipcMain。 */
function fakeIpc() {
  const handlers = {};
  return {
    handlers,
    handle(ch, fn) { handlers[ch] = fn; },
  };
}

const ipc = fakeIpc();
fsa.install(ipc, {
  parent: () => null,
  dialog: {
    async showOpenDialog(a, b) {
      dialogCalls.push(b || a);
      return nextPick;
    },
  },
});

test('名字只认单段', () => {
  assert.equal(fsa.safeName('a.txt'), 'a.txt');
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', null, 3]) {
    assert.equal(fsa.safeName(bad), null, `${JSON.stringify(bad)} 不该被当成名字`);
  }
});

test('拼出来的路径必须还在该目录树里', () => {
  const base = path.join(TMP, 'base');
  fs.mkdirSync(base, { recursive: true });
  assert.equal(fsa.childOf(base, 'a'), path.join(base, 'a'));
  assert.equal(fsa.childOf(base, '../逃'), null);
  assert.equal(fsa.childOf(null, 'a'), null);
});

let pickedId = null;
let subId = null;

test('选目录：对话框挂在窗口下，取消时返回 null', async () => {
  const h = ipc.handlers;
  const dir = await h['fs:pickDirectory']();
  assert.ok(dir && dir.id, '选完要有一个句柄');
  assert.equal(dir.name, '下载');
  assert.ok(dialogCalls.at(-1).properties.includes('openDirectory'),
    '对话框必须是选目录');
  pickedId = dir.id;

  nextPick = { canceled: true, filePaths: [] };
  assert.equal(await h['fs:pickDirectory'](), null);
  nextPick = { canceled: false, filePaths: [PICKED] };
});

test('目录、文件、写入：一条完整的下载走通', async () => {
  const h = ipc.handlers;
  const sub = await h['fs:dir']({}, pickedId, '项目', true);
  assert.equal(sub.name, '项目');
  assert.ok(fs.statSync(path.join(PICKED, '项目')).isDirectory());
  subId = sub.id;

  const file = await h['fs:file']({}, sub.id, 'a.txt', true);
  assert.equal(file.name, 'a.txt');

  const wid = await h['fs:writable']({}, file.id);
  assert.ok(wid);
  await h['fs:write']({}, wid, Buffer.from('你好'));
  await h['fs:write']({}, wid, new Uint8Array([33]));
  assert.equal(await h['fs:close']({}, wid), true);

  assert.equal(fs.readFileSync(path.join(PICKED, '项目', 'a.txt'), 'utf8'), '你好!');
});

test('未知句柄与越界名字一律拒绝', async () => {
  const h = ipc.handlers;
  assert.equal(await h['fs:dir']({}, 'nope', 'x', true), null);
  assert.equal(await h['fs:file']({}, subId, '../逃', true), null);
  assert.equal(await h['fs:file']({}, subId, '没有.txt', false), null);
  assert.equal(await h['fs:writable']({}, 'nope'), null);
  assert.equal(await h['fs:write']({}, 'nope', Buffer.from('x')), false);
  assert.equal(await h['fs:close']({}, 'nope'), false);
});

test('同一个进程里只装一次', () => {
  const second = fakeIpc();
  fsa.install(second, { dialog: {} });
  assert.deepEqual(Object.keys(second.handlers), [],
    '第二个 ipcMain 上不该再挂一遍');
});

test('reset 之后旧句柄全失效', async () => {
  fsa.reset();
  assert.equal(await ipc.handlers['fs:dir']({}, pickedId, 'x', true), null);
});
