'use strict';

(() => {
  const BLOCK_TEXT = /unusual traffic|automated queries|our systems have detected|captcha|recaptcha/i;

  function detectBlock(doc = document, url = location.href) {
    if (/\/sorry(?:\/|$)/i.test(url) || /consent\.google\.com/i.test(url)) return true;
    if (doc.querySelector('iframe[src*="recaptcha"], .g-recaptcha, [data-sitekey]')) return true;
    return BLOCK_TEXT.test(doc.body?.innerText || '');
  }

  globalThis.MTKContent = Object.freeze({ detectBlock });
})();
