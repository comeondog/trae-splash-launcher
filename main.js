const { app, BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// 启动窗尺寸：与 splash.html 里的 .panel 一致，正好铺满
const SPLASH = { width: 560, height: 340 };

// 动画锚点（与 splash.html 的时间轴对齐，改动画时长时两边一起改）
const LAUNCH_AT = 2600;   // 动画淡出时拉起目标程序，用它自己的启动时间盖住这一段
const CLOSE_AT = 3200;    // 动画放完，关掉自己

// ── 配置：优先级 命令行参数 > 环境变量 > app.config.json ──
const CONFIG_FILE = path.join(__dirname, 'app.config.json');

function readConfig() {
  try {
    // 去掉 BOM：用记事本 / PowerShell 存 UTF-8 会带 BOM，JSON.parse 会直接报错
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[splash] app.config.json 读取失败：', err.message);
    return {};
  }
}

const config = readConfig();
const APP_NAME = String(config.appName || 'DEMO').trim() || 'DEMO';

function fromArgv() {
  const hit = process.argv.find((a) => a.startsWith('--exe='));
  if (!hit) return '';
  return hit.slice('--exe='.length).replace(/^["']|["']$/g, '').trim();
}

// 解析结果：第一个真实存在的路径；都没有则为空（走占位页）
const TARGET_EXE =
  [fromArgv(), process.env.LAUNCH_EXE || '', String(config.targetExe || '').trim()]
    .find((s) => s && fs.existsSync(s)) || '';

console.log('[splash] 目标程序 =', TARGET_EXE || '(未配置，将显示占位页)');

let splash = null;
let main = null;          // 仅在找不到目标程序时作为占位页使用
let mainReady = false;
let launched = false;
let launchedOk = false;
let finished = false;
let keepAlive = false;   // 显示降级页时要留住进程
let timers = [];

function later(fn, ms) {
  const t = setTimeout(fn, ms);
  timers.push(t);
  return t;
}

function clearTimers() {
  timers.forEach(clearTimeout);
  timers = [];
}

function createSplash() {
  finished = false;
  launched = false;

  splash = new BrowserWindow({
    ...SPLASH,
    frame: false,          // 无边框，动画自己画外形
    resizable: false,
    movable: true,
    center: true,
    show: false,           // 先不显示，避免白屏
    alwaysOnTop: true,
    skipTaskbar: true,
    // 不用 transparent：Windows 上透明窗在部分显卡/远程环境下会整片变粉
    backgroundColor: '#0a0b0d',
    roundedCorners: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // 应用名通过 query 传给页面，页面里按字符拆开做逐字动画
  splash.loadFile('splash.html', { query: { name: APP_NAME } });
  splash.once('ready-to-show', () => { if (splash && !splash.isDestroyed()) splash.show(); });

  // 定时器故意不放进 ready-to-show 里：该事件在某些环境下不触发，
  // 放进去会导致动画播完窗口一直挂着。
  later(launchTarget, LAUNCH_AT);
  later(finish, CLOSE_AT);
}

// 拉起目标程序，返回是否成功
function launchTarget() {
  if (launched) return launchedOk;
  launched = true;

  if (!TARGET_EXE || !fs.existsSync(TARGET_EXE)) {
    console.warn('[splash] 没找到目标程序：', TARGET_EXE || '(空)');
    return false;
  }
  try {
    // detached + unref：让目标程序独立于本进程存活，本进程退出不影响它
    const child = spawn(TARGET_EXE, [], { detached: true, stdio: 'ignore' });
    // ENOENT / EACCES 是异步事件，不监听会变成未捕获异常把主进程打崩
    child.on('error', (err) => {
      console.warn('[splash] 启动失败：', err.message);
      launchedOk = false;
    });
    child.unref();
    launchedOk = true;
  } catch (err) {
    console.warn('[splash] 启动失败：', err.message);
    launchedOk = false;
  }
  return launchedOk;
}

function createMain() {
  mainReady = false;
  main = new BrowserWindow({
    width: 1200,
    height: 780,
    show: false,
    backgroundColor: '#0a0b0d',
    autoHideMenuBar: true,
    title: APP_NAME,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  main.loadFile('app.html');
  main.webContents.once('did-finish-load', () => { mainReady = true; });
  main.on('closed', () => {
    main = null;
    mainReady = false;
    app.exit(0);           // 用户关掉降级页就代表没有后续了，进程一起退
  });
}

function showMain(force = false) {
  if (!main || main.isDestroyed()) return;
  if (!mainReady && !force) return;
  if (!main.isVisible()) main.show();
  main.focus();
  if (typeof main.moveTop === 'function') main.moveTop(); // 防止被其他窗口压住
}

function finish() {
  if (finished) return;
  finished = true;
  clearTimers();

  // 顺序很重要：先拉起目标程序，再销毁启动窗。
  // 反过来销毁窗口会触发 window-all-closed（里面调 app.exit），
  // 一旦 exit 先执行，目标程序就永远起不来了。
  const ok = launchTarget();

  // 必须在 destroy 之前定好去留：window-all-closed 可能是同步派发的，
  // 那时如果还没标记要留住进程，降级页会被立刻一起 exit 掉
  keepAlive = !ok;

  if (splash && !splash.isDestroyed()) splash.destroy();
  splash = null;

  if (ok) {
    app.exit(0);              // 已交接，自己退干净
    return;
  }

  // 降级：没配置或启动失败就显示占位页，至少不是黑屏退出
  if (!main) createMain();
  showMain(true);
}

function handoff() {
  launchTarget();
}

// ── 单实例：重复双击不再叠出多个启动窗 ──
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (splash && !splash.isDestroyed()) {
      splash.show();
      splash.focus();
    } else {
      showMain(true);
    }
  });

  app.whenReady().then(() => {
    createSplash();
    // 兜底：无论动画是否异常，6 秒内一定收尾
    later(() => { if (!finished) { launchTarget(); finish(); } }, 6000);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createSplash();
    });
  });
}

ipcMain.on('splash:handoff', handoff);
ipcMain.on('splash:done', finish);

app.on('window-all-closed', () => {
  // 销毁启动窗会触发这个事件，此时降级页可能刚在创建中，
  // 不拦住的话会把进程直接 exit 掉，用户看到“动画播完就什么都没了”
  if (keepAlive) return;
  app.exit(0);
});
