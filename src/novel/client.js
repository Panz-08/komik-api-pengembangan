'use strict';

const {
  BASE_URL,
  API_PREFIX,
  SOURCE_ID,
  SOURCE_NAME,
  CACHE_TTL_SECONDS,
  CACHE_STALE_TTL_SECONDS,
  CACHE_MAX_ENTRIES,
  UPSTREAM_TIMEOUT_MS,
  USER_AGENT,
  EXCERPT_MAX_LENGTH,
} = require('./config');
const { AppError } = require('../lib/errors');
const { TTLCache } = require('./cache');
const { imageProxy } = require('../lib/imageUrl');
const { cleanGenreList, parseGenreParam, genresMatch } = require('../lib/search');
const {
  coverEndpoint,
  rememberNovel,
  resolveNovelMeta,
  peekNovelMeta,
  applyNovelMeta,
} = require('./cover');
const {
  stripHtml,
  truncateText,
  htmlToParagraphs,
  wordCount,
  notFound,
  badRequest,
} = require('./util');
const { fetchMirrorChapter } = require('./chapterMirror');
const { fetchSakuraChapter } = require('./chapterPage');

const cache = new TTLCache({
  max: CACHE_MAX_ENTRIES,
  ttl: CACHE_TTL_SECONDS * 1000,
  staleTtl: CACHE_STALE_TTL_SECONDS * 1000,
});
const inflight = new Map();

async function mapLimit(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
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

function pickTermCover(term) {
  const candidates = [
    term?.cover,
    term?.coverUrl,
    term?.image,
    term?.jetpack_featured_media_url,
    term?.yoast_head_json?.og_image?.[0]?.url,
    term?._embedded?.['wp:featuredmedia']?.[0]?.source_url,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return null;
}

function novelTermGenres(term) {
  const values = [];
  for (const field of ['genres', 'genre', 'genreNames']) {
    if (term && term[field] !== undefined) values.push(term[field]);
  }
  const taxonomy = term && term.taxonomy;
  if (taxonomy && typeof taxonomy === 'object') {
    for (const key of ['genre', 'genres', 'Genre', 'Genres']) {
      if (taxonomy[key] !== undefined) values.push(taxonomy[key]);
    }
  }
  const embedded = term && term._embedded && term._embedded['wp:term'];
  if (Array.isArray(embedded)) {
    for (const group of embedded) {
      if (!Array.isArray(group)) continue;
      for (const item of group) {
        if (item && /genre/i.test(String(item.taxonomy || ''))) values.push(item.name);
      }
    }
  }
  return cleanGenreList(values);
}

async function enrichNovels(items, { resolve = true, budget = 1800, timeout = undefined, concurrency = 6 } = {}) {
  if (!Array.isArray(items) || !items.length) return items;
  const pending = [];
  for (const novel of items) {
    if (!novel || !novel.slug) continue;
    const cached = peekNovelMeta(novel.slug);
    if (cached) {
      applyNovelMeta(novel, cached);
    } else if (resolve) {
      pending.push(novel);
    }
  }
  if (!pending.length) return items;

  const work = mapLimit(pending, concurrency, async (novel) => {
    try {
      const meta = await resolveNovelMeta(novel.slug, { title: novel.title, timeout });
      applyNovelMeta(novel, meta);
    } catch {
      // cover/genre opsional; jangan gagalkan data novel
    }
  });
  await Promise.race([work, sleep(Math.max(0, Number(budget) || 0))]);
  return items;
}

function filterNovelsByGenre(items, genres, mode = 'any') {
  const wanted = Array.isArray(genres) ? genres : parseGenreParam(genres);
  if (!wanted.length) return items;
  return items.filter((item) => genresMatch(item.genres, wanted, mode));
}


const SOURCE = {
  id: SOURCE_ID,
  name: SOURCE_NAME,
  type: 'novel',
  baseUrl: BASE_URL,
  api: `${BASE_URL}${API_PREFIX}`,
};

const SERIES_FIELDS = 'id,name,slug,link,count,description';
const CHAPTER_LIST_FIELDS = 'id,slug,link,title,date,modified,seri,featured_media';
const CHAPTER_META_FIELDS = 'id,slug,link,title,date,modified,excerpt,seri,featured_media';
const CHAPTER_DETAIL_FIELDS = `${CHAPTER_META_FIELDS},content`;

const SORTS = {
  popular: { orderby: 'count', order: 'desc' },
  newest: { orderby: 'id', order: 'desc' },
  title: { orderby: 'name', order: 'asc' },
};

const SEARCH_SORTS = {
  // Endpoint `seri` (taksonomi WordPress) tidak menerima orderby=relevance.
  // Relevansi tetap dihitung di sisi API dari skor judul.
  relevance: { orderby: 'count', order: 'desc' },
  ...SORTS,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function buildUrl(endpoint, params = {}) {
  const safeEndpoint = String(endpoint || '')
    .replace(/^\/+/, '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  const url = new URL(`${API_PREFIX}/${safeEndpoint}`, `${BASE_URL}/`);

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }

  return url;
}

function isCloudflareChallenge(body, headers) {
  const mitigated = String(headers.get('cf-mitigated') || '').toLowerCase();
  if (mitigated === 'challenge') return true;

  const text = String(body || '').slice(0, 30_000);
  return /<title>\s*just a moment|attention required|cf-chl|challenge-platform|enable javascript and cookies to continue|performing security verification/i.test(
    text,
  );
}

function parseTotal(headers, key) {
  const value = Number(headers.get(key));
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function safeJson(body) {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

async function fetchUpstream(url, { ttl = CACHE_TTL_SECONDS, retries = 1, key, page = null }) {
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let response;
    try {
      response = await fetch(url, {
        method: 'GET',
        redirect: 'follow',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        headers: {
          Accept: 'application/json',
          'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
          'User-Agent': USER_AGENT,
        },
      });
    } catch (error) {
      lastError = new AppError(
        'Tidak bisa menghubungi Sakuranovel. Coba lagi beberapa saat.',
        503,
        'UPSTREAM_UNAVAILABLE',
        true,
      );
      if (attempt < retries) {
        await sleep(300 * (attempt + 1));
        continue;
      }
      throw lastError;
    }

    const body = await response.text();

    if (isCloudflareChallenge(body, response.headers)) {
      throw new AppError(
        'Sakuranovel menolak request dari IP ini lewat Cloudflare. API ini tidak melakukan bypass; gunakan hosting/region lain atau minta akses resmi ke pengelola.',
        503,
        'UPSTREAM_BLOCKED',
        true,
      );
    }

    if (response.status === 404) {
      throw notFound('Data tidak ditemukan di Sakuranovel');
    }

    if (response.status === 400) {
      const parsed = safeJson(body);
      if (
        parsed?.code === 'rest_post_invalid_page_number' ||
        /invalid page number/i.test(String(parsed?.message || ''))
      ) {
        throw notFound('Halaman tidak ditemukan');
      }
      throw badRequest('Parameter request tidak diterima oleh Sakuranovel');
    }

    if (response.status === 401 || response.status === 403) {
      throw new AppError(
        `Sakuranovel menolak request (HTTP ${response.status}). API ini tidak melakukan bypass.`,
        503,
        'UPSTREAM_BLOCKED',
        true,
      );
    }

    if (response.status === 429 || response.status >= 500) {
      lastError = new AppError(
        `Sakuranovel sedang tidak bisa diakses (HTTP ${response.status}).`,
        503,
        'UPSTREAM_UNAVAILABLE',
        true,
      );
      if (attempt < retries) {
        const retryAfter = Number(response.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter)
          ? Math.min(retryAfter * 1000, 3000)
          : 350 * (attempt + 1);
        await sleep(waitMs);
        continue;
      }
      throw lastError;
    }

    if (!response.ok) {
      throw new AppError(
        `Sakuranovel mengembalikan HTTP ${response.status}.`,
        502,
        'UPSTREAM_ERROR',
        response.status >= 500,
      );
    }

    const data = safeJson(body);
    if (data === null) {
      throw new AppError(
        'Respons Sakuranovel tidak valid (bukan JSON).',
        502,
        'UPSTREAM_INVALID',
        true,
      );
    }

    const total = parseTotal(response.headers, 'x-wp-total');
    const totalPages = parseTotal(response.headers, 'x-wp-totalpages');
    const requestedPage = Number(page);
    if (
      Number.isInteger(requestedPage) &&
      requestedPage > 1 &&
      totalPages !== null &&
      requestedPage > Math.max(totalPages, 1)
    ) {
      throw notFound('Halaman tidak ditemukan');
    }

    const result = {
      data,
      total,
      totalPages,
      cached: false,
    };

    cache.set(key, result, ttl * 1000);
    return result;
  }

  throw lastError || new AppError('Gagal mengambil data dari Sakuranovel', 502, 'UPSTREAM_ERROR', true);
}

/** Refresh entri stale di belakang tanpa menahan response ke client. */
function refreshInBackground(key, task) {
  if (inflight.has(key)) return;
  const refresh = Promise.resolve()
    .then(task)
    .catch(() => {})
    .finally(() => inflight.delete(key));
  inflight.set(key, refresh);
}

async function request(endpoint, params = {}, options = {}) {
  const { ttl = CACHE_TTL_SECONDS, retries = 1, cacheKey = null } = options;

  const url = buildUrl(endpoint, params);
  const key = cacheKey || url.href;
  const cached = cache.get(key);

  if (cached && !cached.stale) {
    return {
      ...cached.value,
      cached: true,
      ageMs: cached.ageMs,
    };
  }

  // Stale-while-revalidate: data lama tetap dikirim, refresh jalan di belakang.
  if (cached && cached.stale) {
    refreshInBackground(key, () => fetchUpstream(url, { ttl, retries, key, page: params.page }));
    return {
      ...cached.value,
      cached: true,
      stale: true,
      ageMs: cached.ageMs,
    };
  }

  const pending = inflight.get(key);
  if (pending) {
    const result = await pending;
    return { ...result, cached: true, shared: true };
  }

  const task = fetchUpstream(url, { ttl, retries, key, page: params.page });
  inflight.set(key, task);
  try {
    return await task;
  } finally {
    inflight.delete(key);
  }
}

function chapterNumber(title) {
  const text = stripHtml(title);
  const match =
    text.match(/(?:chapter|chap|ch|bab|episode|eps)\.?\s*([0-9]+(?:[.,][0-9]+)?)/i) ||
    text.match(/\b([0-9]+(?:[.,][0-9]+)?)\b/);
  if (!match) return null;

  const number = Number.parseFloat(match[1].replace(',', '.'));
  return Number.isFinite(number) ? number : null;
}

function normalizeSeriesRef(term) {
  if (!term) return null;
  const title = stripHtml(term.name || term.title || '');
  const slug = term.slug || '';
  const cover = term.cover || (slug ? coverEndpoint(slug) : null);
  return {
    id: Number(term.id) || null,
    slug,
    title,
    url: term.link || term.url || null,
    cover,
    coverProxy: term.coverProxy || null,
  };
}

function normalizeNovel(term) {
  const rawSlug = term?.slug || '';
  const slug = rawSlug || String(term?.id || '');
  const title = stripHtml(term?.name || term?.title || '');
  const genres = novelTermGenres(term);
  const realCover = pickTermCover(term);
  if (slug) rememberNovel(slug, title);
  return {
    id: Number(term?.id) || null,
    slug,
    title,
    description: stripHtml(term?.description || ''),
    url: term?.link || null,
    chapterCount: Number(term?.count) || 0,
    source: SOURCE_NAME,
    genres,
    cover: coverEndpoint(slug),
    coverProxy: realCover ? imageProxy(realCover, 'sakuranovel') : null,
    endpoints: {
      detail: `/api/novels/${encodeURIComponent(slug || term?.id)}`,
      chapters: `/api/novels/${encodeURIComponent(slug || term?.id)}/chapters`,
    },
  };
}

function normalizeChapter(
  post,
  series = null,
  { includeContent = false, paragraphs: fallbackParagraphs = null, contentSource = null } = {},
) {
  const title = stripHtml(post?.title?.rendered || post?.title || '');
  const chapter = {
    id: Number(post?.id) || null,
    slug: post?.slug || '',
    title,
    chapterNumber: chapterNumber(title),
    url: post?.link || null,
    publishedAt: post?.date || null,
    updatedAt: post?.modified || null,
    series: normalizeSeriesRef(series),
    contentAvailable: false,
    readAt: post?.link || null,
  };

  if (chapter.id) {
    chapter.endpoints = {
      neighbors: `/api/novels/chapters/${chapter.id}/neighbors`,
    };
  }

  if (post?.excerpt?.rendered) {
    chapter.excerpt = truncateText(stripHtml(post.excerpt.rendered), EXCERPT_MAX_LENGTH);
  }

  if (includeContent) {
    const paragraphs = Array.isArray(fallbackParagraphs)
      ? fallbackParagraphs
      : htmlToParagraphs(post?.content?.rendered || '');
    if (paragraphs.length) {
      const words = wordCount(paragraphs);
      chapter.contentAvailable = true;
      if (contentSource) chapter.contentSource = contentSource;
      chapter.paragraphs = paragraphs;
      chapter.content = paragraphs.join('\n\n');
      chapter.wordCount = words;
      chapter.readingMinutes = Math.max(1, Math.round(words / 200));
    } else if (chapter.excerpt) {
      chapter.contentPartial = true;
    }
  }

  return chapter;
}

function normalizeGenre(tag) {
  return {
    id: Number(tag?.id) || null,
    slug: tag?.slug || '',
    name: stripHtml(tag?.name || ''),
    count: Number(tag?.count) || 0,
    url: tag?.link || null,
  };
}

function pagination(page, limit, total, totalPages) {
  const resolvedTotal = Number.isFinite(total) ? total : null;
  const resolvedTotalPages = Number.isFinite(totalPages) ? totalPages : null;
  return {
    page,
    limit,
    total: resolvedTotal,
    totalPages: resolvedTotalPages,
    hasPrev: page > 1,
    hasNext: resolvedTotalPages !== null ? page < resolvedTotalPages : null,
  };
}

async function listNovels({ page = 1, limit = 20, search = '', sort = 'popular', genres = [], genreMode = 'any' } = {}) {
  const selected = SORTS[sort] || SORTS.popular;
  const params = {
    page,
    per_page: limit,
    orderby: selected.orderby,
    order: selected.order,
    _fields: SERIES_FIELDS,
  };
  if (search) params.search = search;

  const result = await request('seri', params, { ttl: 300 });
  const items = Array.isArray(result.data) ? result.data.map(normalizeNovel) : [];
  await enrichNovels(items, { resolve: true, budget: genres.length ? 3000 : 1200 });
  const filtered = filterNovelsByGenre(items, genres, genreMode);

  return {
    items: filtered,
    pagination: pagination(page, limit, result.total, result.totalPages),
    cached: result.cached,
    ageMs: result.ageMs || 0,
  };
}

async function findNovel(idOrSlug) {
  const raw = String(idOrSlug || '').trim();
  if (!raw) throw badRequest('ID atau slug novel wajib diisi');

  if (/^\d+$/.test(raw)) {
    try {
      const result = await request(
        `seri/${raw}`,
        { _fields: SERIES_FIELDS },
        { ttl: 300 },
      );
      const item = normalizeNovel(result.data);
      await enrichNovels([item], { resolve: true, budget: 2200 });
      return {
        item,
        cached: result.cached,
        ageMs: result.ageMs || 0,
      };
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }

  if (!/^[a-z0-9][a-z0-9-]*$/i.test(raw)) {
    throw badRequest('Slug novel tidak valid');
  }

  const result = await request(
    'seri',
    { slug: raw, per_page: 1, _fields: SERIES_FIELDS },
    { ttl: 300 },
  );
  const term = Array.isArray(result.data) ? result.data[0] : null;
  if (!term) throw notFound('Novel tidak ditemukan');

  const item = normalizeNovel(term);
  await enrichNovels([item], { resolve: true, budget: 2200 });
  return {
    item,
    cached: result.cached,
    ageMs: result.ageMs || 0,
  };
}

async function getNovelDetail(idOrSlug) {
  const { item, cached, ageMs } = await findNovel(idOrSlug);

  const common = {
    seri: item.id,
    per_page: 1,
    orderby: 'date',
    _fields: CHAPTER_LIST_FIELDS,
  };

  const [latestResult, firstResult] = await Promise.allSettled([
    request('posts', { ...common, order: 'desc' }, { ttl: 120 }),
    request('posts', { ...common, order: 'asc' }, { ttl: 120 }),
  ]);

  const latestPost =
    latestResult.status === 'fulfilled' && Array.isArray(latestResult.value.data)
      ? latestResult.value.data[0]
      : null;
  const firstPost =
    firstResult.status === 'fulfilled' && Array.isArray(firstResult.value.data)
      ? firstResult.value.data[0]
      : null;

  return {
    ...item,
    latestChapter: latestPost ? normalizeChapter(latestPost, { ...item, name: item.title }) : null,
    firstChapter: firstPost ? normalizeChapter(firstPost, { ...item, name: item.title }) : null,
    cached,
    ageMs,
  };
}

async function listChapters(idOrSlug, { page = 1, limit = 50, order = 'desc' } = {}) {
  const { item } = await findNovel(idOrSlug);
  const result = await request(
    'posts',
    {
      seri: item.id,
      page,
      per_page: limit,
      orderby: 'date',
      order,
      _fields: CHAPTER_LIST_FIELDS,
    },
    { ttl: 120 },
  );

  const seriesRef = { ...item, name: item.title };
  const items = Array.isArray(result.data)
    ? result.data.map((post) => normalizeChapter(post, seriesRef))
    : [];

  return {
    novel: item,
    items,
    pagination: pagination(page, limit, result.total, result.totalPages),
    cached: result.cached,
    ageMs: result.ageMs || 0,
  };
}

/**
 * Cari chapter di dalam satu novel lewat parameter `search` WordPress.
 * Hasilnya tetap dibatasi pada seri yang diminta dan mendukung paginasi.
 */
async function searchChapters(idOrSlug, query, { page = 1, limit = 20, order = 'desc' } = {}) {
  const keyword = String(query || '').replace(/\s+/g, ' ').trim();
  if (!keyword) throw badRequest('Kata kunci pencarian chapter wajib diisi');

  const { item: novel } = await findNovel(idOrSlug);
  const result = await request(
    'posts',
    {
      seri: novel.id,
      search: keyword,
      page,
      per_page: limit,
      orderby: 'date',
      order: order === 'asc' ? 'asc' : 'desc',
      _fields: CHAPTER_LIST_FIELDS,
    },
    { ttl: 120 },
  );

  const seriesRef = { ...novel, name: novel.title };
  const items = Array.isArray(result.data)
    ? result.data.map((post) => normalizeChapter(post, seriesRef))
    : [];

  return {
    novel,
    query: keyword,
    items,
    pagination: pagination(page, limit, result.total, result.totalPages),
    cached: result.cached,
    ageMs: result.ageMs || 0,
  };
}

async function getChapter(id, { includeContent = true } = {}) {
  const numericId = Number.parseInt(String(id), 10);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw badRequest('ID chapter tidak valid');
  }

  const result = await request(
    `posts/${numericId}`,
    { _fields: includeContent ? CHAPTER_DETAIL_FIELDS : CHAPTER_META_FIELDS },
    { ttl: 600 },
  );
  if (!result.data || Array.isArray(result.data)) {
    throw notFound('Chapter tidak ditemukan');
  }

  let series = null;
  const seriesId = Array.isArray(result.data.seri) ? result.data.seri[0] : null;
  if (seriesId) {
    try {
      const term = await request(
        `seri/${seriesId}`,
        { _fields: SERIES_FIELDS },
        { ttl: 300 },
      );
      if (term.data && !Array.isArray(term.data)) series = normalizeNovel(term.data);
    } catch {
      // detail chapter tetap bisa dikembalikan walau metadata seri gagal diambil
    }
  }

  let fallback = null;
  if (
    includeContent &&
    result.data &&
    !htmlToParagraphs(result.data?.content?.rendered || '').length
  ) {
    // Upstream kadang cuma mengirim excerpt. Teks lengkap diambil dari
    // halaman chapter Sakuranovel sendiri; kalau gagal, coba mirror MGNovel.
    // Total waktu fallback dibatasi supaya respons tetap sebelum batas UI;
    // kalau semuanya gagal, chapter tetap dikembalikan sebagai cuplikan.
    const fallbackStarted = Date.now();
    const fallbackBudget = 18000;
    fallback = await fetchSakuraChapter({
      post: result.data,
      series,
      timeout: Math.min(12000, fallbackBudget),
    });
    if (!fallback) {
      const remaining = fallbackBudget - (Date.now() - fallbackStarted);
      if (remaining > 500) {
        fallback = await fetchMirrorChapter({
          post: result.data,
          series,
          timeout: Math.min(8000, remaining),
        });
      }
    }
  }

  return {
    item: normalizeChapter(result.data, series, {
      includeContent,
      paragraphs: fallback?.paragraphs || null,
      contentSource: fallback?.source || null,
    }),
    cached: result.cached,
    ageMs: result.ageMs || 0,
  };
}

async function getChapterNeighbors(id) {
  const { item } = await getChapter(id, { includeContent: false });
  const seriesId = item.series?.id;
  if (!seriesId) throw notFound('Novel untuk chapter ini tidak ditemukan');
  if (!item.publishedAt) throw notFound('Tanggal chapter tidak tersedia');

  const seriesRef = {
    id: seriesId,
    slug: item.series?.slug || '',
    name: item.series?.title || '',
    link: item.series?.url || null,
    cover: item.series?.cover || null,
    coverProxy: item.series?.coverProxy || null,
  };
  const base = {
    seri: seriesId,
    per_page: 1,
    orderby: 'date',
    _fields: CHAPTER_LIST_FIELDS,
    exclude: item.id,
  };

  // `before`/`after` memakai tanggal terbit, jadi chapter sebelumnya/berikutnya
  // tetap ketemu walau nomor chapter tidak berurutan atau judulnya aneh.
  const [prevResult, nextResult] = await Promise.allSettled([
    request('posts', { ...base, before: item.publishedAt, order: 'desc' }, { ttl: 60 }),
    request('posts', { ...base, after: item.publishedAt, order: 'asc' }, { ttl: 60 }),
  ]);

  const pick = (result) => {
    if (result.status !== 'fulfilled') return null;
    const post = Array.isArray(result.value.data) ? result.value.data[0] : null;
    return post ? normalizeChapter(post, seriesRef) : null;
  };

  return {
    item: {
      chapter: item,
      previous: pick(prevResult),
      next: pick(nextResult),
    },
    cached: false,
    ageMs: 0,
  };
}

async function getLatestChapters({ page = 1, limit = 20 } = {}) {
  const result = await request(
    'posts',
    {
      page,
      per_page: limit,
      orderby: 'date',
      order: 'desc',
      _fields: CHAPTER_LIST_FIELDS,
    },
    { ttl: 60 },
  );

  const posts = Array.isArray(result.data) ? result.data : [];
  const seriesIds = [
    ...new Set(
      posts
        .flatMap((post) => (Array.isArray(post.seri) ? post.seri : []))
        .filter((id) => Number.isInteger(Number(id))),
    ),
  ].slice(0, 100);

  let seriesMap = new Map();
  if (seriesIds.length) {
    try {
      const terms = await request(
        'seri',
        {
          include: seriesIds.join(','),
          per_page: seriesIds.length,
          _fields: SERIES_FIELDS,
        },
        { ttl: 300 },
      );
      if (Array.isArray(terms.data)) {
        seriesMap = new Map(terms.data.map((term) => [Number(term.id), normalizeNovel(term)]));
      }
    } catch {
      // daftar chapter tetap berguna tanpa nama seri
    }
  }

  const items = posts.map((post) => {
    const seriesId = Array.isArray(post.seri) ? Number(post.seri[0]) : null;
    return normalizeChapter(post, seriesMap.get(seriesId) || null);
  });

  return {
    items,
    pagination: pagination(page, limit, result.total, result.totalPages),
    cached: result.cached,
    ageMs: result.ageMs || 0,
  };
}

async function searchNovels(query, { page = 1, limit = 20, sort = 'relevance', genres = [], genreMode = 'any' } = {}) {
  const selected = SEARCH_SORTS[sort] || SEARCH_SORTS.relevance;
  const result = await request(
    'seri',
    {
      search: query,
      page,
      per_page: limit,
      orderby: selected.orderby,
      order: selected.order,
      _fields: SERIES_FIELDS,
    },
    { ttl: 120 },
  );

  const items = Array.isArray(result.data) ? result.data.map(normalizeNovel) : [];
  await enrichNovels(items, { resolve: true, budget: genres.length ? 3000 : 1200 });
  const filtered = filterNovelsByGenre(items, genres, genreMode);

  return {
    items: filtered,
    pagination: pagination(page, limit, result.total, result.totalPages),
    cached: result.cached,
    ageMs: result.ageMs || 0,
  };
}

async function listGenres({ limit = 50 } = {}) {
  const result = await request(
    'tags',
    {
      per_page: limit,
      orderby: 'count',
      order: 'desc',
      _fields: 'id,name,slug,count,link',
    },
    { ttl: 3600 },
  );

  return {
    items: Array.isArray(result.data) ? result.data.map(normalizeGenre) : [],
    total: result.total,
    cached: result.cached,
    ageMs: result.ageMs || 0,
  };
}

/** PRNG kecil dan deterministik supaya pilihan "acak" bisa direproduksi lewat seed. */
function mulberry32(seed) {
  let state = Number(seed) >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function pickIndex(length, random = Math.random) {
  const size = Number(length);
  if (!Number.isFinite(size) || size <= 0) return -1;
  const value = Number(random());
  const safe = Number.isFinite(value) ? Math.min(Math.max(value, 0), 0.999999999) : 0;
  return Math.floor(safe * size);
}

/** Ambil satu novel acak. Seed opsional membuat hasilnya bisa diulang. */
async function randomNovel({ limit = 20, seed = null } = {}) {
  const perPage = Math.max(1, Math.min(100, Number(limit) || 20));
  const actualSeed = Number.isInteger(seed) && seed >= 0 ? seed : Math.floor(Math.random() * 4294967296);
  const random = mulberry32(actualSeed);

  // totalPages harus dihitung dengan per_page yang sama seperti halaman yang
  // nanti diambil, supaya halaman acaknya tetap valid.
  const count = await request(
    'seri',
    { per_page: perPage, _fields: SERIES_FIELDS },
    { ttl: 300 },
  );
  const total = Number.isFinite(count.total) ? count.total : 0;
  const totalPages = Number.isFinite(count.totalPages) ? Math.max(1, count.totalPages) : 1;

  let page = 1 + pickIndex(totalPages, random);
  let result = await listNovels({ page, limit: perPage, sort: 'popular' });
  let items = result.items;

  // Halaman terakhir bisa kosong kalau data berubah di antara dua request.
  if (!items.length && page > 1) {
    page = 1;
    result = await listNovels({ page, limit: perPage, sort: 'popular' });
    items = result.items;
  }
  if (!items.length) throw notFound('Novel tidak ditemukan');

  return {
    item: items[pickIndex(items.length, random)],
    seed: actualSeed,
    page,
    total,
    totalPages,
    cached: result.cached,
    ageMs: result.ageMs || 0,
  };
}

/** Ambil satu chapter acak dari sebuah novel. */
async function randomChapter(idOrSlug, { limit = 100, seed = null } = {}) {
  const perPage = Math.max(1, Math.min(100, Number(limit) || 100));
  const actualSeed = Number.isInteger(seed) && seed >= 0 ? seed : Math.floor(Math.random() * 4294967296);
  const random = mulberry32(actualSeed);
  const { item: novel } = await findNovel(idOrSlug);

  const common = {
    seri: novel.id,
    per_page: perPage,
    orderby: 'date',
    _fields: CHAPTER_LIST_FIELDS,
  };
  const count = await request('posts', { ...common, order: 'asc' }, { ttl: 120 });
  const total = Number.isFinite(count.total) ? count.total : 0;
  const totalPages = Number.isFinite(count.totalPages) ? Math.max(1, count.totalPages) : 1;

  let page = 1 + pickIndex(totalPages, random);
  let result = await request('posts', { ...common, page, order: 'asc' }, { ttl: 120 });
  let posts = Array.isArray(result.data) ? result.data : [];

  if (!posts.length && page > 1) {
    page = 1;
    result = await request('posts', { ...common, page: 1, order: 'asc' }, { ttl: 120 });
    posts = Array.isArray(result.data) ? result.data : [];
  }
  if (!posts.length) throw notFound('Chapter tidak ditemukan');

  const seriesRef = { ...novel, name: novel.title };
  return {
    novel,
    chapter: normalizeChapter(posts[pickIndex(posts.length, random)], seriesRef),
    seed: actualSeed,
    page,
    total,
    totalPages,
    cached: result.cached,
    ageMs: result.ageMs || 0,
  };
}

async function getStats() {
  const [series, posts] = await Promise.all([
    request('seri', { per_page: 1, _fields: 'id' }, { ttl: 300 }),
    request('posts', { per_page: 1, _fields: 'id' }, { ttl: 300 }),
  ]);

  return {
    novels: series.total,
    chapters: posts.total,
    source: SOURCE_NAME,
    sourceUrl: BASE_URL,
    cached: Boolean(series.cached && posts.cached),
    ageMs: Math.min(series.ageMs || 0, posts.ageMs || 0),
  };
}

function getCacheStats() {
  return { ...cache.stats(), inflight: inflight.size };
}

module.exports = {
  SOURCE,
  listNovels,
  findNovel,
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
  mulberry32,
  pickIndex,
  normalizeNovel,
  normalizeChapter,
  normalizeGenre,
  chapterNumber,
  pagination,
  buildUrl,
  isCloudflareChallenge,
  getCacheStats,
  SEARCH_SORTS,
  enrichNovels,
  coverEndpoint,
  generateCoverSvg: require('./cover').generateCoverSvg,
};
