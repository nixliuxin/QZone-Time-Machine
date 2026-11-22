/**
 * Backup run state shared by the main process (which folds engine events into
 * it) and the renderer (which only displays it). Pure data + reducers.
 */
import type { BackupEvent } from '../../../cli/dist/backup.js';

export type { BackupEvent };

export const MODULE_KEYS = [
  'messages', 'blogs', 'diaries', 'photos', 'videos',
  'boards', 'friends', 'favorites', 'shares', 'visitors',
] as const;
export type ModuleKey = (typeof MODULE_KEYS)[number];

export type RowState = 'pending' | 'running' | 'done' | 'unavailable' | 'error' | 'unfinished';

export interface ModuleRow {
  state: RowState;
  fetched: number;
  total: number;
  /** photos only */
  albumsTotal?: number;
  albumsDone?: number;
  photos?: number;
}

export type Activity =
  | { kind: 'prepare' }
  | { kind: 'module'; module: ModuleKey }
  | { kind: 'inline'; module: ModuleKey | null; done: number; total: number }
  | { kind: 'enrich'; module: ModuleKey | null; what: string; done: number; total: number }
  | { kind: 'photo-files' }
  | { kind: 'finalize' }
  | { kind: 'viewer' };

export type OutcomeKind =
  | 'done' | 'partial' | 'stopped' | 'auth' | 'rate_limited' | 'network' | 'disk'
  | 'not_logged_in' | 'no_access' | 'unknown';

export interface Outcome {
  kind: OutcomeKind;
  userDir?: string;
  hasIndex: boolean;
  failedModules: ModuleKey[];
  failedFiles: number;
}

export interface RunState {
  phase: 'idle' | 'running' | 'stopping' | 'finished';
  startedAt: number;
  endedAt: number;
  activity: Activity;
  modules: Record<ModuleKey, ModuleRow>;
  albumPhotos: Record<string, { fetched: number; done: boolean }>;
  photoFiles: { queued: number; done: number; failed: number };
  inlineFailed: Record<string, number>;
  social: { done: number; total: number; active: boolean; finished: boolean };
  waitingUntil: number;
  waitingRateLimited: boolean;
  nickname: string;
  outcome: Outcome | null;
}

/** What the worker reports when a run ends (already classified). */
export interface WorkerResult {
  kind: Exclude<OutcomeKind, 'partial'>;
  userDir?: string;
  hasIndex?: boolean;
  detail?: string;
}

export function emptyRun(): RunState {
  const modules = {} as Record<ModuleKey, ModuleRow>;
  for (const k of MODULE_KEYS) modules[k] = { state: 'pending', fetched: 0, total: 0 };
  modules.photos = { ...modules.photos, albumsTotal: 0, albumsDone: 0, photos: 0 };
  return {
    phase: 'idle', startedAt: 0, endedAt: 0,
    activity: { kind: 'prepare' },
    modules,
    albumPhotos: {},
    photoFiles: { queued: 0, done: 0, failed: 0 },
    inlineFailed: {},
    social: { done: 0, total: 0, active: false, finished: false },
    waitingUntil: 0, waitingRateLimited: false,
    nickname: '',
    outcome: null,
  };
}

const isModule = (name: string): name is ModuleKey => (MODULE_KEYS as readonly string[]).includes(name);

/** Map an engine label (e.g. "photos/abc.json", "album-photos") to a module. */
export function moduleOfLabel(label: string): ModuleKey | null {
  const head = label.split('/')[0];
  if (head === 'album-photos' || head === 'albums') return 'photos';
  return isModule(head) ? head : null;
}

function rowStateOf(status: string | undefined): RowState {
  switch (status) {
    case 'done': case 'skipped': return 'done';
    case 'no_access': return 'unavailable';
    case 'error': case 'rate_limited': return 'error';
    case 'running': return 'running';
    default: return 'pending';
  }
}

function recountPhotos(run: RunState): void {
  const row = run.modules.photos;
  const albums = Object.values(run.albumPhotos);
  row.photos = albums.reduce((n, a) => n + a.fetched, 0);
  row.albumsDone = albums.filter((a) => a.done).length;
}

/** Fold one engine event into the run state (mutates `run`). */
export function applyEvent(run: RunState, ev: BackupEvent, now = Date.now()): void {
  if (run.waitingUntil && now > run.waitingUntil) run.waitingUntil = 0;
  switch (ev.type) {
    case 'stage': {
      const name = ev.name;
      if (name === 'common') {
        if (ev.state === 'start') run.activity = { kind: 'prepare' };
      } else if (isModule(name)) {
        const row = run.modules[name];
        if (ev.state === 'start') {
          row.state = 'running';
          run.activity = { kind: 'module', module: name };
        } else {
          row.state = rowStateOf(ev.status);
          if (name === 'photos') {
            if (ev.total != null) row.albumsTotal = ev.total;
            if (ev.fetched != null && ev.fetched > (row.photos || 0)) row.photos = ev.fetched;
            if (row.state === 'done') row.albumsDone = row.albumsTotal;
          } else {
            row.fetched = ev.fetched ?? row.fetched;
            row.total = Math.max(ev.total ?? 0, row.fetched);
          }
        }
      } else if (name === 'inline') {
        if (ev.state === 'start') {
          const m = ev.module && ev.module !== 'all' ? moduleOfLabel(ev.module) : null;
          run.activity = { kind: 'inline', module: m, done: 0, total: 0 };
        }
      } else if (name === 'enrich') {
        if (ev.state === 'start') {
          run.social.active = true;
          run.activity = { kind: 'enrich', module: null, what: 'comments', done: 0, total: 0 };
        } else {
          run.social.active = false;
          run.social.finished = true;
        }
      } else if (name === 'photo-files') {
        if (ev.state === 'start') run.activity = { kind: 'photo-files' };
      } else if (name === 'viewer') {
        if (ev.state === 'start') run.activity = { kind: 'viewer' };
      } else if (ev.state === 'start') {
        run.activity = { kind: 'finalize' };
      }
      break;
    }
    case 'module': {
      if (!isModule(ev.name)) break;
      const row = run.modules[ev.name];
      if (ev.name === 'photos') {
        // Album list paging: fetched = albums found so far.
        if (ev.total) row.albumsTotal = ev.total;
        else if (ev.fetched > (row.albumsTotal || 0)) row.albumsTotal = ev.fetched;
      } else {
        row.fetched = ev.fetched;
        row.total = Math.max(ev.total, ev.fetched);
      }
      break;
    }
    case 'album': {
      run.albumPhotos[ev.id] = { fetched: ev.fetched, done: ev.status === 'done' };
      recountPhotos(run);
      break;
    }
    case 'files': {
      run.photoFiles = { queued: ev.queued, done: ev.done, failed: ev.failed };
      break;
    }
    case 'items': {
      const m = moduleOfLabel(ev.label);
      if (ev.scope === 'inline') {
        run.inlineFailed[ev.label] = ev.fail ?? 0;
        if (run.activity.kind === 'inline') run.activity = { kind: 'inline', module: run.activity.module ?? m, done: ev.done, total: ev.total };
      } else {
        run.activity = { kind: 'enrich', module: m, what: ev.kind, done: ev.done, total: ev.total };
      }
      break;
    }
    case 'profile': {
      if (ev.nickname && !/^User_\d+$/.test(ev.nickname)) run.nickname = ev.nickname;
      break;
    }
  }
}

/** Note a client retry back-off (rate limit or transient error). */
export function applyRetry(run: RunState, waitMs: number, rateLimited: boolean, now = Date.now()): void {
  run.waitingUntil = now + waitMs;
  run.waitingRateLimited = rateLimited;
}

/** Close the run with the worker's verdict, downgrading "done" to "partial" when needed. */
export function finishRun(run: RunState, r: WorkerResult, now = Date.now()): void {
  const failedModules = MODULE_KEYS.filter((k) => run.modules[k].state === 'error');
  const failedFiles = run.photoFiles.failed + Object.values(run.inlineFailed).reduce((a, b) => a + b, 0);
  let kind: OutcomeKind = r.kind;
  if (kind === 'done' && (failedModules.length > 0 || failedFiles > 0)) kind = 'partial';
  // Anything still marked running did not finish this time (resumes next run).
  for (const k of MODULE_KEYS) if (run.modules[k].state === 'running') run.modules[k].state = 'unfinished';
  run.phase = 'finished';
  run.endedAt = now;
  run.waitingUntil = 0;
  run.outcome = { kind, userDir: r.userDir, hasIndex: !!r.hasIndex, failedModules, failedFiles };
}
