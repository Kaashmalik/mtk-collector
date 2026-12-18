'use strict';

// 1.3.0 side panel: one field + Start, a live view, and the latest leads. Everything
// else (CRM connection, website enrichment, organic search, quiet hours, backups,
// do-not-contact list, appearance) lives on the Settings page (settings.html).
const $ = (id) => document.getElementById(id);
const startButton = $('start');
const stopButton = $('stop');
let locations = { countries: {}, cities: [] };
let packs = [];
let lastGuard = null;
let lastSettings = {};

async function request(type, details = {}) {
  return chrome.runtime.sendMessage({ type, ...details });
}
async function saveSettings(changes) {
  const stored = await chrome.storage.local.get(['settings']);
  await chrome.storage.local.set({ settings: { ...(stored.settings || {}), ...changes } });
}
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
function formatRemaining(until) {
  const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s` : `${seconds}s`;
}
function guardText(guard) {
  if (guard.stopForDay) return 'Stopped for today after two Google block pages. Try again tomorrow.';
  if (guard.cooldownUntil > Date.now() && guard.challenge?.solvedAt) return `CAPTCHA solved. Continuing on its own in ${formatRemaining(guard.cooldownUntil)}, at a slower pace.`;
  if (guard.cooldownUntil > Date.now()) return `Cooling down: ${formatRemaining(guard.cooldownUntil)} left. Solve the CAPTCHA in the Google tab to continue sooner.`;
  return '';
}
function problemText(code) {
  return typeof MTK?.jobProblemText === 'function' ? MTK.jobProblemText(code) : String(code || '');
}
// The country used when a typed place is not in the city list: the last one used, else
// the browser's timezone, else Pakistan.
function fallbackCountry() {
  return lastSettings.lastCountry || MTK.countryFromTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone, locations.countries) || 'PK';
}

const ACTIVE = ['running', 'queued', 'paused'];
function renderJobs(jobs) {
  const container = $('jobs');
  // Active work first, then the most recent few finished jobs.
  const active = jobs.filter((job) => ACTIVE.includes(job.status));
  const finished = jobs.filter((job) => !ACTIVE.includes(job.status) && job.status !== 'cancelled').slice(-4).reverse();
  const shown = [...active, ...finished];
  if (!shown.length) { container.innerHTML = '<p class="muted">Nothing running yet. Type a search above and press Start.</p>'; return; }
  container.replaceChildren(...shown.map((job) => {
    const card = document.createElement('div');
    card.className = `job ${job.status}`;
    const target = Math.max(1, Number(job.target || 60));
    const collected = Number(job.collected || 0);
    const pct = Math.min(100, Math.round((collected / target) * 100));
    const label = job.source === 'google_search' ? `${job.keyword} · web` : job.keyword;
    card.innerHTML = `<div class="job-row"><strong>${escapeHtml(label)} · ${escapeHtml(job.city)}</strong><span class="chip">${escapeHtml(job.status)}</span></div>` +
      `<div class="bar"><span style="width:${pct}%"></span></div>` +
      `<p class="meta">${collected}/${target}</p>` +
      (job.last_error && job.status !== 'done' ? `<p class="error" title="${escapeHtml(job.last_error)}">${escapeHtml(problemText(job.last_error))}</p>` : '');
    const actions = document.createElement('div');
    actions.className = 'actions';
    const add = (text, handler, ghost = false) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = text;
      if (ghost) button.className = 'ghost';
      button.addEventListener('click', handler);
      actions.append(button);
    };
    if (job.status === 'paused') add('Show tab', () => request('SHOW_JOB_TAB', { jobKey: job.job_key }), true);
    if (['failed', 'paused', 'partial'].includes(job.status)) {
      add(job.status === 'partial' ? 'Continue' : 'Retry', async () => {
        await request('RETRY_JOB', { jobKey: job.job_key });
        await request('START');
        await refresh();
      });
    }
    if (ACTIVE.includes(job.status)) add('Cancel', async () => { await request('CANCEL_JOB', { jobKey: job.job_key }); await refresh(); }, true);
    if (actions.childElementCount) card.append(actions);
    return card;
  }));
}
async function renderLatest() {
  const response = await request('LIST_LEADS', { sort: { key: 'last_seen', dir: -1 }, filters: {} }).catch(() => null);
  const rows = (response?.rows || response?.leads || []).slice(0, 6);
  const list = $('latest');
  if (!rows.length) { list.innerHTML = '<li class="muted">Leads appear here as they are found.</li>'; return; }
  list.replaceChildren(...rows.map((lead) => {
    const item = document.createElement('li');
    const phone = lead.phone_e164 || lead.phone || '';
    const quality = phone && lead.address ? (lead.website ? 'complete' : 'good') : 'partial';
    item.innerHTML = `<strong>${escapeHtml(lead.name)}</strong><span class="meta">${escapeHtml(phone || 'no phone')}${lead.website ? ' · site' : ''}</span>` +
      `<span class="q ${quality}" title="${quality === 'partial' ? 'Missing phone or address' : 'Phone and address found'}">${quality}</span>`;
    return item;
  }));
}
// "Send new leads to CRM" (1.4.0): one tap for every eligible lead never sent before.
// The count comes from the same plan the dashboard preview uses (do-not-contact, no phone
// or email, rejected and review-first rows are held back), and the send rebuilds it.
let sendingNew = false;
async function renderSendNew(connected) {
  const button = $('send-new');
  if (!connected || sendingNew) { button.hidden = !sendingNew; return; }
  const plan = await request('PLAN_SYNC', { mode: 'new' }).catch(() => null);
  const ready = plan?.ok ? plan.ready : 0;
  button.hidden = !ready;
  button.textContent = `Send ${ready} new lead${ready === 1 ? '' : 's'} to CRM`;
}
async function sendNewLeads() {
  const button = $('send-new');
  sendingNew = true;
  button.disabled = true;
  button.textContent = 'Sending…';
  const result = await request('SEND_SYNC_PLAN', { mode: 'new' }).catch((error) => ({ ok: false, error: error.message }));
  sendingNew = false;
  button.disabled = false;
  const waiting = result?.ok ? Math.max(0, result.queued - (result.sent || 0) - (result.rejected || 0)) : 0;
  $('send-status').textContent = !result?.ok
    ? (result?.error === 'not_configured' ? 'CRM not connected. Set it up in Settings (⚙).' : `Send failed: ${result?.error || 'unknown error'}`)
    : `Sent ${result.sent || 0} to the CRM (Raw leads)${result.rejected ? ` · ${result.rejected} rejected, see the dashboard` : ''}${waiting ? ` · ${waiting} will retry on their own` : ''}.`;
  lastLatestAt = 0;
  await refresh();
}
let lastLatestAt = 0;
async function refresh() {
  const state = await request('GET_STATE').catch(() => null);
  if (!state?.ok) return;
  lastSettings = state.settings || {};
  renderEmailNudge();
  const running = state.running === true;
  const guard = state.guard || {};
  lastGuard = guard;
  const status = $('status');
  status.textContent = guard.requiresHuman ? 'Needs you' : running ? (state.quiet ? 'Waiting for hours' : 'Running') : 'Ready';
  status.dataset.state = guard.requiresHuman ? 'alert' : running ? 'on' : 'off';
  stopButton.disabled = !running;
  startButton.textContent = running ? 'Add to run' : 'Start';
  const counts = state.counts || {};
  $('counts').textContent = `${counts.leads || 0} leads · ${counts.phones || 0} phones`;
  $('guard').textContent = guardText(guard);
  renderJobs(state.jobs || []);
  const challenge = state.challenge;
  if (guard.requiresHuman && challenge) {
    const what = challenge.kind === 'consent' ? 'Google needs you to accept its consent page'
      : challenge.kind === 'rate_limited' ? 'Google is limiting this profile for now' : 'Google is showing a check (CAPTCHA)';
    $('challenge-banner').textContent = `${what}. Open the tab, solve it yourself, then resume.${challenge.solvedAt ? ' Solved ✓' : ''}`;
    $('challenge').hidden = false;
  } else $('challenge').hidden = true;
  $('resume-block').disabled = !guard.requiresHuman || guard.cooldownUntil > Date.now() || (guard.stopForDay && guard.day === new Date().toISOString().slice(0, 10));
  const outbox = state.outbox || {};
  const connected = Boolean(lastSettings.crm?.baseUrl && lastSettings.crm?.token);
  $('crm-line').textContent = !connected ? 'CRM not connected. Set it up in Settings (⚙).'
    : outbox.auth_error ? 'CRM token rejected. Fix it in Settings (⚙).'
      : `CRM: ${outbox.sent || 0} sent${outbox.pending ? ` · ${outbox.pending} waiting` : ''}${outbox.failed ? ` · ${outbox.failed} retrying` : ''}.`;
  if (document.activeElement !== $('tabs')) $('tabs').value = String(lastSettings.maxTabs || 2);
  // The lead list is cheap but not free: every few seconds while running, else rarely.
  if (Date.now() - lastLatestAt > (running ? 4000 : 30_000)) {
    lastLatestAt = Date.now();
    await renderLatest();
    await renderSendNew(connected && !outbox.auth_error);
  }
}

// --- Business types and cities (1.3.1): several of each, every combination runs ---
// The chosen lists are kept in settings.panelDraft so they survive closing the panel.
const draft = { keywords: [], places: [] };
const MAX_KEYWORDS = 20;
const MAX_PLACES = 10;
const placeKey = (place) => `${MTK.normText(place.name)}|${place.cc}`;
async function saveDraft() {
  await saveSettings({ panelDraft: { keywords: draft.keywords, places: draft.places } });
}
function chip(text, title, onRemove) {
  const item = document.createElement('li');
  item.className = 'chip-item';
  const label = document.createElement('span');
  label.textContent = text;
  if (title) label.title = title;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'chip-x';
  remove.textContent = '×';
  remove.setAttribute('aria-label', `Remove ${text}`);
  remove.addEventListener('click', onRemove);
  item.append(label, remove);
  return item;
}
function renderDraft() {
  $('kw-chips').replaceChildren(...draft.keywords.map((keyword) => chip(keyword, '', () => removeKeyword(keyword))));
  $('city-chips').replaceChildren(...draft.places.map((place) => chip(place.name, locations.countries[place.cc]?.name || place.cc, () => removePlace(place))));
  if (!draft.places.length) $('city-chips').innerHTML = '<li class="muted">No city yet. Pick one below.</li>';
  for (const button of $('presets').querySelectorAll('button')) {
    const on = draft.keywords.some((keyword) => MTK.normText(keyword) === MTK.normText(button.dataset.keyword));
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
  }
  renderPlan();
}
function plannedJobs() {
  const related = $('related').checked;
  return MTK.planJobs(draft.keywords, draft.places, {
    relatedFor: (keyword) => related ? MTK.relatedKeywords(keyword, packs, 3) : [],
    target: Number($('target').value) || 60,
    organic: lastSettings.sources?.googleSearch === true
  });
}
function renderPlan() {
  const line = $('plan-line');
  if (!draft.keywords.length || !draft.places.length) {
    line.textContent = !draft.keywords.length ? 'Add at least one business type.' : 'Add at least one city.';
    return;
  }
  const { jobs, dropped } = plannedJobs();
  const base = draft.keywords.length * draft.places.length;
  const extra = jobs.length - Math.min(base, jobs.length);
  line.textContent = `${draft.keywords.length} type${draft.keywords.length === 1 ? '' : 's'} × ${draft.places.length} cit${draft.places.length === 1 ? 'y' : 'ies'} = ${jobs.length} search${jobs.length === 1 ? '' : 'es'}`
    + (extra > 0 ? ` (incl. ${extra} similar)` : '') + (dropped ? `. ${dropped} more left out: the limit is 40 per Start.` : '.');
  renderEmailNudge();
}
function addKeywords(values) {
  let added = 0;
  for (const value of values) {
    if (draft.keywords.length >= MAX_KEYWORDS) { $('queue-status').textContent = `Up to ${MAX_KEYWORDS} business types at once.`; break; }
    if (draft.keywords.some((keyword) => MTK.normText(keyword) === MTK.normText(value))) continue;
    draft.keywords.push(value);
    added += 1;
  }
  return added;
}
function removeKeyword(value) {
  draft.keywords = draft.keywords.filter((keyword) => keyword !== value);
  renderDraft();
  void saveDraft();
}
function addPlace(place) {
  if (!place?.name || !place.cc) return false;
  if (draft.places.some((entry) => placeKey(entry) === placeKey(place))) return false;
  if (draft.places.length >= MAX_PLACES) { $('queue-status').textContent = `Up to ${MAX_PLACES} cities at once.`; return false; }
  draft.places.push({ name: place.name, cc: place.cc, region: place.region || '' });
  return true;
}
function removePlace(place) {
  draft.places = draft.places.filter((entry) => placeKey(entry) !== placeKey(place));
  renderDraft();
  void saveDraft();
}
// Reads the keyword box: "dentist, salon" adds two; "dentists in Lahore" also adds the city.
function takeTypedKeywords() {
  const input = $('kw-input');
  const text = input.value.trim();
  if (!text) return 0;
  let count = 0;
  for (const part of MTK.splitKeywords(text)) {
    const parsed = MTK.parseQuickQuery(part, locations.cities);
    if (parsed.cityName && parsed.keyword) {
      addPlace(parsed.city ? { name: parsed.city.name, cc: parsed.city.country, region: parsed.city.region }
        : { name: parsed.cityName, cc: fallbackCountry() });
      count += addKeywords([parsed.keyword]);
    } else if (parsed.city && !parsed.keyword) {
      addPlace({ name: parsed.city.name, cc: parsed.city.country, region: parsed.city.region });
    } else count += addKeywords([part]);
  }
  input.value = '';
  renderDraft();
  void saveDraft();
  return count;
}
// 1.4.0 lanes: one tap replaces the draft with that lane's business types and cities.
function renderLanes(lanes) {
  $('lanes').replaceChildren(...lanes.map((lane) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'preset';
    button.textContent = lane.label;
    button.title = lane.note || lane.label;
    button.addEventListener('click', () => {
      const plan = MTK.laneDraft(lane, locations.cities);
      $('lane-note').hidden = false;
      $('lane-note').textContent = plan.note;
      if (!plan.collectible) return; // the founders lane is a hand-off note only
      draft.keywords = [];
      draft.places = [];
      addKeywords(plan.keywords);
      for (const place of plan.places) addPlace(place);
      renderDraft();
      void saveDraft();
    });
    return button;
  }));
}
// Email-first countries (UK/US/CA) need the website lookup, which needs a host permission the
// person grants with a click here (or in Settings). WhatsApp-first countries never show it.
function renderEmailNudge() {
  const show = MTK.needsWebsiteEmails(draft.places, locations.countries) && lastSettings.websiteEnrichment !== true;
  $('email-nudge').hidden = !show;
}
async function turnOnWebsiteEmails() {
  const granted = await chrome.permissions.contains({ origins: ['https://*/*'] }) || await chrome.permissions.request({ origins: ['https://*/*'] });
  if (granted) await saveSettings({ websiteEnrichment: true });
  $('queue-status').textContent = granted ? 'Website emails are on: each new lead’s own site is checked for a published email.' : 'Not turned on: Chrome permission was declined.';
  await refresh();
}
function renderPresets(industries) {
  $('presets').replaceChildren(...industries
    .filter((industry) => industry.search)
    .sort((a, b) => Number(b.weight || 0) - Number(a.weight || 0))
    .map((industry) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'preset';
      button.textContent = industry.search;
      button.title = industry.label;
      button.dataset.keyword = industry.search;
      button.addEventListener('click', () => {
        const chosen = draft.keywords.find((keyword) => MTK.normText(keyword) === MTK.normText(industry.search));
        if (chosen) removeKeyword(chosen);
        else { addKeywords([industry.search]); renderDraft(); void saveDraft(); }
      });
      return button;
    }));
}
// City dropdown: MTK Codex cities grouped by country, then "Other city…" for anything else.
function renderCitySelect() {
  const select = $('city-select');
  const groups = Object.entries(locations.countries).map(([code, country]) => {
    const group = document.createElement('optgroup');
    group.label = country.name;
    group.append(...locations.cities.filter((city) => city.country === code)
      .sort((a, b) => Number(a.priority || 9) - Number(b.priority || 9) || a.name.localeCompare(b.name))
      .map((city) => new Option(city.name, city.id)));
    return group;
  }).filter((group) => group.children.length);
  select.replaceChildren(new Option('+ Add a city…', ''), ...groups, new Option('Other city (type it)…', '__other'));
  $('other-city-country').replaceChildren(...Object.entries(locations.countries).map(([code, country]) => new Option(country.name, code)));
}
$('city-select').addEventListener('change', () => {
  const value = $('city-select').value;
  if (value === '__other') {
    $('other-city').hidden = false;
    $('other-city-country').value = fallbackCountry();
    $('other-city-name').focus();
  } else if (value) {
    const city = locations.cities.find((entry) => entry.id === value);
    if (city && addPlace({ name: city.name, cc: city.country, region: city.region })) { renderDraft(); void saveDraft(); }
  }
  $('city-select').value = '';
});
function addOtherCity() {
  const name = $('other-city-name').value.replace(/\s+/g, ' ').trim();
  if (!name) { $('other-city-name').focus(); return; }
  const known = locations.cities.find((city) => MTK.normText(city.name) === MTK.normText(name));
  const place = known ? { name: known.name, cc: known.country, region: known.region } : { name, cc: $('other-city-country').value || fallbackCountry() };
  if (addPlace(place)) { renderDraft(); void saveDraft(); }
  $('other-city-name').value = '';
  $('other-city').hidden = true;
}
$('other-city-add').addEventListener('click', addOtherCity);
$('other-city-name').addEventListener('keydown', (event) => { if (event.key === 'Enter') addOtherCity(); if (event.key === 'Escape') $('other-city').hidden = true; });
$('kw-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ',') { event.preventDefault(); takeTypedKeywords(); }
  else if (event.key === 'Backspace' && !$('kw-input').value && draft.keywords.length) removeKeyword(draft.keywords.at(-1));
});
$('kw-input').addEventListener('paste', () => setTimeout(() => { if (/[,;\n]/.test($('kw-input').value)) takeTypedKeywords(); }, 0));
$('kw-box').addEventListener('click', (event) => { if (event.target === $('kw-box')) $('kw-input').focus(); });
for (const id of ['related', 'target']) $(id).addEventListener('input', renderPlan);
$('target').addEventListener('change', () => {
  const value = Math.max(1, Math.min(300, Math.round(Number($('target').value) || 60)));
  $('target').value = String(value);
  renderPlan();
});

async function startSearches() {
  const statusLine = $('queue-status');
  takeTypedKeywords();
  if (!draft.keywords.length && !draft.places.length) {
    // Nothing chosen: resume whatever is already queued.
    const state = await request('GET_STATE').catch(() => null);
    if (!state?.counts?.queued) { statusLine.textContent = 'Add a business type and a city first.'; return; }
    const result = await request('START');
    statusLine.textContent = result?.ok ? 'Started the queued searches.' : `Could not start: ${result?.error || 'try again'}.`;
    await refresh();
    return;
  }
  if (!draft.keywords.length) { statusLine.textContent = 'Add at least one business type.'; $('kw-input').focus(); return; }
  if (!draft.places.length) { statusLine.textContent = 'Add at least one city.'; $('city-select').focus(); return; }
  const { jobs } = plannedJobs();
  startButton.disabled = true;
  try {
    const queued = await request('ADD_JOBS', { jobs });
    if (!queued?.ok) { statusLine.textContent = `Could not queue: ${queued?.error || 'try again'}.`; return; }
    await saveSettings({ lastCity: draft.places[0].name, lastCountry: draft.places[0].cc });
    const started = await request('START');
    const already = jobs.length - queued.added - (queued.skipped || 0);
    statusLine.textContent = started?.ok
      ? `Started ${queued.added} search${queued.added === 1 ? '' : 'es'}${already > 0 ? ` (${already} already queued)` : ''}.`
      : `Queued, but could not start: ${started?.error || 'try again'}.`;
  } finally {
    startButton.disabled = false;
    await refresh();
  }
}

(async () => {
  try { locations = await (await fetch(chrome.runtime.getURL('config/locations.json'))).json(); } catch (_) { /* keep defaults */ }
  try { packs = (await (await fetch(chrome.runtime.getURL('config/packs.json'))).json()).packs || []; } catch (_) { packs = []; }
  try { renderPresets(await (await fetch(chrome.runtime.getURL('config/industries.json'))).json()); } catch (_) { /* chips are optional */ }
  try { renderLanes(await (await fetch(chrome.runtime.getURL('config/campaigns.json'))).json()); } catch (_) { /* lanes are optional */ }
  renderCitySelect();
  const stored = (await chrome.storage.local.get(['settings'])).settings || {};
  lastSettings = stored;
  // Provenance: the country collection runs from is set once, from the timezone.
  if (!stored.collectedFromCountry) {
    const detected = MTK.countryFromTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone, locations.countries);
    if (detected) await saveSettings({ collectedFromCountry: detected });
  }
  const saved = stored.panelDraft || {};
  addKeywords((saved.keywords || []).map(String).filter(Boolean));
  for (const place of saved.places || []) addPlace(place);
  renderDraft();
  await refresh();
})();

startButton.addEventListener('click', () => void startSearches());
$('email-nudge-on').addEventListener('click', () => void turnOnWebsiteEmails());
stopButton.addEventListener('click', async () => { await request('STOP'); await refresh(); });
$('tabs').addEventListener('change', () => void saveSettings({ maxTabs: Number($('tabs').value) || 2 }));
$('resume-block').addEventListener('click', async () => { await request('RESUME_AFTER_HUMAN'); await refresh(); });
$('go-to-block').addEventListener('click', () => void request('GO_TO_BLOCKED_TAB'));
for (const id of ['open-dashboard', 'open-dashboard-2']) $(id).addEventListener('click', () => { window.open(chrome.runtime.getURL('dashboard.html'), '_blank'); });
$('send-new').addEventListener('click', () => void sendNewLeads());
$('open-settings').addEventListener('click', () => { window.open(chrome.runtime.getURL('settings.html'), '_blank'); });
$('export-csv').addEventListener('click', async () => {
  const result = await request('EXPORT_CSV', { includeUnverified: false });
  $('export-status').textContent = result?.ok ? `CSV download started (${result.rows} rows).` : `Export failed: ${result?.error || 'unknown error'}`;
});
// The cooldown line ticks every second without a full state refresh behind it.
setInterval(() => { if (lastGuard?.cooldownUntil > Date.now()) $('guard').textContent = guardText(lastGuard); }, 1000);
chrome.storage.onChanged.addListener(() => void refresh());
setInterval(() => void refresh(), 5000);
