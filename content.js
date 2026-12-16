'use strict';

(() => {
  // A captcha widget that is merely present in the DOM is not a block page: Google keeps
  // hidden widgets around on normal pages. Only VISIBLE widgets (rendered, non-zero rects,
  // not display:none) count as an interruption.
  function visibleCaptcha(doc = document) {
    const nodes = [...(doc.querySelectorAll?.('iframe[src*="recaptcha"], iframe[src*="captcha"], .g-recaptcha, [data-sitekey]') || [])];
    return nodes.some((node) => {
      if (!node.getClientRects) return false;
      const rects = node.getClientRects();
      if (!rects || !rects.length) return false;
      const style = doc.defaultView?.getComputedStyle ? doc.defaultView.getComputedStyle(node) : null;
      if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || '1') <= 0.1)) return false;
      return true;
    });
  }
  function challengeSignal(doc = document, url = location.href) {
    return MTK.classifyChallenge({ url, text: doc.body?.innerText || '', hasCaptcha: visibleCaptcha(doc) });
  }
  function detectBlock(doc = document, url = location.href) {
    return challengeSignal(doc, url).blocked;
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
  // Human-like reading: a few instant scroll steps over 0.4-1.1s each, then back to the
  // top, before the page is parsed. Smooth scrolling does not animate in background tabs,
  // so behavior is 'instant' by design. The min/span constants are overridable for tests.
  async function humanizePage() {
    const stepMinMs = Number(globalThis.MTK_HUMANIZE_STEP_MIN_MS ?? 400);
    const stepSpanMs = Number(globalThis.MTK_HUMANIZE_STEP_SPAN_MS ?? 700);
    const steps = 2 + Math.floor(Math.random() * 3);
    for (let index = 0; index < steps; index += 1) {
      window.scrollBy(0, Math.round(window.innerHeight * (0.5 + Math.random() * 0.4)));
      await new Promise((resolve) => setTimeout(resolve, stepMinMs + Math.floor(Math.random() * (stepSpanMs + 1))));
    }
    window.scrollTo(0, 0);
    return true;
  }
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'PING_CONTENT') { sendResponse({ ok: true }); return false; }
    if (message?.type === 'CHALLENGE_STATUS') { sendResponse(challengeSignal()); return false; }
    if (message?.type === 'HUMANIZE') {
      void humanizePage().then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
      return true;
    }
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
  // Keep-alive: while this Google tab is open, a light ping every 20s resets the service
  // worker's idle timer so 60-120s pacing gaps can't orphan an active run. The interval
  // dies with the page and the constant is overridable for tests.
  const keepAliveTimer = setInterval(() => {
    try { chrome.runtime.sendMessage({ type: 'PING_CONTENT' }, () => void chrome.runtime.lastError); } catch (_) { /* extension context may be gone */ }
  }, Math.max(100, Number(globalThis.MTK_KEEPALIVE_MS ?? 20_000)));
  if (typeof keepAliveTimer.unref === 'function') keepAliveTimer.unref();
  globalThis.MTKContent = Object.freeze({ detectBlock, visibleCaptcha, humanizePage });
})();
