'use strict';

(() => {
  function detectBlock(doc = document, url = location.href) {
    const captcha = Boolean(doc.querySelector('iframe[src*="recaptcha"], .g-recaptcha, [data-sitekey]'));
    return MTK.detectBlock({ url, text: doc.body?.innerText || '', hasCaptcha: captcha });
  }
  function waitForPanel(name) {
    const expected = MTK.normText(name);
    return MTK.waitFor(() => {
      if (detectBlock()) return { blocked: true };
      const panel = MTK.parsePanel(document);
      const actual = MTK.normText(panel.name);
      if (actual && (actual === expected || actual.startsWith(expected) || expected.startsWith(actual))) return { blocked: false, panel };
      return false;
    }, { timeoutMs: 8000, intervalMs: 200 });
  }
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'PING_CONTENT') { sendResponse({ ok: true }); return false; }
    if (message?.type === 'SCAN_PAGE') {
      const blocked = detectBlock();
      if (blocked) { sendResponse({ blocked: true }); return false; }
      sendResponse({ ...MTK.parseCardPage(document, message.query || {}), blocked: false });
      return false;
    }
    if (message?.type === 'READ_PANEL') {
      if (detectBlock()) { sendResponse({ blocked: true }); return false; }
      const cards = MTK.cardNodes(document);
      const card = cards[Number(message.cardIndex)];
      if (!card) { sendResponse({ ok: false, error: 'card_missing' }); return false; }
      const expected = MTK.normText(message.name);
      const cardName = MTK.normText(MTK.parseCard(card).name);
      if (!cardName || (cardName !== expected && !cardName.startsWith(expected) && !expected.startsWith(cardName))) {
        sendResponse({ ok: false, error: 'card_name_mismatch' });
        return false;
      }
      card.click();
      void waitForPanel(message.name)
        .then((result) => sendResponse(result))
        .catch((error) => sendResponse({ ok: false, error: error.message || 'panel_not_verified' }));
      return true;
    }
    if (message?.type === 'NEXT_PAGE') {
      const next = document.querySelector('a[aria-label*="Next"], button[aria-label*="Next"]');
      if (!next) { sendResponse({ ok: false, error: 'next_button_missing' }); return false; }
      const before = document.body?.innerText || '';
      next.click();
      void MTK.waitFor(() => (document.body?.innerText || '') !== before, { timeoutMs: 8000, intervalMs: 200 })
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false, error: 'pagination_change_not_verified' }));
      return true;
    }
    return false;
  });
  chrome.runtime.sendMessage({ type: 'PAGE_READY' }, () => void chrome.runtime.lastError);
  globalThis.MTKContent = Object.freeze({ detectBlock });
})();
