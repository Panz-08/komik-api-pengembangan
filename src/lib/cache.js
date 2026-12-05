'use strict';

/**
 * Cache TTL kecil untuk serverless.
 *
 * Fitur:
 * - LRU sederhana (Map dengan sentuhan ulang).
 * - Stale-while-revalidate: entri yang sudah lewat TTL masih disajikan selama
 *   jendela `staleTtl`, sementara pemanggil bisa memicu refresh di belakang.
 * - Statistik hit/miss/stale agar kondisi cache bisa dilihat di /health.
 *
 * Semua satuan waktu memakai milidetik.
 */
class TTLCache {
  constructor({ max = 500, ttl = 300_000, staleTtl = 0, now = () => Date.now() } = {}) {
    this.max = Math.max(1, Number(max) || 1);
    this.ttl = Math.max(0, Number(ttl) || 0);
    this.staleTtl = Math.max(0, Number(staleTtl) || 0);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.map = new Map();
    this.counters = {
      hits: 0,
      staleHits: 0,
      misses: 0,
      sets: 0,
      evictions: 0,
      expired: 0,
    };
  }

  /**
   * @param {string} key
   * @param {{allowStale?: boolean}} [options]
   * @returns {{value: any, ageMs: number, stale: boolean, fresh: boolean, expiresInMs: number}|undefined}
   */
  get(key, { allowStale = true } = {}) {
    const entry = this.map.get(key);
    if (!entry) {
      this.counters.misses += 1;
      return undefined;
    }

    const now = this.now();
    const fresh = entry.expiresAt > now;
    const stale = !fresh && entry.staleUntil > now;

    if (!fresh && !stale) {
      this.map.delete(key);
      this.counters.expired += 1;
      this.counters.misses += 1;
      return undefined;
    }

    if (!fresh && !allowStale) {
      this.counters.misses += 1;
      return undefined;
    }

    // sentuh ulang supaya urutan Map mendekati LRU
    this.map.delete(key);
    this.map.set(key, entry);

    if (fresh) this.counters.hits += 1;
    else this.counters.staleHits += 1;

    return {
      value: entry.value,
      ageMs: now - entry.createdAt,
      stale: !fresh,
      fresh,
      expiresInMs: Math.max(0, entry.expiresAt - now),
    };
  }

  set(key, value, ttl = this.ttl) {
    const ttlMs = Math.max(0, Number(ttl) || 0);
    if (!ttlMs) return false;

    if (this.map.has(key)) this.map.delete(key);
    while (this.map.size >= this.max) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
      this.counters.evictions += 1;
    }

    const now = this.now();
    this.map.set(key, {
      value,
      createdAt: now,
      expiresAt: now + ttlMs,
      staleUntil: now + ttlMs + this.staleTtl,
    });
    this.counters.sets += 1;
    return true;
  }

  delete(key) {
    return this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }

  stats() {
    const total =
      this.counters.hits + this.counters.staleHits + this.counters.misses;
    return {
      ...this.counters,
      size: this.map.size,
      max: this.max,
      ttlMs: this.ttl,
      staleTtlMs: this.staleTtl,
      hitRate: total
        ? Number(((this.counters.hits + this.counters.staleHits) / total).toFixed(4))
        : 0,
    };
  }
}

module.exports = { TTLCache };
