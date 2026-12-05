'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeTitle,
  scoreTitle,
  parseSiteList,
  sortResults,
  dedupeResults,
} = require('../src/lib/search');

test('normalizeTitle merapikan aksen, tanda baca, dan huruf', () => {
  assert.equal(normalizeTitle('  Solo  Leveling!! '), 'solo leveling');
  assert.equal(normalizeTitle('Café Élite'), 'cafe elite');
  assert.equal(normalizeTitle('A & B'), 'a b');
});

test('scoreTitle memberi skor lebih tinggi untuk kecocokan lebih dekat', () => {
  const exact = scoreTitle('Solo Leveling', 'solo leveling');
  const prefix = scoreTitle('Solo Leveling: Ragnarok', 'solo leveling');
  const contains = scoreTitle('The Solo Leveling Story', 'solo leveling');
  const partial = scoreTitle('Solo', 'solo leveling');

  assert.equal(exact.score, 2);
  assert.ok(prefix.score > contains.score);
  assert.ok(contains.score > partial.score);
  assert.equal(exact.matchedTerms, 2);
  assert.equal(exact.totalTerms, 2);
});

test('parseSiteList menerima string, array, dan membuang duplikat', () => {
  assert.deepEqual(parseSiteList('komikindo, Shinigami ,komikindo'), [
    'komikindo',
    'shinigami',
  ]);
  assert.deepEqual(parseSiteList(['a', 'b,c']), ['a', 'b', 'c']);
  assert.deepEqual(parseSiteList(null), []);
});

test('dedupeResults menggabungkan judul sama dan menyimpan sumbernya', () => {
  const results = dedupeResults([
    { type: 'comic', title: 'Solo Leveling', site: 'komikindo', url: 'a', score: 0.5 },
    { type: 'comic', title: 'Solo  Leveling!', site: 'komiku', url: 'b', score: 0.9 },
    { type: 'novel', title: 'Solo Leveling', site: 'sakuranovel', url: 'c', score: 0.4 },
  ]);

  assert.equal(results.length, 2);
  const comic = results.find((item) => item.type === 'comic');
  assert.equal(comic.score, 0.9);
  assert.equal(comic.site, 'komiku');
  assert.equal(comic.sources.length, 2);
  assert.deepEqual(
    comic.sources.map((source) => source.site),
    ['komikindo', 'komiku'],
  );
});

test('sortResults mendukung relevance, title, site, dan type', () => {
  const items = [
    { type: 'novel', title: 'Beta', site: 'sakuranovel', score: 0.2 },
    { type: 'comic', title: 'Alpha', site: 'komikindo', score: 0.9 },
    { type: 'comic', title: 'Gamma', site: 'komiku', score: 0.5 },
  ];

  assert.deepEqual(
    sortResults(items, 'relevance').map((item) => item.title),
    ['Alpha', 'Gamma', 'Beta'],
  );
  assert.deepEqual(
    sortResults(items, 'title').map((item) => item.title),
    ['Alpha', 'Beta', 'Gamma'],
  );
  assert.deepEqual(
    sortResults(items, 'site').map((item) => item.site),
    ['komikindo', 'komiku', 'sakuranovel'],
  );
  assert.deepEqual(
    sortResults(items, 'type').map((item) => item.type),
    ['comic', 'comic', 'novel'],
  );
});
