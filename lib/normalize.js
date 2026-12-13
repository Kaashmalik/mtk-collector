'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  MTK.normText = function normText(value) {
    return String(value ?? '').normalize('NFKC').toLocaleLowerCase()
      .normalize('NFKD').replace(/\p{M}/gu, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
  };
  MTK.cleanPhone = (value) => String(value ?? '').replace(/[^\d+]/g, '').replace(/^00/, '+');
  MTK.normalizeUrl = function normalizeUrl(value, base) {
    try {
      const url = new URL(String(value), base);
      if (!['http:', 'https:'].includes(url.protocol)) return '';
      url.hash = '';
      return url.href;
    } catch (_) { return ''; }
  };
  MTK.sha1 = async function sha1(value) {
    const bytes = new TextEncoder().encode(String(value));
    const digest = await crypto.subtle.digest('SHA-1', bytes);
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  };
})();
