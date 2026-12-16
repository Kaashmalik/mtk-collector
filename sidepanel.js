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
      (job.last_error ? `<p class="error">${escapeHtml(job.last_error)}</p>` : '');
    const actions = document.createElement('div');
    actions.className = 'actions';
    if (['queued', 'running', 'paused'].includes(job.status)) {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', async () => { await request('CANCEL_JOB', { jobKey: job.job_key }); await refresh(); });
      actions.append(cancel);
    }
    if (['failed', 'cancelled'].includes(job.status)) {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.textContent = 'Requeue';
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
  // Campaign presets: one button per industry, ordered by scoring weight. Clicking one
  // prefills the keyword form (industries.json now carries an explicit search keyword).
  const industries = await (await fetch(chrome.runtime.getURL('config/industries.json'))).json();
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
  countrySelect.addEventListener('change', updateCities);
  updateCities();
  await refresh();
})();
document.getElementById('open-dashboard').addEventListener('click', () => { window.open(chrome.runtime.getURL('dashboard.html'), '_blank'); });

document.getElementById('add-job').addEventListener('click', async () => {
  const keyword = document.getElementById('keyword').value.trim();
  const city = locations.cities.find((entry) => entry.id === citySelect.value);
  if (!keyword || !city) { document.getElementById('queue-status').textContent = 'Enter a keyword and choose a city.'; return; }
  queuedJob = { keyword, city: city.name, region: city.region, cc: city.country, target: Number(document.getElementById('target').value) || 60 };
  await request('ADD_JOBS', { jobs: [queuedJob] });
  document.getElementById('queue-status').textContent = `${keyword} × ${city.name} queued.`;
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
    if (!window.confirm('Restore this backup and replace the current local collector data?')) return;
    const result = await request('RESTORE_BACKUP', { backup });
    document.getElementById('export-status').textContent = result?.ok ? `Restored ${result.leads} leads.` : `Restore failed: ${result?.error || 'invalid backup'}`;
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
