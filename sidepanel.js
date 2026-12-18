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
  if (guard.cooldownUntil > Date.now()) return `Cooling down: ${formatRemaining(guard.cooldownUntil)} left.`;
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
let lastLatestAt = 0;
async function refresh() {
  const state = await request('GET_STATE').catch(() => null);
  if (!state?.ok) return;
  lastSettings = state.settings || {};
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
  }
}

function renderPresets(industries) {
  $('presets').replaceChildren(...industries
    .filter((industry) => industry.search)
    .sort((a, b) => Number(b.weight || 0) - Number(a.weight || 0))
    .slice(0, 8)
    .map((industry) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'preset';
      button.textContent = industry.search;
      button.title = industry.label;
      button.addEventListener('click', () => {
        const parsed = MTK.parseQuickQuery($('query').value, locations.cities);
        const place = parsed.cityName || lastSettings.lastCity || '';
        $('query').value = place ? `${industry.search} in ${place}` : `${industry.search} in `;
        $('query').focus();
      });
      return button;
    }));
}

async function startFromQuery() {
  const statusLine = $('queue-status');
  const text = $('query').value.trim();
  if (!text) {
    // An empty box resumes whatever is already queued.
    const state = await request('GET_STATE').catch(() => null);
    if (!state?.counts?.queued) { statusLine.textContent = 'Type a search first, for example "dentists in Lahore".'; return; }
    const result = await request('START');
    statusLine.textContent = result?.ok ? 'Started the queued searches.' : `Could not start: ${result?.error || 'try again'}.`;
    await refresh();
    return;
  }
  const parsed = MTK.parseQuickQuery(text, locations.cities);
  if (!parsed.keyword) { statusLine.textContent = 'Add what to look for, for example "dentists in Lahore".'; return; }
  if (!parsed.cityName) { statusLine.textContent = `Add a place, for example "${parsed.keyword} in Lahore".`; return; }
  const cc = parsed.city?.country || fallbackCountry();
  const related = $('related').checked ? MTK.relatedKeywords(parsed.keyword, packs, 3) : [];
  const jobs = MTK.quickJobs({ keyword: parsed.keyword, city: parsed.cityName, region: parsed.city?.region || '', cc },
    { related, target: Number($('target').value) || 60, organic: lastSettings.sources?.googleSearch === true });
  startButton.disabled = true;
  try {
    const queued = await request('ADD_JOBS', { jobs });
    if (!queued?.ok) { statusLine.textContent = `Could not queue: ${queued?.error || 'try again'}.`; return; }
    await saveSettings({ lastCity: parsed.cityName, lastCountry: cc });
    const started = await request('START');
    const extra = jobs.length > 1 ? ` (+${jobs.length - 1} similar)` : '';
    const where = parsed.city ? parsed.cityName : `${parsed.cityName}, ${locations.countries[cc]?.name || cc}`;
    statusLine.textContent = started?.ok
      ? `${queued.added ? 'Started' : 'Already queued'}: ${parsed.keyword} in ${where}${extra}.`
      : `Queued, but could not start: ${started?.error || 'try again'}.`;
    $('query').value = '';
  } finally {
    startButton.disabled = false;
    await refresh();
  }
}

(async () => {
  try { locations = await (await fetch(chrome.runtime.getURL('config/locations.json'))).json(); } catch (_) { /* keep defaults */ }
  try { packs = (await (await fetch(chrome.runtime.getURL('config/packs.json'))).json()).packs || []; } catch (_) { packs = []; }
  try { renderPresets(await (await fetch(chrome.runtime.getURL('config/industries.json'))).json()); } catch (_) { /* chips are optional */ }
  // Provenance: the country collection runs from is set once, from the timezone.
  const stored = (await chrome.storage.local.get(['settings'])).settings || {};
  if (!stored.collectedFromCountry) {
    const detected = MTK.countryFromTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone, locations.countries);
    if (detected) await saveSettings({ collectedFromCountry: detected });
  }
  await refresh();
})();

startButton.addEventListener('click', () => void startFromQuery());
$('query').addEventListener('keydown', (event) => { if (event.key === 'Enter') void startFromQuery(); });
stopButton.addEventListener('click', async () => { await request('STOP'); await refresh(); });
$('tabs').addEventListener('change', () => void saveSettings({ maxTabs: Number($('tabs').value) || 2 }));
$('resume-block').addEventListener('click', async () => { await request('RESUME_AFTER_HUMAN'); await refresh(); });
$('go-to-block').addEventListener('click', () => void request('GO_TO_BLOCKED_TAB'));
for (const id of ['open-dashboard', 'open-dashboard-2']) $(id).addEventListener('click', () => { window.open(chrome.runtime.getURL('dashboard.html'), '_blank'); });
$('open-settings').addEventListener('click', () => { window.open(chrome.runtime.getURL('settings.html'), '_blank'); });
$('export-csv').addEventListener('click', async () => {
  const result = await request('EXPORT_CSV', { includeUnverified: false });
  $('export-status').textContent = result?.ok ? `CSV download started (${result.rows} rows).` : `Export failed: ${result?.error || 'unknown error'}`;
});
// The cooldown line ticks every second without a full state refresh behind it.
setInterval(() => { if (lastGuard?.cooldownUntil > Date.now()) $('guard').textContent = guardText(lastGuard); }, 1000);
chrome.storage.onChanged.addListener(() => void refresh());
setInterval(() => void refresh(), 5000);
