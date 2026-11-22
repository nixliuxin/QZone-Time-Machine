/**
 * Offline check of runBackup's embedder hooks (events, Stop, resume).
 * No network: every QZone API call is answered by a stub with fake data, and
 * raw http(s) requests fail immediately.
 *
 * Run after `pnpm --filter @qzone-tools/cli run build`:
 *   node packages/cli/scripts/test-run-backup.mjs
 */
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const client = require('../engine/client.js');

// ─── network stubs ───
const UIN = 123456789;
const TOTAL = 120;
const pageRequests = [];
client.QzoneClient.prototype.getJson = async function (url, params = {}, opts = {}) {
  if (this.config.signal && this.config.signal.aborted) throw new client.StoppedError();
  const tag = opts.tag || '';
  if (tag === 'common.getUserInfo') return { code: 0, data: { nickname: '那年夏天', name: '那年夏天' } };
  if (tag === 'common.getUserCard') return { code: 0, data: { nickname: '那年夏天' } };
  if (tag === 'messages.getMessages') {
    const pos = Number(params.pos) || 0;
    const num = Number(params.num) || 40;
    pageRequests.push(pos / num);
    const msglist = [];
    for (let i = pos; i < Math.min(pos + num, TOTAL); i++) {
      msglist.push({ tid: `t${i}`, uin: UIN, name: '那年夏天', content: `第 ${i + 1} 条说说`, created_time: 1500000000 + i, cmtnum: 0 });
    }
    return { code: 0, total: TOTAL, msglist };
  }
  throw new client.NoAccessError(-4009, 'stub: module not part of this test');
};
client.QzoneClient.prototype.download = async function () { throw new Error('stub offline'); };
const failGet = () => {
  const req = new EventEmitter();
  req.destroy = () => {}; req.end = () => {}; req.setTimeout = () => req;
  process.nextTick(() => req.emit('error', new Error('stub offline')));
  return req;
};
for (const m of ['http', 'https']) { const mod = require(m); mod.get = failGet; mod.request = failGet; }
require('node:module').syncBuiltinESMExports();

const { runBackup, DEFAULT_BACKUP_OPTIONS } = await import('../dist/backup.js');

// ─── fixtures ───
const work = mkdtempSync(join(tmpdir(), 'qztm-runbackup-'));
const auth = join(work, 'auth');
mkdirSync(auth);
writeFileSync(join(auth, 'cookies.json'), JSON.stringify([
  { name: 'p_uin', value: `o0${UIN}`, domain: '.qzone.qq.com', path: '/' },
  { name: 'p_skey', value: 'stub', domain: '.qzone.qq.com', path: '/' },
]));
const out = join(work, 'out');
const opts = { ...DEFAULT_BACKUP_OPTIONS, dataDir: auth, output: out, name: '那年夏天' };
const quiet = { info() {}, warn() {}, error() {}, debug() {}, log() {} };

try {
  // 1) Stop after the first page of messages.
  const ac = new AbortController();
  const events1 = [];
  const r1 = await runBackup(String(UIN), opts, {
    logger: quiet, clientLogger: () => {}, signal: ac.signal,
    onEvent: (ev) => {
      events1.push(ev);
      if (ev.type === 'module' && ev.name === 'messages' && ev.fetched >= 40) ac.abort();
    },
  });
  assert.equal(r1.status, 'stopped', 'first run should report stopped');
  assert.equal(r1.exitCode, 130);
  const userDir = r1.userDir;
  const saved1 = JSON.parse(readFileSync(join(userDir, 'data', 'messages.json'), 'utf8'));
  assert.equal(saved1.length, 40, 'first page kept on disk');
  const prog1 = JSON.parse(readFileSync(join(out, '.progress', `${UIN}.json`), 'utf8'));
  assert.equal(prog1.overall, 'stopped');
  assert.equal(prog1.modules.messages.lastPage, 0);
  assert.ok(events1.some((e) => e.type === 'profile' && e.nickname === '那年夏天'), 'profile event');
  assert.ok(events1.some((e) => e.type === 'stage' && e.name === 'messages' && e.state === 'start'), 'stage event');
  assert.ok(!existsSync(join(userDir, 'index.html')), 'no viewer yet after stop');
  console.log(`stop:   ok (stopped after page 0, ${saved1.length}/${TOTAL} saved)`);

  // 2) Resume: continues from page 1, finishes, embeds the viewer.
  pageRequests.length = 0;
  const events2 = [];
  const r2 = await runBackup(String(UIN), opts, {
    logger: quiet, clientLogger: () => {}, onEvent: (ev) => events2.push(ev),
  });
  assert.equal(r2.status, 'done');
  assert.equal(r2.exitCode, 0);
  assert.equal(r2.userDir, userDir, 'same folder on resume');
  assert.equal(pageRequests[0], 1, `resume should start at page 1, got ${pageRequests[0]}`);
  const saved2 = JSON.parse(readFileSync(join(userDir, 'data', 'messages.json'), 'utf8'));
  assert.equal(saved2.length, TOTAL);
  assert.equal(new Set(saved2.map((m) => m.tid)).size, TOTAL, 'no duplicates');
  const end = events2.find((e) => e.type === 'stage' && e.name === 'messages' && e.state === 'end');
  assert.equal(end.status, 'done');
  assert.equal(end.fetched, TOTAL);
  const noAccess = events2.find((e) => e.type === 'stage' && e.name === 'blogs' && e.state === 'end');
  assert.equal(noAccess.status, 'no_access');
  assert.ok(existsSync(join(userDir, 'index.html')), 'viewer embedded');
  assert.equal(JSON.parse(readFileSync(join(out, '.progress', `${UIN}.json`), 'utf8')).overall, 'done');
  console.log(`resume: ok (pages requested: ${pageRequests.join(',')}; ${saved2.length}/${TOTAL} saved; index.html written)`);

  // 3) Third run: completed modules are skipped and reported as resumed.
  const events3 = [];
  const r3 = await runBackup(String(UIN), opts, { logger: quiet, clientLogger: () => {}, onEvent: (ev) => events3.push(ev) });
  assert.equal(r3.status, 'done');
  const again = events3.find((e) => e.type === 'stage' && e.name === 'messages' && e.state === 'end');
  assert.equal(again.resumed, true);
  console.log('rerun:  ok (completed modules skipped)');
  console.log('PASS');
} finally {
  rmSync(work, { recursive: true, force: true });
}
