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
 * preload/fsaccess.js —— 只给插件页面装一层目录选择。
 *
 * 页面要下载文件夹时会调浏览器的目录选择接口。Chromium
 *   禁止选「下载」「桌面」「文档」这几个目录的根本身，只允许它们下面的
 *   子目录；而它被拒之后一个字都不提示，再点也不会重新弹窗，只能重载窗口
 *   （用户 2026-12-01）。
 *
 * 这里把那个接口换成 Slurmate 自己的系统对话框，写文件交给主进程完成
 *   （见 main/fs-access.js）。除了这一个接口，页面上别的东西一件都不动。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__slurmateFs', {
  pick: () => ipcRenderer.invoke('fs:pickDirectory'),
  dir: (id, name, create) => ipcRenderer.invoke('fs:dir', id, name, create),
  file: (id, name, create) => ipcRenderer.invoke('fs:file', id, name, create),
  writable: (id) => ipcRenderer.invoke('fs:writable', id),
  write: (id, chunk) => ipcRenderer.invoke('fs:write', id, chunk),
  close: (id) => ipcRenderer.invoke('fs:close', id),
});

/**
 * 主世界那一侧：一个够页面用的目录与文件句柄。
 *
 * 只用 __slurmateFs 那六个函数，不引任何别的全局。这个函数会被序列化后
 *   在主世界执行，所以里面不能引用模块作用域的东西。
 */
function polyfill() {
  const api = window.__slurmateFs;
  if (!api || typeof window.showDirectoryPicker !== 'function') return;

  const denied = (msg, name) => new DOMException(msg, name);

  const fileHandle = (rec) => ({
    kind: 'file',
    name: rec.name,
    isFile: true,
    isDirectory: false,
    async createWritable() {
      const wid = await api.writable(rec.id);
      if (!wid) throw denied('这个文件写不了', 'NotAllowedError');
      let open = true;
      const done = async () => {
        if (!open) return;
        open = false;
        await api.close(wid);
      };
      return {
        write: (chunk) => api.write(wid, chunk),
        close: done,
        abort: done,
      };
    },
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
  });

  const dirHandle = (rec) => ({
    kind: 'directory',
    name: rec.name,
    isFile: false,
    isDirectory: true,
    async getDirectoryHandle(name, options) {
      const r = await api.dir(rec.id, name, Boolean(options && options.create));
      if (!r) throw denied('这个目录打不开', 'NotFoundError');
      return dirHandle(r);
    },
    async getFileHandle(name, options) {
      const r = await api.file(rec.id, name, Boolean(options && options.create));
      if (!r) throw denied('这个文件打不开', 'NotFoundError');
      return fileHandle(r);
    },
    async queryPermission() { return 'granted'; },
    async requestPermission() { return 'granted'; },
  });

  window.showDirectoryPicker = async () => {
    const rec = await api.pick();
    if (!rec) throw denied('用户取消了选择', 'AbortError');
    return dirHandle(rec);
  };
}

contextBridge.executeInMainWorld({ func: polyfill });
