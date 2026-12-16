'use strict';

/*
 * Organic Google Search results parser (lead-engine plan §3.3).
 *
 * Reads only the normal public results page the human sees — no private endpoints,
 * no paid search API. Separates real organic business destinations from everything
 * the collector must never act on: ads (`/aclk`), prohibited hosts (the shared
 * compliance blocklist — social networks, platforms, directories), login-only
 * destinations, unsafe schemes and Google's own internal links. Google `/url?q=`
 * redirect wrappers are unwrapped and tracking parameters stripped before anything
 * is recorded. A phone-shaped number in a snippet is recorded as *evidence*
 * (`snippet_phone`), never as the business's phone: a snippet belongs to the result
 * block, not provably to the selected business.
 *
 * Pagination truth is the parsed Next cursor (`#pnnext` → `start=`), never a
 * guessed page number. Pages that cannot be understood report drift; they are
 * never misreported as "no results".
 */
(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});

  const AD_PATH_RE = /\/aclk(?:\/|$)/i;
  const INTERNAL_PATHS = new Set(['/search']);
  const LOGIN_PATH_RE = /\/(?:sign-?in|log-?in|signin|login|sso|auth)(?:\/|$)/i;
  const GOOGLE_HOST_RE = /(^|\.)google\.[a-z.]+$/i;
  // Canonicalization: drop known tracking parameters; keep everything else — a
  // business URL with a meaningful query parameter stays intact.
  const TRACKING_PARAMS = new Set(['gclid', 'fbclid', 'msclkid', 'yclid', 'gbraid', 'wbraid', 'ref', 'ref_src', 'ref_url', 'ved', 'sa', 'usg']);

  function isGoogleHost(host) {
    return GOOGLE_HOST_RE.test(String(host || '').toLowerCase());
  }
  function stripTracking(url) {
    const kept = [...url.searchParams.entries()].filter(([name]) => !(TRACKING_PARAMS.has(name) || /^utm_/i.test(name)));
    url.search = '';
    for (const [name, value] of kept) url.searchParams.append(name, value);
    return url.href;
  }
  // One link, end to end: unsafe → ad → internal → redirect unwrap → prohibited →
  // login → organic. Each non-organic destination gets its own reason so callers
  // can report honest counts instead of silently shrinking a result list.
  function classifyLink(href, base, depth = 0) {
    let url;
    try { url = new URL(String(href || ''), base); } catch (_) { return { kind: 'unsafe' }; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return { kind: 'unsafe' };
    const host = url.hostname.toLowerCase();
    if (AD_PATH_RE.test(url.pathname) || url.searchParams.has('adurl')) return { kind: 'ad' };
    if (isGoogleHost(host)) {
      if (INTERNAL_PATHS.has(url.pathname)) return { kind: 'internal' };
      if (url.pathname === '/url') {
        if (depth >= 3) return { kind: 'unsafe' }; // redirect chains never end at a business
        const target = url.searchParams.get('q') || url.searchParams.get('url') || url.searchParams.get('adurl') || '';
        if (!target) return { kind: 'unsafe' };
        return classifyLink(target, base, depth + 1);
      }
    }
    if (typeof MTK.isNeverVisitHost === 'function' && MTK.isNeverVisitHost(host)) return { kind: 'prohibited' };
    if (LOGIN_PATH_RE.test(url.pathname)) return { kind: 'login' };
    return { kind: 'organic', url: stripTracking(url) };
  }
  // A snippet phone is an observation with a clear label, not a fact. Conservative
  // shape: at least seven digits so years and prices never masquerade as numbers.
  function snippetPhone(text) {
    const match = String(text || '').match(/\+?\d[\d\s().-]{6,}\d/);
    if (!match) return null;
    const candidate = match[0].trim();
    return candidate.replace(/\D/g, '').length >= 7 ? candidate : null;
  }

  /**
   * Parses one rendered web-results page (udm=14 shape: `div.g` blocks whose anchor
   * wraps an `h3`). Pure function over the document; the content script passes the
   * live DOM, tests pass fixture documents. Returns:
   *   { organic: [{title, url, snippet, snippet_phone}],
   *     dropped: {ads, prohibited, login, unsafe, internal},
   *     no_results, next_start, drift: [signals] }
   * `next_start` is the verified Next cursor (a number) or null when the page has
   * no next page. `drift` lists unexpected shapes so parser drift is reported,
   * never guessed around.
   */
  const DROPPED_COUNTERS = { ad: 'ads', prohibited: 'prohibited', login: 'login', unsafe: 'unsafe', internal: 'internal' };
  function parseSearchPage(doc, options = {}) {
    const base = String(options.url || doc?.location?.href || 'https://www.google.com/search');
    const drift = [];
    const dropped = { ads: 0, prohibited: 0, login: 0, unsafe: 0, internal: 0 };
    const organic = [];
    let candidates = 0;
    const blocks = typeof doc?.querySelectorAll === 'function' ? [...doc.querySelectorAll('div.g')] : [];
    for (const block of blocks) {
      const anchor = (typeof block.querySelectorAll === 'function' ? [...block.querySelectorAll('a[href]')] : [])
        .find((node) => typeof node.querySelector === 'function' && node.querySelector('h3'));
      if (!anchor) { drift.push('block_without_result_link'); continue; }
      candidates += 1;
      let ancestor = block, advertising = false;
      for (let i = 0; ancestor && i < 8; i += 1, ancestor = ancestor.parentElement || ancestor.parent) {
        if (ancestor.getAttribute?.('id') === 'search') break;
        if (ancestor.getAttribute?.('data-text-ad') != null || ancestor.getAttribute?.('data-ad') != null ||
          ['Ads', 'Sponsored'].includes(ancestor.getAttribute?.('aria-label'))) advertising = true;
      }
      if (advertising || /^\s*(?:Sponsored|Ads)\b/.test(block.textContent || '')) { dropped.ads += 1; continue; }
      const heading = anchor.querySelector('h3');
      const snippetNode = (typeof block.querySelector === 'function')
        ? (block.querySelector('.VwiC3b') || block.querySelector('div[data-sncf]') || block.querySelector('div[style*="-webkit-line-clamp"]'))
        : null;
      const snippet = String(snippetNode?.textContent || '').trim();
      if (!snippet) drift.push('result_without_snippet');
      const classified = classifyLink(anchor.getAttribute('href'), base);
      if (classified.kind !== 'organic') {
        const counter = DROPPED_COUNTERS[classified.kind] || classified.kind;
        dropped[counter] = (dropped[counter] || 0) + 1;
        continue;
      }
      const title = String(heading?.textContent || '').trim();
      if (!title) { drift.push('result_without_title'); continue; }
      organic.push({ title, url: classified.url, snippet, snippet_phone: snippet ? snippetPhone(snippet) : null });
    }
    let no_results = false;
    if (candidates === 0) {
      const text = String(doc?.body?.innerText || doc?.body?.textContent || '');
      if (/did not match any documents|did not return any results|no results found/i.test(text)) no_results = true;
      else drift.push('missing:div.g');
    }
    let next_start = null;
    const nextLink = (typeof doc?.querySelector === 'function')
      ? (doc.querySelector('#pnnext') || doc.querySelector('a[aria-label^="Next page"]')) : null;
    if (nextLink) {
      try {
        const nextUrl = new URL(String(nextLink.getAttribute('href') || ''), base);
        const current = new URL(base);
        const start = Number(nextUrl.searchParams.get('start') || 0);
        if (nextUrl.origin === current.origin && nextUrl.pathname === '/search' &&
          nextUrl.searchParams.get('q') === current.searchParams.get('q') &&
          !nextUrl.searchParams.has('tbm') && !['local', '2', '7'].includes(nextUrl.searchParams.get('udm')) &&
          Number.isInteger(start) && start > Number(current.searchParams.get('start') || 0)) next_start = start;
        else drift.push('next_cursor_without_start');
      } catch (_) { drift.push('next_cursor_unparseable'); }
    }
    return { organic, dropped, no_results, next_start, drift: [...new Set(drift)] };
  }

  MTK.parseSearchPage = parseSearchPage;
})();
