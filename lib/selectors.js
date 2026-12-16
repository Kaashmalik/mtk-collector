'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  // Layered fallbacks per field (v2): ARIA/semantic first, then data-* attributes, then
  // known structural classes, then generic structural forms. Index 0 is the expected
  // primary path; parsePage reports which index won so selector drift is visible in the
  // event log before accuracy is lost.
  MTK.SELECTORS = Object.freeze({
    version: 2,
    results: ['div[role="feed"]', 'div[aria-label*="Results"]', 'div[data-attrid]', 'div#search'],
    cards: ['div[role="article"]', 'div[data-cid]', 'a[href*="/maps/place/"]', 'div[data-place-id]'],
    name: ['[role="heading"]', 'a[aria-label][href*="/maps/place/"]', 'div.qBF1Pd', 'div[aria-label]'],
    rating: ['[aria-label*="stars"]', '[aria-label*="star"]', 'span[role="img"][aria-label]', 'span.fkpCob', 'span.MW4etd'],
    reviewCount: ['[aria-label*="reviews"]', '[aria-label*="review"]', 'span.UY7F9'],
    address: ['[data-item-id*="address"]', 'button[aria-label*="Address"]', '[data-item-id*="location"]'],
    phone: ['[data-item-id*="phone"]', 'a[href^="tel:"]', '.UsdlK'],
    website: ['a[data-item-id="authority"]', 'a[aria-label*="Website"]', 'a[data-value="Website"]', 'a.lcr4fd'],
    category: ['button[jsaction*="category"]', '[data-item-id="category"]', '[data-category]', '.category']
  });
})();
