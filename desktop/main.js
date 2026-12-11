// LLM Control Center for macOS.
//
// Runs the same local server as `npm start` inside the app and shows it in a window.
// - Data lives in ~/Library/Application Support/LLM Control Center/data (not next to the code).
// - The server always needs an access token; the window gets it once as a cookie.
// - "휴대폰 연결" opens the server to the network so the Android app can pair with a code.
import { app, BrowserWindow, Menu, shell, ipcMain, dialog, nativeTheme } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPairing, lanAddresses, newToken } from './phone.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// Packaged: server.js sits next to this file. From a checkout: one folder up.
const appRoot = fs.existsSync(path.join(here, 'server.js')) ? here : path.resolve(here, '..');
const PORT = 4317;

if (!app.requestSingleInstanceLock()) app.exit(0);
app.setName('LLM Control Center');
nativeTheme.themeSource = 'dark';

// ---- settings kept by the Mac app itself (token, phone switch) ----
const configFile = () => path.join(app.getPath('userData'), 'desktop.json');
function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configFile(), 'utf8'));
  } catch {
    return {};
  }
}
function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2), { mode: 0o600 });
}

// Apps opened from Finder get a bare PATH (/usr/bin:/bin…), so the gemini / codex /
// claude CLIs and Homebrew tools would look "not installed". Ask the login shell.
function loginShellPath() {
  return new Promise((resolve) => {
    const shellBin = process.env.SHELL || '/bin/zsh';
    let out = '';
    let child;
    try {
      child = spawn(shellBin, ['-ilc', 'printf "__LLMCC__%s__LLMCC__" "$PATH"'], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve('');
    }
    const timer = setTimeout(() => child.kill(), 4000);
    child.stdout.on('data', (d) => (out += d));
    child.on('close', () => {
      clearTimeout(timer);
      const m = out.match(/__LLMCC__(.*?)__LLMCC__/s);
      resolve(m ? m[1] : '');
    });
    child.on('error', () => resolve(''));
  });
}
async function fixPath() {
  const home = os.homedir();
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', `${home}/.local/bin`, `${home}/.npm-global/bin`, `${home}/.bun/bin`, `${home}/.volta/bin`];
  const parts = [...(await loginShellPath()).split(':'), ...(process.env.PATH || '').split(':'), ...extra];
  process.env.PATH = [...new Set(parts.filter(Boolean))].join(':');
}

// ---- server ----
let cfg;
let server;
let port = PORT;
let mainWindow;
let phoneWindow;
const pairing = createPairing({ getToken: () => cfg.token, name: os.hostname().replace(/\.local$/, '') });

function listen(host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onOk);
      reject(err);
    };
    const onOk = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onOk);
    server.listen(port, host);
  });
}

async function startServer() {
  process.env.LLMCC_HOME ||= os.homedir();
  const { createApp } = await import(pathToFileURL(path.join(appRoot, 'server.js')).href);
  const dataDir = path.join(app.getPath('userData'), 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  ({ server } = createApp({ dataDir, token: cfg.token, deviceName: os.hostname().replace(/\.local$/, '') }));
  // /pair answers before the token check; everything else goes to the app.
  const appHandler = server.listeners('request')[0];
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    if (!pairing.handle(req, res)) appHandler(req, res);
  });
  await bind();
}

// Loopback only, unless the phone switch is on. If 4317 is taken (e.g. `npm start`
// is running from a checkout), fall back to any free port for the window.
async function bind() {
  const host = cfg.phone ? '0.0.0.0' : '127.0.0.1';
  try {
    port = await listen(host);
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    if (cfg.phone) {
      cfg.phone = false;
      pairing.setEnabled(false);
      dialog.showErrorBox('휴대폰 연결을 켜지 못했어요', `${PORT}번 포트를 다른 프로그램이 쓰고 있어요. 터미널에서 띄운 서버(npm start)가 있으면 끄고 다시 켜 주세요.`);
    }
    port = 0;
    port = await listen('127.0.0.1');
  }
}

async function rebind() {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(() => r()));
  port = PORT;
  await bind();
  mainWindow?.loadURL(entryUrl());
}

const baseUrl = () => `http://127.0.0.1:${port}`;
// Opening /?token=… once stores the token in an HttpOnly cookie and redirects to /.
const entryUrl = () => `${baseUrl()}/?token=${cfg.token}`;

// ---- windows ----
function guardNavigation(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !url.startsWith(baseUrl())) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(baseUrl())) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 720,
    minHeight: 520,
    backgroundColor: '#0f1115',
    title: 'LLM Control Center',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  guardNavigation(mainWindow);
  mainWindow.loadURL(entryUrl());
  mainWindow.on('closed', () => (mainWindow = null));
}

function phoneState() {
  return {
    enabled: cfg.phone,
    port,
    addresses: lanAddresses().map((a) => ({ ...a, url: `${a.address}:${port}` })),
    pairing: pairing.current(),
  };
}

function openPhoneWindow() {
  if (phoneWindow) return phoneWindow.focus();
  phoneWindow = new BrowserWindow({
    width: 460,
    height: 600,
    resizable: false,
    minimizable: false,
    fullscreenable: false,
    backgroundColor: '#0f1115',
    title: '휴대폰 연결',
    parent: mainWindow || undefined,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: path.join(here, 'preload.cjs') },
  });
  guardNavigation(phoneWindow);
  phoneWindow.loadFile(path.join(here, 'phone.html'));
  phoneWindow.on('closed', () => (phoneWindow = null));
}

ipcMain.handle('phone:state', () => phoneState());
ipcMain.handle('phone:set', async (_e, on) => {
  cfg.phone = !!on;
  pairing.setEnabled(cfg.phone);
  saveConfig(cfg);
  await rebind();
  return phoneState();
});
// New token: every paired phone (and any browser tab) must pair again.
ipcMain.handle('phone:revoke', async () => {
  cfg.token = newToken();
  saveConfig(cfg);
  const { response } = await dialog.showMessageBox(phoneWindow, {
    type: 'info',
    message: '연결된 휴대폰을 모두 끊었어요',
    detail: '휴대폰에서 다시 쓰려면 새 코드로 연결해 주세요. 앱을 다시 시작해요.',
    buttons: ['다시 시작'],
  });
  if (response === 0) {
    app.relaunch();
    app.exit(0);
  }
});

function buildMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: `${app.name} 정보` },
        { type: 'separator' },
        { label: '휴대폰 연결…', accelerator: 'Cmd+Shift+P', click: openPhoneWindow },
        { label: '브라우저에서 열기', click: () => shell.openExternal(entryUrl()) },
        { label: '데이터 폴더 열기', click: () => shell.openPath(path.join(app.getPath('userData'), 'data')) },
        { type: 'separator' },
        { role: 'hide', label: `${app.name} 가리기` },
        { role: 'hideOthers', label: '기타 가리기' },
        { role: 'unhide', label: '모두 보기' },
        { type: 'separator' },
        { role: 'quit', label: `${app.name} 종료` },
      ],
    },
    {
      label: '편집',
      submenu: [
        { role: 'undo', label: '실행 취소' },
        { role: 'redo', label: '실행 복귀' },
        { type: 'separator' },
        { role: 'cut', label: '오려두기' },
        { role: 'copy', label: '복사하기' },
        { role: 'paste', label: '붙여넣기' },
        { role: 'selectAll', label: '전체 선택' },
      ],
    },
    {
      label: '보기',
      submenu: [
        { role: 'reload', label: '새로 고침' },
        { role: 'toggleDevTools', label: '개발자 도구' },
        { type: 'separator' },
        { role: 'resetZoom', label: '실제 크기' },
        { role: 'zoomIn', label: '확대' },
        { role: 'zoomOut', label: '축소' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '전체 화면' },
      ],
    },
    { role: 'windowMenu', label: '윈도우' },
    {
      role: 'help',
      label: '도움말',
      submenu: [
        { label: '홈페이지', click: () => shell.openExternal('https://llm-control-center.github.io/service-release/') },
        { label: '문제 신고', click: () => shell.openExternal('https://github.com/LLM-control-center/service-release/issues') },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  cfg = loadConfig();
  if (!cfg.token) {
    cfg.token = newToken();
    cfg.phone = false;
    saveConfig(cfg);
  }
  pairing.setEnabled(!!cfg.phone);
  await fixPath();
  try {
    await startServer();
  } catch (err) {
    dialog.showErrorBox('앱을 시작하지 못했어요', String(err?.stack || err));
    app.exit(1);
    return;
  }
  buildMenu();
  createMainWindow();
  app.on('activate', () => {
    if (!mainWindow) createMainWindow();
  });
});

// Closing the last window quits (the server lives inside the app).
app.on('window-all-closed', () => app.quit());
