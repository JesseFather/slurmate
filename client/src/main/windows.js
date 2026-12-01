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
 * windows.js —— 会话窗口。
 *
 * ── 结构：BrowserWindow + 一个 WebContentsView ─────────────────────────────
 *
 *   ┌──────────────────────────────────────────┐
 *   │  BrowserWindow 自己的 webContents         │  ← 面板：状态条 + 设置/排队/重连/已结束
 *   │  ├── 顶部状态条（30px）                    │
 *   │  └── 下方留空，由界面覆盖               │
 *   ├──────────────────────────────────────────┤
 *   │  WebContentsView（懒创建）                 │  ← 插件声明的那块界面
 *   └──────────────────────────────────────────┘
 *
 * 为什么不把状态条也做成独立的 WebContentsView（即 BaseWindow + 2 views）：
 * BrowserWindow 自己的 webContents 会自动清理，BaseWindow 不会。少一个需要手动
 * close 的 webContents，就少一处泄漏面。何况状态条与面板本来就是同一个页面的两块 DOM，
 * 不需要在两个 renderer 之间走 IPC。
 *
 * ── 这个文件里没有 IDE，也没有任何插件名 ─────────────────────────────────
 *
 * 它只知道一件事：有一块原生视图盖在面板上，它加载某个 URL，它属于某个存储分区。
 * URL 后面是什么，这里一概不知道 —— 那是插件在
 * `plugin.json` 的 `contributes.surface` 里声明的，由 index.js 读出来之后调
 * `showSurface({url, partition})`。
 *
 * 这条边界不是洁癖：它让"换一个插件"不需要动这个文件一个字，也让一个没有客户端
 * 代码的声明式插件照样能开界面（开界面本来就不需要代码，只需要一句声明）。
 *
 * ── 隧道未就绪时不需要「不污染界面」的技巧 ─────────────────────────────────
 * 因为那块视图根本还没被创建。未就绪期间窗口里只有面板自己。视图在拿到
 * tunnel_target 之后才懒创建 —— 提前建会白养一个 renderer 进程，还可能闪一下
 * about:blank。
 *
 * ── 清理必须写死 ───────────────────────────────────────────────────────────
 * `removeChildView()` 不销毁 webContents，也不终止 renderer 进程；而
 * `WebContentsView` 至今没有 destroy() 方法（Electron issue #42884）。
 * 所以顺序必须是：removeChildView → webContents.close() → 引用置 null，
 * 且每一步都要 isDestroyed() 兜底。
 *
 * ── 绝不往视图里注入 DOM ───────────────────────────────────────────────────
 * `executeJavaScript` 塞 DOM 会在那款软件下一次升级后碎掉，还会污染它自己的
 * webview 状态。提示页是独立的 webContents，物理隔离 —— 这是唯一正确的做法。
 */

const fs = require('fs');
const path = require('path');
const fsAccess = require('./fs-access.js');
const { BrowserWindow, WebContentsView, dialog, screen, shell,
        app, Notification } = require('electron');
const {
  STATUS_BAR_HEIGHT, stageRect, hoverRect, inHoverZone, overlayVisible,
} = require('./layout');

/**
 * 浮窗开着的时候，多久看一次鼠标还在不在它那一片上。
 *
 * 120ms 是"跟手"与"别空转"之间的取值：再密一点，一个静止的鼠标会被反复问同一件
 *   事；再疏一点，用户已经走开了浮窗还挂着。它只在浮窗开着且没被钉住时跑，
 *   收起即停 —— 不是一个常驻的心跳。
 */
const CURSOR_POLL_MS = 120;

/**
 * 窗口在后台时，多久灭一次任务栏闪烁。
 *
 * 系统的闪烁周期由它自己定（Windows 默认亮灭各约 500 毫秒），250 毫秒灭
 *   一次就压得住：点亮之后还没来得及被看见就被按下去。再密一点只是白花
 *   native 调用；再疏一点会看到一下一下的闪。
 */
const QUIET_POLL_MS = 250;

/**
 * 服务端建议的那个文件名，只取最后一段。
 *
 * 它可能带路径分隔符（`a/b.txt`，Windows 上是 `a\b.txt`），也可能整个是
 *   `..` 或空串。直接拼进下载目录的话，前者会写到子目录里去，后者会写出
 *   目录。反斜杠先统一成斜杠：Linux 上的 `path.basename` 不认它。
 */
function safeDownloadName(name) {
  const base = path.basename(String(name || '').replace(/\\/g, '/'));
  if (!base || base === '.' || base === '..') return 'download';
  return base;
}

/**
 * 保存对话框里预填的那个路径。
 *
 * 覆盖掉上一次下载是错的：用户可能正等着那两个文件里的另一个。序号放在
 *   扩展名之前（`报告 (1).pdf`），排在一起时它们挨得近。用户可以在框里
 *   改掉它 —— 这里给的只是一个建议值。
 * 目录建不出来时把路径照样给出去 —— 对话框自己会处理不存在的地方，
 *   而那里给出的说法比这里猜的准。
 */
function uniqueDownloadPath(dir, name) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* 下面那个路径照样给 */ }
  const ext = path.extname(name);
  const base = path.basename(name, ext);
  let candidate = path.join(dir, name);
  for (let i = 1; fs.existsSync(candidate); i += 1) {
    candidate = path.join(dir, `${base} (${i})${ext}`);
  }
  return candidate;
}

/**
 * 从一个 URL 里取出 origin（`http://127.0.0.1:18080`）。取不出来返回 null。
 *
 * 只用于那条"点外链不能把界面顶掉"的导航锁 —— 判据是"这个新 URL 还在不在同一个
 * 隧道端口上"。隧道换端口时这个值会跟着变，所以它每次都由 `showSurface` 重算，
 * 而不是插件给的常量。
 */
function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * 加载一个页面，把「被另一次导航顶掉」当成正常。
 *
 * `loadURL` 的 promise 在这一次加载被后来的导航打断时以 `ERR_ABORTED (-3)`
 *   拒绝。而打断它的几乎总是我们自己：登录成功之后的 `reload()`、隧道换端口的
 *   `retarget()`、以及页面自己的重定向。从前它一路冒到 `onSessionChange` 的
 *   catch，变成面板上两条「更新界面时出错：ERR_ABORTED (-3) loading …」
 *   （2026-10-18 真机）—— 那句话没说错，只是页面并没有坏，它正是我们让去的
 *   那一页。
 *
 * 其余失败照旧抛出去：连不上、白页仍然要说出来。
 */
async function loadPage(wc, url) {
  try {
    await wc.loadURL(url);
  } catch (e) {
    const code = String((e && e.code) || '');
    if (code === 'ERR_ABORTED' || /ERR_ABORTED/.test(String(e && e.message))) return;
    throw e;
  }
}

/**
 * 没有插件信息时关窗确认的文案。
 *
 * 这不是"兜底文案"，而是未知服务那个情形的正确文案：我们不知道那个会话是
 * 什么，就不该替它说"你的终端会断"或者"你的编辑器会丢改动"—— 两句都可能是假的。
 * 说得出确定的那一部分（作业会被取消）就够了。
 */
const NEUTRAL_CLOSE_WARNING = {
  message: '关闭窗口会结束这个会话。',
  detail: '计算节点上的作业会被立即取消。\n',
};

/**
 * 本机会话的中性关窗文案。它没有作业，照搬上面那句会凭空说一个不存在的作业。
 * 插件自己给了 `closeWarning` 时仍以插件那份为准。
 */
const LOCAL_CLOSE_WARNING = {
  message: '关闭窗口会结束这个本机会话。',
  detail: '本机会话没有作业；关闭后本地服务随之停止，下次需要重新打开。\n',
};

class ShellWindow {
  /**
   * @param {object} opts
   *   onClose   {() => void}  用户确认关闭窗口（已含确认弹窗）
   *   onAction  {(action:string, payload) => void}  面板上的操作
   */
  constructor(opts = {}) {
    this.onClose = opts.onClose || (() => {});
    this.onAction = opts.onAction || (() => {});

    // ── 尺寸 ──
    // 最小宽度由面板定，不由浮窗定。别把这两个数搞混：
    //     面板：左边距 26 + `.wrap` 最宽 760 + 右边距 26 = 812，连上之后
    //           两条边栏各占 10（`body.connected #panel` 把内边距让出去），832；
    //     浮窗：只要 `2*RAIL_W + HOVER_W = 360`，低于它浮窗才开始缩水
    //           （`layout.js` 那条用例钉着）。
    //   浮窗那个地板低得多，所以定这个数的只有面板 —— 记错主次的人会以为
    //   840 就够（它确实够浮窗），然后在连上之后看到面板被压窄。
    //   今天 `layout.test.mjs` 用的是它自己那份 1280×860，不读这个文件 ——
    //     所以这两个数有一条单独的用例守着（见该文件末尾那条），别把守卫撤了。
    this.win = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 1024,
      minHeight: 640,
      show: false,
      backgroundColor: '#1e1e1e',
      // 窗口图标。打包版的 Windows 与 macOS 取的是安装包内嵌的那枚（见
      //   electron-builder.yml 的 `icon`）；Linux 的窗口管理器读的正是这一格，
      //   源码直跑时三平台也都会用它。asar 里的路径读得了（Electron 自己解）。
      icon: path.join(__dirname, '..', 'renderer', 'icon.png'),
      // 不用 autoHideMenuBar：那会让 Alt 弹出菜单栏，而 Alt 是页面自己的菜单助记键
      autoHideMenuBar: false,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'api.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    if (process.platform !== 'darwin') {
      this.win.setMenuBarVisibility(false);
    }

    // 面板页自己的加载与标题变化同样会请求一次注意力（见 `_quietTaskbar`）。
    this.win.webContents.on('did-start-loading', () => this._quietTaskbar());
    this.win.webContents.on('did-stop-loading', () => this._quietTaskbar());
    this.win.webContents.on('page-title-updated', () => this._quietTaskbar());

    this.win.loadFile(path.join(__dirname, '..', 'renderer', 'panel.html'));
    this.win.once('ready-to-show', () => {
      this.win.show();
      // 窗口开出来的时候就不在前台（少见，但不是不可能）：`blur` 不会为
      //   一次从来没发生过的失焦补发一次，这里自己补上。
      if (!this.win.isFocused()) this._armQuietLoop();
    });

    // 那盏灯在窗口后台期间由页面反复点亮，而点亮它的那一步不产生任何
    //   webContents 事件（见 `_quietTaskbar`）。所以失焦期间按固定节拍灭，
    //   回到前台就停：看着窗口的时候一盏灯都不该灭，也不该白花调用。
    this.win.on('blur', () => this._armQuietLoop());
    this.win.on('focus', () => { this._disarmQuietLoop(); this._quietTaskbar(); });
    this.win.on('closed', () => this._disarmQuietLoop());

    /**
     * 窗口里现在有几块界面：槽 → { view, origin, partition }。
     *
     * 为什么是一张表而不是一个 `surfaceView`：单值能成立，靠的是"同一时刻
     *   只有一个会话"这条假设，而它的失败形态很具体：起中转站时那条「这个插件不要
     *   界面」的分支会把 web-demo 那块正跑着的页面一起销毁，用户看到的是"我的
     *   编辑器忽然没了"，日志里一个字都没有。
     */
    this.surfaces = new Map();
    /**
     * 哪一块盖在面板上面。
     *
     * 原生视图只有一块地方，所以窗口这一层必须有这个"前台"的概念。它不是
     *   "当前会话" —— 它只回答"屏幕上看得见哪一块"。
     *   由 `pushSessions` 从 `index.js` 的 `frontSlot()` 带过来：决定权只有一处。
     */
    this._front = null;
    /**
     * 面板自己要不要盖在那块会话页面上面（状态条那颗「面板」要它）。
     *
     * 这一格存在的理由是一条物理事实：会话那块界面是原生视图，从 y=30 往下
     *   盖住整个窗口主体 —— 面板上任何属于自己的按钮都够不着。所以"我要看面板"这件
     *   事只能由窗口这一层记着并让那块视图让开（`_layout` 里那一句）。
     *
     *   | 谁把它置真 | 谁把它清掉 |
     *   |---|---|
     *   | `showPanel()`（状态条那颗「调试」标签）| ① `setFront()`：用户点了某条会话的标签<br>② `pushSessions()` 里前台换了那一下<br>③ `showSurface()` 里前台那条的页面刚建出来那一下 |
     *
     * ②③ 两条一条都不许少，而它们各自堵的是一格不同的缝：
     *   · ②：起了一条新会话（或者前台那条结束了），前台换了个槽名；
     *   · ③：一次会话结束之后同一个槽被下一轮复用 —— 那时前台从头到尾都是同一个
     *     槽名（`reapSessions` 把旧记录删掉，新的那条又按同一个槽名建回来），②判
     *     不出来，而页面上来了。
     *   两条都少了的话，症状是"我点了开始会话，什么都没出来" —— 而用户手上唯一的
     *   解释是"这个客户端坏了"。
     *
     * 而"离开站点"（临时离开 / 断开）不需要单独一条：那两条路都会把会话全收掉，
     *   于是 `frontSlot()` 变成 null，前台换了，在这里就清掉了。
     */
    this._panelFront = false;
    /**
     * 被藏起来、但页面还留着的那几个槽（见 `hideSurface`）。
     *
     * `pushSessions` 每推一次都会按 `frontSlot()` 重设 `_front`，而 `frontSlot()`
     *   对"已结束但记录还留着"的那一条仍会返回它的槽（界面要显示「已结束」那一屏）。
     *   不挡住的话，页面保留下来之后，下一次推送又会把它设成前台、显示出来 ——
     *   而它该藏着。`showSurface` / `setFront` 把这个槽交出去时清掉。
     */
    this._hidden = new Set();
    this.overlayView = null;
    /**
     * 浮窗那一层。懒建（头一次停靠时才建），建成之后跨次复用 ——
     * 与提示页同一条理由：每次停靠都新建的话，鼠标来回扫几下就堆出几十个进程。
     */
    this.hoverView = null;
    /**
     * 浮窗现在的状态。`side` 是 `'left' | 'right' | null`（null = 收起），
     * `pinned` 说的是"用户点了那一条栏把它钉住了"。
     *
     * `pinned` 归窗口管，不归那个页面管：收起判据（鼠标几何）也在这里，
     *   两处各存一份的话，钉住之后浮窗照样会被鼠标判走。
     */
    this._hover = { side: null, pinned: false };
    this._cursorTimer = null;
    /** 失焦期间那个灭灯的计时器（见 `_armQuietLoop`）。null = 不在跑。 */
    this._quietTimer = null;
    /** 已经挂过下载监听的那些 session（同一个分区只挂一次）。 */
    this._downloadSessions = new Set();
    /** 正在跑的几个下载。它们分享同一颗任务栏进度条。 */
    this._downloading = 0;
    /** 重连转圈开着吗（`setBusy`）。下载结束时靠它决定要不要把灯转回原样。 */
    this._busy = false;
    // 正被我们自己拆掉的那些视图（见 _destroySurface / render-process-gone）。
    // 用 Set 而不是一个布尔：多块视图时，甲块在被拆不该让乙块的崩溃报告被吞掉。
    this._destroying = new Set();
    this._closing = false;
    this._closeConfirmed = false;
    // 窗口这一层只需要两件事：活着的会话有几个、各自的 `closeWarning`。
    // 由 setSessions 设。窗口不认识任何插件（见 _confirmClose）。
    this._sessions = [];
    this._overlayText = null;
    /** 提示页上那行大字（与 `_overlayText` 一起由 `_overlayShow` 写）。 */
    this._overlayTitle = null;
    /**
     * 这一句提示说的是哪一槽的页面。
     *
     * 它是提示页的寿命：前台不是那一槽、或者那一槽已经没有页面时，这一页就不露
     *   （判据在 layout.js 的 `overlayVisible`）。从前没有这一格，一句话只认
     *   "有字"，于是一块提示页可以活到连接都拆了之后（用户 2026-10-21 报的
     *   "什么也点不了"）。
     */
    this._overlaySlot = null;
    /**
     * 提示页正在等哪一块页面重新加载完（`recoverSurface` 设，加载完清）。
     *
     * 网络回来的那一刻，断网期间坏掉的页面由我们重载，而提示页要留到它真的回来
     *   —— 否则中间那一段是一块白屏，左侧状态条却已经显示正常（用户 2026-10-18
     *   报的"左侧条恢复了、画面还没回来"）。
     */
    this._overlayHold = null;

    this.win.on('resize', () => this._layout());
    this.win.on('closed', () => {
      fsAccess.reset();
      this._destroyViews();
    });

    // 关窗 = 结束会话并释放资源（见 _confirmClose）。确认弹窗只为拦误点 ×，
    // 不是给用户第二条路 —— 保住作业靠的是「客户端没能说上话」时守护进程的
    // 300s/1800s 容错窗口，而不是一个主动的开关。
    this.win.on('close', (e) => {
      if (this._closeConfirmed) return;
      e.preventDefault();
      this._confirmClose();
    });
  }

  // ── 界面（插件声明的那块原生视图）───────────────────────────────────────
  /**
   * 把插件声明的那块界面显示出来。
   *
   * @param {string} slot      这是哪一条会话的界面（见 plugin-data.js 的 slotOf）
   * @param {string} url       完整 URL，形如 http://127.0.0.1:18080/lab
   *                           （主机部分字面 127.0.0.1，隧道在这一头）
   * @param {string} partition 形如 'persist:<插件 id>@<共享组>[@<实例>]'
   *                           （结构见 plugin-data.js 的文件头）
   * @param {boolean} demo     true 时注入 demo.js preload 用于快捷键对照。
   *                           真实模式注入 fsaccess.js，只为了接管
   *                           showDirectoryPicker（见下面 webPreferences）。
   *
   * 这里只看 slot、url 和 partition，不看是谁。`origin` 这个字眼在本文件里
   *   已经没有意义：URL 的路径部分由插件声明（`contributes.surface.path`），所以
   *   "同一个隧道端口、不同路径"也是合法的。
   */
  async showSurface({ slot, url, partition, demo = false, reveal = true }) {
    // WebContentsView 的 partition 只在构造时读一次（就是下面那个 new）。
    //   所以「换工作区」= 换 partition，必须销毁重建 —— 只 loadURL 是没用的，
    //   页面会继续跑在旧的存储分区里（旧的布局、旧的登录 cookie），
    //   而界面上完全看不出区别。
    //   判据是这一个槽自己的分区，不是"窗口里那块"的 —— 见 index.js 的
    //     `ensureSurface`。
    // 这一槽的页面重新被交出来（新起一条、或者接回同一工作区）：它不是藏着的那一块了。
    this._hidden.delete(slot);
    let s = this.surfaces.get(slot);
    if (s && s.partition !== partition) { this._destroySurface(slot); s = null; }

    if (!s) {
      const view = new WebContentsView({
        webPreferences: {
          partition,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          // 这类页面是最不该被 Chromium 节流的：后台标签页限速会让终端和
          // 语言服务器看起来「卡住」，而且没有任何报错。
          // 多开之后它更要紧：后台那个标签页里的终端还在跑，限速它等于
          //   让用户切回去时发现命令停了半天。
          backgroundThrottling: false,
          // 真实模式那一层 preload 只做一件事：把 showDirectoryPicker 接到
          //   Slurmate 自己的对话框上（见 preload/fsaccess.js）。页面下载
          //   文件夹只走那条路，而 Chromium 禁止选「下载」「桌面」「文档」
          //   的根本身 —— 不接这一层，文件夹下载就是静默失败（用户 2026-12-01）。
          //   它不改页面上的任何别的东西，也不提供任何通用能力：主进程那一侧
          //   只写用户刚在对话框里选中的那一棵目录。
          // demo 是测试后端那块假页面，它不认识这个接口，仍只装 demo.js。
          preload: path.join(__dirname, '..', 'preload',
            demo ? 'demo.js' : 'fsaccess.js'),
        },
      });
      // `broken`：这一块页面是不是停在一块失败的空页上（主框架加载失败）。
      //   断网时 web-demo 的前端自己也会重载一次，那一次必然失败 ——
      //   而失败之后它不会自己再试，隧道恢复它也是白的。只有这种页面才值得
      //   在恢复那一刻重载；活着的页面一次都不碰（没保存的改动还在里面）。
      // `reloadTries`：自动重载的次数。重载本身也可能失败，无上限就是一个
      //   以状态轮询为节拍的循环。每次有新的一句提示页时归零（新的一轮断线）。
      s = { view, origin: originOf(url), partition,
            broken: false, reloadTries: 0, recovering: false };
      this.surfaces.set(slot, s);
      this.win.contentView.addChildView(view);
      // 「只装一次」是针对同一个 webContents 对象说的：origin 由 `s.origin`
      // 提供，所以隧道换端口（origin 变）不需要重装。但上面换 partition 时是新对象，
      // 必须重新装一遍 —— 否则新视图的 will-navigate 不设防、崩溃也不报错。
      this._wireSurface(view.webContents, slot);
      // 前台那一条的页面刚建出来，面板让开（2026-10-11 加）。这一句补的是
      //   `pushSessions` 里那一句够不着的一格：一次会话结束之后，同一个槽被下一轮
      //   复用。那时 `frontSlot()` 从头到尾都是同一个槽名（记录被 `reapSessions`
      //   删掉、又被新的那条按同一个槽名建回来），前台一个字都没变 —— 而页面上
      //   来了，用户正站在「调试」那一屏上等它（症状：点了开始会话，什么都没出来）。
      //   判据是"这一块是新建的"（上面那一支只在真的没有那一块时走）—— 放在
      //     这个函数的出口处的话，每一次心跳（`ensureSurface` 会被反复调到）都会把
      //     面板收回去，那一屏就没法用了。
      //   而它只对前台那一块做：起一条后台会话时把前台那块旧页面顶上来，
      //     是另一个方向的意外（用户会以为"我起的是它吗"）。
      // `reveal`：这一块页面刚建出来时，要不要把面板收回去、把页面推上来。
      //   本机自己起的那条（用户点了「启动」）要；接上来的那条不要 ——
      //   它可能是另一台电脑正在看的，把用户推进去等于替他接管了一次
      //   （用户 2026-10-18）。用户点会话标签时照常切过去（`setFront`）。
      if (slot === this._front && reveal) this._panelFront = false;
      await loadPage(view.webContents, url);
    } else {
      // 隧道换端口：origin 变了，但不重装监听器（它们读的是 s.origin）。
      // 判据是 origin，不是整串 URL：页面自己的导航（web-demo 打开一个目录
      //   之后的 `/?folder=…`）不该被当成"换了页面"，否则每一次状态变化都会把
      //   它拉回根路径 —— 用户看到的是一闪一闪的白屏（2026-10-17 真机）。
      //   这一块属于哪个 origin 是框架的事实，页面里的路径是插件自己的事。
      //
      // 这里判两件事，缺一件都会留下一块连不上服务器的页面：
      //   ① 隧道换了端口（nextOrigin 与上一次记录的不同）—— 页面必须重新指过去。
      //      【临时离开】回来时首选端口被别的程序占了就是这一格。
      //   ② 页面自己导航去了别处（cur 的 origin 不是我们上一次记录的那个）——
      //      把它拉回来。只判 ② 时，① 那一格恰好与
      //      prevOrigin 相等（cur 还停在旧地址上），页面不会被重定向，
      //      于是它永远停在旧端口（2026-11-03 查临时离开接续时发现的）。
      const prevOrigin = s.origin;
      const nextOrigin = originOf(url);
      s.origin = nextOrigin;
      const cur = s.view.webContents.getURL();
      if (nextOrigin !== prevOrigin || !cur || originOf(cur) !== prevOrigin) {
        await loadPage(s.view.webContents, url);
      }
    }
    this._layout();
  }

  /** 这一块视图现在在哪个地址。没建、已销毁、还没加载出来时是 `null`。 */
  surfaceURL(slot) {
    const s = this.surfaces.get(slot);
    if (!s || s.view.webContents.isDestroyed()) return null;
    return s.view.webContents.getURL() || null;
  }

  _wireSurface(wc, slot) {
    // 下载是这一整块页面共用的：同一个分区只挂一次（见 `_wireDownloads`）。
    this._wireDownloads(wc.session);
    // 锁死导航：点外链不能把整个界面顶掉（而窗口里没有后退按钮）。
    // 用 `s.origin` 现取而不是捕获参数 —— 隧道换端口后 origin 会变。
    const originOfSlot = () => {
      const s = this.surfaces.get(slot);
      return s ? s.origin : null;
    };
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, url) => {
      const o = originOfSlot();
      if (o && !url.startsWith(o)) {
        e.preventDefault();
        if (/^https?:/.test(url)) shell.openExternal(url);
      }
    });
    // 主框架加载失败 = 这块页面现在是一张空页（断网时最常见）。
    // 记下来，等网络回来那一刻由 `recoverSurface` 重载它 —— 不记的话，
    //   隧道恢复了它也不会自己再试，用户面对的是一块白屏，而左侧状态条
    //   早已显示正常。
    //
    // 次框架的失败不算：页面本身还站在那儿，坏的是里面的一格。
    // ERR_ABORTED（-3）也不算：那是被后一次导航顶掉了（见 `loadPage`）。
    // 任务栏那颗「有通知」的橙色闪烁由页面请求注意力触发（`window.focus()`、
    //   通知），Electron 把它接到 `flashFrame(true)` 上，而闪烁要等窗口获得焦点
    //   或有人调 `flashFrame(false)` 才停。插件页面每次刷新都会请求一次 ——
    //   code-server、Notebook 那类页面几乎时刻在刷新，于是任务栏一直在闪
    //   （用户 2026-11-03）。挂在每一次导航、加载、标题变化的落点上熄灭它；
    //   页面自己的行为一个字都不动。
    wc.on('did-start-loading', () => {
      this._quietTaskbar();
      const s = this.surfaces.get(slot);
      if (s) s.broken = false;
    });
    wc.on('did-stop-loading', () => { this._quietTaskbar(); });
    wc.on('did-navigate', () => { this._quietTaskbar(); });
    wc.on('did-navigate-in-page', () => { this._quietTaskbar(); });
    wc.on('page-title-updated', () => { this._quietTaskbar(); });
    wc.on('did-fail-load', (_e, code, _desc, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      const s = this.surfaces.get(slot);
      if (!s) return;
      s.broken = true;
      // 这一次重载没成，但下一轮状态变化可以再试（直到 `reloadTries` 用完）。
      s.recovering = false;
    });
    wc.on('did-stop-loading', () => {
      const s = this.surfaces.get(slot);
      if (!s || s.broken) return;     // 失败的那些导航也会走到这里（错误页）
      s.reloadTries = 0;
      s.recovering = false;
      // 这是"画面回来了"的那一下。等着它的提示页在这里收（焦点也一并还给
      //   页面）—— 与画面同一下，而不是隧道一说通就收（见 `recoverSurface`）。
      // 任务栏那颗"正在重载"的灯也在这里灭：它说的就是这一步，而画面回来之后
      //   不一定还有下一次状态变化来清它（用户 2026-10-27：离开窗口之后那颗
      //   图标一直在转，提示"有活动"，而真实的动作一个都没有）。
      if (this._overlayHold === slot) {
        this.hideOverlay();
        this.setBusy(false);
      }
    });
    // 这类页面最容易 OOM。挂了要能提示并重载，而不是留一块白。
    wc.on('render-process-gone', (_e, details) => {
      // 我们自己拆视图（换工作区）也会走到这里。不区分的话，用户每切一次工作区
      //   就会看到一条「页面崩溃了」的假警报 —— 系统报告了一件没发生的事，
      //   正是这个项目一路在清的那类。
      if (this._destroying.has(slot)) return;
      this.onAction('renderer-gone', { slot, reason: details && details.reason });
    });
  }

  /**
   * 销毁某一个槽的视图。换工作区时必须走这条 —— partition 是构造期属性，
   * 不重建就换不了存储分区。
   *
   * 顺序照文件头那条写死：removeChildView → webContents.close() → 引用置 null，
   * 每一步 isDestroyed() 兜底。`removeChildView()` 自己不销毁 webContents。
   *
   * 名字里必须带"销毁"两个字。一个叫 `hideSurface()` 的名字会同时表示
   *    两件事（"这个会话结束了，拆掉"与"用户切了标签，藏起来"），
   *    而这两件事的差别是页面会不会被重置：藏起来的那一块必须原样留着，
   *    否则用户切一次标签，另一个会话的编辑器就重新加载一次、自动登录再跑一遍。
   *    隐藏是 `setFront` + `_layout` 的事，不在这条路上。
   */
  _destroySurface(slot) {
    const s = this.surfaces.get(slot);
    if (!s) return;
    const v = s.view;
    // 立旗子：这是我们自己要拆的，不是页面崩了（见 _wireSurface）
    this._destroying.add(slot);
    try { this.win.contentView.removeChildView(v); } catch { /* 窗口可能已销毁 */ }
    try {
      if (v.webContents && !v.webContents.isDestroyed()) v.webContents.close();
    } catch { /* 同上 */ }
    this.surfaces.delete(slot);
    this._hidden.delete(slot);
    this._destroying.delete(slot);
    if (this._front === slot) this._front = null;
    // 那一句话说的是这一块页面，页面没了，它跟着没。只清自己那一槽：
    //   后台那条会话结束时，前台那句"连接暂时中断"与它毫无关系（见 `_overlaySlot`）。
    if (this._overlaySlot === slot) {
      this._overlayText = null;
      this._overlayTitle = null;
      this._overlaySlot = null;
      this._overlayHold = null;
    }
  }

  /** 收起某一个槽的界面（销毁那一块）。确认作业结束之后走这条。 */
  destroySurface(slot) {
    if (!this.surfaces.has(slot)) return;
    this._destroySurface(slot);
    this._layout();
  }

  /**
   * 收起某一个槽的页面，但不销毁它。
   *
   * 与 `destroySurface` 的差别只有一条：页面留着。作业可能还在集群上跑，
   *   下次连上同一个工作区时同一块视图接着用（见 index.js 的 `keptSurfaces`）。
   *   用户此刻看不见它：`_front` 清掉，`_layout` 把每一块都藏起来；再点它的
   *   标签时原样回来。
   */
  hideSurface(slot) {
    this._hidden.add(slot);
    if (this._front === slot) this._front = null;
    this._layout();
  }

  /**
   * 把所有会话的那几块页面一次收掉。离开站点、断开、空手超时走这条。
   *
   * @param {object} [opts]
   * @param {boolean} [opts.keepPages] true 时只藏起来、不销毁。
   *   【临时离开】用这一档：用户回来重连同一个站点时，同一个页面接着用 ——
   *   页面里的编辑器、终端、对话都还在，不需要重新加载
   *   （用户 2026-11-03 报的 code-server 里 Claude 提示"对话在别处还开着"，
   *   根源就是那次重新加载）。
   *
   *   不销毁的代价是 renderer 进程继续活着，而且它脚下的隧道已经拆了 ——
   *   页面会显示断线、自己重连。只有【临时离开】与切换连接走这一档：
   *   断开、空手超时、站点没了这三条路上都不会再回来，留着只是白养一个
   *   renderer。
   *
   * 提示页与浮窗必须一起收（两档都是）：它们是同一块窗口主体上的三层，
   *   只收页面的那一半，一句"连接暂时中断"会继续盖在第一屏上，而那一屏上
   *   正是用户要点的连接列表（用户 2026-10-21 报的"什么也点不了"）。
   */
  closeAllSurfaces({ keepPages = false } = {}) {
    if (!keepPages) {
      for (const slot of [...this.surfaces.keys()]) this._destroySurface(slot);
    } else {
      // 留着的页面全部藏起来：下一次推送不许把它们设回前台。
      for (const slot of this.surfaces.keys()) this._hidden.add(slot);
    }
    this._overlayText = null;
    this._overlayTitle = null;
    this._overlaySlot = null;
    this._overlayHold = null;
    this._front = null;
    this.hideHover();       // 它自己会调 `_layout`
    this._layout();
  }

  /** 现在窗口里挂着哪几个槽的页面（保留下来、还没接回去的那些也算）。 */
  surfaceSlots() { return [...this.surfaces.keys()]; }

  /**
   * 把某一个槽那块抬到面板上面。其余各块 `setVisible(false)` —— 不销毁：
   * 它们背后是还活着的服务器，藏起来只是不占屏幕。
   *
   * 这是切标签走的那条路，与 `destroySurface` 不是一回事（见那里的注释）。
   */
  setFront(slot) {
    this._front = slot || null;
    if (slot) this._hidden.delete(slot);
    // 用户点了一条会话的标签，他要的就是那块页面 —— 面板让开（见 `_panelFront`）。
    //   少了这一句，「调试」那一屏上点会话标签会"什么都不发生"。
    this._panelFront = false;
    this._layout();
  }

  /**
   * 反过来：把面板抬到会话页面上面（不发 `pushSessions` —— 会话那一份数据
   * 一个字都没变，变的只是"屏幕上看得见谁"）。
   *
   * 会话那块视图不会被销毁、也不会被隐藏到"重置"：它只是 `setVisible(false)`，
   *   背后那条隧道与那个页面照旧活着 —— 所以再点回去时编辑器里那些没保存的改动
   *   还在（见 `_layout` 与 `_destroySurface` 那两段的区别）。
   *
   * 没有会话在跑的时候它也无害（那时没有任何一块视图要收）。
   */
  showPanel() {
    this._panelFront = true;
    this._layout();
  }

  get front() { return this._front; }

  /** 面板现在是不是被顶到前面了（用例要读它）。 */
  get panelFront() { return this._panelFront; }

  /** 取某一个槽那块界面用的 session（要在同一个分区里发请求才带得上它的 cookie）。 */
  surfaceSession(slot) {
    const s = this.surfaces.get(slot);
    return s ? s.view.webContents.session : null;
  }

  /**
   * 某一个槽那块界面跑在哪个存储分区里。没有那一块时返回 null。
   *
   * 回收一个工作区时要清它的浏览器存储 —— 而那绝不能发生在正被任何一块
   * 视图用着的那个分区上，否则那块界面会连 cookie 带 localStorage 一起被抽掉，
   * 症状只是「页面莫名其妙坏了」。
   */
  surfacePartition(slot) {
    const s = this.surfaces.get(slot);
    return s ? s.partition : null;
  }

  /** 某一个槽那块界面加载的 origin（隧道换端口后它会变）。 */
  surfaceOrigin(slot) {
    const s = this.surfaces.get(slot);
    return s ? s.origin : null;
  }

  hasSurface(slot) { return this.surfaces.has(slot); }

  /**
   * 收起界面，把窗口主体还给面板。
   *
   * 两处必须调用，缺一个都会留下同一类症状：用户看着一个打不开的页面，
   *   而唯一能救他的按钮被那块页面盖住了（surfaceView 是原生层，覆在面板上方，
   *   面板那 30px 状态条以下的部分全在它底下）。
   *
   *   1. 会话结束时（ended / error）。那个页面背后的服务器已经没了 —— 隧道停了、
   *      作业也快没了 —— 留着它只有坏处；漏了这一步，「结束会话」之后用户看到的
   *      是一张加载不出来的网页，出路只剩重启客户端。
   *   2. 起一个不声明 surface 的会话时（比如中转站）。它自己那一块（本来
   *      就没有）让开即可 —— 而"把窗口里那一块收掉"是一次越权：它会把
   *      web-demo 那块正跑着的页面一起销毁。
   *
   * 是销毁而不是 setVisible(false)：唤醒一个已经死掉的页面没有意义，而且
   * ensureSurface 是按 (url, partition) 判定要不要重建的，一个被藏起来的
   * 旧页面会正好命中「没变」而永远不再加载。销毁之后下次一定是干净的新页面。
   *
   * 切标签不走这条，走 `setFront` —— 那里藏起来的那一块背后还活着。
   */
  async reloadSurface(slot) {
    const s = this.surfaces.get(slot);
    if (s && !s.view.webContents.isDestroyed()) s.view.webContents.reload();
  }

  /**
   * 重新加载到新的 URL（隧道换了端口时用）。
   */
  async retarget(slot, url) {
    const s = this.surfaces.get(slot);
    if (!s || s.view.webContents.isDestroyed()) return;
    // 只更新 s.origin —— 监听器已经装过了，不重复装（见 _wireSurface 的注释）
    s.origin = originOf(url);
    await loadPage(s.view.webContents, url);
  }

  // ── 提示页（断线、页面打不开）──────────────────────────────────────────
  /**
   * 把提示页挂到某一条会话的那块页面上。懒创建、跨事件复用 —— 每次断开都新建
   * 的话，反复断线会瞬间堆出几十个 renderer 进程。
   *
   * 第一参是槽：这一页说的是哪一条会话，显隐就跟着那条走（见 layout.js 的
   *   `overlayVisible`）。少了它，一句话可以活得比它所属的那块页面更久，
   *   而它是一块原生视图，盖住的正是用户下一步要点的连接列表
   *   （用户 2026-10-21 报的"什么也点不了"）。
   */
  async showOverlay(slot, { title, text } = {}) {
    // 一句新提醒 = 新的一轮断线：自动重载的次数从头算。判据是"换了一句"，
    //   不是"又被调了一次" —— 后者会让次数永远停在 0：状态一变就重新挂一遍
    //   同一句话，而 `recoverSurface` 的下一次重载又有了额度，于是页面被反复
    //   重载（一个以状态轮询为节拍的循环，与那段注释要防的是同一件事）。
    const s = slot ? this.surfaces.get(slot) : null;
    if (s && (this._overlaySlot !== slot || this._overlayText !== (text || ''))) {
      s.reloadTries = 0;
    }
    await this._overlayShow(slot, { title, text });
  }

  /**
   * 把提示页挂出来（或者把上面那句话换掉）。
   *
   * 显隐不在这里定，在 `_layout` —— 那里有唯一的判据（layout.js 的
   *   `overlayVisible`）。这里只负责"有话要说"与建那一块视图。
   */
  async _overlayShow(slot, { title, text } = {}) {
    this._overlayText = text || '';
    this._overlayTitle = title || '连接暂时中断';
    this._overlaySlot = slot || null;
    this._overlayHold = null;
    if (!this.overlayView) {
      this.overlayView = new WebContentsView({
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          preload: path.join(__dirname, '..', 'preload', 'overlay.js'),
        },
      });
      this.win.contentView.addChildView(this.overlayView);
      await this.overlayView.webContents.loadFile(
        path.join(__dirname, '..', 'renderer', 'overlay.html'));
    }
    this._layout();
    this._sendOverlay();
  }

  /** 这一块页面现在是不是停在一张加载失败的空白页上（`did-fail-load` 记的）。 */
  surfaceBroken(slot) {
    const s = this.surfaces.get(slot);
    return Boolean(s && s.broken);
  }

  /**
   * 网络回来了：断网期间坏掉的那块页面重载一次，提示页留到它真的回来。
   *
   * 返回 true 表示画面还没回来（提示页留着，由 `did-stop-loading` 收）。
   *   返回 false 表示什么都没做：页面活着时一次都不碰它 —— 它可能只是掉了几拍
   *   心跳，编辑器里没保存的改动、终端里滚过的内容都还在，重载一次就是全没。
   *
   * 自动重载有上限（两次）：重载本身也可能失败（网络刚又断了），无上限就是
   *   一个以状态轮询为节拍的循环。两次之后交给状态条上那颗「重新加载」。
   */
  async recoverSurface(slot, text) {
    const s = this.surfaces.get(slot);
    if (!s) return false;
    const wc = s.view.webContents;
    if (!wc || wc.isDestroyed()) return false;
    // 已经在等它回来了：几个状态变化会在同一刻挤进来（隧道那条、会话那条、
    //   切前台那条），而每一条都会问一次。判据在这里，重载只发生一次。
    if (s.recovering) return true;
    if (!s.broken || s.reloadTries >= 2) return false;
    s.reloadTries += 1;
    s.recovering = true;
    await this._overlayShow(slot, { title: '正在重新打开页面', text });
    // 必须排在 `_overlayShow` 之后：它把 `_overlayHold` 清成 null（"上一轮
    //   已经结束"），这里才说"不，这一轮在等这块页面"。
    this._overlayHold = slot;
    wc.reload();
    return true;
  }

  hideOverlay() {
    this._overlayText = null;
    this._overlayTitle = null;
    this._overlaySlot = null;
    this._overlayHold = null;
    // 移除提示页后必须把焦点还给界面那块视图，否则用户打字没反应 ——
    //   又一个「看起来正常但就是不工作」的静默失败。
    //   还给的必须是前台那一块：提示页底下看得见的就是它。
    //   而面板抬在前面时前台那一块是藏着的 —— 把焦点交给它，用户点了面板
    //   再打字就落进一块看不见的页面里。
    const s = this._panelFront ? null : (this._front ? this.surfaces.get(this._front) : null);
    if (s && !s.view.webContents.isDestroyed()) s.view.webContents.focus();
    this._layout();
  }

  /**
   * 把这一页要说的两行推过去。标题与正文一起推：只有正文的话，页面得自己
   *   猜上面那行大字该写什么，而"猜"的结果会在下一次文案改动时漂开。
   */
  _sendOverlay() {
    const wc = this.overlayView && this.overlayView.webContents;
    if (!wc || wc.isDestroyed()) return;
    const msg = { title: this._overlayTitle || '连接暂时中断', text: this._overlayText || '' };
    const send = () => wc.send('overlay:show', msg);
    if (wc.isLoading()) wc.once('did-finish-load', send);
    else send();
  }

  // ── 布局 ────────────────────────────────────────────────────────────────
  _layout() {
    if (this.win.isDestroyed()) return;
    const [w, h] = this.win.getContentSize();
    // 用 setBounds 而不是靠 CSS —— WebContentsView 是原生层，不参与页面布局
    //
    // 摆位那几条算式在 layout.js（纯函数，有判据）。这里只负责"把算出来的
    //   矩形发给谁" —— 三个内边距算错一个的症状是"插件页面被边栏压住一角"，
    //   在真机上极不显眼，所以它们不该埋在这个进不去的文件里。
    //
    // 可见性：只有前台那一块。其余各块 setVisible(false) 但留着 ——
    //   它们背后是还活着的服务器，切回去时必须是同一个页面（`setBounds(0,0,0,0)`
    //   那种"藏法"会把页面尺寸打乱，切回来要重排）。
    const stage = stageRect(w, h);
    for (const [slot, s] of this.surfaces) {
      if (!s.view.webContents || s.view.webContents.isDestroyed()) continue;
      // `_panelFront` 那一格在这里生效：它说"面板要露出来"，于是每一块会话
      //   页面都让开。判据只有这一句 —— 别处再判一遍就是第二个"谁在上面"。
      const on = !this._panelFront && slot === this._front;
      s.view.setVisible(on);
      if (on) s.view.setBounds(stage);
    }
    if (this.overlayView && !this.overlayView.webContents.isDestroyed()) {
      this.overlayView.setBounds(stage);
      // 显隐的判据只有一处（layout.js 的 `overlayVisible`）：有话要说、面板没抬
      //   上来、前台正是这句话所属的那一槽、那一槽还有一块页面。四条缺一不可
      //   —— 少最后两条，一句话就会盖住它不属于的那一屏（见那里与
      //   `_overlaySlot` 的说明）。
      this.overlayView.setVisible(overlayVisible({
        text: this._overlayText,
        panelFront: this._panelFront,
        front: this._front,
        slot: this._overlaySlot,
        hasSurface: Boolean(this._overlaySlot && this.surfaces.has(this._overlaySlot)),
      }));
    }
    if (this.hoverView && !this.hoverView.webContents.isDestroyed()) {
      if (this._hover.side) this.hoverView.setBounds(hoverRect(w, h, this._hover.side));
    }
  }

  // ── 浮窗（两条边栏停靠时滑出来的那一块）────────────────────────────────
  /**
   * 滑出某一边的浮窗。`side` 是 `'left'`（站点状态）或 `'right'`（作业输出）。
   *
   * 浮窗必须由一块原生视图画。它在插件那块界面之上，而插件那块界面是
   *    原生的 —— 画在面板的 DOM 里的话，它会被那块原生视图物理盖住，一个像素都露不出来。
   *
   * 为什么不让插件视图"让位"（下移/右移一格，收起还原）：那会让插件那款软件在
   *   每一次鼠标扫过边栏时重排一次页面（终端重新折行、编辑器跳滚动位置）。
   *   而停靠是随手就会发生的动作 —— 代价落在最频繁的那条路上。
   */
  async showHover(side) {
    if (side !== 'left' && side !== 'right') return;
    if (this.win.isDestroyed()) return;
    this._hover.side = side;
    if (!this.hoverView) await this._createHoverView();
    if (this.win.isDestroyed() || !this.hoverView) return;
    const wc = this.hoverView.webContents;
    if (wc.isDestroyed()) return;
    // 置顶：提示页可能比它晚建，也可能早建。而这两层谁在上面是有讲究的 ——
    //   断线时用户最想看的就是站点状态，浮窗被一句"连接暂时中断"盖住正好反了。
    //   `addChildView` 是追加，所以先摘再挂就保证在最上面。
    try { this.win.contentView.removeChildView(this.hoverView); } catch { /* 可能还没挂上 */ }
    this.win.contentView.addChildView(this.hoverView);
    this.hoverView.setVisible(true);
    this._layout();
    wc.focus();
    this._sendHover({ open: true, side, pinned: this._hover.pinned });
    this._syncCursorWatch();
  }

  /**
   * 收起浮窗。钉住也一起解掉 —— 收起是用户明确说"我不要看它了"，
   * 而留着那个 pin 的后果是下一次滑出时它自己不肯走。
   */
  hideHover() {
    if (!this._hover.side && !this.hoverView) return;
    this._hover.side = null;
    this._hover.pinned = false;
    this._syncCursorWatch();
    if (this.hoverView && !this.hoverView.webContents.isDestroyed()) {
      this.hoverView.setVisible(false);
      this._sendHover({ open: false });
    }
    this._layout();
    // 焦点还给前台那一块：浮窗走掉之后用户要继续打字，而焦点留在一个
    //   看不见的页面上，症状是"键盘没反应" —— 又一个静默失败（与 hideOverlay 同）。
    const s = this._front ? this.surfaces.get(this._front) : null;
    if (s && s.view.webContents && !s.view.webContents.isDestroyed()) {
      s.view.webContents.focus();
    }
  }

  /**
   * 钉住 / 解开。点一下边栏就是它 —— 浮窗要能滚动、要能选中复制，
   * 而鼠标一挪开就没了的话，那两件事都做不了。
   *
   * 返回钉住之后的 side（解开之后是 null），调用方据此更新界面。
   */
  async toggleHoverPin(side) {
    if (this._hover.side !== side) {
      // 先定态再开：`showHover` 会照着 `pinned` 决定要不要起鼠标看门狗，
      //   反过来的话它会先起一次、再被下面这一句停掉 —— 中间那一瞬间的失败形态
      //   是"点了钉住，浮窗却闪了一下才稳住"。
      this._hover.pinned = true;
      await this.showHover(side);
      this._syncCursorWatch();
      return side;
    }
    if (this._hover.pinned) {
      this.hideHover();
      return null;
    }
    this._hover.pinned = true;
    this._syncCursorWatch();
    this._sendHover({ open: true, side, pinned: true });
    return side;
  }

  /** 浮窗现在露的是哪一块（`'left' | 'right' | null`）。供"要不要推数据"判用。 */
  hoverOpenSide() { return this._hover.side; }

  /** 左栏那个圆点的三态。它是状态，不是提示：不弹窗、不写日志、不发声。 */
  pushSite(summary) {
    const wc = this.win.webContents;
    if (!wc.isDestroyed()) wc.send('ui:site', summary);
  }

  /** 浮窗那一页要的数据（站点状态 / 作业输出）。没开着就丢掉 —— 没有读者。 */
  pushHoverData(payload) {
    if (!this.hoverView || this.hoverView.webContents.isDestroyed()) return;
    if (!this._hover.side) return;
    this.hoverView.webContents.send('hover:data', payload);
  }

  _sendHover(msg) {
    if (!this.hoverView || this.hoverView.webContents.isDestroyed()) return;
    this.hoverView.webContents.send('hover:state', msg);
  }

  async _createHoverView() {
    const v = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: path.join(__dirname, '..', 'preload', 'hover.js'),
      },
    });
    this.hoverView = v;
    this.win.contentView.addChildView(v);
    v.setVisible(false);
    // Esc 收起：装在主进程这一侧，不靠页面自己听键盘 —— 焦点在哪儿不确定，
    // 而"按了 Esc 没反应"是一个用户会重复按的动作。
    v.webContents.on('before-input-event', (_e, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') this.hideHover();
    });
    await v.webContents.loadFile(path.join(__dirname, '..', 'renderer', 'hover.html'));
  }

  /**
   * 浮窗开着（且没被钉住）的时候，看鼠标还在不在它那一片上。
   *
   * 为什么不用页面的 `mouseleave`：浮窗是原生视图，鼠标一进它，边栏那一格
   *    就再也收不到事件了 —— 两个 renderer 之间必然有一段交接的真空，而它的表现
   *    是浮窗闪一下就没了。几何判定没有交接，只有一条规则。
   */
  /**
   * 现在该不该看鼠标：浮窗开着，而且没被钉住。
   *
   * 全文件只有这一处判它。理由是一条真发生过的教训：这条规矩原先散在
   *    三个地方（起定时器时判一次、定时器回调里再判一次、点钉住时又停一次），
   *    于是单独去掉任何一处，行为都不变 —— 看起来有三道防线，实际一道都不
   *    承重。变异验证对那三处一条都不红，而那意味着这条行为根本没被守住。
   *    （"没红"有八种读法，这是新的一种：互为冗余的判据。）
   */
  _watchWanted() {
    return Boolean(this._hover.side) && !this._hover.pinned;
  }

  /** 按 `_watchWanted()` 把看门狗对齐。三处状态变化都只调它，不各判各的。 */
  _syncCursorWatch() {
    if (!this._watchWanted()) { this._stopCursorWatch(); return; }
    this._startCursorWatch();
  }

  _startCursorWatch() {
    if (this._cursorTimer) return;
    this._cursorTimer = setInterval(() => {
      if (!this._hover.side || this.win.isDestroyed()) {
        this._stopCursorWatch();
        return;
      }
      const b = this.win.getContentBounds();
      const p = screen.getCursorScreenPoint();
      if (inHoverZone(b.width, b.height, this._hover.side, p.x - b.x, p.y - b.y)) return;
      this.hideHover();
    }, CURSOR_POLL_MS);
    // 它不该拖住进程退出。
    if (this._cursorTimer.unref) this._cursorTimer.unref();
  }

  _stopCursorWatch() {
    if (!this._cursorTimer) return;
    clearInterval(this._cursorTimer);
    this._cursorTimer = null;
  }

  // ── 面板通信 ────────────────────────────────────────────────────────────
  /**
   * 告诉窗口「现在有几条会话、各自由哪个插件在接」。
   *
   * 窗口只用它两件事：有几条活着（关窗确认要数）、以及各自的 `closeWarning`
   * （要掐断的东西不一样，话也得不一样）。传整个插件对象而不是一句文案，是为了
   * 让窗口在将来需要别的插件信息时不必再开一个方法 —— 但它不应该去读
   * `attach` 之类的东西：那是框架与插件之间的事。
   *
   * 收一个 plugin（`setSessionService`）的失败形态不是崩溃而是
   *   说一句假话：两条会话（有界面的插件 + 中转站）时，窗口会把"关闭会结束这个
   *   开发会话，编辑器里没有保存的改动会丢失"念给一个只用着终端的人听。
   */
  setSessions(list) { this._sessions = Array.isArray(list) ? list : []; }

  /**
   * 把全部会话推给面板，并顺手把前台记下来。
   *
   * 界面唯一的数据来源是这一份列表，不是"最后动过的那一个快照"：后者在多开
   *   下的失败形态是"某一条会话在界面上根本不存在" —— 既没有标签、
   *   也没有「结束会话」的入口，而它在集群上占着资源。
   */
  pushSessions(list, front, opts) {
    // 被藏起来的那一槽（会话结束了、被接管了、或者离开站点时留下的页面）不许
    //   被这次推送设回前台 —— `frontSlot()` 对"记录还留着但已经结束"的那一条
    //   仍会返回它的槽，而那块页面该藏着。
    const wanted = front || null;
    const next = wanted !== null && this._hidden.has(wanted) ? null : wanted;
    // 前台换了，面板让开（2026-10-11 加，与 `setFront` 里那一句同一件事的
    //   另一半）。少了它的症状是"我点了开始会话，什么都没出来"：用户可能正站在
    //   「调试」那一屏上，而新会话的页面被 `_panelFront` 按着不让露。
    //   只在真的换了的时候清：用户站在调试那一屏、而会话表每隔几秒推一次
    //     （心跳），每推一次都把面板收回去的话，那一屏会用不了。
    //
    // `reveal`（缺省真）说的是「这一次前台变化，是不是用户要的」。
    //   连接站点之后 `tryReattach` 把上次的会话接回来，`front` 从 null 变成
    //   那一条 —— 那也是"前台换了"，但用户没有点过它的标签，面板不能因此让开。
    //   2026-10-19 的 `reveal: !rec.adopted` 只守住了 `showSurface` 那一半，
    //   这一半漏着，症状就是"连上站点就自动进了插件页面"（用户 2026-10-20 报的）。
    // 前台变成 null（会话结束 / 本机记录被清掉）时不清：没有页面可盖，
    //   面板本来就看得见。清了之后紧接着接回同一槽的会话就分不出
    //   "前台换过一轮"与"用户要那块页面"，而重新接回一条会话是用户没点过的。
    const reveal = !(opts && opts.reveal === false);
    if (next !== null && next !== this._front && reveal) this._panelFront = false;
    this._front = next;
    const wc = this.win.webContents;
    if (!wc.isDestroyed()) {
      // `panelFront` 一起带上：界面靠它决定状态条右侧那几颗按钮露不露 ——
      //   会话页面盖着时才有「重新加载 / 停止该作业」，面板抬回来时一颗都不该有。
      //   不带的话，切标签（`setFront` / `showPanel`）之后那几颗会停在上一次的样子。
      // `front` 发给界面的是"哪一条是当前会话"（已结束的记录也算，
      //   界面要显示「已结束 + 重新开始」那一屏）；窗口里真正可见的是
      //   `this._front`（藏着的那一槽在这里是 null）。两个问题不一样。
      wc.send('session:states', { sessions: list, front: wanted,
                                  panelFront: this._panelFront });
    }
    this._layout();
    // 改 URL 只有一条通路：index.js 的 `ensureSurface`（它同时看 url 和
    //   partition）。别再加一条「origin 变了就 loadURL」的自动 retarget —— 它只会
    //   loadURL，不换 partition、也不重跑登录，而换工作区要的恰恰是前者，
    //   于是两条路必然分叉。
  }

  /** 把被外壳吞掉的按键推给前台那个假页面（仅测试后端用，用于对照）。 */
  pushSwallowed(desc) {
    const s = this._front ? this.surfaces.get(this._front) : null;
    if (!s || s.view.webContents.isDestroyed()) return;
    s.view.webContents.send('demo:swallowed', desc);
  }

  pushNotice(kind, text) {
    const wc = this.win.webContents;
    if (!wc.isDestroyed()) wc.send('ui:notice', { kind, text });
  }

  /**
   * 链路状态。`connected` 说的是此刻这条链路活没活，而那与"上一次点连接
   * 成没成"是两件事。
   *
   * 这条通道存在的理由很具体：后端的 `on('state')` 一直在发，而全仓库
   *   没有一个订阅者 —— 于是 SSH 掉线在界面上是一个静默事件，用户看到的是
   *   "界面还停在原处"，直到某次操作失败。一条一直在发出、没有收件人的事件，
   *   和没有这条事件是一样的。
   */
  pushConn(state) {
    const wc = this.win.webContents;
    if (!wc.isDestroyed()) wc.send('ui:conn', state);
  }

  /**
   * 站点被主进程主动断开（空手超时）。
   *
   * 它不是用户点的动作，所以不能只靠"用户点了断开"那条渲染层自己的路径 ——
   *   界面不知道主进程刚刚拆了连接，会一直停在第二屏上，而每一个按钮
   *   都打在一个已经关掉的通道上。
   */
  pushSiteClosed(payload) {
    const wc = this.win.webContents;
    if (!wc.isDestroyed()) wc.send('ui:siteClosed', payload || {});
  }

  /**
   * 主动推一份新的插件视图。
   *
   * 站点对账是后台跑的（连上之后才开始取文件，一次一份，真集群上一份就是
   *   一次 `ssh` exec）。不推的话，用户看到的是连接那一刻的旧视图 —— 而"插件
   *   明明是站点说要给的，界面上却什么都没有"正是这个功能最该避免的那句话。
   */
  pushPlugins(view) {
    const wc = this.win.webContents;
    if (!wc.isDestroyed()) wc.send('ui:plugins', view);
  }

  setTitle(t) {
    if (!this.win.isDestroyed()) this.win.setTitle(t);
  }

  /** 任务栏进度条 —— 重连时转圈，不占内容区。 */
  setBusy(busy) {
    if (this.win.isDestroyed()) return;
    this._busy = Boolean(busy);
    // 有下载在跑时这颗进度条归它：重连的转圈不能把下载的百分比盖掉。
    //   下载结束时会按 `_busy` 把这一格恢复。
    if (this._downloading > 0) return;
    if (busy) this.win.setProgressBar(2);
    else this.win.setProgressBar(-1);
  }

  // ── 下载 ────────────────────────────────────────────────────────────────
  /**
   * 接管插件页面的下载。
   *
   * 完全不接管就是 Chromium 默认那一套：成败由保存对话框决定，而失败时
   *   Electron 这侧一个字都不说 —— 页面上就是安静地卡住，下载按钮再也点
   *   不动，只能重载窗口（用户 2026-12-01）。框里选到「文档」「桌面」
   *   「下载」这些位置的根还会被系统拒绝，报一句权限不足。
   *
   * 框照弹，用户自己挑地方（2026-12-01 第二次的要求），只是把默认值预填好：
   *   系统的下载目录加一个不重名的文件名。这样框取消或写不进去时，下载失败
   *   会在这一侧发出一条通知，而不是页面上静悄悄地不动。进度接到任务栏那颗
   *   进度条上，完成与失败各发一条系统通知，保存路径写在里面。
   *
   * 同一个分区只挂一次：`_wireSurface` 对每一块视图都会调到，而同一个
   *   partition 的 session 是同一个对象（Electron 会缓存）。
   */
  _wireDownloads(ses) {
    if (!ses || typeof ses.on !== 'function') return;
    if (this._downloadSessions.has(ses)) return;
    this._downloadSessions.add(ses);
    ses.on('will-download', (_event, item) => {
      if (!item || typeof item.on !== 'function') return;
      if (typeof item.setSaveDialogOptions === 'function') {
        item.setSaveDialogOptions({
          title: '保存文件',
          defaultPath: uniqueDownloadPath(app.getPath('downloads'),
            safeDownloadName(item.getFilename())),
        });
      }
      this._trackDownload(item);
    });
  }

  /** 跟一个下载的进度与结局。 */
  _trackDownload(item) {
    this._downloading += 1;
    const total = item.getTotalBytes();
    item.on('updated', (_e, state) => {
      if (state !== 'progressing' || this.win.isDestroyed()) return;
      if (total > 0) this.win.setProgressBar(item.getReceivedBytes() / total);
    });
    item.once('done', (_e, state) => {
      this._downloading = Math.max(0, this._downloading - 1);
      if (!this.win.isDestroyed() && this._downloading === 0) {
        // 下载占用的那一格还回去：重连转着就转回去，否则清掉。
        if (this._busy) this.win.setProgressBar(2);
        else this.win.setProgressBar(-1);
      }
      if (this.win.isDestroyed()) return;
      // 取消多半来自用户在保存框里按了取消 —— 他知道，不必再弹一条。
      if (state === 'completed') this._notify('下载完成', item.getSavePath());
      else if (state !== 'cancelled') this._notify('下载失败', '传输中断。可以再点一次下载重试。');
    });
  }

  /**
   * 一条系统通知。失败不冒泡 —— 系统没有通知服务不是用户要处理的事，
   *   而下载本身已经完成了。
   */
  _notify(title, body) {
    try {
      if (Notification.isSupported()) new Notification({ title, body }).show();
    } catch {
      // 尽力而为。
    }
  }

  /**
   * 熄灭任务栏那颗橙色闪烁。
   *
   * 它由页面请求用户注意力触发（`window.focus()`、通知），Electron 把它接到
   *   `flashFrame(true)` 上 —— 不调这一下，闪烁会一直持续到窗口获得焦点。
   * 只灭这一颗灯，页面自己的行为一个字都不动。
   *
   * 有两条来路，得两条都堵：
   *   一、页面加载、导航、换标题各请求一次 —— 那些有事件，挂在
   *       `_wireSurface` 与构造函数的落点上（2026-11-03 修的）。
   *   二、页面在自己的定时器里反复请求 —— 那一步不产生任何 webContents
   *       事件，事件钩子一个都碰不到它。这一条靠 `_armQuietLoop` 在失焦
   *       期间按节拍灭（2026-12-01 用户报的还是闪，就是这一条）。
   */
  _quietTaskbar() {
    if (!this.win.isDestroyed()) this.win.flashFrame(false);
  }

  /**
   * 开始按节拍灭灯。只在窗口失焦时跑，同一时刻最多一个计时器。
   */
  _armQuietLoop() {
    if (this._quietTimer) return;
    this._quietTimer = setInterval(() => this._quietTaskbar(), QUIET_POLL_MS);
    // 用例进程会因为这个 interval 退不出去 —— 它与"更新检查"那边同一条纪律。
    if (typeof this._quietTimer.unref === 'function') this._quietTimer.unref();
  }

  _disarmQuietLoop() {
    if (!this._quietTimer) return;
    clearInterval(this._quietTimer);
    this._quietTimer = null;
  }

  // ── 关闭 ────────────────────────────────────────────────────────────────
  /**
   * 关窗前的确认。
   *
   * 只在真的有会话在跑时才问。没有会话时关闭是无害的，弹一个「要结束吗？」
   *   只会训练用户闭着眼睛回车，等到某次真的有作业在跑时，那一下回车就是 12 小时。
   *
   * 也没有「保持作业运行」这个选项 —— 关闭就是结束（见 session.js 的 stop()）。
   * 保留确认这一步不是为了让用户选择要不要结束，而是为了让误点 ×
   * 不至于直接毁掉一个正在跑的作业。
   */
  async _confirmClose() {
    if (this._closing) return;
    this._closing = true;
    try {
      // 数活着的条数，不是"有没有会话"。一个布尔在多开下的失败形态
      //   是一句不成立的话：关窗只说了"会结束这个会话"，而实际掐断两条 ——
      //   用户以为自己只损失一个。（与账本 F13 同一类：说了一句话，而它不成立
      //   —— 那条说的是"已释放"，而作业可能还在跑。）
      const live = this._sessions.filter((s) => s && s.live);
      if (!live.length) {                 // 没有会话语义上的损失，不必打扰
        this._closeConfirmed = true;
        this.onClose();
        return;
      }
      // 不同插件被掐断的东西不一样，所以话也得不一样：中转站那边窗口里什么都
      // 没有，用户真正在用的东西在他的终端里、在 codex 里。照搬浏览器里那句
      // 「编辑器里没保存的改动会丢失」指的是另一回事 —— 而这一下点错，断掉的是
      // 他正在跑的编译或对话。
      //
      // 文案由插件提供（见插件的 closeWarning），窗口不认识任何
      //   插件名。没有插件信息时用中性的那句 —— 见 NEUTRAL_CLOSE_WARNING。
      //
      // 一条一条各念各的：两条会话各掐断什么，只有各自的插件说得清。合成
      //   一句"会结束 2 个会话"等于把"你的编辑器里有没保存的改动"这件只对其中
      //   一条成立的事说成对两条都成立。
      const warn = (s) => (s.plugin && s.plugin.closeWarning)
        || (s.onHost ? LOCAL_CLOSE_WARNING : NEUTRAL_CLOSE_WARNING);
      const message = live.length === 1
        ? warn(live[0]).message
        : `关闭窗口会结束这 ${live.length} 个会话。`;
      const anyLocal = live.some((s) => s.onHost);
      const allLocal = live.every((s) => s.onHost);
      const tail = anyLocal
        ? (allLocal
          ? '（本机会话随窗口结束；本次没有影响任何作业。）'
          : '（其中本机会话随窗口结束；集群上的作业会被取消。）')
        : '（若只是想暂时离开，直接放着窗口不管就行：合盖或断网不会结束作业，'
          + '下次打开会自动接上。）';
      const detail = (live.length === 1
        ? warn(live[0]).detail
        : live.map((s) => `· ${s.service || '（未知服务）'}：${warn(s).detail}`).join('\n'))
        + tail;
      const { response } = await dialog.showMessageBox(this.win, {
        type: 'question',
        buttons: [live.length === 1 ? '结束会话并退出' : `结束这 ${live.length} 个会话并退出`,
          '取消'],
        defaultId: 1,                     // 默认停在「取消」：回车不该毁掉作业
        cancelId: 1,
        title: '关闭 Slurmate',
        message,
        detail,
        noLink: true,
      });
      if (response === 1) return;                       // 取消
      this._closeConfirmed = true;
      this.onClose();
    } finally {
      this._closing = false;
    }
  }

  /** 供外部（退出流程）强制关闭，不再弹窗。 */
  forceClose() {
    this._closeConfirmed = true;
    if (!this.win.isDestroyed()) this.win.destroy();
  }

  close() {
    if (!this.win.isDestroyed()) this.win.close();
  }

  _destroyViews() {
    // 每一块界面走它自己那条（还要清 partition、立 _destroying 旗子）。
    // 遍历的是一份拷贝：`_destroySurface` 会改 `this.surfaces`。
    for (const slot of [...this.surfaces.keys()]) this._destroySurface(slot);
    this._front = null;
    // 与 `_front` 一起归零：两块"谁在上面"的状态留在这儿没有意义，而留着它的
    //   代价是下一次重画时面板莫名其妙地按着页面不让露。
    this._panelFront = false;
    this._stopCursorWatch();
    // overlayView 与 hoverView 都与 partition 无关，走同一段通用清理
    for (const key of ['overlayView', 'hoverView']) {
      const v = this[key];
      if (!v) continue;
      try { this.win.contentView.removeChildView(v); } catch { /* 窗口可能已销毁 */ }
      try {
        if (v.webContents && !v.webContents.isDestroyed()) v.webContents.close();
      } catch { /* 同上 */ }
      this[key] = null;
    }
    this._hover = { side: null, pinned: false };
  }
}

module.exports = { ShellWindow };
