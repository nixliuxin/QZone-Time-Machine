/**
 * Enrichment utilities:
 *   - enrichComments: for each item, fetch remaining comment pages until cmtTotal/replyNum is met
 *   - enrichLikes: for each item, fetch the like list
 *
 * These functions are idempotent: each item's fields are modified in place;
 * callers should re-write the full list after completion.
 */
'use strict';

const messagesApi = require('../api/messages.js');
const blogsApi = require('../api/blogs.js');
const photosApi = require('../api/photos.js');
const sharesApi = require('../api/shares.js');
const videosApi = require('../api/videos.js');
const likesApi = require('../api/likes.js');
const visitorsApi = require('../api/visitors.js');
const { CircuitOpenError, AuthInvalidError } = require('../client.js');
const { randomSleep } = require('./_util.js');

const PAGE_SLEEP_MS = 1200;

/**
 * Optional structured progress hook. Embedders (the desktop app) pass a logger
 * with a `progress(info)` method to get machine-readable counts; plain loggers
 * (console, the CLI logger) don't have one, so this is a no-op for them.
 */
function reportProgress(logger, label, kind, done, total) {
  if (logger && typeof logger.progress === 'function') {
    logger.progress({ scope: 'enrich', label, kind, done, total });
  }
}

/**
 * Progress logger for per-item enrichment loops.
 * Logs a start line (when there is work) and a line every `every` processed items.
 * Returns a tick() to call once per item that actually needed work.
 */
function makeProgress(logger, label, kind, todo, every = 25) {
  if (todo > 0) logger.info(`[enrich] ${label} ${kind}: start — ${todo} items need fetch`);
  if (todo > 0) reportProgress(logger, label, kind, 0, todo);
  let done = 0;
  return () => {
    done++;
    if (todo > 0) reportProgress(logger, label, kind, done, todo);
    if (every > 0 && todo > 0 && done % every === 0) {
      logger.info(`[enrich] ${label} ${kind}: ${done}/${todo}`);
    }
  };
}

/**
 * Generic paginated comment fetcher: calls fetcher(page) until
 * accumulated list length >= targetCount or an empty list is returned.
 * fetcher: async (page) => { list:[], total:Number }
 */
async function pullCommentsPaged({
  fetcher,
  initialList = [],
  totalHint = 0,
  pageSize = 20,
  startPage = 0,
  maxPages = 100,
  logger = console,
}) {
  const merged = (initialList || []).slice();
  let totalReported = totalHint;
  for (let page = startPage; page < maxPages; page++) {
    let res;
    try {
      res = await fetcher(page);
    } catch (e) {
      if (e instanceof CircuitOpenError || e instanceof AuthInvalidError) throw e;
      logger.warn(`[enrich.comments] page ${page} error: ${e.message}`);
      break;
    }
    const list = Array.isArray(res.list) ? res.list : [];
    if (typeof res.total === 'number') totalReported = res.total;

    if (list.length === 0) break;
    merged.push(...list);
    if (totalReported && merged.length >= totalReported) break;
    await randomSleep(PAGE_SLEEP_MS);
  }
  return { list: merged, total: totalReported || merged.length };
}

/* ---- Per-module comment enrichment ---- */

async function enrichMessageComments({ client, targetUin, items, logger = console }) {
  let touched = 0;
  const todo = items.filter(m => (m.cmtnum || m.cmtTotal || 0) > (m.commentlist || []).length).length;
  const tick = makeProgress(logger, 'messages', 'comments', todo);
  for (const m of items) {
    const cur = (m.commentlist || []).length;
    const total = m.cmtnum || m.cmtTotal || 0;
    if (total <= cur) { m.comments = m.commentlist || []; continue; }
    const pageSize = 20;
    const startPage = Math.floor(cur / pageSize);
    const { list } = await pullCommentsPaged({
      fetcher: async (p) => {
        const j = await messagesApi.getComments({
          client, targetUin, tid: m.tid, page: p, pageSize,
        });
        const data = j.data || j;
        return { list: data.comments || data.commentlist || data.commentList || [], total: total };
      },
      initialList: m.commentlist || [],
      totalHint: total,
      startPage,
      pageSize,
      logger,
    });
    m.commentlist = list;
    m.comments = list;
    touched++;
    tick();
  }
  if (touched) logger.info(`[enrich] messages comment enrichment: ${touched} items`);
  return touched;
}

async function enrichBlogComments({ client, targetUin, items, logger = console }) {
  let touched = 0;
  const todo = items.filter(b => (b.commentNum || b.commentTotal || 0) > (b.comments || []).length).length;
  const tick = makeProgress(logger, 'blogs', 'comments', todo);
  for (const b of items) {
    const cur = (b.comments || []).length;
    const total = b.commentNum || b.commentTotal || 0;
    if (total <= cur) continue;
    const pageSize = 20;
    const startPage = Math.floor(cur / pageSize);
    const { list } = await pullCommentsPaged({
      fetcher: async (p) => {
        const j = await blogsApi.getComments({
          client, targetUin, blogid: b.blogId || b.blogid, page: p, pageSize,
        });
        const data = j.data || j;
        return { list: data.comments || data.commentList || [], total };
      },
      initialList: b.comments || [],
      totalHint: total,
      startPage,
      pageSize,
      logger,
    });
    b.comments = list;
    touched++;
    tick();
  }
  if (touched) logger.info(`[enrich] blogs comment enrichment: ${touched} items`);
  return touched;
}

async function enrichAlbumPhotoComments({ client, targetUin, albums, logger = console }) {
  let touched = 0;
  let todo = 0;
  for (const album of albums) {
    if (!Array.isArray(album.photoList)) continue;
    for (const photo of album.photoList) {
      if ((photo.cmtTotal || 0) > (photo.comments || []).length) todo++;
    }
  }
  const tick = makeProgress(logger, 'album-photos', 'comments', todo);
  for (const album of albums) {
    if (!Array.isArray(album.photoList)) continue;
    for (const photo of album.photoList) {
      const cur = (photo.comments || []).length;
      const total = photo.cmtTotal || 0;
      if (total <= cur) continue;
      const pageSize = 20;
      const startPage = Math.floor(cur / pageSize);
      const { list } = await pullCommentsPaged({
        fetcher: async (p) => {
          const j = await photosApi.getImageComments({
            client, targetUin, albumId: album.id, picKey: photo.picKey || photo.lloc,
            page: p, pageSize,
          });
          const data = j.data || j;
          return { list: data.comments || [], total };
        },
        initialList: photo.comments || [],
        totalHint: total,
        startPage,
        pageSize,
        logger,
      });
      photo.comments = list;
      touched++;
      tick();
    }
  }
  if (touched) logger.info(`[enrich] album-photo comment enrichment: ${touched} photos`);
  return touched;
}

async function enrichVideoComments({ client, targetUin, items, logger = console }) {
  let touched = 0;
  const todo = items.filter(v => {
    const tid = v.shuoshuoid || v.vid || v.tid || v.video_id;
    return tid && (v.commentCount || v.cmtTotal || v.commentNum || 0) > (v.comments || []).length;
  }).length;
  const tick = makeProgress(logger, 'videos', 'comments', todo);
  for (const v of items) {
    // QZone videos are video-说说: comments live on the shuoshuo (shuoshuoid).
    const tid = v.shuoshuoid || v.vid || v.tid || v.video_id;
    const cur = (v.comments || []).length;
    const total = v.commentCount || v.cmtTotal || v.commentNum || 0;
    if (!tid || total <= cur) continue;
    const pageSize = 20;
    const startPage = Math.floor(cur / pageSize);
    const { list } = await pullCommentsPaged({
      fetcher: async (p) => {
        const j = await videosApi.getComments({
          client, targetUin, tid, page: p, pageSize,
        });
        const data = j.data || j;
        return { list: data.commentlist || data.commentList || [], total };
      },
      initialList: v.comments || [],
      totalHint: total,
      startPage,
      pageSize,
      logger,
    });
    v.comments = list;
    touched++;
    tick();
  }
  if (touched) logger.info(`[enrich] videos comment enrichment: ${touched} items`);
  return touched;
}

async function enrichShareComments({ client, targetUin, items, logger = console }) {
  let touched = 0;
  const todo = items.filter(s => {
    const id = s.id || s.shareid;
    return id && (s.commentNum || s.commentTotal || 0) > (s.comments || []).length;
  }).length;
  const tick = makeProgress(logger, 'shares', 'comments', todo);
  for (const s of items) {
    const id = s.id || s.shareid;
    const cur = (s.comments || []).length;
    const total = s.commentNum || s.commentTotal || 0;
    if (!id || total <= cur) continue;
    const pageSize = 20;
    const startPage = Math.floor(cur / pageSize);
    const { list } = await pullCommentsPaged({
      fetcher: async (p) => {
        const j = await sharesApi.getComments({
          client, targetUin, id, page: p, pageSize,
        });
        const data = j.data || j;
        return { list: data.comments || data.commentList || [], total };
      },
      initialList: s.comments || [],
      totalHint: total,
      startPage,
      pageSize,
      logger,
    });
    s.comments = list;
    touched++;
    tick();
  }
  if (touched) logger.info(`[enrich] shares comment enrichment: ${touched} items`);
  return touched;
}

/* ---- Like detail enrichment ---- */

/**
 * @param {Function} buildKey  function(item) => unikey
 * @param {boolean} countOnly  when true, do NOT fetch per-item liker lists;
 *   just normalise the like COUNT (likeTotal) already embedded in the list
 *   payload. Zero network. `likes` is left absent so a later default run can
 *   still upgrade to the full liker list.
 */
async function enrichLikes({ client, items, buildKey, label = 'item', logger = console, progressEvery = 50, countOnly = false }) {
  if (countOnly) {
    let n = 0;
    for (const it of items) {
      const c = it.likeTotal ?? it.like ?? it.likecnt ?? it.likeNum ?? it.likeNum2;
      const v = Number(c);
      if (Number.isFinite(v)) { it.likeTotal = v; n++; }
    }
    if (n) logger.info(`[enrich] ${label} likes: count-only (no liker list), ${n} counts kept`);
    return 0;
  }
  let touched = 0;
  let skipped = 0;
  // Pre-count how many items actually need a like fetch so progress is meaningful.
  const todo = items.reduce((n, it) => n + (Array.isArray(it.likes) ? 0 : 1), 0);
  if (todo > 0) {
    logger.info(`[enrich] ${label} likes: start — ${todo} to fetch, ${items.length - todo} already enriched`);
    reportProgress(logger, label, 'likes', 0, todo);
  }
  let done = 0;
  for (const it of items) {
    // Idempotency: enrichLikes is the only writer of the `likes` array, so its
    // mere presence (even empty = genuinely 0 likes) means this item was already
    // enriched. Skipping on presence (not length) prevents re-fetching the vast
    // number of 0-like items on every fill-missing run.
    if (Array.isArray(it.likes)) {
      skipped++;
      continue;
    }
    const unikey = buildKey(it);
    if (!unikey) { done++; continue; }
    try {
      const j = await likesApi.getLikeList({ client, unikey });
      const data = j && j.data || {};
      it.likes = data.like_uin_info || data.like_list || [];
      it.likeTotal = data.total ?? data.total_number ?? it.likes.length;
      touched++;
    } catch (e) {
      // Let the circuit breaker / auth failure abort the whole run; ignore the rest.
      if (e instanceof CircuitOpenError || e instanceof AuthInvalidError) throw e;
      // silently ignore failures
    }
    done++;
    reportProgress(logger, label, 'likes', done, todo);
    if (progressEvery > 0 && done % progressEvery === 0) {
      logger.info(`[enrich] ${label} likes: ${done}/${todo} (fetched=${touched})`);
    }
    if (touched > 0 && touched % 20 === 0) await randomSleep(1000);
  }
  if (touched || skipped) logger.info(`[enrich] ${label} like enrichment: ${touched} fetched, ${skipped} already enriched`);
  return touched;
}

/* ---- Per-item visitor enrichment ---- */

/**
 * Fetch per-item visitors (up to maxPages pages).
 *   appid: 311=messages, 2=blogs, 4=photos, 202=shares
 *   targetIdOf: function(item) => string targetId
 */
async function enrichSingleVisitors({
  client, targetUin, items, appid, targetIdOf, label = 'item',
  maxPages = 5, pageSize = 10, logger = console,
}) {
  let touched = 0;
  const todo = items.filter(it => !(it.custom_visitor && it.custom_visitor.list?.length > 0) && targetIdOf(it)).length;
  const tick = makeProgress(logger, label, 'visitors', todo);
  for (const it of items) {
    if (it.custom_visitor && it.custom_visitor.list?.length > 0) continue;
    const targetId = targetIdOf(it);
    if (!targetId) continue;
    tick();
    const collected = [];
    for (let p = 0; p < maxPages; p++) {
      let json;
      try {
        json = await visitorsApi.getSingleVisitors({
          client, targetUin, appid, targetId, page: p, pageSize,
        });
      } catch (e) {
        if (e instanceof CircuitOpenError || e instanceof AuthInvalidError) throw e;
        break;
      }
      const data = (json && json.data) || {};
      const list = Array.isArray(data.items) ? data.items
        : (Array.isArray(data.list) ? data.list : []);
      if (list.length === 0) break;
      collected.push(...list);
      if (data.totalNum && collected.length >= data.totalNum) break;
      await randomSleep(1000);
    }
    if (collected.length) {
      it.custom_visitor = { list: collected, total: collected.length };
      touched++;
    }
    if (touched % 20 === 0) await randomSleep(1000);
  }
  if (touched) logger.info(`[enrich] ${label} per-item visitor enrichment: ${touched} items`);
  return touched;
}

module.exports = {
  enrichMessageComments,
  enrichBlogComments,
  enrichAlbumPhotoComments,
  enrichVideoComments,
  enrichShareComments,
  enrichLikes,
  enrichSingleVisitors,
};
