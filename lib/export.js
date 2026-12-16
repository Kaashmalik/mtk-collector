'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const CSV_HEADERS = Object.freeze([
    'lead_id', 'icp', 'name', 'business_type', 'category', 'area', 'area_section', 'area_cluster', 'area_tier',
    'address', 'city', 'region', 'country', 'lat', 'lon', 'phone', 'phone_e164', 'whatsapp_link', 'email', 'website',
    'instagram_url', 'facebook_url', 'services', 'has_website', 'has_online_booking', 'booking_provider', 'uses_blusha',
    'uses_competitor', 'description_short', 'review_quotes', 'google_rating', 'google_review_count',
    'five_star_review_count', 'latest_review_date', 'review_activity', 'growth_score', 'growth_level', 'lead_score',
    'lead_tier', 'priority', 'recommended_pitch', 'place_id', 'google_maps_url', 'source_link', 'first_seen', 'last_seen',
    'enrichment_status', 'last_contacted', 'next_followup'
  ]);
  function csvCell(value) {
    let text = value == null ? '' : Array.isArray(value) ? value.join('; ') : String(value);
    // Eclair's formula guard: a cell a spreadsheet would read as a formula (leading = or
    // @) gets a leading apostrophe. Only those two are guarded — E.164 phones legitimately
    // start with + and must stay machine-readable for the CRM import.
    if (/^[=@]/.test(text)) text = `'${text}`;
    // Full quoting (Eclair parity): every cell is quoted, quotes doubled inside.
    return `"${text.replace(/"/g, '""')}"`;
  }
  function validEmail(value) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim()); }
  function validPhone(value) { return /^\+[1-9]\d{6,14}$/.test(String(value || '').trim()); }
  function dncMatch(lead, entries = []) {
    const probes = new Set([MTK.normText(lead.name), MTK.normText(lead.email), MTK.normText(lead.phone_e164), MTK.normText(lead.phone)]);
    const phoneDigits = String(lead.phone_e164 || lead.phone || '').replace(/\D/g, '');
    if (phoneDigits) probes.add(phoneDigits);
    return entries.some((entry) => {
      const value = typeof entry === 'string' ? entry : entry?.value || entry?.email || entry?.phone || entry?.name || '';
      const normalized = MTK.normText(value);
      const digits = String(value).replace(/\D/g, '');
      return probes.has(normalized) || Boolean(digits && phoneDigits && digits === phoneDigits);
    });
  }
  function eligibleForExport(lead, dnc = [], { includeUnverified = false } = {}) {
    const contactable = validPhone(lead.phone_e164) || validEmail(lead.email) || (lead.email_list || []).some(validEmail);
    const notClosed = lead.closed !== 'yes' && !/closed/i.test(lead.business_status || '');
    const fresh = ['fresh', 'recent'].includes(lead.freshness) || (includeUnverified && lead.freshness === 'unverified');
    return Boolean(lead.name && (lead.country_code || lead.country) && contactable && notClosed && fresh && ['A', 'B'].includes(lead.lead_tier) && !dncMatch(lead, dnc));
  }
  function exportReasons(lead, dnc = [], { selected = false, includeUnverified = false } = {}) {
    if (dncMatch(lead, dnc)) return ['do_not_contact'];
    if (selected) return [];
    const reasons = [];
    if (!lead.name) reasons.push('missing_name');
    if (!(lead.country_code || lead.country)) reasons.push('missing_country');
    if (!(validPhone(lead.phone_e164) || validEmail(lead.email) || (lead.email_list || []).some(validEmail))) reasons.push('no_usable_contact');
    if (lead.closed === 'yes' || /closed/i.test(lead.business_status || '')) reasons.push('closed');
    if (!(['fresh', 'recent'].includes(lead.freshness) || (includeUnverified && lead.freshness === 'unverified'))) reasons.push('unverified_or_stale');
    if (!['A', 'B'].includes(lead.lead_tier)) reasons.push('tier_gate');
    return reasons;
  }
  MTK.exportReasons = exportReasons;
  function toCsv(leads, { doNotContact = [], industries = [], scoringConfig = MTK.SCORE_DEFAULTS, includeUnverified = false, selectedKeys = null } = {}) {
    const output = [CSV_HEADERS.join(',')];
    for (const raw of leads) {
      const lead = MTK.scoreLead(raw, industries, scoringConfig);
      if (selectedKeys) {
        // "Export selected" honors the human's explicit choice: tier and freshness gates
        // are waived, but the do-not-contact list is compliance and is never bypassed.
        if (!selectedKeys.has(lead.lead_key || lead.lead_id)) continue;
        if (dncMatch(lead, doNotContact)) continue;
      } else if (!eligibleForExport(lead, doNotContact, { includeUnverified })) continue;
      const row = {
        lead_id: lead.lead_key || lead.lead_id,
        icp: lead.icp || 'mtkcodex',
        name: lead.name,
        business_type: lead.business_type,
        category: lead.category,
        area: lead.area || lead.city,
        area_section: lead.area_section,
        area_cluster: lead.area_cluster,
        area_tier: lead.area_tier,
        address: lead.address,
        city: lead.city,
        region: lead.region,
        country: lead.country || lead.country_code,
        lat: lead.lat,
        lon: lead.lon,
        phone: lead.phone,
        phone_e164: lead.phone_e164,
        whatsapp_link: lead.whatsapp_link,
        email: lead.email || lead.email_list?.[0],
        website: lead.website,
        instagram_url: lead.social_links?.instagram || lead.instagram_url,
        facebook_url: lead.social_links?.facebook || lead.facebook_url,
        services: lead.services,
        has_website: lead.has_website,
        has_online_booking: lead.has_online_booking,
        booking_provider: lead.booking_provider,
        uses_blusha: '',
        uses_competitor: '',
        description_short: lead.description_short,
        review_quotes: '',
        google_rating: lead.rating ?? lead.google_rating,
        google_review_count: lead.review_count ?? lead.google_review_count,
        five_star_review_count: '',
        latest_review_date: lead.latest_review_date,
        review_activity: '',
        growth_score: lead.growth_score,
        growth_level: lead.growth_level,
        lead_score: lead.lead_score,
        lead_tier: lead.lead_tier,
        priority: lead.priority,
        recommended_pitch: lead.recommended_pitch,
        place_id: lead.place_id,
        google_maps_url: lead.google_maps_url || (lead.place_id ? `https://www.google.com/maps/search/?q=${encodeURIComponent(lead.place_id)}` : ''),
        source_link: lead.source_link,
        first_seen: lead.first_seen,
        last_seen: lead.last_seen,
        enrichment_status: (lead.enrichment_status || Object.entries(lead.stages || {}).filter(([key, value]) => key !== 'cards' && value === 'done').map(([key]) => key).join(';')) + (lead.freshness === 'unverified' ? ';unverified_card' : ''),
        last_contacted: lead.last_contacted,
        next_followup: lead.next_followup
      };
      output.push(CSV_HEADERS.map((header) => csvCell(row[header])).join(','));
    }
    // UTF-8 BOM so Excel/Sheets read Urdu and Arabic names correctly; CRLF per RFC 4180.
    return `\uFEFF${output.join('\r\n')}\r\n`;
  }
  // Allowlist portable settings: newly added credentials must not silently become exports.
  function secretFreeSettings(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return {};
    const output = {};
    for (const key of ['websiteEnrichment', 'includeSponsored']) {
      if (typeof settings[key] === 'boolean') output[key] = settings[key];
    }
    if (typeof settings.collectedFromCountry === 'string') output.collectedFromCountry = settings.collectedFromCountry;
    if (Array.isArray(settings.doNotContact)) {
      output.doNotContact = settings.doNotContact.map((entry) => {
        if (typeof entry === 'string') return entry;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
        const value = Object.fromEntries(['value', 'email', 'phone', 'name']
          .filter((key) => typeof entry[key] === 'string').map((key) => [key, entry[key]]));
        return Object.keys(value).length ? value : null;
      }).filter((entry) => entry != null).slice(0, 50_000);
    }
    if (settings.activeHours && typeof settings.activeHours === 'object') {
      output.activeHours = {};
      for (const key of ['enabled', 'start', 'end']) {
        const value = settings.activeHours[key];
        if (typeof value === (key === 'enabled' ? 'boolean' : 'string')) output.activeHours[key] = value;
      }
    }
    if (typeof settings.crm?.baseUrl === 'string') {
      try {
        const url = new URL(settings.crm.baseUrl);
        if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) {
          // Origin only: paths, query strings and fragments may contain credentials.
          output.crm = { baseUrl: url.origin };
        }
      } catch (_) { /* malformed connection addresses are not portable settings */ }
    }
    return output;
  }
  function redactBackupToken(data, settings) {
    const token = typeof settings?.crm?.token === 'string' ? settings.crm.token : '';
    if (!token) return data;
    // Connection failures may have echoed the token into an event/error string.
    const redact = (value) => {
      if (typeof value === 'string') return value.split(token).join('[REDACTED]');
      if (Array.isArray(value)) return value.map(redact);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item)]));
      return value;
    };
    return redact(data);
  }
  function createBackup(data) {
    return redactBackupToken({ ...data, schema_version: 1, created_at: new Date().toISOString(),
      settings: secretFreeSettings(data?.settings) }, data?.settings);
  }
  function parseBackup(value) {
    const data = typeof value === 'string' ? JSON.parse(value) : value;
    if (!data || data.schema_version !== 1 || !Array.isArray(data.leads) || !Array.isArray(data.jobs)) throw new Error('Invalid MTK Collector backup');
    for (const key of ['checkpoints', 'events', 'seen']) if (data[key] != null && !Array.isArray(data[key])) throw new Error(`Invalid backup ${key}`);
    // Validate all primary keys before any destructive restore transaction is opened.
    for (const [name, key] of [['leads', 'lead_key'], ['jobs', 'job_key'], ['checkpoints', 'job_key'], ['seen', 'place_id'], ['events', 'id']]) {
      const seen = new Set();
      for (const row of data[name] || []) {
        const id = row?.[key];
        if (!row || typeof row !== 'object' || Array.isArray(row)
          || (name === 'events' ? !Number.isSafeInteger(id) || id < 1 : typeof id !== 'string' || !id.trim())
          || seen.has(id)) throw new Error(`Invalid backup ${name}`);
        seen.add(id);
      }
    }
    return redactBackupToken({ ...data, settings: secretFreeSettings(data.settings) }, data.settings);
  }
  MTK.CSV_HEADERS = CSV_HEADERS;
  MTK.validEmail = validEmail;
  MTK.validPhone = validPhone;
  MTK.dncMatch = dncMatch;
  MTK.eligibleForExport = eligibleForExport;
  MTK.toCsv = toCsv;
  MTK.createBackup = createBackup;
  MTK.parseBackup = parseBackup;
  MTK.secretFreeSettings = secretFreeSettings;
})();
