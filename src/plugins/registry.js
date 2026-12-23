'use strict';
/**
 * Daftar plugin + dispatcher. Menambah situs baru = tambahkan satu baris di `plugins`.
 *
 * Registry juga menangani:
 * - multi-source fallback: sumber utama gagal -> coba sumber aktif lain.
 * - cache hasil ternormalisasi dengan stale-while-revalidate.
 * - skor relevansi untuk advanced search.
 */
const { AppError } = require('../lib/errors');
const { decodeId } = require('../lib/util');
const { TTLCache } = require('../lib/cache');
const { parseSiteList, scoreTitle } = require('../lib/search');

const plugins = [
  new (require('./komikindoCh'))(),
  new (require('./komikuOrg'))(),
  new (require('./komikuAsia'))(),
  new (require('./mgkomik'))(),
  new (require('./shinigami'))(),
];

const numberFromEnv = (name, fallback, min = 0) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
};

const SEARCH_TIMEOUT_MS = numberFromEnv('SEARCH_TIMEOUT_MS', 25000, 1000);
const FALLBACK_TIMEOUT_MS = numberFromEnv('FALLBACK_TIMEOUT_MS', 15000, 1000);
const CACHE_TTL_MS = numberFromEnv('CACHE_TTL_SECONDS', 300, 0) * 1000;
const CACHE_STALE_TTL_MS = numberFromEnv('CACHE_STALE_TTL_SECONDS', 900, 0) * 1000;
const FALLBACK_ENABLED = process.env.MULTI_SOURCE_FALLBACK !== '0';

const cache = new TTLCache({
  max: numberFromEnv('CACHE_MAX_ENTRIES', 500, 1),
  ttl: CACHE_TTL_MS,
  staleTtl: CACHE_STALE_TTL_MS,
});
const inflight = new Map();

const FALLBACK_STATUS = new Set([404, 502, 503, 504]);
const FALLBACK_CODES = new Set([
  'NOT_FOUND',
  'TIMEOUT',
  'CLOUDFLARE',
  'DISABLED',
  'NETWORK_ERROR',
  'UPSTREAM_BLOCKED',
  'UPSTREAM_ERROR',
  'UPSTREAM_INVALID',
  'UPSTREAM_UNAVAILABLE',
]);

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new AppError(`${label} timeout`, 504, 'TIMEOUT')), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function getPlugin(site) {
  if (!site) throw new AppError('Parameter site wajib diisi (lihat /api/sites)', 400, 'BAD_REQUEST');
  const key = String(site).toLowerCase();
  const p = plugins.find((x) => x.id === key || x.name.toLowerCase() === key);
  if (!p) throw new AppError(`Situs "${site}" tidak dikenal`, 400, 'BAD_REQUEST');
  if (!p.enabled) {
    throw new AppError(`Situs "${p.id}" sedang dinonaktifkan${p.note ? ': ' + p.note : ''}`, 503, 'DISABLED');
  }
  return p;
}

const enabledPlugins = () => plugins.filter((p) => p.enabled);

/** Error mana yang layak dicoba ke sumber lain? */
function isFallbackable(error) {
  if (!(error instanceof AppError)) return true;
  if (error.status === 400 || error.code === 'BAD_REQUEST') return false;
  return FALLBACK_STATUS.has(error.status) || FALLBACK_CODES.has(error.code);
}

function combineErrors(errors) {
  const list = errors.filter(Boolean);
  if (!list.length) {
    return new AppError('Tidak ada sumber yang bisa dipakai', 503, 'UPSTREAM_UNAVAILABLE');
  }
  if (list.every((error) => error.status === 404)) {
    return new AppError('Data tidak ditemukan di semua sumber', 404, 'NOT_FOUND');
  }
  const preferred =
    list.find((error) => error.status >= 500) ||
    list.find((error) => error.status !== 404) ||
    list[0];
  if (preferred instanceof AppError) {
    return new AppError(preferred.message, preferred.status, preferred.code, preferred.retryable);
  }
  return new AppError(preferred.message || 'Gagal mengambil data', 502, 'UPSTREAM_ERROR');
}

/**
 * Baca cache, sajikan stale bila ada, dan refresh di belakang.
 * @returns {Promise<{value: any, cached: boolean, stale: boolean, ageMs: number}>}
 */
async function cachedCall(key, fn) {
  const hit = cache.get(key);

  if (hit && !hit.stale) {
    return { value: hit.value, cached: true, stale: false, ageMs: hit.ageMs };
  }

  if (hit && hit.stale) {
    if (!inflight.has(key)) {
      const refresh = Promise.resolve()
        .then(fn)
        .then((value) => {
          cache.set(key, value, CACHE_TTL_MS);
          return value;
        })
        .catch(() => {})
        .finally(() => inflight.delete(key));
      inflight.set(key, refresh);
    }
    return { value: hit.value, cached: true, stale: true, ageMs: hit.ageMs };
  }

  const pending = inflight.get(key);
  if (pending) {
    return { value: await pending, cached: true, stale: false, ageMs: 0 };
  }

  const task = Promise.resolve().then(fn);
  inflight.set(key, task);
  try {
    const value = await task;
    cache.set(key, value, CACHE_TTL_MS);
    return { value, cached: false, stale: false, ageMs: 0 };
  } finally {
    inflight.delete(key);
  }
}

async function runOne(plugin, key, fn) {
  const started = Date.now();
  try {
    const result = await cachedCall(key, () =>
      withTimeout(Promise.resolve().then(() => fn(plugin)), FALLBACK_TIMEOUT_MS, plugin.id),
    );
    return { plugin, ...result, ms: Date.now() - started };
  } catch (error) {
    error.ms = Date.now() - started;
    throw error;
  }
}

/** Jalankan beberapa target paralel, pilih sukses pertama sesuai urutan target. */
async function runTargets(targets, keyPrefix, fn) {
  const started = Date.now();
  const settled = await Promise.allSettled(
    targets.map((plugin) => runOne(plugin, `${keyPrefix}:${plugin.id}`, fn)),
  );

  const attempts = settled.map((result, index) => {
    if (result.status === 'fulfilled') {
      return {
        site: targets[index].id,
        ok: true,
        ms: result.value.ms,
        cached: result.value.cached,
        stale: result.value.stale,
      };
    }
    return {
      site: targets[index].id,
      ok: false,
      ms: result.reason.ms || null,
      code: result.reason.code,
      error: result.reason.message,
    };
  });

  const success = settled.find((result) => result.status === 'fulfilled');
  if (success) {
    return { ...success.value, attempts, durationMs: Date.now() - started };
  }

  const errors = settled.map((result) => result.reason);
  const error = combineErrors(errors);
  error.attempts = attempts;
  error.errors = errors;
  throw error;
}

function decorate(data, plugin, info) {
  const requested = info.requestedSites.length ? info.requestedSites : null;
  return {
    ...data,
    site: data.site || plugin.id,
    fallback: {
      enabled: FALLBACK_ENABLED,
      requested,
      resolved: plugin.id,
      used: Boolean(requested && plugin.id !== requested[0]),
      cached: Boolean(info.cached),
      stale: Boolean(info.stale),
      ageMs: info.ageMs || 0,
      attempts: info.attempts,
    },
  };
}

async function fetchWithFallback(kind, keySuffix, site, fn) {
  const requestedSites = parseSiteList(site);
  const requestedPlugins = requestedSites.map(getPlugin);
  const keyBase = `${kind}:${keySuffix}`;

  if (requestedPlugins.length) {
    try {
      const result = await runTargets(requestedPlugins, keyBase, fn);
      return decorate(result.value, result.plugin, {
        requestedSites,
        attempts: result.attempts,
        cached: result.cached,
        stale: result.stale,
        ageMs: result.ageMs,
      });
    } catch (error) {
      if (!FALLBACK_ENABLED || !isFallbackable(error)) throw error;

      const remaining = enabledPlugins().filter((p) => !requestedPlugins.includes(p));
      if (!remaining.length) throw error;

      try {
        const result = await runTargets(remaining, keyBase, fn);
        return decorate(result.value, result.plugin, {
          requestedSites,
          attempts: [...(error.attempts || []), ...result.attempts],
          cached: result.cached,
          stale: result.stale,
          ageMs: result.ageMs,
        });
      } catch (fallbackError) {
        const combined = combineErrors([
          ...(error.errors || [error]),
          ...(fallbackError.errors || [fallbackError]),
        ]);
        combined.attempts = [
          ...(error.attempts || []),
          ...(fallbackError.attempts || []),
        ];
        throw combined;
      }
    }
  }

  const targets = enabledPlugins();
  if (!targets.length) {
    throw new AppError('Tidak ada sumber komik yang aktif', 503, 'DISABLED');
  }

  const result = await runTargets(targets, keyBase, fn);
  return decorate(result.value, result.plugin, {
    requestedSites,
    attempts: result.attempts,
    cached: result.cached,
    stale: result.stale,
    ageMs: result.ageMs,
  });
}

module.exports = {
  sites: () => plugins.map((p) => p.info()),
  getPlugin,
  isFallbackable,
  cacheStats: () => ({
    ...cache.stats(),
    inflight: inflight.size,
    fallbackEnabled: FALLBACK_ENABLED,
  }),

  /** Cari di satu situs, beberapa situs, atau semua situs aktif secara paralel. */
  async search(q, site, page = 1, options = {}) {
    const requestedSites = parseSiteList(site);
    const targets = requestedSites.length ? requestedSites.map(getPlugin) : enabledPlugins();
    if (!targets.length) {
      throw new AppError('Tidak ada sumber komik yang aktif', 503, 'DISABLED');
    }

    const requestedTimeout = Number(options && options.timeoutMs);
    const timeoutMs =
      Number.isFinite(requestedTimeout) && requestedTimeout > 0
        ? Math.min(SEARCH_TIMEOUT_MS, requestedTimeout)
        : SEARCH_TIMEOUT_MS;

    const started = Date.now();
    const settled = await Promise.allSettled(
      targets.map((p) =>
        withTimeout(Promise.resolve().then(() => p.search(q, page)), timeoutMs, p.id),
      ),
    );

    const results = [];
    const sites = settled.map((result, index) => {
      const id = targets[index].id;
      if (result.status === 'fulfilled') {
        const comics = (result.value.comics || []).map((comic) => {
          const scored = scoreTitle(comic.title, q);
          return {
            ...comic,
            site: id,
            score: scored.score,
            matchedTerms: scored.matchedTerms,
            totalTerms: scored.totalTerms,
          };
        });
        results.push(...comics);
        return { site: id, ok: true, count: comics.length };
      }
      return { site: id, ok: false, error: result.reason.message, code: result.reason.code };
    });

    // Semua situs yang diminta gagal -> teruskan error aslinya.
    if (requestedSites.length && !sites.some((entry) => entry.ok)) {
      const first = settled.find((result) => result.status === 'rejected');
      const error = first ? first.reason : new AppError('Pencarian gagal', 502, 'UPSTREAM_ERROR');
      throw error instanceof AppError
        ? error
        : new AppError(error.message, 502, 'UPSTREAM_ERROR');
    }

    return {
      query: q,
      page,
      total: results.length,
      results,
      sites,
      meta: {
        durationMs: Date.now() - started,
        siteCount: targets.length,
        requestedSites,
        timeoutMs,
      },
    };
  },

  async comic(slug, site) {
    return fetchWithFallback('comic', slug, site, (p) => p.comic(slug));
  },

  async chapters(slug, site) {
    return fetchWithFallback('chapters', slug, site, (p) => p.chapters(slug));
  },

  async pages(chapterId, site) {
    const url = decodeId(chapterId);
    const requestedSites = parseSiteList(site);
    const requestedPlugins = requestedSites.map(getPlugin);
    const owner =
      requestedPlugins.find((p) => p.ownsUrl(url)) ||
      enabledPlugins().find((p) => p.ownsUrl(url));
    if (!owner) {
      throw new AppError('chapterId bukan milik situs yang dikenal', 400, 'BAD_REQUEST');
    }

    const result = await runOne(owner, `pages:${chapterId}:${owner.id}`, (p) => p.pages(url));
    const data = {
      id: chapterId,
      site: owner.id,
      url,
      ...result.value,
      total: result.value.pages.length,
    };

    return decorate(data, owner, {
      requestedSites,
      attempts: [{ site: owner.id, ok: true, ms: result.ms, cached: result.cached, stale: result.stale }],
      cached: result.cached,
      stale: result.stale,
      ageMs: result.ageMs,
    });
  },
};
