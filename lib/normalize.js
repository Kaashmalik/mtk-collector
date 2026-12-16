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
  // Place coordinates from a Google Maps URL data blob. Prefers the "!8m2!3d<lat>!4d<lon>"
  // marker pair, then falls back to the last "!3d..!4d.." pair in the data section. The
  // "@lat,lon" camera position before /data= is never used because it is the viewport
  // center, not the business location.
  MTK.coordsFromMapsUrl = function coordsFromMapsUrl(url) {
    const text = String(url || '').split('/data=')[1] ?? String(url || '');
    const marker = text.match(/!8m2!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
    let lat = null;
    let lon = null;
    if (marker) { lat = Number(marker[1]); lon = Number(marker[2]); }
    else {
      const pairs = [...text.matchAll(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g)];
      if (!pairs.length) return null;
      lat = Number(pairs[pairs.length - 1][1]);
      lon = Number(pairs[pairs.length - 1][2]);
    }
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return { lat, lon };
  };
})();
