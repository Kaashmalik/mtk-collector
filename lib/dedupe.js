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
    const compatible = candidates.filter((candidate) => !identityConflict(lead, candidate));
    return compatible.find((candidate) => lead.place_id && candidate.place_id === lead.place_id)
      || compatible.find((candidate) => lead.cid && candidate.cid === lead.cid)
      || compatible.find((candidate) => lead.phone_e164 && candidate.phone_e164 === lead.phone_e164 && sameBranch(lead, candidate))
      || compatible.find((candidate) => websiteDomain && domain(candidate.website) === websiteDomain && sameBranch(lead, candidate))
      || compatible.find((candidate) => similarity(lead.name, candidate.name) >= 0.88 && distanceMeters(lead, candidate) <= 75)
      || null;
  }
  // A shared phone or domain is a secondary signal (plan §8.1): it only joins two records
  // when the name matches and the location is compatible. Chains share switchboards and
  // websites across branches, and without location evidence the pair stays separate
  // (a relationship candidate for review) instead of silently merging two branches.
  function sameBranch(a, b) {
    if (similarity(a.name, b.name) < 0.8) return false;
    const distance = distanceMeters(a, b);
    if (Number.isFinite(distance)) return distance <= 150;
    const left = MTK.normText(a.address);
    const right = MTK.normText(b.address);
    if (left && right) return similarity(left, right) >= 0.85;
    return false;
  }
  // Shared switchboards/domains are common across branches, not proof of identity.
  function identityConflict(a, b) {
    return Boolean((a.place_id && b.place_id && String(a.place_id) !== String(b.place_id))
      || (a.cid && b.cid && String(a.cid) !== String(b.cid)));
  }
  function mergeLead(oldLead, incoming) {
    const output = { ...oldLead };
    const sources = { ...(oldLead.field_sources || {}) };
    for (const [key, value] of Object.entries(incoming)) {
      if (key === 'field_sources') continue;
      if (value === '' || value == null || (Array.isArray(value) && !value.length)) continue;
      const previous = output[key];
      const oldSource = oldLead.field_sources?.[key] || {};
      const newSource = incoming.field_sources?.[key] || {};
      let incomingWins = previous == null || previous === '';
      if (!incomingWins && (oldSource.conf != null || newSource.conf != null)) {
        const oldConfidence = Number(oldSource.conf || 0);
        const newConfidence = Number(newSource.conf || 0);
        const oldAt = Date.parse(oldSource.at || oldLead.last_seen || 0) || 0;
        const newAt = Date.parse(newSource.at || incoming.last_seen || 0) || 0;
        incomingWins = newConfidence >= oldConfidence && newAt >= oldAt;
      } else if (!incomingWins) incomingWins = Boolean(incoming.last_seen && (!oldLead.last_seen || incoming.last_seen >= oldLead.last_seen));
      if (!incomingWins) continue;
      output[key] = value;
      // Only the winning value's evidence moves; evidence-only entries are ignored.
      if (incoming.field_sources?.[key]) sources[key] = { ...newSource, v: value };
      else if (JSON.stringify(previous) !== JSON.stringify(value)) delete sources[key];
    }
    output.lead_key = oldLead.lead_key || incoming.lead_key;
    output.first_seen = oldLead.first_seen || incoming.first_seen;
    output.last_seen = [oldLead.last_seen, incoming.last_seen].filter(Boolean).sort().at(-1) || oldLead.last_seen;
    output.field_sources = sources;
    return output;
  }
  MTK.domainOf = domain;
  MTK.leadKey = leadKey;
  MTK.findDuplicate = findDuplicate;
  MTK.identityConflict = identityConflict;
  MTK.sameBranch = sameBranch;
  MTK.mergeLead = mergeLead;
})();
