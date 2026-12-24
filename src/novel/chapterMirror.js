'use strict';
/**
 * Fallback teks chapter novel dari mirror MGNovel.
 *
 * REST API WordPress Sakuranovel saat ini mengosongkan `content.rendered`
 * dan hanya menyisakan `excerpt` (400 kata). MGNovel memuat terjemahan
 * chapter yang sama secara lengkap, jadi dipakai best-effort hanya saat
 * konten utama kosong. Di test runner default fallback ini tidak melakukan
 * request jaringan supaya tes tetap deterministik.
 */
const cheerio = require('cheerio');
const { htmlToParagraphs } = require('./util');

const DEFAULT_BASE_URL = 'https://web.mgnovel.id';
const BASE_URL = String(process.env.MGNOVEL_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
const USER_AGENT =
  process.env.MGNOVEL_USER_AGENT ||
  'KomikNovelAPI/2.4 (chapter-mirror; creator: Panz-08)';
const TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.SAKURANOVEL_MIRROR_TIMEOUT_MS || 8000) || 8000,
);
const MODE = String(process.env.SAKURANOVEL_MIRROR_CONTENT || '').trim();
const IS_TEST_RUNNER = Boolean(process.env.NODE_TEST_CONTEXT);
const ENABLED = MODE !== '0' && (MODE === '1' || !IS_TEST_RUNNER);

function parseMirrorChapter(html) {
  const $ = cheerio.load(String(html || ''));
  let box = $('#chapterContent').first();
  if (!box.length) box = $('.chapter-content').not('style').first();
  if (!box.length) return [];

  const clone = box.clone();
  clone.find('script, style, noscript, iframe, ins').remove();
  // MGNovel memisahkan paragraf dengan dua <br>; newline di source HTML
  // hanyalah formatting dan tidak boleh ikut memecah paragraf.
  const marked = String(clone.html() || '')
    .replace(/\r?\n/g, ' ')
    .replace(/(?:<br\s*\/?>\s*){2,}/gi, '\n\n')
    .replace(/<br\s*\/?>/gi, ' ');
  const paragraphs = htmlToParagraphs(marked)
    .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
    .filter((paragraph) => paragraph && !/^[-–—*~_]{3,}$/.test(paragraph));
  return paragraphs;
}

function normalizeTitle(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function nextChapterNumber(post, series) {
  const text = `${post?.title?.rendered || post?.title || ''} ${series?.title || ''}`;
  const match = String(text).match(/(?:chapter|chap|ch|bab|episode|eps)\.?\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (match) return match[1];
  return null;
}

async function fetchText(url, timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
        'User-Agent': USER_AGENT,
      },
    });
    if (!response.ok) return '';
    const type = String(response.headers.get('content-type') || '').toLowerCase();
    if (type && !type.includes('html')) return '';
    return await response.text();
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function findMirrorSlug(seriesTitle, timeout) {
  const title = normalizeTitle(seriesTitle);
  if (!title) return '';
  const html = await fetchText(`${BASE_URL}/?s=${encodeURIComponent(seriesTitle)}`, timeout);
  if (!html) return '';
  const $ = cheerio.load(html);
  let found = '';
  $('a.novel-card, .novel-card, .card').each((_, el) => {
    if (found) return false;
    const card = $(el);
    const anchor = card.is('a') ? card : card.find('a[href]').first();
    const href = anchor.attr('href') || '';
    const label = card.find('.novel-title').first().text() || anchor.attr('title') || '';
    if (normalizeTitle(label) !== title) return;
    try {
      const path = new URL(href, `${BASE_URL}/`).pathname;
      const parts = path.split('/').filter(Boolean);
      if (parts.length === 1 && /^[a-z0-9][a-z0-9-]*$/i.test(parts[0])) found = parts[0];
    } catch {
      // abaikan href tidak valid
    }
    return false;
  });
  return found;
}

async function fetchMirrorChapter({
  post = null,
  series = null,
  timeout = TIMEOUT_MS,
} = {}) {
  if (!ENABLED) return null;

  const chapterNumber = nextChapterNumber(post, series);
  if (!chapterNumber) return null;
  const safeTimeout = Math.max(500, Number(timeout) || TIMEOUT_MS);
  const deadline = Date.now() + safeTimeout;
  const remaining = () => deadline - Date.now();
  const slugs = [];
  const seriesSlug = String(series?.slug || '').trim().toLowerCase();
  if (seriesSlug && /^[a-z0-9][a-z0-9-]*$/.test(seriesSlug)) slugs.push(seriesSlug);

  const trySlug = async (slug) => {
    const budget = Math.min(safeTimeout, remaining());
    if (budget < 250) return null;
    const url = `${BASE_URL}/${encodeURIComponent(slug)}/${encodeURIComponent(chapterNumber)}/`;
    const html = await fetchText(url, budget);
    const paragraphs = parseMirrorChapter(html);
    return paragraphs.length ? { paragraphs, url, source: 'mgnovel' } : null;
  };

  for (const slug of slugs) {
    const result = await trySlug(slug);
    if (result) return result;
  }

  const seriesTitle = series?.title || '';
  if (!seriesTitle) return null;
  const searchBudget = Math.min(safeTimeout, remaining());
  if (searchBudget < 250) return null;
  const foundSlug = await findMirrorSlug(seriesTitle, searchBudget);
  if (foundSlug && !slugs.includes(foundSlug)) return trySlug(foundSlug);
  return null;
}

module.exports = {
  parseMirrorChapter,
  fetchMirrorChapter,
  nextChapterNumber,
  MIRROR_ENABLED: ENABLED,
  MIRROR_BASE_URL: BASE_URL,
};
