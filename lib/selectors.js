'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  MTK.SELECTORS = Object.freeze({
    version: 1,
    results: ['div[role="feed"]', 'div[aria-label*="Results"]'],
    cards: ['div[role="article"]', 'div[data-cid]', 'a[href*="/maps/place/"]'],
    name: ['[role="heading"]', 'div[aria-label]'],
    rating: ['[aria-label*="stars"]', '[aria-label*="star"]'],
    address: ['[data-item-id*="address"]', '[aria-label*="Address"]'],
    phone: ['[data-item-id*="phone"]', 'a[href^="tel:"]'],
    website: ['a[data-item-id="authority"]', 'a[aria-label*="Website"]']
  });
})();
