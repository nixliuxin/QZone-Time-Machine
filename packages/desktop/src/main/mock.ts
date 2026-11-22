/**
 * Development-only mock states (QZTM_MOCK=<scenario>, ignored in packaged
 * builds). Used to render every screen without logging in to QQ or touching
 * the network. All data here is fake.
 */
import { applyEvent, emptyRun, finishRun, type BackupEvent, type RunState } from '../shared/run-state';
import type { AppState, ArchiveEntry } from '../shared/app-state';

const UIN = 123456789;
const NICK = '那年夏天';
const SAVE_DIR = 'C:\\Users\\you\\Documents\\QQ空间时光机';
const DIR = `${SAVE_DIR}\\${UIN}_${NICK}`;

const ARCHIVES: ArchiveEntry[] = [
  {
    id: `${UIN}_${NICK}`, kind: 'dir', location: 'library', uin: UIN, nickname: NICK,
    counts: { messages: 3412, blogs: 128, photos: 2913, boards: 647, videos: 23, friends: 186, shares: 211, diaries: 16 },
    updatedAt: '2026-11-20T14:32:00.000Z', sizeBytes: 7_825_000_000, status: 'complete', viewable: true, avatarUrl: '',
    updateBlocked: null,
  },
  {
    id: '987654321_小号', kind: 'zip', location: 'library', uin: 987654321, nickname: '小号',
    counts: { messages: 12, photos: 40 },
    updatedAt: '2026-08-15T09:05:00.000Z', sizeBytes: 86_400_000, status: 'complete', viewable: true, avatarUrl: '',
    updateBlocked: 'zip',
  },
  {
    id: '555666777_旧号', kind: 'dir', location: 'library', uin: 555666777, nickname: '旧号',
    counts: { messages: 420, blogs: 9 },
    updatedAt: '2026-06-01T20:15:00.000Z', sizeBytes: 512_000_000, status: 'incomplete', viewable: false, avatarUrl: '',
    updateBlocked: 'other_account',
  },
  {
    id: 'ext:D:\\移动硬盘\\123456789_那年夏天_2019.zip', kind: 'zip', location: 'external',
    path: 'D:\\移动硬盘\\123456789_那年夏天_2019.zip', nickname: '123456789_那年夏天_2019.zip',
    counts: {}, updatedAt: '', sizeBytes: -1, status: 'missing', viewable: false, avatarUrl: '', updateBlocked: null,
  },
];

const end = (name: string, fetched: number, total = fetched, status = 'done'): BackupEvent[] => [
  { type: 'stage', name, state: 'start' },
  { type: 'stage', name, state: 'end', status, fetched, total },
];

/** A run partway through: text modules done, photos in progress. */
function midRun(): BackupEvent[] {
  const ev: BackupEvent[] = [
    { type: 'stage', name: 'common', state: 'start' },
    { type: 'profile', uin: UIN, nickname: NICK },
    { type: 'stage', name: 'common', state: 'end', status: 'done' },
    ...end('messages', 3412),
    ...end('blogs', 128),
    ...end('boards', 647),
    ...end('videos', 23),
    ...end('friends', 186),
    ...end('diaries', 16),
    ...end('favorites', 54),
    ...end('shares', 211),
    { type: 'stage', name: 'photos', state: 'start' },
    { type: 'module', name: 'photos', status: 'running', fetched: 31, total: 31 },
  ];
  for (let i = 0; i < 12; i++) ev.push({ type: 'album', id: `a${i}`, status: 'done', fetched: 60 + i * 7, total: 60 + i * 7 });
  ev.push({ type: 'album', id: 'a12', status: 'running', fetched: 40, total: 120 });
  ev.push({ type: 'files', queued: 1290, done: 862, failed: 0 });
  return ev;
}

function fullRun(): BackupEvent[] {
  const ev = midRun();
  for (let i = 12; i < 31; i++) ev.push({ type: 'album', id: `a${i}`, status: 'done', fetched: 40 + i, total: 40 + i });
  ev.push(
    { type: 'stage', name: 'photos', state: 'end', status: 'done', fetched: 2913, total: 31 },
    ...end('visitors', 1580),
    { type: 'stage', name: 'enrich', state: 'start' },
    { type: 'items', scope: 'enrich', label: 'messages', kind: 'likes', done: 3412, total: 3412 },
    { type: 'stage', name: 'enrich', state: 'end' },
    { type: 'files', queued: 2944, done: 2944, failed: 0 },
  );
  return ev;
}

function build(events: BackupEvent[], minutesAgo: number): RunState {
  const run = emptyRun();
  run.phase = 'running';
  run.startedAt = Date.now() - minutesAgo * 60 * 1000;
  for (const e of events) applyEvent(run, e);
  return run;
}

export function mockState(scenario: string, version: string): AppState {
  const base: AppState = {
    account: { status: 'valid', uin: UIN, nickname: NICK },
    loggingIn: false,
    loginError: '',
    settings: { saveDir: SAVE_DIR, downloadMedia: true },
    run: emptyRun(),
    runArchiveId: `${UIN}_${NICK}`,
    archives: ARCHIVES,
    browse: { active: false, atHome: false, hasHome: false, notFound: false },
    previous: 'none',
    version,
  };
  const running = (): AppState => ({
    ...base,
    run: build(midRun(), 23),
    archives: ARCHIVES.map((a) => (a.uin === UIN ? { ...a, status: 'running' as const, updateBlocked: 'busy' as const } : { ...a, updateBlocked: a.updateBlocked || 'busy' })),
  });
  const finished = (kind: 'done' | 'auth' | 'rate_limited', minutes: number, full: boolean): AppState => {
    const run = build(full ? fullRun() : midRun(), minutes);
    finishRun(run, { kind, userDir: DIR, hasIndex: kind === 'done' });
    return { ...base, run };
  };
  switch (scenario) {
    case 'home-empty':
      return { ...base, account: { status: 'none' }, archives: [] };
    case 'home':
      return base;
    case 'home-running':
      return running();
    case 'new-login':
      return { ...base, account: { status: 'none' } };
    case 'new-ready':
      return { ...base, previous: 'incomplete' };
    case 'task-running':
      return running();
    case 'task-error-auth':
      return finished('auth', 41, false);
    case 'task-error-rate':
      return finished('rate_limited', 55, false);
    case 'task-done':
      return finished('done', 72, true);
    case 'settings':
      return base;
    default:
      return base;
  }
}
