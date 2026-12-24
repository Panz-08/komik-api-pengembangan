'use strict';
/**
 * MGKomik - tema kustom (bukan Madara).
 * Host utama web1.mgkomik.cc tidak memasang challenge; id.mgkomik.cc dipakai
 * sebagai mirror dan akan otomatis lewat FlareSolverr bila diproteksi.
 */
const BasePlugin = require('./basePlugin');
const { AppError } = require('../lib/errors');
const { toAbs, imgSrc, cleanText } = require('../lib/util');
const { cleanGenreList } = require('../lib/search');

const SLUG_RE = /\/komik\/([^/?#]+)\/?$/;

class MgKomik extends BasePlugin {
  constructor() {
    super({
      id: 'mgkomik',
      hosts: ['https://web1.mgkomik.cc', 'https://id.mgkomik.cc'],
      description: 'MGKomik - manga, manhwa, manhua bahasa Indonesia',
      note: 'Memakai mirror web1.mgkomik.cc agar tidak terkena challenge Cloudflare.',
    });
  }

  async search(query, page = 1) {
    const q = encodeURIComponent(query);
    const path = page > 1 ? `/search/?q=${q}&page=${page}` : `/search/?q=${q}`;
    const { $, url } = await this.load(path);

    const cards = new Map();
    $('article.card, .card').each((_, el) => {
      const card = $(el);
      const link = card
        .find('.card-title a[href*="/komik/"], a.card-cover[href*="/komik/"], a[href*="/komik/"]')
        .first();
      const href = toAbs(link.attr('href'), url);
      const match = href.match(SLUG_RE);
      if (!match) return;
      const slug = decodeURIComponent(match[1]);
      const img = card.find('.card-cover img, img').first();
      const title = cleanText(
        card.find('.card-title').first().text() ||
          link.attr('title') ||
          img.attr('alt') ||
          link.text(),
      );
      if (!title) return;
      const genres = cleanGenreList(
        card
          .find('.card-genres span, .card-genres a, .genre-list a, .genre-tag')
          .map((__, node) => cleanText($(node).text()))
          .get(),
      );
      const status = cleanText(card.find('.badge').first().text()).replace(/^status\s*:?\s*/i, '');
      const type = cleanText(card.find('.card-meta span').first().text()).replace(/^type\s*:?\s*/i, '');
      cards.set(slug, {
        id: slug,
        site: this.id,
        title,
        cover: toAbs(imgSrc(img), url),
        url: href,
        genres,
        status: status || undefined,
        type: type || undefined,
      });
    });

    const legacy = this.collectComics(
      $, url,
      '.manga-card a[href*="/komik/"], a.manga-card[href*="/komik/"], a.manga-title-link[href*="/komik/"]',
      SLUG_RE,
    );
    for (const comic of legacy) {
      const existing = cards.get(comic.id);
      if (!existing) cards.set(comic.id, comic);
      else {
        if (!existing.cover && comic.cover) existing.cover = comic.cover;
        if (!existing.title && comic.title) existing.title = comic.title;
      }
    }
    return { comics: [...cards.values()], page };
  }

  async comic(slug) {
    const { $, url } = await this.load(`/komik/${encodeURIComponent(slug)}/`);
    const title = this.firstText($, ['.manga-info-col h1.manga-title', 'h1.manga-title', 'h1']);
    if (!title) throw new AppError('Komik tidak ditemukan', 404, 'NOT_FOUND');

    // og:image adalah cover asli; img pertama di .manga-info-col sering banner iklan.
    const cover = toAbs(
      this.meta($, 'og:image') ||
        imgSrc($('.manga-cover, .manga-info-col .cover img, .manga-info-col img[itemprop="image"]').first()),
      url,
    );
    const summary =
      this.firstText($, [
        '.manga-description #sinopsisContainer',
        '.manga-description .sinopsis-wrapper',
        '.manga-description',
      ]) || this.meta($, 'description');
    const genres = $('.genre-list a.genre-tag, .genre-tag')
      .map((_, el) => cleanText($(el).text())).get().filter(Boolean);

    // Halaman komik sekarang memuat daftar chapter sendiri di #chList, tapi
    // juga memuat kartu chapter komik lain di sidebar. Batasi ke link milik
    // slug ini supaya daftar chapter tidak tercampur komik lain.
    const ownSlug = String(slug || '').toLowerCase();
    const ownChapter = (chapterUrl) => {
      try {
        const pathname = new URL(chapterUrl).pathname.toLowerCase();
        return (
          pathname.includes(`/komik/${ownSlug}/chapter-`) ||
          pathname.includes(`/${ownSlug}/chapter-`)
        );
      } catch {
        return false;
      }
    };
    let chapters = this.collectChapters(
      $, url,
      '#chList a, ul.ch-list a, .ch-list a, #chapterList a.chapter-link, .chapter-list a.chapter-link, a.chapter-link',
      { filter: ownChapter },
    );
    if (!chapters.length) {
      chapters = this.collectChapters($, url, 'a[href*="/chapter-"]', {
        filter: ownChapter,
      });
    }

    return {
      id: slug, site: this.id, url, title, cover, summary,
      genres: [...new Set(genres)],
      type: this.firstText($, ['.manga-meta .meta-item']),
      status: this.firstText($, ['.status-badge']).replace(/^status\s*:?\s*/i, '') || undefined,
      chapters,
    };
  }

  async pages(chapterUrl) {
    const { $, url } = await this.load(chapterUrl);
    const pages = this.extractImages($, url, [
      '.rd-pages img', '#rdPages img', 'figure.rd-page img',
      '#readingContent img', '.reading-content img', '.reading-content.longstrip img',
    ]);
    if (!pages.length) throw new AppError('Gambar chapter tidak ditemukan', 404, 'NOT_FOUND');
    return {
      title: this.firstText($, ['.chapter-title', '.chapter-num', 'h1']),
      pages,
    };
  }
}

module.exports = MgKomik;
