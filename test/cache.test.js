'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TTLCache } = require('../src/lib/cache');

test('TTLCache menyajikan nilai fresh, stale, lalu membuang entri', () => {
  let now = 1000;
  const cache = new TTLCache({ max: 2, ttl: 100, staleTtl: 200, now: () => now });

  cache.set('a', { value: 1 });

  const fresh = cache.get('a');
  assert.equal(fresh.value.value, 1);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.fresh, true);

  now = 1150;
  const stale = cache.get('a');
  assert.equal(stale.value.value, 1);
  assert.equal(stale.stale, true);
  assert.equal(stale.fresh, false);

  now = 1400;
  assert.equal(cache.get('a'), undefined);

  const stats = cache.stats();
  assert.equal(stats.hits, 1);
  assert.equal(stats.staleHits, 1);
  assert.equal(stats.misses, 1);
  assert.equal(stats.expired, 1);
  assert.equal(stats.size, 0);
});

test('TTLCache memakai LRU saat kapasitas penuh', () => {
  let now = 0;
  const cache = new TTLCache({ max: 2, ttl: 1000, now: () => now });

  cache.set('a', 1);
  cache.set('b', 2);
  cache.get('a'); // sentuh a supaya b jadi paling lama
  cache.set('c', 3);

  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a').value, 1);
  assert.equal(cache.get('c').value, 3);
  assert.equal(cache.stats().evictions, 1);
});

test('TTLCache bisa menolak stale saat diminta', () => {
  let now = 0;
  const cache = new TTLCache({ max: 2, ttl: 100, staleTtl: 100, now: () => now });
  cache.set('a', 1);

  now = 150;
  assert.equal(cache.get('a', { allowStale: false }), undefined);
  // entri tetap disimpan untuk refresh di belakang
  assert.equal(cache.get('a').stale, true);
});

test('TTLCache mengabaikan TTL nol', () => {
  const cache = new TTLCache({ max: 2, ttl: 0 });
  assert.equal(cache.set('a', 1), false);
  assert.equal(cache.size, 0);
});
