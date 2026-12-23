'use strict';

// Environment harus diatur sebelum modul auth dimuat.
process.env.API_KEYS = 'cover-test-key';
process.env.REQUIRE_API_KEY = '0';
process.env.SAKURANOVEL_SCRAPE_COVER = '0';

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

test('cover novel publik tanpa API key memakai SVG deterministik', async () => {
  await withServer(async (base) => {
    const first = await fetch(`${base}/api/novels/cover/demo-novel`);
    assert.equal(first.status, 200);
    assert.match(first.headers.get('content-type') || '', /^image\/svg\+xml/);
    assert.equal(first.headers.get('x-cover-source'), 'generated');
    assert.match(first.headers.get('cache-control') || '', /public/);
    const body = await first.text();
    assert.ok(body.startsWith('<svg'));

    const second = await fetch(`${base}/api/novels/cover/demo-novel`);
    assert.equal(await second.text(), body);

    const invalid = await fetch(`${base}/api/novels/cover/Bad_Slug`, {
      headers: { 'x-api-key': 'cover-test-key' },
    });
    assert.equal(invalid.status, 400);
  });
});

test('endpoint data lain tetap butuh API key dan daftar genre lengkap', async () => {
  await withServer(async (base) => {
    const denied = await fetch(`${base}/api/novels?limit=1`);
    assert.equal(denied.status, 401);

    const deniedGenres = await fetch(`${base}/api/genres`);
    assert.equal(deniedGenres.status, 401);

    const genres = await fetch(`${base}/api/genres`, {
      headers: { 'x-api-key': 'cover-test-key' },
    });
    assert.equal(genres.status, 200);
    const body = await genres.json();
    assert.ok(Array.isArray(body.data.items));
    assert.ok(body.data.items.some((item) => item.name === 'Action'));
    assert.ok(body.data.items.some((item) => item.name === 'Sci-Fi'));
  });
});
