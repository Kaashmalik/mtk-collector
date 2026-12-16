'use strict';

(() => {
  const DOMAIN_DELAY_MS = new Map();
  const MAX_BYTES = 2 * 1024 * 1024;
  const downloadUrls = new Map();

  function releaseDownloadUrl(url) {
    const entry = downloadUrls.get(url);
    if (!entry) return;
    clearTimeout(entry.timer);
    URL.revokeObjectURL(url);
    downloadUrls.delete(url);
  }

  const TIMEOUT_MS = 15_000;
  function normalizeSite(value) {
    const url = MTK.normalizeUrl(value);
    if (!url) return null;
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || MTK.isProhibitedVisitHost(parsed.hostname) || unsafe(parsed.href)) return null;
    parsed.username = '';
    parsed.password = '';
    parsed.hash = '';
    return parsed;
  }
  function host(value) { return new URL(value).hostname.toLowerCase(); }
  // Fail safe: without the shared check, nothing is fetched.
  function unsafe(value) { return typeof MTK.isUnsafeFetchUrl === 'function' ? MTK.isUnsafeFetchUrl(value) : true; }
  // Reads at most maxBytes of a body, stopping the download as soon as it is passed, so a
  // site that streams without a length (or lies about it) cannot fill memory (audit A12).
  async function readCapped(response, maxBytes) {
    const reader = response.body?.getReader?.();
    if (!reader) {
      const bytes = await response.arrayBuffer();
      return bytes.byteLength > maxBytes ? null : new Uint8Array(bytes);
    }
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { try { await reader.cancel(); } catch (_) { /* already closed */ } return null; }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
    return out;
  }
  async function waitDomain(domain, delayMs = 1000) {
    const wait = Math.max(0, Number(DOMAIN_DELAY_MS.get(domain) || 0) - Date.now());
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    DOMAIN_DELAY_MS.set(domain, Date.now() + delayMs);
  }
  async function fetchBounded(startUrl, { maxBytes = MAX_BYTES, delayMs = 1000 } = {}) {
    const start = normalizeSite(startUrl);
    if (!start) return { ok: false, reason: 'blocked_host_or_url' };
    const originalHost = host(start.href);
    let current = start.href;
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      await waitDomain(originalHost, delayMs);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const response = await fetch(current, { method: 'GET', redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: controller.signal, headers: { Accept: 'text/html,text/plain,application/xhtml+xml,*/*;q=0.5' } });
        if (response.type === 'opaqueredirect') return { ok: false, reason: 'hidden_redirect' };
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location || redirects === 3) return { ok: false, reason: 'redirect_limit' };
          const target = new URL(location, current);
          if (target.hostname.toLowerCase() !== originalHost || MTK.isProhibitedVisitHost(target.hostname) || target.protocol !== 'https:' || unsafe(target.href)) return { ok: false, reason: 'external_redirect' };
          current = target.href;
          continue;
        }
        if (response.status === 429 || response.status === 403) return { ok: false, blocked: true, reason: `http_${response.status}` };
        if (!response.ok) return { ok: false, reason: `http_${response.status}` };
        const length = Number(response.headers.get('content-length') || 0);
        if (length > maxBytes) return { ok: false, reason: 'size_limit' };
        const bytes = await readCapped(response, maxBytes);
        if (!bytes) return { ok: false, reason: 'size_limit' };
        return { ok: true, text: new TextDecoder('utf-8', { fatal: false }).decode(bytes), url: response.url || current, contentType: response.headers.get('content-type') || '' };
      } catch (error) {
        return { ok: false, reason: error.name === 'AbortError' ? 'timeout' : 'fetch_failed' };
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: false, reason: 'redirect_limit' };
  }
  function contactUrl(base, candidate) {
    try {
      const url = new URL(candidate, base);
      if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== host(base) || MTK.isProhibitedVisitHost(url.hostname) || unsafe(url.href)) return '';
      return url.href;
    } catch (_) { return ''; }
  }
  async function collectWebsite(value) {
    const start = normalizeSite(value);
    if (!start) return { ok: false, reason: 'blocked_host_or_url', website_alive: 'unknown' };
    const origin = start.origin;
    const robots = await fetchBounded(`${origin}/robots.txt`, { maxBytes: 256 * 1024, delayMs: 1000 });
    if (!robots.ok && robots.blocked) return { ok: false, blocked: true, reason: `robots_${robots.reason}`, website_alive: 'unknown' };
    if (!robots.ok && robots.reason !== 'http_404') return { ok: false, reason: `robots_${robots.reason}`, website_alive: 'unknown' };
    const robotsPolicy = MTK.parseRobots(robots.ok ? robots.text : '', `${start.pathname}${start.search}`);
    if (!robotsPolicy.allowed) return { ok: false, reason: 'robots_disallow', website_alive: 'unknown' };
    const delayMs = Math.max(1000, robotsPolicy.crawlDelay * 1000);
    DOMAIN_DELAY_MS.set(start.hostname.toLowerCase(), Math.max(Number(DOMAIN_DELAY_MS.get(start.hostname.toLowerCase()) || 0), Date.now() + delayMs));
    const pages = [];
    const home = await fetchBounded(start.href, { delayMs });
    if (!home.ok && home.blocked) return { ok: false, blocked: true, reason: home.reason, website_alive: 'unknown' };
    if (!home.ok) return { ok: false, reason: home.reason, website_alive: 'no' };
    if (!/html|xhtml/i.test(home.contentType) && home.contentType) return { ok: false, reason: 'not_html', website_alive: 'unknown' };
    const parse = (html, pageUrl) => {
      if (/\/(?:login|log-in|signin|sign-in|auth|account)(?:\/|$)/i.test(new URL(pageUrl).pathname)) return null;
      const document = new DOMParser().parseFromString(html, 'text/html');
      const visibleText = document.body?.innerText || document.body?.textContent || '';
      if (/unusual traffic|captcha|recaptcha|verify you are human|before you continue|consent\.google\.com|access denied/i.test(visibleText) || document.querySelector('iframe[src*="captcha"], .g-recaptcha, [data-sitekey]')) return { blocked: true };
      if (document.querySelector('input[type="password"], form[action*="login" i], form[action*="signin" i]')) return null;
      return MTK.parseWebsiteDocument(document, pageUrl);
    };
    const homeData = parse(home.text, home.url);
    if (homeData?.blocked) return { ok: false, blocked: true, reason: 'challenge_page', website_alive: 'unknown' };
    if (!homeData) return { ok: false, reason: 'login_required', website_alive: 'unknown' };
    pages.push({ url: home.url, data: homeData });
    const contacts = pages[0].data.contact_pages.map((url) => contactUrl(start.href, url)).filter(Boolean).slice(0, 2);
    for (const url of contacts) {
      const path = new URL(url).pathname;
      if (!MTK.parseRobots(robots.ok ? robots.text : '', path).allowed) continue;
      const result = await fetchBounded(url, { delayMs });
      if (!result.ok && result.blocked) return { ok: false, blocked: true, reason: result.reason, website_alive: 'unknown' };
      if (result.ok && (!result.contentType || /html|xhtml/i.test(result.contentType))) {
        const data = parse(result.text, result.url);
        if (data?.blocked) return { ok: false, blocked: true, reason: 'challenge_page', website_alive: 'unknown' };
        if (data) pages.push({ url: result.url, data });
      }
    }
    const emails = new Set();
    const socialLinks = {};
    const bookings = new Set();
    let whatsapp = '';
    let localBusiness = null;
    let cms = '';
    for (const page of pages) {
      for (const email of page.data.email_list) emails.add(email);
      Object.assign(socialLinks, page.data.social_links);
      page.data.booking_providers.forEach((provider) => bookings.add(provider));
      whatsapp ||= page.data.whatsapp_link;
      localBusiness ||= page.data.local_business;
      cms ||= page.data.cms;
    }
    return { ok: true, email: [...emails][0] || '', email_list: [...emails], whatsapp_link: whatsapp, social_links: socialLinks, booking_providers: [...bookings], local_business: localBusiness, cms, website_alive: 'yes', pages_checked: pages.length, stages: { website: 'done' } };
  }
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.target !== 'offscreen') return false;
    // Offscreen contexts expose runtime, not chrome.downloads. The worker owns the
    // download and releases this URL on completion/interruption (not a fixed lifetime).
    if (message.type === 'CREATE_DOWNLOAD_URL') {
      const filename = String(message.filename || '');
      if (!/^mtk-collector\/[a-z0-9._-]+$/i.test(filename)) { sendResponse({ ok: false, error: 'invalid_filename' }); return false; }
      if (downloadUrls.size >= 32) { sendResponse({ ok: false, error: 'too_many_downloads' }); return false; }
      const objectUrl = URL.createObjectURL(new Blob([String(message.content || '')], { type: message.mimeType || 'application/octet-stream' }));
      // A worker killed before attaching a download ID must not leak orphan Blobs.
      const timer = setTimeout(() => releaseDownloadUrl(objectUrl), 60_000);
      if (typeof timer.unref === 'function') timer.unref();
      downloadUrls.set(objectUrl, { id: null, timer });
      sendResponse({ ok: true, url: objectUrl });
      return false;
    }
    if (message.type === 'ATTACH_DOWNLOAD_ID') {
      const entry = downloadUrls.get(message.url);
      if (!entry || !Number.isInteger(message.id)) { sendResponse({ ok: false, error: 'invalid_download' }); return false; }
      clearTimeout(entry.timer);
      entry.id = message.id;
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === 'RELEASE_DOWNLOAD_URL') {
      if (message.url) releaseDownloadUrl(message.url);
      else for (const [url, entry] of downloadUrls) if (entry.id === message.id) releaseDownloadUrl(url);
      sendResponse({ ok: true });
      return false;
    }
    if (message.type === 'ENRICH_WEBSITE') {
      void collectWebsite(message.website).then(sendResponse).catch((error) => sendResponse({ ok: false, reason: error.message || 'website_parser_error', website_alive: 'unknown' }));
      return true;
    }
    return false;
  });
  globalThis.MTKOffscreen = Object.freeze({ collectWebsite, fetchBounded });
})();
