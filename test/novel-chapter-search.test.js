'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { configureApp } = require('../src/configureApp');
const { searchChapters } = require('../src/novel/client');

function jsonResponse(data, total = '1', totalPages = '1') {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'x-wp-total': String(total),
      'x-wp-totalpages': String(totalPages),
    },
  });
}

function mockUpstream(urls) {
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    const href = String(url);
    if (href.startsWith('http://127.0.0.1')) return originalFetch(url, options);
    urls.push(href);

    if (href.includes('/wp-json/wp/v2/seri?')) {
      return jsonResponse(
        [
          {
            id: 77,
            name: 'Novel Uji',
            slug: 'novel-uji',
            link: 'https://sakuranovel.id/seri/novel-uji/',
            count: 30,
          },
        ],
        '1',
      );
    }

    if (href.includes('/wp-json/wp/v2/posts?')) {
      return jsonResponse(
        [
          {
            id: 501,
            slug: 'novel-chapter-5',
            link: 'https://sakuranovel.id/novel-chapter-5/',
            title: { rendered: 'Novel Chapter 5 - Academy Arc' },
            date: '2026-02-05T00:00:00',
            modified: '2026-02-05T00:00:00',
            seri: [77],
          },
          {
            id: 503,
            slug: 'novel-chapter-7',
            link: 'https://sakuranovel.id/novel-chapter-7/',
            title: { rendered: 'Novel Chapter 7 - Academy Exam' },
            date: '2026-02-07T00:00:00',
            modified: '2026-02-07T00:00:00',
            seri: [77],
          },
        ],
        '7',
        '2',
      );
    }

    throw new Error(`URL tak terduga: ${href}`);
  };

  return () => {
    global.fetch = originalFetch;
  };
}

test('searchChapters memfilter chapter dalam novel dan mengembalikan paginasi', async () => {
  const urls = [];
  const restore = mockUpstream(urls);

  try {
    const result = await searchChapters('novel-uji', '  academy   arc ', {
      page: 2,
      limit: 2,
      order: 'asc',
    });

    assert.equal(result.novel.slug, 'novel-uji');
    assert.equal(result.query, 'academy arc');
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].id, 501);
    assert.equal(result.items[0].chapterNumber, 5);
    assert.equal(result.items[1].title, 'Novel Chapter 7 - Academy Exam');
    assert.deepEqual(result.pagination, {
      page: 2,
      limit: 2,
      total: 7,
      totalPages: 2,
      hasPrev: true,
      hasNext: false,
    });

    const postsUrl = urls.find((url) => url.includes('/wp-json/wp/v2/posts?'));
    assert.ok(postsUrl, 'harus memanggil endpoint posts');
    const params = new URL(postsUrl).searchParams;
    assert.equal(params.get('seri'), '77');
    assert.equal(params.get('search'), 'academy arc');
    assert.equal(params.get('page'), '2');
    assert.equal(params.get('per_page'), '2');
    assert.equal(params.get('order'), 'asc');
    assert.equal(params.get('orderby'), 'date');
  } finally {
    restore();
  }
});

test('searchChapters menolak kata kunci kosong tanpa menyentuh sumber', async () => {
  await assert.rejects(() => searchChapters('novel-uji', '   '), (error) => {
    assert.equal(error.status, 400);
    assert.equal(error.code, 'BAD_REQUEST');
    return true;
  });
});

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

test('route pencarian chapter memvalidasi q dan parameter lain', async () => {
  await withServer(async (base) => {
    const noQuery = await fetch(`${base}/api/novels/novel-uji/chapters/search`);
    assert.equal(noQuery.status, 400);
    assert.equal((await noQuery.json()).code, 'BAD_REQUEST');

    const badLimit = await fetch(`${base}/api/novels/novel-uji/chapters/search?q=arc&limit=101`);
    assert.equal(badLimit.status, 400);

    const badOrder = await fetch(`${base}/api/novels/novel-uji/chapters/search?q=arc&order=random`);
    assert.equal(badOrder.status, 400);

    const badQuery = await fetch(
      `${base}/api/novels/novel-uji/chapters/search?q=${encodeURIComponent('<script>')}`,
    );
    assert.equal(badQuery.status, 400);
  });
});

test('route pencarian chapter mengembalikan hasil dan link paginasi', async () => {
  const urls = [];
  const restore = mockUpstream(urls);

  try {
    await withServer(async (base) => {
      const response = await fetch(
        `${base}/api/novels/novel-uji/chapters/search?q=academy&limit=2&page=1`,
      );
      assert.equal(response.status, 200);
      const body = await response.json();

      assert.equal(body.success, true);
      assert.equal(body.data.query, 'academy');
      assert.equal(body.data.novel.slug, 'novel-uji');
      assert.equal(body.data.items.length, 2);
      assert.equal(body.data.pagination.total, 7);
      assert.ok(body.data.items[0].endpoints.neighbors.includes('/api/novels/chapters/501'));
      assert.ok(response.headers.get('link')?.includes('page=2'));
      assert.equal(body.meta.query, 'academy');
      assert.equal(body.meta.order, 'desc');
    });
  } finally {
    restore();
  }
});
