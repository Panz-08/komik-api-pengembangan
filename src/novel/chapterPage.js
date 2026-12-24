'use strict';
/**
 * Fallback teks chapter novel langsung dari halaman chapter Sakuranovel.
 *
 * REST API WordPress Sakuranovel mengosongkan `content.rendered`, padahal
 * halaman chapter-nya memuat teks lengkap. Markup halaman menyimpan paragraf
 * dalam atribut `data-content` berisi HTML ter-encode base64 (lalu di-decode
 * oleh script halaman), jadi ambil dan decode di sini. Halaman asli bisa
 * dilindungi Cloudflare untuk sebagian IP, sehingga bila request langsung
 * gagal dicoba lewat proxy terjemahan publik Yandex yang mengambil halaman
 * dari sisi server. Di test runner default fallback ini tidak melakukan
 * request jaringan supaya tes tetap deterministik.
 */
const cheerio = require('cheerio');
const { BASE_URL } = require('./config');
const { htmlToParagraphs } = require('./util');

const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_CACHE_MAX = 200;
const BASE_HOST = (() => {
  try {
    return new URL(BASE_URL).hostname.toLowerCase();
  } catch {
    return 'sakuranovel.id';
  }
})();

const USER_AGENT =
  process.env.SAKURANOVEL_USER_AGENT ||
  'KomikNovelAPI/2.4 (chapter-reader; creator: Panz-08)';

const numberFromEnv = (name, fallback, min = 0) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
};

const TIMEOUT_MS = numberFromEnv('SAKURANOVEL_PAGE_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, 1000);
const CACHE_TTL_MS = numberFromEnv(
  'SAKURANOVEL_PAGE_CACHE_TTL_MS',
  DEFAULT_CACHE_TTL_MS,
  0,
);
const CACHE_MAX = numberFromEnv('SAKURANOVEL_PAGE_CACHE_MAX', DEFAULT_CACHE_MAX, 1);
const MODE = String(process.env.SAKURANOVEL_PAGE_CONTENT || '').trim();
const IS_TEST_RUNNER = Boolean(process.env.NODE_TEST_CONTEXT);
const ENABLED = MODE !== '0' && (MODE === '1' || !IS_TEST_RUNNER);

const TRANSLATE_PROXY = 'https://translate.yandex.com/translate?url=';

const cache = new Map();
const inflight = new Map();

function cacheGet(key) {
  if (!CACHE_TTL_MS || !key) return null;
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key, value) {
  if (!CACHE_TTL_MS || !key || !value) return;
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

function isAllowedChapterUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return host === BASE_HOST || host === 'sakuranovel.id' || host.endsWith('.sakuranovel.id');
  } catch {
    return false;
  }
}

function chapterPageUrl(post) {
  const linked = String(post?.link || '').trim();
  if (isAllowedChapterUrl(linked)) return linked;

  const slug = String(post?.slug || '').trim();
  if (/^[a-z0-9][a-z0-9-]*$/i.test(slug)) {
    return `${BASE_URL}/${slug}/`;
  }
  return '';
}

function decodeBase64Payload(encoded) {
  const raw = String(encoded || '').trim();
  if (raw.length < 8) return '';
  const compact = raw.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=_-]+$/.test(compact)) return '';
  try {
    const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(normalized, 'base64').toString('utf8');
    if (!decoded || !decoded.includes('<')) return '';
    return decoded;
  } catch {
    return '';
  }
}

function cleanParagraphs(paragraphs) {
  return (Array.isArray(paragraphs) ? paragraphs : [])
    .map((paragraph) => String(paragraph || '').replace(/\s+/g, ' ').trim())
    .filter((paragraph) => {
      if (!paragraph) return false;
      if (/^[-–—*~_]{3,}$/.test(paragraph)) return false;
      if (/^[—–\-~\s]*sakuranovel(?:\.id)?[—–\-~\s]*$/i.test(paragraph)) return false;
      if (/baca novel lain di sakuranovel/i.test(paragraph)) return false;
      if (/^(?:ai content (?:end|start)|chapter content)$/i.test(paragraph)) return false;
      return true;
    });
}

function paragraphsFromContainer($, element) {
  const box = $(element).first();
  if (!box.length) return [];
  const clone = box.clone();
  clone
    .find(
      'script, style, noscript, iframe, ins, .sticky-ads, .adsbygoogle, [data-index], [id*="google_ads"], .sharedaddy, .wpcnt',
    )
    .remove();
  const raw = String(clone.html() || '');
  const paragraphs = cleanParagraphs(htmlToParagraphs(raw));
  if (paragraphs.length) return paragraphs;
  // Kalau kontainer hanya berisi teks tanpa tag blok, htmlToParagraphs tetap
  // mengembalikan satu paragraf; fallback ini menjaga teks dari elemen akar.
  const text = cleanParagraphs([clone.text()]);
  return text;
}

function parseSakuraChapterHtml(html) {
  const source = String(html || '');
  if (!source) return [];

  const $ = cheerio.load(source);

  // Markup halaman chapter: atribut data-content berisi HTML base64.
  const encodedCandidates = [
    $('#chapter-content').attr('data-content'),
    $('#chapter-reader [data-content]').attr('data-content'),
    $('[data-content]').first().attr('data-content'),
  ];
  for (const encoded of encodedCandidates) {
    const decoded = decodeBase64Payload(encoded);
    if (!decoded) continue;
    const parsed = cheerio.load(`<div id="sakura-decoded">${decoded}</div>`);
    const preferred = [
      '#sakura-decoded .text-left',
      '#sakura-decoded .entry-content',
      '#sakura-decoded',
    ];
    for (const selector of preferred) {
      const paragraphs = paragraphsFromContainer(parsed, selector);
      if (paragraphs.length) return paragraphs;
    }
  }

  // Halaman hasil render/arsip: teks sudah di dalam DOM.
  const containers = [
    '#chapter-content',
    '.entry-content .text-left',
    '.text-left',
    '#chapter-reader',
    '.entry-content',
  ];
  for (const selector of containers) {
    const node = $(selector).first();
    if (!node.length) continue;
    const paragraphs = paragraphsFromContainer($, node);
    if (paragraphs.length) return paragraphs;
  }

  return [];
}

async function fetchHtml(url, timeout) {
  if (!url) return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, timeout));
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
        'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
        'User-Agent': USER_AGENT,
      },
    });
    if (!response.ok) return '';
    const type = String(response.headers.get('content-type') || '').toLowerCase();
    if (type && !type.includes('html') && !type.includes('text/plain')) return '';
    return await response.text();
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function loadSakuraChapter(url, timeout) {
  const started = Date.now();
  const total = Math.max(1000, Number(timeout) || TIMEOUT_MS);

  const directTimeout = Math.min(3000, Math.max(1000, Math.floor(total * 0.3)));
  const directHtml = await fetchHtml(url, directTimeout);
  const directParagraphs = parseSakuraChapterHtml(directHtml);
  if (directParagraphs.length) {
    return { paragraphs: directParagraphs, url, source: 'sakuranovel' };
  }

  const elapsed = Date.now() - started;
  const remaining = total - elapsed;
  if (remaining < 700) return null;

  const proxyUrl = `${TRANSLATE_PROXY}${encodeURIComponent(url)}`;
  const proxyHtml = await fetchHtml(proxyUrl, remaining);
  const proxyParagraphs = parseSakuraChapterHtml(proxyHtml);
  if (proxyParagraphs.length) {
    return {
      paragraphs: proxyParagraphs,
      url,
      source: 'sakuranovel',
      via: 'translate-proxy',
    };
  }
  return null;
}

async function fetchSakuraChapter({
  post = null,
  series = null,
  timeout = TIMEOUT_MS,
} = {}) {
  if (!ENABLED) return null;

  const url = chapterPageUrl(post);
  if (!url) return null;

  const cached = cacheGet(url);
  if (cached) return cached;

  const existing = inflight.get(url);
  if (existing) return existing;

  const task = loadSakuraChapter(url, timeout)
    .then((result) => {
      if (result) cacheSet(url, result);
      return result;
    })
    .catch(() => null)
    .finally(() => inflight.delete(url));
  inflight.set(url, task);
  return task;
}

module.exports = {
  parseSakuraChapterHtml,
  fetchSakuraChapter,
  chapterPageUrl,
  decodeBase64Payload,
  cleanParagraphs,
  SAKURA_PAGE_ENABLED: ENABLED,
  SAKURA_PAGE_TIMEOUT_MS: TIMEOUT_MS,
};
