'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const { createIndexedDB, IDBKeyRange } = require('./fake-indexeddb');
const { loadSources, createChrome } = require('./harness');
const scripts = ['shared.js', 'lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js',
  'lib/parse-card.js', 'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/compliance.js',
  'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js', 'background.js'];
function setup() {
  const fake = createChrome(), indexedDB = createIndexedDB();
  const { context } = loadSources(scripts, { fake, globals: { indexedDB, IDBKeyRange } });
  return { fake, indexedDB, MTK: context.MTK, send: (message) => fake.chrome.runtime.sendMessage(message) };
}
test('P8: 10k leads page in bounded indexed cursors, never full-load leads or outbox', async (t) => {
  const { MTK, send } = setup();
  const db = await MTK.Store.open();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('leads', 'readwrite');
    tx.oncomplete = resolve; tx.onabort = reject;
    for (let i = 0; i < 10000; i++) tx.objectStore('leads').put(MTK.pageLead({
      lead_key: `p:${String(i).padStart(5, '0')}`, name: `Business ${i}`, lead_score: i % 100,
      city: i % 2 ? 'Lahore' : 'Karachi' }));
  });
  const original = db.transaction.bind(db);
  db.transaction = (...args) => {
    const tx = original(...args), objectStore = tx.objectStore.bind(tx);
    tx.objectStore = (name) => {
      const store = objectStore(name);
      if (['leads', 'outbox'].includes(name)) store.getAll = () => { throw new Error('forbidden full load'); };
      return store;
    };
    return tx;
  };
  const started = performance.now();
  const first = await send({ type: 'LIST_LEADS' });
  t.diagnostic(`10k fixture first page: ${(performance.now() - started).toFixed(1)} ms (Node fake-IDB, not pilot hardware)`);
  assert.equal(first.ok, true);
  assert.equal(first.leads.length, 100);
  assert.equal(first.total, 10000);
  assert.ok(first.scanned <= 101);
  assert.ok(first.nextCursor);
  const second = await send({ type: 'LIST_LEADS', cursor: first.nextCursor });
  assert.equal(second.leads.length, 100);
  assert.equal(new Set([...first.leads, ...second.leads].map((r) => r.lead_key)).size, 200,
    'tie scores must not repeat or skip records');
  assert.ok(second.scanned <= 101, 'continuation seeks rather than walking from the beginning');
});
test('P8: cursor fingerprints bind filters/sort and reject mutations rather than skipping pages', async () => {
  const { MTK, send } = setup();
  for (let i = 0; i < 105; i++) await MTK.Store.saveLead({ lead_key: `p:${i}`, name: `Business ${i}`, city: i % 2 ? 'Lahore' : 'Karachi' });
  const first = await send({ type: 'LIST_LEADS' });
  const changed = await send({ type: 'LIST_LEADS', cursor: first.nextCursor, filters: { city: 'Lahore' } });
  assert.equal(changed.ok, false);
  assert.match(changed.error, /cursor/);
  await MTK.Store.deleteLead('p:0');
  const stale = await send({ type: 'LIST_LEADS', cursor: first.nextCursor });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /cursor_stale/);
  const filtered = await send({ type: 'LIST_LEADS', filters: { city: 'Lahore' } });
  assert.ok(filtered.leads.every((r) => r.city === 'Lahore'));
  assert.equal(filtered.leads.length, 52);
});
test('P8: filters are worker-side; outbox badges are payload-free and review filters are honest', async () => {
  const { MTK, send } = setup();
  await MTK.Store.saveLead({ lead_key: 'r:1', name: 'Review', needs_review: true, source_kind: 'approved_list', phone_e164: '+923001234567' });
  await MTK.Store.saveLead({ lead_key: 'r:2', name: 'Ready' });
  await MTK.Store.saveOutboxEntry({ lead_key: 'r:1', status: 'rejected', last_error: 'protected_field', payload: { secret: true } });
  const page = await send({ type: 'LIST_LEADS', filters: { review: true, source: 'approved_list', delivery: 'rejected' } });
  assert.equal(page.leads.length, 1);
  assert.equal(page.outbox[0].status, 'rejected');
  assert.equal(page.outbox[0].payload, undefined);
  assert.equal(page.outbox[0].last_error, 'protected_field');
});
test('P8: saved filter templates survive reload without storing arbitrary secrets', async () => {
  const { send, fake } = setup();
  const saved = await send({ type: 'SAVE_DASHBOARD_VIEW', name: 'Review lists', filters: { source: 'approved_list', review: true, token: 'secret' }, sort: { key: 'name', dir: 1 } });
  assert.equal(saved.ok, true);
  const views = await send({ type: 'GET_DASHBOARD_VIEWS' });
  assert.equal(views.views.length, 1);
  assert.equal(views.views[0].filters.source, 'approved_list');
  assert.equal(views.views[0].filters.token, undefined);
  assert.ok((await fake.chrome.storage.local.get(['dashboardViews'])).dashboardViews);
});
test('P8: UI uses bounded paging, debounced filters, keyboard evidence drawer and local icon tokens', () => {
  const js = fs.readFileSync(require.resolve('../dashboard.js'), 'utf8');
  const html = fs.readFileSync(require.resolve('../dashboard.html'), 'utf8');
  const css = fs.readFileSync(require.resolve('../dashboard.css'), 'utf8');
  assert.match(js, /nextCursor/);
  assert.match(js, /requestSequence/);
  assert.match(js, /setTimeout[\s\S]*250/);
  assert.match(js, /Escape/);
  assert.match(js, /conflicts/);
  assert.match(js, /crm_revision/);
  assert.match(html, /saved-view/);
  assert.match(html, /aria-labelledby="drawer-name"/);
  assert.match(css, /focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
  assert.ok(fs.existsSync(require.resolve('../icons/ui.svg')));
});
test('P8: sparse filters return honest bounded partial segments and delivery changes stale cursors', async () => {
  const { MTK, send } = setup();
  const db = await MTK.Store.open();
  await new Promise((resolve) => {
    const tx = db.transaction('leads', 'readwrite'); tx.oncomplete = resolve;
    for (let i = 0; i < 1100; i++) tx.objectStore('leads').put(MTK.pageLead({ lead_key: `x:${i}`, name: 'Company' }));
  });
  const first = await send({ type: 'LIST_LEADS', filters: { city: 'Not present' } });
  assert.equal(first.leads.length, 0);
  assert.equal(first.partial, true);
  assert.equal(first.scanned, 1000);
  const rest = await send({ type: 'LIST_LEADS', filters: { city: 'Not present' }, cursor: first.nextCursor });
  assert.equal(rest.nextCursor, null);
  await MTK.Store.saveOutboxEntry({ lead_key: 'x:1', status: 'sent' });
  assert.match((await send({ type: 'LIST_LEADS', filters: { city: 'Not present' }, cursor: first.nextCursor })).error, /cursor_stale/);
});
test('P8: frozen sync observations retain list attribution without pretending legacy CRM stores it', () => {
  const { MTK } = setup();
  const item = MTK.Sync.mapsItem({ lead_key: 'list:1', revision: 2, name: 'Organisation',
    source_kind: 'approved_list', source_id: 'registry:1', source_license: 'Permitted-use terms',
    source_conditions: 'No resale', source_retention: '30 days', import_row: 5,
    needs_review: true, field_sources: { name: { v: 'Organisation', src: 'approved_list', conf: 0.5 } } });
  assert.equal(item.observation.import_lineage.conditions, 'No resale');
  assert.equal(item.observation.evidence[0].value, 'Organisation');
  assert.equal(item.observation.needs_review, true);
  assert.equal(item.maps.google_maps_url, '', 'a list row never gets a fabricated Maps URL');
  const reasons = MTK.exportReasons({ name: 'A', lead_tier: 'C', freshness: 'unverified' });
  assert.ok(reasons.includes('no_usable_contact'));
  assert.ok(reasons.includes('unverified_or_stale'));
  assert.equal(MTK.exportReasons({ name: 'Blocked' }, ['Blocked'], { selected: true })[0], 'do_not_contact');
});
