/**
 * Runs the backup worker in an Electron utility process and folds its
 * messages into a RunState. Also used for the short profile / self-test jobs.
 */
import { app, utilityProcess, type UtilityProcess } from 'electron';
import { join, sep } from 'node:path';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { applyEvent, applyRetry, emptyRun, finishRun, type RunState, type WorkerResult } from '../shared/run-state';
import type { WorkerBackupOptions } from '../worker/backup-worker';

/** The worker file, outside app.asar in packaged builds (asarUnpack). */
export function workerPath(): string {
  const p = join(__dirname, '..', 'worker', 'backup-worker.cjs');
  return p.replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);
}

/** Built offline viewer shipped with the app. */
export function viewerDist(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'viewer')
    : join(__dirname, '..', '..', '..', 'viewer', 'dist');
}

function fork(): UtilityProcess {
  return utilityProcess.fork(workerPath(), [], { serviceName: 'QZone backup', stdio: 'pipe' });
}

/** Run a one-shot worker command and resolve with its first reply of `kind`. */
export function workerCall<T>(msg: unknown, kind: string, timeoutMs = 60000): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = fork();
    const timer = setTimeout(() => { child.kill(); reject(new Error('worker timeout')); }, timeoutMs);
    child.on('message', (m: any) => {
      if (m?.kind === kind) { clearTimeout(timer); resolve(m as T); }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`worker exited (${code})`)); });
    child.postMessage(msg);
  });
}

export class BackupRunner {
  run: RunState = emptyRun();
  private child: UtilityProcess | null = null;
  private log: WriteStream | null = null;
  private killTimer: NodeJS.Timeout | null = null;
  logFile = '';

  constructor(private onChange: () => void) {}

  get active(): boolean {
    return this.run.phase === 'running' || this.run.phase === 'stopping';
  }

  start(opts: Omit<WorkerBackupOptions, 'viewerDist'>, logsDir: string): void {
    if (this.active) return;
    this.run = emptyRun();
    this.run.phase = 'running';
    this.run.startedAt = Date.now();
    mkdirSync(logsDir, { recursive: true });
    this.logFile = join(logsDir, `backup-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
    this.log = createWriteStream(this.logFile, { flags: 'a' });
    this.writeLog('info', `start uin=${opts.uin} output=${opts.output} download=${opts.download} incremental=${!!opts.incremental}`);

    const child = fork();
    this.child = child;
    child.stdout?.on('data', (d) => this.writeLog('stdout', String(d).trimEnd()));
    child.stderr?.on('data', (d) => this.writeLog('stderr', String(d).trimEnd()));
    child.on('message', (m: any) => this.onMessage(m));
    child.on('exit', (code) => {
      this.child = null;
      if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null; }
      if (this.active) {
        this.writeLog('error', `worker exited without a result (code ${code})`);
        this.finish({ kind: this.run.phase === 'stopping' ? 'stopped' : 'unknown' });
      }
    });
    child.postMessage({ cmd: 'backup', options: { ...opts, viewerDist: viewerDist() } });
    this.onChange();
  }

  stop(): void {
    if (!this.child || this.run.phase !== 'running') return;
    this.run.phase = 'stopping';
    this.child.postMessage({ cmd: 'stop' });
    // The worker gives itself 15 s to unwind; force it after that.
    this.killTimer = setTimeout(() => this.child?.kill(), 20000);
    this.onChange();
  }

  /** Stop and wait (bounded) for the worker to finish; used when quitting. */
  async stopAndWait(maxMs = 8000): Promise<void> {
    if (!this.child) return;
    this.stop();
    const t0 = Date.now();
    while (this.child && Date.now() - t0 < maxMs) await new Promise((r) => setTimeout(r, 100));
    this.child?.kill();
  }

  dismiss(): void {
    if (this.active) return;
    this.run = emptyRun();
    this.onChange();
  }

  private onMessage(m: any): void {
    if (!m || typeof m !== 'object') return;
    if (m.kind === 'log') {
      this.writeLog(m.level, m.text);
    } else if (m.kind === 'event') {
      applyEvent(this.run, m.ev);
      this.onChange();
    } else if (m.kind === 'retry') {
      applyRetry(this.run, m.waitMs, m.rateLimited);
      this.onChange();
    } else if (m.kind === 'result') {
      this.writeLog('info', `result ${JSON.stringify(m.result)}`);
      this.finish(m.result as WorkerResult);
    }
  }

  private finish(r: WorkerResult): void {
    if (!this.active) return;
    finishRun(this.run, r);
    this.log?.end();
    this.log = null;
    this.onChange();
  }

  private writeLog(level: string, text: string): void {
    this.log?.write(`${new Date().toISOString()} [${level}] ${text}\n`);
  }
}
