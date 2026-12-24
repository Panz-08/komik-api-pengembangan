'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cheerio = require('cheerio');
const {
  parseGenreList,
  parseGenreParam,
  genreKey,
  genresMatch,
  GENRES,
} = require('../src/lib/search');
const {
  generateCoverSvg,
  parseNovelPage,
  coverEndpoint,
  escapeXml,
  matchNovelQiCover,
  isTrustedExternalCover,
  resolveExternalCover,
} = require('../src/novel/cover');
const { normalizeNovel } = require('../src/novel/client');
const KomikuAsia = require('../src/plugins/komikuAsia');
const MgKomik = require('../src/plugins/mgkomik');
const KomikuOrg = require('../src/plugins/komikuOrg');

const withHtml = (plugin, html, url) => {
  plugin.load = async () => ({ $: cheerio.load(html), url, html });
  return plugin;
};
const flight = (obj) =>
  `<script>self.__next_f.push([1,${JSON.stringify(JSON.stringify(obj))}])</script>`;

test('utilitas genre menormalkan alias dan memfilter case-insensitive', () => {
  assert.deepEqual(parseGenreList('aksi, Action, sci-fi, shonen'), [
    'Action',
    'Sci-Fi',
    'Shounen',
  ]);
  assert.deepEqual(parseGenreParam('Aksi,Fantasy'), ['Action', 'Fantasy']);
  assert.equal(genreKey('Aksi'), genreKey('Action'));
  assert.equal(genresMatch(['Aksi', 'Petualangan'], ['Action', 'Adventure'], 'all'), true);
  assert.equal(genresMatch(['Aksi'], ['Action', 'Fantasy'], 'all'), false);
  assert.equal(genresMatch(['Aksi'], ['Fantasy'], 'any'), false);
  assert.ok(GENRES.includes('Action'));
  assert.ok(GENRES.includes('Sci-Fi'));
  assert.throws(
    () => parseGenreParam('<script>'),
    (error) => error.status === 400 && error.code === 'BAD_REQUEST',
  );
  assert.throws(
    () => parseGenreParam(Array.from({ length: 21 }, (_, i) => `genre-${i}`).join(',')),
    (error) => error.status === 400,
  );
});

test('SVG cover deterministik, aman, dan endpoint memakai slug', () => {
  const a = generateCoverSvg({ title: 'The Victim & <Academy>', slug: 'victim' });
  const b = generateCoverSvg({ title: 'The Victim & <Academy>', slug: 'victim' });
  const c = generateCoverSvg({ title: 'Novel Lain', slug: 'lain' });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(a.startsWith('<svg'));
  assert.ok(a.includes('&amp;'));
  assert.ok(a.includes('&lt;Academy&gt;'));
  assert.ok(!a.includes('<Academy>'));
  assert.equal(escapeXml(`'"<>&`), '&apos;&quot;&lt;&gt;&amp;');
  assert.equal(coverEndpoint('novel-uji'), '/api/novels/cover/novel-uji');
});

test('parseNovelPage mengambil cover asli dan genre dari HTML seri', () => {
  const parsed = parseNovelPage(
    `<meta property="og:image" content="https://cdn.example/serie.jpg">
     <img class="series-thumb" data-src="/wp-content/uploads/cover.jpg">
     <div class="series-genres">
       <a href="/genre/action/">Genre: Action</a>
       <span>Fantasy</span>
     </div>`,
    'https://sakuranovel.id/',
  );
  assert.equal(parsed.cover, 'https://sakuranovel.id/wp-content/uploads/cover.jpg');
  assert.deepEqual(parsed.genres, ['Action', 'Fantasy']);
});

test('matchNovelQiCover mencocokkan slug/judul dan hanya menyimpan URL tepercaya', () => {
  const results = [
    {
      slug: 'tribulation-of-mysteries-67468',
      title: 'Tribulation of Mysteries',
      coverUrl: 'https://covers.novelqi.com/tribulation.jpg',
    },
    {
      slug: 'i-became-the-academy-s-kibitz-villain-66300',
      title: 'I Became the Academy\u2019s Kibitz Villain',
      coverUrl: 'https://covers.novelqi.com/kibitz.jpg',
    },
    {
      slug: 'lord-of-the-mysteries-17042',
      title: 'Lord of the Mysteries',
      coverUrl: 'https://evil.example/palsu.jpg',
    },
  ];
  assert.equal(
    matchNovelQiCover({ slug: 'i-became-the-academys-kibitz-villain' }, results),
    'https://covers.novelqi.com/kibitz.jpg',
  );
  assert.equal(
    matchNovelQiCover({ slug: 'tribulation-of-mysteries' }, results),
    'https://covers.novelqi.com/tribulation.jpg',
  );
  assert.equal(matchNovelQiCover({ slug: 'lord-of-the-mysteries' }, results), null);
  assert.equal(matchNovelQiCover({ slug: 'judul-lain' }, results), null);
  assert.equal(isTrustedExternalCover('https://covers.novelqi.com/cover.webp'), true);
  assert.equal(isTrustedExternalCover('http://127.0.0.1/cover.webp'), false);
  assert.equal(isTrustedExternalCover('javascript:alert(1)'), false);
});

test('matchNovelQiCover menerima judul panjang/berimbuhan selama judul target cocok', () => {
  const cover = (name) => `https://covers.novelqi.com/${name}.jpg`;
  assert.equal(
    matchNovelQiCover(
      { slug: 'my-dating-sim-came-to-life', title: 'My Dating Sim Came to Life' },
      [
        {
          slug: 'my-dating-sim-came-to-life-now-they-want-me-to-take-responsibility',
          title: 'My Dating Sim Came to Life?! Now They Want Me to Take Responsibility',
          coverUrl: cover('dating-sim'),
        },
      ],
    ),
    cover('dating-sim'),
  );
  assert.equal(
    matchNovelQiCover(
      {
        slug: 'after-hearing-my-inner-thoughts-the-heroines-keep-flirting-with-me',
        title: 'After Hearing My Inner Thoughts, the Heroines Keep Flirting with Me',
      },
      [
        {
          slug: 'villain-after-hearing-my-inner-thoughts-the-heroines-keep-flirting-with-me-114804',
          title:
            'Villain: After Hearing My Inner Thoughts, the Heroines Keep Flirting With Me',
          coverUrl: cover('inner-thoughts'),
        },
      ],
    ),
    cover('inner-thoughts'),
  );
  assert.equal(
    matchNovelQiCover(
      { slug: 'rebirth-into-aunties-shared-apartment' },
      [
        {
          slug: 'rebirth-into-auntie-s-shared-apartment-the-system-insists-it-s-the-joyous-sect-110837',
          title: 'Rebirth into Auntie’s Shared Apartment, the System Insists It’s the Joyous Sect',
          coverUrl: cover('auntie'),
        },
      ],
    ),
    cover('auntie'),
  );
  assert.equal(
    matchNovelQiCover(
      { slug: 'hell-mode-yarikomi-suki-no-gamer-wa-hai-settei-no-isekai-de-musou-suru' },
      [
        {
          slug: 'hellmode-a-hardcore-gamer-becomes-peerless-in-another-world-with-retro-game-settings',
          title:
            'Hellmode ~A Hardcore Gamer Becomes Peerless in Another World with Retro Game Settings~',
          coverUrl: cover('hellmode'),
        },
      ],
    ),
    cover('hellmode'),
  );
  assert.equal(
    matchNovelQiCover({ slug: 'isekai-walking' }, [
      {
        slug: 'walking-daddy-66264',
        title: 'Walking Daddy',
        coverUrl: cover('walking-daddy'),
      },
    ]),
    null,
  );
});

test('resolveExternalCover tidak membuka koneksi keluar di test runner default', async () => {
  assert.equal(await resolveExternalCover('lord-of-the-mysteries'), null);
});

test('normalizeNovel menyertakan endpoint cover, coverProxy, dan genre', () => {
  const novel = normalizeNovel({
    id: 7,
    slug: 'novel-uji',
    name: 'Novel Uji',
    link: 'https://sakuranovel.id/seri/novel-uji/',
    count: 12,
    genres: ['Aksi', 'Fantasy'],
    cover: 'https://sakuranovel.id/wp-content/uploads/uji.jpg',
  });
  assert.equal(novel.cover, '/api/novels/cover/novel-uji');
  assert.ok(novel.coverProxy.startsWith('/api/image?url='));
  assert.ok(novel.coverProxy.includes('site=sakuranovel'));
  assert.deepEqual(novel.genres, ['Aksi', 'Fantasy']);
});

test('komiku-asia search memetakan genre, tipe, dan status', async () => {
  const p = withHtml(
    new KomikuAsia(),
    flight({
      items: [
        {
          slug: 'solo-leveling',
          title: 'Solo Leveling',
          coverUrl: '/cover.jpg',
          type: 'Manhwa',
          status: 'Ongoing',
          genres: ['Action', 'Fantasy'],
        },
      ],
    }),
    'https://01.komiku.asia/browse?q=solo',
  );
  const { comics } = await p.search('solo');
  assert.deepEqual(comics[0].genres, ['Action', 'Fantasy']);
  assert.equal(comics[0].type, 'Manhwa');
  assert.equal(comics[0].status, 'Ongoing');
});

test('mgkomik search mengekstrak genre dari kartu article.card', async () => {
  const p = withHtml(
    new MgKomik(),
    `<article class="card" data-slug="solo-login">
       <a class="card-cover" href="/komik/solo-login/">
         <img src="https://one.mgkomik.to/wp-content/uploads/solo.webp" alt="Solo Login">
         <span class="badge st-ongoing">Ongoing</span>
       </a>
       <div class="card-body">
         <h3 class="card-title"><a href="/komik/solo-login/">Solo Login</a></h3>
         <div class="card-meta"><span>Manhwa</span><span>Ongoing</span></div>
         <div class="card-genres"><span>Action</span><span>Fantasy</span></div>
       </div>
     </article>`,
    'https://web1.mgkomik.cc/search/?q=solo',
  );
  const { comics } = await p.search('solo');
  assert.equal(comics.length, 1);
  assert.equal(comics[0].id, 'solo-login');
  assert.equal(comics[0].title, 'Solo Login');
  assert.equal(comics[0].cover, 'https://one.mgkomik.to/wp-content/uploads/solo.webp');
  assert.deepEqual(comics[0].genres, ['Action', 'Fantasy']);
  assert.equal(comics[0].type, 'Manhwa');
  assert.equal(comics[0].status, 'Ongoing');
});

test('komiku search mengekstrak tipe dan genre dari .bge', async () => {
  const p = withHtml(
    new KomikuOrg(),
    `<div class="bge">
       <div class="bgei"><a href="/manga/solo-swordmaster/">
         <img src="https://thumbnail.komiku.to/new/img/cover.jpg">
         <div class="tpe1_inf"><b>Manhwa</b> Aksi</div>
       </a></div>
       <div class="kan"><a href="/manga/solo-swordmaster/"><h3>Solo Swordmaster</h3></a></div>
     </div>`,
    'https://api.komiku.org/?post_type=manga&s=solo',
  );
  const { comics } = await p.search('solo');
  assert.equal(comics.length, 1);
  assert.equal(comics[0].id, 'solo-swordmaster');
  assert.deepEqual(comics[0].genres, ['Aksi']);
  assert.equal(comics[0].type, 'Manhwa');
});
