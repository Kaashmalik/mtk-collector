'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createChrome, loadSource, loadSources } = require('./harness');

const root = path.resolve(__dirname, '..');

test('MV3 manifest has local-only required permissions and shell entrypoints', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.equal(manifest.side_panel.default_path, 'sidepanel.html');
  assert.deepEqual(manifest.permissions, ['storage', 'alarms', 'tabs', 'scripting', 'sidePanel', 'offscreen', 'downloads', 'notifications', 'unlimitedStorage']);
  assert.ok(!JSON.stringify(manifest).match(/zyte|openai|facebook\.com|instagram\.com|linkedin\.com/i));
  assert.ok(manifest.icons && manifest.icons['128'] === 'icons/icon128.png');
  assert.equal(manifest.minimum_chrome_version, '114');
  // Dashboard shell: every referenced asset exists and the page script has no remote URLs.
  for (const file of ['dashboard.html', 'dashboard.css', 'dashboard.js']) assert.ok(fs.existsSync(path.join(root, file)), `${file} must exist`);
  const dashboardHtml = fs.readFileSync(path.join(root, 'dashboard.html'), 'utf8');
  const dashboardScripts = [...dashboardHtml.matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(dashboardScripts.length >= 3, 'dashboard loads its own logic and lib scripts');
  for (const script of dashboardScripts) assert.ok(fs.existsSync(path.join(root, script)), `dashboard script ${script} must exist`);
  assert.ok(!/https?:\/\//.test(dashboardHtml), 'no remote resources in the dashboard shell');
  assert.ok(!/https?:\/\/(?!www\.w3\.org)/.test(fs.readFileSync(path.join(root, 'dashboard.js'), 'utf8').replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '')), 'no remote calls from dashboard.js');
  // Sync + compliance are wired into every context that needs them.
  const backgroundHead = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
  assert.ok(backgroundHead.includes("'lib/compliance.js'") && backgroundHead.includes("'lib/sync.js'"), 'the service worker imports compliance and sync');
  const offscreenHtml = fs.readFileSync(path.join(root, 'offscreen.html'), 'utf8');
  assert.ok(offscreenHtml.indexOf('lib/compliance.js') < offscreenHtml.indexOf('lib/parse-website.js'), 'offscreen loads the compliance guard before the parser');
});

test('fake Chrome supports durable storage, alarm, and tab operations', async () => {
  const { chrome, state } = createChrome();
  await chrome.storage.local.set({ sample: { count: 2 } });
  assert.deepEqual(await chrome.storage.local.get('sample'), { sample: { count: 2 } });
  await chrome.alarms.create('tick', { periodInMinutes: 0.5 });
  assert.equal((await chrome.alarms.getAll())[0].name, 'tick');
  const tab = await chrome.tabs.create({ url: 'https://www.google.com/search?q=test' });
  assert.equal((await chrome.tabs.get(tab.id)).url, tab.url);
  assert.equal(state.tabs.size, 1);
});

test('shared waitFor resolves once predicate becomes true', async () => {
  const fake = createChrome();
  const { context } = loadSource('shared.js', { fake });
  let attempts = 0;
  assert.equal(await context.MTK.waitFor(() => ++attempts > 2, { timeoutMs: 2000, intervalMs: 2 }), true);
});

test('background responds to ping and creates its recurring alarm', async () => {
  const fake = createChrome();
  const MTK = { createBackup: (data) => data, Store: { async getAll() { return []; }, async releaseTasks() { return 0; } } };
  loadSource('background.js', { fake, globals: { MTK } });
  const response = await fake.chrome.runtime.sendMessage({ type: 'PING' });
  assert.equal(JSON.stringify(response), JSON.stringify({ ok: true, version: '1.3.1' }));
  // The version handshake: PING, the X-MTK-Capture-Version header the CRM records and
  // the manifest must all agree, or the CRM shows a stale "collector on the CRM" version.
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, response.version, 'manifest version matches the PING handshake');
  assert.equal((await fake.chrome.alarms.getAll())[0].name, 'mtk-collector-tick');
});

test('content script recognizes block pages without interacting with them', () => {
  const fake = createChrome();
  const { context } = loadSources(['lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'content.js'], {
    fake,
    globals: { location: { href: 'https://www.google.com/sorry/index' }, document: { querySelector: () => null, body: { innerText: '' } } }
  });
  assert.equal(context.MTKContent.detectBlock(), true);
});

test('ported configs retain all markets, cities, and industry entries', () => {
  const locations = JSON.parse(fs.readFileSync(path.join(root, 'config/locations.json'), 'utf8'));
  const industries = JSON.parse(fs.readFileSync(path.join(root, 'config/industries.json'), 'utf8'));
  assert.equal(Object.keys(locations.countries).length, 6);
  assert.equal(locations.cities.length, 24);
  assert.equal(industries.length, 12);
  assert.ok(industries.every((entry) => entry.tags.length && entry.pitch));
});
