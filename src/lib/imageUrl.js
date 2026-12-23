'use strict';
/** Helper URL proxy gambar bertanda tangan, dipakai route dan novel. */
const { signImageUrl } = require('./signedUrl');

function imageProxy(url, site) {
  if (!url) return '';
  const signed = signImageUrl(url, site || '');
  const signature = signed ? `&exp=${signed.exp}&sig=${encodeURIComponent(signed.sig)}` : '';
  return (
    `/api/image?url=${encodeURIComponent(url)}` +
    `${site ? `&site=${encodeURIComponent(site)}` : ''}${signature}`
  );
}

module.exports = { imageProxy };
