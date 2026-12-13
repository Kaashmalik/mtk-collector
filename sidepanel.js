'use strict';

const statusNode = document.getElementById('status');
const startButton = document.getElementById('start');
const stopButton = document.getElementById('stop');

async function refresh() {
  const state = await chrome.storage.local.get(['running', 'stats']);
  const running = state.running === true;
  statusNode.textContent = running ? 'Running' : 'Ready';
  startButton.disabled = running;
  stopButton.disabled = !running;
  const stats = state.stats || { leads: 0, jobs: 0 };
  document.getElementById('counts').textContent = `${stats.leads || 0} leads · ${stats.jobs || 0} jobs`;
}

startButton.addEventListener('click', async () => {
  await chrome.storage.local.set({ running: true });
  await refresh();
});
stopButton.addEventListener('click', async () => {
  await chrome.storage.local.set({ running: false });
  await refresh();
});
void refresh();
