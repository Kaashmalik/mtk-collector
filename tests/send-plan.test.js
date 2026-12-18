'use strict';

// 1.4.0 Send to CRM: preview first (PLAN_SYNC), then a send that rebuilds the same plan
// (SEND_SYNC_PLAN). Modes: selected rows, every row matching the dashboard filters, and
// "new" (eligible rows never queued) for the side panel's one-tap button.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');

const root = path.resolve(__dirname, '..');
const scripts = ['shared.js', 'lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/dedupe.js',
  'lib/queue.js', 'lib/guard.js', 'lib/compliance.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js',
  'lib/sync.js', 'background.js'];
const configs = {};
for (const name of ['catalog.json', 'packs.json', 'scoring.json', 'industries.json', 'locations.json', 'campaigns.json'])
  configs[name] = JSON.parse(fs.readFileSync(path.join(root, `config/${name}`), 'utf8'));

function lead(id, overrides = {}) {
  return {
    lead_key: `pid:${id}`, place_id: id, name: `Shop ${id}`, category: 'Pharmacy', country_code: 'PK', city: 'Lahore',
    address: `${id} Main Road`, phone: '', phone_e164: `+92300${String(1000000 + id.length * 7919 + id.charCodeAt(0)).slice(-7)}`,
    freshness: 'fresh', lead_score: 80, lead_tier: 'A', first_seen: '2026-12-01T00:00:00.000Z', last_seen: '2026-12-13T00:00:00.000Z',
    query: { keyword: 'pharmacy' }, ...overrides
  };
}

async function setup({ connected = true, dnc = [] } = {}) {
  const posts = [];
  const fetchFn = async (url, options = {}) => {
    const file = String(url).split('/').pop();
    if (String(url).includes('config/') && configs[file]) return { ok: true, status: 200, json: async () => configs[file] };
    if (!options?.body) return { ok: true, status: 200, json: async () => ({ ok: true }) };
    const body = JSON.parse(options.body);
    posts.push(body);
    return { ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ ok: true, receipts: body.items.map((item) => ({ client_ref: item.maps.client_ref, outcome: 'created', revision: 1 })) }) };
  };
  const fake = createChrome();
  const { context } = loadSources(scripts, { fake, globals: { indexedDB: createIndexedDB(), fetch: fetchFn } });
  await fake.chrome.storage.local.set({ settings: {
    ...(connected ? { crm: { baseUrl: 'https://crm.example', token: 'mtkc_test' } } : {}), doNotContact: dnc } });
  const send = (message) => fake.chrome.runtime.sendMessage(message);
  return { context, send, posts };
}

async function seed(context) {
  await context.MTK.Store.saveLead(lead('ok-lahore'));
  await context.MTK.Store.saveLead(lead('ok-karachi', { city: 'Karachi', phone_e164: '+923009998877' }));
  await context.MTK.Store.saveLead(lead('no-contact', { phone_e164: '', email: '' }));
  await context.MTK.Store.saveLead(lead('blocked', { phone_e164: '+923001112222' }));
  await context.MTK.Store.saveLead(lead('search-row', { phone_e164: '+923003334444', source_kind: 'google_search', needs_review: true }));
}

test('the preview counts what goes and why the rest is held back, and queues nothing', async () => {
  const { context, send, posts } = await setup({ dnc: ['+923001112222'] });
  await seed(context);
  const plan = await send({ type: 'PLAN_SYNC', mode: 'new' });
  assert.equal(plan.ok, true);
  assert.equal(plan.connected, true);
  assert.equal(plan.considered, 5);
  assert.equal(plan.ready, 2);
  assert.equal(plan.skipped.no_contact, 1);
  assert.equal(plan.skipped.do_not_contact, 1);
  assert.equal(plan.skipped.review_first, 1);
  assert.equal(plan.keys, undefined, 'lead keys stay in the background');
  assert.equal((await context.MTK.Store.getAll('outbox')).length, 0, 'a preview never queues');
  assert.equal(posts.length, 0);
});

test('send all matching filters sends exactly what the table filter shows', async () => {
  const { context, send, posts } = await setup();
  await seed(context);
  const plan = await send({ type: 'PLAN_SYNC', mode: 'filters', filters: { city: 'Karachi' } });
  assert.equal(plan.considered, 1);
  assert.equal(plan.ready, 1);
  const result = await send({ type: 'SEND_SYNC_PLAN', mode: 'filters', filters: { city: 'Karachi' } });
  assert.equal(result.ok, true);
  assert.equal(result.queued, 1);
  assert.equal(result.sent, 1);
  assert.deepEqual(posts.flatMap((body) => body.items.map((item) => item.maps.client_ref)), ['pid:ok-karachi']);
  // Sent rows are not offered again.
  const again = await send({ type: 'PLAN_SYNC', mode: 'filters', filters: { city: 'Karachi' } });
  assert.equal(again.ready, 0);
  assert.equal(again.skipped.already_sent, 1);
});

test('selected rows may include a review-first row on purpose, never a do-not-contact one', async () => {
  const { context, send } = await setup({ dnc: ['+923001112222'] });
  await seed(context);
  const plan = await send({ type: 'PLAN_SYNC', mode: 'selected', leadKeys: ['pid:search-row', 'pid:blocked', 'pid:ok-lahore'] });
  assert.equal(plan.considered, 3);
  assert.equal(plan.ready, 2);
  assert.equal(plan.skipped.do_not_contact, 1);
  assert.equal(plan.skipped.review_first, 0);
});

test('the send rebuilds the plan: a row blocked after the preview is not sent', async () => {
  const { context, send, posts } = await setup();
  await seed(context);
  const preview = await send({ type: 'PLAN_SYNC', mode: 'new' });
  assert.equal(preview.ready, 3);
  const settings = (await context.chrome.storage.local.get(['settings'])).settings;
  await context.chrome.storage.local.set({ settings: { ...settings, doNotContact: ['+923009998877'] } });
  const result = await send({ type: 'SEND_SYNC_PLAN', mode: 'new' });
  assert.equal(result.queued, 2);
  assert.ok(!posts.flatMap((body) => body.items.map((item) => item.maps.client_ref)).includes('pid:ok-karachi'));
});

test('without a CRM connection the preview says so and the send queues nothing', async () => {
  const { context, send } = await setup({ connected: false });
  await seed(context);
  const plan = await send({ type: 'PLAN_SYNC', mode: 'new' });
  assert.equal(plan.connected, false);
  const result = await send({ type: 'SEND_SYNC_PLAN', mode: 'new' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'not_configured');
  assert.equal((await context.MTK.Store.getAll('outbox')).length, 0);
});

test('dashboard and side panel wire the preview-then-send flow', () => {
  const dashboard = fs.readFileSync(path.join(root, 'dashboard.html'), 'utf8');
  const dashboardJs = fs.readFileSync(path.join(root, 'dashboard.js'), 'utf8');
  const panel = fs.readFileSync(path.join(root, 'sidepanel.html'), 'utf8');
  const panelJs = fs.readFileSync(path.join(root, 'sidepanel.js'), 'utf8');
  for (const id of ['send-crm', 'send-crm-filtered', 'crm-preview', 'crm-confirm', 'crm-cancel']) assert.match(dashboard, new RegExp(`id="${id}"`));
  assert.match(dashboardJs, /PLAN_SYNC[\s\S]*SEND_SYNC_PLAN/);
  assert.match(panel, /id="send-new"/);
  assert.match(panelJs, /SEND_SYNC_PLAN', \{ mode: 'new' \}/);
});
