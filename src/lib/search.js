'use strict';

/** Utilitas pencarian yang dipakai bersama oleh route dan registry. */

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
  normalizeTitle,
  queryTokens,
  scoreTitle,
  parseSiteList,
  sortResults,
  dedupeResults,
};
