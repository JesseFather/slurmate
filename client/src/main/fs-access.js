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

'use strict';
/**
 * fs-access.js —— 插件页面"下载文件夹"的落点。
 *
 * 页面下载文件夹时走浏览器的目录选择接口，而 Chromium 硬性
 *   禁止选「下载」「桌面」「文档」这几个目录的根本身，只允许它们下面的
 *   子目录。页面被拒之后一个字都不提示，同一块页面上再点下载也不会重新
 *   弹窗，只能重载窗口（用户 2026-12-01 报的就是这一条）。
 *
 * 这里给那个接口补一个落点：目录由 Slurmate 自己的系统对话框选，选哪个
 *   都行；之后每个文件的创建与写入都由主进程按句柄完成。句柄只指向用户
 *   刚选过的目录，名字必须是单段，拼出来的路径还要落在那一棵目录里。
 *
 * 页面那一侧的实现见 preload/fsaccess.js。
 */
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

/** 目录、文件与正在写的文件。窗口关掉时一起清。 */
let dirs = new Map();
let files = new Map();
let writables = new Map();
let installed = false;

/**
 * 一个可以拼进目录的名字。
 *
 * 只认单段：路径分隔符、`.`、`..`、空串一律不认。Windows 上再挡几个
 *   文件系统不接受的字符，免得拼接出来的路径在那边直接失败。
 */
function safeName(name) {
  if (typeof name !== 'string') return null;
  if (!name || name === '.' || name === '..') return null;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return null;
  if (path.basename(name) !== name) return null;
  if (process.platform === 'win32' && /[<>:"|?*]/.test(name)) return null;
  return name;
}

/** 某一棵目录下面的一个子条目；越界或名字不合法时返回 null。 */
function childOf(base, name) {
  const n = safeName(name);
  if (!n || !base) return null;
  const child = path.resolve(base, n);
  if (path.dirname(child) !== path.resolve(base)) return null;
  return child;
}

/** 关掉还开着的写句柄，清空三张表。 */
function reset() {
  for (const w of writables.values()) {
    try { fs.closeSync(w.fd); } catch { /* 已经关了 */ }
  }
  writables = new Map();
  dirs = new Map();
  files = new Map();
}

/**
 * 注册那六个通道。
 *
 * parent 给的是弹出目录对话框时挂在哪个窗口下；返回 null 时对话框自己
 *   找地方停。dialog 只在用例里传，正式运行从 electron 里取。
 */
function install(ipcMain, { parent, dialog } = {}) {
  if (installed) return;
  installed = true;
  const dialogApi = dialog || require('electron').dialog;

  ipcMain.handle('fs:pickDirectory', async () => {
    const box = {
      title: '选择保存文件夹',
      properties: ['openDirectory', 'createDirectory'],
    };
    const p = parent ? parent() : null;
    const r = p && !p.isDestroyed()
      ? await dialogApi.showOpenDialog(p, box)
      : await dialogApi.showOpenDialog(box);
    if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    const abs = r.filePaths[0];
    const id = randomUUID();
    dirs.set(id, abs);
    return { id, name: path.basename(abs) };
  });

  ipcMain.handle('fs:dir', async (_e, id, name, create) => {
    const child = childOf(dirs.get(id), name);
    if (!child) return null;
    if (create) fs.mkdirSync(child, { recursive: true });
    const nid = randomUUID();
    dirs.set(nid, child);
    return { id: nid, name: path.basename(child) };
  });

  ipcMain.handle('fs:file', async (_e, id, name, create) => {
    const child = childOf(dirs.get(id), name);
    if (!child) return null;
    if (create) {
      fs.closeSync(fs.openSync(child, 'a'));
    } else if (!fs.existsSync(child)) {
      return null;
    }
    const nid = randomUUID();
    files.set(nid, child);
    return { id: nid, name: path.basename(child) };
  });

  ipcMain.handle('fs:writable', async (_e, id) => {
    const abs = files.get(id);
    if (!abs) return null;
    const fd = fs.openSync(abs, 'w');
    const wid = randomUUID();
    writables.set(wid, { fd });
    return wid;
  });

  ipcMain.handle('fs:write', async (_e, wid, chunk) => {
    const w = writables.get(wid);
    if (!w) return false;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    fs.writeSync(w.fd, buf);
    return true;
  });

  ipcMain.handle('fs:close', async (_e, wid) => {
    const w = writables.get(wid);
    if (!w) return false;
    try { fs.closeSync(w.fd); } catch { /* 已经关了 */ }
    writables.delete(wid);
    return true;
  });
}

module.exports = { install, reset, safeName, childOf };
