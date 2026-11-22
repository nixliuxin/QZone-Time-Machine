/**
 * Local state on disk: app settings, the saved QZone session (in the app's
 * user-data folder, never in the install folder), and the list of backups in
 * the save location.
 */
import { app } from 'electron';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync, mkdirSync } from 'node:fs';
import type { AccountInfo, PreviousRun, Settings } from '../shared/app-state';
import { S } from '../shared/i18n/zh-CN';

/** QZone p_skey lasts roughly a day; the engine treats sessions older than 20h as expired. */
const SESSION_MAX_AGE_MS = 20 * 60 * 60 * 1000;

export const sessionDir = () => join(app.getPath('userData'), 'session');
export const logsDir = () => join(app.getPath('userData'), 'logs');
const settingsFile = () => join(app.getPath('userData'), 'settings.json');

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

interface StoredSettings extends Partial<Settings> {
  nicknames?: Record<string, string>;
  /** Archives added with "open other archive" (outside the save location), by path. */
  externals?: string[];
}

export function defaultSaveDir(): string {
  return join(app.getPath('documents'), S.appName);
}

export function loadSettings(): Settings {
  const s = readJson<StoredSettings>(settingsFile()) || {};
  return {
    saveDir: s.saveDir || defaultSaveDir(),
    downloadMedia: s.downloadMedia !== false,
  };
}

function writeStored(patch: Partial<StoredSettings>): void {
  const cur = readJson<StoredSettings>(settingsFile()) || {};
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(settingsFile(), JSON.stringify({ ...cur, ...patch }, null, 2), 'utf8');
}

export function saveSettings(s: Settings): void {
  writeStored({ saveDir: s.saveDir, downloadMedia: s.downloadMedia });
}

export function loadExternals(): string[] {
  return readJson<StoredSettings>(settingsFile())?.externals || [];
}

export function saveExternals(list: string[]): void {
  writeStored({ externals: [...new Set(list)] });
}

export function rememberNickname(uin: number, nickname: string): void {
  if (!nickname) return;
  const cur = readJson<StoredSettings>(settingsFile())?.nicknames || {};
  writeStored({ nicknames: { ...cur, [String(uin)]: nickname } });
}

/** Read the saved session; never touches the network. */
export function readAccount(): AccountInfo {
  const dir = sessionDir();
  const auth = readJson<{ uin?: number }>(join(dir, 'auth.json'));
  if (!auth?.uin || !existsSync(join(dir, 'cookies.json'))) return { status: 'none' };
  const meta = readJson<{ createdAtMs?: number; createdAt?: string }>(join(dir, 'session_meta.json'));
  const created = meta?.createdAtMs || (meta?.createdAt ? Date.parse(meta.createdAt) : 0);
  const nickname = readJson<StoredSettings>(settingsFile())?.nicknames?.[String(auth.uin)] || '';
  const expired = !created || Date.now() - created > SESSION_MAX_AGE_MS;
  return { status: expired ? 'expired' : 'valid', uin: auth.uin, nickname };
}

export function clearSession(): void {
  rmSync(sessionDir(), { recursive: true, force: true });
}

/**
 * Folder name to use for this account. Reuse an existing <uin>_* folder so a
 * resumed backup lands where its checkpoint points, even if the nickname changed.
 */
export function folderNameFor(saveDir: string, uin: number, nickname: string): string {
  const prefix = `${uin}_`;
  let best: { name: string; mtime: number } | null = null;
  try {
    for (const name of readdirSync(saveDir)) {
      if (!name.startsWith(prefix)) continue;
      const full = join(saveDir, name);
      try {
        if (!statSync(full).isDirectory() || !existsSync(join(full, 'data'))) continue;
        const mtime = statSync(join(full, 'data')).mtimeMs;
        if (!best || mtime > best.mtime) best = { name, mtime };
      } catch { /* skip unreadable entries */ }
    }
  } catch { /* save dir missing */ }
  if (best) return best.name.slice(prefix.length);
  return nickname || String(uin);
}

/** Checkpoint of an archive: inside the archive folder, else the legacy library-level file. */
export function readCheckpoint<T>(root: string, folder: string, uin: number): T | null {
  return readJson<T>(join(root, folder, '.progress', `${uin}.json`))
    || readJson<T>(join(root, '.progress', `${uin}.json`));
}

export function previousRun(saveDir: string, uin: number | undefined): PreviousRun {
  if (!uin) return 'none';
  const name = folderNameFor(saveDir, uin, '');
  if (name === String(uin) && !existsSync(join(saveDir, `${uin}_${uin}`))) return 'none';
  const p = readCheckpoint<{ overall?: string; modules?: Record<string, { status?: string }> }>(saveDir, `${uin}_${name}`, uin);
  if (!p) return 'none';
  if (p.overall === 'done') return 'complete';
  const started = Object.values(p.modules || {}).some((m) => m && m.status && m.status !== 'pending');
  return started ? 'incomplete' : 'none';
}
