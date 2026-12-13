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
  document.getElementById('counts').textContent = `${state.counts.leads} leads · ${state.counts.queued} queued · ${state.counts.jobs} jobs`;
  const guard = state.guard || {};
  document.getElementById('guard').textContent = guard.stopForDay ? 'Stopped for today after two block pages.' : guard.cooldownUntil > Date.now() ? `Cooling down until ${new Date(guard.cooldownUntil).toLocaleTimeString()}` : guard.requiresHuman ? 'Resolve the open page yourself, then resume here.' : '';
  document.getElementById('resume-block').disabled = !guard.requiresHuman || guard.cooldownUntil > Date.now() || (guard.stopForDay && guard.day === new Date().toISOString().slice(0, 10));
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
chrome.storage.onChanged.addListener(() => void refresh());
setInterval(() => void refresh(), 5000);
