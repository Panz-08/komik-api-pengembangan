'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { configureApp } = require('../src/configureApp');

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

test('root dan daftar sumber menampilkan komik + novel', async () => {
  await withServer(async (base) => {
    const root = await fetch(`${base}/`);
    assert.equal(root.status, 200);
    const docs = await root.json();
    assert.equal(docs.name, 'Komik & Novel API');
    assert.ok(docs.endpoints.some((endpoint) => endpoint.includes('/api/novels')));

    const sources = await fetch(`${base}/api/sources`);
    assert.equal(sources.status, 200);
    const body = await sources.json();
    assert.ok(Array.isArray(body.data.comics));
    assert.equal(body.data.novels[0].id, 'sakuranovel');
  });
});

test('validasi endpoint novel tidak menyentuh sumber', async () => {
  await withServer(async (base) => {
    const badLimit = await fetch(`${base}/api/novels?limit=999`);
    assert.equal(badLimit.status, 400);
    assert.equal((await badLimit.json()).code, 'BAD_REQUEST');

    const noQuery = await fetch(`${base}/api/novels/search`);
    assert.equal(noQuery.status, 400);

    const badChapter = await fetch(`${base}/api/novels/chapters/abc`);
    assert.equal(badChapter.status, 400);

    const badNeighbors = await fetch(`${base}/api/novels/chapters/abc/neighbors`);
    assert.equal(badNeighbors.status, 400);
  });
});

test('daftar novel memfilter genre lintas alias dan memvalidasi parameter', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    const href = String(url);
    if (href.startsWith('http://127.0.0.1')) return originalFetch(url, options);
    if (href.includes('/wp-json/wp/v2/seri?')) {
      return new Response(
        JSON.stringify([
          {
            id: 11,
            name: 'Novel Aksi',
            slug: 'novel-aksi',
            link: 'https://sakuranovel.id/seri/novel-aksi/',
            count: 10,
            taxonomy: { genre: ['Aksi', 'Fantasy'] },
          },
          {
            id: 12,
            name: 'Novel Cinta',
            slug: 'novel-cinta',
            link: 'https://sakuranovel.id/seri/novel-cinta/',
            count: 8,
            taxonomy: { genre: ['Romance'] },
          },
        ]),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'x-wp-total': '2',
            'x-wp-totalpages': '1',
          },
        },
      );
    }
    throw new Error(`URL tak terduga: ${href}`);
  };

  try {
    await withServer(async (base) => {
      const res = await fetch(`${base}/api/novels?genre=aksi&limit=20`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data.items.length, 1);
      assert.equal(body.data.items[0].slug, 'novel-aksi');
      assert.equal(body.data.items[0].cover, '/api/novels/cover/novel-aksi');
      assert.deepEqual(body.meta.genres, ['Action']);

      const all = await fetch(
        `${base}/api/novels?genres=${encodeURIComponent('Action,Fantasy')}&genreMode=all`,
      );
      assert.equal(all.status, 200);
      const allBody = await all.json();
      assert.deepEqual(allBody.data.items.map((item) => item.slug), ['novel-aksi']);
      assert.equal(allBody.meta.genreMode, 'all');

      const badMode = await fetch(`${base}/api/novels?genre=Action&genreMode=xor`);
      assert.equal(badMode.status, 400);

      const badGenre = await fetch(
        `${base}/api/novels?genre=${encodeURIComponent('<script>')}`,
      );
      assert.equal(badGenre.status, 400);
    });
  } finally {
    global.fetch = originalFetch;
  }
});
