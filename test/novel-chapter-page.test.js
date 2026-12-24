'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseSakuraChapterHtml,
  decodeBase64Payload,
  chapterPageUrl,
  cleanParagraphs,
} = require('../src/novel/chapterPage');

test('parseSakuraChapterHtml mendecode data-content base64 jadi paragraf', () => {
  const chapterHtml = `
    <div class="text-left">
      <p>Ep.0: Prologue &ldquo;Kutipan&rdquo;</p>
      <p>Paragraf kedua dengan emoji ✨ dan aksen é.</p>
      <!-- AI CONTENT END 1 -->
      <script>alert('iklan')</script>
    </div>
    <p>&#8212;Sakuranovel.id&#8212;</p>
  `;
  const encoded = Buffer.from(chapterHtml, 'utf8').toString('base64');
  const page = `
    <html><body>
      <div id="chapter-content" data-content="${encoded}"></div>
      <div class="please stop scrape my site"></div>
    </body></html>
  `;

  assert.deepEqual(parseSakuraChapterHtml(page), [
    'Ep.0: Prologue “Kutipan”',
    'Paragraf kedua dengan emoji ✨ dan aksen é.',
  ]);
});

test('parseSakuraChapterHtml membaca halaman arsip yang sudah dirender dan membuang iklan', () => {
  const html = `
    <div class="entry-content">
      <div class="text-left">
        <p>Bab 1. Awal</p>
        <p>Isi cerita pertama.</p>
        <div class="random-ad" data-index="1">
          <p>IKLAN JANGAN DIAMBIL</p>
          <script>ads()</script>
        </div>
        <p>Isi cerita kedua.</p>
      </div>
    </div>
  `;

  assert.deepEqual(parseSakuraChapterHtml(html), [
    'Bab 1. Awal',
    'Isi cerita pertama.',
    'Isi cerita kedua.',
  ]);
});

test('parseSakuraChapterHtml mengembalikan kosong untuk challenge Cloudflare', () => {
  const challenge = `
    <html><head><title>Just a moment...</title></head>
    <body><div id="challenge-running">Checking your browser</div></body></html>
  `;
  assert.deepEqual(parseSakuraChapterHtml(challenge), []);
  assert.deepEqual(parseSakuraChapterHtml(''), []);
});

test('decodeBase64Payload menolak data yang bukan base64 HTML', () => {
  assert.equal(decodeBase64Payload('bukan base64!!!'), '');
  assert.equal(decodeBase64Payload(Buffer.from('tanpa tag').toString('base64')), '');
  assert.equal(
    decodeBase64Payload(Buffer.from('<p>Halo</p>').toString('base64')),
    '<p>Halo</p>',
  );
});

test('cleanParagraphs membuang footer dan pemisah', () => {
  assert.deepEqual(
    cleanParagraphs(['Isi.', '---', '—Sakuranovel.id—', 'Baca novel lain di sakuranovel', 'Lagi.']),
    ['Isi.', 'Lagi.'],
  );
});

test('chapterPageUrl hanya menerima tautan chapter Sakuranovel', () => {
  assert.equal(
    chapterPageUrl({ link: 'https://sakuranovel.id/chapter-1/' }),
    'https://sakuranovel.id/chapter-1/',
  );
  assert.equal(
    chapterPageUrl({ slug: 'chapter-2' }),
    'https://sakuranovel.id/chapter-2/',
  );
  assert.equal(chapterPageUrl({ link: 'https://contoh-lain.com/chapter-3/' }), '');
});
