'use strict';

(() => {
  function detectBlock(doc = document, url = location.href) {
    const captcha = Boolean(doc.querySelector('iframe[src*="recaptcha"], .g-recaptcha, [data-sitekey]'));
    return MTK.detectBlock({ url, text: doc.body?.innerText || '', hasCaptcha: captcha });
  }
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'PING_CONTENT') {
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === 'SCAN_PAGE') {
      const blocked = detectBlock();
      if (blocked) { sendResponse({ blocked: true }); return false; }
      const parsed = MTK.parseCardPage(document, message.query || {});
      sendResponse({ ...parsed, blocked: false });
      return false;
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
