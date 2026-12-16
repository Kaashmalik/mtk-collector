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
  statusNode.textContent = running ? 'Running' : 'Ready';
  startButton.disabled = running || state.counts.queued === 0;
  stopButton.disabled = !running;
  document.getElementById('counts').textContent = `${state.counts.leads} leads · ${state.counts.phones} phones · ${state.counts.websites} websites · ${state.counts.emails} emails · ${state.counts.queued} queued`;
  const guard = state.guard || {};
  document.getElementById('guard').textContent = guard.stopForDay ? 'Stopped for today after two block pages.' : guard.cooldownUntil > Date.now() ? `Cooling down until ${new Date(guard.cooldownUntil).toLocaleTimeString()}` : guard.requiresHuman ? 'Resolve the open page yourself, then resume here.' : '';
  document.getElementById('resume-block').disabled = !guard.requiresHuman || guard.cooldownUntil > Date.now() || (guard.stopForDay && guard.day === new Date().toISOString().slice(0, 10));
  const websiteEnabled = state.settings?.websiteEnrichment === true && await chrome.permissions.contains({ origins: ['https://*/*'] });
  document.getElementById('website-status').textContent = websiteEnabled ? 'On' : 'Off';
  document.getElementById('enable-websites').textContent = websiteEnabled ? 'Disable website enrichment' : 'Enable website enrichment';
}

(async () => {
  locations = await (await fetch(chrome.runtime.getURL('config/locations.json'))).json();
  for (const [code, country] of Object.entries(locations.countries)) {
    const option = document.createElement('option');
    option.value = code;
    option.textContent = `${country.name} (${code})`;
    countrySelect.append(option);
  }
  countrySelect.addEventListener('change', updateCities);
  updateCities();
  await refresh();
})();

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
chrome.storage.onChanged.addListener(() => void refresh());
setInterval(() => void refresh(), 5000);
