'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const SOCIAL_HOSTS = ['facebook.com', 'instagram.com', 'linkedin.com', 'tiktok.com', 'youtube.com', 'x.com', 'twitter.com'];
  const DIRECTORY_HOSTS = ['yelp.com', 'yellowpages.com', 'tripadvisor.com', 'foursquare.com', 'mapquest.com'];
  function hostOf(value) { try { return new URL(value).hostname.toLowerCase().replace(/^www\./, ''); } catch (_) { return ''; } }
  function isSocialHost(host) { return SOCIAL_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`)); }
  function isDirectoryHost(host) { return DIRECTORY_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`)); }
  // The visit guard is the shared compliance list (lib/compliance.js — one source with
  // mtk-capture's businessUrl() rule). Fail-safe: if compliance.js is missing we refuse
  // every visit rather than fall back to a shorter list.
  function isProhibitedVisitHost(host) {
    return typeof MTK.isNeverVisitHost === 'function' ? MTK.isNeverVisitHost(host) : true;
  }
  // Website lookups run inside the person's browser, so a business listing must never be
  // able to point them at their own machine or network (audit A05): no IP literals, no
  // local or private names, no non-default ports, https only. DNS that resolves a public
  // name to a private address cannot be checked from an extension; Chrome's private
  // network access rules cover that part.
  const LOCAL_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'home.arpa', 'localdomain'];
  function isUnsafeFetchUrl(value) {
    let url;
    try { url = new URL(String(value || '')); } catch (_) { return true; }
    if (url.protocol !== 'https:') return true;
    if (url.port && url.port !== '443') return true;
    if (url.username || url.password) return true;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || !host.includes('.')) return true;
    if (host.startsWith('[') || /^[\d.]+$/.test(host) || /^0x/i.test(host)) return true;
    if (/^\d+$/.test(host.split('.').pop())) return true;
    return LOCAL_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  }
  function ruleMatches(pattern, path) {
    const anchored = pattern.endsWith('$');
    const source = pattern.replace(/\$/g, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    try { return new RegExp(`^${source}${anchored ? '$' : ''}`).test(path); } catch (_) { return path.startsWith(pattern); }
  }
  function parseRobots(text, path = '/') {
    const groups = [];
    let agents = [];
    let rules = [];
    let delay = 0;
    const flush = () => { if (agents.length) groups.push({ agents, rules, delay }); agents = []; rules = []; delay = 0; };
    for (const rawLine of String(text || '').split(/\r?\n/)) {
      const line = rawLine.split('#')[0].trim();
      if (!line) continue;
      const separator = line.indexOf(':');
      if (separator < 0) continue;
      const key = line.slice(0, separator).trim().toLowerCase();
      const value = line.slice(separator + 1).trim();
      if (key === 'user-agent') {
        if (rules.length) flush();
        agents.push(value.toLowerCase());
      } else if (key === 'allow' || key === 'disallow') {
        if (value) rules.push({ allow: key === 'allow', path: value });
      } else if (key === 'crawl-delay' && Number.isFinite(Number(value))) delay = Math.max(delay, Number(value));
    }
    flush();
    const matching = groups.filter((group) => group.agents.includes('*') || group.agents.includes('mtk collector'));
    const selected = matching.flatMap((group) => group.rules);
    const applicable = selected.filter((rule) => ruleMatches(rule.path, path)).sort((a, b) => b.path.replace(/[*$]/g, '').length - a.path.replace(/[*$]/g, '').length);
    return { allowed: !applicable.length || applicable[0].allow, crawlDelay: Math.max(1, ...matching.map((group) => group.delay || 0)) };
  }
  function parseWebsiteDocument(doc, sourceUrl) {
    const pageUrl = MTK.normalizeUrl(sourceUrl);
    const pageHost = hostOf(pageUrl);
    const emails = new Set();
    const social = {};
    const booking = new Set();
    let whatsapp = '';
    const bodyText = doc.body?.innerText || doc.body?.textContent || '';
    for (const match of bodyText.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)) emails.add(match[0].toLowerCase());
    const anchors = [...(doc.querySelectorAll?.('a[href]') || [])];
    const contactPages = [];
    for (const anchor of anchors) {
      const href = anchor.getAttribute('href') || '';
      if (/^mailto:/i.test(href)) {
        const address = decodeURIComponent(href.slice(7).split('?')[0]).toLowerCase();
        if (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(address)) emails.add(address);
        continue;
      }
      const normalized = MTK.normalizeUrl(href, pageUrl);
      if (!normalized) continue;
      const host = hostOf(normalized);
      if (/^(?:https?:\/\/)?(?:www\.)?(?:wa\.me|api\.whatsapp\.com)(?:\/|$)/i.test(normalized)) whatsapp ||= normalized;
      if (isSocialHost(host)) {
        const key = host.includes('instagram') ? 'instagram' : host.includes('facebook') ? 'facebook' : host.includes('linkedin') ? 'linkedin' : host.includes('tiktok') ? 'tiktok' : host.includes('youtube') ? 'youtube' : 'x';
        social[key] ||= normalized;
        continue;
      }
      if (host === pageHost && /contact|about|reach-us|locations/i.test(`${normalized} ${anchor.innerText || ''}`) && !contactPages.includes(normalized)) contactPages.push(normalized);
      const combined = `${host} ${normalized}`.toLowerCase();
      for (const provider of ['calendly', 'simplybook', 'fresha', 'booksy', 'mindbody', 'setmore', 'treatwell']) if (combined.includes(provider)) booking.add(provider);
      // Square is matched on its booking hosts only; a bare substring would false-positive on
      // hosts like "times-square.com".
      if (/(^|\.)squareup\.com$/.test(host) || /(^|\.)square\.(site|online|app)$/.test(host) || normalized.includes('squareup.com')) booking.add('square');
    }
    let localBusiness = null;
    for (const script of doc.querySelectorAll?.('script[type="application/ld+json"]') || []) {
      try {
        const parsed = JSON.parse(script.textContent || '');
        const entries = Array.isArray(parsed) ? parsed : parsed['@graph'] || [parsed];
        localBusiness = entries.find((entry) => /localbusiness|pharmacy|medicalbusiness/i.test(JSON.stringify(entry['@type'] || ''))) || localBusiness;
      } catch (_) { /* ignore malformed structured data */ }
    }
    const html = doc.documentElement?.innerHTML || '';
    const cms = /wp-content|wp-includes/i.test(html) ? 'wordpress' : /cdn\.shopify\.com/i.test(html) ? 'shopify' : /wixstatic\.com/i.test(html) ? 'wix' : '';
    const canonical = doc.querySelector?.('link[rel="canonical"]')?.getAttribute?.('href') || pageUrl;
    return {
      email: [...emails][0] || '',
      email_list: [...emails],
      whatsapp_link: whatsapp,
      social_links: social,
      booking_providers: [...booking],
      local_business: localBusiness,
      cms,
      website_canonical: MTK.normalizeUrl(canonical, pageUrl),
      contact_pages: contactPages.slice(0, 2),
      website_alive: 'yes'
    };
  }
  MTK.isSocialHost = isSocialHost;
  MTK.isDirectoryHost = isDirectoryHost;
  MTK.isProhibitedVisitHost = isProhibitedVisitHost;
  MTK.isUnsafeFetchUrl = isUnsafeFetchUrl;
  MTK.ruleMatches = ruleMatches;
  MTK.parseRobots = parseRobots;
  MTK.parseWebsiteDocument = parseWebsiteDocument;
})();
