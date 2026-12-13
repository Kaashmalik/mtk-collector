'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  function domain(value) {
    try { return new URL(value).hostname.toLowerCase().replace(/^www\./, ''); } catch (_) { return ''; }
  }
  async function leadKey(lead) {
    if (lead.place_id) return `pid:${lead.place_id}`;
    if (lead.cid) return `cid:${lead.cid}`;
    return `h:${await MTK.sha1(`${MTK.normText(lead.name)}|${MTK.normText(lead.address)}`)}`;
  }
  function similarity(left, right) {
    const a = MTK.normText(left);
    const b = MTK.normText(right);
    if (a === b) return 1;
    if (!a || !b) return 0;
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let row = 1; row <= a.length; row += 1) {
      const current = [row];
      for (let column = 1; column <= b.length; column += 1) {
        current[column] = Math.min(current[column - 1] + 1, previous[column] + 1, previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1));
      }
      previous = current;
    }
    return 1 - previous[b.length] / Math.max(a.length, b.length);
  }
  function distanceMeters(a, b) {
    if (![a.lat, a.lon, b.lat, b.lon].every((value) => Number.isFinite(Number(value)))) return Infinity;
    const rad = (value) => Number(value) * Math.PI / 180;
    const latitude = rad(Number(b.lat) - Number(a.lat));
    const longitude = rad(Number(b.lon) - Number(a.lon));
    const x = Math.sin(latitude / 2) ** 2 + Math.cos(rad(Number(a.lat))) * Math.cos(rad(Number(b.lat))) * Math.sin(longitude / 2) ** 2;
    return 6_371_000 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }
  function findDuplicate(lead, candidates) {
    const websiteDomain = domain(lead.website);
    return candidates.find((candidate) => lead.place_id && candidate.place_id === lead.place_id)
      || candidates.find((candidate) => lead.cid && candidate.cid === lead.cid)
      || candidates.find((candidate) => lead.phone_e164 && candidate.phone_e164 === lead.phone_e164)
      || candidates.find((candidate) => websiteDomain && domain(candidate.website) === websiteDomain)
      || candidates.find((candidate) => similarity(lead.name, candidate.name) >= 0.88 && distanceMeters(lead, candidate) <= 75)
      || null;
  }
  function mergeLead(oldLead, incoming) {
    const output = { ...oldLead };
    for (const [key, value] of Object.entries(incoming)) {
      if (value === '' || value == null || (Array.isArray(value) && !value.length)) continue;
      const previous = output[key];
      if (previous == null || previous === '') { output[key] = value; continue; }
      const oldSource = oldLead.field_sources?.[key] || {};
      const newSource = incoming.field_sources?.[key] || {};
      if (oldSource.conf != null || newSource.conf != null) {
        const oldConfidence = Number(oldSource.conf || 0);
        const newConfidence = Number(newSource.conf || 0);
        const oldAt = Date.parse(oldSource.at || oldLead.last_seen || 0) || 0;
        const newAt = Date.parse(newSource.at || incoming.last_seen || 0) || 0;
        if (newConfidence >= oldConfidence && newAt >= oldAt) output[key] = value;
      } else if (incoming.last_seen && (!oldLead.last_seen || incoming.last_seen >= oldLead.last_seen)) output[key] = value;
    }
    output.lead_key = oldLead.lead_key || incoming.lead_key;
    output.first_seen = oldLead.first_seen || incoming.first_seen;
    output.last_seen = [oldLead.last_seen, incoming.last_seen].filter(Boolean).sort().at(-1) || oldLead.last_seen;
    output.field_sources = { ...(oldLead.field_sources || {}), ...(incoming.field_sources || {}) };
    return output;
  }
  MTK.domainOf = domain;
  MTK.leadKey = leadKey;
  MTK.findDuplicate = findDuplicate;
  MTK.mergeLead = mergeLead;
})();
