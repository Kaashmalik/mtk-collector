'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const text = (node) => String(node?.innerText || node?.textContent || '').trim();
  const first = (root, selectors) => {
    for (const selector of selectors || []) {
      const node = root?.querySelector?.(selector);
      if (node) return node;
    }
    return null;
  };
  const numberFrom = (value) => {
    const normalized = String(value || '').replace(/,/g, '').match(/\d+(?:\.\d+)?/);
    return normalized ? Number(normalized[0]) : null;
  };
  function parseCard(card, query = {}) {
    const nameNode = first(card, MTK.SELECTORS.name);
    const ratingNode = first(card, MTK.SELECTORS.rating);
    const addressNode = first(card, MTK.SELECTORS.address);
    const phoneNode = first(card, MTK.SELECTORS.phone);
    const websiteNode = first(card, MTK.SELECTORS.website);
    const rawName = text(nameNode) || card?.getAttribute?.('aria-label') || '';
    const href = card?.getAttribute?.('href') || card?.querySelector?.('a[href*="/maps/place/"]')?.getAttribute?.('href') || '';
    const dataCid = card?.getAttribute?.('data-cid') || '';
    const cid = dataCid || (href.match(/[?&]cid=(\d+)/)?.[1] || '');
    const placeId = card?.getAttribute?.('data-place-id') || href.match(/!1s(ChIJ[^!/?]+)/)?.[1] || '';
    const ratingLabel = ratingNode?.getAttribute?.('aria-label') || text(ratingNode);
    const rating = numberFrom(ratingLabel);
    const reviewMatch = `${ratingLabel} ${text(card)}`.match(/([\d,.]+)\s*(?:reviews|review|ratings)/i);
    const phone = phoneNode?.getAttribute?.('href')?.replace(/^tel:/i, '') || text(phoneNode);
    return {
      place_id: placeId,
      cid,
      name: rawName,
      name_norm: MTK.normText(rawName),
      category: text(card.querySelector?.('[data-category], .category')) || '',
      rating: rating !== null && rating <= 5 ? rating : null,
      review_count: reviewMatch ? numberFrom(reviewMatch[1]) : null,
      address: text(addressNode),
      phone,
      website: websiteNode?.getAttribute?.('href') || '',
      has_website: Boolean(websiteNode),
      sponsored: /sponsored|ad\s*·/i.test(text(card)),
      source_link: href,
      query: { keyword: query.keyword || '', city: query.city || '', cc: query.cc || '', page: Number(query.page || 1) },
      stages: { cards: 'done', panel: 'skipped', website: 'skipped' }
    };
  }
  function cardNodes(doc) {
    const results = first(doc, MTK.SELECTORS.results);
    for (const selector of MTK.SELECTORS.cards) {
      const found = [...(results || doc).querySelectorAll(selector)];
      if (found.length) return found;
    }
    return [];
  }
  function parsePage(doc, query = {}) {
    const results = first(doc, MTK.SELECTORS.results);
    const cards = cardNodes(doc);
    const records = cards.map((card, card_index) => ({ ...parseCard(card, query), card_index })).filter((record) => record.name);
    const bodyText = text(doc.body);
    const noResults = /no results|did not match any places|no places found/i.test(bodyText);
    const searchUrl = query.url || doc.location?.href || '';
    const drift = !noResults && Boolean((results && (!cards.length || records.length / cards.length < 0.5)) || (!cards.length && /\/search/i.test(searchUrl)));
    const next = doc.querySelector('a[aria-label*="Next"], button[aria-label*="Next"]');
    return { records, drift, noResults, hasResults: Boolean(results), hasNext: Boolean(next), cardCount: cards.length };
  }
  MTK.parseCard = parseCard;
  MTK.cardNodes = cardNodes;
  MTK.parseCardPage = parsePage;
})();
