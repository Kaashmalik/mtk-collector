'use strict';

/*
 * CRM sync client (Phase D1). The extension never talks to the CRM with secrets baked
 * in: the human pastes their own per-person capture token (Admin → Raw leads → Capture
 * tokens) into the sidepanel, it is stored in chrome.storage.local, and it can be
 * revoked from the CRM at any time.
 *
 * Wire contract — POST {baseUrl}/api/capture, "Authorization: Bearer <token>",
 * "X-MTK-Capture-Version: <manifest version>", body:
 *   { mode: 'manual', kind: 'client', query, items: [mapsItem, …] }
 *
 * A maps item reuses the CRM's existing CaptureItem shape (url/author/headline/title/
 * body/profile) so an older CRM still stages the lead, and adds a `maps` block with the
 * business-prospect facts. `maps.client_ref` is the collector's lead_key: the CRM
 * derives the raw-lead id from it, so resending the same lead is a no-op upsert.
 */
(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const SYNC_BATCH = 10;
  const MAX_ATTEMPTS = 8;

  const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  function numOr(value, fallback = null) {
    // '' and null mean "not collected" — never guessed into a zero that would produce a
    // bogus coordinate URL or a fake 0-star rating.
    if (value === '' || value == null) return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  /** A stable, canonical Google Maps URL for the place — the CRM dedupes on it. */
  function mapsUrl(lead) {
    if (lead.google_maps_url) return clip(lead.google_maps_url, 1000);
    if (lead.place_id) return `https://www.google.com/maps/search/?q=${encodeURIComponent(String(lead.place_id))}`;
    if (numOr(lead.lat) != null && numOr(lead.lon) != null) return `https://www.google.com/maps/search/?q=${lead.lat},${lead.lon}`;
    return '';
  }

  /** One POST /api/capture item. `maps` carries what migration 0040 stages. */
  function mapsItem(lead) {
    const name = clip(lead.name, 200);
    const url = mapsUrl(lead);
    const services = Array.isArray(lead.services) ? [...new Set(lead.services.map((service) => clip(service, 60)).filter(Boolean))].slice(0, 15) : [];
    const body = [
      clip(lead.address, 300),
      clip(lead.city, 120),
      clip(lead.region, 120),
      clip(lead.country || lead.country_code, 120),
      lead.phone_e164 && `Phone: ${clip(lead.phone_e164, 40)}`,
      lead.email && `Email: ${clip(lead.email, 200)}`,
      services.length && `Services: ${services.join(', ')}`,
      clip(lead.description_short, 500)
    ].filter(Boolean).join('\n');
    return {
      url,
      author: name,
      author_url: '',
      headline: clip(lead.category, 300),
      title: clip([name, lead.city && `— ${clip(lead.city, 120)}`].filter(Boolean).join(' '), 300),
      body: clip(body, 4000),
      // Business prospects are evergreen, not posts: no posted_at means "unknown age",
      // which the CRM never rejects as stale.
      posted_at: null,
      posted_label: '',
      profile: {
        company: name,
        website: clip(lead.website, 300),
        location: clip(lead.city, 80),
        team_size: '',
        services,
        email: clip(lead.email, 200),
        phone: clip(lead.phone_e164 || lead.phone, 40)
      },
      maps: {
        client_ref: clip(lead.lead_key || lead.lead_id, 64),
        place_id: clip(lead.place_id, 120),
        google_maps_url: url,
        rating: numOr(lead.rating),
        review_count: numOr(lead.review_count),
        recommended_pitch: clip(lead.recommended_pitch, 500),
        lead_score: numOr(lead.lead_score),
        lead_tier: clip(lead.lead_tier, 4),
        address: clip(lead.address, 300),
        city: clip(lead.city, 120),
        region: clip(lead.region, 120),
        country: clip(lead.country || lead.country_code, 120),
        lat: numOr(lead.lat),
        lon: numOr(lead.lon),
        phone_e164: clip(lead.phone_e164, 40),
        whatsapp_link: clip(lead.whatsapp_link, 300),
        collected_from_country: clip(lead.collected_from_country, 8),
        source_keyword: clip(lead.query?.keyword, 100)
      }
    };
  }

  class SyncError extends Error {
    constructor(message, status, body) {
      super(message);
      this.status = status;
      this.body = body;
    }
  }

  function normalizeBaseUrl(raw) {
    const text = String(raw || '').trim().replace(/\/+$/, '');
    if (!text) return '';
    if (/^https:\/\/.+/.test(text)) return text;
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(text)) return text; // local CRM dev only
    if (/^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(text)) return `https://${text}`; // bare domain given
    return '';
  }

  async function syncFetch(crm, path, body) {
    const baseUrl = normalizeBaseUrl(crm?.baseUrl);
    const token = String(crm?.token || '').trim();
    if (!baseUrl || !token) throw new SyncError('CRM connection is not configured', 0, null);
    let response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-MTK-Capture-Version': String(crm.version || '0'),
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
    } catch (error) {
      throw new SyncError(error?.message || 'network_error', 0, null);
    }
    let parsed = null;
    try { parsed = await response.json(); } catch (_) { /* non-JSON error pages */ }
    if (!response.ok) throw new SyncError(parsed?.error || `http_${response.status}`, response.status, parsed);
    return parsed;
  }

  async function testConnection(crm) {
    const parsed = await syncFetch(crm, '/api/capture', null);
    return { ok: true, email: parsed.email || '', role: parsed.role || '', latestVersion: parsed.latestVersion || '', can: parsed.can || {} };
  }

  async function sendBatch(crm, items, query = 'maps sync') {
    const parsed = await syncFetch(crm, '/api/capture', { mode: 'manual', kind: 'client', query, items });
    return {
      ok: true,
      received: Number(parsed.received ?? items.length),
      inserted: Number(parsed.inserted ?? 0),
      duplicates: Number(parsed.duplicates ?? 0),
      skipped: Array.isArray(parsed.skipped) ? parsed.skipped.length : 0
    };
  }

  // Exponential backoff: 5m, 10m, 20m … capped at 12h. A 429 doubles the next delay.
  function backoffMs(attempts, throttled = false) {
    const base = throttled ? 10 * 60_000 : 5 * 60_000;
    return Math.min(base * 2 ** Math.max(0, attempts - 1), 12 * 60 * 60_000);
  }

  MTK.Sync = Object.freeze({ SYNC_BATCH, MAX_ATTEMPTS, mapsItem, mapsUrl, normalizeBaseUrl, testConnection, sendBatch, backoffMs, SyncError });
})();
