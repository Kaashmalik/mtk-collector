'use strict';

/*
 * CRM sync client (Phase D1). The extension never talks to the CRM with secrets baked
 * in: the human pastes their own per-person capture token (Admin → Raw leads → Capture
 * tokens) into the sidepanel, it is stored in chrome.storage.local, and it can be
 * revoked from the CRM at any time.
 *
 * Wire contract — POST {baseUrl}/api/capture, "Authorization: Bearer <token>",
 * "X-MTK-Capture-Version: <manifest version>", body:
 *   { mode: 'manual', kind: 'client', query, items: [mapsItem, …],
 *     envelope: { schema_version: 2, client_family, client_version,
 *                 receipts_requested, sources } }
 *
 * An additive envelope (lead-engine plan §9) rides along: servers that support it
 * answer with per-item receipts ({client_ref, outcome, revision, crm_ref, reason});
 * older servers ignore it and answer with batch totals, which the drain treats
 * with an explicit legacy compatibility mode.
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
      // Additive observation contract. Legacy CRM parsers ignore it; receipt mode
      // must never be presented as proof the old server persisted these fields.
      observation: {
        schema_version: 2, client_family: 'collector',
        record_id: clip(lead.lead_key, 64), revision: numOr(lead.revision, 0),
        campaign_id: clip(lead.campaign_id, 160), query_id: clip(lead.query_id || lead.query?.id, 160),
        source_kind: clip(lead.source_kind || 'maps', 40), source_reference: clip(lead.source_link, 1000),
        observed_at: clip(lead.last_seen || lead.imported_at, 40), purpose: clip(lead.purpose || lead.source_purpose, 500),
        offering_ids: [lead.offering_id].filter(Boolean).map((id) => clip(id, 100)).slice(0, 10),
        requested_geography: lead.requested_geography || null, observed_geography: lead.observed_geography || null,
        freshness: clip(lead.freshness, 40), needs_review: Boolean(lead.needs_review),
        evidence: Object.entries(lead.field_sources || {}).slice(0, 50).map(([field, source]) => ({
          field: clip(field, 80), value: clip(typeof source?.v === 'object' ? JSON.stringify(source.v) : source?.v, 2000),
          source_kind: clip(source?.src, 80), source_url: clip(source?.url || source?.source_url, 1000),
          observed_at: clip(source?.at, 40), confidence: numOr(source?.conf),
          rationale: clip(source?.rationale, 500)
        })),
        import_lineage: lead.source_kind === 'approved_list' ? {
          source_id: clip(lead.source_id, 100), label: clip(lead.source_label, 300),
          license: clip(lead.source_license, 1000), conditions: clip(lead.source_conditions, 1000),
          retention: clip(lead.source_retention, 1000), imported_at: clip(lead.imported_at, 40),
          row: numOr(lead.import_row)
        } : null
      },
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
        source_kind: ['google_search', 'approved_list'].includes(lead.source_kind) ? lead.source_kind : 'maps',
        client_ref: clip(lead.lead_key || lead.lead_id, 64),
        // Collector-side data revision (plan §9.3 receipt identity): the CRM can tell
        // whether this payload was built from the lead's latest revision.
        revision: numOr(lead.revision, 0),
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
    constructor(message, status, body, retryAfterMs = 0) {
      super(message);
      this.status = status;
      this.body = body;
      // A server-directed cooldown (Retry-After): manual retries must not bypass it.
      this.retryAfterMs = Number(retryAfterMs) || 0;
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
    // Every CRM call has a deadline (audit A12): a server that accepts the connection and
    // never answers would otherwise hold the sync lock and the outbox forever.
    const timeoutMs = Math.max(1, Number(globalThis.MTK_SYNC_TIMEOUT_MS ?? 30_000));
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        ...(controller ? { signal: controller.signal } : {}),
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-MTK-Capture-Version': String(crm.version || '0'),
          'X-MTK-Client-Family': 'collector',
          ...(body ? { 'Content-Type': 'application/json' } : {})
        },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
    } catch (error) {
      clearTimeout(timer);
      throw new SyncError(controller?.signal.aborted ? 'timeout' : (error?.message || 'network_error'), 0, null);
    }
    let parsed = null;
    try { parsed = await response.json(); } catch (_) { /* non-JSON error pages, or the deadline passed mid-body */ }
    clearTimeout(timer);
    if (controller?.signal.aborted && parsed == null) throw new SyncError('timeout', 0, null);
    if (!response.ok) {
      // Honor a server-directed cooldown (plan §9.3): seconds only; HTTP-dates are ignored
      // conservatively (the routine backoff still applies).
      const retryAfterRaw = String(response.headers?.get?.('Retry-After') ?? '');
      const retryAfterMs = /^\d+$/.test(retryAfterRaw) ? Number(retryAfterRaw) * 1000 : 0;
      throw new SyncError(parsed?.error || `http_${response.status}`, response.status, parsed, retryAfterMs);
    }
    return parsed;
  }

  async function testConnection(crm) {
    const parsed = await syncFetch(crm, '/api/capture', null);
    // `latestVersion` is the capture extension; `collectorVersion` is the collector
    // snapshot the CRM ships — never compare the collector against the wrong product's
    // version (lead-engine plan §9.1).
    return { ok: true, email: parsed.email || '', role: parsed.role || '', latestVersion: parsed.latestVersion || '', collectorVersion: parsed.collectorVersion || '', can: parsed.can || {} };
  }

  // Additive versioned envelope (lead-engine plan §9.1): old servers ignore it and keep
  // answering with batch totals; new servers answer with per-item receipts. `meta`
  // carries the collector's current config versions so the CRM can log provenance.
  async function sendBatch(crm, items, query = 'maps sync', meta = {}) {
    const sources = meta.sources || {};
    const parsed = await syncFetch(crm, '/api/capture', {
      mode: 'manual',
      kind: 'client',
      query,
      items,
      envelope: {
        schema_version: 2,
        client_family: 'collector',
        client_version: String(crm.version || '0'),
        receipts_requested: true,
        sources: {
          catalog_version: clip(sources.catalog_version, 80) || '',
          packs_version: clip(sources.packs_version, 80) || '',
          rules_version: clip(sources.rules_version, 80) || ''
        }
      }
    });
    const receipts = Array.isArray(parsed.receipts)
      ? parsed.receipts.filter((receipt) => receipt && receipt.client_ref)
      : null;
    return {
      ok: true,
      received: Number(parsed.received ?? items.length),
      inserted: Number(parsed.inserted ?? 0),
      duplicates: Number(parsed.duplicates ?? 0),
      skipped: Array.isArray(parsed.skipped) ? parsed.skipped.length : Number(parsed.skipped ?? 0),
      // The old CRM's per-row skipped identities: [{ url, reason }] — a batch it did not
      // fully store, with each skipped row's human-readable reason.
      skipped_rows: Array.isArray(parsed.skipped) ? parsed.skipped : [],
      // 'per_item' means every acknowledged item has a receipt; 'legacy' means the
      // server only acknowledged the batch as a whole.
      receipts,
      receipts_mode: receipts ? 'per_item' : 'legacy'
    };
  }

  // Exponential backoff: 5m, 10m, 20m … capped at 12h. A 429 doubles the next delay.
  function backoffMs(attempts, throttled = false) {
    const base = throttled ? 10 * 60_000 : 5 * 60_000;
    return Math.min(base * 2 ** Math.max(0, attempts - 1), 12 * 60 * 60_000);
  }

  MTK.Sync = Object.freeze({ SYNC_BATCH, MAX_ATTEMPTS, mapsItem, mapsUrl, normalizeBaseUrl, testConnection, sendBatch, backoffMs, SyncError });
})();
