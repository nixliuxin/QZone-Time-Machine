import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, powerSaveBlocker, shell } from 'electron';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { S } from '../shared/i18n/zh-CN';
import type { AppState, ApiCall, ArchiveEntry } from '../shared/app-state';
import { cancelLogin, clearLoginPartition, layoutLoginView, runLogin } from './login';
import {
  clearSession, folderNameFor, loadExternals, loadSettings, logsDir, previousRun, readAccount,
  rememberNickname, saveExternals, saveSettings, sessionDir,
} from './store';
import { BackupRunner, viewerDist, workerCall } from './runner';
import { browseHome, browseInfo, browseUrl, closeBrowse, layoutBrowseView, openBrowse } from './browse';
import { archivePath, listArchives, stopLibraryServer, withSizes } from './library';
import { mockState } from './mock';

const REPO_URL = 'https://github.com/nixliuxin/QZone-Time-Machine';

/**
 * `--smoke-test=<dir>` (also in packaged builds): hidden window, throwaway data
 * folder inside <dir>; checks the first screen renders and the backup engine
 * loads (no network), writes <dir>/smoke.json + first-screen.png, then exits.
 */
const smokeArg = process.argv.find((a) => a.startsWith('--smoke-test='));
const SMOKE_DIR = smokeArg ? resolve(smokeArg.slice('--smoke-test='.length)) : '';

// Stable data folder in dev and packaged builds (login + settings + logs only).
// QZTM_USER_DATA (development only) points tests at a throwaway folder.
app.setPath('userData', SMOKE_DIR ? join(SMOKE_DIR, 'userData')
  : (!app.isPackaged && process.env.QZTM_USER_DATA) || join(app.getPath('appData'), 'QZone-Time-Machine'));
if (process.platform === 'win32') app.setAppUserModelId('io.github.nixliuxin.qzonetimemachine');

// Development-only test hooks (ignored in packaged builds).
const DEV = !app.isPackaged;
const MOCK = DEV ? process.env.QZTM_MOCK || '' : '';
const SHOT = DEV ? process.env.QZTM_SHOT || '' : '';
const THEME = DEV ? process.env.QZTM_THEME || '' : '';
/** "view:<id>" opens that archive in the viewer on start (for screenshots). */
const AUTO = DEV ? process.env.QZTM_AUTO || '' : '';
/** Test runs never show a window, take focus, or appear in the taskbar. */
const HIDDEN = !!(SHOT || AUTO || SMOKE_DIR);
if (THEME === 'light' || THEME === 'dark') nativeTheme.themeSource = THEME;
if (HIDDEN) setTimeout(() => app.exit(3), 90000).unref(); // never linger

const DEV_ICON = join(__dirname, '..', '..', 'build', 'icon.png'); // packaged builds use the exe icon

let win: BrowserWindow | null = null;
let loggingIn = false;
let loginError = '';
let settings = loadSettings();
let mock: AppState | null = null;
let blockerId = -1;
/** Set when QZone rejected the saved login. */
let sessionRejected = false;
let browseNotFound = false;
let archives: ArchiveEntry[] = [];
let runArchiveId = '';

const runner = new BackupRunner(() => {
  updatePowerBlock();
  if (runner.run.phase === 'finished') onRunFinished();
  pushState();
});

function account() {
  const acc = readAccount();
  if (acc.status === 'valid' && sessionRejected) acc.status = 'expired';
  if (acc.status !== 'none' && !acc.nickname && runner.run.nickname) acc.nickname = runner.run.nickname;
  return acc;
}

function state(): AppState {
  if (mock) return { ...mock, browse: { ...browseInfo(), notFound: browseNotFound } };
  const acc = account();
  return {
    account: acc,
    loggingIn,
    loginError,
    settings,
    run: runner.run,
    runArchiveId,
    archives,
    browse: { ...browseInfo(), notFound: browseNotFound },
    previous: previousRun(settings.saveDir, acc.uin),
    version: app.getVersion(),
  };
}

let pushTimer: NodeJS.Timeout | null = null;
let lastPush = 0;
/** Push state to the renderer, at most ~5 times a second. */
function pushState(): void {
  if (!win || win.isDestroyed() || pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    lastPush = Date.now();
    if (win && !win.isDestroyed()) win.webContents.send('state', state());
  }, Math.max(0, 200 - (Date.now() - lastPush)));
}

let refreshing: Promise<void> | null = null;
/** Re-scan the archive list (counts first, then sizes). */
function refreshArchives(): Promise<void> {
  if (mock) return Promise.resolve();
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const acc = account();
      const runningUin = runner.active ? acc.uin ?? null : null;
      const list = await listArchives(settings.saveDir, loadExternals(), { account: acc, runningUin });
      archives = list;
      pushState();
      archives = await withSizes(settings.saveDir, list);
      pushState();
    } catch (e) {
      console.warn('archive scan failed', e);
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

function updatePowerBlock(): void {
  const want = runner.active;
  if (want && blockerId < 0) blockerId = powerSaveBlocker.start('prevent-app-suspension');
  if (!want && blockerId >= 0) { powerSaveBlocker.stop(blockerId); blockerId = -1; }
}

let finishedHandled = 0;
function onRunFinished(): void {
  if (finishedHandled === runner.run.endedAt) return;
  finishedHandled = runner.run.endedAt;
  const acc = readAccount();
  if (acc.uin && runner.run.nickname) rememberNickname(acc.uin, runner.run.nickname);
  if (runner.run.outcome?.kind === 'auth') sessionRejected = true;
  if (runner.run.outcome?.userDir) runArchiveId = basename(runner.run.outcome.userDir);
  if (win && !win.isFocused() && !HIDDEN) win.flashFrame(true);
  void refreshArchives();
}

/** Refresh the nickname (and catch an expired login) with one light request. */
async function refreshProfile(): Promise<void> {
  const acc = readAccount();
  if (acc.status !== 'valid' || MOCK || HIDDEN) return;
  try {
    const r = await workerCall<{ ok: boolean; nickname?: string; reason?: string }>(
      { cmd: 'profile', dataDir: sessionDir() }, 'profile', 30000);
    if (r.ok && r.nickname && acc.uin) rememberNickname(acc.uin, r.nickname);
    sessionRejected = !r.ok && r.reason === 'auth';
  } catch (e) {
    console.warn('profile refresh failed', e);
  }
  void refreshArchives();
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 860,
    height: 720,
    minWidth: 640,
    minHeight: 560,
    title: S.appName,
    show: false,
    skipTaskbar: HIDDEN,
    focusable: !HIDDEN,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0f0f0e' : '#f7f7f6',
    ...(existsSync(DEV_ICON) ? { icon: DEV_ICON } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      // Hidden test runs render offscreen so capturePage works without a visible window.
      offscreen: HIDDEN,
    },
  });
  win.setMenu(null);
  win.on('resize', () => { if (win) { layoutLoginView(win); layoutBrowseView(win); } });
  win.on('focus', () => { win?.flashFrame(false); void refreshArchives(); });
  win.once('ready-to-show', () => { if (!HIDDEN) win?.show(); });
  if (HIDDEN) {
    win.webContents.once('did-finish-load', () => {
      void (async () => {
        try {
          if (AUTO.startsWith('view:')) await browse(settings.saveDir, AUTO.slice(5));
          await new Promise((r) => setTimeout(r, AUTO ? 3000 : 1500));
          if (SMOKE_DIR) await smokeTest();
          else if (SHOT) await capture(SHOT);
        } catch (e) {
          console.error('test capture failed', e);
        }
        app.exit(0);
      })();
    });
  }
  win.on('close', (e) => {
    if (!runner.active || !win || HIDDEN) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      title: S.quitTitle,
      message: S.quitTitle,
      detail: S.quitMessage,
      buttons: [S.quitCancel, S.quitConfirm],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 0) e.preventDefault();
  });
  // Never navigate the app window anywhere else.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(join(__dirname, '../renderer/index.html'), DEV && process.env.QZTM_VIEW ? { query: { view: process.env.QZTM_VIEW } } : {});
}

/** Capture the window (app bar + embedded viewer, which is a separate webContents). */
async function capture(file: string): Promise<void> {
  if (!win) return;
  let img = await win.webContents.capturePage();
  const view = win.contentView.children.find((c) => 'webContents' in c) as Electron.WebContentsView | undefined;
  if (view) {
    const sub = await view.webContents.capturePage();
    const a = img.getSize();
    const b = sub.getSize();
    if (b.width > 0 && b.height > 0) {
      // Place the view at its own bounds (device pixels), below the app bar.
      const scale = a.width / Math.max(1, win.getContentSize()[0]);
      const top = Math.round(view.getBounds().y * scale);
      const bmp = Buffer.from(img.toBitmap());
      const src = sub.toBitmap();
      const rowA = a.width * 4;
      const rowB = b.width * 4;
      for (let y = 0; y < b.height && top + y < a.height; y++) {
        src.copy(bmp, (top + y) * rowA, y * rowB, y * rowB + Math.min(rowA, rowB));
      }
      img = nativeImage.createFromBitmap(bmp, { width: a.width, height: a.height });
    }
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, img.toPNG());
}

async function smokeTest(): Promise<void> {
  const out: Record<string, unknown> = { packaged: app.isPackaged, version: app.getVersion() };
  try {
    out.title = win?.getTitle();
    out.rendererText = await win?.webContents.executeJavaScript('document.body.innerText');
    await capture(join(SMOKE_DIR, 'first-screen.png'));
    out.engine = await workerCall({ cmd: 'selftest', viewerDist: viewerDist() }, 'selftest', 30000);
  } catch (e: any) {
    out.error = String(e?.stack || e);
  }
  writeFileSync(join(SMOKE_DIR, 'smoke.json'), JSON.stringify(out, null, 2), 'utf8');
}

/** View one archive (library or external) in the app. */
async function viewArchive(id: string): Promise<void> {
  if (id.startsWith('ext:')) {
    const p = id.slice(4);
    if (extname(p).toLowerCase() === '.zip') return browse(p, null);
    return browse(dirname(p), basename(p));
  }
  const a = archives.find((x) => x.id === id);
  if (a?.kind === 'zip') return browse(join(settings.saveDir, `${id}.zip`), null);
  return browse(settings.saveDir, id);
}

/** Open archives under `target` in the in-app viewer; `id` opens one directly. */
async function browse(target: string, id: string | null): Promise<void> {
  if (!win) return;
  browseNotFound = false;
  const ok = await openBrowse(win, target, id, pushState, HIDDEN).catch((e) => {
    console.warn('browse failed', e);
    return false;
  });
  if (!ok) {
    closeBrowse(win);
    browseNotFound = true;
  }
  pushState();
}

async function pickArchive(kind: 'folder' | 'zip'): Promise<string | null> {
  if (!win) return null;
  const r = kind === 'zip'
    ? await dialog.showOpenDialog(win, {
      title: S.openOtherZip, properties: ['openFile'],
      filters: [{ name: S.openOtherZipFilter, extensions: ['zip'] }],
    })
    : await dialog.showOpenDialog(win, { title: S.openOtherFolder, properties: ['openDirectory'] });
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
}

/** One archive (folder with index.html or data/, or a .zip) rather than a folder of archives. */
function isSingleArchive(p: string): boolean {
  try {
    const st = statSync(p);
    if (st.isFile()) return extname(p).toLowerCase() === '.zip';
    return existsSync(join(p, 'index.html')) || existsSync(join(p, 'data'));
  } catch {
    return false;
  }
}

function chooseKind(then: (kind: 'folder' | 'zip') => void): void {
  if (!win) return;
  Menu.buildFromTemplate([
    { label: S.openOtherFolder, click: () => then('folder') },
    { label: S.openOtherZip, click: () => then('zip') },
  ]).popup({ window: win });
}

/**
 * "Open other archive": a single archive is remembered by path and listed on the home screen,
 * then opened; a folder holding several archives is just browsed.
 */
async function openOther(kind: 'folder' | 'zip'): Promise<void> {
  const picked = await pickArchive(kind);
  if (!picked) return;
  const inLibrary = resolve(dirname(picked)) === resolve(settings.saveDir);
  if (isSingleArchive(picked)) {
    if (!inLibrary) saveExternals([...loadExternals(), picked]);
    await refreshArchives();
    if (statSync(picked).isFile()) await browse(picked, null);
    else if (existsSync(join(picked, 'index.html'))) await browse(dirname(picked), basename(picked));
  } else {
    await browse(picked, null);
  }
}

/** Point a remembered archive whose path is gone at its new location. */
async function relocate(id: string, kind: 'folder' | 'zip'): Promise<void> {
  const a = archives.find((x) => x.id === id);
  if (!a || a.location !== 'external' || !a.path) return;
  const picked = await pickArchive(kind);
  if (!picked || !isSingleArchive(picked)) return;
  saveExternals(loadExternals().map((p) => (p === a.path ? picked : p)));
  await refreshArchives();
}

/**
 * Start a backup job. `incremental` is for finished archives: rescan the lists
 * and add only what was posted since; unfinished archives resume instead.
 */
function startBackup(folderName?: string, outputRoot?: string, incremental?: boolean): void {
  if (mock || runner.active) return;
  const acc = account();
  if (acc.status !== 'valid' || !acc.uin) { pushState(); return; }
  try { mkdirSync(settings.saveDir, { recursive: true }); } catch (e) { console.warn('cannot create save dir', e); }
  const name = folderName || folderNameFor(settings.saveDir, acc.uin, acc.nickname || '');
  const inc = incremental ?? (!outputRoot && previousRun(settings.saveDir, acc.uin) === 'complete');
  const output = outputRoot || settings.saveDir;
  runArchiveId = outputRoot ? `ext:${join(output, `${acc.uin}_${name}`)}` : `${acc.uin}_${name}`;
  runner.start({
    uin: acc.uin,
    dataDir: sessionDir(),
    output,
    name,
    download: settings.downloadMedia,
    incremental: inc,
  }, logsDir());
  void refreshArchives();
}

async function removeArchive(id: string): Promise<void> {
  if (!win) return;
  const a = archives.find((x) => x.id === id);
  if (!a || a.status === 'running' || a.status === 'missing') return;
  const p = archivePath(settings.saveDir, a);
  if (!existsSync(p)) return;
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    title: S.removeTitle,
    message: S.removeMessage(a.nickname),
    detail: S.removeDetail,
    buttons: [S.removeCancel, S.removeConfirm],
    defaultId: 0,
    cancelId: 0,
  });
  if (r.response !== 1) return;
  stopLibraryServer(); // release open .zip handles before moving the file
  try {
    await shell.trashItem(p);
    // A legacy library-level checkpoint would make a new backup skip everything.
    const prog = a.uin ? join(dirname(p), '.progress', `${a.uin}.json`) : '';
    const otherFolder = archives.some((x) => x.id !== id && x.kind === 'dir' && x.uin === a.uin);
    if (a.kind === 'dir' && prog && existsSync(prog) && !otherFolder) await shell.trashItem(prog);
    if (a.location === 'external') saveExternals(loadExternals().filter((x) => x !== a.path));
  } catch (e) {
    console.warn('move to recycle bin failed', e);
  }
  await refreshArchives();
}

const handlers: Record<ApiCall, (arg?: any) => Promise<unknown> | unknown> = {
  login: async () => {
    if (!win || loggingIn || runner.active) return;
    loggingIn = true;
    loginError = '';
    pushState();
    const r = await runLogin(win, sessionDir());
    loggingIn = false;
    if (r.ok) {
      sessionRejected = false;
      if (runner.run.phase === 'finished') runner.dismiss();
      void refreshProfile();
    } else {
      loginError = r.error === 'cancelled' ? '' : r.error;
      if (r.error === 'unknown') console.warn('login failed', r.detail);
    }
    pushState();
  },
  cancelLogin: () => cancelLogin(),
  logout: async () => {
    if (runner.active) return;
    clearSession();
    sessionRejected = false;
    await clearLoginPartition();
    void refreshArchives();
  },
  chooseDir: async () => {
    if (!win || runner.active) return;
    const r = await dialog.showOpenDialog(win, {
      title: S.chooseFolderTitle,
      defaultPath: settings.saveDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (!r.canceled && r.filePaths[0]) {
      settings = { ...settings, saveDir: r.filePaths[0] };
      saveSettings(settings);
      void refreshArchives();
    }
  },
  setDownload: (on: boolean) => {
    settings = { ...settings, downloadMedia: !!on };
    saveSettings(settings);
    pushState();
  },
  start: () => startBackup(),
  update: (id: string) => {
    const a = archives.find((x) => x.id === id);
    if (!a || a.updateBlocked || !a.uin || a.status === 'missing') return;
    const p = archivePath(settings.saveDir, a);
    const folder = basename(p);
    startBackup(folder.slice(String(a.uin).length + 1), a.location === 'external' ? dirname(p) : undefined, a.status === 'complete');
  },
  stop: () => runner.stop(),
  dismiss: () => { if (!mock) runner.dismiss(); },
  view: (id: string) => viewArchive(String(id)),
  viewRun: () => { if (runArchiveId) return viewArchive(runArchiveId); },
  reveal: (id: string) => {
    const a = archives.find((x) => x.id === id);
    const p = a ? archivePath(settings.saveDir, a) : '';
    if (p && existsSync(p)) shell.showItemInFolder(p);
  },
  remove: (id: string) => removeArchive(String(id)),
  openOther: () => chooseKind((k) => void openOther(k)),
  relocate: (id: string) => chooseKind((k) => void relocate(String(id), k)),
  forget: async (id: string) => {
    const a = archives.find((x) => x.id === id);
    if (!a || a.location !== 'external') return;
    saveExternals(loadExternals().filter((x) => x !== a.path));
    await refreshArchives();
  },
  browseHome: () => browseHome(),
  browseClose: () => {
    if (win) closeBrowse(win);
    browseNotFound = false;
    pushState();
  },
  browseExternal: async () => {
    const url = browseUrl();
    if (/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) await shell.openExternal(url);
  },
  openLog: async () => {
    if (runner.logFile && existsSync(runner.logFile)) shell.showItemInFolder(runner.logFile);
    else if (existsSync(logsDir())) await shell.openPath(logsDir());
  },
  refresh: () => refreshArchives(),
  openRepo: () => shell.openExternal(REPO_URL),
};

ipcMain.handle('state:get', () => state());
ipcMain.handle('api', async (_e, call: ApiCall, arg?: unknown) => {
  const fn = handlers[call];
  if (fn) await fn(arg);
});

if (HIDDEN) {
  app.whenReady().then(() => {
    if (MOCK) mock = mockState(MOCK, app.getVersion());
    createWindow();
    void refreshArchives();
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => {
    if (MOCK) mock = mockState(MOCK, app.getVersion());
    createWindow();
    void refreshProfile();
  });
  app.on('before-quit', async (e) => {
    if (!runner.active) return;
    e.preventDefault();
    await runner.stopAndWait();
    app.exit(0);
  });
  app.on('window-all-closed', () => {
    stopLibraryServer();
    if (process.platform !== 'darwin' || !runner.active) app.quit();
  });
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}
