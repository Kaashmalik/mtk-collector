'use strict';

// Settings page (1.3.0): everything that used to crowd the side panel. Behaviour is
// unchanged from 1.2.0; only the place moved.
const $ = (id) => document.getElementById(id);
async function request(type, details = {}) {
  return chrome.runtime.sendMessage({ type, ...details });
}
async function getSettings() {
  return (await chrome.storage.local.get(['settings'])).settings || {};
}
async function saveSettings(changes) {
  await chrome.storage.local.set({ settings: { ...(await getSettings()), ...changes } });
}

async function refresh() {
  const settings = await getSettings();
  const websiteEnabled = settings.websiteEnrichment === true && await chrome.permissions.contains({ origins: ['https://*/*'] });
  $('website-status').textContent = websiteEnabled ? 'On' : 'Off';
  $('enable-websites').textContent = websiteEnabled ? 'Turn off' : 'Turn on';
  $('auto-sync').checked = settings.autoSync !== false;
  const searchOn = settings.sources?.googleSearch === true;
  $('source-google-search').checked = searchOn;
  $('sources-status').textContent = searchOn ? 'On: Start also queues one web search, kept for your review.' : 'Off.';
  const hours = settings.activeHours || { enabled: false, start: '09:00', end: '21:00' };
  $('active-hours-enabled').checked = hours.enabled === true;
  $('active-start').value = hours.start || '09:00';
  $('active-end').value = hours.end || '21:00';
  $('hours-status').textContent = hours.enabled ? `Collecting only ${hours.start}–${hours.end} local time.` : 'Collects at any time.';
  const state = await request('GET_STATE').catch(() => null);
  const outbox = state?.outbox || {};
  const bits = [outbox.sent && `${outbox.sent} sent`, outbox.pending && `${outbox.pending} waiting`, outbox.failed && `${outbox.failed} retrying`, outbox.auth_error && 'token rejected'].filter(Boolean);
  if (bits.length && settings.crm?.token) $('crm-status').textContent = `Connected. Outbox: ${bits.join(' · ')}.`;
}

(async () => {
  const locations = await (await fetch(chrome.runtime.getURL('config/locations.json'))).json();
  const fromCountry = $('from-country');
  fromCountry.replaceChildren(new Option('Not set', ''), ...Object.entries(locations.countries).map(([code, country]) => new Option(`${country.name} (${code})`, code)));
  const settings = await getSettings();
  fromCountry.value = settings.collectedFromCountry || '';
  fromCountry.addEventListener('change', () => void saveSettings({ collectedFromCountry: fromCountry.value }));
  if (settings.crm?.baseUrl) $('crm-url').value = settings.crm.baseUrl;
  if (settings.crm?.token) $('crm-token').value = settings.crm.token;
  $('crm-status').textContent = settings.crm?.baseUrl && settings.crm?.token ? 'Saved. Press Test to confirm.' : 'Not connected.';
  await refresh();
})();

$('crm-save').addEventListener('click', async () => {
  const status = $('crm-status');
  const baseUrl = String($('crm-url').value || '').trim().replace(/\/+$/, '');
  const token = String($('crm-token').value || '').trim();
  if (!baseUrl || !token) { status.textContent = 'Enter the CRM address and your capture token.'; return; }
  // The CRM origin is an optional host permission: granted per connection, per click.
  let origin = '';
  try { origin = new URL(/^https?:\/\//.test(baseUrl) ? baseUrl : `https://${baseUrl}`).origin; } catch (_) { status.textContent = 'That address does not look like a URL.'; return; }
  try {
    if (!(await chrome.permissions.contains({ origins: [`${origin}/*`] }))) await chrome.permissions.request({ origins: [`${origin}/*`] });
  } catch (_) { /* fetch then relies on the CRM's CORS */ }
  await saveSettings({ crm: { baseUrl, token } });
  status.textContent = 'Saved. Press Test to confirm.';
});
$('auto-sync').addEventListener('change', () => void saveSettings({ autoSync: $('auto-sync').checked }));
$('crm-test').addEventListener('click', async () => {
  $('crm-status').textContent = 'Testing…';
  const result = await request('CRM_TEST');
  $('crm-status').textContent = result?.ok
    ? `Connected as ${result.email} (${result.role}).${result.collectorVersion ? ` Collector on the CRM: ${result.collectorVersion}.` : ''}`
    : `Connection failed: ${result?.error || 'unknown error'}`;
});
$('crm-sync').addEventListener('click', async () => {
  $('crm-status').textContent = 'Syncing…';
  const result = await request('SYNC_ALL');
  $('crm-status').textContent = result?.ok
    ? `Queued ${result.queued} leads · sent ${result.sent}${result.failed ? ` · ${result.failed} failed (will retry)` : ''}${result.rejected ? ` · ${result.rejected} rejected by the CRM (needs review)` : ''}.`
    : `Sync failed: ${result?.error || 'unknown error'}`;
});
$('enable-websites').addEventListener('click', async () => {
  const settings = await getSettings();
  const currentlyEnabled = settings.websiteEnrichment === true;
  let granted = await chrome.permissions.contains({ origins: ['https://*/*'] });
  if (!currentlyEnabled && !granted) granted = await chrome.permissions.request({ origins: ['https://*/*'] });
  await saveSettings({ websiteEnrichment: !currentlyEnabled && granted });
  await refresh();
});
$('source-google-search').addEventListener('change', async () => {
  const settings = await getSettings();
  await saveSettings({ sources: { ...(settings.sources || {}), googleSearch: $('source-google-search').checked } });
  await refresh();
});
for (const id of ['active-hours-enabled', 'active-start', 'active-end']) {
  $(id).addEventListener('change', async () => {
    await saveSettings({ activeHours: { enabled: $('active-hours-enabled').checked, start: $('active-start').value || '09:00', end: $('active-end').value || '21:00' } });
    await refresh();
  });
}
$('export-csv').addEventListener('click', async () => {
  const includeUnverified = $('include-unverified').checked;
  const result = await request('EXPORT_CSV', { includeUnverified });
  $('export-status').textContent = result?.ok ? `CSV download started (${result.rows} rows${includeUnverified ? ', unchecked included' : ''}).` : `CSV export failed: ${result?.error || 'unknown error'}`;
});
$('export-json').addEventListener('click', async () => {
  const result = await request('EXPORT_JSON');
  $('export-status').textContent = result?.ok ? `Backup download started (${result.leads} leads).` : `Backup failed: ${result?.error || 'unknown error'}`;
});
$('restore-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const backup = JSON.parse(await file.text());
    if (!window.confirm('Stop collection and wait for CRM sync to finish before restoring. Replace local collector data? A safety backup download will start first. Unsent CRM items and your current CRM connection will be kept.')) return;
    const result = await request('RESTORE_BACKUP', { backup });
    $('export-status').textContent = result?.ok
      ? [`Restored ${result.leads} leads.`, result.undeliveredKept ? `Kept ${result.undeliveredKept} unsent CRM items.` : '',
        result.crmTokenNeeded ? 'Backups never hold your capture token; reconnect under Send to CRM.' : ''].filter(Boolean).join(' ')
      : `Restore failed: ${result?.error || 'invalid backup'}`;
  } catch (error) { $('export-status').textContent = `Restore failed: ${error.message}`; }
  finally { event.target.value = ''; }
});
$('dnc-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const entries = (await file.text()).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 50_000);
    await saveSettings({ doNotContact: entries });
    $('dnc-status').textContent = `Imported ${entries.length} entries.`;
  } catch (error) { $('dnc-status').textContent = `Import failed: ${error.message}`; }
  finally { event.target.value = ''; }
});
