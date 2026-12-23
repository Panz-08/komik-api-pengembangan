'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const registry = require('../src/plugins/registry');
const { configureApp } = require('../src/configureApp');
const { AppError } = require('../src/lib/errors');
const { encodeId } = require('../src/lib/util');

const readyIds = () => registry.sites().filter((site) => site.status === 'ready').map((site) => site.id);

/**
 * Ganti method plugin untuk semua sumber aktif, lalu kembalikan fungsi restore.
 * `overrides` menerima id plugin dan mengembalikan implementasi method.
 */
function patchPlugins(overrides = {}) {
  const restore = [];
  for (const id of readyIds()) {
    const plugin = registry.getPlugin(id);
    for (const method of ['search', 'comic', 'chapters', 'pages']) {
      restore.push([plugin, method, plugin[method]]);
      if (overrides[method]) plugin[method] = overrides[method](id);
    }
  }
  return () => {
    for (const [plugin, method, original] of restore) plugin[method] = original;
  };
}

async function withServer(run) {
  const app = configureApp(express());
  const server = app.listen(0);
  await once(server, 'listening');
  const { port } = server.address();

  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('comic fallback ke sumber lain saat sumber utama gagal', async () => {
  const restore = patchPlugins({
    comic: (id) =>
      id === 'komikindo'
        ? async () => {
            throw new AppError('sumber utama down', 503, 'UPSTREAM_ERROR');
          }
        : async (slug) => ({
            id: slug,
            site: id,
            title: 'Judul Cadangan',
            cover: '',
            chapters: [],
          }),
  });

  try {
    const data = await registry.comic('fallback-test-1', 'komikindo');
    assert.notEqual(data.site, 'komikindo');
    assert.equal(data.fallback.requested[0], 'komikindo');
    assert.equal(data.fallback.resolved, data.site);
    assert.equal(data.fallback.used, true);
    assert.ok(data.fallback.attempts.length >= 2);
  } finally {
    restore();
  }
});

test('comic fallback tidak dipakai untuk error client (400)', async () => {
  const restore = patchPlugins({
    comic: (id) =>
      id === 'komikindo'
        ? async () => {
            throw new AppError('slug tidak valid', 400, 'BAD_REQUEST');
          }
        : async (slug) => ({ id: slug, site: id, title: 'Tidak dipakai', chapters: [] }),
  });

  try {
    await assert.rejects(
      () => registry.comic('fallback-test-2', 'komikindo'),
      (error) => error.status === 400 && error.code === 'BAD_REQUEST',
    );
  } finally {
    restore();
  }
});

test('semua sumber gagal 404 -> NOT_FOUND', async () => {
  const restore = patchPlugins({
    comic: () => async () => {
      throw new AppError('tidak ada', 404, 'NOT_FOUND');
    },
  });

  try {
    await assert.rejects(
      () => registry.comic('fallback-test-3', 'komikindo'),
      (error) => error.status === 404 && error.code === 'NOT_FOUND',
    );
  } finally {
    restore();
  }
});

test('pages menentukan pemilik chapterId walau site yang dikirim salah', async () => {
  const restore = patchPlugins({
    pages: (id) =>
      id === 'komikindo'
        ? async () => ({ title: 'Chapter 1', pages: ['https://cdn.example/1.jpg'] })
        : async () => {
            throw new AppError('bukan pemilik', 400, 'BAD_REQUEST');
          },
  });

  try {
    const chapterId = encodeId('https://komikindo.ch/solo-leveling-chapter-1/');
    const data = await registry.pages(chapterId, 'shinigami');
    assert.equal(data.site, 'komikindo');
    assert.deepEqual(data.pages, ['https://cdn.example/1.jpg']);
    assert.equal(data.fallback.used, true);
  } finally {
    restore();
  }
});

test('advanced search memvalidasi parameter sebelum menyentuh sumber', async () => {
  await withServer(async (base) => {
    const noQuery = await fetch(`${base}/api/search`);
    assert.equal(noQuery.status, 400);

    const badType = await fetch(`${base}/api/search?q=solo&type=manga`);
    assert.equal(badType.status, 400);

    const badSort = await fetch(`${base}/api/search?q=solo&sort=random`);
    assert.equal(badSort.status, 400);

    const badLimit = await fetch(`${base}/api/search?q=solo&limit=999`);
    assert.equal(badLimit.status, 400);

    const badDedupe = await fetch(`${base}/api/search?q=solo&dedupe=mungkin`);
    assert.equal(badDedupe.status, 400);
  });
});

test('advanced search memberi skor, dedupe, dan batas hasil', async () => {
  const restore = patchPlugins({
    search: (id) => async (query, page) => ({
      comics: [
        {
          id: `${id}-1`,
          title: 'Solo Leveling',
          cover: '',
          url: `https://${id}/solo-leveling`,
        },
        {
          id: `${id}-2`,
          title: 'Judul Lain',
          cover: '',
          url: `https://${id}/judul-lain`,
        },
      ],
      page,
    }),
  });

  try {
    await withServer(async (base) => {
      const response = await fetch(
        `${base}/api/search?q=solo&type=comic&sort=relevance&dedupe=1&limit=5`,
      );
      assert.equal(response.status, 200);

      const body = await response.json();
      assert.equal(body.data.results.length, 2);
      assert.equal(body.data.totalBeforeDedupe, readyIds().length * 2);

      const solo = body.data.results[0];
      assert.equal(solo.title, 'Solo Leveling');
      assert.equal(solo.type, 'comic');
      assert.equal(solo.sources.length, readyIds().length);
      assert.ok(solo.score > body.data.results[1].score);
      assert.equal(body.data.meta.dedupe, true);
    });
  } finally {
    restore();
  }
});

test('health dan cache menampilkan statistik cache', async () => {
  await withServer(async (base) => {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.ok(healthBody.cache.http);
    assert.ok(healthBody.cache.comics);
    assert.ok(healthBody.cache.novel);

    const cache = await fetch(`${base}/api/cache`);
    assert.equal(cache.status, 200);
    const cacheBody = await cache.json();
    assert.equal(typeof cacheBody.data.http.hits, 'number');
    assert.equal(typeof cacheBody.data.comics.size, 'number');
  });
});


test('advanced search memfilter genre lintas komik dan novel', async () => {
  const restore = patchPlugins({
    search: (id) => async (query, page) => ({
      comics: [
        {
          id: `${id}-action`,
          title: `Solo Action ${id}`,
          cover: '',
          url: `https://${id}/solo-action`,
          genres: id === 'shinigami' ? ['Aksi'] : ['Action', 'Adventure'],
        },
        {
          id: `${id}-romance`,
          title: `Solo Romance ${id}`,
          cover: '',
          url: `https://${id}/solo-romance`,
          genres: ['Romance'],
        },
      ],
      page,
    }),
  });

  try {
    await withServer(async (base) => {
      const response = await fetch(
        `${base}/api/search?q=solo&type=comic&genre=aksi&limit=50`,
      );
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.ok(body.data.results.length > 0);
      assert.ok(body.data.results.every((item) => item.type === 'comic'));
      assert.ok(
        body.data.results.every((item) =>
          (item.genres || []).some((g) => /^(action|aksi)$/i.test(g)),
        ),
      );
      assert.equal(body.data.meta.genres[0], 'Action');
      assert.equal(body.data.meta.genreMode, 'any');
    });

    const bad = await withServer(async (base) => {
      const response = await fetch(
        `${base}/api/search?q=solo&type=comic&genre=${encodeURIComponent('<script>')}`,
      );
      assert.equal(response.status, 400);
      assert.equal((await response.json()).code, 'BAD_REQUEST');
    });
    assert.equal(bad, undefined);
  } finally {
    restore();
  }
});
