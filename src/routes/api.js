'use strict';
/**
 * GET /api/sites
 * GET /api/search?q=&site=&sites=&type=&page=&limit=&sort=&dedupe=
 * GET /api/comics/:slug?site=            (site opsional, fallback ke sumber lain)
 * GET /api/comics/:slug/chapters?site=
 * GET /api/chapters/:chapterId/pages?site=
 * GET /api/image?url=&site=              (proxy gambar, melewati hotlink protection)
 * GET /api/cache                          (statistik cache)
 */
const express = require('express');
const axios = require('axios');
const registry = require('../plugins/registry');
const { searchNovels, getCacheStats: novelCacheStats } = require('../novel/client');
const { AppError } = require('../lib/errors');
const { assertPublicUrl } = require('../lib/util');
const { UA, curlImage, cacheStats: httpCacheStats } = require('../lib/http');
const { MAX_IMAGE_BYTES, contentLengthTooLarge, formatBytes } = require('../lib/limits');
const { isValidKey, keyFromRequest, AUTH_REQUIRED } = require('../lib/auth');
const { signImageUrl, verifyImageRequest } = require('../lib/signedUrl');
const {
  GENRES,
  parseSiteList,
  parseGenreParam,
  genresMatch,
  cleanGenreList,
  normalizeGenreKey,
  scoreTitle,
  sortResults,
  dedupeResults,
} = require('../lib/search');

const router = express.Router();
const ok = (res, data) => res.json({ success: true, data });
const imageProxy = (url, site) => {
  const signed = signImageUrl(url, site || '');
  const signature = signed ? `&exp=${signed.exp}&sig=${encodeURIComponent(signed.sig)}` : '';
  return `/api/image?url=${encodeURIComponent(url)}${site ? `&site=${encodeURIComponent(site)}` : ''}${signature}`;
};

function parsePositiveInt(value, { name, fallback = null, min = 1, max = 100000 } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) {
    throw new AppError(`${name} harus berupa angka bulat`, 400, 'BAD_REQUEST');
  }
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new AppError(`${name} harus antara ${min} dan ${max}`, 400, 'BAD_REQUEST');
  }
  return number;
}

function parseChoice(value, allowed, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).toLowerCase();
  if (!allowed.includes(text)) {
    throw new AppError(`${name} harus salah satu dari: ${allowed.join(', ')}`, 400, 'BAD_REQUEST');
  }
  return text;
}

function parseBoolean(value, fallback, name = 'parameter') {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  throw new AppError(`${name} harus "1"/"0" atau "true"/"false"`, 400, 'BAD_REQUEST');
}

function normalizeComicResult(comic, query) {
  const scored = scoreTitle(comic.title, query);
  return {
    type: 'comic',
    id: comic.id,
    title: comic.title,
    url: comic.url,
    cover: comic.cover || null,
    site: comic.site,
    source: comic.site,
    status: comic.status || undefined,
    format: comic.type || undefined,
    genres: cleanGenreList(comic.genres),
    score: comic.score ?? scored.score,
    matchedTerms: comic.matchedTerms ?? scored.matchedTerms,
    totalTerms: comic.totalTerms ?? scored.totalTerms,
  };
}

function normalizeNovelResult(novel, query) {
  const scored = scoreTitle(novel.title, query);
  return {
    type: 'novel',
    id: novel.id,
    slug: novel.slug,
    title: novel.title,
    url: novel.url,
    description: novel.description || '',
    chapterCount: novel.chapterCount || 0,
    cover: novel.cover || null,
    coverProxy: novel.coverProxy || null,
    genres: cleanGenreList(novel.genres),
    site: 'sakuranovel',
    source: 'Sakuranovel',
    score: scored.score,
    matchedTerms: scored.matchedTerms,
    totalTerms: scored.totalTerms,
  };
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref?.();
  });
}

async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return list;
  let index = 0;
  const size = Math.max(1, Math.min(Number(limit) || 1, list.length));
  const workers = Array.from({ length: size }, async () => {
    while (index < list.length) {
      const current = index;
      index += 1;
      await fn(list[current], current);
    }
  });
  await Promise.all(workers);
  return list;
}

// Sebagian sumber tidak menaruh genre di kartu hasil pencarian, jadi saat
// filter genre aktif kita lengkapi best-effort dari halaman detail (maks 12
// kandidat + batas waktu) agar filter tetap berguna tanpa memperlambat request.
const GENRE_ENRICH_MAX = Math.max(0, Number(process.env.GENRE_ENRICH_MAX || 12));
const GENRE_ENRICH_BUDGET_MS = Math.max(0, Number(process.env.GENRE_ENRICH_BUDGET_MS || 4500));

async function enrichComicGenres(items) {
  if (!Array.isArray(items) || !items.length || !GENRE_ENRICH_MAX) return;
  const candidates = items
    .filter((item) => item.type === 'comic' && (!item.genres || !item.genres.length))
    .sort((a, b) => (b.score || 0) - (a.score || 0))
    .slice(0, GENRE_ENRICH_MAX);
  if (!candidates.length) return;

  const work = mapLimit(candidates, 4, async (item) => {
    try {
      const detail = await registry.comic(item.id, item.site);
      const genres = cleanGenreList(detail && detail.genres);
      if (genres.length) item.genres = genres;
    } catch {
      // genre opsional; item tanpa genre akan tersaring bila filter aktif
    }
  });
  if (GENRE_ENRICH_BUDGET_MS > 0) {
    await Promise.race([work, sleep(GENRE_ENRICH_BUDGET_MS)]);
  } else {
    await work;
  }
}

// Batas waktu total satu request gambar (termasuk redirect dan fallback curl).
const IMAGE_TIMEOUT_MS = Math.max(5000, Number(process.env.IMAGE_TIMEOUT_MS || 30000));
// Mode quick=1 untuk saran pencarian: jangan menunggu situs yang lambat.
const parsedQuickTimeout = Number(process.env.SEARCH_QUICK_TIMEOUT_MS || 1500);
const QUICK_SEARCH_TIMEOUT_MS =
  Number.isFinite(parsedQuickTimeout) && parsedQuickTimeout >= 300
    ? Math.floor(parsedQuickTimeout)
    : 1500;

router.get('/sites', (req, res) => ok(res, registry.sites()));

router.get('/genres', (req, res) => {
  const items = GENRES.map((name) => ({
    name,
    slug: normalizeGenreKey(name).replace(/\s+/g, '-'),
  }));
  return ok(res, { items, total: items.length });
});

router.get('/cache', (req, res) =>
  ok(res, {
    http: httpCacheStats(),
    comics: registry.cacheStats(),
    novel: novelCacheStats(),
  }),
);

router.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) throw new AppError('Parameter q wajib diisi', 400, 'BAD_REQUEST');
  if (q.length > 120) throw new AppError('q maksimal 120 karakter', 400, 'BAD_REQUEST');
  if (/[<>\0]/.test(q)) {
    throw new AppError('q mengandung karakter yang tidak diizinkan', 400, 'BAD_REQUEST');
  }

  const page = parsePositiveInt(req.query.page, { name: 'page', fallback: 1, max: 100000 });
  const limit = parsePositiveInt(req.query.limit, { name: 'limit', fallback: null, max: 100 });
  const type = parseChoice(req.query.type, ['comic', 'novel', 'all'], 'comic', 'type');
  const sort = parseChoice(
    req.query.sort,
    ['relevance', 'title', 'site', 'type'],
    'relevance',
    'sort',
  );
  const dedupe = parseBoolean(req.query.dedupe, true, 'dedupe');
  const quick = parseBoolean(req.query.quick, false, 'quick');
  const sites = parseSiteList(req.query.sites ?? req.query.site);
  const genres = parseGenreParam(req.query.genres ?? req.query.genre);
  const genreMode = parseChoice(
    req.query.genreMode ?? req.query.genre_mode,
    ['any', 'all'],
    'any',
    'genreMode',
  );
  const started = Date.now();

  const collected = [];
  const siteReport = [];
  let comicError = null;
  let novelError = null;

  const wantsComic = type === 'comic' || type === 'all';
  const wantsNovel =
    type === 'novel' ||
    (type === 'all' && (!sites.length || sites.includes('sakuranovel')));

  const tasks = [];

  if (wantsComic) {
    const comicSites = type === 'all' ? sites.filter((site) => site !== 'sakuranovel') : sites;
    if (type !== 'all' || !sites.length || comicSites.length) {
      tasks.push(
        registry
          .search(
            q,
            comicSites.join(','),
            page,
            quick ? { timeoutMs: QUICK_SEARCH_TIMEOUT_MS } : undefined,
          )
          .then((data) => {
            collected.push(...data.results.map((comic) => normalizeComicResult(comic, q)));
            siteReport.push(...data.sites);
          })
          .catch((error) => {
            comicError = error;
          }),
      );
    }
  }

  if (wantsNovel) {
    tasks.push(
      searchNovels(q, {
        page,
        limit: 20,
        sort: sort === 'title' ? 'title' : 'relevance',
        genres,
        genreMode,
      })
        .then((data) => {
          collected.push(...data.items.map((novel) => normalizeNovelResult(novel, q)));
          siteReport.push({ site: 'sakuranovel', ok: true, count: data.items.length });
        })
        .catch((error) => {
          novelError = error;
          siteReport.push({
            site: 'sakuranovel',
            ok: false,
            error: error.message,
            code: error.code,
          });
        }),
    );
  }

  await Promise.all(tasks);

  if (type === 'comic' && comicError) throw comicError;
  if (type === 'novel' && novelError) throw novelError;
  if (type === 'all' && comicError && novelError) throw comicError;

  if (genres.length) await enrichComicGenres(collected);
  const filtered = genres.length
    ? collected.filter((item) => genresMatch(item.genres, genres, genreMode))
    : collected;

  const deduped = dedupe ? dedupeResults(filtered) : filtered;
  const sorted = sortResults(deduped, sort);
  const results = limit ? sorted.slice(0, limit) : sorted;
  results.forEach((item) => {
    if (item.type === 'comic' && item.cover) {
      item.coverProxy = imageProxy(item.cover, item.site);
    }
  });

  return ok(res, {
    query: q,
    type,
    page,
    total: results.length,
    totalBeforeDedupe: filtered.length,
    results,
    sites: siteReport,
    meta: {
      sort,
      dedupe,
      quick,
      limit,
      sites: sites.length ? sites : 'all',
      genres: genres.length ? genres : null,
      genreMode: genres.length ? genreMode : null,
      durationMs: Date.now() - started,
      errors: {
        comics: comicError
          ? { error: comicError.message, code: comicError.code }
          : null,
        novels: novelError
          ? { error: novelError.message, code: novelError.code }
          : null,
      },
    },
  });
});


router.get('/comics/:slug', async (req, res) => {
  const data = await registry.comic(req.params.slug, req.query.site);
  if (data.cover) data.coverProxy = imageProxy(data.cover, data.site);
  ok(res, data);
});

router.get('/comics/:slug/chapters', async (req, res) => {
  ok(res, await registry.chapters(req.params.slug, req.query.site));
});

router.get('/chapters/:chapterId/pages', async (req, res) => {
  const data = await registry.pages(req.params.chapterId, req.query.site);
  data.proxy = data.pages.map((u) => imageProxy(u, data.site));
  ok(res, data);
});

router.get('/image', async (req, res) => {
  // <img> tidak bisa mengirim header, jadi izinkan tanda tangan URL yang sah.
  // Kunci API tetap diterima untuk pemakaian langsung (curl/Postman).
  if (AUTH_REQUIRED && !verifyImageRequest(req) && !isValidKey(keyFromRequest(req))) {
    throw new AppError(
      'URL gambar tidak memiliki tanda tangan yang sah atau sudah kedaluwarsa',
      401,
      'UNAUTHORIZED',
    );
  }

  let target = String(req.query.url || '');
  let site = req.query.site ? registry.getPlugin(req.query.site) : null;

  const deadline = Date.now() + IMAGE_TIMEOUT_MS;
  const remaining = () => Math.max(0, deadline - Date.now());
  const tooLarge = () =>
    new AppError(
      `Gambar melebihi batas ${formatBytes(MAX_IMAGE_BYTES)}`,
      413,
      'PAYLOAD_TOO_LARGE',
    );
  const timeout = () => new AppError('Waktu pengambilan gambar habis', 504, 'TIMEOUT');

  // ikuti redirect manual (maks 3x) sambil memeriksa tiap tujuan agar tidak bisa diarahkan ke jaringan internal
  for (let hop = 0; hop <= 3; hop++) {
    if (remaining() <= 0) throw timeout();

    const u = await assertPublicUrl(target);
    const referer = site ? site.host + '/' : u.origin + '/';

    let upstream = null;
    try {
      upstream = await axios.get(u.href, {
        responseType: 'stream',
        timeout: Math.max(1, Math.min(20000, remaining())),
        maxRedirects: 0,
        validateStatus: () => true,
        headers: { 'User-Agent': UA, Referer: referer, Accept: 'image/*,*/*;q=0.8' },
      });
    } catch {
      upstream = null;
    }

    if (upstream) {
      if (upstream.status >= 300 && upstream.status < 400 && upstream.headers.location) {
        upstream.data.destroy();
        target = new URL(upstream.headers.location, u).href;
        continue;
      }
      if (upstream.status < 400) {
        const type = String(upstream.headers['content-type'] || '');
        if (!type.startsWith('image/')) {
          upstream.data.destroy();
          throw new AppError('URL bukan gambar', 415, 'BAD_REQUEST');
        }
        if (contentLengthTooLarge(upstream.headers)) {
          upstream.data.destroy();
          throw tooLarge();
        }

        res.setHeader('Content-Type', type);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        const declared = Number(upstream.headers['content-length']);
        if (Number.isFinite(declared) && declared > 0) {
          res.setHeader('Content-Length', String(declared));
        }

        // Timer total: hentikan stream kalau melewati deadline, bukan hanya
        // mengandalkan timeout axios (yang berhenti setelah response diterima).
        const timer = setTimeout(() => {
          upstream.data.destroy();
          res.destroy();
        }, remaining());
        timer.unref?.();

        let received = 0;
        upstream.data.on('data', (chunk) => {
          received += chunk.length;
          if (received <= MAX_IMAGE_BYTES) return;
          upstream.data.destroy();
          if (!res.headersSent) {
            res.removeHeader('Content-Type');
            res.removeHeader('Content-Length');
            res.status(413).json({
              success: false,
              error: `Gambar melebihi batas ${formatBytes(MAX_IMAGE_BYTES)}`,
              code: 'PAYLOAD_TOO_LARGE',
            });
          } else {
            res.destroy();
          }
        });
        upstream.data.on('end', () => clearTimeout(timer));
        upstream.data.on('error', () => res.destroy());
        res.on('close', () => {
          clearTimeout(timer);
          upstream.data.destroy();
        });
        upstream.data.pipe(res);
        return;
      }
      upstream.data.destroy();
    }

    // axios kena Cloudflare/403 atau error jaringan -> coba curl (TLS fingerprint berbeda)
    if (remaining() <= 0) throw timeout();
    const viaCurl = await curlImage(u.href, {
      referer,
      timeout: Math.max(1, Math.min(20000, remaining())),
      maxBytes: MAX_IMAGE_BYTES,
    });
    if (!viaCurl) {
      throw new AppError(
        `Gambar tidak bisa diambil${upstream ? ` (HTTP ${upstream.status})` : ''}`,
        502, 'UPSTREAM_ERROR',
      );
    }
    if (viaCurl.tooLarge || contentLengthTooLarge(viaCurl.headers) || viaCurl.body.length > MAX_IMAGE_BYTES) {
      throw tooLarge();
    }
    if (viaCurl.status >= 300 && viaCurl.status < 400 && viaCurl.headers.location) {
      target = new URL(viaCurl.headers.location, u).href;
      continue;
    }
    if (viaCurl.status >= 400) {
      throw new AppError(`Gambar tidak bisa diambil (HTTP ${viaCurl.status})`, 502, 'UPSTREAM_ERROR');
    }
    const type = String(viaCurl.headers['content-type'] || '');
    if (!type.startsWith('image/')) {
      throw new AppError('URL bukan gambar', 415, 'BAD_REQUEST');
    }
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(viaCurl.body);
    return;
  }
  throw new AppError('Terlalu banyak redirect saat mengambil gambar', 502, 'UPSTREAM_ERROR');
});

module.exports = router;
