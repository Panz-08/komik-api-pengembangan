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
const INDOWEBNOVEL_DEFAULT_BASE = 'https://indowebnovel.id';
const INDOWEBNOVEL_BASE_URL = String(
  process.env.INDOWEBNOVEL_BASE_URL || INDOWEBNOVEL_DEFAULT_BASE,
).replace(/\/+$/, '');
const MEIONOVELS_DEFAULT_BASE = 'https://meionovels.com';
const MEIONOVELS_BASE_URL = String(
  process.env.MEIONOVELS_BASE_URL || MEIONOVELS_DEFAULT_BASE,
).replace(/\/+$/, '');
const EXTERNAL_COVER_ENABLED = process.env.SAKURANOVEL_EXTERNAL_COVER !== '0';
const EXTERNAL_COVER_TTL_MS = 24 * 60 * 60 * 1000;
const EXTERNAL_COVER_MISS_TTL_MS = 30 * 60 * 1000;
const EXTERNAL_TIMEOUT_MS = Math.max(
  800,
  Number(process.env.SAKURANOVEL_EXTERNAL_TIMEOUT_MS || 2600) || 2600,
);
// Beberapa judul Sakuranovel memakai judul Inggris berbeda dari mirror.
const NOVEL_TITLE_ALIASES = {
  'isekai-walking': ['Walking in Another World'],
};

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

function sourceBaseUrl(source) {
  if (source === 'novelqi') return NOVELQI_BASE_URL;
  if (source === 'indowebnovel') return INDOWEBNOVEL_BASE_URL;
  if (source === 'meionovels') return MEIONOVELS_BASE_URL;
  return '';
}

function baseHost(value) {
  try {
    return new URL(value).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function canLookupExternalCover(source = 'novelqi') {
  if (!SCRAPE_ENABLED || !EXTERNAL_COVER_ENABLED) return false;
  // Jangan buka koneksi eksternal di test runner kecuali mirror itu diarahkan
  // ke server tes lewat env base URL masing-masing.
  if (IS_TEST_RUNNER) {
    const base = String(process.env[
      source === 'novelqi'
        ? 'NOVELQI_BASE_URL'
        : source === 'indowebnovel'
          ? 'INDOWEBNOVEL_BASE_URL'
          : 'MEIONOVELS_BASE_URL'
    ] || '');
    const def =
      source === 'novelqi'
        ? NOVELQI_DEFAULT_BASE
        : source === 'indowebnovel'
          ? INDOWEBNOVEL_DEFAULT_BASE
          : MEIONOVELS_DEFAULT_BASE;
    if (!base || base.replace(/\/+$/, '') === def) return false;
  }
  return true;
}

function matchTokens(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

function keyTokens(value) {
  const tokens = matchTokens(value);
  if (tokens[0] === 'the') tokens.shift();
  return tokens;
}

function matchKey(value, { stripId = false } = {}) {
  let text = String(value || '').trim();
  if (stripId) text = text.replace(/-\d+$/, '');
  return keyTokens(text).join('');
}

function allowedExternalCoverHost(hostname, source = '') {
  const host = String(hostname || '').toLowerCase().replace(/^www\./, '');
  if (!host) return false;

  const matchSource = (name) => {
    const base = sourceBaseUrl(name);
    if (!base) return false;
    const target = baseHost(base);
    if (!target) return false;
    return host === target || host.endsWith(`.${target}`);
  };

  if (source) return matchSource(source);
  if (
    host === 'covers.novelqi.com' ||
    host === 'novelqi.com' ||
    host.endsWith('.novelqi.com')
  ) {
    return true;
  }
  return (
    matchSource('novelqi') ||
    matchSource('indowebnovel') ||
    matchSource('meionovels')
  );
}

function isTrustedExternalCover(url, source = '') {
  try {
    const parsed = new URL(String(url || ''));
    return (
      /^https?:$/.test(parsed.protocol) &&
      allowedExternalCoverHost(parsed.hostname, source)
    );
  } catch {
    return false;
  }
}

function tokenSequenceIn(needle, haystack) {
  if (!needle.length || needle.length > haystack.length) return false;
  if (needle.length < 2 || needle.join('').length < 8) return false;
  const end = haystack.length - needle.length;
  for (let start = 0; start <= end; start += 1) {
    let ok = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function commonPrefixLength(a, b) {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i += 1;
  return i;
}

function resultSlugTokens(slug) {
  const tokens = keyTokens(String(slug || '').replace(/-\d+$/, ''));
  if (tokens.length && /^\d+$/.test(tokens[tokens.length - 1])) tokens.pop();
  return tokens;
}

/** Skor kecocokan hasil mirror: 1 exact, 2 judul target ada di hasil, 3 prefix judul. */
function mirrorMatchTier(target = {}, item = {}) {
  if (!item || typeof item !== 'object') return 0;
  const slugText = String(target.slug || '');
  const titleText = String(target.title || titleFromSlug(slugText));
  const targetSlugKey = matchKey(slugText);
  const targetTitleKey = matchKey(titleText);
  const resultSlugKey = matchKey(item.slug);
  const resultSlugBase = matchKey(item.slug, { stripId: true });
  const resultTitleKey = matchKey(item.title);

  if (!resultSlugKey && !resultTitleKey) return 0;
  if (
    (targetSlugKey && (targetSlugKey === resultSlugKey || targetSlugKey === resultSlugBase)) ||
    (targetSlugKey && targetSlugKey === resultTitleKey) ||
    (targetTitleKey &&
      (targetTitleKey === resultTitleKey ||
        targetTitleKey === resultSlugKey ||
        targetTitleKey === resultSlugBase))
  ) {
    return 1;
  }

  const targetSlugTokens = keyTokens(slugText);
  const targetTitleTokens = keyTokens(titleText);
  const resultSlugToks = resultSlugTokens(item.slug);
  const resultTitleToks = keyTokens(item.title);
  if (
    tokenSequenceIn(targetSlugTokens, resultSlugToks) ||
    tokenSequenceIn(targetSlugTokens, resultTitleToks) ||
    tokenSequenceIn(targetTitleTokens, resultSlugToks) ||
    tokenSequenceIn(targetTitleTokens, resultTitleToks)
  ) {
    return 2;
  }

  // Mirror kadang menggabungkan kata ("Hell Mode" -> "Hellmode") atau
  // menyingkat judul; cukup cocokkan awalan kunci yang panjang.
  for (const a of [targetSlugKey, targetTitleKey]) {
    if (a.length < 12) continue;
    for (const b of [resultSlugKey, resultSlugBase, resultTitleKey]) {
      if (b.length < 12) continue;
      if (commonPrefixLength(a, b) >= 8) return 3;
    }
  }
  return 0;
}

function bestMirrorMatch(target, results) {
  if (!Array.isArray(results) || !results.length) return null;
  let best = null;
  results.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const tier = mirrorMatchTier(target, item);
    if (!tier) return;
    if (!best || tier < best.tier || (tier === best.tier && index < best.index)) {
      best = { item, tier, index };
    }
  });
  return best;
}

/** Pilih cover NovelQi yang judul/slug-nya cocok dengan seri Sakuranovel. */
function matchNovelQiCover({ slug = '', title = '' } = {}, results = []) {
  if (!Array.isArray(results) || !results.length) return null;
  let best = null;
  results.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const coverUrl = typeof item.coverUrl === 'string' ? item.coverUrl.trim() : '';
    if (!isTrustedExternalCover(coverUrl, 'novelqi')) return;
    const tier = mirrorMatchTier({ slug, title }, item);
    if (!tier) return;
    if (!best || tier < best.tier || (tier === best.tier && index < best.index)) {
      best = { coverUrl, tier, index };
    }
  });
  return best ? best.coverUrl : null;
}

const MIRROR_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

async function fetchJson(url, timeout = EXTERNAL_TIMEOUT_MS) {
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(800, Number(timeout) || EXTERNAL_TIMEOUT_MS)),
    headers: { Accept: 'application/json', 'User-Agent': MIRROR_UA },
  });
  if (!response || !response.ok) return null;
  return response.json().catch(() => null);
}

async function fetchTextHead(url, { timeout = EXTERNAL_TIMEOUT_MS, maxBytes = 260000 } = {}) {
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(800, Number(timeout) || EXTERNAL_TIMEOUT_MS)),
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
      'User-Agent': MIRROR_UA,
    },
  });
  if (!response || !response.ok) return '';
  if (!response.body || typeof response.body.getReader !== 'function') {
    return (await response.text().catch(() => '')).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      chunks.push(Buffer.from(value));
      size += value.byteLength;
    }
  } catch {
    // Kalau koneksi putus setelah <head> terbaca, tetap coba parse.
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
  return Buffer.concat(chunks).slice(0, maxBytes).toString('utf8');
}

function mirrorQueryVariants(title, { allowShort = false } = {}) {
  const variants = [];
  const add = (value) => {
    const text = cleanText(value);
    if (text && !variants.includes(text)) variants.push(text);
  };
  const base = cleanText(title);
  add(base);
  if (base.includes("'")) add(base.replace(/'/g, '’'));
  if (base.includes('’')) add(base.replace(/’/g, "'"));
  if (base) {
    // "Fourth Princes Debauchery" (dari slug) -> "Fourth Prince Debauchery".
    const simplifiedWords = base
      .split(' ')
      .map((word) =>
        word.length > 4 && /s$/i.test(word) && !/ss$/i.test(word)
          ? word.slice(0, -1)
          : word,
      );
    const simplified = simplifiedWords.join(' ');
    add(simplified);
    if (allowShort && simplifiedWords.length > 2) {
      add(simplifiedWords.slice(0, 2).join(' '));
    }
  }
  return variants.slice(0, allowShort ? 4 : 3);
}

async function fetchNovelQiCover(slug, title, timeout = EXTERNAL_TIMEOUT_MS) {
  const key = String(slug || '').trim().toLowerCase();
  const primary = cleanText(title) || titleFromSlug(slug);
  const queries = [primary, ...(NOVEL_TITLE_ALIASES[key] || [])].filter(
    (value, index, list) => value && list.indexOf(value) === index,
  );
  for (const query of queries) {
    const url =
      `${NOVELQI_BASE_URL}/api/search-novels?q=${encodeURIComponent(query)}&limit=5`;
    const data = await fetchJson(url, timeout);
    const results = data && Array.isArray(data.results) ? data.results : [];
    const cover = matchNovelQiCover({ slug, title: query }, results);
    if (cover) return cover;
  }
  return null;
}

async function searchIndowebnovel(query, timeout) {
  const url =
    `${INDOWEBNOVEL_BASE_URL}/wp-json/wp/v2/search?search=${encodeURIComponent(query)}` +
    '&per_page=5';
  const data = await fetchJson(url, timeout);
  if (!Array.isArray(data)) return [];
  const results = [];
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const link = String(item.url || '');
    if (!link) continue;
    let slug = '';
    try {
      const match = new URL(link).pathname.match(/\/series\/([^/]+)\/?/);
      if (match) slug = decodeURIComponent(match[1]);
    } catch {
      // ignore
    }
    if (!slug && !/\/series\//.test(link)) continue;
    results.push({ slug, title: cleanText(item.title || ''), url: link });
  }
  return results;
}

async function coverFromMirrorPage(pageUrl, source, timeout) {
  const html = await fetchTextHead(pageUrl, {
    timeout: Math.max(Number(timeout) || EXTERNAL_TIMEOUT_MS, 5000),
    maxBytes: 180000,
  });
  if (!html) return null;
  const parsed = parseNovelPage(html, pageUrl);
  const cover = parsed && parsed.cover ? parsed.cover : null;
  return isTrustedExternalCover(cover, source) ? cover : null;
}

function coverFromEmbedHtml(html, pageUrl, source) {
  if (!html) return null;
  try {
    const $ = cheerio.load(html);
    const src = $('.wp-embed-featured-image img, .wp-embed-featured-image a img')
      .first()
      .attr('src');
    const cover = src ? toAbs(src, pageUrl) : '';
    return isTrustedExternalCover(cover, source) ? cover : null;
  } catch {
    return null;
  }
}

async function coverFromIndowebnovelPage(pageUrl, timeout) {
  const cleanUrl = String(pageUrl || '').replace(/\/+$/, '');
  if (!cleanUrl) return null;
  // Halaman /embed/ jauh lebih kecil dan cepat; beberapa seri tidak punya
  // featured image di embed, jadi baru jatuh ke halaman seri penuh.
  try {
    const embedHtml = await fetchTextHead(`${cleanUrl}/embed/`, {
      timeout,
      maxBytes: 100000,
    });
    const embedCover = coverFromEmbedHtml(embedHtml, `${cleanUrl}/embed/`, 'indowebnovel');
    if (embedCover) return embedCover;
  } catch {
    // lanjut ke halaman penuh
  }
  return coverFromMirrorPage(cleanUrl, 'indowebnovel', timeout);
}

async function fetchIndowebnovelCover(slug, title, timeout = EXTERNAL_TIMEOUT_MS) {
  const queries = mirrorQueryVariants(cleanText(title) || titleFromSlug(slug));
  for (const query of queries) {
    let results = [];
    try {
      results = await searchIndowebnovel(query, timeout);
    } catch {
      results = [];
    }
    if (!results.length) continue;
    const ordered = results
      .map((item) => ({ item, tier: mirrorMatchTier({ slug, title: query }, item) }))
      .filter((entry) => entry.tier > 0)
      .sort((a, b) => a.tier - b.tier);
    for (const entry of ordered.slice(0, 2)) {
      const cover = await coverFromIndowebnovelPage(entry.item.url, timeout);
      if (cover) return cover;
    }
  }
  return null;
}

function meionovelsSlugFromHref(href, baseUrl) {
  try {
    const url = new URL(href, baseUrl);
    if (!allowedExternalCoverHost(url.hostname, 'meionovels')) return '';
    const match = url.pathname.match(/^\/novel\/([^/]+)\/?/);
    return match ? decodeURIComponent(match[1]) : '';
  } catch {
    return '';
  }
}

async function fetchMeionovelsCover(slug, title, timeout = EXTERNAL_TIMEOUT_MS) {
  const queries = mirrorQueryVariants(cleanText(title) || titleFromSlug(slug), {
    allowShort: true,
  });
  for (const query of queries) {
    let html = '';
    try {
      html = await fetchTextHead(
        `${MEIONOVELS_BASE_URL}/?s=${encodeURIComponent(query)}`,
        { timeout, maxBytes: 300000 },
      );
    } catch {
      html = '';
    }
    if (!html) continue;
    const candidates = [];
    const seen = new Set();
    try {
      const $ = cheerio.load(html);
      $('a[href*="/novel/"]').each((_, el) => {
        const href = String($(el).attr('href') || '');
        const candidateSlug = meionovelsSlugFromHref(href, MEIONOVELS_BASE_URL);
        if (!candidateSlug || seen.has(candidateSlug)) return;
        seen.add(candidateSlug);
        candidates.push({
          slug: candidateSlug,
          title: '',
          url: new URL(`/novel/${encodeURIComponent(candidateSlug)}/`, `${MEIONOVELS_BASE_URL}/`).href,
        });
      });
    } catch {
      continue;
    }
    if (!candidates.length) continue;
    const matched = bestMirrorMatch({ slug, title: query }, candidates);
    const choices = [];
    if (matched) choices.push(matched.item);
    // Pencarian Meionovels cukup spesifik: saat hanya ada sedikit hasil,
    // hasil teratas biasanya memakai judul terjemahan yang berbeda dari slug.
    if (!choices.length && candidates.length <= 3) choices.push(candidates[0]);
    for (const candidate of choices.slice(0, 2)) {
      const cover = await coverFromMirrorPage(candidate.url, 'meionovels', timeout);
      if (cover) return cover;
    }
  }
  return null;
}

const externalInflight = new Map();

async function resolveExternalCoverEntry(slug, { title = '', timeout = EXTERNAL_TIMEOUT_MS } = {}) {
  const key = String(slug || '').trim().toLowerCase();
  if (!key || !/^[a-z0-9][a-z0-9-]*$/i.test(key)) return null;
  if (!canLookupExternalCover('novelqi') && !canLookupExternalCover('indowebnovel') && !canLookupExternalCover('meionovels')) {
    return null;
  }

  const cached = externalCoverCache.get(key);
  if (cached) return cached.value;
  if (externalInflight.has(key)) return externalInflight.get(key);

  const task = (async () => {
    const queryTitle = cleanText(title) || coverTitle(key) || titleFromSlug(key);
    const perTimeout = Math.min(EXTERNAL_TIMEOUT_MS, Number(timeout) || EXTERNAL_TIMEOUT_MS);
    let entry = null;

    if (canLookupExternalCover('novelqi')) {
      try {
        const cover = await fetchNovelQiCover(key, queryTitle, perTimeout);
        if (cover) entry = { url: cover, source: 'novelqi' };
      } catch {
        entry = null;
      }
    }

    if (!entry) {
      const fallbacks = [];
      if (canLookupExternalCover('indowebnovel')) {
        fallbacks.push(
          (async () => {
            const url = await fetchIndowebnovelCover(key, queryTitle, perTimeout);
            if (!url) throw null;
            return { url, source: 'indowebnovel' };
          })(),
        );
      }
      if (canLookupExternalCover('meionovels')) {
        fallbacks.push(
          (async () => {
            const url = await fetchMeionovelsCover(key, queryTitle, perTimeout);
            if (!url) throw null;
            return { url, source: 'meionovels' };
          })(),
        );
      }
      if (fallbacks.length) {
        entry = await Promise.any(fallbacks).catch(() => null);
      }
    }

    externalCoverCache.set(
      key,
      entry,
      entry ? EXTERNAL_COVER_TTL_MS : EXTERNAL_COVER_MISS_TTL_MS,
    );
    return entry;
  })().finally(() => externalInflight.delete(key));

  externalInflight.set(key, task);
  return task;
}

async function resolveExternalCover(slug, options = {}) {
  const entry = await resolveExternalCoverEntry(slug, options);
  return entry && entry.url ? entry.url : null;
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
    const externalTask = resolveExternalCoverEntry(key, {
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
      if (external && external.url) {
        meta = {
          ...meta,
          cover: external.url,
          coverSource: external.source || 'novelqi',
        };
      }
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
  const entry = await resolveExternalCoverEntry(key, {
    title: title || coverTitle(key),
    timeout: Math.min(EXTERNAL_TIMEOUT_MS, 3200),
  });
  if (entry && entry.url) {
    return { url: entry.url, source: entry.source || 'novelqi' };
  }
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
async function fetchCoverBytes(
  url,
  { timeout = SCRAPE_TIMEOUT_MS, maxBytes = 5 * 1024 * 1024, referer = '' } = {},
) {
  if (!isHttpUrl(url)) return null;
  let originReferer = `${BASE_URL}/`;
  try {
    originReferer = `${new URL(url).origin}/`;
  } catch {
    // pakai referer bawaan
  }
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
        Referer: referer || originReferer,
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
  resolveExternalCoverEntry,
  matchNovelQiCover,
  isTrustedExternalCover,
  applyNovelMeta,
  fetchCoverBytes,
  rememberNovel,
  escapeXml,
  isHttpUrl,
};
