/**
 * Home screen list: every archive in the save location — unpacked <uin>_<name>/ folders
 * (finished or not) and packed .zip files — plus archives the user added with
 * "Open other archive" (remembered by path). Built by scanning; nothing about individual
 * library archives is stored in app data, so a moved library just works once
 * Settings > save location points at it. Avatars and counts of finished archives come from
 * the launcher's local server (same as its home page).
 */
import { get } from 'node:http';
import { join, extname, basename, dirname } from 'node:path';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createArchiveServer, listenLocal, type ArchiveServer, type UserMeta } from '../../../launcher/src/server';
import { ZipSource } from '../../../launcher/src/source';
import type { AccountInfo, ArchiveEntry } from '../shared/app-state';
import { readCheckpoint } from './store';

let server: ArchiveServer | null = null;
let base = '';

function readJson<T>(file: string): T | null {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return null; }
}

function fetchJson<T>(url: string): Promise<T | null> {
  return new Promise((resolve) => {
    get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T); } catch { resolve(null); }
      });
    }).on('error', () => resolve(null));
  });
}

/** (Re)start the launcher server over the save location and read its manifest. */
async function launcherManifest(saveDir: string): Promise<UserMeta[]> {
  stopLibraryServer();
  if (!existsSync(saveDir)) return [];
  server = createArchiveServer(saveDir);
  const port = await listenLocal(server.server, 0);
  base = `http://127.0.0.1:${port}`;
  return (await fetchJson<UserMeta[]>(`${base}/api/users`)) || [];
}

export function stopLibraryServer(): void {
  server?.close();
  server = null;
  base = '';
}

const sizeCache = new Map<string, { key: number; size: number }>();

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) { try { total += (await stat(p)).size; } catch { /* vanished */ } }
    }
  }
  return total;
}

/** Size on disk, cached in memory per path until its modification time changes. */
async function sizeOf(path: string, isDir: boolean): Promise<number> {
  const st = statSync(path);
  const key = isDir ? statSync(existsSync(join(path, 'data')) ? join(path, 'data') : path).mtimeMs : st.mtimeMs;
  const hit = sizeCache.get(path);
  if (hit && hit.key === key) return hit.size;
  const size = isDir ? await dirSize(path) : st.size;
  sizeCache.set(path, { key, size });
  return size;
}

const COUNT_KEYS = ['messages', 'blogs', 'photos', 'boards', 'videos', 'friends', 'shares', 'diaries'];

function countsFromUserJson(j: Record<string, unknown> | null): Record<string, number> {
  const out: Record<string, number> = {};
  if (!j) return out;
  for (const k of COUNT_KEYS) {
    const v = j[`${k}_count`] ?? j[k];
    if (typeof v === 'number' && v > 0) out[k] = v;
  }
  return out;
}

interface Progress { overall?: string; updatedAt?: string; modules?: Record<string, { status?: string; fetched?: number }> }

function countsFromProgress(p: Progress | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of COUNT_KEYS) {
    const v = p?.modules?.[k]?.fetched;
    if (typeof v === 'number' && v > 0 && k !== 'photos') out[k] = v;
  }
  return out;
}

async function zipUserJson(id: string, zipPath: string): Promise<Record<string, unknown> | null> {
  let src: ZipSource | null = null;
  try {
    src = await ZipSource.open(id, zipPath);
    const r = await src.read('data/user.json');
    if (!r) return null;
    const chunks: Buffer[] = [];
    for await (const c of r.stream) chunks.push(Buffer.from(c));
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return null;
  } finally {
    src?.close();
  }
}

export interface LibraryContext {
  account: AccountInfo;
  /** uin of the backup currently running, if any. */
  runningUin: number | null;
}

type Sorted = ArchiveEntry & { sort: number };

/** One archive folder or zip at `full`; `meta` is the launcher manifest entry if served. */
async function describe(
  full: string, location: ArchiveEntry['location'], ctx: LibraryContext, meta?: UserMeta,
): Promise<Sorted | null> {
  let st;
  try { st = statSync(full); } catch { return null; }
  const name = basename(full);
  const isZip = st.isFile() && extname(name).toLowerCase() === '.zip';
  const isDir = st.isDirectory() && (existsSync(join(full, 'index.html')) || existsSync(join(full, 'data')));
  if (!isZip && !isDir) return null;
  const folderId = isZip ? basename(name, extname(name)) : name;
  const m = /^(\d{5,})_(.*)$/.exec(folderId);
  const uin = m ? Number(m[1]) : undefined;
  const root = dirname(full);
  const progress = isDir && uin ? readCheckpoint<Progress>(root, name, uin) : null;
  const userJson = isDir
    ? readJson<Record<string, unknown>>(join(full, 'data', 'user.json'))
    : (meta ? null : await zipUserJson(folderId, full));
  const backedUpAt = isDir ? readJson<{ backedUpAt?: string }>(join(full, 'meta.json'))?.backedUpAt : undefined;

  let status: ArchiveEntry['status'] = 'complete';
  if (isDir && (progress?.overall !== 'done' || !existsSync(join(full, 'index.html')))) status = 'incomplete';
  if (isDir && uin && ctx.runningUin === uin && location === 'library') status = 'running';

  let counts = meta?.counts || countsFromUserJson(userJson);
  if (status !== 'complete' && Object.keys(counts).length === 0) counts = countsFromProgress(progress);
  const nicknameRaw = String(meta?.nickname || userJson?.nickname || (m ? m[2] : folderId));
  const nickname = /^User_\d+$/.test(nicknameRaw) && m ? m[2] : nicknameRaw;

  let blocked: ArchiveEntry['updateBlocked'] = null;
  if (isZip) blocked = 'zip';
  else if (ctx.runningUin != null) blocked = 'busy';
  else if (ctx.account.status !== 'valid') blocked = 'not_logged_in';
  else if (!uin || ctx.account.uin !== uin) blocked = 'other_account';

  const updatedMs = Date.parse(backedUpAt || progress?.updatedAt || '') || st.mtimeMs;
  return {
    id: location === 'external' ? `ext:${full}` : folderId,
    kind: isZip ? 'zip' : 'dir',
    location,
    path: location === 'external' ? full : undefined,
    uin,
    nickname,
    counts,
    updatedAt: new Date(updatedMs).toISOString(),
    sizeBytes: -1,
    status,
    viewable: isZip || existsSync(join(full, 'index.html')),
    avatarUrl: meta && uin && base ? `${base}/u/${encodeURIComponent(folderId)}/media/avatars/${uin}.jpg` : '',
    updateBlocked: blocked,
    sort: updatedMs,
  };
}

/** List the save location (newest first), then remembered external archives. */
export async function listArchives(saveDir: string, externals: string[], ctx: LibraryContext): Promise<ArchiveEntry[]> {
  const lib: Sorted[] = [];
  let names: string[] = [];
  try { names = readdirSync(saveDir); } catch { names = []; }
  const manifest = names.length ? await launcherManifest(saveDir) : [];
  const byId = new Map(manifest.map((m) => [m.id, m]));
  for (const name of names) {
    const id = extname(name).toLowerCase() === '.zip' ? basename(name, extname(name)) : name;
    const e = await describe(join(saveDir, name), 'library', ctx, byId.get(id));
    if (e) lib.push(e);
  }
  lib.sort((a, b) => b.sort - a.sort);

  const ext: Sorted[] = [];
  for (const p of externals) {
    const e = await describe(p, 'external', ctx);
    ext.push(e || {
      id: `ext:${p}`, kind: extname(p).toLowerCase() === '.zip' ? 'zip' : 'dir', location: 'external', path: p,
      nickname: basename(p), counts: {}, updatedAt: '', sizeBytes: -1, status: 'missing', viewable: false,
      avatarUrl: '', updateBlocked: null, sort: 0,
    });
  }
  return [...lib, ...ext].map(({ sort: _s, ...e }) => e);
}

/** Absolute path of an archive. */
export function archivePath(saveDir: string, a: ArchiveEntry): string {
  if (a.location === 'external' && a.path) return a.path;
  return join(saveDir, a.kind === 'zip' ? `${a.id}.zip` : a.id);
}

/** Fill in sizes (may walk large folders); returns a new list. */
export async function withSizes(saveDir: string, list: ArchiveEntry[]): Promise<ArchiveEntry[]> {
  const res: ArchiveEntry[] = [];
  for (const a of list) {
    let size = -1;
    if (a.status !== 'missing') {
      try { size = await sizeOf(archivePath(saveDir, a), a.kind === 'dir'); } catch { /* keep unknown */ }
    }
    res.push({ ...a, sizeBytes: size });
  }
  return res;
}
