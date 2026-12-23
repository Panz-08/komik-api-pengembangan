'use strict';

/** Utilitas pencarian yang dipakai bersama oleh route dan registry. */
const { AppError } = require('./errors');

/** Katalog genre kanonis yang dipakai UI dan endpoint /api/genres. */
const GENRES = [
  'Action',
  'Adult',
  'Adventure',
  'Comedy',
  'Drama',
  'Ecchi',
  'Fantasy',
  'Gender Bender',
  'Harem',
  'Historical',
  'Horror',
  'Isekai',
  'Josei',
  'Martial Arts',
  'Mature',
  'Mecha',
  'Military',
  'Music',
  'Mystery',
  'Psychological',
  'Romance',
  'School Life',
  'Sci-Fi',
  'Seinen',
  'Shoujo',
  'Shounen',
  'Slice of Life',
  'Smut',
  'Sports',
  'Supernatural',
  'Tragedy',
  'Wuxia',
  'Xianxia',
  'Xuanhuan',
];

const GENRE_ALIASES = {
  aksi: 'action',
  action: 'action',
  petualangan: 'adventure',
  adventure: 'adventure',
  komedi: 'comedy',
  comedy: 'comedy',
  drama: 'drama',
  fantasi: 'fantasy',
  fantasy: 'fantasy',
  horor: 'horror',
  horror: 'horror',
  misteri: 'mystery',
  mystery: 'mystery',
  romansa: 'romance',
  romantis: 'romance',
  romance: 'romance',
  cinta: 'romance',
  school: 'school life',
  sekolah: 'school life',
  'school life': 'school life',
  'slice of life': 'slice of life',
  'kehidupan sehari hari': 'slice of life',
  'sci fi': 'sci fi',
  scifi: 'sci fi',
  'science fiction': 'sci fi',
  'fiksi ilmiah': 'sci fi',
  'gender bender': 'gender bender',
  'martial arts': 'martial arts',
  'seni bela diri': 'martial arts',
  'bela diri': 'martial arts',
  supernatural: 'supernatural',
  isekai: 'isekai',
  mecha: 'mecha',
  robot: 'mecha',
  shonen: 'shounen',
  shounen: 'shounen',
  shojo: 'shoujo',
  shoujo: 'shoujo',
  seinen: 'seinen',
  josei: 'josei',
  historical: 'historical',
  sejarah: 'historical',
  military: 'military',
  militer: 'military',
  music: 'music',
  musik: 'music',
  olahraga: 'sports',
  sports: 'sports',
  tragedy: 'tragedy',
  tragedi: 'tragedy',
  psychological: 'psychological',
  psikologis: 'psychological',
  wuxia: 'wuxia',
  xianxia: 'xianxia',
  xuanhuan: 'xuanhuan',
  adult: 'adult',
  mature: 'mature',
  smut: 'smut',
  ecchi: 'ecchi',
  harem: 'harem',
};

const GENRE_DISPLAY = new Map(GENRES.map((name) => [GENRE_ALIASES[normalizeGenreKey(name)] || normalizeGenreKey(name), name]));

function normalizeGenreKey(value) {
  return normalizeTitle(value)
    .replace(/\b(sci)\s+(fi)\b/g, 'sci fi');
}

/** Kunci pembanding genre; "Aksi" dan "Action" dianggap sama. */
function genreKey(value) {
  const key = normalizeGenreKey(value);
  return GENRE_ALIASES[key] || key;
}

/** Nama genre baku untuk ditampilkan/dikirim balik, bila dikenal. */
function canonicalGenreName(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const key = genreKey(text);
  return GENRE_DISPLAY.get(key) || text;
}

function normalizeTitle(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function queryTokens(value) {
  return [...new Set(normalizeTitle(value).split(' ').filter(Boolean))];
}

/**
 * Skor relevansi sederhana berbasis judul.
 * Exact match > awalan > mengandung > jumlah token yang cocok.
 */
function scoreTitle(title, query) {
  const normalizedTitle = normalizeTitle(title);
  const normalizedQuery = normalizeTitle(query);
  const tokens = queryTokens(query);

  if (!normalizedTitle || !normalizedQuery) {
    return { score: 0, matchedTerms: 0, totalTerms: tokens.length };
  }

  const matched = tokens.filter((token) => normalizedTitle.includes(token));
  let score = tokens.length ? matched.length / tokens.length : 0;

  if (normalizedTitle === normalizedQuery) score += 1;
  else if (normalizedTitle.startsWith(normalizedQuery)) score += 0.5;
  else if (normalizedTitle.includes(normalizedQuery)) score += 0.25;

  return {
    score: Math.round(score * 1000) / 1000,
    matchedTerms: matched.length,
    totalTerms: tokens.length,
  };
}

/** Pecah "komikindo, shinigami" menjadi ['komikindo', 'shinigami']. */
function parseSiteList(value) {
  const source = Array.isArray(value) ? value : [value];
  return [
    ...new Set(
      source
        .flatMap((item) => String(item || '').split(','))
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

/** Daftar genre mentah (array/string/objek) -> array string unik. */
function cleanGenreList(value) {
  const out = [];
  const seen = new Set();

  const push = (input) => {
    if (input === undefined || input === null) return;
    if (Array.isArray(input)) {
      input.forEach(push);
      return;
    }
    if (typeof input === 'object') {
      push(input.name ?? input.label ?? input.title ?? input.slug ?? '');
      return;
    }
    for (const part of String(input).split(/[,;|]/)) {
      const text = part.replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!text) continue;
      const key = genreKey(text);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(text);
    }
  };

  push(value);
  return out;
}

/** Genre untuk parameter filter / meta: nama baku bila dikenali. */
function parseGenreList(value) {
  return cleanGenreList(value).map(canonicalGenreName).filter(Boolean);
}

/** Validasi parameter genre query. Melempar 400 bila isinya tidak aman. */
function parseGenreParam(value) {
  const source = Array.isArray(value) ? value : [value];
  const leaves = [];
  const collect = (input) => {
    if (input === undefined || input === null) return;
    if (Array.isArray(input)) {
      input.forEach(collect);
      return;
    }
    for (const part of String(input).split(/[,;|]/)) {
      const text = part.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (text.length > 40 || /[<>\0]/.test(text)) {
        throw new AppError('Parameter genre tidak valid', 400, 'BAD_REQUEST');
      }
      leaves.push(text);
    }
  };
  source.forEach(collect);
  const genres = parseGenreList(leaves);
  if (genres.length > 20) {
    throw new AppError('Maksimal 20 genre dalam satu permintaan', 400, 'BAD_REQUEST');
  }
  return genres;
}

function parseGenreKeys(value) {
  const source = Array.isArray(value) ? value : [value];
  return [
    ...new Set(
      parseGenreList(source)
        .map(genreKey)
        .filter(Boolean),
    ),
  ];
}

/** Cocokkan genre item dengan filter. Default cukup salah satu cocok. */
function genresMatch(itemGenres, wanted, mode = 'any') {
  const wantedKeys = Array.isArray(wanted)
    ? wanted.map(genreKey).filter(Boolean)
    : parseGenreKeys(wanted);
  if (!wantedKeys.length) return true;

  const itemKeys = new Set(cleanGenreList(itemGenres).map(genreKey));
  if (mode === 'all') return wantedKeys.every((key) => itemKeys.has(key));
  return wantedKeys.some((key) => itemKeys.has(key));
}

function sortResults(results, sort = 'relevance') {
  const copy = [...results];
  const byTitle = (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'id');

  if (sort === 'title') return copy.sort(byTitle);
  if (sort === 'site') {
    return copy.sort(
      (a, b) => String(a.site || '').localeCompare(String(b.site || '')) || byTitle(a, b),
    );
  }
  if (sort === 'type') {
    return copy.sort(
      (a, b) =>
        String(a.type || '').localeCompare(String(b.type || '')) ||
        (b.score || 0) - (a.score || 0) ||
        byTitle(a, b),
    );
  }

  return copy.sort((a, b) => (b.score || 0) - (a.score || 0) || byTitle(a, b));
}

/**
 * Gabungkan hasil berjudul sama. Item dengan skor tertinggi dipertahankan,
 * lalu sumber lain dicatat di `sources` supaya client tahu alternatifnya.
 */
function dedupeResults(results) {
  const groups = new Map();

  for (const item of results) {
    const key = `${item.type || 'comic'}:${normalizeTitle(item.title)}`;
    const source = {
      site: item.site || null,
      type: item.type || 'comic',
      url: item.url || null,
    };

    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, { ...item, sources: [source] });
      continue;
    }

    const best = (item.score || 0) > (existing.score || 0) ? { ...item } : existing;
    const mergedSources = [...(existing.sources || []), source];
    const seen = new Set();
    best.sources = mergedSources.filter((entry) => {
      const id = `${entry.type}:${entry.site}:${entry.url}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    groups.set(key, best);
  }

  return [...groups.values()];
}

module.exports = {
  GENRES,
  normalizeTitle,
  queryTokens,
  scoreTitle,
  parseSiteList,
  normalizeGenreKey,
  genreKey,
  canonicalGenreName,
  cleanGenreList,
  parseGenreList,
  parseGenreParam,
  parseGenreKeys,
  genresMatch,
  sortResults,
  dedupeResults,
};
