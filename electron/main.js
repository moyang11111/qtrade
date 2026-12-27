'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog, nativeTheme, ipcMain } = require('electron');
const {
  assertRuntimeResources,
  findPython,
  resolveDataDirectory,
  resolveDesktopEnv,
  resolveFactorLibraryFile,
  resolveRuntimePaths,
  startBackend,
} = require('./runtime');

let mainWindow = null;
let backend = null;
const startup = new AbortController();
const { analyze } = require('./ai');

ipcMain.handle('studio:analyze', async (event, config, summary) => {
  if (!backend || event.sender !== mainWindow?.webContents ||
      event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== backend.url + '/') {
    return { error: '请在 QTrade 工作台内使用模型' };
  }
  return analyze(config, summary);
});

let backendStartupPromise = null;
let shutdownPromise = null;
let quitting = false;

// Optional isolated profile for side-by-side desktop validation. Normal launches are unchanged.
const isolatedProfile = process.env.QTRADE_ELECTRON_PROFILE_DIR;
if (isolatedProfile) {
  if (!path.isAbsolute(isolatedProfile)) {
    throw new Error('QTRADE_ELECTRON_PROFILE_DIR must be an absolute path.');
  }
  fs.mkdirSync(isolatedProfile, { recursive: true });
  app.setPath('userData', isolatedProfile);
}

const themes = {
  light: { backgroundColor: '#FFFFFF', symbolColor: '#222833' },
  dark: { backgroundColor: '#101015', symbolColor: '#F3F1FA' },
};
const preference = path.join(app.getPath('userData'), 'studio-theme.txt');
let theme = 'light';
try {
  if (fs.readFileSync(preference, 'utf8').trim() === 'dark') theme = 'dark';
} catch (err) {
  if (err.code !== 'ENOENT') console.warn('Cannot read theme preference');
}
nativeTheme.themeSource = theme;

function overlay() {
  const { backgroundColor, symbolColor } = themes[theme];
  return { color: backgroundColor, symbolColor, height: 34 };
}

ipcMain.handle('studio:theme', (event, value) => {
  if (!backend || event.sender !== mainWindow?.webContents ||
      event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== backend.url + '/' ||
      (value !== 'light' && value !== 'dark')) return false;
  theme = value;
  nativeTheme.themeSource = theme;
  mainWindow.setBackgroundColor(themes[theme].backgroundColor);
  if (process.platform === 'win32') mainWindow.setTitleBarOverlay(overlay());
  try {
    fs.writeFileSync(preference, theme, 'utf8');
    return true;
  } catch {
    return false;
  }
});

const primary = app.requestSingleInstanceLock();
if (!primary) app.exit(0);

app.on('second-instance', () => {
  if (quitting || !mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

function requestedPort(env) {
  const raw = typeof env.QTRADE_ELECTRON_PORT === 'string'
    ? env.QTRADE_ELECTRON_PORT.trim()
    : '';
  if (!raw) return 0;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('QTRADE_ELECTRON_PORT must be an integer from 1 to 65535.');
  }
  return port;
}

function createWindow(paths) {
  const icon = fs.existsSync(paths.iconFile) ? paths.iconFile : undefined;
  const window = new BrowserWindow({
    show: false,
    ...(process.platform === 'win32' ? {
      titleBarStyle: 'hidden',
      titleBarOverlay: overlay(),
    } : {}),
    width: 1440,
    height: 920,
    minWidth: 760,
    minHeight: 650,
    title: 'QTrade',
    ...(icon ? { icon } : {}),
    backgroundColor: themes[theme].backgroundColor,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  window.setMenuBarVisibility(false);
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });
  mainWindow = window;
  return window;
}

async function loadWorkspace(window) {
  await window.loadURL(backend.url, {
    extraHeaders: 'pragma: no-cache\ncache-control: no-cache',
  });
  if (!window.isDestroyed() && !window.isVisible() && !window.isMinimized()) window.show();
}

async function stopBackend() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    let pendingBackend = null;
    if (backendStartupPromise) {
      try {
        pendingBackend = await backendStartupPromise;
      } catch {
        // startBackend performs its own cleanup when startup fails.
      }
    }
    const running = backend || pendingBackend;
    backend = null;
    if (running) {
      await running.stop();
    }
  })();
  return shutdownPromise;
}

function conciseStartupMessage(error) {
  const raw = error && error.message ? error.message : String(error || 'Unknown startup error');
  const firstLine = raw.split(/\r?\n/, 1)[0].trim() || 'Unknown startup error';
  return `${firstLine.slice(0, 240)}\n\n` +
    'Check Python 3.10+ and project dependencies, or set QTRADE_PYTHON ' +
    'to the executable path.';
}

async function bootstrap() {
  if (quitting) return;
  const packaged = app.isPackaged;
  const paths = resolveRuntimePaths({
    packaged,
    resourcesPath: process.resourcesPath,
  });
  assertRuntimeResources(paths);

  const window = createWindow(paths);
  await window.loadFile(path.join(__dirname, 'startup.html'));
  if (quitting || window.isDestroyed()) return;
  window.show();

  const env = packaged && process.platform === 'win32'
    ? resolveDesktopEnv(process.execPath, process.env)
    : process.env;
  const userDataPath = app.getPath('userData');
  const dataDir = resolveDataDirectory({
    env,
    userDataPath,
    packaged,
    paths,
  });
  fs.mkdirSync(dataDir, { recursive: true });

  const { signal } = startup;
  const python = await findPython({ env, signal });
  if (quitting) return;
  const startupPromise = startBackend({
    paths,
    python,
    env,
    signal,
    cwd: userDataPath,
    dataDir,
    factorLibraryFile: resolveFactorLibraryFile(userDataPath),
    stateDir: path.join(userDataPath, 'state'),
    userDataDir: userDataPath,
    csvOnly: process.env.QTRADE_ELECTRON_CSV_ONLY === '1',
    preferredPort: requestedPort(process.env),
  });
  backendStartupPromise = startupPromise;
  let startedBackend;
  try {
    startedBackend = await startupPromise;
  } finally {
    if (backendStartupPromise === startupPromise) backendStartupPromise = null;
  }
  if (quitting) {
    await startedBackend.stop();
    return;
  }
  backend = startedBackend;
  console.log(`[electron] QTrade backend ready at ${backend.url}`);
  if (!window.isDestroyed()) await loadWorkspace(window);
}

if (primary) app.whenReady().then(bootstrap).catch(async (error) => {
  if (quitting) return;
  console.error('[electron] startup failed:', error && error.stack ? error.stack : error);
  try {
    dialog.showErrorBox('QTrade 启动失败', conciseStartupMessage(error));
  } catch (dialogError) {
    console.error('[electron] failed to show startup error dialog:', dialogError);
  }
  await stopBackend();
  app.exit(1);
});

app.on('before-quit', (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  startup.abort();
  stopBackend()
    .catch((error) => console.error(`[electron] backend cleanup failed: ${error.message}`))
    .finally(() => app.quit());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (mainWindow === null && backend) {
    const paths = resolveRuntimePaths({ packaged: app.isPackaged });
    loadWorkspace(createWindow(paths)).catch(console.error);
  }
});
