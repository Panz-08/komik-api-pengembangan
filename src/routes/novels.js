'use strict';

const express = require('express');
const { BASE_URL, SOURCE_NAME, CREATOR } = require('../novel/config');
const {
  badRequest,
  cleanSearch,
  parsePage,
  parseLimit,
  parseOrder,
} = require('../novel/util');
const { parseGenreParam } = require('../lib/search');
const {
  coverTitle,
  resolveNovelCover,
  resolveNovelMeta,
  fetchCoverBytes,
  generateCoverSvg,
} = require('../novel/cover');
const {
  SOURCE,
  listNovels,
  getNovelDetail,
  listChapters,
  searchChapters,
  getChapter,
  getChapterNeighbors,
  getLatestChapters,
  searchNovels,
  listGenres,
  getStats,
  randomNovel,
  randomChapter,
} = require('../novel/client');

const router = express.Router();

const SOURCE_META = {
  source: SOURCE_NAME,
  sourceUrl: BASE_URL,
  creator: CREATOR,
};

const asyncRoute = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

function sendData(res, data, meta = {}, { maxAge = 300 } = {}) {
  const revalidate = Math.max(maxAge, 60);
  res.setHeader(
    'Cache-Control',
    `public, max-age=0, s-maxage=${maxAge}, stale-while-revalidate=${revalidate}`,
  );
  res.setHeader(
    'CDN-Cache-Control',
    `public, s-maxage=${maxAge}, stale-while-revalidate=${revalidate}`,
  );
  res.setHeader('X-Data-Source', SOURCE_NAME);
  res.setHeader('X-API-Creator', CREATOR);

  return res.json({
    success: true,
    data,
    meta: {
      ...SOURCE_META,
      generatedAt: new Date().toISOString(),
      ...meta,
    },
  });
}

function cacheMeta(result, extra = {}) {
  return {
    cached: Boolean(result.cached),
    stale: Boolean(result.stale),
    cacheAgeSeconds: result.ageMs ? Math.floor(result.ageMs / 1000) : 0,
    ...extra,
  };
}

function setPaginationLinks(req, res, pagination) {
  if (!pagination) return;

  const pageUrl = (page) => {
    const url = new URL(req.originalUrl, `${req.protocol}://${req.get('host')}`);
    url.searchParams.set('page', String(page));
    return url.href;
  };

  const links = {};
  if (pagination.hasPrev) links.prev = pageUrl(pagination.page - 1);
  if (pagination.hasNext) links.next = pageUrl(pagination.page + 1);
  if (pagination.totalPages) {
    links.first = pageUrl(1);
    links.last = pageUrl(pagination.totalPages);
  }

  if (Object.keys(links).length) res.links(links);
}

function parseSort(value) {
  const sort = String(value || 'popular').toLowerCase();
  if (!['popular', 'newest', 'title'].includes(sort)) {
    throw badRequest('sort harus "popular", "newest", atau "title"');
  }
  return sort;
}

function parseGenreMode(value) {
  if (value === undefined || value === null || value === '') return 'any';
  const mode = String(value).trim().toLowerCase();
  if (mode !== 'any' && mode !== 'all') {
    throw badRequest('genreMode harus "any" atau "all"');
  }
  return mode;
}

function parseGenreFilters(query) {
  const genres = parseGenreParam(query.genres ?? query.genre);
  const genreMode = parseGenreMode(query.genreMode ?? query.genre_mode ?? query.mode);
  return { genres, genreMode };
}

function parseSeed(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (!/^\d{1,10}$/.test(text)) {
    throw badRequest('seed harus berupa angka bulat 0 sampai 4294967295');
  }
  const seed = Number(text);
  if (!Number.isSafeInteger(seed) || seed > 4294967295) {
    throw badRequest('seed harus berupa angka bulat 0 sampai 4294967295');
  }
  return seed;
}

function parseBoolean(value, fallback = true) {
  if (value === undefined || value === null || value === '') return fallback;
  const text = String(value).toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  throw badRequest('content harus "1"/"0" atau "true"/"false"');
}

/** GET /api/novels */
router.get(
  '/',
  asyncRoute(async (req, res) => {
    const page = parsePage(req.query.page, 1);
    const limit = parseLimit(req.query.limit, 20, 100);
    const search = cleanSearch(req.query.q ?? req.query.search ?? '');
    const sort = parseSort(req.query.sort);
    const { genres, genreMode } = parseGenreFilters(req.query);

    const result = await listNovels({ page, limit, search, sort, genres, genreMode });
    const { cached, stale: _stale, ageMs, ...data } = result;

    setPaginationLinks(req, res, data.pagination);
    return sendData(
      res,
      data,
      cacheMeta(result, {
        query: search || null,
        sort,
        genres: genres.length ? genres : null,
        genreMode: genres.length ? genreMode : null,
      }),
      { maxAge: 300 },
    );
  }),
);

/** GET /api/novels/search */
router.get(
  '/search',
  asyncRoute(async (req, res) => {
    const query = cleanSearch(req.query.q ?? req.query.search ?? '');
    if (!query) throw badRequest('Parameter q wajib diisi');

    const page = parsePage(req.query.page, 1);
    const limit = parseLimit(req.query.limit, 20, 50);
    const rawSort = String(req.query.sort || 'relevance').toLowerCase();
    const sort = ['relevance', 'popular', 'newest', 'title'].includes(rawSort)
      ? rawSort
      : (() => {
          throw badRequest('sort harus "relevance", "popular", "newest", atau "title"');
        })();
    const { genres, genreMode } = parseGenreFilters(req.query);

    const result = await searchNovels(query, { page, limit, sort, genres, genreMode });
    const { cached, stale: _stale, ageMs, ...data } = result;

    setPaginationLinks(req, res, data.pagination);
    return sendData(
      res,
      data,
      cacheMeta(result, {
        query,
        sort,
        genres: genres.length ? genres : null,
        genreMode: genres.length ? genreMode : null,
      }),
      { maxAge: 120 },
    );
  }),
);

/** GET /api/novels/cover/:slug */
router.get(
  '/cover/:slug',
  asyncRoute(async (req, res) => {
    const slug = String(req.params.slug || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,119}$/i.test(slug)) {
      throw badRequest('Slug novel tidak valid');
    }

    const requestedTitle =
      typeof req.query.title === 'string'
        ? req.query.title
            .replace(/[\u0000-\u001f\u007f]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 160)
        : '';
    const title = requestedTitle || coverTitle(slug);

    let real = null;
    let source = 'sakuranovel';
    try {
      const resolved = await resolveNovelCover(slug, {
        title,
        timeout: 1800,
      });
      if (resolved && resolved.url) {
        source = resolved.source || source;
        real = await fetchCoverBytes(resolved.url, { timeout: 6000 });
      }
    } catch {
      real = null;
    }

    if (real && real.buffer && real.buffer.length) {
      res.setHeader('Content-Type', real.type);
      res.setHeader(
        'Cache-Control',
        'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400',
      );
      res.setHeader('Content-Length', String(real.buffer.length));
      res.setHeader('X-Cover-Source', source);
      return res.end(real.buffer);
    }

    const svg = generateCoverSvg({ title, slug });
    const buffer = Buffer.from(svg, 'utf8');
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader(
      'Cache-Control',
      'public, max-age=300, s-maxage=600, stale-while-revalidate=60',
    );
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('X-Cover-Source', 'generated');
    return res.end(buffer);
  }),
);

/** GET /api/novels/latest */
router.get(
  '/latest',
  asyncRoute(async (req, res) => {
    const page = parsePage(req.query.page, 1);
    const limit = parseLimit(req.query.limit, 20, 100);

    const result = await getLatestChapters({ page, limit });
    const { cached, stale: _stale, ageMs, ...data } = result;

    setPaginationLinks(req, res, data.pagination);
    return sendData(res, data, cacheMeta(result), { maxAge: 60 });
  }),
);

/** GET /api/novels/genres */
router.get(
  '/genres',
  asyncRoute(async (req, res) => {
    const limit = parseLimit(req.query.limit, 50, 100);
    const result = await listGenres({ limit });
    const { cached, stale: _stale, ageMs, ...data } = result;

    return sendData(res, data, cacheMeta(result), { maxAge: 3600 });
  }),
);

/** GET /api/novels/stats */
router.get(
  '/stats',
  asyncRoute(async (req, res) => {
    const result = await getStats();
    const { cached, stale: _stale, ageMs, ...data } = result;

    return sendData(res, data, cacheMeta(result), { maxAge: 300 });
  }),
);

/** GET /api/novels/random?seed=123&limit=20 */
router.get(
  '/random',
  asyncRoute(async (req, res) => {
    const limit = parseLimit(req.query.limit, 20, 50);
    const seed = parseSeed(req.query.seed);
    const result = await randomNovel({ limit, seed });
    const { cached, stale: _stale, ageMs, item, ...rest } = result;

    return sendData(
      res,
      item,
      cacheMeta(result, {
        random: {
          seed: rest.seed,
          page: rest.page,
          total: rest.total,
          totalPages: rest.totalPages,
        },
      }),
      { maxAge: 0 },
    );
  }),
);

/** GET /api/novels/:idOrSlug/random-chapter?seed=123 */
router.get(
  '/:idOrSlug/random-chapter',
  asyncRoute(async (req, res) => {
    const seed = parseSeed(req.query.seed);
    const result = await randomChapter(req.params.idOrSlug, { seed });
    const { cached, stale: _stale, ageMs, ...data } = result;

    return sendData(
      res,
      { novel: data.novel, chapter: data.chapter },
      cacheMeta(result, {
        random: {
          seed: data.seed,
          page: data.page,
          total: data.total,
          totalPages: data.totalPages,
        },
      }),
      { maxAge: 0 },
    );
  }),
);

/** GET /api/novels/source */
router.get(
  '/source',
  asyncRoute(async (req, res) => {
    return sendData(
      res,
      {
        ...SOURCE,
        creator: CREATOR,
        note:
          'Menyediakan metadata, daftar chapter, excerpt, dan teks chapter dalam bentuk ' +
          'paragraf biasa. Teks asli tetap milik Sakuranovel dan penerjemahnya.',
      },
      {},
      { maxAge: 3600 },
    );
  }),
);

/** GET /api/novels/chapters/:id/neighbors */
router.get(
  '/chapters/:id/neighbors',
  asyncRoute(async (req, res) => {
    const result = await getChapterNeighbors(req.params.id);
    const { cached, stale: _stale, ageMs, item } = result;

    return sendData(res, item, cacheMeta(result), { maxAge: 60 });
  }),
);

/** GET /api/novels/chapters/:id?content=1 */
router.get(
  '/chapters/:id',
  asyncRoute(async (req, res) => {
    const includeContent = parseBoolean(req.query.content, true);
    const result = await getChapter(req.params.id, { includeContent });
    const { cached, stale: _stale, ageMs, item } = result;

    return sendData(res, item, cacheMeta(result, { content: includeContent }), {
      maxAge: 600,
    });
  }),
);

/** GET /api/novels/:idOrSlug/chapters/search?q=kata&page=1&limit=20&order=desc */
router.get(
  '/:idOrSlug/chapters/search',
  asyncRoute(async (req, res) => {
    const query = cleanSearch(req.query.q ?? req.query.search ?? '');
    if (!query) throw badRequest('Parameter q wajib diisi');

    const page = parsePage(req.query.page, 1);
    const limit = parseLimit(req.query.limit, 20, 100);
    const order = parseOrder(req.query.order, 'desc');

    const result = await searchChapters(req.params.idOrSlug, query, { page, limit, order });
    const { cached, stale: _stale, ageMs, ...data } = result;

    setPaginationLinks(req, res, data.pagination);
    return sendData(res, data, cacheMeta(result, { query, order }), { maxAge: 120 });
  }),
);

/** GET /api/novels/:idOrSlug/chapters */
router.get(
  '/:idOrSlug/chapters',
  asyncRoute(async (req, res) => {
    const page = parsePage(req.query.page, 1);
    const limit = parseLimit(req.query.limit, 50, 100);
    const order = parseOrder(req.query.order, 'desc');

    const result = await listChapters(req.params.idOrSlug, { page, limit, order });
    const { cached, stale: _stale, ageMs, ...data } = result;

    setPaginationLinks(req, res, data.pagination);
    return sendData(res, data, cacheMeta(result, { order }), { maxAge: 120 });
  }),
);

/** GET /api/novels/:idOrSlug */
router.get(
  '/:idOrSlug',
  asyncRoute(async (req, res) => {
    const result = await getNovelDetail(req.params.idOrSlug);
    const { cached, stale: _stale, ageMs, ...data } = result;

    return sendData(res, data, cacheMeta(result), { maxAge: 180 });
  }),
);

module.exports = router;
