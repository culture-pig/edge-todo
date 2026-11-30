// 贴边待办 · 主进程
// 负责：条+面板双窗口、四边吸附、悬停展开、托盘、全局快捷键、开机自启、到点提醒、番茄钟计时、本地数据
const { app, BrowserWindow, Tray, Menu, globalShortcut, Notification, screen, ipcMain, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

/* 数据目录：
   - 开发模式：项目内 data/，方便直接调试现有数据
   - 安装版（打包后）：代码在只读的 app.asar 里，必须写到系统用户数据目录
     （即 %AppData%\EdgeTodo\data） */
const DATA_DIR = app.isPackaged
  ? path.join(app.getPath('userData'), 'data')
  : path.join(__dirname, 'data');
const TODOS_FILE = path.join(DATA_DIR, 'todos.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

/* ---------------- 分辨率自适应基准 ----------------
   设计基准：1920×1080（工作区高按 1040 记）。
   窗口尺寸 = 基准 × uiScale，渲染层用同一个 uiScale 做 zoom，
   字体 / 间距 / 圆角一起等比放大，1280×720 到 4K 观感一致。 */
const BASE = { barL: 120, barT: 32, panelW: 340, panelH: 470 };
const REF_W = 1920;        // 基准工作区宽（DIP）
const REF_H = 1040;        // 基准工作区高（DIP，已扣任务栏）
const MIN_SCALE = 0.85;    // 小屏下限，再小字就看不清了
const MAX_SCALE = 1.6;     // 大屏上限，再大就像老年机
const POMO_MS = 25 * 60 * 1000;

let uiScale = 1;           // 当前屏幕的统一缩放比例

let barWin = null;
let panelWin = null;
let tray = null;
let settings = { edge: 'top', offset: null, monitor: null, displayId: null, autoStart: true, openMode: 'hover', historyDays: 1, onTop: 'always', hotkey: 'Alt+Q', collapseOnBlur: true };
let todos = [];
const notifiedIds = new Set(); // 本次会话已提醒过的待办

let expanded = false;   // 面板是否展开
let animating = false;  // 正在播放滑出/滑入动画
let hoverTicks = 0;     // 光标在条上连续停留的轮询次数（防误触）
let leaveSince = 0;     // 光标离开面板的时刻
let suppressUntil = 0;  // 拖拽换边后暂时不自动展开

let dragging = false;   // 用户正在拖动窗口
let dragWin = null;     // 被拖动的是哪个窗口
let needsSnap = false;  // 拖动结束后需要重新吸附
let manualDrag = null;  // 主进程手动拖动状态 { win, offX, offY, timer, startX, startY }

let pomo = null;        // { todoId, endAt }
let pomoTimer = null;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dueTs = (t) => new Date(t.due).getTime();

/* ---------------- 本地数据 ---------------- */
function loadAll() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try { todos = JSON.parse(fs.readFileSync(TODOS_FILE, 'utf8')) || []; } catch { todos = []; }
  try { settings = Object.assign(settings, JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) || {}); } catch {}
  // 启动时把已过期的待办标记为“已提醒”，避免一开机弹一堆旧通知
  const now = Date.now();
  for (const t of todos) if (!t.done && t.due && dueTs(t) <= now) notifiedIds.add(t.id);
}
function saveTodos() { fs.writeFileSync(TODOS_FILE, JSON.stringify(todos, null, 2)); }
function saveSettings() { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); }

/* ---------------- 几何计算 ---------------- */
// 当前目标缩放后的实际窗口尺寸（DIP）
function dims() {
  return {
    barL: Math.round(BASE.barL * uiScale),
    barT: Math.round(BASE.barT * uiScale),
    panelW: Math.round(BASE.panelW * uiScale),
    panelH: Math.round(BASE.panelH * uiScale)
  };
}

// 找到当前使用的显示器：优先按 id，其次按记录的包围盒（兼容旧配置），最后主屏
function currentDisplay() {
  try {
    if (settings.displayId != null) {
      const d = screen.getAllDisplays().find((x) => String(x.id) === String(settings.displayId));
      if (d) return d;
    }
    if (settings.monitor) {
      const d = screen.getDisplayMatching(settings.monitor);
      if (d) return d;
    }
  } catch {}
  return screen.getPrimaryDisplay();
}

function workArea() { return currentDisplay().workArea; }

// 把当前使用的显示器记进配置（旧配置只有 monitor 字段时补齐 displayId）
function rememberDisplay() {
  const d = currentDisplay();
  if (settings.displayId == null || !settings.monitor) {
    settings.displayId = d.id;
    settings.monitor = { ...d.workArea };
    saveSettings();
  }
}

// 由工作区（已包含系统 DPI 缩放）推出统一比例，并保证面板一定放得下
function computeScale(wa) {
  const k = Math.min(wa.width / REF_W, wa.height / REF_H);
  const fit = Math.min((wa.height * 0.9) / BASE.panelH, (wa.width * 0.92) / BASE.panelW);
  const s = clamp(Math.min(k, fit), MIN_SCALE, MAX_SCALE);
  return Math.round(s * 20) / 20;   // 0.05 一个台阶，各机器比例更整齐
}

// 把缩放同步到窗口尺寸与渲染层 zoom；返回比例是否发生变化
function updateScale() {
  const next = computeScale(workArea());
  const changed = Math.abs(next - uiScale) > 0.001;
  uiScale = next;
  applyZoom();
  return changed;
}

function applyZoom() {
  for (const w of [barWin, panelWin]) {
    if (w && !w.isDestroyed()) {
      try { w.webContents.setZoomFactor(uiScale); } catch {}
    }
  }
}

function barRect() {
  const wa = workArea();
  const { barL, barT } = dims();
  const horizontal = settings.edge === 'top' || settings.edge === 'bottom';
  const span = horizontal ? wa.width : wa.height;
  const off = clamp(settings.offset == null ? Math.round((span - barL) / 2) : settings.offset, 0, Math.max(0, span - barL));
  switch (settings.edge) {
    case 'top':    return { x: wa.x + off, y: wa.y, width: barL, height: barT };
    case 'bottom': return { x: wa.x + off, y: wa.y + wa.height - barT, width: barL, height: barT };
    case 'left':   return { x: wa.x, y: wa.y + off, width: barT, height: barL };
    default:       return { x: wa.x + wa.width - barT, y: wa.y + off, width: barT, height: barL };
  }
}

function panelRect() {
  const wa = workArea();
  const { panelW, panelH } = dims();
  const b = barRect();
  let x, y;
  if (settings.edge === 'top' || settings.edge === 'bottom') {
    x = clamp(Math.round(b.x + b.width / 2 - panelW / 2), wa.x, wa.x + wa.width - panelW);
    y = settings.edge === 'top' ? wa.y : wa.y + wa.height - panelH;
  } else {
    y = clamp(Math.round(b.y + b.height / 2 - panelH / 2), wa.y, wa.y + wa.height - panelH);
    x = settings.edge === 'left' ? wa.x : wa.x + wa.width - panelW;
  }
  return { x, y, width: panelW, height: panelH };
}

/* ---------------- 悬浮窗模式 ----------------
   always 最高置顶：压在包括全屏程序在内的所有窗口上
   normal 不置顶：全屏游戏/视频时自然沉底，不打扰
   hidden 隐藏长条：屏幕边缘不放东西，仅靠快捷键召唤面板 */
function applyTopMode() {
  const top = settings.onTop === 'always';
  for (const w of [barWin, panelWin]) {
    if (w && !w.isDestroyed()) w.setAlwaysOnTop(top, 'screen-saver');
  }
  if (settings.onTop === 'hidden' && barWin && !barWin.isDestroyed()) barWin.hide();
}

function showBar() {
  if (!barWin || barWin.isDestroyed() || expanded || settings.onTop === 'hidden') return;
  safeBounds(barWin, barRect());
  send(barWin, 'dock', settings.edge);
  barWin.showInactive();
}

/* ---------------- 窗口 ---------------- */
function safeBounds(win, r) {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  if (b.x === r.x && b.y === r.y && b.width === r.width && b.height === r.height) return;
  win.setBounds(r);
}

function send(win, ch, payload) { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); }
function sendTodos() { send(panelWin, 'todos:changed', todos); }
function broadcast(ch, payload) { send(barWin, ch, payload); send(panelWin, ch, payload); }

function createWindows() {
  // 先按当前屏幕算出比例，窗口一出生就是对的大小，避免闪一下
  uiScale = computeScale(workArea());
  const d = dims();
  const opts = {
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    show: false,
    hasShadow: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false }
  };
  barWin = new BrowserWindow({ ...opts, width: d.barL, height: d.barT });
  barWin.loadFile(path.join(__dirname, 'renderer', 'index.html'), { search: 'role=bar' });

  panelWin = new BrowserWindow({ ...opts, width: d.panelW, height: d.panelH });
  panelWin.loadFile(path.join(__dirname, 'renderer', 'index.html'), { search: 'role=panel' });
  applyTopMode();

  // 面板失焦自动收起：切回游戏/其他窗口时缩回去（留 500ms 缓冲防误判）
  panelWin.on('blur', () => {
    if (!settings.collapseOnBlur) return;
    setTimeout(() => {
      if (!expanded || animating || !settings.collapseOnBlur) return;
      if (panelWin.isDestroyed() || panelWin.isFocused()) return;
      collapse();
    }, 500);
  });

  // 页面加载完再同步一次 zoom（Chromium 的 zoom 是按 origin 记的，两个窗口同源）
  for (const w of [barWin, panelWin]) {
    w.webContents.on('did-finish-load', () => applyZoom());
  }

  // 防止 Alt+F4 把窗口关掉导致功能残缺：一律拦下，退出请用托盘菜单
  barWin.on('close', (e) => e.preventDefault());
  panelWin.on('close', (e) => { e.preventDefault(); if (expanded) collapse(); else panelWin.hide(); });

  barWin.once('ready-to-show', () => {
    applyZoom();
    safeBounds(barWin, barRect());
    if (settings.onTop !== 'hidden') barWin.showInactive();
    const d = dims();
    console.log(`[ui] 缩放 ${uiScale}（屏幕 ${workArea().width}×${workArea().height}）· 长条 ${d.barL}×${d.barT} · 面板 ${d.panelW}×${d.panelH}`);
  });
}

/* ---------------- 悬停展开 / 收回 ---------------- */
const within = (p, r, pad = 0) =>
  p.x >= r.x - pad && p.x <= r.x + r.width + pad &&
  p.y >= r.y - pad && p.y <= r.y + r.height + pad;

function startPolling() {
  setInterval(() => {
    if (settings.onTop === 'hidden') { hoverTicks = 0; leaveSince = 0; return; }   // 隐藏长条时不做悬停逻辑，面板靠快捷键 + 失焦收起
    if (manualDrag) { hoverTicks = 0; return; }   // 手动拖动中，交给 drag:end 收尾
    if (animating || suppressUntil > Date.now()) { hoverTicks = 0; return; }

    const p = screen.getCursorScreenPoint();
    if (expanded) {
      const stay = (panelWin.isVisible() && within(p, panelWin.getBounds())) ||
                   (barWin.isVisible() && within(p, barWin.getBounds()));
      if (stay) leaveSince = 0;
      else if (!leaveSince) leaveSince = Date.now();
      else if (Date.now() - leaveSince > 500) { leaveSince = 0; collapse(); }
    } else {
      leaveSince = 0;
      if (barWin.isVisible() && settings.openMode === 'hover' && within(p, barWin.getBounds(), 8)) {
        if (++hoverTicks >= 2) { hoverTicks = 0; expand(false); } // 连续两轮(~240ms)才展开，防误触
      } else hoverTicks = 0;
    }
  }, 120);
}

function expand(focus) {
  if (expanded || animating) return;
  expanded = true;
  animating = true;
  updateScale();                     // 可能在收起期间换过显示器分辨率
  safeBounds(panelWin, panelRect());
  send(panelWin, 'dock', settings.edge);
  send(panelWin, 'panel', focus ? 'show-focus' : 'show');
  panelWin.showInactive();
  if (focus) panelWin.focus();
  else if (settings.onTop !== 'always') { try { panelWin.moveTop(); } catch {} }  // 不置顶时悬停展开也要浮到最前
  barWin.hide();
  setTimeout(() => { animating = false; }, 280);
}

function collapse() {
  if (!expanded || animating) return;
  animating = true;
  send(panelWin, 'panel', 'hide');
  setTimeout(finishCollapse, 450); // 兜底：动画回执丢了也能收回
}

function finishCollapse() {
  if (!expanded) return;
  expanded = false;
  panelWin.hide();
  showBar();   // 隐藏长条模式下收回去就什么都不显示
  animating = false;
}

function toggle(focus = true) { if (expanded) collapse(); else expand(focus); }

/* ---------------- 手动拖动（CSS 拖拽区会吞真实点击，改用光标跟随） ---------------- */
ipcMain.on('drag:begin', (_e, winName, cur) => {
  const win = winName === 'panel' ? panelWin : barWin;
  if (!win || win.isDestroyed() || manualDrag) return;
  const b = win.getBounds();
  manualDrag = { win, offX: cur.x - b.x, offY: cur.y - b.y, startX: cur.x, startY: cur.y, timer: null };
  dragging = true; dragWin = win; needsSnap = true;
  manualDrag.timer = setInterval(() => {
    if (!manualDrag) return;
    const p = screen.getCursorScreenPoint();
    safeBounds(win, { x: p.x - manualDrag.offX, y: p.y - manualDrag.offY, width: b.width, height: b.height });
  }, 16);
});

ipcMain.on('drag:end', () => {
  if (!manualDrag) return;
  clearInterval(manualDrag.timer);
  const d = manualDrag;
  manualDrag = null;
  dragging = false;
  const p = screen.getCursorScreenPoint();
  const moved = Math.hypot(p.x - d.startX, p.y - d.startY);
  if (needsSnap) {
    needsSnap = false;
    if (moved > 4) doSnap();   // 位移过小视为单击，不吸附
  }
});

/* ---------------- 四边吸附 ---------------- */
function doSnap() {
  const win = (dragWin === panelWin && panelWin.isVisible()) ? panelWin : barWin;
  const r = win.getBounds();
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  const disp = screen.getDisplayNearestPoint({ x: Math.round(cx), y: Math.round(cy) });
  const d = disp.workArea;
  const { barL } = dims();

  const dist = { top: cy - d.y, bottom: d.y + d.height - cy, left: cx - d.x, right: d.x + d.width - cx };
  let edge = 'top', best = Infinity;
  for (const k in dist) if (dist[k] < best) { best = dist[k]; edge = k; }

  settings.edge = edge;
  settings.displayId = disp.id;                    // 记住显示器 id，换屏 / 改分辨率后还能回到同一块屏
  settings.monitor = { x: d.x, y: d.y, width: d.width, height: d.height };
  const horizontal = edge === 'top' || edge === 'bottom';
  const along = horizontal ? cx - d.x : cy - d.y;
  settings.offset = clamp(Math.round(along - barL / 2), 0, Math.max(0, (horizontal ? d.width : d.height) - barL));
  saveSettings();
  applyLayout(expanded);
  suppressUntil = Date.now() + 700; // 刚拖完别立刻自动弹开
}

function applyLayout(keepPanel) {
  updateScale();                       // 换了显示器/改了分辨率，先同步缩放
  safeBounds(barWin, barRect());
  broadcast('dock', settings.edge);
  if (keepPanel && expanded) safeBounds(panelWin, panelRect());
}

/* ---------------- 历史过期清理（每条从完成时刻独立倒计时） ---------------- */
function purgeHistory() {
  const keepMs = (settings.historyDays || 1) * 86400000;
  const now = Date.now();
  const before = todos.length;
  todos = todos.filter((t) => !t.done || !t.completedAt || new Date(t.completedAt).getTime() + keepMs > now);
  if (todos.length !== before) { console.log('[history] purged', before - todos.length); saveTodos(); sendTodos(); }
}

/* ---------------- 到点提醒 ---------------- */
function startReminders() {
  purgeHistory();
  setInterval(() => {
    purgeHistory();
    const now = Date.now();
    for (const t of todos) {
      if (t.done || !t.due || notifiedIds.has(t.id)) continue;
      if (dueTs(t) <= now) { notifiedIds.add(t.id); notifyTodo(t); }
    }
  }, 30000);
}

function notifyTodo(t) {
  console.log('[reminder] fired:', t.text);
  send(barWin, 'flash');
  if (panelWin.isVisible()) send(panelWin, 'flash-todo', t.id);
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: '⏰ 待办提醒', body: t.text });
  n.on('click', () => { expand(true); send(panelWin, 'focus-todo', t.id); });
  n.show();
}

/* ---------------- 番茄钟（主进程计时，窗口隐藏也不丢） ---------------- */
function stopPomoTimer() { if (pomoTimer) { clearInterval(pomoTimer); pomoTimer = null; } }

ipcMain.handle('pomo:start', (_e, todoId) => {
  stopPomoTimer();
  pomo = { todoId: todoId || null, endAt: Date.now() + POMO_MS };
  broadcast('pomo:tick', { remaining: POMO_MS, todoId: pomo.todoId });
  pomoTimer = setInterval(() => {
    if (!pomo) return stopPomoTimer();
    const remaining = Math.max(0, pomo.endAt - Date.now());
    broadcast('pomo:tick', { remaining, todoId: pomo.todoId });
    if (remaining <= 0) finishPomo(true);
  }, 1000);
  return true;
});

ipcMain.handle('pomo:stop', () => { finishPomo(false); return true; });

function finishPomo(completed) {
  stopPomoTimer();
  const p = pomo;
  pomo = null;
  if (completed && p && p.todoId) {
    const t = todos.find((x) => x.id === p.todoId);
    if (t) { t.pomodoros = (t.pomodoros || 0) + 1; saveTodos(); sendTodos(); }
  }
  broadcast('pomo:done', { completed, todoId: p ? p.todoId : null });
  if (completed && Notification.isSupported()) {
    const n = new Notification({ title: '🍅 番茄钟完成', body: '专注 25 分钟结束，休息 5 分钟吧' });
    n.on('click', () => expand(true));
    n.show();
  }
}

/* ---------------- 待办数据 IPC ---------------- */
ipcMain.handle('get-state', () => ({ edge: settings.edge, openMode: settings.openMode, historyDays: settings.historyDays }));
ipcMain.handle('todos:list', () => todos);
function publicSettings() {
  return {
    openMode: settings.openMode, historyDays: settings.historyDays,
    onTop: settings.onTop, hotkey: settings.hotkey, collapseOnBlur: !!settings.collapseOnBlur
  };
}
ipcMain.handle('settings:get', () => settings);
ipcMain.handle('settings:set', (_e, patch) => {
  if (!patch || typeof patch !== 'object') return false;
  if (patch.openMode === 'hover' || patch.openMode === 'click') settings.openMode = patch.openMode;
  if ([1, 3, 7, 30].includes(patch.historyDays)) settings.historyDays = patch.historyDays;
  if (typeof patch.collapseOnBlur === 'boolean') settings.collapseOnBlur = patch.collapseOnBlur;
  if (['always', 'normal', 'hidden'].includes(patch.onTop)) {
    settings.onTop = patch.onTop;
    applyTopMode();
    if (patch.onTop !== 'hidden') showBar();   // 从隐藏切回来，长条重新出现
  }
  saveSettings();
  send(panelWin, 'settings:changed', publicSettings());
  return true;
});

// 改键捕获期间：先注销旧全局快捷键，避免按旧键反而把面板收起；结束后恢复
ipcMain.on('hotkey:capture', (_e, on) => {
  if (on) {
    globalShortcut.unregisterAll();
    // 把键盘焦点抢回面板：否则按键可能被别的窗口接走，捕获永远等不到
    if (panelWin && !panelWin.isDestroyed()) panelWin.focus();
  } else tryRegisterHotkey(settings.hotkey);
});

// 改召唤快捷键：注册成功才落库；失败回滚旧键并返回原因
// （Electron 没有 isValidAccelerator，格式非法时 register 会直接抛错，tryRegisterHotkey 已兜住）
ipcMain.handle('hotkey:set', (_e, accel) => {
  if (typeof accel !== 'string' || !accel) return { ok: false, reason: '快捷键格式无效' };
  const old = settings.hotkey;
  globalShortcut.unregisterAll();
  if (tryRegisterHotkey(accel)) {
    settings.hotkey = accel;
    saveSettings();
    refreshTrayMenu();
    send(panelWin, 'settings:changed', publicSettings());
    return { ok: true };
  }
  tryRegisterHotkey(old);
  return { ok: false, reason: `「${accel}」注册失败（无效或被其他程序占用），已保留原快捷键` };
});

ipcMain.handle('todos:add', (_e, { text, due, priority }) => {
  text = String(text || '').trim().slice(0, 200);
  if (!text) return null;
  const t = {
    id: crypto.randomUUID(), text, done: false, due: due || null,
    priority: ['high', 'mid', 'low'].includes(priority) ? priority : 'low',
    createdAt: new Date().toISOString(), completedAt: null, pomodoros: 0
  };
  todos.unshift(t);
  saveTodos(); sendTodos();
  return t;
});

ipcMain.handle('todos:toggle', (_e, id) => {
  const t = todos.find((x) => x.id === id);
  if (!t) return false;
  t.done = !t.done;
  t.completedAt = t.done ? new Date().toISOString() : null;
  saveTodos(); sendTodos();
  return t.done;
});

ipcMain.handle('todos:remove', (_e, id) => {
  todos = todos.filter((x) => x.id !== id);
  if (pomo && pomo.todoId === id) finishPomo(false);
  saveTodos(); sendTodos();
  return true;
});

ipcMain.handle('todos:update', (_e, id, patch) => {
  const t = todos.find((x) => x.id === id);
  if (!t) return false;
  if (patch && typeof patch.text === 'string' && patch.text.trim()) t.text = patch.text.trim().slice(0, 200);
  if (patch && 'due' in patch) t.due = patch.due || null;
  if (patch && ['high', 'mid', 'low'].includes(patch.priority)) t.priority = patch.priority;
  saveTodos(); sendTodos();
  return true;
});

ipcMain.on('bar:click', () => expand(false));
ipcMain.on('panel:collapse', () => collapse());
ipcMain.on('panel:hidden', () => finishCollapse());

/* ---------------- 托盘 / 快捷键 / 自启 ---------------- */
function createTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 32 });
  tray = new Tray(img);
  refreshTrayMenu();
  tray.setToolTip('贴边待办');
  tray.on('click', () => toggle(true));
}

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const menu = Menu.buildFromTemplate([
    { label: `展开 / 收起（${settings.hotkey || 'Alt+Q'}）`, click: () => toggle(true) },
    { type: 'separator' },
    { label: '开机自启', type: 'checkbox', checked: !!settings.autoStart, click: (mi) => setAutoStart(mi.checked) },
    { label: '退出', click: () => app.exit(0) }
  ]);
  tray.setContextMenu(menu);
}

function setAutoStart(on) {
  settings.autoStart = !!on;
  saveSettings();
  if (app.isPackaged) {
    app.setLoginItemSettings({ openAtLogin: on });
  } else {
    // 开发模式：注册的是 electron.exe + 项目路径，正式效果以打包后为准
    app.setLoginItemSettings({ openAtLogin: on, path: process.execPath, args: [path.resolve(__dirname)] });
  }
}

function tryRegisterHotkey(accel) {
  if (!accel) return false;
  try { return !!globalShortcut.register(accel, () => toggle(true)); } catch { return false; }
}

function registerShortcut() {
  if (!tryRegisterHotkey(settings.hotkey || 'Alt+Q')) {
    console.warn(`[edge-todo] 快捷键 ${settings.hotkey} 注册失败，可能被其他程序占用`);
  }
}

/* ---------------- 启动 ---------------- */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => toggle(true));
  app.whenReady().then(() => {
    app.setAppUserModelId('com.sunpigig.edge-todo');
    loadAll();
    rememberDisplay();   // 兼容只有 monitor 字段的旧配置：补上 displayId
    createWindows();
    createTray();
    registerShortcut();
    setAutoStart(settings.autoStart);
    startPolling();
    startReminders();
    // 分辨率 / 缩放 / 插拔屏变化：重新算比例并重新吸附（displayId 会带我们回到原来的屏）
    const relayout = () => {
      const d = currentDisplay();
      settings.displayId = d.id;               // 原来那块屏没了，就落到实际在用的这块
      settings.monitor = { ...d.workArea };    // 记录同步真实工作区（兼容旧配置里的坐标）
      saveSettings();
      applyZoom();
      applyLayout(expanded);
    };
    screen.on('display-metrics-changed', relayout);
    screen.on('display-added', relayout);
    screen.on('display-removed', relayout);
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
}
