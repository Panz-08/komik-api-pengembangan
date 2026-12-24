'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseMirrorChapter,
  nextChapterNumber,
} = require('../src/novel/chapterMirror');

test('parseMirrorChapter mengambil paragraf teks lengkap dan membuang iklan/script', () => {
  const paragraphs = parseMirrorChapter(`
    <style>.chapter-content { color: red; }</style>
    <div class="chapter-content" id="chapterContent">
      Bab 704<br />
      Cacing Pincer Beku<br />
      <br />
      &ldquo;Jadi, operasinya dimulai&hellip;&rdquo;<br />
      <br />
      Saat pesan Lan Qingyou sampai ke Susie.<br />
      <br />
      ---
      <script>alert('iklan')</script>
    </div>
  `);

  assert.deepEqual(paragraphs, [
    'Bab 704 Cacing Pincer Beku',
    '“Jadi, operasinya dimulai…”',
    'Saat pesan Lan Qingyou sampai ke Susie.',
  ]);
});

test('nextChapterNumber membaca nomor dari judul chapter atau seri', () => {
  assert.equal(
    nextChapterNumber({ title: { rendered: 'Survival for All Chapter 704 Bahasa Indonesia' } }),
    '704',
  );
  assert.equal(nextChapterNumber({ title: { rendered: 'Bab 12.5' } }, {}), '12.5');
  assert.equal(nextChapterNumber({ title: { rendered: 'Tanpa nomor' } }), null);
});
