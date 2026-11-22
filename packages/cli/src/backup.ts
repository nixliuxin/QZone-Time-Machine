/**
 * Single-user backup orchestration, shared by the CLI `backup` command and the
 * desktop app.
 *
 * `runBackup(uin, opts)` with no hooks behaves exactly like the original CLI
 * action (same console output, same files); it returns an exit code instead of
 * calling process.exit so other embedders can reuse it. The optional hooks add:
 *   - onEvent: machine-readable progress (stages, per-module counts, media)
 *   - signal:  an AbortSignal that stops the run at the next safe point
 *   - logger / clientLogger: redirect the log lines
 *   - viewerDist: where the built offline viewer lives
 */
import { createRequire } from 'node:module';
import { resolve, join, basename } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, copyFileSync } from 'node:fs';
import { embedViewer, downloadAllEmojis } from './convert.js';
import { makeLogger } from './logger.js';

const require = createRequire(import.meta.url);

const { Session } = require('../engine/session.js');
const { QzoneClient, AuthInvalidError, CircuitOpenError, StoppedError } = require('../engine/client.js');
const { ProgressStore } = require('../engine/progress.js');
const { Downloader, sanitizeFilename, SANITIZE_RULES } = require('../engine/downloader.js');
const { collectUserInfo, updateUserCounts } = require('../engine/collectors/common.js');
const { collectMessages } = require('../engine/collectors/messages.js');
const { collectBlogs } = require('../engine/collectors/blogs.js');
const { collectBoards } = require('../engine/collectors/boards.js');
const { collectVideos } = require('../engine/collectors/videos.js');
const { collectPhotos, repairAlbumPhotoFiles } = require('../engine/collectors/photos.js');
const { collectFriends } = require('../engine/collectors/friends.js');
const { collectDiaries } = require('../engine/collectors/diaries.js');
const { collectFavorites } = require('../engine/collectors/favorites.js');
const { collectShares } = require('../engine/collectors/shares.js');
const { collectVisitors } = require('../engine/collectors/visitors.js');
const enrichers = require('../engine/collectors/enrichers.js');
const { buildUniKey } = require('../engine/api/likes.js');
const { writeData } = require('../engine/collectors/_util.js');
const { augmentUserDir } = require('../engine/augment.js');
const { downloadInlineResources } = require('../engine/inline-resources.js');

// ─── public types ───

/** Logger accepted by runBackup (the CLI logger shape). */
export interface BackupLogger {
  info: (...a: unknown[]) => void;
  warn: (...a: unknown[]) => void;
  error: (...a: unknown[]) => void;
  debug: (...a: unknown[]) => void;
  log: (...a: unknown[]) => void;
}

/** Machine-readable progress events (only emitted when hooks.onEvent is set). */
export type BackupEvent =
  /** A pipeline step started or ended. Collector steps carry their result counts. */
  | { type: 'stage'; name: string; state: 'start' | 'end'; status?: string; fetched?: number; total?: number; resumed?: boolean; module?: string }
  /** A module's checkpoint changed (from the progress store). */
  | { type: 'module'; name: string; status: string; fetched: number; total: number; error?: string | null }
  /** A photo album's checkpoint changed. */
  | { type: 'album'; id: string; status: string; fetched: number; total: number }
  /** Album photo/cover files: unique URLs queued, saved, failed so far. */
  | { type: 'files'; queued: number; done: number; failed: number }
  /** Per-item counters reported by the enrichers / inline media downloader. */
  | { type: 'items'; scope: 'enrich' | 'inline'; label: string; kind: string; done: number; total: number; ok?: number; skip?: number; fail?: number }
  /** Owner identity as read from QZone during the `common` step. */
  | { type: 'profile'; uin: number; nickname: string };

export interface BackupHooks {
  logger?: BackupLogger;
  /** Passed to QzoneClient as its logger (default: console with a [client] tag). */
  clientLogger?: (level: string, ...args: unknown[]) => void;
  onEvent?: (ev: BackupEvent) => void;
  signal?: AbortSignal;
  /** Directory containing the built viewer (index.html). */
  viewerDist?: string;
  /**
   * Keep the checkpoint inside the archive folder (<userDir>/.progress/<uin>.json)
   * instead of <output>/.progress/, so an archive stays resumable after its
   * library is moved. A legacy root-level checkpoint is copied in once.
   */
  progressInArchive?: boolean;
}

export type BackupStatus =
  | 'done' | 'no_access' | 'stopped' | 'auth_expired' | 'rate_limited' | 'error'
  | 'invalid_uin' | 'session_invalid';

export interface BackupResult {
  status: BackupStatus;
  /** The CLI exit code for this outcome (0 = success). */
  exitCode: number;
  userDir?: string;
  error?: unknown;
  /** Circuit-breaker reason for rate_limited. */
  reason?: string;
}

/** Options accepted by runBackup: the parsed `backup` command options. */
export interface BackupOptions {
  dataDir: string;
  output: string;
  name?: string;
  download?: boolean;
  photos?: boolean;
  convert?: boolean;
  enrichComments?: boolean;
  enrichLikes?: boolean;
  likesCountOnly?: boolean;
  enrichVisitors?: boolean;
  sample: string;
  inlineConcurrency: string;
  incremental?: boolean;
  scope?: string;
  fillMissing?: boolean;
  reconcileIds?: boolean;
  minGap: string;
  rlThreshold: string;
}

/** The `backup` command's defaults, for embedders that build options themselves. */
export const DEFAULT_BACKUP_OPTIONS: Readonly<Omit<BackupOptions, 'dataDir' | 'output'>> = {
  download: true,
  photos: true,
  convert: true,
  enrichComments: true,
  enrichLikes: true,
  likesCountOnly: false,
  enrichVisitors: false,
  sample: '0',
  inlineConcurrency: '6',
  incremental: false,
  scope: 'full',
  fillMissing: false,
  reconcileIds: false,
  minGap: '500',
  rlThreshold: '3',
};

type AccessStatus = 'accessible' | 'no_access';

/**
 * Record a per-uin access snapshot into <outputRoot>/_access_status.json as a
 * free byproduct of the `common` probe each backup already runs. This lets the
 * launcher roster show which friends were accessible at backup time even after
 * empty stub dirs for no-access friends are cleaned up. Sequential (backup-all
 * runs one child at a time), so a plain read-modify-write is safe.
 */
function recordAccessStatus(
  outputRoot: string, uin: number, name: string, status: AccessStatus,
  logger: { warn: (m: string) => void },
): void {
  try {
    const file = join(outputRoot, '_access_status.json');
    let doc: { generatedAt?: string; users: Record<string, any> } = { users: {} };
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.users) doc = parsed;
      } catch { /* start fresh on corrupt file */ }
    }
    doc.users[String(uin)] = { uin, name, status, checkedAt: new Date().toISOString() };
    doc.generatedAt = new Date().toISOString();
    writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8');
  } catch (e: any) {
    logger.warn(`[access] failed to record status for ${uin}: ${e.message}`);
  }
}

/** True if the user dir holds any real archived content (list items or media). */
function userDirHasRealData(userDir: string): boolean {
  const dataDir = join(userDir, 'data');
  if (!existsSync(dataDir)) return false;
  const lists = ['messages.json', 'blogs.json', 'boards.json', 'shares.json', 'videos.json', 'diaries.json', 'favorites.json', 'visitors.json'];
  for (const f of lists) {
    const p = join(dataDir, f);
    if (!existsSync(p)) continue;
    try {
      const v = JSON.parse(readFileSync(p, 'utf8'));
      const arr = Array.isArray(v) ? v : (Array.isArray(v?.items) ? v.items : null);
      if (arr && arr.length > 0) return true;
    } catch { /* ignore */ }
  }
  const photosDir = join(dataDir, 'photos');
  if (existsSync(photosDir)) {
    try { if (readdirSync(photosDir).some((n) => n.endsWith('.json') && n !== 'albums.json')) return true; } catch { /* ignore */ }
  }
  return false;
}

/**
 * Remove a freshly-created empty stub dir (no real content) for a no-access
 * target, so a backup folder always means "has real archived content". Never
 * deletes a dir that a prior successful backup populated.
 */
function cleanupEmptyUserDir(userDir: string, logger: { info: (m: string) => void; warn: (m: string) => void }): void {
  try {
    if (!existsSync(userDir)) return;
    if (userDirHasRealData(userDir)) {
      logger.warn(`[cleanup] ${basename(userDir)} has real data; keeping despite no_access`);
      return;
    }
    rmSync(userDir, { recursive: true, force: true });
    logger.info(`[cleanup] removed empty no-access stub: ${basename(userDir)}`);
  } catch (e: any) {
    logger.warn(`[cleanup] failed to remove ${basename(userDir)}: ${e.message}`);
  }
}

// ─── sync scope resolution ───
//
// "scope" is the single knob describing how deep a sync goes:
//   full  (default) — rescan item lists (discover newly-added/missing whole
//                     items) AND backfill per-item details/media.
//   topup           — trust the local lists as complete; only backfill missing
//                     per-item data (comments/likes/visitors/detail/media) on
//                     items already on disk. API-light; skips the list rescan
//                     (the step most likely to trip rate limits).
// The legacy boolean flag `--fill-missing` is kept as a hidden alias for
// `--scope topup` so existing scripts/habits keep working.
export function resolveScope(opts: any): 'full' | 'topup' {
  const raw = (opts.scope ?? '').toString().trim().toLowerCase();
  if (raw && raw !== 'full' && raw !== 'topup') {
    console.error(`Invalid --scope "${opts.scope}". Use "full" or "topup".`);
    process.exit(1);
  }
  if (opts.fillMissing) return 'topup'; // legacy alias wins
  return raw === 'topup' ? 'topup' : 'full';
}

// ─── progress instrumentation (only when hooks.onEvent is set) ───

/** Wrap the progress store so checkpoint writes also emit events. */
function instrumentProgress(progress: any, emit: (ev: BackupEvent) => void): void {
  const emitModule = (name: string) => {
    const m = progress.module(name);
    emit({
      type: 'module', name, status: String(m.status),
      fetched: Number(m.fetched) || 0, total: Number(m.totalReported) || 0, error: m.error ?? null,
    });
  };
  for (const method of ['markPageDone', 'finishModule', 'setModule'] as const) {
    const orig = progress[method].bind(progress);
    progress[method] = (name: string, ...rest: unknown[]) => {
      const r = orig(name, ...rest);
      emitModule(name);
      return r;
    };
  }
  const origSetAlbum = progress.setAlbum.bind(progress);
  progress.setAlbum = (albumId: string, patch: unknown) => {
    const r = origSetAlbum(albumId, patch);
    const a = progress.album(albumId);
    emit({
      type: 'album', id: String(albumId), status: String(a.status),
      fetched: Number(a.fetched) || 0, total: Number(a.totalReported) || 0,
    });
    return r;
  };
}

/**
 * Count album files by unique URL (the media-repair pass re-enqueues files the
 * collector already queued, so raw enqueue counts would double).
 */
function instrumentDownloader(downloader: any, progress: any, emit: (ev: BackupEvent) => void): void {
  const state = new Map<string, 'queued' | 'done' | 'failed'>();
  let done = 0;
  let failed = 0;
  let lastEmit = 0;
  const report = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 250) return;
    lastEmit = now;
    emit({ type: 'files', queued: state.size, done, failed });
  };
  const set = (url: string, next: 'queued' | 'done' | 'failed') => {
    const prev = state.get(url);
    if (prev === next) return;
    if (prev === 'done') done--;
    if (prev === 'failed') failed--;
    if (next === 'done') done++;
    if (next === 'failed') failed++;
    state.set(url, next);
  };
  const origEnqueue = downloader.enqueue.bind(downloader);
  downloader.enqueue = (task: any) => {
    if (task && task.url && state.get(task.url) !== 'done') set(task.url, 'queued');
    report();
    return origEnqueue(task);
  };
  const origRecord = progress.recordDownload.bind(progress);
  progress.recordDownload = (url: string, info: any) => {
    const r = origRecord(url, info);
    if (url) set(url, info && info.status === 'done' ? 'done' : 'failed');
    report(state.size === done + failed);
    return r;
  };
}

// ─── backup (single user) ───

export async function runBackup(targetUinStr: string, opts: any, hooks: BackupHooks = {}): Promise<BackupResult> {
  const targetUin = Number(targetUinStr);
  if (!targetUin || !Number.isFinite(targetUin)) {
    console.error('Invalid QQ number');
    return { status: 'invalid_uin', exitCode: 1 };
  }

  const dataDir = resolve(opts.dataDir);
  const cookiesFile = join(dataDir, 'cookies.json');
  const authFile = join(dataDir, 'auth.json');

  const session = new Session({ cookiesFile, authFile });
  session.load();
  if (!session.looksValid()) {
    console.error('Session expired or invalid. Please run "qzone-tools login" first.');
    return { status: 'session_invalid', exitCode: 1 };
  }

  const signal = hooks.signal;
  const emit = hooks.onEvent;
  const minGap = parseInt(opts.minGap, 10);
  const rlThreshold = parseInt(opts.rlThreshold, 10);
  const client = new QzoneClient({
    session,
    logger: hooks.clientLogger,
    config: {
      dataDir,
      minRequestGapMs: Number.isFinite(minGap) ? minGap : 500,
      rlCircuitThreshold: Number.isFinite(rlThreshold) ? rlThreshold : 3,
      signal,
    },
  });
  const baseLogger = hooks.logger || makeLogger(`uin=${targetUin}`);
  // Embedders with onEvent get structured counts from the enrichers / inline
  // downloader through logger.progress(); the plain CLI logger has none.
  const logger: any = emit
    ? { ...baseLogger, progress: (p: any) => emit({ type: 'items', ...p }) }
    : baseLogger;
  const download = opts.download !== false;
  const doPhotos = opts.photos !== false;
  const doConvert = opts.convert !== false;
  const samplePages = parseInt(opts.sample, 10) || 0;
  const inlineConcurrency = parseInt(opts.inlineConcurrency, 10) || 6;

  const name = opts.name || String(targetUin);
  const folder = `${targetUin}_${sanitizeFilename(name)}`;
  const outputRoot = resolve(opts.output);
  const userDir = join(outputRoot, folder);
  if (!existsSync(userDir)) mkdirSync(userDir, { recursive: true });

  let progressDir: string | undefined;
  if (hooks.progressInArchive) {
    progressDir = join(userDir, '.progress');
    const inArchive = join(progressDir, `${targetUin}.json`);
    const legacy = join(outputRoot, '.progress', `${targetUin}.json`);
    if (!existsSync(inArchive) && existsSync(legacy)) {
      mkdirSync(progressDir, { recursive: true });
      copyFileSync(legacy, inArchive);
    }
  }
  const progress = new ProgressStore({ outputRoot, uin: targetUin, name, ...(progressDir ? { dir: progressDir } : {}) });
  progress.load();
  if (emit) instrumentProgress(progress, emit);
  progress.setOverall('running');

  const downloader = new Downloader({
    client, progress, outputRoot: userDir,
    concurrency: 4, maxRetries: 3, logger,
  });
  if (emit) instrumentDownloader(downloader, progress, emit);

  // Stop support (embedders only): drop queued album downloads and persist the
  // checkpoint right away; the run then unwinds at the next safe point.
  const checkStop = () => { if (signal?.aborted) throw new StoppedError(); };
  if (signal) {
    signal.addEventListener('abort', () => {
      downloader.queue.length = 0;
      try { progress.flush(true); } catch (e: any) { logger.warn(`progress flush on stop failed: ${e.message}`); }
    }, { once: true });
  }
  /** After an aborted enrichment pass, keep what was fetched so far. */
  const saveIfStopped = (file: string, items: any[]) => {
    if (signal?.aborted) writeData(file, items);
  };
  const stage = (stageName: string, state: 'start' | 'end', extra: Record<string, unknown> = {}) => {
    if (emit) emit({ type: 'stage', name: stageName, state, ...extra });
  };

  const counts: Record<string, number> = {};

  const incremental = !!opts.incremental;
  const scope = resolveScope(opts);
  const fillMissing = scope === 'topup';
  if (fillMissing) logger.info('scope=topup (trust local lists; backfill missing per-item data only)');
  // In topup scope every collector runs with listFetch=false (no list
  // pagination at all). Modules whose per-item data is filled by the
  // enrichment pass below (comments/likes/visitors) need nothing from the
  // collector, so they're skipped outright to save even a disk read. The rest
  // (blogs/diaries detail, favorites/friends/visitors snapshots) run with
  // listFetch=false to fill/keep their own data without any API calls.
  const fillMissingSkip = new Set(['messages', 'boards', 'videos', 'shares', 'photos']);

  const runModule = async (label: string, fn: () => Promise<any>) => {
    checkStop();
    const mod = progress.module(label);
    if (fillMissing && label !== 'common' && fillMissingSkip.has(label)) {
      logger.info(`--- ${label} --- (fill-missing: skip list collection)`);
      stage(label, 'start');
      stage(label, 'end', { status: 'skipped', fetched: 0, total: mod.totalReported });
      return { status: 'skipped', total: mod.totalReported, fetched: 0, items: [] };
    }
    if (mod.status === 'done' && !incremental && !fillMissing) {
      logger.info(`--- ${label} --- (already done, skipping)`);
      stage(label, 'start');
      stage(label, 'end', { status: 'done', fetched: mod.fetched, total: mod.totalReported, resumed: true });
      return { status: 'done', total: mod.totalReported, fetched: mod.fetched, items: [] };
    }
    if (mod.status === 'done' && incremental) {
      logger.info(`--- ${label} --- (done, incremental re-check)`);
    }
    logger.info(`--- ${label} ---`);
    stage(label, 'start');
    try {
      const r = await fn();
      logger.info(`${label} done: status=${r.status} ${r.fetched ?? 0}/${r.total ?? 0}`);
      stage(label, 'end', { status: r.status, fetched: r.fetched ?? 0, total: r.total ?? 0 });
      return r;
    } catch (err: any) {
      if (err instanceof AuthInvalidError) throw err;
      if (err instanceof CircuitOpenError) throw err; // abort whole user, don't swallow
      logger.error(`${label} error: ${err.message}`);
      stage(label, 'end', { status: 'error', fetched: 0, total: 0 });
      return { status: 'error', total: 0, fetched: 0, items: [] };
    }
  };

  const inlineNow = async (label: string) => {
    if (!download) return;
    checkStop();
    stage('inline', 'start', { module: label });
    try {
      const r = await downloadInlineResources(userDir, {
        logger, client, module: label,
        downloadVideos: true,
        downloadAudios: true,
        concurrency: inlineConcurrency,
        signal,
      });
      const s = r[label];
      if (s) logger.info(`[inline-${label}] ok=${s.ok} skip=${s.skip} fail=${s.fail} total=${s.total}`);
    } catch (e: any) {
      logger.error(`[inline-${label}] error: ${e.message}`);
    }
    stage('inline', 'end', { module: label });
  };

  try {
    // 1) Common
    const u = await runModule('common', () =>
      collectUserInfo({ client, targetUin, outputRoot: userDir, logger })
    );

    // Access-status snapshot (free byproduct of the common probe).
    recordAccessStatus(outputRoot, Number(targetUin), name,
      u.status === 'no_access' ? 'no_access' : 'accessible', logger);

    if (u.status === 'no_access') {
      logger.warn('No access to this user\'s QZone, aborting.');
      progress.setOverall('no_access');
      // A backup folder should mean "has real archived content"; the full
      // friend roster + access snapshot are preserved centrally, so drop the
      // empty stub (keeps a prior populated dir if one somehow exists).
      cleanupEmptyUserDir(userDir, logger);
      return { status: 'no_access', exitCode: 0, userDir };
    }

    // Record name sanitization into the user's own data.json so any cleaned name
    // is always traceable back to the original. Matching/dedup keys off uin, never
    // the display name. The folder uses the display name (remark||name); the QZone
    // nickname is recorded separately since it is where messy strings (emoji markup,
    // whitespace, trailing dots) usually live.
    try {
      const sName = sanitizeFilename(name);
      const ujPath = join(userDir, 'data', 'user.json');
      let uj: any = {};
      if (existsSync(ujPath)) { try { uj = JSON.parse(readFileSync(ujPath, 'utf8')); } catch { /* ignore corrupt */ } }
      else { mkdirSync(join(userDir, 'data'), { recursive: true }); }
      const nick = uj.nickname != null ? String(uj.nickname) : null;
      const nickClean = nick != null ? sanitizeFilename(nick) : null;
      uj.sanitize = {
        folder: basename(userDir),
        display_name: sName,            // folder suffix (cleaned name actually used)
        display_name_raw: name,         // raw display name (remark||name) before sanitize
        nickname_raw: nick,             // QZone nickname as stored
        nickname_sanitized: nickClean,  // nickname after the same engine sanitizer
        changed: name !== sName || (nick != null && nick !== nickClean),
        rules: SANITIZE_RULES,
        at: new Date().toISOString(),
      };
      writeFileSync(ujPath, JSON.stringify(uj, null, 2), 'utf8');
    } catch (e: any) {
      logger.warn(`[sanitize] failed to record name sanitize: ${e.message}`);
    }

    const realName = u.info?.name || u.info?.nickname || name;
    progress.state.name = realName;
    if (emit && u.info) emit({ type: 'profile', uin: targetUin, nickname: String(u.info.nickname || u.info.name || '') });

    // Record owner identity so the viewer can accurately decide module
    // visibility (owner-only modules like friends/shares/diaries) and so we
    // always know whose session produced this archive.
    const ownerUin = Number(session.uin);
    const isOwner = ownerUin === Number(targetUin);
    try {
      writeFileSync(join(userDir, 'meta.json'), JSON.stringify({
        source: 'backup',
        uin: Number(targetUin),
        nickname: realName,
        owner_uin: ownerUin,
        is_owner: isOwner,
        backedUpAt: new Date().toISOString(),
      }, null, 2), 'utf8');
      const userJsonPath = join(userDir, 'data', 'user.json');
      if (existsSync(userJsonPath)) {
        const uj = JSON.parse(readFileSync(userJsonPath, 'utf8'));
        uj.owner_uin = ownerUin;
        uj.is_owner = isOwner;
        writeFileSync(userJsonPath, JSON.stringify(uj, null, 2), 'utf8');
      }
    } catch (e: any) {
      logger.warn(`Failed to write owner meta: ${e.message}`);
    }

    // 1.5) Reconcile synthetic ids (converted-legacy data) BEFORE enrichment,
    // so blogs readnum / comments / likes and photo enrichment all address the
    // corrected real ids in this same pass. No-op (zero API) when no synthetic
    // ids are present. Opt-in via --reconcile-ids.
    if (opts.reconcileIds) {
      try {
        const { reconcileUser } = require('../engine/reconcile.js');
        logger.info('--- reconcile-ids ---');
        const rep = await reconcileUser({ client, userDir, targetUin, apply: true, logger });
        for (const mod of Object.keys(rep.modules)) {
          const rm = rep.modules[mod];
          if (rm && rm.synthetic > 0) {
            logger.info(`[reconcile] ${mod}: synthetic=${rm.synthetic} changed=${rm.changed ?? 0} matched=${rm.matched} ambiguous=${rm.ambiguous} unmatched=${rm.unmatched}`);
          }
        }
      } catch (err: any) {
        if (err instanceof AuthInvalidError) throw err;
        if (err instanceof CircuitOpenError) throw err;
        logger.warn(`[reconcile] error: ${err.message}`);
      }
    }

    // 2) Messages
    const m = await runModule('messages', () =>
      collectMessages({ client, targetUin, outputRoot: userDir, progress, logger, pageLimit: samplePages, incremental })
    );
    counts.messages = m.fetched;
    if (m.fetched > 0) await inlineNow('messages');

    // 3) Blogs
    const b = await runModule('blogs', () =>
      collectBlogs({ client, targetUin, outputRoot: userDir, progress, logger, pageLimit: samplePages, incremental, listFetch: !fillMissing })
    );
    counts.blogs = b.fetched;
    if (b.fetched > 0) await inlineNow('blogs');

    // 4) Boards
    const bo = await runModule('boards', () =>
      collectBoards({ client, targetUin, outputRoot: userDir, progress, logger, pageLimit: samplePages, incremental })
    );
    counts.boards = bo.fetched;
    if (bo.fetched > 0) await inlineNow('boards');

    // 5) Videos
    const v = await runModule('videos', () =>
      collectVideos({ client, targetUin, outputRoot: userDir, progress, logger, incremental })
    );
    counts.videos = v.fetched;
    if (v.fetched > 0) await inlineNow('videos');

    // 6) Friends
    const f = await runModule('friends', () =>
      collectFriends({ client, targetUin, outputRoot: userDir, progress, logger, listFetch: !fillMissing })
    );
    counts.friends = f.fetched;

    // 7) Diaries
    const d = await runModule('diaries', () =>
      collectDiaries({ client, targetUin, outputRoot: userDir, progress, logger, withDetail: fillMissing, listFetch: !fillMissing, incremental })
    );
    counts.diaries = d.fetched;
    if (d.fetched > 0) await inlineNow('diaries');

    // 8) Favorites
    const fav = await runModule('favorites', () =>
      collectFavorites({ client, targetUin, outputRoot: userDir, progress, logger, listFetch: !fillMissing, incremental })
    );
    counts.favorites = fav.fetched;
    if (fav.fetched > 0) await inlineNow('favorites');

    // 9) Shares
    const sh = await runModule('shares', () =>
      collectShares({ client, targetUin, outputRoot: userDir, progress, logger, incremental })
    );
    counts.shares = sh.fetched;
    if (sh.fetched > 0) await inlineNow('shares');

    // 10) Photos
    let p: any = { fetched: 0, items: [] };
    if (doPhotos) {
      p = await runModule('photos', () =>
        collectPhotos({
          client, targetUin, outputRoot: userDir, progress, downloader, logger,
          downloadImages: download,
          albumLimit: samplePages ? 2 : 0,
          photoLimitPerAlbum: samplePages ? 5 : 0,
          incremental,
        })
      );
      counts.photos = p.fetched;
    }

    // 11) Visitors
    const vs = await runModule('visitors', () =>
      collectVisitors({ client, targetUin, outputRoot: userDir, progress, logger, listFetch: !fillMissing, incremental })
    );
    counts.visitors = Math.max(vs.total || 0, vs.fetched || 0);

    // 12) Enrich (optional)
    // Helper: load items from disk if in-memory array is empty (module was already done)
    const loadFromDisk = (file: string): any[] => {
      const p = join(userDir, 'data', file);
      if (!existsSync(p)) return [];
      try {
        const raw = JSON.parse(readFileSync(p, 'utf8'));
        return Array.isArray(raw) ? raw : (raw?.items || []);
      } catch { return []; }
    };

    checkStop();
    stage('enrich', 'start');

    if (opts.enrichComments) {
      logger.info('--- enrich.comments ---');
      const msgItems = m.items?.length ? m.items : loadFromDisk('messages.json');
      if (msgItems.length) {
        try {
          await enrichers.enrichMessageComments({ client, targetUin, items: msgItems, logger });
        } finally { saveIfStopped(join(userDir, 'data', 'messages.json'), msgItems); }
        writeData(join(userDir, 'data', 'messages.json'), msgItems);
      }
      const blogItems = b.items?.length ? b.items : loadFromDisk('blogs.json');
      if (blogItems.length) {
        try {
          await enrichers.enrichBlogComments({ client, targetUin, items: blogItems, logger });
        } finally { saveIfStopped(join(userDir, 'data', 'blogs.json'), blogItems); }
        writeData(join(userDir, 'data', 'blogs.json'), blogItems);
      }
      // Enrich album photo comments from disk
      const photosDir = join(userDir, 'data', 'photos');
      if (existsSync(photosDir)) {
        const { readdirSync } = await import('node:fs');
        const albumFiles = readdirSync(photosDir).filter((f: string) => f.endsWith('.json'));
        for (const af of albumFiles) {
          const afPath = join(photosDir, af);
          try {
            const raw = JSON.parse(readFileSync(afPath, 'utf-8'));
            const photos = Array.isArray(raw) ? raw : raw.photoList || [];
            if (!photos.length) continue;
            const albumId = photos[0]?.albumId || af.replace('.json', '');
            let touched = 0;
            try {
              touched = await enrichers.enrichAlbumPhotoComments({
                client, targetUin,
                albums: [{ id: albumId, photoList: photos }],
                logger,
              });
            } finally { saveIfStopped(afPath, photos); }
            if (touched > 0) {
              writeData(afPath, photos);
            }
          } catch (e: any) {
            if (e instanceof CircuitOpenError || e instanceof AuthInvalidError) throw e;
            logger.warn(`[enrich] album ${af} error: ${e.message}`);
          }
        }
      }
      // Video comments
      const videoItems = v.items?.length ? v.items : loadFromDisk('videos.json');
      if (videoItems.length) {
        try {
          await enrichers.enrichVideoComments({ client, targetUin, items: videoItems, logger });
        } finally { saveIfStopped(join(userDir, 'data', 'videos.json'), videoItems); }
        writeData(join(userDir, 'data', 'videos.json'), videoItems);
      }
      // Share comments
      const shareItems = sh.items?.length ? sh.items : loadFromDisk('shares.json');
      if (shareItems.length) {
        try {
          await enrichers.enrichShareComments({ client, targetUin, items: shareItems, logger });
        } finally { saveIfStopped(join(userDir, 'data', 'shares.json'), shareItems); }
        writeData(join(userDir, 'data', 'shares.json'), shareItems);
      }
    }

    if (opts.enrichLikes) {
      logger.info('--- enrich.likes ---');
      const msgItemsL = m.items?.length ? m.items : loadFromDisk('messages.json');
      if (msgItemsL.length) {
        try {
          await enrichers.enrichLikes({
            client, items: msgItemsL,
            buildKey: (it: any) => buildUniKey('mood', targetUin, it.tid),
            label: 'messages', logger, countOnly: opts.likesCountOnly,
          });
        } finally { saveIfStopped(join(userDir, 'data', 'messages.json'), msgItemsL); }
        writeData(join(userDir, 'data', 'messages.json'), msgItemsL);
      }
      const blogItemsL = b.items?.length ? b.items : loadFromDisk('blogs.json');
      if (blogItemsL.length) {
        try {
          await enrichers.enrichLikes({
            client, items: blogItemsL,
            buildKey: (it: any) => buildUniKey('blog', targetUin, it.blogId || it.blogid),
            label: 'blogs', logger, countOnly: opts.likesCountOnly,
          });
        } finally { saveIfStopped(join(userDir, 'data', 'blogs.json'), blogItemsL); }
        writeData(join(userDir, 'data', 'blogs.json'), blogItemsL);
      }
      // Share likes
      const shareItemsL = sh.items?.length ? sh.items : loadFromDisk('shares.json');
      if (shareItemsL.length) {
        try {
          await enrichers.enrichLikes({
            client, items: shareItemsL,
            buildKey: (it: any) => buildUniKey('share', targetUin, it.id || it.shareid),
            label: 'shares', logger, countOnly: opts.likesCountOnly,
          });
        } finally { saveIfStopped(join(userDir, 'data', 'shares.json'), shareItemsL); }
        writeData(join(userDir, 'data', 'shares.json'), shareItemsL);
      }
      // Photo likes (per-album files under data/photos/)
      const photosDirL = join(userDir, 'data', 'photos');
      if (existsSync(photosDirL)) {
        const { readdirSync } = await import('node:fs');
        const albumFilesL = readdirSync(photosDirL).filter((f: string) => f.endsWith('.json') && f !== 'albums.json');
        for (const af of albumFilesL) {
          const afPath = join(photosDirL, af);
          try {
            const raw = JSON.parse(readFileSync(afPath, 'utf-8'));
            const photos = Array.isArray(raw) ? raw : raw.photoList || [];
            if (!photos.length) continue;
            try {
              await enrichers.enrichLikes({
                client, items: photos,
                buildKey: (it: any) => buildUniKey('photo', targetUin, it.lloc || it.picKey),
                label: `photos/${af}`, logger, countOnly: opts.likesCountOnly,
              });
            } finally { saveIfStopped(afPath, photos); }
            writeData(afPath, photos);
          } catch (e: any) {
            if (e instanceof CircuitOpenError || e instanceof AuthInvalidError) throw e;
            logger.warn(`[enrich] photo-likes ${af} error: ${e.message}`);
          }
        }
      }
    }

    // Per-item visitors (who viewed each post). API-heavy; opt-in only.
    if (opts.enrichVisitors) {
      logger.info('--- enrich.visitors (per-item) ---');
      const msgItemsV = m.items?.length ? m.items : loadFromDisk('messages.json');
      if (msgItemsV.length) {
        await enrichers.enrichSingleVisitors({
          client, targetUin, items: msgItemsV, appid: 311,
          targetIdOf: (it: any) => it.tid, label: 'messages', logger,
        });
        writeData(join(userDir, 'data', 'messages.json'), msgItemsV);
      }
      const blogItemsV = b.items?.length ? b.items : loadFromDisk('blogs.json');
      if (blogItemsV.length) {
        await enrichers.enrichSingleVisitors({
          client, targetUin, items: blogItemsV, appid: 2,
          targetIdOf: (it: any) => it.blogId || it.blogid, label: 'blogs', logger,
        });
        writeData(join(userDir, 'data', 'blogs.json'), blogItemsV);
      }
    }

    stage('enrich', 'end');

    // Wait for photo download queue, then run the data-driven album media
    // repair (downloads any album cover/photo whose local file is missing).
    // This runs in every mode — including fill-missing and "photos already
    // done" re-runs — so album media is self-healing like inline media.
    if (download && doPhotos) {
      checkStop();
      stage('photo-files', 'start');
      logger.info('Waiting for photo download queue...');
      await downloader.drain();
      checkStop();
      try {
        await repairAlbumPhotoFiles({ outputRoot: userDir, downloader, logger });
      } catch (e: any) {
        logger.warn(`[photos] media repair error: ${e.message}`);
      }
      logger.info('All downloads complete');
      stage('photo-files', 'end');
    }

    // 13) Update user counts (skip in fill-missing: skipped collectors returned 0
    //     and must not clobber the real counts already in user.json)
    if (!fillMissing) {
      updateUserCounts({ outputRoot: userDir, counts, name: realName, uin: targetUin, logger });
    }

    // 14) Augment
    checkStop();
    stage('augment', 'start');
    logger.info('--- augment ---');
    try {
      const r = augmentUserDir(userDir, { logger });
      logger.info(`augment done: touched=${r.touched} augmented=${r.augmented}`);
    } catch (e: any) {
      logger.error(`augment error: ${e.message}`);
    }
    stage('augment', 'end');

    // 15) Final inline resources pass
    if (download) {
      checkStop();
      stage('inline', 'start', { module: 'all' });
      logger.info('--- inline-resources (final pass) ---');
      try {
        const r = await downloadInlineResources(userDir, {
          logger, client,
          downloadVideos: true,
          downloadAudios: true,
          concurrency: inlineConcurrency,
          signal,
        });
        const totals = Object.entries(r).map(([k, v]: [string, any]) =>
          `${k}: ${v.ok}/${v.total} (skip=${v.skip} fail=${v.fail})`
        ).join(' | ');
        logger.info(`inline done: ${totals}`);
      } catch (e: any) {
        logger.error(`inline-resources error: ${e.message}`);
      }
      stage('inline', 'end', { module: 'all' });
    }

    // 15b) Download QQ emojis locally (archive completeness)
    checkStop();
    stage('emoji', 'start');
    logger.info('--- emoji download ---');
    try {
      const emojiResult = await downloadAllEmojis(userDir);
      logger.info(`emojis: found=${emojiResult.found} downloaded=${emojiResult.downloaded}`);
    } catch (e: any) {
      logger.error(`emoji download error: ${e.message}`);
    }
    stage('emoji', 'end');

    progress.setOverall('done');
    logger.info('========== Backup complete ==========');

    // 16) Split albums.json into individual album photo files for viewer
    const albumsJsonPath = join(userDir, 'data', 'photos', 'albums.json');
    if (existsSync(albumsJsonPath)) {
      try {
        const { repairAlbumCoverUrls } = require('../engine/collectors/photos.js');
        const coverFix = repairAlbumCoverUrls(userDir, logger);
        if (coverFix.fixed) logger.info(`[photos] backfilled ${coverFix.fixed} album cover paths`);

        const albumsRaw = JSON.parse(readFileSync(albumsJsonPath, 'utf8'));
        if (Array.isArray(albumsRaw)) {
          const albumIndex: Record<string, unknown>[] = [];
          for (const album of albumsRaw) {
            const photoList = album.photoList || [];
            if (photoList.length > 0) {
              writeFileSync(
                join(userDir, 'data', 'photos', `${album.id}.json`),
                JSON.stringify(photoList, null, 2), 'utf8'
              );
            }
            const { photoList: _, ...meta } = album;
            meta.total = meta.total ?? photoList.length;
            meta.cover_url = meta.custom_filepath || '';
            albumIndex.push(meta);
          }
          writeFileSync(albumsJsonPath, JSON.stringify(albumIndex, null, 2), 'utf8');
          logger.info(`Split ${albumsRaw.length} albums into individual JSON files`);
        }
      } catch (e: any) {
        logger.error(`Album split error: ${e.message}`);
      }
    }

    // 17) Write provenance metadata
    const meta = {
      source: 'backup',
      uin: targetUin,
      nickname: opts.name || String(targetUin),
      backedUpAt: new Date().toISOString(),
    };
    writeFileSync(join(userDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');

    // 18) Download avatars
    {
      stage('avatars', 'start');
      logger.info('--- download avatars ---');
      const avatarDir = join(userDir, 'media', 'avatars');
      if (!existsSync(avatarDir)) mkdirSync(avatarDir, { recursive: true });

      const uins = new Set<string>();
      uins.add(String(targetUin));

      const dataDir = join(userDir, 'data');
      const tryCollectUins = (file: string, extractor: (items: any[]) => string[]) => {
        const p = join(dataDir, file);
        if (!existsSync(p)) return;
        try {
          const raw = JSON.parse(readFileSync(p, 'utf-8'));
          const items = Array.isArray(raw) ? raw : raw.items || [];
          for (const u of extractor(items)) { if (u) uins.add(String(u)); }
        } catch {}
      };

      tryCollectUins('friends.json', (items) => items.map(f => f.uin));
      tryCollectUins('visitors.json', (items) => items.map(v => v.uin));
      tryCollectUins('boards.json', (items) => items.map(b => b.uin));

      const https = await import('node:https');
      const http = await import('node:http');
      const fetchAvatar = (url: string, dest: string): Promise<boolean> => {
        if (existsSync(dest)) return Promise.resolve(true);
        return new Promise((resolve) => {
          const mod = url.startsWith('https') ? https : http;
          const req = mod.get(url, { timeout: 10000 }, (res: any) => {
            if (res.statusCode === 301 || res.statusCode === 302) {
              const loc = res.headers.location;
              if (loc) { fetchAvatar(loc, dest).then(resolve); return; }
            }
            if (res.statusCode !== 200) { res.resume(); resolve(false); return; }
            const { createWriteStream } = require('node:fs');
            const ws = createWriteStream(dest);
            res.pipe(ws);
            ws.on('finish', () => resolve(true));
            ws.on('error', () => resolve(false));
          });
          req.on('error', () => resolve(false));
          req.on('timeout', () => { req.destroy(); resolve(false); });
        });
      };

      // Download owner QZone avatar
      await fetchAvatar(`https://q.qlogo.cn/g?b=qz&nk=${targetUin}&s=640`, join(avatarDir, `${targetUin}_qz.jpg`));

      // Download QQ avatars for all collected UINs
      let dlCount = 0;
      const uinArr = [...uins];
      const BATCH = 8;
      for (let i = 0; i < uinArr.length; i += BATCH) {
        checkStop();
        const batch = uinArr.slice(i, i + BATCH);
        const results = await Promise.all(batch.map(u =>
          fetchAvatar(`https://q.qlogo.cn/headimg_dl?dst_uin=${u}&spec=640`, join(avatarDir, `${u}.jpg`))
        ));
        dlCount += results.filter(Boolean).length;
      }
      logger.info(`[avatars] downloaded: ${dlCount}/${uins.size} avatars`);
      stage('avatars', 'end');
    }

    // 19) Embed viewer (unless --no-convert)
    if (doConvert) {
      stage('viewer', 'start');
      logger.info('--- embed viewer ---');
      try {
        embedViewer(userDir, hooks.viewerDist);
        logger.info(`Viewer embedded in: ${userDir}`);
      } catch (e: any) {
        logger.error(`Embed viewer error: ${e.message}`);
      }
      stage('viewer', 'end');
    }

    return { status: 'done', exitCode: 0, userDir };
  } catch (err: any) {
    // Checked first: StoppedError extends CircuitOpenError, and once the caller
    // aborted, whatever unwound the run is a consequence of the stop.
    if (err instanceof StoppedError || signal?.aborted) {
      logger.warn('Backup stopped by user. Progress is saved; run again to resume.');
      progress.setOverall('stopped');
      return { status: 'stopped', exitCode: 130, userDir };
    }
    if (err instanceof AuthInvalidError) {
      logger.error('Session expired. Please re-login (desktop login shell or "qzone-tools login"), then re-run — progress is saved.');
      progress.setOverall('error');
      return { status: 'auth_expired', exitCode: 77, userDir, error: err }; // distinct code so backup-all pauses the whole batch for re-login
    }
    if (err instanceof CircuitOpenError) {
      logger.error(`Rate-limit circuit tripped (${err.reason}). Aborting this user. ` +
        `Wait a while (recommend hours), then re-run to resume — progress is saved.`);
      progress.setOverall('rate_limited');
      return { status: 'rate_limited', exitCode: 75, userDir, reason: err.reason }; // distinct code so backup-all stops the whole batch
    }
    logger.error(`Unexpected error: ${err.stack || err.message}`);
    progress.setOverall('error');
    return { status: 'error', exitCode: 1, userDir, error: err };
  }
}

// ─── helpers for embedders (desktop app) ───

/**
 * Look up the logged-in account's nickname with the same two light requests
 * the `common` step makes. Throws AuthInvalidError when the session is no
 * longer valid; resolves with an empty nickname when QZone returns none.
 */
export async function fetchOwnerProfile(dataDir: string, signal?: AbortSignal): Promise<{ uin: number; nickname: string }> {
  const commonApi = require('../engine/api/common.js');
  const session = new Session({ cookiesFile: join(dataDir, 'cookies.json'), authFile: join(dataDir, 'auth.json') });
  session.load();
  if (!session.looksValid()) throw new AuthInvalidError(-1, 'session invalid', null);
  const client = new QzoneClient({ session, logger: () => {}, config: { dataDir, signal } });
  const uin = Number(session.uin);
  let nickname = '';
  const info = await commonApi.getUserInfo(client, uin);
  if (info && info.data) nickname = info.data.nickname || info.data.name || '';
  if (!nickname && info && info.nickname) nickname = info.nickname;
  if (!nickname) {
    const card = await commonApi.getUserCard(client, uin);
    if (card && card.data) nickname = card.data.nickname || card.data.nick || '';
  }
  return { uin, nickname: String(nickname || '') };
}

/** Engine error classes, re-exported for embedders that classify failures. */
export const engineErrors = { AuthInvalidError, CircuitOpenError, StoppedError };
