'use strict';
/**
 * Cover & genre novel Sakuranovel.
 *
 * REST API WordPress Sakuranovel tidak menyertakan cover/genre seri, jadi:
 * - cover publik selalu tersedia lewat SVG generatif yang deterministik,
 * - cover asli dicoba diambil best-effort dari halaman seri (bila lolos),
 * - hotlink dilindungi dengan signed /api/image sehingga URL asli tidak
 *   perlu dibuka langsung oleh browser.
 */
const crypto = require('crypto');
const cheerio = require('cheerio');
const { BASE_URL, SOURCE_NAME } = require('./config');
const { TTLCache } = require('../lib/cache');
const { imageProxy } = require('../lib/imageUrl');
const { cleanText, toAbs } = require('../lib/util');
const { cleanGenreList } = require('../lib/search');

const COVER_TTL_MS = 6 * 60 * 60 * 1000;
const COVER_MISS_TTL_MS = 10 * 60 * 1000;
const SCRAPE_TIMEOUT_MS = Math.max(
  300,
  Number(process.env.SAKURANOVEL_COVER_TIMEOUT_MS || 1600) || 1600,
);
const SCRAPE_ENABLED = process.env.SAKURANOVEL_SCRAPE_COVER !== '0';
const IS_TEST_RUNNER = Boolean(process.env.NODE_TEST_CONTEXT);
const BASE_IS_DEFAULT = !process.env.SAKURANOVEL_BASE_URL;

// NovelQi punya mirror cover untuk banyak judul yang juga diterjemahkan
// Sakuranovel. Dipakai best-effort saat halaman seri Sakuranovel tertutup
// Cloudflare, dan tetap fallback ke SVG generatif bila tidak ketemu.
const NOVELQI_DEFAULT_BASE = 'https://novelqi.com';
const NOVELQI_BASE_URL = String(process.env.NOVELQI_BASE_URL || NOVELQI_DEFAULT_BASE).replace(/\/+$/, '');
const EXTERNAL_COVER_ENABLED = process.env.SAKURANOVEL_EXTERNAL_COVER !== '0';
const EXTERNAL_COVER_TTL_MS = 24 * 60 * 60 * 1000;
const EXTERNAL_COVER_MISS_TTL_MS = 60 * 60 * 1000;
const EXTERNAL_TIMEOUT_MS = Math.max(
  800,
  Number(process.env.SAKURANOVEL_EXTERNAL_TIMEOUT_MS || 2600) || 2600,
);

const metaCache = new TTLCache({
  max: 1000,
  ttl: COVER_TTL_MS,
  staleTtl: 0,
});
const externalCoverCache = new TTLCache({
  max: 1000,
  ttl: EXTERNAL_COVER_TTL_MS,
  staleTtl: 0,
});
const titleCache = new Map();

function rememberNovel(slug, title) {
  const key = String(slug || '').trim().toLowerCase();
  if (!key) return;
  const clean = cleanText(title).slice(0, 180);
  if (clean) {
    titleCache.delete(key);
    titleCache.set(key, clean);
    if (titleCache.size > 1500) {
      const first = titleCache.keys().next().value;
      titleCache.delete(first);
    }
  }
}

function titleFromSlug(slug) {
  const text = String(slug || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return 'Novel';
  return text
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function coverTitle(slug) {
  const key = String(slug || '').trim().toLowerCase();
  return titleCache.get(key) || titleFromSlug(slug);
}

function coverEndpoint(slug) {
  return `/api/novels/cover/${encodeURIComponent(String(slug || '').trim())}`;
}

function escapeXml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wrapTitle(title, maxChars = 22, maxLines = 3) {
  const words = String(title || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (next.length <= maxChars) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    line = word.length > maxChars ? `${word.slice(0, maxChars - 1)}…` : word;
    if (lines.length === maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (!lines.length) return ['Novel'];
  const joined = lines.join(' ');
  if (words.join(' ').length > joined.length + 1 && lines.length === maxLines) {
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, Math.max(1, maxChars - 1))}…`;
  }
  return lines;
}

/** SVG sampul deterministik: judul/slug sama -> gambar sama. */
function generateCoverSvg({ title = '', slug = '', label = SOURCE_NAME } = {}) {
  const name = cleanText(title) || coverTitle(slug) || 'Novel';
  const hash = crypto.createHash('sha1').update(`${name}|${slug}`).digest();
  const hue = Math.round((hash[0] / 255) * 360);
  const hue2 = (hue + 28 + (hash[1] % 42)) % 360;
  const initial = (Array.from(name.trim())[0] || 'N').toUpperCase();
  const lines = wrapTitle(name);
  const lineSvg = lines
    .map(
      (line, index) =>
        `<text x="56" y="${566 + index * 44}" font-family="Georgia, 'Times New Roman', serif" ` +
        `font-size="32" font-weight="700" fill="#ffffff">${escapeXml(line)}</text>`,
    )
    .join('');
  const decor = [0, 1, 2, 3, 4]
    .map((index) => {
      const x = 420 + ((hash[2 + index] % 120));
      const y = 80 + ((hash[7 + index] % 240));
      const r = 26 + (hash[12 + index] % 64);
      return `<circle cx="${x}" cy="${y}" r="${r}" fill="hsl(${(hue + index * 47) % 360} 82% 64%)" opacity=".12"/>`;
    })
    .join('');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800" viewBox="0 0 600 800" role="img" aria-label="${escapeXml(name)}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="hsl(${hue} 62% 34%)"/>` +
    `<stop offset="0.55" stop-color="hsl(${hue2} 58% 22%)"/>` +
    `<stop offset="1" stop-color="hsl(${hue} 48% 10%)"/>` +
    `</linearGradient>` +
    `<pattern id="p" width="22" height="22" patternUnits="userSpaceOnUse" patternTransform="rotate(24)">` +
    `<line x1="0" y1="0" x2="0" y2="22" stroke="#ffffff" stroke-opacity=".06" stroke-width="1"/></pattern>` +
    `</defs>` +
    `<rect width="600" height="800" rx="28" fill="url(#g)"/>` +
    `<rect width="600" height="800" rx="28" fill="url(#p)"/>` +
    decor +
    `<rect x="34" y="34" width="532" height="732" rx="18" fill="none" stroke="#ffffff" stroke-opacity=".16"/>` +
    `<line x1="84" y1="70" x2="84" y2="650" stroke="#ffffff" stroke-opacity=".18"/>` +
    `<text x="44" y="82" font-family="Arial, Helvetica, sans-serif" font-size="16" font-weight="700" ` +
    `letter-spacing="4" fill="#ffffff" fill-opacity=".82">${escapeXml(String(label || 'NOVEL').toUpperCase())}</text>` +
    `<text x="300" y="360" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" ` +
    `font-size="250" font-weight="700" fill="#ffffff" fill-opacity=".9">${escapeXml(initial)}</text>` +
    lineSvg +
    `<text x="56" y="740" font-family="Arial, Helvetica, sans-serif" font-size="17" ` +
    `letter-spacing="2" fill="#ffffff" fill-opacity=".62">SAKURANOVEL</text>` +
    `</svg>`
  );
}

function isHttpUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return /^https?:$/.test(url.protocol);
  } catch {
    return false;
  }
}

function canLookupExternalCover() {
  if (!SCRAPE_ENABLED || !EXTERNAL_COVER_ENABLED) return false;
  // Jangan buka koneksi eksternal di test runner kecuali diarahkan ke server tes.
  if (IS_TEST_RUNNER) {
    const base = String(process.env.NOVELQI_BASE_URL || '');
    if (!base || base.replace(/\/+$/, '') === NOVELQI_DEFAULT_BASE) return false;
  }
  return true;
}

function matchTokens(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

function matchKey(value, { stripId = false } = {}) {
  let text = String(value || '').trim();
  if (stripId) text = text.replace(/-\d+$/, '');
  const tokens = matchTokens(text);
  if (tokens[0] === 'the') tokens.shift();
  return tokens.join('');
}

function allowedExternalCoverHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (host === 'covers.novelqi.com' || host === 'novelqi.com' || host.endsWith('.novelqi.com')) {
    return true;
  }
  if (NOVELQI_BASE_URL !== NOVELQI_DEFAULT_BASE) {
    try {
      return new URL(NOVELQI_BASE_URL).hostname.toLowerCase() === host;
    } catch {
      return false;
    }
  }
  return false;
}

function isTrustedExternalCover(url) {
  try {
    const parsed = new URL(String(url || ''));
    return /^https?:$/.test(parsed.protocol) && allowedExternalCoverHost(parsed.hostname);
  } catch {
    return false;
  }
}

/** Pilih cover NovelQi yang judul/slug-nya cocok dengan seri Sakuranovel. */
function matchNovelQiCover({ slug = '', title = '' } = {}, results = []) {
  if (!Array.isArray(results) || !results.length) return null;
  const targetSlug = matchKey(slug);
  const targetTitle = matchKey(title || titleFromSlug(slug));
  if (!targetSlug && !targetTitle) return null;
  for (const item of results) {
    if (!item || typeof item !== 'object') continue;
    const coverUrl = typeof item.coverUrl === 'string' ? item.coverUrl.trim() : '';
    if (!isTrustedExternalCover(coverUrl)) continue;
    const resultSlug = matchKey(item.slug);
    const resultSlugBase = matchKey(item.slug, { stripId: true });
    const resultTitle = matchKey(item.title);
    if (
      (targetSlug && (targetSlug === resultSlug || targetSlug === resultSlugBase)) ||
      (targetTitle && targetTitle === resultTitle)
    ) {
      return coverUrl;
    }
  }
  return null;
}

async function fetchNovelQiCover(slug, title, timeout = EXTERNAL_TIMEOUT_MS) {
  const query = cleanText(title) || titleFromSlug(slug);
  const url =
    `${NOVELQI_BASE_URL}/api/search-novels?q=${encodeURIComponent(query)}&limit=5`;
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(800, Number(timeout) || EXTERNAL_TIMEOUT_MS)),
    headers: {
      Accept: 'application/json',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
        '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    },
  });
  if (!response || !response.ok) return null;
  const data = await response.json().catch(() => null);
  const results = data && Array.isArray(data.results) ? data.results : [];
  return matchNovelQiCover({ slug, title: query }, results);
}

const externalInflight = new Map();

async function resolveExternalCover(slug, { title = '', timeout = EXTERNAL_TIMEOUT_MS } = {}) {
  const key = String(slug || '').trim().toLowerCase();
  if (!key || !/^[a-z0-9][a-z0-9-]*$/i.test(key)) return null;
  if (!canLookupExternalCover()) return null;

  const cached = externalCoverCache.get(key);
  if (cached) return cached.value;
  if (externalInflight.has(key)) return externalInflight.get(key);

  const task = (async () => {
    let cover = null;
    try {
      cover = await fetchNovelQiCover(key, title, timeout);
    } catch {
      cover = null;
    }
    externalCoverCache.set(
      key,
      cover,
      cover ? EXTERNAL_COVER_TTL_MS : EXTERNAL_COVER_MISS_TTL_MS,
    );
    return cover;
  })().finally(() => externalInflight.delete(key));

  externalInflight.set(key, task);
  return task;
}

/** Ambil URL + genre dari HTML halaman detail seri (best effort). */
function parseNovelPage(html, baseUrl = BASE_URL) {
  let cover = '';
  const genres = [];
  try {
    const $ = cheerio.load(String(html || ''));
    const candidates = [
      $('.series-thumb img, img.series-thumb, .series-cover img, img.series-cover').first(),
      $('.thumb img, img.thumb').first(),
      $('.seri-thumb img, img.seri-thumb').first(),
    ];
    for (const img of candidates) {
      if (!img || !img.length) continue;
      const src = img.attr('data-src') || img.attr('data-lazy-src') || img.attr('src') || '';
      if (src && !src.startsWith('data:')) {
        cover = toAbs(src, baseUrl);
        if (isHttpUrl(cover)) break;
      }
    }
    if (!isHttpUrl(cover)) {
      const metas = [
        $('meta[property="og:image"]').attr('content'),
        $('meta[name="og:image"]').attr('content'),
        $('meta[name="twitter:image"]').attr('content'),
        $('meta[property="twitter:image"]').attr('content'),
      ];
      for (const candidate of metas) {
        const abs = toAbs(candidate, baseUrl);
        if (isHttpUrl(abs)) {
          cover = abs;
          break;
        }
      }
    }
    if (!isHttpUrl(cover)) {
      $('img[src*="/wp-content/uploads/"]').each((_, el) => {
        if (isHttpUrl(cover)) return;
        const src = toAbs($(el).attr('src') || $(el).attr('data-src'), baseUrl);
        if (!isHttpUrl(src)) return;
        if (/(logo|banner|ads?|icon|avatar|placeholder)/i.test(src)) return;
        cover = src;
      });
    }

    $('.series-genres a, .series-genres span, .series-genre a, .genre-info a, .genres-content a, a[href*="/genre/"]').each((_, el) => {
      const text = cleanText($(el).text()).replace(/^genre\s*:?\s*/i, '');
      if (text && text.length <= 40) genres.push(text);
    });
  } catch {
    // HTML rusak -> pakai fallback
  }
  if (!isHttpUrl(cover)) cover = '';
  return { cover: cover || null, genres: cleanGenreList(genres) };
}

function peekNovelMeta(slug) {
  const key = String(slug || '').trim().toLowerCase();
  if (!key) return null;
  const hit = metaCache.get(key);
  return hit ? hit.value : null;
}

async function fetchNovelPage(url, timeout = SCRAPE_TIMEOUT_MS) {
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
      'User-Agent':
        process.env.SAKURANOVEL_SCRAPE_UA ||
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    },
  });
  if (!response || !response.ok) return '';
  const html = await response.text();
  if (
    /<title>\s*just a moment|attention required|cf-chl|challenge-platform|enable javascript and cookies/i.test(
      html.slice(0, 40000),
    )
  ) {
    return '';
  }
  return html;
}

const inflight = new Map();

async function resolveNovelMeta(slug, { title = '', timeout = SCRAPE_TIMEOUT_MS } = {}) {
  const key = String(slug || '').trim().toLowerCase();
  if (!key) return { cover: null, genres: [] };
  if (title) rememberNovel(key, title);

  const cached = metaCache.get(key);
  if (cached) return cached.value;

  if (!SCRAPE_ENABLED || !/^[a-z0-9][a-z0-9-]*$/i.test(key)) {
    return { cover: null, genres: [] };
  }
  // Di tes yang memakai base default jangan buka koneksi keluar; tes yang
  // memakai server tiruan (SAKURANOVEL_BASE_URL) tetap bisa menguji scrape.
  if (IS_TEST_RUNNER && BASE_IS_DEFAULT && process.env.SAKURANOVEL_SCRAPE_COVER !== '1') {
    return { cover: null, genres: [] };
  }

  if (inflight.has(key)) return inflight.get(key);

  const task = (async () => {
    let meta = { cover: null, genres: [], coverSource: null };
    const externalTask = resolveExternalCover(key, {
      title: title || coverTitle(key),
      timeout: Math.min(timeout, EXTERNAL_TIMEOUT_MS),
    });
    try {
      const pageUrl = new URL(`/seri/${encodeURIComponent(key)}/`, `${BASE_URL}/`).href;
      const html = await fetchNovelPage(pageUrl, timeout);
      if (html) {
        const parsed = parseNovelPage(html, pageUrl);
        meta = {
          cover: parsed.cover,
          genres: parsed.genres,
          coverSource: parsed.cover ? 'sakuranovel' : null,
        };
      }
    } catch {
      meta = { cover: null, genres: [], coverSource: null };
    }
    if (!meta.cover) {
      const external = await externalTask;
      if (external) meta = { ...meta, cover: external, coverSource: 'novelqi' };
    }
    metaCache.set(key, meta, meta.cover || meta.genres.length ? COVER_TTL_MS : COVER_MISS_TTL_MS);
    return meta;
  })().finally(() => inflight.delete(key));

  inflight.set(key, task);
  return task;
}

/** URL cover asli terbaik untuk endpoint cover: cache -> mirror -> scrape. */
async function resolveNovelCover(slug, { title = '', timeout = 1800 } = {}) {
  const key = String(slug || '').trim().toLowerCase();
  if (!key) return null;
  const cached = metaCache.get(key);
  if (cached && cached.value && cached.value.cover) {
    return {
      url: cached.value.cover,
      source: cached.value.coverSource || 'sakuranovel',
    };
  }
  const external = await resolveExternalCover(key, {
    title: title || coverTitle(key),
    timeout: Math.min(EXTERNAL_TIMEOUT_MS, 3200),
  });
  if (external) return { url: external, source: 'novelqi' };
  const meta = await resolveNovelMeta(key, { title, timeout });
  if (meta && meta.cover) {
    return { url: meta.cover, source: meta.coverSource || 'sakuranovel' };
  }
  return null;
}

/** Terapkan metadata halaman ke objek novel hasil normalisasi. */
function applyNovelMeta(novel, meta) {
  if (!novel || !meta) return novel;
  if (meta.genres && meta.genres.length) {
    novel.genres = cleanGenreList([...(novel.genres || []), ...meta.genres]);
  }
  if (meta.cover) {
    novel.coverProxy = imageProxy(meta.cover, 'sakuranovel');
  }
  return novel;
}

/** Ambil cover asli bytes untuk endpoint cover (fallback null bila gagal). */
async function fetchCoverBytes(url, { timeout = SCRAPE_TIMEOUT_MS, maxBytes = 5 * 1024 * 1024 } = {}) {
  if (!isHttpUrl(url)) return null;
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(timeout, 2500)),
      headers: {
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
          '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        Referer: `${BASE_URL}/`,
      },
    });
    if (!response || !response.ok) return null;
    const type = String(response.headers.get('content-type') || '');
    if (!type.startsWith('image/')) return null;
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > maxBytes) return null;
    return { type, buffer };
  } catch {
    return null;
  }
}

module.exports = {
  coverEndpoint,
  coverTitle,
  generateCoverSvg,
  parseNovelPage,
  peekNovelMeta,
  resolveNovelMeta,
  resolveNovelCover,
  resolveExternalCover,
  matchNovelQiCover,
  isTrustedExternalCover,
  applyNovelMeta,
  fetchCoverBytes,
  rememberNovel,
  escapeXml,
  isHttpUrl,
};
