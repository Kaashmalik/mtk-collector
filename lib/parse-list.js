'use strict';
(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const ALIASES = { name: ['name', 'business name', 'business', 'company'],
    category: ['category', 'industry'], address: ['address', 'street address'],
    city: ['city', 'town'], phone: ['phone', 'telephone', 'phone number', 'mobile'],
    email: ['email', 'e-mail'], website: ['website', 'url', 'web'] };
  function listSourceStatus(source, today = new Date().toISOString().slice(0, 10)) {
    if (!source) return 'unknown';
    if (source.status !== 'approved') return source.status || 'pending';
    const date = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || '') &&
      Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
    if (!date(source.review_due) || today > source.review_due) return 'expired';
    if (!date(source.approved_at) || source.approved_at > today || !source.approver ||
      !source.owner || !source.purpose || !source.license?.reference || !source.retention ||
      source.method !== 'manual_file_import' || !source.approved_fields?.includes('name') ||
      !source.scope?.domains?.length ||
      source.scope.domains.some((host) => !/^[\w.-]+\.[a-z]{2,}$/i.test(host) || MTK.isNeverVisitHost(host))) return 'invalid_approval';
    return 'approved';
  }
  function parseCsv(text) {
    const input = String(text || '').replace(/^\uFEFF/, '');
    const rows = [];
    let fields = [], field = '', quoted = false, closed = false, line = 1, rowLine = 1;
    const push = () => { fields.push(field); rows.push({ line: rowLine, fields }); fields = []; field = ''; closed = false; };
    for (let i = 0; i < input.length; i += 1) {
      const c = input[i];
      if (quoted) {
        if (c === '"') {
          if (input[i + 1] === '"') { field += '"'; i += 1; }
          else { quoted = false; closed = true; }
        } else { field += c; if (c === '\n') line += 1; }
      } else if (c === '"') {
        if (field || closed) throw new Error(`malformed_csv:${line}`);
        quoted = true;
      } else if (c === ',') { fields.push(field); field = ''; closed = false; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && input[i + 1] === '\n') i += 1;
        push(); line += 1; rowLine = line;
      } else {
        if (closed) throw new Error(`malformed_csv:${line}`);
        field += c;
      }
    }
    if (quoted) throw new Error('malformed_csv:unclosed_quote');
    if (field || fields.length || closed) push();
    return rows;
  }
  async function buildListPreview({ source, csvText, columns: override, findDuplicate = async () => null }) {
    const status = listSourceStatus(source);
    if (status !== 'approved') return { ok: false, reason: `source_${status}` };
    if (typeof csvText !== 'string' || csvText.length > 2_000_000) return { ok: false, reason: 'csv_size_limit' };
    let parsed;
    try { parsed = parseCsv(csvText); } catch (error) { return { ok: false, reason: error.message }; }
    if (!parsed.length) return { ok: false, reason: 'empty_csv' };
    const headers = parsed.shift().fields;
    if (parsed.length > Math.min(5000, source.limits?.max_rows_per_import || 5000)) return { ok: false, reason: 'too_many_rows' };
    const columns = {};
    for (const field of source.approved_fields) {
      const index = headers.findIndex((h) => ALIASES[field]?.includes(h.trim().toLowerCase().replace(/_/g, ' ')));
      if (index >= 0) columns[field] = index;
    }
    if (override) {
      for (const key of Object.keys(columns)) delete columns[key];
      for (const [field, index] of Object.entries(override)) {
        if (!source.approved_fields.includes(field) || !ALIASES[field] ||
          !Number.isInteger(index) || index < 0 || index >= headers.length) return { ok: false, reason: 'invalid_mapping' };
        columns[field] = index;
      }
    }
    if (columns.name == null) return { ok: false, reason: 'name_column_unmapped', headers };
    const rows = [], seen = new Set();
    for (const { fields, line } of parsed) {
      const lead = {};
      for (const [field, index] of Object.entries(columns)) {
        const value = (fields[index] || '').trim();
        if (value) lead[field] = value.slice(0, 2000);
      }
      const errors = [];
      if (fields.length !== headers.length) errors.push('column_count_mismatch');
      if (!lead.name) errors.push('missing_name');
      if (lead.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email)) errors.push('invalid_email');
      if (lead.phone) {
        const phone = MTK.parsePhone(lead.phone, source.default_cc || '');
        if (phone.e164) lead.phone_e164 = phone.e164;
        else errors.push('invalid_phone_or_missing_country');
      }
      if (lead.website) {
        try {
          const url = new URL(lead.website.includes(':') ? lead.website : `https://${lead.website}`);
          if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
            MTK.isNeverVisitHost(url.hostname) || !url.hostname.includes('.')) throw new Error();
          lead.website = url.href;
        } catch (_) { errors.push('invalid_website'); }
      }
      const identity = [lead.name, lead.address, lead.city, lead.phone_e164, lead.website, lead.email]
        .map((v) => MTK.normText(v || '')).join('|');
      lead.lead_key = `list:${await MTK.sha1(`${source.id}|${identity}`)}`;
      const duplicate = seen.has(lead.lead_key) ? { lead_key: lead.lead_key } : await findDuplicate(lead);
      seen.add(lead.lead_key);
      const now = new Date().toISOString();
      Object.assign(lead, { source_kind: 'approved_list', source_id: source.id, source_label: source.label,
        source_license: source.license.reference, source_conditions: source.license.conditions || '',
        source_purpose: source.purpose, source_retention: source.retention, source_scope: source.scope,
        imported_at: now, import_row: line, freshness: 'unverified', needs_review: true,
        country_code: source.default_cc || '', field_sources: Object.fromEntries(Object.keys(columns)
          .filter((key) => lead[key]).map((key) => [key, { v: lead[key], src: 'approved_list', url: source.license.reference, at: now, conf: 0.5 }])) });
      rows.push({ ...lead, line, lead, errors, duplicate });
    }
    return { ok: true, columns, headers, rows, summary: { rows: rows.length,
      valid: rows.filter((r) => !r.errors.length).length, duplicates: rows.filter((r) => r.duplicate).length },
      errors: rows.flatMap((r) => r.errors.map((reason) => ({ line: r.line, reason }))) };
  }
  MTK.listSourceStatus = listSourceStatus;
  MTK.buildListPreview = buildListPreview;
})();
