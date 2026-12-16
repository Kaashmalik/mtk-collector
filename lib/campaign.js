'use strict';

/*
 * Local deterministic campaign intelligence (lead-engine plan §4/§5).
 *
 * This is reviewed-pack logic, not AI: the catalog snapshot (config/catalog.json)
 * and audience packs (config/packs.json) are generated from CRM inputs with
 * provenance, and suggestion is a pure function of them. It never invents
 * keywords, neighbourhoods, trials or claims; it never expands past the
 * user-approved cap; expired or stale approvals are refused instead of reused.
 */
(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const DEFAULT_MAX_QUERIES = 12;
  const HARD_MAX_QUERIES = 40;

  function fold(text) {
    const normalized = MTK.normText ? MTK.normText(text) : String(text ?? '').trim();
    return String(normalized).toLowerCase().replace(/\s+/g, ' ').trim();
  }

  function stableId(...parts) {
    const text = parts.join('\u{1F}');
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return `q_${hash.toString(36)}`;
  }

  function daysBetween(fromIso, now) {
    const from = Date.parse(fromIso);
    if (!Number.isFinite(from)) return Number.POSITIVE_INFINITY;
    return (now - from) / (24 * 3600_000);
  }

  /**
   * Suggest bounded, reviewed search queries for one offering and one city.
   * Pure and deterministic: the same inputs always produce the same queries,
   * in the same order, with the same stable ids.
   */
  function suggestSearches({
    catalog, packs, cities, offeringId, cityId,
    mode = 'balanced', maxQueries, now = Date.now()
  }) {
    const empty = { ok: false, queries: [], warnings: [], exclusions: [], qualifications: [] };
    if (!offeringId || !catalog) return { ...empty, reason: 'missing_offering' };
    const offering = (catalog.offerings || []).find((entry) => entry.id === offeringId);
    if (!offering) return { ...empty, reason: `unknown_offering: ${offeringId}` };
    const staleDays = Number(catalog.stale_after_days || 90);
    if (daysBetween(offering.reviewed_at, now) > staleDays) {
      return { ...empty, reason: `stale_offering: the ${offeringId} catalog entry was last reviewed ${offering.reviewed_at}; regenerate the snapshot before suggesting campaigns` };
    }
    const city = (cities || []).find((entry) => entry.id === cityId);
    if (!city) return { ...empty, reason: `unknown_city: ${cityId}` };

    const candidates = (packs || []).filter((pack) => pack.offering_id === offeringId);
    const expired = candidates.filter((pack) => pack.valid_until && Date.parse(pack.valid_until) <= now);
    const fresh = candidates.filter((pack) => !expired.includes(pack));
    const reviewed = fresh.filter((pack) => daysBetween(pack.reviewed_at, now) <= staleDays);
    const stale = fresh.filter((pack) => daysBetween(pack.reviewed_at, now) > staleDays);
    if (!reviewed.length) {
      if (expired.length) {
        return { ...empty, reason: `expired_approval: ${offeringId} audience pack(s) expired ${expired.map((pack) => pack.valid_until).join(', ')}; renew the review before collecting` };
      }
      if (stale.length) {
        return { ...empty, reason: `stale_pack: the ${offeringId} pack(s) were last reviewed ${stale.map((pack) => pack.reviewed_at).join(', ')}; refresh the review before suggesting campaigns` };
      }
      return { ...empty, reason: offering.unsupported_maps || `no_reviewed_pack: ${offeringId} has no reviewed audience pack yet` };
    }

    // Merge every reviewed pack for this offering (e.g. Tijarat's retail and food
    // lanes), preserving their own purpose rather than the caller's assumption.
    const warnings = [];
    const exclusions = [];
    const exclusionNotes = new Set();
    const qualifications = [];
    const keywords = [];
    const seenKeywords = new Set();
    const sources = [];
    for (const pack of reviewed) {
      (pack.sources || ['maps']).forEach((source) => { if (!sources.includes(source)) sources.push(source); });
      (pack.exclusions || []).forEach((entry) => { if (!exclusions.includes(entry)) exclusions.push(entry); });
      if (pack.exclusion_note) exclusionNotes.add(pack.exclusion_note);
      (pack.qualification || []).forEach((entry) => { if (!qualifications.includes(entry)) qualifications.push(entry); });
      if (pack.duplicate_note) warnings.push(pack.duplicate_note);
      const groups = mode === 'discover' ? [pack.primary]
        : mode === 'deep' ? [pack.primary, pack.related, pack.expansion]
          : [pack.primary, pack.related];
      const maxExpansion = Number(pack.max_expansion || HARD_MAX_QUERIES);
      let taken = 0;
      for (const group of groups) {
        for (const keyword of group || []) {
          if (taken >= maxExpansion) break;
          const folded = fold(keyword);
          if (!folded || seenKeywords.has(folded)) continue;
          seenKeywords.add(folded);
          keywords.push({ keyword: String(keyword).trim(), pack_id: pack.pack_id, pack_version: pack.pack_version, purpose: pack.purpose });
          taken += 1;
        }
      }
    }
    if (exclusionNotes.size) exclusions.push(...exclusionNotes);
    if (mode === 'deep' && !reviewed.some((pack) => Array.isArray(pack.expansion) && pack.expansion.length)) {
      warnings.push('No reviewed neighbourhood or synonym data exists yet, so deep mode did not add queries beyond primary and related categories.');
    }
    if (offering.markets?.length && !offering.markets.includes(city.country)) {
      warnings.push(`${offering.name} is reviewed for ${offering.markets.join(', ')}; ${city.name} is outside those markets. Confirm the offer applies before running.`);
    }

    const userCap = Number(maxQueries ?? DEFAULT_MAX_QUERIES);
    const cap = Math.max(1, Math.min(Number.isFinite(userCap) ? userCap : DEFAULT_MAX_QUERIES, HARD_MAX_QUERIES));
    const queries = [];
    const overlapWords = new Map();
    for (const source of sources) {
      for (const { keyword, pack_id, pack_version, purpose } of keywords) {
        if (queries.length >= cap) break;
        const folded = fold(keyword);
        const query_id = stableId(folded, city.id, source, String(pack_id));
        queries.push({
          query_id, keyword, location: city.name, city_id: city.id, source,
          pack_id, pack_version, offering_id: offering.id, purpose,
          reason: reviewed.find((pack) => pack.pack_id === pack_id)?.reason || ''
        });
        for (const word of folded.split(' ').filter((token) => token.length >= 4)) {
          if (!overlapWords.has(word)) overlapWords.set(word, new Set());
          overlapWords.get(word).add(keyword);
        }
      }
      if (queries.length >= cap) break;
    }
    const foldedOut = keywords.length * sources.length - queries.length;
    if (foldedOut > 0) warnings.push(`User cap of ${cap} reached: ${foldedOut} more reviewed queries were folded out. Raise the cap or edit keywords before confirming.`);
    for (const [word, set] of overlapWords) {
      if (set.size > 1) {
        warnings.push(`Possible overlap: ${[...set].join(' and ')} may return the same businesses (shared "${word}"); expect duplicates.`);
        break;
      }
    }

    return {
      ok: true, offering: { id: offering.id, name: offering.name, kind: offering.kind, status: offering.status,
        pricing_ref: offering.pricing_ref || '', claims_notes: offering.claims_notes || '' },
      queries, exclusions, qualifications, warnings
    };
  }

  MTK.suggestSearches = suggestSearches;
  MTK.CAMPAIGN_LIMITS = Object.freeze({ defaultMaxQueries: DEFAULT_MAX_QUERIES, hardMaxQueries: HARD_MAX_QUERIES });
})();
