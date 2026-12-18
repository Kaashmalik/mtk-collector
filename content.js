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
  // The Maps search surface keeps all results inside a scrollable div[role="feed"] —
  // scrolling the window does nothing. These helpers work that container the way
  // Eclair's verified content_maps.js does: extract what is rendered first, then
  // nudge the feed one screenful further so Maps loads the next result group.
  function feedNode(doc = document) {
    return doc.querySelector?.('div[role="feed"]') || null;
  }
  // Google renders this marker at the bottom of the feed once everything has loaded.
  function feedReachedEnd(feed) {
    const text = String(feed?.textContent || '').toLowerCase();
    return text.includes('reached the end of the list') || text.includes("you've reached the end");
  }
  // Semantic loading state only: Google leaves skeleton-shaped nodes mounted after
  // loading, so class-based detection would block every scroll.
  function feedLoading(feed) {
    const indicators = [...(feed?.querySelectorAll?.('[role="progressbar"], [aria-busy="true"], [aria-label*="loading" i], [data-loading="true"]') || [])];
    return indicators.some((indicator) => {
      if (!indicator.getClientRects) return false;
      const rects = indicator.getClientRects();
      return rects && rects.length > 0;
    });
  }
  // Without a feed the page is either still loading, an explicit no-results page, or a
  // search that jumped straight to one place. The last two are answers, not drift
  // (plan §7.4): confirm no-results, and hand a lone place to the detail parser.
  const NO_RESULTS = /no results|did not match any places|no places found|can['’]t find/i;
  function noFeedOutcome(doc = document, url = location.href) {
    const bodyText = String(doc.body?.innerText || doc.body?.textContent || '');
    if (NO_RESULTS.test(bodyText)) return { noResults: true, records: [] };
    if (typeof MTK.parsePanel !== 'function') return null;
    const panel = MTK.parsePanel(doc);
    if (!panel.name || (!/\/maps\/place\//.test(url) && !panel.address && !panel.phone)) return null;
    return { single: true, records: [{ ...panel, card_index: -1, stages: { panel: 'done' } }] };
  }
  // Maps has moved the scrollbar between the feed and its wrappers over time, so scroll
  // whichever element actually overflows: the feed itself when it scrolls, otherwise the
  // nearest scrollable ancestor. Setting scrollTop on a box that does not overflow is a
  // silent no-op, which is how a collector "stops scrolling" with no error.
  function canScroll(node, doc = document) {
    if (!node || Number(node.scrollHeight || 0) - Number(node.clientHeight || 0) <= 4) return false;
    const style = doc.defaultView?.getComputedStyle ? doc.defaultView.getComputedStyle(node) : null;
    const overflow = String(style?.overflowY || style?.overflow || '');
    return !overflow || /auto|scroll|overlay/.test(overflow);
  }
  function scrollContainer(feed, doc = document) {
    for (let node = feed, depth = 0; node && node !== doc.documentElement && depth < 8; node = node.parentElement, depth += 1) {
      if (canScroll(node, doc)) return node;
    }
    return feed;
  }
  function pageVisible(doc = document) {
    return String(doc.visibilityState || 'visible') !== 'hidden';
  }
  // Pushes the list to its bottom edge (the verified Eclair behaviour that makes Maps
  // load the next group) and reports what really happened, so the worker can tell
  // "Maps loaded more" from "the box never moved".
  function scrollFeedStep(feed, doc = document) {
    if (!feed) return { moved: false, atBottom: false, scrollable: false };
    const box = scrollContainer(feed, doc);
    const before = Number(box.scrollTop || 0);
    const view = Math.max(200, Number(box.clientHeight || 0));
    const cards = feed.querySelectorAll?.('div[role="article"]') || [];
    const lastCard = cards[cards.length - 1];
    if (lastCard && typeof lastCard.scrollIntoView === 'function') {
      try { lastCard.scrollIntoView({ block: 'end', inline: 'nearest' }); } catch (_) { /* not fatal */ }
    }
    const goal = Number(box.scrollHeight || 0);
    if (typeof box.scrollTo === 'function') {
      try { box.scrollTo(0, goal); } catch (_) { /* not fatal */ }
    }
    try { if (Number(box.scrollTop || 0) < goal) box.scrollTop = goal; } catch (_) { /* read-only in tests */ }
    // Maps listens for wheel and scroll input on the list; a real wheel event is what a
    // person produces, and a scroll event covers pages that skip a frame while busy.
    try {
      if (typeof WheelEvent === 'function' && box.dispatchEvent) box.dispatchEvent(new WheelEvent('wheel', { deltaY: view, bubbles: true, cancelable: true }));
    } catch (_) { /* not fatal */ }
    try { if (typeof Event === 'function' && box.dispatchEvent) box.dispatchEvent(new Event('scroll', { bubbles: true })); } catch (_) { /* not fatal */ }
    const after = Number(box.scrollTop || 0);
    const maxTop = Math.max(0, Number(box.scrollHeight || 0) - Number(box.clientHeight || 0));
    return { moved: after > before, atBottom: after >= maxTop - 4, scrollable: canScroll(box, doc), scrollTop: after };
  }
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'PING_CONTENT') { sendResponse({ ok: true }); return false; }
    if (message?.type === 'CHALLENGE_STATUS') { sendResponse(challengeSignal()); return false; }
    // One extraction step, driven by the service worker so the loop's timing never
    // depends on the tab being focused (Chrome throttles in-page timers in background
    // tabs). Extracts the CURRENTLY rendered cards only — Maps virtualises off-screen
    // cards away on scroll, so what is not read now is gone on the next step.
    if (message?.type === 'FEED_STEP') {
      if (detectBlock()) { sendResponse({ blocked: true }); return false; }
      const feed = feedNode();
      if (!feed) {
        const outcome = noFeedOutcome();
        if (outcome) {
          sendResponse({ ...outcome, blocked: false, drift: false, feedReady: true, cardCount: outcome.records.length,
            feedHeight: 0, reachedEnd: true, loading: false, selectorHits: {} });
          return false;
        }
        sendResponse({ blocked: false, feedReady: false, records: [], cardCount: 0, feedHeight: 0, reachedEnd: false, loading: false });
        return false;
      }
      sendResponse({
        ...MTK.parseCardPage(document, message.query || {}),
        blocked: false,
        feedReady: true,
        feedHeight: Number(scrollContainer(feed).scrollHeight || feed.scrollHeight) || 0,
        reachedEnd: feedReachedEnd(feed),
        visible: pageVisible(),
        loading: feedLoading(feed)
      });
      return false;
    }
    // One organic-search extraction step (plan §3.3), same discipline as FEED_STEP:
    // the service worker owns the timing; the tab only parses what is currently
    // rendered. Ads, prohibited hosts, login-only and unsafe destinations are
    // reported with reasons, never silently dropped.
    if (message?.type === 'SEARCH_STEP') {
      if (detectBlock()) { sendResponse({ blocked: true, kind: challengeSignal().kind }); return false; }
      try {
        const parsed = MTK.parseSearchPage(document, { url: location.href, query: message.query || {} });
        sendResponse({ ...parsed, blocked: false, no_results: Boolean(parsed.no_results) });
      } catch (error) {
        sendResponse({ blocked: false, organic: [], dropped: {}, no_results: false, next_start: null, drift: ['parse_error'] });
      }
      return false;
    }
    // Nudges the feed one screenful further and reports what Maps did with it. Sent
    // only after the step's records are saved, so card indexes from FEED_STEP stay
    // valid for panel reads in between.
    if (message?.type === 'FEED_SCROLL') {
      if (detectBlock()) { sendResponse({ blocked: true }); return false; }
      const feed = feedNode();
      if (!feed) { sendResponse({ blocked: false, ok: false, feedReady: false, feedHeight: 0, reachedEnd: false, loading: false }); return false; }
      const moved = scrollFeedStep(feed);
      sendResponse({ blocked: false, ok: true, feedReady: true, feedHeight: Number(scrollContainer(feed).scrollHeight || feed.scrollHeight) || 0,
        reachedEnd: feedReachedEnd(feed), loading: feedLoading(feed), visible: pageVisible(), ...moved });
      return false;
    }
    // Detail lane: this tab was navigated straight to one business's place page. One
    // instant read, no in-page waiting (hidden tabs throttle timers); the worker retries.
    // The name check keeps a slow navigation from returning the previous business.
    if (message?.type === 'READ_PLACE') {
      const signal = challengeSignal();
      if (signal.blocked) { sendResponse({ blocked: true, kind: signal.kind }); return false; }
      const panel = MTK.parsePanel(document);
      const expected = MTK.normText(message.name);
      const actual = MTK.normText(panel.name);
      const matches = actual && expected && (actual === expected || actual.startsWith(expected) || expected.startsWith(actual));
      sendResponse(matches ? { blocked: false, panel } : { ok: false, error: actual ? 'place_name_mismatch' : 'place_not_ready' });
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
  globalThis.MTKContent = Object.freeze({ detectBlock, visibleCaptcha, feedNode, feedReachedEnd, feedLoading, scrollFeedStep, scrollContainer, pageVisible, noFeedOutcome });
})();
