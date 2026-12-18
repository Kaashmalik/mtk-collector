'use strict';

const $id = (id) => document.getElementById(id);
const state = {
  leads: [], dnc: [], filtered: [], outbox: new Map(), page: 1, pageSize: 100,
  selected: new Set(), sort: { key: 'lead_score', dir: -1 },
  nextCursor: null, cursors: [null], total: 0, revision: null, partial: false, requestSequence: 0,
  events: [], challengeLog: [], guard: {}, counts: {}, running: false, quiet: false,
  drawerLead: null, options: { countries: new Set(), cities: new Set(), categories: new Set() }
};

async function request(type, details = {}) { return chrome.runtime.sendMessage({ type, ...details }); }
const esc = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const dateText = (value) => value ? new Date(value).toLocaleString() : '—';
function dncHit(lead) {
  try { return Boolean(globalThis.MTK?.dncMatch?.(lead, state.dnc)); } catch (_) { return false; }
}

// --- data loading ---------------------------------------------------------------
async function loadState() {
  const snapshot = await request('GET_STATE');
  if (!snapshot?.ok) return;
  state.running = snapshot.running === true;
  state.quiet = snapshot.quiet === true;
  state.counts = snapshot.counts || {};
  state.guard = snapshot.guard || {};
  state.events = snapshot.events || [];
  state.challengeLog = snapshot.challengeLog || [];
  state.outboxSent = snapshot.outbox?.sent ?? 0;
  state.outboxPending = (snapshot.outbox?.pending ?? 0) + (snapshot.outbox?.auth_error ?? 0);
  state.outboxFailed = snapshot.outbox?.failed ?? 0;
  state.outboxRejected = snapshot.outbox?.rejected ?? 0;
  state.crmReviewUrl = '';
  try {
    const base = new URL(snapshot.settings?.crm?.baseUrl || '');
    if (!base.username && !base.password && (base.protocol === 'https:' ||
      (base.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(base.hostname))))
      state.crmReviewUrl = new URL('/admin/raw-leads', base).href;
  } catch (_) { /* no configured, safe CRM destination */ }
  $id('campaign-list').textContent = (snapshot.jobs || []).map((job) =>
    `${job.keyword} · ${job.city} · ${job.source || 'Maps'} · ${job.status} · ${job.collected}/${job.target} · ${job.last_error || ''}`).join('\n') || 'No campaigns queued.';
  $id('enrichment-summary').textContent = JSON.stringify(snapshot.enrichment || {}, null, 2);
  $id('delivery-summary').textContent = JSON.stringify(snapshot.outbox || {}, null, 2);
  if (state.revision != null && snapshot.dashboardRevision !== state.revision) void loadLeads(true);
  const status = $id('status');
  status.textContent = state.running ? (state.quiet ? 'Paused — outside collection hours' : 'Running') : 'Ready';
  status.className = `status ${state.running ? (state.quiet ? 'paused' : 'running') : 'idle'}`;
  $id('counts-line').textContent = `${state.counts.leads ?? 0} leads · ${state.counts.phones ?? 0} phones · ${state.counts.queued ?? 0} queued`;
  renderTiles();
  if ($id('view-activity').hidden === false) renderActivity();
}

async function loadLeads(reset = false) {
  if (reset) { state.page = 1; state.cursors = [null]; state.nextCursor = null; }
  const sequence = ++state.requestSequence;
  $id('page-prev').disabled = true;
  $id('page-next').disabled = true;
  const response = await request('LIST_LEADS', { filters: readFilters(), sort: state.sort, cursor: state.cursors[state.page - 1] });
  if (sequence !== state.requestSequence) return; // an older filter response cannot replace a newer page
  if (!response?.ok) {
    if (/cursor/.test(response?.error || '') && !reset) {
      $id('table-status').textContent = 'Data changed while paging. Returned to the first page.';
      return loadLeads(true);
    }
    $id('table-status').textContent = `Could not load page: ${response?.error || 'unavailable'}`;
    return;
  }
  state.leads = response.leads || [];
  state.filtered = state.leads;
  state.nextCursor = response.nextCursor;
  state.total = response.total;
  state.revision = response.revision;
  state.partial = response.partial;
  state.dnc = response.doNotContact || [];
  state.outbox = new Map((response.outbox || []).map((entry) => [entry.lead_key, entry]));
  rebuildOptions();
  renderTable(); renderCharts(); renderTiles();
  if (response.partial) $id('table-status').textContent = 'Partial scan: this bounded segment has few or no matches. Next continues the search.';
}

function rebuildOptions() {
  const fills = [
    [$id('f-country'), state.options.countries, (lead) => lead.country_code || lead.country || ''],
    [$id('f-city'), state.options.cities, (lead) => lead.city || ''],
    [$id('f-category'), state.options.categories, (lead) => lead.category || '']
  ];
  for (const [select, seen, pick] of fills) {
    for (const lead of state.leads) { const value = pick(lead); if (value) seen.add(value); }
    const list = $id(`${select.id}-values`);
    list.replaceChildren(...[...seen].sort().slice(0, 300).map((value) => new Option(value, value)));
  }
}

// --- filtering and sorting --------------------------------------------------------
function readFilters() {
  const filters = {};
  for (const key of ['search', 'country', 'city', 'tier', 'freshness', 'category', 'source',
    'delivery', 'offering', 'purpose', 'campaign', 'ageDays']) filters[key] = $id(`f-${key}`).value.trim();
  for (const key of ['phone', 'website', 'review']) filters[key] = $id(`f-${key}`).checked;
  filters.hideDnc = $id('f-dnc').checked;
  return filters;
}
function applyFilters() {
  state.selected.clear();
  $id('table-status').textContent = '';
  void loadLeads(true);
}

function sortFiltered() {
  const { key, dir } = state.sort;
  for (const th of document.querySelectorAll('th[data-sort]')) {
    th.removeAttribute('data-sorted');
    if (th.dataset.sort === key) th.setAttribute('data-sorted', dir === 1 ? 'asc' : 'desc');
    th.setAttribute('aria-sort', th.dataset.sort === key ? (dir === 1 ? 'ascending' : 'descending') : 'none');
  }
}

// --- tiles ------------------------------------------------------------------------
function renderTiles() {
  const now = Date.now();
  const hourAgo = now - 60 * 60_000;
  const leads = state.leads;
  const leadsHour = leads.filter((lead) => (Date.parse(lead.last_seen || '') || 0) >= hourAgo).length;
  const panels = leads.filter((lead) => lead.stages?.panel === 'done').length;
  const enriched = leads.filter((lead) => lead.stages?.website === 'done').length;
  const withSite = leads.filter((lead) => lead.has_website === 'yes' || lead.website).length;
  const cooldown = Number(state.guard.cooldownUntil || 0);
  const cooldownLeft = cooldown > now ? Math.ceil((cooldown - now) / 60_000) : 0;
  const fallbacks = state.events.filter((event) => event.type === 'selector_fallback').length;
  const blocks = Number(state.guard.blocksToday || 0);
  const tiles = [
    { label: 'Leads', value: state.counts.leads ?? 0, cls: '' },
    { label: 'With phone', value: state.counts.phones ?? 0, cls: 'good' },
    { label: 'Page: seen last hour', value: leadsHour, cls: leadsHour > 0 ? 'good' : '' },
    { label: 'Page: verified panels', value: panels, cls: '' },
    { label: 'Page: enriched sites', html: `${enriched} <span class="muted">/ ${withSite} sites</span>`, cls: '' },
    { label: 'CRM synced', value: state.outboxSent ?? 0, cls: (state.outboxPending || state.outboxFailed) ? 'warn' : 'good' },
    { label: 'CRM rejected — review', value: state.outboxRejected ?? 0, cls: state.outboxRejected ? 'bad' : '' },
    { label: 'Blocks today', value: blocks, cls: blocks > 0 ? 'bad' : 'good' },
    { label: 'Cooldown', value: cooldownLeft ? `${cooldownLeft}m` : '—', cls: cooldownLeft ? 'warn' : '' },
    { label: 'Selector fallbacks', value: fallbacks, cls: fallbacks > 0 ? 'warn' : 'good' }
  ];
  $id('tiles').replaceChildren(...tiles.map((tile) => {
    const node = document.createElement('div');
    node.className = `tile ${tile.cls || ''}`;
    const num = document.createElement('div');
    num.className = 'num';
    num.innerHTML = tile.html ?? esc(tile.value);
    const label = document.createElement('div');
    label.className = 'label';
    label.textContent = tile.label;
    node.append(num, label);
    return node;
  }));
}

// --- table ------------------------------------------------------------------------
function renderTable() {
  const start = (state.page - 1) * state.pageSize;
  const pageRows = state.leads;
  const tbody = $id('rows');
  tbody.replaceChildren(...pageRows.map((lead) => {
    const tr = document.createElement('tr');
    tr.dataset.key = lead.lead_key;
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.setAttribute('aria-label', `Select ${lead.name || 'lead'}`);
    check.checked = state.selected.has(lead.lead_key);
    check.addEventListener('click', (event) => {
      event.stopPropagation();
      if (check.checked) state.selected.add(lead.lead_key); else state.selected.delete(lead.lead_key);
      updateSelectionUi();
    });
    const cells = [
      `<td class="check"></td>`,
      `<td><button class="open-evidence" type="button">${esc(lead.name || '—')}</button>${lead.needs_review ? ' <span class="chip warn">needs review</span>' : ''}${lead.freshness === 'unverified' ? ' <span class="chip warn">unverified</span>' : ''}${syncChip(lead)}</td>`,
      `<td>${esc(lead.city || '—')}</td>`,
      `<td>${esc(lead.category || '—')}</td>`,
      `<td>${esc(lead.lead_score ?? '—')}</td>`,
      `<td><span class="tier ${esc(lead.lead_tier || '')}">${esc(lead.lead_tier || '—')}</span></td>`,
      `<td>${esc(lead.phone_e164 || lead.phone || '—')}</td>`,
      `<td>${esc(lead.review_count ?? '—')}</td>`,
      `<td>${esc(dateText(lead.last_seen))}</td>`,
      `<td></td>`
    ];
    tr.innerHTML = cells.join('');
    tr.querySelector('.check').append(check);
    const del = document.createElement('button');
    del.className = 'rowdel';
    del.type = 'button';
    del.innerHTML = '<svg class="icon" aria-hidden="true"><use href="icons/ui.svg#close"></use></svg>';
    del.setAttribute('aria-label', `Delete ${lead.name || 'lead'}`);
    del.title = 'Delete this lead';
    del.addEventListener('click', (event) => { event.stopPropagation(); void deleteLead(lead.lead_key); });
    tr.lastElementChild.append(del);
    tr.addEventListener('click', () => renderDrawer(lead));
    tr.querySelector('.open-evidence').addEventListener('click', (event) => { event.stopPropagation(); renderDrawer(lead); });
    return tr;
  }));
  $id('table-info').textContent = `${state.total} total stored · ${pageRows.length} matches in this segment · ${state.selected.size} selected across pages`;
  $id('page-info').textContent = `Segment ${state.page} · ${pageRows.length} rows${state.partial ? ' (partial scan)' : ''}`;
  $id('page-prev').disabled = state.page <= 1;
  $id('page-next').disabled = !state.nextCursor;
  updateSelectionUi();
}

function updateSelectionUi() {
  const button = $id('export-selected');
  button.disabled = state.selected.size === 0;
  button.textContent = `Export selected (${state.selected.size})`;
  const crm = $id('send-crm');
  crm.disabled = state.selected.size === 0;
  crm.textContent = state.selected.size ? `Send ${state.selected.size} selected to CRM` : 'Send selected to CRM';
  crm.title = state.selected.size ? 'Shows what will be sent before anything goes' : 'Tick rows first';
  $id('check-all').checked = state.filtered.length > 0 && state.filtered.every((lead) => state.selected.has(lead.lead_key));
}
// CRM sync badge from the outbox entry (payload-free) — one chip state per status.
function syncChip(lead) {
  const entry = state.outbox.get(lead.lead_key);
  if (!entry) return '';
  if (entry.status === 'sent') return ' <span class="chip">synced</span>';
  if (entry.status === 'auth_error') return ' <span class="chip warn" title="The CRM rejected the capture token">token</span>';
  if (entry.status === 'failed') return ` <span class="chip warn" title="${esc(entry.last_error || 'sync failed, retrying with backoff')}">sync retry</span>`;
  if (entry.status === 'rejected') return ` <span class="chip warn" title="${esc(entry.last_error || 'CRM rejected')}">rejected — review</span>`;
  return ' <span class="chip warn">CRM queued</span>';
}

// --- charts ------------------------------------------------------------------------
function svg(tag, attrs = {}, text = '') {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text) node.textContent = text;
  return node;
}
function barChartDay(container) {
  if (!state.leads.length) { emptyChart(container); return; }
  const days = new Map();
  for (let offset = 13; offset >= 0; offset -= 1) {
    const day = new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    days.set(day, 0);
  }
  for (const lead of state.leads) {
    const day = (lead.last_seen || '').slice(0, 10);
    if (days.has(day)) days.set(day, days.get(day) + 1);
  }
  const entries = [...days.entries()];
  const max = Math.max(1, ...entries.map(([, count]) => count));
  container.replaceChildren(svg('svg', { viewBox: '0 0 420 130', preserveAspectRatio: 'none' }));
  const chart = container.firstChild;
  const width = 420 / entries.length;
  entries.forEach(([day, count], index) => {
    const height = (count / max) * 100;
    chart.append(svg('rect', {
      x: index * width + 4, y: 108 - height, width: width - 8, height,
      fill: 'currentColor', opacity: count ? 0.85 : 0.15, rx: 2
    }));
    if (count) chart.append(svg('text', { x: index * width + width / 2, y: 102 - height, 'text-anchor': 'middle', 'font-size': 10, fill: 'currentColor' }, String(count)));
    chart.append(svg('text', { x: index * width + width / 2, y: 122, 'text-anchor': 'middle', 'font-size': 8.5, fill: 'currentColor' }, day.slice(8)));
  });
}
function hbarChart(container, entries, colorFor = () => 'currentColor') {
  container.replaceChildren(svg('svg', { viewBox: `0 0 420 ${Math.max(60, entries.length * 18 + 8)}` }));
  const chart = container.firstChild;
  const max = Math.max(1, ...entries.map(([, count]) => count));
  entries.forEach(([label, count], index) => {
    const y = index * 18 + 4;
    chart.append(svg('rect', { x: 0, y, width: 300 * (count / max), height: 14, fill: colorFor(label, index), rx: 3, opacity: 0.8 }));
    chart.append(svg('text', { x: 308, y: y + 11, 'font-size': 10.5, fill: 'currentColor' }, String(count)));
    chart.append(svg('text', { x: 2, y: y + 11, 'font-size': 10.5, fill: 'currentColor' }, label.length > 28 ? `${label.slice(0, 27)}…` : label));
  });
}
function renderCharts() {
  barChartDay($id('chart-leads-day'));
  if (!state.leads.length) { emptyChart($id('chart-tiers')); emptyChart($id('chart-industries')); return; }
  const tiers = ['A', 'B', 'C'];
  const tierEntries = [...tiers.map((tier) => [tier, state.leads.filter((lead) => lead.lead_tier === tier).length]), ['—', state.leads.filter((lead) => !lead.lead_tier).length]].filter(([, count]) => count > 0);
  hbarChart($id('chart-tiers'), tierEntries.length ? tierEntries : [['no leads yet', 0]], (tier) => tier === 'A' ? 'var(--green)' : tier === 'C' ? 'var(--amber)' : 'var(--accent)');
  const byCategory = new Map();
  for (const lead of state.leads) { const key = lead.category || 'Uncategorized'; byCategory.set(key, (byCategory.get(key) || 0) + 1); }
  const topCategories = [...byCategory.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  hbarChart($id('chart-industries'), topCategories.length ? topCategories : [['no leads yet', 0]]);
}
function emptyChart(container) {
  const message = document.createElement('p');
  message.className = 'chart-empty';
  message.textContent = 'No leads on this page yet. Add a collection job to get started.';
  container.replaceChildren(message);
}

// --- drawer ------------------------------------------------------------------------
const DRAWER_FIELDS = [
  ['name', 'Name'], ['category', 'Category'], ['phone_e164', 'Phone (E.164)'], ['phone', 'Phone (raw)'],
  ['whatsapp_link', 'WhatsApp'], ['email', 'Email'], ['website', 'Website'], ['address', 'Address'],
  ['city', 'City'], ['region', 'Region'], ['country', 'Country'], ['lat', 'Lat'], ['lon', 'Lon'],
  ['rating', 'Rating'], ['review_count', 'Reviews'], ['lead_score', 'Score'], ['lead_tier', 'Tier'],
  ['priority', 'Priority'], ['freshness', 'Freshness'], ['first_seen', 'First seen'],
  ['last_verified_at', 'Verified at'], ['lead_key', 'Lead key']
];
function renderDrawer(lead) {
  if ($id('drawer').hidden) state.drawerReturn = document.activeElement;
  state.drawerLead = lead;
  $id('drawer-name').textContent = lead.name || 'Lead';
  const body = $id('drawer-body');
  const parts = [];
  if (lead.recommended_pitch) parts.push(`<div class="pitch">${esc(lead.recommended_pitch)}</div>`);
  parts.push('<dl>');
  for (const [key, label] of DRAWER_FIELDS) {
    if (lead[key] == null || lead[key] === '') continue;
    parts.push(`<dt>${label}</dt><dd>${esc(lead[key])}</dd>`);
  }
  parts.push(`<dt>Stages</dt><dd>${Object.entries(lead.stages || {}).map(([key, value]) => `<span class="chip ${value === 'done' ? '' : 'warn'}">${esc(key)}: ${esc(value)}</span>`).join(' ') || '—'}</dd>`);
  const outbox = state.outbox.get(lead.lead_key);
  if (outbox) parts.push(`<dt>CRM sync</dt><dd>${esc(outbox.status)} · ${esc(outbox.last_error || '')}
    <br>CRM reference: ${esc(outbox.crm_ref || 'not acknowledged')} · CRM revision: ${esc(outbox.crm_revision ?? 'unknown')}
    <br>Receipt mode: ${esc(outbox.receipts_mode || 'none')}${outbox.sent_at ? ` · ${esc(dateText(outbox.sent_at))}` : ''}</dd>`);
  for (const key of ['source_kind', 'source_link', 'source_label', 'source_license', 'source_conditions',
    'source_purpose', 'source_retention', 'import_row', 'snippet', 'snippet_phone', 'requested_geography',
    'observed_geography', 'place_id', 'cid', 'revision', 'query']) {
    if (lead[key] != null) parts.push(`<dt>${esc(key)}</dt><dd>${esc(typeof lead[key] === 'object' ? JSON.stringify(lead[key]) : lead[key])}</dd>`);
  }
  if (Array.isArray(lead.fit_reasons) && lead.fit_reasons.length) parts.push(`<dt>Fit reasons</dt><dd><ul>${lead.fit_reasons.map((reason) => `<li>${esc(reason)}</li>`).join('')}</ul></dd>`);
  parts.push('</dl>');
  const sources = Object.entries(lead.field_sources || {});
  if (sources.length) {
    parts.push('<h3>Evidence (observations, not inferred consent)</h3><table class="provenance"><thead><tr><th>Field / value</th><th>Source / rationale</th><th>Conf</th><th>At</th></tr></thead><tbody>');
    for (const [field, source] of sources) parts.push(`<tr><td>${esc(field)}: ${esc(source?.v ?? lead[field] ?? '—')}</td><td>${esc(source?.src || '—')}<br>${esc(source?.url || source?.source_url || '')}<br>${esc(source?.rationale || '')}</td><td>${esc(source?.conf ?? '—')}</td><td>${esc(dateText(source?.at))}</td></tr>`);
    parts.push('</tbody></table>');
  }
  parts.push(`<h3>Identity conflicts and related branches</h3><p>Shared phones/domains do not prove two branches are the same. No automatic merge is offered.</p><pre>${esc(JSON.stringify({ conflicts: lead.conflicts || lead.identity_conflicts || [],
    related_leads: lead.related_leads || [], aliases: lead.aliases || [] }, null, 2))}</pre>`);
  body.innerHTML = parts.join('');
  if (state.crmReviewUrl && outbox?.crm_ref) {
    const link = document.createElement('a');
    link.href = state.crmReviewUrl; link.target = '_blank'; link.rel = 'noopener noreferrer';
    link.textContent = 'Open configured CRM review board';
    body.append(link);
  }
  $id('drawer').hidden = false;
  body.scrollTop = 0;
  document.body.classList.add('drawer-open');
  for (const node of document.body.children) if (node !== $id('drawer')) node.inert = true;
  $id('drawer-close').focus();
}
function closeDrawer() {
  $id('drawer').hidden = true;
  document.body.classList.remove('drawer-open');
  for (const node of document.body.children) node.inert = false;
  state.drawerReturn?.focus();
}
document.addEventListener('keydown', (event) => {
  if ($id('drawer').hidden) return;
  if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); }
  if (event.key === 'Tab') {
    const focusable = [...$id('drawer').querySelectorAll('button, a[href], input')];
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
});

// --- activity ------------------------------------------------------------------------
function renderActivity() {
  $id('challenge-log').replaceChildren(...state.challengeLog.map((entry) => {
    const row = document.createElement('div');
    row.className = 'log-row';
    row.innerHTML = `<span class="at">${esc(dateText(entry.at))}</span><span class="type">${esc(entry.event || '—')}</span><span>${esc(JSON.stringify({ kind: entry.kind, resolved_by: entry.resolved_by, cooldown_minutes: entry.cooldown_minutes, reused_tabs: entry.reused_tabs, jobs: entry.jobs }))}</span>`;
    return row;
  }));
  const filter = $id('event-filter').value;
  $id('event-list').replaceChildren(...state.events.filter((event) => !filter || event.type === filter).map((event) => {
    const row = document.createElement('div');
    row.className = 'log-row';
    row.innerHTML = `<span class="at">${esc(dateText(event.at))}</span><span class="type">${esc(event.type)}</span><span class="muted">${esc(typeof event.details === 'object' ? JSON.stringify(event.details) : String(event.details ?? ''))}</span>`;
    return row;
  }));
}
function rebuildEventFilter() {
  const select = $id('event-filter');
  const current = select.value;
  const types = [...new Set(state.events.map((event) => event.type))].sort();
  select.replaceChildren(new Option('All types', ''), ...types.map((type) => new Option(type, type)));
  if (types.includes(current)) select.value = current;
}

// --- actions ------------------------------------------------------------------------
async function deleteLead(leadKey) {
  if (!leadKey || !window.confirm('Delete this lead permanently?')) return;
  const response = await request('DELETE_LEAD', { leadKey });
  if (response?.ok) {
    state.leads = state.leads.filter((lead) => lead.lead_key !== leadKey);
    state.selected.delete(leadKey);
    await loadLeads(true);
    if (state.drawerLead?.lead_key === leadKey) closeDrawer();
  }
}
async function exportSelected() {
  const keys = [...state.selected];
  if (!keys.length) return;
  const result = await request('EXPORT_CSV_SELECTED', { leadKeys: keys });
  $id('table-status').textContent = result?.ok ? `CSV download started (${result.rows} of ${result.requested} selected rows).` : `Export failed: ${result?.error || 'unknown error'}`;
}
async function exportAll() {
  const result = await request('EXPORT_CSV');
  $id('table-status').textContent = result?.ok ? `CSV download started (${result.rows} eligible rows).` : `Export failed: ${result?.error || 'unknown error'}`;
}
// Send to CRM (1.4.0): preview first (how many go, how many are held back and why), then
// one confirm. The background rebuilds the plan on confirm, so the preview cannot go stale.
const SKIP_TEXT = {
  already_sent: 'already in the CRM',
  in_queue: 'already waiting to send',
  no_contact: 'no phone or email',
  do_not_contact: 'on your do-not-contact list',
  rejected: 'rejected by the CRM before (tick them to resend)',
  review_first: 'search results that need your review first (tick them to send)'
};
let pendingSend = null;
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
function crmPlanRequest(mode) {
  return mode === 'selected' ? { mode, leadKeys: [...state.selected] } : { mode, filters: readFilters() };
}
function showCrmPreview(plan, mode) {
  const scope = mode === 'selected' ? `of ${plural(plan.considered, 'selected lead')}` : `of ${plural(plan.considered, 'lead')} matching the filters`;
  $id('crm-preview-title').textContent = !plan.connected ? 'The CRM is not connected yet.'
    : plan.ready ? `${plural(plan.ready, 'lead')} ready to send ${scope}.`
      : `Nothing new to send ${scope}.`;
  $id('crm-preview-skips').replaceChildren(...Object.entries(plan.skipped || {}).filter(([, count]) => count > 0)
    .map(([reason, count]) => Object.assign(document.createElement('li'), { textContent: `${count} skipped: ${SKIP_TEXT[reason] || reason}` })));
  const confirm = $id('crm-confirm');
  confirm.hidden = !plan.connected || !plan.ready;
  confirm.disabled = false;
  confirm.textContent = `Send ${plural(plan.ready, 'lead')}`;
  $id('crm-settings').hidden = plan.connected;
  $id('crm-open').hidden = true;
  $id('crm-cancel').textContent = confirm.hidden ? 'Close' : 'Cancel';
  $id('crm-preview').hidden = false;
  (confirm.hidden ? $id(plan.connected ? 'crm-cancel' : 'crm-settings') : confirm).focus();
}
async function previewCrmSend(mode) {
  if (mode === 'selected' && !state.selected.size) return;
  $id('export-preview').hidden = true;
  const plan = await request('PLAN_SYNC', crmPlanRequest(mode));
  if (!plan?.ok) { $id('table-status').textContent = `Could not check what to send: ${plan?.error || 'unknown error'}`; return; }
  pendingSend = mode;
  showCrmPreview(plan, mode);
}
async function confirmCrmSend() {
  if (!pendingSend) return;
  const confirm = $id('crm-confirm');
  confirm.disabled = true;
  confirm.textContent = 'Sending…';
  const result = await request('SEND_SYNC_PLAN', crmPlanRequest(pendingSend));
  pendingSend = null;
  confirm.hidden = true;
  $id('crm-cancel').textContent = 'Close';
  if (!result?.ok) {
    $id('crm-preview-title').textContent = result?.error === 'not_configured' ? 'The CRM is not connected yet.' : `Send failed: ${result?.error || 'unknown error'}`;
    $id('crm-settings').hidden = result?.error !== 'not_configured';
    return;
  }
  const waiting = Math.max(0, result.queued - (result.sent || 0) - (result.rejected || 0));
  $id('crm-preview-title').textContent = `Sent ${plural(result.sent || 0, 'lead')} to the CRM.`
    + (result.rejected ? ` ${result.rejected} rejected: filter Delivery → Rejected to see why.` : '')
    + (waiting ? ` ${waiting} still waiting: they retry on their own (if the token was rejected, fix it in Settings).` : '');
  if (state.crmReviewUrl) { $id('crm-open').href = state.crmReviewUrl; $id('crm-open').hidden = false; }
  state.selected.clear();
  await loadState(); await loadLeads();
}
function closeCrmPreview() { $id('crm-preview').hidden = true; pendingSend = null; }
function copyTable() {
  const headers = ['name', 'city', 'category', 'phone_e164', 'website', 'lead_tier', 'lead_score', 'review_count', 'last_seen'];
  const lines = [headers.join('\t')];
  for (const lead of state.filtered) lines.push(headers.map((key) => String(lead[key] ?? '').replace(/[\t\r\n]/g, ' ')).join('\t'));
  void navigator.clipboard.writeText(lines.join('\n'));
  $id('table-status').textContent = 'Copied the current page only (not all filtered records).';
}
async function copyDiagnostics() {
  const ping = await request('PING');
  const tiers = { A: 0, B: 0, C: 0, none: 0 };
  const freshness = { fresh: 0, recent: 0, unverified: 0 };
  for (const lead of state.leads) {
    tiers[lead.lead_tier || 'none'] += 1;
    if (freshness[lead.freshness] != null) freshness[lead.freshness] += 1;
  }
  const eventCounts = {};
  for (const event of state.events) eventCounts[event.type] = (eventCounts[event.type] || 0) + 1;
  const text = [
    `MTK Collector diagnostics — ${new Date().toISOString()}`,
    `Version: ${ping?.version || 'unknown'} · Chrome extension page`,
    `Running: ${state.running}${state.quiet ? ' (quiet hours pause)' : ''} · Queued jobs: ${state.counts.queued ?? 0}`,
    `Counts: ${JSON.stringify(state.counts)}`,
    `Guard: ${JSON.stringify(state.guard)}`,
    `Tiers: ${JSON.stringify(tiers)} · Freshness: ${JSON.stringify(freshness)}`,
    `CRM outbox: ${JSON.stringify({ sent: state.outboxSent, pending: state.outboxPending, failed: state.outboxFailed })}`,
    `Challenges (last 30): ${JSON.stringify(state.challengeLog.slice(-10))}`,
    `Events by type (recent): ${JSON.stringify(eventCounts)}`,
    `Selector fallbacks in recent window: ${state.events.filter((event) => event.type === 'selector_fallback').length}`
  ].join('\n');
  await navigator.clipboard.writeText(text);
  $id('table-status').textContent = 'Diagnostics copied. Lead-derived breakdowns cover only the current page.';
}

// --- wiring ------------------------------------------------------------------------
document.querySelectorAll('th[data-sort]').forEach((th) => {
  const button = document.createElement('button'); button.type = 'button'; button.textContent = th.textContent;
  th.textContent = ''; th.append(button);
  button.addEventListener('click', () => {
  const key = th.dataset.sort;
  state.sort = { key, dir: state.sort.key === key ? -state.sort.dir : -1 };
  sortFiltered();
  void loadLeads(true);
  });
});
let searchTimer;
for (const id of ['f-search', 'f-country', 'f-city', 'f-tier', 'f-freshness', 'f-category', 'f-phone', 'f-website', 'f-dnc',
  'f-source', 'f-review', 'f-delivery', 'f-offering', 'f-purpose', 'f-campaign', 'f-ageDays']) {
  const events = id === 'f-search' ? ['input'] : ['change'];
  for (const type of events) $id(id).addEventListener(type, () => {
    clearTimeout(searchTimer);
    if (id === 'f-search') searchTimer = setTimeout(() => applyFilters(), 250);
    else applyFilters();
  });
}
$id('check-all').addEventListener('change', (event) => {
  const checked = event.target.checked;
  for (const lead of state.filtered) { if (checked) state.selected.add(lead.lead_key); else state.selected.delete(lead.lead_key); }
  renderTable();
});
$id('page-prev').addEventListener('click', () => { state.page = Math.max(1, state.page - 1); void loadLeads(); });
$id('page-next').addEventListener('click', () => {
  if (!state.nextCursor) return;
  state.cursors[state.page] = state.nextCursor; state.page += 1; void loadLeads();
});
let pendingExport = null;
async function previewExport(selected) {
  const keys = selected ? [...state.selected] : null;
  const result = await request('PREVIEW_EXPORT', keys ? { leadKeys: keys } : {});
  if (!result.ok) { $id('table-status').textContent = result.error || 'Export preview failed.'; return; }
  pendingExport = keys;
  $id('export-preview-text').textContent = `${result.scope}: ${result.eligible}/${result.requested} eligible. Exclusions (may overlap): ${JSON.stringify(result.excluded)}. Missing: ${result.missing}. Selected export waives freshness/tier, never DNC. Counts are rechecked at download.`;
  $id('export-preview').hidden = false;
  $id('export-confirm').focus();
}
$id('export-selected').addEventListener('click', () => void previewExport(true));
$id('send-crm').addEventListener('click', () => void previewCrmSend('selected'));
$id('send-crm-filtered').addEventListener('click', () => void previewCrmSend('filters'));
$id('crm-confirm').addEventListener('click', () => void confirmCrmSend());
$id('crm-cancel').addEventListener('click', closeCrmPreview);
$id('crm-settings').addEventListener('click', () => { window.open(chrome.runtime.getURL('settings.html'), '_blank'); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$id('crm-preview').hidden) closeCrmPreview(); });
$id('export-all').addEventListener('click', () => void previewExport(false));
$id('export-cancel').addEventListener('click', () => { $id('export-preview').hidden = true; pendingExport = null; });
$id('export-confirm').addEventListener('click', async () => {
  $id('export-preview').hidden = true;
  if (pendingExport) {
    const result = await request('EXPORT_CSV_SELECTED', { leadKeys: pendingExport });
    $id('table-status').textContent = result.ok ? `Downloaded ${result.rows}/${result.requested} explicitly selected rows.` : result.error;
  } else await exportAll();
  pendingExport = null;
});
$id('copy-table').addEventListener('click', copyTable);
$id('copy-diagnostics').addEventListener('click', () => void copyDiagnostics());
$id('drawer-close').addEventListener('click', closeDrawer);
$id('drawer-copy').addEventListener('click', () => { if (state.drawerLead) void navigator.clipboard.writeText(JSON.stringify(state.drawerLead, null, 2)); });
$id('refresh').addEventListener('click', () => { void loadState(); void loadLeads(true); });
$id('event-filter').addEventListener('change', renderActivity);
document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((entry) => entry.classList.toggle('active', entry === tab));
  document.querySelectorAll('.tab').forEach((entry) => entry.setAttribute('aria-selected', String(entry === tab)));
  for (const name of ['leads', 'activity', 'campaigns', 'enrichment', 'delivery']) $id(`view-${name}`).hidden = tab.dataset.tab !== name;
  if (tab.dataset.tab === 'activity') { rebuildEventFilter(); renderActivity(); }
}));
document.querySelectorAll('.tab').forEach((tab, index) => tab.addEventListener('keydown', (event) => {
  const tabs = [...document.querySelectorAll('.tab')];
  let next = index;
  if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
  else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = tabs.length - 1;
  else return;
  event.preventDefault(); tabs[next].focus(); tabs[next].click();
}));

let savedViews = [];
async function loadViews() {
  savedViews = (await request('GET_DASHBOARD_VIEWS')).views || [];
  $id('saved-view').replaceChildren(new Option('Choose saved view', ''), ...savedViews.map((view, i) => new Option(view.name, String(i))));
}
$id('save-view').addEventListener('click', async () => {
  const result = await request('SAVE_DASHBOARD_VIEW', { name: $id('view-name').value, filters: readFilters(), sort: state.sort });
  $id('table-status').textContent = result.ok ? 'Filter template saved locally.' : result.error;
  await loadViews();
});
$id('saved-view').addEventListener('change', () => {
  const view = savedViews[Number($id('saved-view').value)];
  if (!view || $id('saved-view').value === '') return;
  for (const node of document.querySelectorAll('.filters input, .filters select')) {
    if (!node.id.startsWith('f-')) continue;
    if (node.type === 'checkbox') node.checked = node.id === 'f-dnc'; else node.value = '';
  }
  for (const [key, value] of Object.entries(view.filters)) {
    const node = $id(key === 'hideDnc' ? 'f-dnc' : `f-${key}`);
    if (!node) continue;
    if (node.type === 'checkbox') node.checked = value === true;
    else {
      if (node.tagName === 'SELECT' && value && ![...node.options].some((o) => o.value === value)) node.add(new Option(value, value));
      node.value = value;
    }
  }
  state.sort = view.sort; sortFiltered(); applyFilters();
});
void loadViews();
void loadState();
void loadLeads(true);
setInterval(() => void loadState(), 5000);
