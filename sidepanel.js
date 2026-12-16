'use strict';

const statusNode = document.getElementById('status');
const startButton = document.getElementById('start');
const stopButton = document.getElementById('stop');
const countrySelect = document.getElementById('country');
const citySelect = document.getElementById('city');
let locations = null;
let queuedJob = null;

async function request(type, details = {}) {
  return chrome.runtime.sendMessage({ type, ...details });
}
function updateCities() {
  const cc = countrySelect.value;
  citySelect.replaceChildren(...locations.cities.filter((city) => city.country === cc).map((city) => {
    const option = document.createElement('option');
    option.value = city.id;
    option.textContent = city.name;
    option.dataset.cityName = city.name;
    return option;
  }));
}
// Preset buttons: one per industry, weight-ordered; a campaign lane can narrow the set.
function renderPresets(industries) {
  const presetsRow = document.getElementById('presets');
  presetsRow.replaceChildren(...industries
    .filter((industry) => industry.search)
    .sort((a, b) => Number(b.weight || 0) - Number(a.weight || 0))
    .map((industry) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'preset';
      button.textContent = industry.label;
      button.title = `${industry.label} → "${industry.search}" (${industry.product})`;
      button.addEventListener('click', () => {
        document.getElementById('keyword').value = industry.search;
        document.getElementById('queue-status').textContent = `Preset filled: ${industry.label} — choose a city, then Add to queue.`;
        citySelect.focus();
      });
      return button;
    }));
}
async function refresh() {
  const state = await request('GET_STATE');
  if (!state?.ok) return;
  const running = state.running === true;
  const quiet = state.quiet === true;
  statusNode.textContent = running ? (quiet ? 'Paused — outside collection hours' : 'Running') : 'Ready';
  startButton.disabled = running || state.counts.queued === 0;
  stopButton.disabled = !running;
  document.getElementById('counts').textContent = `${state.counts.leads} leads · ${state.counts.phones} phones · ${state.counts.websites} websites · ${state.counts.emails} emails · ${state.counts.queued} queued`;
  const guard = state.guard || {};
  lastGuard = guard;
  document.getElementById('guard').textContent = guardText(guard);
  renderJobs(state.jobs || []);
  const outbox = state.outbox || {};
  const crmBits = [outbox.sent && `${outbox.sent} sent`, (outbox.pending || 0) && `${outbox.pending} queued`, (outbox.failed || 0) && `${outbox.failed} failed`, outbox.auth_error && 'token rejected'].filter(Boolean);
  if (crmBits.length) document.getElementById('crm-status').textContent = `CRM outbox: ${crmBits.join(' · ')}.`;
  const banner = document.getElementById('challenge-banner');
  const goButton = document.getElementById('go-to-block');
  const challenge = state.challenge;
  if (guard.requiresHuman && challenge) {
    const kindText = challenge.kind === 'consent' ? 'A Google consent page needs you in the collection tab.' : challenge.kind === 'rate_limited' ? 'Google is rate-limiting this profile right now.' : 'A Google CAPTCHA/block page needs you in the collection tab.';
    banner.textContent = `${kindText}${challenge.solvedAt ? ' ✓ Solved detected — resume here once the cooldown ends.' : ''}${guard.cooldownUntil > Date.now() ? ` Cooldown ${formatRemaining(guard.cooldownUntil)} left.` : ''}`;
    banner.hidden = false;
    goButton.hidden = false;
  } else {
    banner.hidden = true;
    goButton.hidden = true;
  }
  document.getElementById('resume-block').disabled = !guard.requiresHuman || guard.cooldownUntil > Date.now() || (guard.stopForDay && guard.day === new Date().toISOString().slice(0, 10));
  const websiteEnabled = state.settings?.websiteEnrichment === true && await chrome.permissions.contains({ origins: ['https://*/*'] });
  document.getElementById('website-status').textContent = websiteEnabled ? 'On' : 'Off';
  document.getElementById('enable-websites').textContent = websiteEnabled ? 'Disable website enrichment' : 'Enable website enrichment';
  const searchSourceEnabled = state.settings?.sources?.googleSearch === true;
  document.getElementById('source-google-search').checked = searchSourceEnabled;
  document.getElementById('sources-status').textContent = searchSourceEnabled
    ? 'Organic search enabled: search jobs run review-first; staged rows never sync automatically.'
    : 'Organic search off: search jobs are refused until you enable them here.';
  const hours = state.settings?.activeHours || { enabled: false, start: '09:00', end: '21:00' };
  document.getElementById('active-hours-enabled').checked = hours.enabled === true;
  document.getElementById('active-start').value = hours.start || '09:00';
  document.getElementById('active-end').value = hours.end || '21:00';
}

function formatRemaining(until) {
  const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s` : `${seconds}s`;
}
function guardText(guard) {
  const blocks = Number(guard.blocksToday || 0) > 0 ? ` ${guard.blocksToday} block${guard.blocksToday > 1 ? 's' : ''} today.` : '';
  if (guard.stopForDay) return `Stopped for today after two block pages.${blocks}`;
  if (guard.cooldownUntil > Date.now()) return `Cooling down — ${formatRemaining(guard.cooldownUntil)} left.${blocks}`;
  if (guard.requiresHuman) return 'Resolve the open page yourself, then resume here.';
  return blocks.trim();
}
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
function problemText(code) {
  return typeof globalThis.MTK?.jobProblemText === 'function' ? globalThis.MTK.jobProblemText(code) : String(code || '');
}
function renderJobs(jobs) {
  const container = document.getElementById('jobs');
  if (!jobs.length) { container.innerHTML = '<p class="muted">No jobs yet. Add one below.</p>'; return; }
  container.replaceChildren(...jobs.map((job) => {
    const card = document.createElement('div');
    card.className = 'job';
    const target = Math.max(1, Number(job.target || 60));
    const pct = Math.min(100, Math.round((Number(job.collected || 0) / target) * 100));
    card.innerHTML = `<div class="job-row"><strong>${escapeHtml(job.keyword)} × ${escapeHtml(job.city)}</strong><span class="chip">${escapeHtml(job.status)}</span></div>` +
      `<div class="bar"><span style="width:${pct}%"></span></div>` +
      `<p class="meta">${job.collected}/${target} leads · page ${job.page}${job.attempts ? ` · attempt ${job.attempts}` : ''}</p>` +
      (job.last_error ? `<p class="error" title="${escapeHtml(job.last_error)}">${escapeHtml(problemText(job.last_error))}</p>` : '');
    const actions = document.createElement('div');
    actions.className = 'actions';
    if (['queued', 'running', 'paused'].includes(job.status)) {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', async () => { await request('CANCEL_JOB', { jobKey: job.job_key }); await refresh(); });
      actions.append(cancel);
    }
    if (job.status === 'paused' && job.active_tab_id) {
      const show = document.createElement('button');
      show.type = 'button';
      show.className = 'ghost';
      show.textContent = 'Show Maps window';
      show.addEventListener('click', async () => { await request('SHOW_JOB_TAB', { jobKey: job.job_key }); });
      actions.append(show);
    }
    if (['failed', 'cancelled', 'paused', 'partial'].includes(job.status)) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = job.status === 'partial' ? 'Continue' : 'Retry';
      retry.addEventListener('click', async () => { await request('RETRY_JOB', { jobKey: job.job_key }); await refresh(); });
      actions.append(retry);
    }
    if (actions.childElementCount) card.append(actions);
    return card;
  }));
}
let lastGuard = null;
// The cooldown line ticks every second without a full state refresh behind it.
setInterval(() => {
  if (lastGuard?.cooldownUntil > Date.now()) document.getElementById('guard').textContent = guardText(lastGuard);
}, 1000);

(async () => {
  locations = await (await fetch(chrome.runtime.getURL('config/locations.json'))).json();
  const industries = await (await fetch(chrome.runtime.getURL('config/industries.json'))).json();
  const campaigns = await (await fetch(chrome.runtime.getURL('config/campaigns.json'))).json();
  const industriesById = new Map(industries.map((industry) => [industry.id, industry]));
  const campaignSelect = document.getElementById('campaign');
  const campaignNote = document.getElementById('campaign-note');
  campaignSelect.replaceChildren(new Option('All industries (no lane)', 'all'), ...campaigns.map((campaign) => new Option(campaign.label, campaign.id)));
  // A campaign lane narrows the preset row to its industries, pins the country, and can
  // carry a hand-off note (the founders lane explains why Maps cannot collect it).
  campaignSelect.addEventListener('change', () => {
    const campaign = campaigns.find((entry) => entry.id === campaignSelect.value);
    renderPresets(campaign?.industries?.length ? campaign.industries.map((id) => industriesById.get(id)).filter(Boolean) : industries);
    if (campaign?.country && [...countrySelect.options].some((option) => option.value === campaign.country)) {
      countrySelect.value = campaign.country;
      updateCities();
      if (campaign.cities?.length === 1) citySelect.value = [...citySelect.options].find((option) => option.dataset.cityName === campaign.cities[0])?.value || citySelect.value;
    }
    campaignNote.textContent = campaign?.note || '';
    campaignNote.hidden = !campaign?.note;
  });
  renderPresets(industries);
  const fromCountry = document.getElementById('from-country');
  for (const [code, country] of Object.entries(locations.countries)) {
    const option = document.createElement('option');
    option.value = code;
    option.textContent = `${country.name} (${code})`;
    countrySelect.append(option);
    fromCountry.append(option.cloneNode(true));
  }
  const stored = await chrome.storage.local.get(['settings']);
  if (stored.settings?.collectedFromCountry) fromCountry.value = stored.settings.collectedFromCountry;
  fromCountry.addEventListener('change', async () => {
    const current = await chrome.storage.local.get(['settings']);
    await chrome.storage.local.set({ settings: { ...(current.settings || {}), collectedFromCountry: fromCountry.value } });
  });
  const crmUrl = document.getElementById('crm-url');
  const crmToken = document.getElementById('crm-token');
  const crmStatus = document.getElementById('crm-status');
  if (stored.settings?.crm?.baseUrl) crmUrl.value = stored.settings.crm.baseUrl;
  if (stored.settings?.crm?.token) crmToken.value = stored.settings.crm.token;
  crmStatus.textContent = stored.settings?.crm?.baseUrl && stored.settings?.crm?.token ? 'Saved. Test the connection to confirm.' : 'Not connected.';
  document.getElementById('crm-save').addEventListener('click', async () => {
    const baseUrl = String(crmUrl.value || '').trim().replace(/\/+$/, '');
    const token = String(crmToken.value || '').trim();
    if (!baseUrl || !token) { crmStatus.textContent = 'Enter the CRM address and your capture token.'; return; }
    // The CRM origin is optional-host: granted per connection, per user gesture.
    let origin = '';
    try { origin = new URL(/^https?:\/\//.test(baseUrl) ? baseUrl : `https://${baseUrl}`).origin; } catch (_) { crmStatus.textContent = 'That address does not look like a URL.'; return; }
    try {
      if (!(await chrome.permissions.contains({ origins: [`${origin}/*`] }))) await chrome.permissions.request({ origins: [`${origin}/*`] });
    } catch (_) { /* the request may be unavailable in some embeds; fetch then relies on the CRM's CORS */ }
    const current = await chrome.storage.local.get(['settings']);
    await chrome.storage.local.set({ settings: { ...(current.settings || {}), crm: { baseUrl, token } } });
    crmStatus.textContent = 'Saved. Test the connection to confirm.';
  });
  document.getElementById('crm-test').addEventListener('click', async () => {
    crmStatus.textContent = 'Testing…';
    const result = await request('CRM_TEST');
    // The CRM reports the collector snapshot it ships; an older CRM that does not know
    // the collector just confirms who you are.
    crmStatus.textContent = result?.ok
      ? `Connected as ${result.email} (${result.role}).${result.collectorVersion ? ` Collector on the CRM: ${result.collectorVersion}.` : ''}`
      : `Connection failed: ${result?.error || 'unknown error'}`;
  });
  document.getElementById('crm-sync').addEventListener('click', async () => {
    crmStatus.textContent = 'Syncing…';
    const result = await request('SYNC_ALL');
    crmStatus.textContent = result?.ok
      ? `Queued ${result.queued} leads · sent ${result.sent}${result.failed ? ` · ${result.failed} failed (will retry with backoff)` : ''}${result.rejected ? ` · ${result.rejected} rejected by the CRM (needs review)` : ''}.`
      : `Sync failed: ${result?.error || 'unknown error'}`;
  });
  countrySelect.addEventListener('change', updateCities);
  updateCities();
  // --- Guided suggestions (lead-engine plan §5.1): reviewed packs, editable chips ---
  const suggestSelect = document.getElementById('suggest-offering');
  const suggestMode = document.getElementById('suggest-mode');
  const suggestChips = document.getElementById('suggest-chips');
  const suggestNotes = document.getElementById('suggest-notes');
  const confirmButton = document.getElementById('confirm-campaign');
  let suggestedQueries = [];
  try {
    const catalog = await (await fetch(chrome.runtime.getURL('config/catalog.json'))).json();
    suggestSelect.replaceChildren(new Option('Choose an offering…', ''),
      ...catalog.offerings.filter((offering) => offering.sales_eligible).map((offering) => {
        const option = new Option(`${offering.name} (${offering.status})`, offering.id);
        option.title = offering.unsupported_maps || '';
        return option;
      }));
  } catch (_) { /* suggestions stay empty; the manual form still works */ }
  document.getElementById('suggest-searches').addEventListener('click', async () => {
    const city = locations.cities.find((entry) => entry.id === citySelect.value);
    if (!suggestSelect.value || !city) { suggestNotes.textContent = 'Choose an offering and a city first.'; return; }
    suggestedQueries = [];
    confirmButton.hidden = true;
    suggestChips.replaceChildren();
    suggestNotes.textContent = 'Suggesting…';
    const result = await request('SUGGEST_QUERIES', { offeringId: suggestSelect.value, cityId: city.id, mode: suggestMode.value });
    if (!result?.ok) { suggestNotes.textContent = result?.reason || 'Suggestions are unavailable right now.'; return; }
    suggestedQueries = result.queries || [];
    suggestChips.replaceChildren(...suggestedQueries.map((query, index) => {
      const label = document.createElement('label');
      label.className = 'preset';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = true;
      checkbox.dataset.index = String(index);
      const text = document.createElement('span');
      text.textContent = query.source === 'google_search' ? `${query.keyword} · Search` : query.keyword;
      label.title = query.reason || '';
      label.append(checkbox, text);
      return label;
    }));
    const notes = [];
    if (result.offering?.claims_notes) notes.push(result.offering.claims_notes);
    if (result.warnings?.length) notes.push(...result.warnings);
    if (result.exclusions?.length) notes.push(`Fit filters — not suitable without review: ${result.exclusions.join('; ')}`);
    if (result.qualifications?.length) notes.push(`Qualification questions: ${result.qualifications.join(' ')}`);
    suggestNotes.textContent = notes.join(' ');
    confirmButton.hidden = !suggestedQueries.length;
  });
  confirmButton.addEventListener('click', async () => {
    const city = locations.cities.find((entry) => entry.id === citySelect.value);
    const chosen = [...suggestChips.querySelectorAll('input:checked')].map((input) => suggestedQueries[Number(input.dataset.index)]).filter(Boolean);
    if (!chosen.length || !city) { suggestNotes.textContent = 'Tick at least one keyword.'; return; }
    const jobs = chosen.map((query) => MTK.jobFromSuggestion(query, city, document.getElementById('target').value));
    const queued = await request('ADD_JOBS', { jobs });
    if (!queued?.ok) suggestNotes.textContent = `Queueing failed: ${queued?.error || 'try again'}.`;
    else {
      const parts = [`Queued ${queued.added} new job${queued.added === 1 ? '' : 's'}`];
      const already = jobs.length - queued.added - (queued.skipped || 0);
      if (already > 0) parts.push(`${already} already in the queue`);
      if (queued.skipped) parts.push(`${queued.skipped} skipped because Organic Search is off`);
      suggestNotes.textContent = `${parts.join(', ')}.`;
      startButton.disabled = false;
    }
    confirmButton.hidden = true;
    await refresh();
  });
  await refresh();
})();
document.getElementById('open-dashboard').addEventListener('click', () => { window.open(chrome.runtime.getURL('dashboard.html'), '_blank'); });

document.getElementById('add-job').addEventListener('click', async () => {
  const keyword = document.getElementById('keyword').value.trim();
  const city = locations.cities.find((entry) => entry.id === citySelect.value);
  if (!keyword || !city) { document.getElementById('queue-status').textContent = 'Enter a keyword and choose a city.'; return; }
  queuedJob = { keyword, city: city.name, region: city.region, cc: city.country,
    source: document.getElementById('job-source').value, target: Number(document.getElementById('target').value) || 60 };
  const result = await request('ADD_JOBS', { jobs: [queuedJob] });
  document.getElementById('queue-status').textContent = result?.skipped
    ? 'Source disabled — enable Organic Search under Optional sources first.'
    : result?.ok ? `${keyword} × ${city.name}: ${result.added ? 'queued' : 'already in queue'}.` : `Queue failed: ${result?.error || 'unknown'}`;
  startButton.disabled = false;
  await refresh();
});
startButton.addEventListener('click', async () => {
  await request('START');
  queuedJob = null;
  await refresh();
});
stopButton.addEventListener('click', async () => { await request('STOP'); await refresh(); });
document.getElementById('resume-block').addEventListener('click', async () => { await request('RESUME_AFTER_HUMAN'); await refresh(); });
document.getElementById('go-to-block').addEventListener('click', async () => { await request('GO_TO_BLOCKED_TAB'); });
document.getElementById('export-csv').addEventListener('click', async () => {
  const includeUnverified = document.getElementById('include-unverified').checked;
  const result = await request('EXPORT_CSV', { includeUnverified });
  document.getElementById('export-status').textContent = result?.ok ? `CSV download started (${result.rows} eligible rows${includeUnverified ? ', unverified included' : ''}).` : `CSV export failed: ${result?.error || 'unknown error'}`;
});
document.getElementById('export-json').addEventListener('click', async () => {
  const result = await request('EXPORT_JSON');
  document.getElementById('export-status').textContent = result?.ok ? `Backup download started (${result.leads} leads).` : `Backup failed: ${result?.error || 'unknown error'}`;
});
document.getElementById('restore-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const backup = JSON.parse(await file.text());
    if (!window.confirm('Stop collection and wait for CRM sync to finish before restoring. Replace local collector data? A safety backup download will start first. Unsent CRM items and your current CRM connection will be kept.')) return;
    const result = await request('RESTORE_BACKUP', { backup });
    document.getElementById('export-status').textContent = result?.ok
      ? [`Restored ${result.leads} leads.`, result.undeliveredKept ? `Kept ${result.undeliveredKept} unsent CRM items.` : '',
        result.crmTokenNeeded ? 'Backups never hold your capture token; reconnect under CRM connection.' : ''].filter(Boolean).join(' ')
      : `Restore failed: ${result?.error || 'invalid backup'}`;
    await refresh();
  } catch (error) { document.getElementById('export-status').textContent = `Restore failed: ${error.message}`; }
  finally { event.target.value = ''; }
});
document.getElementById('dnc-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const entries = (await file.text()).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 50_000);
    const stored = await chrome.storage.local.get(['settings']);
    await chrome.storage.local.set({ settings: { ...(stored.settings || {}), doNotContact: entries } });
    document.getElementById('dnc-status').textContent = `Imported ${entries.length} local exclusion entries.`;
  } catch (error) { document.getElementById('dnc-status').textContent = `Import failed: ${error.message}`; }
  finally { event.target.value = ''; }
});
document.getElementById('enable-websites').addEventListener('click', async () => {
  const stored = await chrome.storage.local.get(['settings']);
  const currentlyEnabled = stored.settings?.websiteEnrichment === true;
  let granted = await chrome.permissions.contains({ origins: ['https://*/*'] });
  if (!currentlyEnabled && !granted) granted = await chrome.permissions.request({ origins: ['https://*/*'] });
  await chrome.storage.local.set({ settings: { ...(stored.settings || {}), websiteEnrichment: !currentlyEnabled && granted } });
  document.getElementById('website-status').textContent = !currentlyEnabled && granted ? 'On' : 'Off';
  await refresh();
});
async function saveSources() {
  const stored = await chrome.storage.local.get(['settings']);
  const sources = { ...(stored.settings?.sources || {}), googleSearch: document.getElementById('source-google-search').checked };
  await chrome.storage.local.set({ settings: { ...(stored.settings || {}), sources } });
  document.getElementById('sources-status').textContent = sources.googleSearch
    ? 'Organic search enabled: search jobs run review-first; staged rows never sync automatically.'
    : 'Organic search off: queued search jobs stay parked until you enable them again.';
}
document.getElementById('source-google-search').addEventListener('change', () => void saveSources());
async function saveActiveHours() {
  const stored = await chrome.storage.local.get(['settings']);
  const activeHours = {
    enabled: document.getElementById('active-hours-enabled').checked,
    start: document.getElementById('active-start').value || '09:00',
    end: document.getElementById('active-end').value || '21:00'
  };
  await chrome.storage.local.set({ settings: { ...(stored.settings || {}), activeHours } });
  document.getElementById('hours-status').textContent = activeHours.enabled ? `Collection limited to ${activeHours.start}–${activeHours.end} local time.` : 'Collection window disabled — runs any time.';
}
for (const id of ['active-hours-enabled', 'active-start', 'active-end']) document.getElementById(id).addEventListener('change', () => void saveActiveHours());
chrome.storage.onChanged.addListener(() => void refresh());
setInterval(() => void refresh(), 5000);
