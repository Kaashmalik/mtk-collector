'use strict';

const $id = (id) => document.getElementById(id);
const state = {
  leads: [], dnc: [], filtered: [], outbox: new Map(), page: 1, pageSize: 100,
  selected: new Set(), sort: { key: 'lead_score', dir: -1 },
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
  const status = $id('status');
  status.textContent = state.running ? (state.quiet ? 'Paused — outside collection hours' : 'Running') : 'Ready';
  status.className = `status ${state.running ? (state.quiet ? 'paused' : 'running') : 'idle'}`;
  $id('counts-line').textContent = `${state.counts.leads ?? 0} leads · ${state.counts.phones ?? 0} phones · ${state.counts.queued ?? 0} queued`;
  renderTiles();
  if ($id('view-activity').hidden === false) renderActivity();
}

async function loadLeads() {
  const response = await request('LIST_LEADS');
  if (!response?.ok) return;
  state.leads = response.leads || [];
  state.dnc = response.doNotContact || [];
  state.outbox = new Map((response.outbox || []).map((entry) => [entry.lead_key, entry]));
  rebuildOptions();
  applyFilters();
  renderTiles(); // tiles mix GET_STATE counts with lead-derived values (panels, enrichment)
}

function rebuildOptions() {
  const fills = [
    [$id('f-country'), state.options.countries, (lead) => lead.country_code || lead.country || ''],
    [$id('f-city'), state.options.cities, (lead) => lead.city || ''],
    [$id('f-category'), state.options.categories, (lead) => lead.category || '']
  ];
  for (const [select, seen, pick] of fills) {
    for (const lead of state.leads) { const value = pick(lead); if (value) seen.add(value); }
    const current = select.value;
    select.replaceChildren(...[...seen].sort().map((value) => new Option(value, value)));
    select.value = [...seen].has(current) ? current : '';
  }
}

// --- filtering and sorting --------------------------------------------------------
function applyFilters() {
  const search = $id('f-search').value.trim().toLowerCase();
  const country = $id('f-country').value;
  const city = $id('f-city').value;
  const tier = $id('f-tier').value;
  const freshness = $id('f-freshness').value;
  const category = $id('f-category').value;
  const wantPhone = $id('f-phone').checked;
  const wantWebsite = $id('f-website').checked;
  const hideDnc = $id('f-dnc').checked;
  state.filtered = state.leads.filter((lead) => {
    if (country && (lead.country_code || lead.country) !== country) return false;
    if (city && lead.city !== city) return false;
    if (tier && (lead.lead_tier || '—') !== tier) return false;
    if (freshness && lead.freshness !== freshness) return false;
    if (category && lead.category !== category) return false;
    if (wantPhone && !(lead.phone_e164 || lead.phone)) return false;
    if (wantWebsite && !(lead.website || lead.has_website === 'yes')) return false;
    if (hideDnc && dncHit(lead)) return false;
    if (search) {
      const haystack = `${lead.name || ''} ${lead.phone || ''} ${lead.phone_e164 || ''} ${lead.address || ''} ${lead.category || ''} ${lead.city || ''}`.toLowerCase();
      if (!haystack.includes(search)) return false;
    }
    return true;
  });
  sortFiltered();
  const maxPage = Math.max(1, Math.ceil(state.filtered.length / state.pageSize));
  state.page = Math.min(state.page, maxPage);
  renderTable();
  renderCharts();
}

function sortFiltered() {
  const { key, dir } = state.sort;
  state.filtered.sort((a, b) => {
    const av = a[key]; const bv = b[key];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    if (typeof av === 'number' || typeof bv === 'number') return (Number(av) - Number(bv)) * dir;
    return String(av).localeCompare(String(bv)) * dir;
  });
  for (const th of document.querySelectorAll('th[data-sort]')) {
    th.removeAttribute('data-sorted');
    if (th.dataset.sort === key) th.setAttribute('data-sorted', dir === 1 ? 'asc' : 'desc');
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
    { label: 'Leads last hour', value: leadsHour, cls: leadsHour > 0 ? 'good' : '' },
    { label: 'Panels opened', value: panels, cls: '' },
    { label: 'Sites enriched', html: `${enriched} <span class="muted">/ ${withSite} sites</span>`, cls: '' },
    { label: 'CRM synced', value: state.outboxSent ?? 0, cls: (state.outboxPending || state.outboxFailed) ? 'warn' : 'good' },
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
  const pageRows = state.filtered.slice(start, start + state.pageSize);
  const tbody = $id('rows');
  tbody.replaceChildren(...pageRows.map((lead) => {
    const tr = document.createElement('tr');
    tr.dataset.key = lead.lead_key;
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = state.selected.has(lead.lead_key);
    check.addEventListener('click', (event) => {
      event.stopPropagation();
      if (check.checked) state.selected.add(lead.lead_key); else state.selected.delete(lead.lead_key);
      updateSelectionUi();
    });
    const cells = [
      `<td class="check"></td>`,
      `<td><strong>${esc(lead.name || '—')}</strong>${lead.freshness === 'unverified' ? ' <span class="chip warn">unverified</span>' : ''}${syncChip(lead)}</td>`,
      `<td>${esc(lead.city || '—')}</td>`,
      `<td>${esc(lead.category || '—')}</td>`,
      `<td>${lead.lead_score ?? '—'}</td>`,
      `<td><span class="tier ${esc(lead.lead_tier || '')}">${esc(lead.lead_tier || '—')}</span></td>`,
      `<td>${esc(lead.phone_e164 || lead.phone || '—')}</td>`,
      `<td>${lead.review_count ?? '—'}</td>`,
      `<td>${esc(dateText(lead.last_seen))}</td>`,
      `<td></td>`
    ];
    tr.innerHTML = cells.join('');
    tr.querySelector('.check').append(check);
    const del = document.createElement('button');
    del.className = 'rowdel';
    del.type = 'button';
    del.textContent = '✕';
    del.title = 'Delete this lead';
    del.addEventListener('click', (event) => { event.stopPropagation(); void deleteLead(lead.lead_key); });
    tr.lastElementChild.append(del);
    tr.addEventListener('click', () => renderDrawer(lead));
    return tr;
  }));
  const total = state.filtered.length;
  $id('table-info').textContent = total === state.leads.length ? `${total} leads` : `${total} of ${state.leads.length} leads`;
  const maxPage = Math.max(1, Math.ceil(total / state.pageSize));
  $id('page-info').textContent = total ? `${start + 1}–${Math.min(start + state.pageSize, total)} of ${total}` : 'no matches';
  $id('page-prev').disabled = state.page <= 1;
  $id('page-next').disabled = state.page >= maxPage;
  updateSelectionUi();
}

function updateSelectionUi() {
  const button = $id('export-selected');
  button.disabled = state.selected.size === 0;
  button.textContent = `Export selected (${state.selected.size})`;
  const crm = $id('send-crm');
  crm.disabled = state.selected.size === 0;
  crm.textContent = `Send to CRM (${state.selected.size})`;
  $id('check-all').checked = state.filtered.length > 0 && state.filtered.every((lead) => state.selected.has(lead.lead_key));
}
// CRM sync badge from the outbox entry (payload-free) — one chip state per status.
function syncChip(lead) {
  const entry = state.outbox.get(lead.lead_key);
  if (!entry) return '';
  if (entry.status === 'sent') return ' <span class="chip">synced</span>';
  if (entry.status === 'auth_error') return ' <span class="chip warn" title="The CRM rejected the capture token">token</span>';
  if (entry.status === 'failed') return ` <span class="chip warn" title="${esc(entry.last_error || 'sync failed, retrying with backoff')}">sync retry</span>`;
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
    chart.append(svg('text', { x: index * width + width / 2, y: 122, 'text-anchor': 'middle', 'font-size': 8.5, fill: 'currentColor', opacity: 0.55 }, day.slice(8)));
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
  const tiers = ['A', 'B', 'C'];
  const tierEntries = [...tiers.map((tier) => [tier, state.leads.filter((lead) => lead.lead_tier === tier).length]), ['—', state.leads.filter((lead) => !lead.lead_tier).length]].filter(([, count]) => count > 0);
  hbarChart($id('chart-tiers'), tierEntries.length ? tierEntries : [['no leads yet', 0]], (tier) => tier === 'A' ? 'var(--green)' : tier === 'C' ? 'var(--amber)' : 'var(--accent)');
  const byCategory = new Map();
  for (const lead of state.leads) { const key = lead.category || 'Uncategorized'; byCategory.set(key, (byCategory.get(key) || 0) + 1); }
  const topCategories = [...byCategory.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  hbarChart($id('chart-industries'), topCategories.length ? topCategories : [['no leads yet', 0]]);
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
  if (outbox) parts.push(`<dt>CRM sync</dt><dd>${outbox.status === 'sent' ? 'sent' : outbox.status === 'auth_error' ? 'token rejected' : outbox.status === 'failed' ? `retrying (${outbox.attempts}×: ${esc(outbox.last_error || 'failed')})` : 'queued'}${outbox.sent_at ? ` · ${esc(dateText(outbox.sent_at))}` : ''}</dd>`);
  if (Array.isArray(lead.fit_reasons) && lead.fit_reasons.length) parts.push(`<dt>Fit reasons</dt><dd><ul>${lead.fit_reasons.map((reason) => `<li>${esc(reason)}</li>`).join('')}</ul></dd>`);
  parts.push('</dl>');
  const sources = Object.entries(lead.field_sources || {});
  if (sources.length) {
    parts.push('<h3>Provenance</h3><table class="provenance"><thead><tr><th>Field</th><th>Source</th><th>Conf</th><th>At</th></tr></thead><tbody>');
    for (const [field, source] of sources) parts.push(`<tr><td>${esc(field)}</td><td>${esc(source?.src || '—')}</td><td>${esc(source?.conf ?? '—')}</td><td>${esc(dateText(source?.at))}</td></tr>`);
    parts.push('</tbody></table>');
  }
  body.innerHTML = parts.join('');
  $id('drawer').hidden = false;
}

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
    rebuildOptions();
    applyFilters();
    if (state.drawerLead?.lead_key === leadKey) $id('drawer').hidden = true;
  }
}
async function exportSelected() {
  const keys = [...state.selected];
  if (!keys.length) return;
  const result = await request('EXPORT_CSV_SELECTED', { leadKeys: keys });
  window.alert(result?.ok ? `CSV download started (${result.rows} of ${result.requested} selected rows).` : `Export failed: ${result?.error || 'unknown error'}`);
}
async function exportAll() {
  const result = await request('EXPORT_CSV');
  window.alert(result?.ok ? `CSV download started (${result.rows} eligible rows).` : `Export failed: ${result?.error || 'unknown error'}`);
}
async function sendSelectedToCrm() {
  const keys = [...state.selected];
  if (!keys.length) return;
  const result = await request('QUEUE_SYNC', { leadKeys: keys });
  window.alert(result?.ok
    ? `Queued ${result.queued} leads · sent ${result.sent}${result.failed ? ` · ${result.failed} failed (will retry with backoff)` : ''}. They appear in Admin → Raw leads.`
    : `Send failed: ${result?.error || 'configure the CRM connection in the sidepanel first'}`);
  if (result?.ok) { await loadState(); await loadLeads(); }
}
function copyTable() {
  const headers = ['name', 'city', 'category', 'phone_e164', 'website', 'lead_tier', 'lead_score', 'review_count', 'last_seen'];
  const lines = [headers.join('\t')];
  for (const lead of state.filtered) lines.push(headers.map((key) => String(lead[key] ?? '').replace(/[\t\r\n]/g, ' ')).join('\t'));
  void navigator.clipboard.writeText(lines.join('\n'));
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
  window.alert('Diagnostics copied to the clipboard.');
}

// --- wiring ------------------------------------------------------------------------
document.querySelectorAll('th[data-sort]').forEach((th) => th.addEventListener('click', () => {
  const key = th.dataset.sort;
  state.sort = { key, dir: state.sort.key === key ? -state.sort.dir : -1 };
  sortFiltered();
  renderTable();
}));
for (const id of ['f-search', 'f-country', 'f-city', 'f-tier', 'f-freshness', 'f-category', 'f-phone', 'f-website', 'f-dnc']) {
  const events = id === 'f-search' ? ['input'] : ['change'];
  for (const type of events) $id(id).addEventListener(type, () => { state.page = 1; applyFilters(); });
}
$id('check-all').addEventListener('change', (event) => {
  const checked = event.target.checked;
  for (const lead of state.filtered) { if (checked) state.selected.add(lead.lead_key); else state.selected.delete(lead.lead_key); }
  renderTable();
});
$id('page-prev').addEventListener('click', () => { state.page = Math.max(1, state.page - 1); renderTable(); });
$id('page-next').addEventListener('click', () => { state.page += 1; applyFilters(); });
$id('export-selected').addEventListener('click', () => void exportSelected());
$id('send-crm').addEventListener('click', () => void sendSelectedToCrm());
$id('export-all').addEventListener('click', () => void exportAll());
$id('copy-table').addEventListener('click', copyTable);
$id('copy-diagnostics').addEventListener('click', () => void copyDiagnostics());
$id('drawer-close').addEventListener('click', () => { $id('drawer').hidden = true; });
$id('drawer-copy').addEventListener('click', () => { if (state.drawerLead) void navigator.clipboard.writeText(JSON.stringify(state.drawerLead, null, 2)); });
$id('refresh').addEventListener('click', () => { void loadState(); void loadLeads(); });
$id('event-filter').addEventListener('change', renderActivity);
document.querySelectorAll('.tab').forEach((tab) => tab.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((entry) => entry.classList.toggle('active', entry === tab));
  $id('view-leads').hidden = tab.dataset.tab !== 'leads';
  $id('view-activity').hidden = tab.dataset.tab !== 'activity';
  if (tab.dataset.tab === 'activity') { rebuildEventFilter(); renderActivity(); }
}));
$id('theme').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('mtk-theme', next);
});
document.documentElement.dataset.theme = localStorage.getItem('mtk-theme') || 'light';

void loadState();
void loadLeads();
setInterval(() => void loadState(), 5000);
setInterval(() => void loadLeads(), 30_000);
