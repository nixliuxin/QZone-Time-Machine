/**
 * Backup worker: runs the CLI's backup engine inside an Electron utility
 * process (Electron's own Node runtime, no external Node needed) and reports
 * progress to the main process as structured messages.
 *
 * Messages in:  { cmd: 'backup', options } | { cmd: 'stop' } | { cmd: 'profile', dataDir } | { cmd: 'selftest', viewerDist }
 * Messages out: { kind: 'event', ev } | { kind: 'retry', waitMs, rateLimited } | { kind: 'log', level, text }
 *               | { kind: 'result', result } | { kind: 'profile', ... } | { kind: 'selftest', ... }
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { lookup } from 'node:dns/promises';
import {
  runBackup, fetchOwnerProfile, engineErrors, DEFAULT_BACKUP_OPTIONS,
  type BackupResult,
} from '../../../cli/dist/backup.js';
import type { WorkerResult } from '../shared/run-state';

interface ParentPort {
  on(event: 'message', fn: (e: { data: any }) => void): void;
  postMessage(msg: unknown): void;
}

export interface WorkerBackupOptions {
  uin: number;
  dataDir: string;
  output: string;
  name: string;
  download: boolean;
  /** Finished archive: rescan lists and add only items posted since (else resume). */
  incremental?: boolean;
  viewerDist?: string;
}

const port: ParentPort | undefined = (process as any).parentPort;
const send = (msg: unknown) => port?.postMessage(msg);

// Everything the engine prints goes to the main process log file.
for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  (console as any)[level] = (...a: unknown[]) =>
    send({ kind: 'log', level: level === 'log' ? 'info' : level, text: a.map(String).join(' ') });
}

const NET_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH',
  'EHOSTUNREACH', 'ECONNABORTED', 'EPIPE', 'ENETDOWN', 'ERR_NETWORK',
]);
const DISK_CODES = new Set(['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EBUSY', 'EMFILE', 'ENOTDIR', 'EINVAL']);

export function classifyError(err: any): 'network' | 'disk' | 'unknown' {
  const code = String(err?.code || err?.cause?.code || '');
  if (NET_CODES.has(code)) return 'network';
  if (DISK_CODES.has(code)) return 'disk';
  const msg = String(err?.message || '');
  if (/timeout|socket hang up|network error|getaddrinfo/i.test(msg)) return 'network';
  return 'unknown';
}

function toWorkerResult(r: BackupResult): WorkerResult {
  const hasIndex = !!r.userDir && existsSync(join(r.userDir, 'index.html'));
  const base = { userDir: r.userDir, hasIndex };
  switch (r.status) {
    case 'done': return { kind: 'done', ...base };
    case 'stopped': return { kind: 'stopped', ...base };
    case 'auth_expired':
    case 'session_invalid': return { kind: 'auth', ...base };
    case 'rate_limited': return { kind: 'rate_limited', ...base, detail: r.reason };
    case 'no_access': return { kind: 'no_access', ...base };
    case 'error': return { kind: classifyError(r.error), ...base, detail: String((r.error as any)?.message || '') };
    default: return { kind: 'unknown', ...base, detail: r.status };
  }
}

/** Client retry lines look like "[retry 1/5] tag: <message> (waiting 4000ms)". */
function clientLogger(level: string, ...args: unknown[]): void {
  const text = args.map(String).join(' ');
  send({ kind: 'log', level, text: `[client] ${text}` });
  const m = /\[retry \d+\/\d+\].*\(waiting (\d+)ms\)/.exec(text);
  if (m) {
    const rateLimited = /Rate limited|empty/i.test(text);
    send({ kind: 'retry', waitMs: Number(m[1]), rateLimited });
  }
}

let controller: AbortController | null = null;

async function doBackup(o: WorkerBackupOptions): Promise<WorkerResult> {
  if (!existsSync(join(o.dataDir, 'cookies.json'))) return { kind: 'not_logged_in' };
  // Fail fast when the machine is offline instead of retrying every request.
  try {
    await lookup('user.qzone.qq.com');
  } catch (e: any) {
    send({ kind: 'log', level: 'error', text: `DNS preflight failed: ${e?.code || e?.message}` });
    return { kind: 'network', detail: String(e?.code || e?.message) };
  }
  controller = new AbortController();
  const logger = {
    info: (...a: unknown[]) => send({ kind: 'log', level: 'info', text: a.map(String).join(' ') }),
    warn: (...a: unknown[]) => send({ kind: 'log', level: 'warn', text: a.map(String).join(' ') }),
    error: (...a: unknown[]) => send({ kind: 'log', level: 'error', text: a.map(String).join(' ') }),
    debug: (...a: unknown[]) => send({ kind: 'log', level: 'debug', text: a.map(String).join(' ') }),
    log: (...a: unknown[]) => send({ kind: 'log', level: 'info', text: a.map(String).join(' ') }),
  };
  const opts = {
    ...DEFAULT_BACKUP_OPTIONS,
    dataDir: o.dataDir,
    output: o.output,
    name: o.name,
    download: o.download,
    incremental: !!o.incremental,
  };
  try {
    const r = await runBackup(String(o.uin), opts, {
      logger,
      clientLogger,
      onEvent: (ev) => send({ kind: 'event', ev }),
      signal: controller.signal,
      viewerDist: o.viewerDist,
      // Checkpoints live inside the archive so a moved library stays resumable.
      progressInArchive: true,
    });
    return toWorkerResult(r);
  } catch (e: any) {
    // runBackup only throws for unreadable session files (as the CLI does).
    send({ kind: 'log', level: 'error', text: `Backup failed: ${e?.stack || e?.message}` });
    if (/Cookie file not found|JSON/.test(String(e?.message))) return { kind: 'not_logged_in' };
    return { kind: classifyError(e), detail: String(e?.message || '') };
  }
}

async function doProfile(dataDir: string) {
  try {
    const p = await fetchOwnerProfile(dataDir);
    return { ok: true, uin: p.uin, nickname: p.nickname };
  } catch (e: any) {
    if (e instanceof engineErrors.AuthInvalidError) return { ok: false, reason: 'auth' };
    return { ok: false, reason: classifyError(e) };
  }
}

/** Offline self-check used by `--self-test`: loads the engine and probes it without any network. */
async function doSelfTest(viewerDist?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'qztm-selftest-'));
  try {
    let probe = 'unexpected';
    try {
      await runBackup('123456789', { ...DEFAULT_BACKUP_OPTIONS, dataDir: join(dir, 'no-session'), output: join(dir, 'out') });
    } catch (e: any) {
      probe = /Cookie file not found/.test(String(e?.message)) ? 'not_logged_in' : `error: ${e?.message}`;
    }
    return {
      engineLoaded: typeof runBackup === 'function' && typeof engineErrors.StoppedError === 'function',
      probe,
      viewer: !!viewerDist && existsSync(join(viewerDist, 'index.html')),
      node: process.versions.node,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function exitSoon() {
  // Let the last postMessage flush before the process goes away.
  setTimeout(() => process.exit(0), 300);
}

port?.on('message', (e) => {
  const msg = e.data || {};
  if (msg.cmd === 'backup') {
    doBackup(msg.options).then((result) => {
      send({ kind: 'result', result });
      exitSoon();
    });
  } else if (msg.cmd === 'stop') {
    controller?.abort();
    // Unwinding normally takes a moment; never hang around longer than this.
    setTimeout(() => {
      send({ kind: 'result', result: { kind: 'stopped' } satisfies WorkerResult });
      exitSoon();
    }, 15000).unref();
  } else if (msg.cmd === 'profile') {
    doProfile(msg.dataDir).then((p) => { send({ kind: 'profile', ...p }); exitSoon(); });
  } else if (msg.cmd === 'selftest') {
    doSelfTest(msg.viewerDist).then((r) => { send({ kind: 'selftest', ...r }); exitSoon(); });
  }
});
