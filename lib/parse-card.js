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
  // Like first(), but reports which selector index matched so parsePage can surface drift.
  const firstWithIndex = (root, selectors) => {
    for (let index = 0; index < (selectors || []).length; index += 1) {
      const node = root?.querySelector?.(selectors[index]);
      if (node) return { node, index };
    }
    return { node: null, index: -1 };
  };
  const numberFrom = (value) => {
    const normalized = String(value || '').replace(/,/g, '').match(/\d+(?:\.\d+)?/);
    return normalized ? Number(normalized[0]) : null;
  };
  // True when a string is really a phone number ("+1 408-520-3444", "(408) 520-3444",
  // "408.520.3444") so it is never stored as an address. Mirrors Eclair's check.
  function looksLikePhone(value) {
    const text = String(value || '').trim();
    const digits = text.replace(/[^\d]/g, '');
    return digits.length >= 10 && digits.length <= 11 && /^[+()\d\s.\u2010-\u2015-]+$/.test(text);
  }
  // The primary name selector can match an empty overlay link (a.hfpxzc without an
  // aria-label); Eclair prefers the visible .qBF1Pd text in that case, so walk the
  // remaining name layers for the first node that actually carries text.
  function emptyNameFallback(card) {
    for (const selector of MTK.SELECTORS.name) {
      const node = card?.querySelector?.(selector);
      const candidate = text(node) || node?.getAttribute?.('aria-label') || '';
      if (candidate) return candidate;
    }
    return '';
  }
  // Google Maps search-feed cards pack category + address + phone into .W4Efsd info
  // blocks instead of the data-item-id markers the place panel uses. These heuristics are
  // lifted from Eclair's verified content_maps.js extraction, adapted to fill this
  // parser's fields. Only called for cards that actually have .W4Efsd blocks; every
  // value fills a GAP — the generic selectors keep whatever they already found.
  function feedFacts(card, record) {
    const blocks = [...(card?.querySelectorAll?.('.W4Efsd') || [])];
    if (!blocks.length) return;
    for (const block of blocks) {
      const spans = [...(block.children || [])].filter((child) => String(child.localName || child.tagName || '').toLowerCase() === 'span');
      if (!spans.length) continue;
      const first = String(spans[0].innerText || '').trim();
      // The category row: a plain first span that is not the rating row or hours status.
      if (first && !record.category && !/^\d/.test(first) && !/open|closed|hour|\u00b7\s*$/i.test(first)) {
        record.category = first;
      }
      // The address: a later span that contains a digit, is not a phone number and is
      // not the hours row. Feed cards render it after a middot separator.
      for (let index = 1; index < spans.length; index += 1) {
        const text = String(spans[index].innerText || '').replace(/^[\u00b7]\s*/, '').trim();
        if (!record.address && /\d/.test(text) && !looksLikePhone(text) && !/open|closed|hours|\u00b7/i.test(text)) {
          record.address = text;
        }
      }
    }
    const ratingText = String(card?.querySelector?.('.MW4etd')?.innerText || '').trim();
    if (record.rating == null && ratingText) {
      const rating = numberFrom(ratingText);
      if (rating !== null && rating <= 5) record.rating = rating;
    }
    const reviewsText = String(card?.querySelector?.('.UY7F9')?.innerText || '').trim();
    if (record.review_count == null && reviewsText) {
      const reviews = numberFrom(reviewsText.replace(/[^\d]/g, ''));
      if (reviews !== null) record.review_count = reviews;
    }
    const phoneText = String(card?.querySelector?.('.UsdlK')?.innerText || '').trim();
    if (!record.phone && phoneText) record.phone = phoneText;
    // Website: the "Website" action link. Ad listings go through a google /aclk redirect
    // which is dropped rather than stored as the business's site — even when the
    // generic selector already grabbed its href.
    const site = card?.querySelector?.('a[data-value="Website"]') || card?.querySelector?.('a.lcr4fd[aria-label*="website" i]');
    const href = site?.getAttribute?.('href') || '';
    const candidate = record.website || href;
    if (candidate) {
      try {
        const url = new URL(candidate, 'https://www.google.com/');
        if (/\.google\.[a-z.]+$/i.test(url.hostname) || url.pathname.startsWith('/aclk')) record.website = '';
        else if (!record.website) record.website = candidate;
      } catch (_) { if (!record.website) record.website = ''; /* unusable hrefs are not websites */ }
    }
    if (record.website === '' && record.has_website) record.has_website = false;
    if (!record.sponsored && /\bsponsored\b/i.test(String(card?.innerText || ''))) record.sponsored = true;
  }
  function parseCard(card, query = {}) {
    const nameNode = first(card, MTK.SELECTORS.name);
    const ratingNode = first(card, MTK.SELECTORS.rating);
    const addressNode = first(card, MTK.SELECTORS.address);
    const phoneNode = first(card, MTK.SELECTORS.phone);
    const websiteNode = first(card, MTK.SELECTORS.website);
    const rawName = text(nameNode) || nameNode?.getAttribute?.('aria-label') || card?.getAttribute?.('aria-label') || emptyNameFallback(card);
    const href = card?.getAttribute?.('href') || card?.querySelector?.('a[href*="/maps/place/"]')?.getAttribute?.('href') || '';
    const dataCid = card?.getAttribute?.('data-cid') || '';
    const cid = dataCid || (href.match(/[?&]cid=(\d+)/)?.[1] || '');
    const placeId = card?.getAttribute?.('data-place-id') || href.match(/!1s(ChIJ[^!/?]+)/)?.[1] || '';
    const coords = MTK.coordsFromMapsUrl(href);
    const ratingLabel = ratingNode?.getAttribute?.('aria-label') || text(ratingNode);
    const rating = numberFrom(ratingLabel);
    // Review count is constrained to the rating label and explicit review aria-labels so a
    // stray "N reviews" phrase elsewhere in the card can never be mistaken for the count.
    const reviewRe = /([\d,.]+)\s*(?:reviews|review|ratings)/i;
    const reviewSources = [
      ratingLabel,
      ...MTK.SELECTORS.reviewCount.map((selector) => card?.querySelector?.(selector)?.getAttribute?.('aria-label') || ''),
      // Feed cards render the count as plain text — "(500)" — with no aria-label at all.
      ...MTK.SELECTORS.reviewCount.map((selector) => text(card?.querySelector?.(selector)))
    ];
    const reviewMatch = reviewSources.map((value) => String(value || '').match(reviewRe)).find(Boolean);
    const review_count = reviewMatch ? numberFrom(reviewMatch[1]) : null;
    const phone = phoneNode?.getAttribute?.('href')?.replace(/^tel:/i, '') || text(phoneNode);
    const record = {
      place_id: placeId,
      cid,
      name: rawName,
      name_norm: MTK.normText(rawName),
      category: text(first(card, MTK.SELECTORS.category)),
      rating: rating !== null && rating <= 5 ? rating : null,
      review_count,
      address: text(addressNode),
      phone,
      website: websiteNode?.getAttribute?.('href') || '',
      has_website: Boolean(websiteNode),
      lat: coords ? coords.lat : null,
      lon: coords ? coords.lon : null,
      sponsored: /sponsored|ad\s*\u00b7/i.test(text(card)),
      source_link: href,
      query: { keyword: query.keyword || '', city: query.city || '', cc: query.cc || '', page: Number(query.page || 1) },
      stages: { cards: 'done', panel: 'skipped', website: 'skipped' }
    };
    feedFacts(card, record);
    return record;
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
    const resultsHit = firstWithIndex(doc, MTK.SELECTORS.results);
    const results = resultsHit.node;
    const cards = cardNodes(doc);
    const records = cards.map((card, card_index) => ({ ...parseCard(card, query), card_index })).filter((record) => record.name);
    const bodyText = text(doc.body);
    const noResults = /no results|did not match any places|no places found/i.test(bodyText);
    const searchUrl = query.url || doc.location?.href || '';
    const drift = !noResults && Boolean((results && (!cards.length || records.length / cards.length < 0.5)) || (!cards.length && /\/search/i.test(searchUrl)));
    const next = doc.querySelector('a[aria-label*="Next"], button[aria-label*="Next"]');
    const selectorHits = {};
    if (resultsHit.index >= 0) selectorHits.results = resultsHit.index;
    if (cards.length) selectorHits.cards = MTK.SELECTORS.cards.findIndex((selector) => (results || doc).querySelectorAll(selector).length > 0);
    return { records, drift, noResults, hasResults: Boolean(results), hasNext: Boolean(next), cardCount: cards.length, selectorHits };
  }
  MTK.parseCard = parseCard;
  MTK.cardNodes = cardNodes;
  MTK.parseCardPage = parsePage;
})();
