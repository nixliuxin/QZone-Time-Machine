/**
 * Offline check of incremental runs (the desktop app's "update" on a finished
 * archive): after new items appear on the first page of each list, exactly
 * those are added, nothing is duplicated, counts and the embedded viewer data
 * follow. No network: QZone API functions are stubbed with fake data, raw
 * http(s) requests fail immediately.
 *
 * Run after `pnpm --filter @qzone-tools/cli run build`:
 *   node packages/cli/scripts/test-incremental.mjs [keep-dir]
 * With keep-dir, the archive is left there (for UI checks) instead of a temp dir.
 */
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const client = require('../engine/client.js');
const api = {
  common: require('../engine/api/common.js'),
  messages: require('../engine/api/messages.js'),
  blogs: require('../engine/api/blogs.js'),
  boards: require('../engine/api/boards.js'),
  videos: require('../engine/api/videos.js'),
  photos: require('../engine/api/photos.js'),
  likes: require('../engine/api/likes.js'),
};

// ─── fake QZone (lists are newest-first, like the real one) ───
const UIN = 123456789;
const NICK = '那年夏天';
const world = { messages: [], blogs: [], boards: [], videos: [], albums: [] };
let seq = 0;
const msg = (label) => ({ tid: `m${++seq}`, uin: UIN, name: NICK, content: label, created_time: 1500000000 + seq, cmtnum: 0 });
const blog = (label) => ({ blogId: 100000 + (++seq), title: label, pubTime: 1500000000 + seq });
const board = (label) => ({ id: 2000000000 + (++seq), uin: 10001, nickname: 'visitor', content: label, pubtime: 1500000000 + seq });
const video = (label) => ({ vid: `v${++seq}`, desc: label, uploadtime: 1500000000 + seq });
const photo = (album, label) => ({ lloc: `${album}_p${++seq}`, picKey: `${album}_k${seq}`, name: label, url: `http://example.invalid/${seq}.jpg` });
const page = (list, p, size) => list.slice(p * size, p * size + size);

const calls = [];
const stub = (mod, fn, impl) => { api[mod][fn] = async (args) => { calls.push(`${mod}.${fn}`); return impl(args || {}); }; };
stub('common', 'getUserInfo', () => ({ code: 0, data: { nickname: NICK, name: NICK } }));
stub('common', 'getUserCard', () => ({ code: 0, data: { nickname: NICK } }));
stub('messages', 'getMessages', ({ page: p, pageSize }) => ({ code: 0, total: world.messages.length, msglist: page(world.messages, p, pageSize) }));
stub('blogs', 'getBlogs', ({ page: p, pageSize }) => ({ code: 0, data: { list: page(world.blogs, p, pageSize), totalNum: world.blogs.length } }));
stub('blogs', 'getReadCount', () => ({ code: 0, data: {} }));
stub('boards', 'getBoards', ({ page: p, pageSize }) => ({ code: 0, data: { commentList: page(world.boards, p, pageSize), total: world.boards.length } }));
stub('videos', 'getVideos', ({ start, pageSize }) => {
  const list = world.videos.slice(start, start + pageSize);
  return { code: 0, data: { Videos: list, total: world.videos.length, isLast: start + list.length >= world.videos.length } };
});
stub('photos', 'getRoute', () => 0);
stub('photos', 'getAlbums', ({ page: p, pageSize }) => ({
  code: 0,
  data: {
    albumListModeSort: page(world.albums, p, pageSize).map(({ photos, ...a }) => ({ ...a, total: photos.length })),
    albumsInUser: world.albums.length,
  },
}));
stub('photos', 'getImages', ({ albumId, page: p, pageSize }) => {
  const a = world.albums.find((x) => x.id === albumId);
  calls.push(`getImages:${albumId}`);
  return { code: 0, data: { photoList: page(a.photos, p, pageSize), totalInAlbum: a.photos.length } };
});
stub('likes', 'getLikeList', () => ({ code: 0, data: { like_uin_info: [], total: 0 } }));
// Everything else (diaries, favorites, shares, visitors, friends, comments...) is "no access".
client.QzoneClient.prototype.getJson = async function () {
  if (this.config.signal && this.config.signal.aborted) throw new client.StoppedError();
  throw new client.NoAccessError(-4009, 'stub: not part of this test');
};
client.QzoneClient.prototype.download = async () => { throw new Error('stub offline'); };
const failGet = () => {
  const req = new EventEmitter();
  req.destroy = () => {}; req.end = () => {}; req.setTimeout = () => req;
  process.nextTick(() => req.emit('error', new Error('stub offline')));
  return req;
};
for (const m of ['http', 'https']) { const mod = require(m); mod.get = failGet; mod.request = failGet; }
require('node:module').syncBuiltinESMExports();

const { runBackup, DEFAULT_BACKUP_OPTIONS } = await import('../dist/backup.js');

// ─── run ───
const keep = process.argv[2];
const work = keep || mkdtempSync(join(tmpdir(), 'qztm-incremental-'));
if (keep) { rmSync(keep, { recursive: true, force: true }); mkdirSync(keep, { recursive: true }); }
const auth = join(work, '.auth');
mkdirSync(auth, { recursive: true });
writeFileSync(join(auth, 'cookies.json'), JSON.stringify([
  { name: 'p_uin', value: `o0${UIN}`, domain: '.qzone.qq.com', path: '/' },
  { name: 'p_skey', value: 'stub', domain: '.qzone.qq.com', path: '/' },
]));
const out = join(work, 'library');
const opts = { ...DEFAULT_BACKUP_OPTIONS, dataDir: auth, output: out, name: NICK };
const quiet = { info() {}, warn() {}, error() {}, debug() {}, log() {} };
const hooks = { logger: quiet, clientLogger: () => {}, progressInArchive: true };
const read = (dir, f) => {
  const v = JSON.parse(readFileSync(join(dir, 'data', f), 'utf8'));
  return Array.isArray(v) || !Array.isArray(v?.items) ? v : v.items; // boards/visitors: { items, total }
};
const ids = (list, key) => list.map((x) => String(x[key]));

// 1) First (full) backup of the initial space.
for (let i = 0; i < 86; i++) world.messages.unshift(msg(`old message ${i + 1}`));
for (let i = 0; i < 7; i++) world.blogs.unshift(blog(`old blog ${i + 1}`));
for (let i = 0; i < 5; i++) world.boards.unshift(board(`old board ${i + 1}`));
for (let i = 0; i < 3; i++) world.videos.unshift(video(`old video ${i + 1}`));
world.albums.push({ id: 'albumA', name: 'Album A', photos: [1, 2, 3, 4, 5].map((n) => photo('albumA', `a${n}`)) });
world.albums.push({ id: 'albumB', name: 'Album B', photos: [1, 2, 3].map((n) => photo('albumB', `b${n}`)) });

const r1 = await runBackup(String(UIN), opts, hooks);
assert.equal(r1.status, 'done');
const dir = r1.userDir;
const before = {
  messages: read(dir, 'messages.json'), blogs: read(dir, 'blogs.json'), boards: read(dir, 'boards.json'),
  videos: read(dir, 'videos.json'), albumA: read(dir, 'photos/albumA.json'),
};
assert.equal(before.messages.length, 86);
assert.equal(read(dir, 'user.json').messages, 86);

// 2) New content appears on the first page of each list.
const N = 4;
const newMsgs = [];
for (let i = 0; i < N; i++) { const m = msg(`new message ${i + 1}`); newMsgs.unshift(m); world.messages.unshift(m); }
world.blogs.unshift(blog('new blog 1'), blog('new blog 2'));
world.boards.unshift(board('new board 1'));
world.videos.unshift(video('new video 1'));
world.albums[0].photos.push(photo('albumA', 'a6'), photo('albumA', 'a7'));
world.albums.unshift({ id: 'albumC', name: 'Album C', photos: [photo('albumC', 'c1'), photo('albumC', 'c2')] });

calls.length = 0;
const r2 = await runBackup(String(UIN), { ...opts, incremental: true }, hooks);
assert.equal(r2.status, 'done');
assert.equal(r2.userDir, dir, 'same archive folder');
const m2 = read(dir, 'messages.json');
assert.equal(m2.length, 86 + N, 'exactly N new messages');
assert.equal(new Set(ids(m2, 'tid')).size, m2.length, 'no duplicate messages');
assert.deepEqual(ids(m2.slice(0, N), 'tid'), ids(newMsgs, 'tid'), 'new messages first, newest first');
assert.deepEqual(ids(m2.slice(N), 'tid'), ids(before.messages, 'tid'), 'old messages untouched and in order');
assert.equal(calls.filter((c) => c === 'messages.getMessages').length, 1, 'only the newest page was scanned');
const b2 = read(dir, 'blogs.json');
assert.equal(b2.length, 9);
assert.equal(new Set(b2.map((b) => String(b.blogId))).size, 9);
assert.equal(read(dir, 'boards.json').length, 6);
assert.equal(read(dir, 'videos.json').length, 4);
const a2 = read(dir, 'photos/albumA.json');
assert.equal(a2.length, 7, 'album A gained 2 photos');
assert.equal(new Set(a2.map((p) => p.lloc)).size, 7);
for (const old of before.albumA) {
  const now = a2.find((p) => p.lloc === old.lloc);
  assert.equal(now.custom_filename, old.custom_filename, 'existing photo file names unchanged');
}
assert.equal(read(dir, 'photos/albumC.json').length, 2, 'new album C fetched');
assert.equal(read(dir, 'photos/albumB.json').length, 3);
assert.ok(!calls.includes('getImages:albumB'), 'unchanged album B not refetched');
const user = read(dir, 'user.json');
assert.equal(user.messages, 86 + N);
assert.equal(user.blogs, 9);
assert.equal(user.photos, 12, 'photo count covers all albums');
const html = readFileSync(join(dir, 'index.html'), 'utf8');
assert.ok(html.includes('new message 1') && html.includes('new blog 2'), 'viewer data refreshed');
console.log(`update: ok (+${N} messages, +2 blogs, +1 board, +1 video, +2 photos in album A, new album C; 1 messages page requested)`);

// 3) Nothing new: another incremental run adds nothing.
calls.length = 0;
const r3 = await runBackup(String(UIN), { ...opts, incremental: true }, hooks);
assert.equal(r3.status, 'done');
assert.equal(read(dir, 'messages.json').length, 86 + N);
assert.equal(read(dir, 'photos/albumA.json').length, 7);
assert.ok(!calls.some((c) => c.startsWith('getImages:')), 'no album refetched');
console.log('no-op:  ok (nothing added, no album refetched)');
console.log('PASS');
if (!keep) rmSync(work, { recursive: true, force: true });
