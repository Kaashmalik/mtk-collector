'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const text = (node) => String(node?.innerText || node?.textContent || '').trim();
  function first(doc, selectors) {
    for (const selector of selectors) {
      const node = doc.querySelector(selector);
      if (node) return node;
    }
    return null;
  }
  function parsePanel(doc) {
    const nameNode = first(doc, ['[role="main"] h1', 'h1[aria-label]', 'h1']);
    const addressNode = first(doc, ['[data-item-id*="address"]', 'button[aria-label*="Address"]']);
    const phoneNode = first(doc, ['[data-item-id*="phone"]', 'a[href^="tel:"]']);
    const websiteNode = first(doc, ['a[data-item-id="authority"]', 'a[aria-label*="Website"]']);
    const categoryNode = first(doc, ['button[jsaction*="category"]', '[data-item-id="category"]']);
    const hoursNode = first(doc, ['[data-item-id*="oh"]', 'table[aria-label*="Hours"]']);
    const plusCodeNode = first(doc, ['[data-item-id*="oloc"]', '[aria-label*="Plus code"]']);
    const address = text(addressNode);
    const plusCodeText = text(plusCodeNode);
    const mapsUrl = doc.location?.href || globalThis.location?.href || '';
    const cid = mapsUrl.match(/[?&]cid=(\d+)/)?.[1] || '';
    const placeId = mapsUrl.match(/!1s(ChIJ[^!/?]+)/)?.[1] || '';
    const coords = MTK.coordsFromMapsUrl(mapsUrl);
    const body = text(doc.body);
    const closed = /permanently closed/i.test(body) ? 'yes' : 'unknown';
    const phone = phoneNode?.getAttribute?.('href')?.replace(/^tel:/i, '') || text(phoneNode);
    return {
      name: text(nameNode),
      category: text(categoryNode),
      address,
      phone,
      website: websiteNode?.getAttribute?.('href') || '',
      hours: text(hoursNode),
      plus_code: plusCodeText.replace(/^plus code:?\s*/i, ''),
      lat: coords ? coords.lat : null,
      lon: coords ? coords.lon : null,
      cid,
      place_id: placeId,
      closed,
      field_sources: Object.fromEntries(Object.entries({ name: text(nameNode), category: text(categoryNode), address, phone, website: websiteNode?.getAttribute?.('href') || '', hours: text(hoursNode), plus_code: plusCodeText, lat: coords ? coords.lat : null, lon: coords ? coords.lon : null }).filter(([, value]) => value !== null && value !== '').map(([key, value]) => [key, { v: value, src: 'panel', at: new Date().toISOString(), conf: 0.95 }]))
    };
  }
  function panelWorthOpening(record) {
    const missing = !record.phone || !record.website;
    if (!missing) return false;
    if (!record.address) return true;
    const category = MTK.normText(`${record.category || ''} ${record.name || ''}`);
    if (/software house|it company|seo agency|digital marketing|web development/i.test(category)) return false;
    const preScore = (record.name ? 20 : 0) + (record.category ? 35 : 0) + (Number(record.rating) >= 4 ? 10 : 0);
    return preScore >= 50;
  }
  MTK.parsePanel = parsePanel;
  MTK.panelWorthOpening = panelWorthOpening;
})();
