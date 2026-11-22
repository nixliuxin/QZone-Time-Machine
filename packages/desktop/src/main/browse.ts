/**
 * In-app browsing of backups. Reuses the zero-install launcher's local HTTP
 * server (packages/launcher/src/server.ts): it lists every backup in a folder
 * (unpacked <uin>_<name>/ folders and packed .zip files, with avatar, nickname
 * and counts) and serves each one's offline viewer, streaming zip entries with
 * HTTP Range. The pages are shown in a view inside the app window.
 */
import { BrowserWindow, shell, WebContentsView } from 'electron';
import { createArchiveServer, listenLocal, type ArchiveServer } from '../../../launcher/src/server';
import { LOGIN_TOPBAR } from './login';

let archive: ArchiveServer | null = null;
let base = '';
let view: WebContentsView | null = null;

export interface BrowseInfo {
  active: boolean;
  /** True while showing the list of all backups (not a single viewer). */
  atHome: boolean;
  /** The root has more than one backup, so a list page exists. */
  hasHome: boolean;
}

let info: BrowseInfo = { active: false, atHome: false, hasHome: false };
export const browseInfo = () => info;

export function layoutBrowseView(win: BrowserWindow): void {
  if (!view) return;
  const [w, h] = win.getContentSize();
  view.setBounds({ x: 0, y: LOGIN_TOPBAR, width: w, height: Math.max(0, h - LOGIN_TOPBAR) });
}

async function serve(target: string): Promise<ArchiveServer> {
  archive?.close();
  archive = createArchiveServer(target);
  const port = await listenLocal(archive.server, 0);
  base = `http://127.0.0.1:${port}`;
  return archive;
}

function isLocal(url: string): boolean {
  return !!base && url.startsWith(`${base}/`);
}

/**
 * Show backups found under `target` (a folder of backups, or one .zip). With
 * `userId`, open that backup's viewer directly. Returns false if nothing found.
 */
export async function openBrowse(
  win: BrowserWindow, target: string, userId: string | null, onChange: () => void, offscreen = false,
): Promise<boolean> {
  const a = await serve(target);
  if (a.userCount === 0) return false;
  const id = userId || a.singleId;
  if (!view) {
    view = new WebContentsView({ webPreferences: { partition: 'qztm-browse', sandbox: true, contextIsolation: true, offscreen } });
    const wc = view.webContents;
    // External links (e.g. "open on QZone") go to the default browser, never into the app.
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url) && !isLocal(url)) void shell.openExternal(url);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, url) => {
      if (!isLocal(url)) {
        e.preventDefault();
        if (/^https?:/i.test(url)) void shell.openExternal(url);
      }
    });
    wc.on('did-navigate', (_e, url) => {
      const path = url.slice(base.length);
      info = { ...info, atHome: path === '/' || path === '/index.html' };
      onChange();
    });
    win.contentView.addChildView(view);
  }
  layoutBrowseView(win);
  info = { active: true, atHome: !id, hasHome: a.userCount > 1 || !a.singleId };
  onChange();
  await view.webContents.loadURL(id ? `${base}/u/${encodeURIComponent(id)}/` : `${base}/`);
  return true;
}

export function browseHome(): void {
  if (view && base) void view.webContents.loadURL(`${base}/`);
}

/** The page currently shown, for "open in browser". */
export function browseUrl(): string {
  return view ? view.webContents.getURL() : '';
}

export function closeBrowse(win: BrowserWindow): void {
  if (view) {
    try { win.contentView.removeChildView(view); } catch { /* window already gone */ }
    try { view.webContents.close(); } catch { /* already closed */ }
    view = null;
  }
  archive?.close();
  archive = null;
  base = '';
  info = { active: false, atHome: false, hasHome: false };
}
