'use strict';

/*
 * Compliance host blocklist — the single source of truth for hosts the collector must
 * NEVER visit, unified with mtk-capture's businessUrl() guard (mtkcodex
 * extension/mtk-capture/shared.js). This is code, not runtime config: the list ships
 * with the build, cannot be edited from storage, and tests/phase6.test.js pins it.
 *
 * Two safety rules from the build plan (§0) live here:
 *   - Social networks, platforms and directories are never scraped. Links to them may be
 *     RECORDED when found on a business's own website; recording a link is not a visit.
 *   - The DRAP drug/price index is never fetched.
 */
(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  // A "*.x" family entry blocks every public suffix of that domain (google.com,
  // google.co.uk, nextdoor.com, …). Plain entries block the exact domain + subdomains.
  const NEVER_VISIT_HOSTS = Object.freeze([
    // Social networks (§0: never scrape).
    'facebook.com', 'instagram.com', 'linkedin.com', 'tiktok.com', 'youtube.com', 'x.com', 'twitter.com', 'reddit.com', 'threads.net',
    // Messaging: wa.me links are recorded for the CRM, never visited. WhatsApp sending
    // stays CRM-side with its rate/lock/opt-in rules.
    'wa.me', 'whatsapp.com', 'api.whatsapp.com',
    // Freelance and review platforms (mirrors mtk-capture's businessUrl() guard).
    'upwork.com', 'nextdoor.*', 'clutch.co', 'designrush.com', 'goodfirms.co', 'sortlist.*',
    'techbehemoths.com', 'themanifest.com', 'upcity.com', 'agencyspotter.com',
    'yelp.*', 'trustpilot.com', 'yellowpages.com', 'tripadvisor.com', 'foursquare.com', 'mapquest.com',
    // Search/Google properties: enrichment only ever visits the business's own website.
    'google.*', 'googleusercontent.com', 'gmail.com',
    // Mail providers: never parsed as business sites.
    'outlook.com', 'live.com', 'office.com', 'microsoftonline.com',
    // Regulated (Pakistan drug registry) — build-plan §0 compliance rule.
    'drap.gov.pk'
  ]);
  const escapeForPattern = (text) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  function isNeverVisitHost(host) {
    const normalized = String(host || '').toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
    if (!normalized || !normalized.includes('.')) return false;
    for (const domain of NEVER_VISIT_HOSTS) {
      if (domain.endsWith('.*')) {
        // Family entries mirror mtk-capture's guard: any host ENDING in <base>.<any
        // labels> is blocked (maps.google.com.pk, google.co.uk, yelp.co.uk…). Over-
        // blocking a look-alike is safe; under-blocking is not.
        const base = escapeForPattern(domain.slice(0, -2));
        if (new RegExp(`(^|\\.)${base}(\\.[a-z0-9-]+)+$`).test(normalized)) return true;
      } else if (normalized === domain || normalized.endsWith(`.${domain}`)) return true;
    }
    return false;
  }
  MTK.NEVER_VISIT_HOSTS = NEVER_VISIT_HOSTS;  MTK.isNeverVisitHost = isNeverVisitHost;
})();
