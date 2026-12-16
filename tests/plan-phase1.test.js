'use strict';

// Regressions for phase1-correctness-data-safety.txt and its data-safety edge cases.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');
const { createDocument } = require('./fixture-dom');
const core = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
  'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/parse-panel.js',
  'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js'];
const plain = (value) => JSON.parse(JSON.stringify(value));
const lead = (extra = {}) => ({
  lead_key: 'pid:a', place_id: 'a', name: 'Al Noor Pharmacy', country_code: 'PK',
  category: 'Pharmacy', city: 'Lahore', address: '1 Main Road',
  phone: '0300 1234567', phone_e164: '+923001234567', website: 'https://alnoor.example/',
  first_seen: '2026-12-01T00:00:00Z', last_seen: '2026-12-10T00:00:00Z', ...extra
});
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function setup({ fake = createChrome(), indexedDB = createIndexedDB(), fetch, offscreen = false, globals = {} } = {}) {
  if (offscreen) loadSources(['offscreen.js'], {
    fake: { chrome: { runtime: fake.chrome.runtime }, state: fake.state }
  });
  const loaded = loadSources([...core, 'background.js'], { fake, globals: {
    indexedDB, fetch: fetch || (async () => ({ json: async () => [] })), ...globals
  } });
  return { ...loaded, fake, indexedDB };
}
const backup = (extra = {}) => ({ schema_version: 1, leads: [lead()], jobs: [], ...extra });

test('F01: the fixture DOM reports uppercase tagName and lowercase localName like Chrome', () => {
  const doc = createDocument('<div class="W4Efsd"><span>Pharmacy</span><span>· 12 Main Road</span></div>');
  assert.equal(doc.querySelector('div').tagName, 'DIV');
  assert.equal(doc.querySelector('span').tagName, 'SPAN');
  assert.equal(doc.querySelector('span').localName, 'span');
});

test('F02: stale scanning flags recover and concurrent readiness messages scan only once', async () => {
  const { fake, context } = setup();
  context.MTK.panelWorthOpening = () => false;
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/pharmacy' });
  await context.MTK.Store.saveJob({ job_key: 'k', status: 'running', cc: 'PK', city: 'Lahore', target: 1 });
  await fake.chrome.storage.local.set({ running: true, workers: [{
    tabId: tab.id, job_key: 'k', scanning: true, scanOwner: 'worker-dead'
  }] });
  let steps = 0;
  fake.chrome.tabs.sendMessage = async () => {
    steps += 1;
    return { feedReady: true, reachedEnd: true, cardCount: 1, records: [lead()] };
  };
  const handler = fake.chrome.runtime.onMessage.listeners()[0];
  await Promise.all([1, 2].map(() => new Promise((resolve) => handler({ type: 'PAGE_READY' }, { tab }, resolve))));
  assert.equal(steps, 1);
  assert.equal((await context.MTK.Store.getAll('jobs'))[0].status, 'done');
  assert.ok((await context.MTK.Store.getAll('events')).some((entry) => entry.type === 'stale_scan_recovered'));
});

test('F03: exported and imported backups strip tokens without mutating live settings', () => {
  const { context } = loadSources(['lib/export.js']);
  const settings = { crm: { baseUrl: 'https://crm.example', token: 'mtkc_secret' }, doNotContact: ['Blocked'] };
  for (const value of [
    context.MTK.createBackup({ ...backup(), settings }),
    context.MTK.parseBackup(backup({ settings }))
  ]) {
    assert.doesNotMatch(JSON.stringify(value), /mtkc_secret/);
    assert.equal(value.settings.crm.baseUrl, 'https://crm.example');
    assert.deepEqual(plain(value.settings.doNotContact), ['Blocked']);
  }
  assert.equal(settings.crm.token, 'mtkc_secret');
});

test('F03/F04: restore keeps the current CRM connection and all unsent snapshots', async () => {
  const { fake, context } = setup({ offscreen: true });
  await fake.chrome.storage.local.set({ settings: { crm: { baseUrl: 'https://live.example', token: 'mtkc_live' } } });
  for (const status of ['pending', 'failed', 'auth_error', 'sent']) {
    await context.MTK.Store.saveOutboxEntry({ lead_key: status, status, payload: { author: status }, attempts: 2 });
  }
  const result = await fake.chrome.runtime.sendMessage({ type: 'RESTORE_BACKUP', backup: backup({
    settings: { includeSponsored: true, crm: { baseUrl: 'https://old.example', token: 'mtkc_old' } }
  }) });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.undeliveredKept, 3);
  assert.equal(result.crmTokenNeeded, false);
  const settings = fake.state.local.settings;
  assert.deepEqual(settings.crm, { baseUrl: 'https://live.example', token: 'mtkc_live' });
  assert.equal(settings.includeSponsored, true);
  for (const status of ['pending', 'failed', 'auth_error']) {
    assert.equal((await context.MTK.Store.getOutboxEntry(status)).attempts, 2);
  }
  assert.equal(await context.MTK.Store.getOutboxEntry('sent'), undefined);
});

test('F03: restoring on a new browser ignores a legacy token and requests reconnection', async () => {
  const { fake } = setup({ offscreen: true });
  const result = await fake.chrome.runtime.sendMessage({ type: 'RESTORE_BACKUP',
    backup: backup({ settings: { crm: { baseUrl: 'https://old.example', token: 'mtkc_old' } } }) });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.crmTokenNeeded, true);
  assert.equal(fake.state.local.settings.crm.token, undefined);
});

test('F04: retention never evicts unresolved work even if it exceeds the outbox cap', async () => {
  const { context } = loadSources(core, { globals: { indexedDB: createIndexedDB() } });
  context.MTK.OUTBOX_CAP = 3;
  for (const status of ['pending', 'failed', 'auth_error', 'sent', 'future_status']) {
    await context.MTK.Store.saveOutboxEntry({ lead_key: status, status, payload: {} });
  }
  for (const status of ['pending', 'failed', 'auth_error', 'future_status']) {
    assert.ok(await context.MTK.Store.getOutboxEntry(status), `${status} must survive`);
  }
  assert.equal(await context.MTK.Store.getOutboxEntry('sent'), undefined);
});

test('F05: worker downloads; offscreen has only runtime and concurrent creation is serialized', async () => {
  const fake = createChrome();
  let creates = 0;
  fake.chrome.offscreen.createDocument = async ({ reasons }) => {
    creates += 1;
    assert.ok(reasons.includes('BLOBS'));
    await new Promise((resolve) => setImmediate(resolve));
    fake.state.offscreen = true;
  };
  setup({ fake, offscreen: true });
  const results = await Promise.all([1, 2].map(() => fake.chrome.runtime.sendMessage({ type: 'EXPORT_JSON' })));
  assert.ok(results.every((result) => result.ok), JSON.stringify(results));
  assert.equal(creates, 1);
  assert.equal(fake.state.downloads.length, 2);
  assert.ok(fake.state.downloads.every((entry) => entry.url.startsWith('blob:')));
});

test('F08: values keep their winning evidence; stale or unrelated sources are not attached', () => {
  const { context } = loadSources(['lib/dedupe.js']);
  const stronger = lead({ field_sources: { phone: { v: '0300 1234567', conf: 0.95, src: 'panel', at: '2026-12-10T00:00:00Z' } } });
  const weaker = lead({ phone: '0301 2222222', last_seen: '2026-12-12T00:00:00Z',
    field_sources: { phone: { v: '0301 2222222', conf: 0.5, src: 'card', at: '2026-12-12T00:00:00Z' },
      email: { v: 'not-an-observed-value', conf: 1 } } });
  const merged = context.MTK.mergeLead(stronger, weaker);
  assert.equal(merged.phone, stronger.phone);
  assert.deepEqual(plain(merged.field_sources.phone), plain(stronger.field_sources.phone));
  assert.equal(merged.field_sources.email, undefined);
  const replaced = context.MTK.mergeLead(lead({ category: 'Pharmacy', field_sources: { category: { src: 'card' } } }),
    lead({ category: 'Chemist', last_seen: '2026-12-14T00:00:00Z' }));
  assert.equal(replaced.category, 'Chemist');
  assert.equal(replaced.field_sources.category, undefined);
});

test('F09: phone and domain matches cannot merge branches with conflicting place IDs or CIDs', async () => {
  const { context } = loadSources(core, { globals: { indexedDB: createIndexedDB() } });
  const original = lead({ cid: '100' });
  await context.MTK.Store.saveLead(original);
  for (const other of [lead({ place_id: 'b', cid: '200' }), lead({ place_id: '', cid: '200' })]) {
    assert.equal(await context.MTK.Store.findDuplicate(other), null);
    assert.equal(context.MTK.findDuplicate(other, [original]), null);
  }
  assert.equal((await context.MTK.Store.findDuplicate(lead())).lead_key, original.lead_key);
  assert.equal((await context.MTK.Store.findDuplicate(lead({ place_id: '' }))).lead_key, original.lead_key);
});

test('outbox: overlapping manual drains share one request', async () => {
  const entered = deferred();
  const release = deferred();
  let posts = 0;
  const { fake, context } = setup({ fetch: async (_url, options) => {
    if (!options?.body) return { json: async () => [] };
    posts += 1;
    entered.resolve();
    await release.promise;
    return { ok: true, status: 200, json: async () => ({ ok: true, inserted: 1 }) };
  } });
  await fake.chrome.storage.local.set({ settings: { crm: { baseUrl: 'https://crm.example', token: 'mtkc_test' } } });
  await context.MTK.Store.saveLead(lead());
  const first = fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:a'] });
  await entered.promise;
  const second = fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: [] });
  // Let the second handler reach the shared drain, without timing-dependent sleeps.
  await new Promise((resolve) => setImmediate(resolve));
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(posts, 1);
});

test('outbox: old acknowledgements cannot mark a newer snapshot sent, even in the same millisecond', async () => {
  const entered = deferred();
  const release = deferred();
  const { fake, context } = setup({ fetch: async (_url, options) => {
    if (!options?.body) return { json: async () => [] };
    entered.resolve();
    await release.promise;
    return { ok: true, status: 200, json: async () => ({ ok: true, inserted: 1 }) };
  } });
  await fake.chrome.storage.local.set({ settings: { crm: { baseUrl: 'https://crm.example', token: 'mtkc_test' } } });
  await context.MTK.Store.saveLead(lead());
  const sending = fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:a'] });
  await entered.promise;
  const old = await context.MTK.Store.getOutboxEntry('pid:a');
  await context.MTK.Store.saveOutboxEntry({ ...old, snapshot_id: 'new-snapshot',
    queued_at: old.queued_at, status: 'pending', payload: { author: 'edited' } });
  release.resolve();
  const result = await sending;
  const current = await context.MTK.Store.getOutboxEntry('pid:a');
  assert.equal(current.status, 'pending');
  assert.equal(current.payload.author, 'edited');
  assert.equal(result.sent, 0, 'only applied acknowledgements count as sent');
});

test('restore rejects malformed keyed rows before changing current data', async () => {
  const { fake, context } = setup({ offscreen: true });
  await context.MTK.Store.saveLead(lead());
  for (const extra of [{ leads: [{}] }, { jobs: [null] }, { checkpoints: [{ page: 1 }] },
    { leads: [lead(), lead()] }]) {
    const result = await fake.chrome.runtime.sendMessage({ type: 'RESTORE_BACKUP', backup: backup(extra) });
    assert.equal(result.ok, false);
    assert.equal((await context.MTK.Store.getAll('leads'))[0].lead_key, 'pid:a');
  }
});

test('storage acknowledges transaction completion, not a successful put that later aborts', async () => {
  const indexedDB = createIndexedDB();
  const { context } = loadSources(core, { globals: { indexedDB } });
  await context.MTK.Store.open();
  indexedDB.failNextCommit(new Error('QuotaExceededError'), 'leads');
  await assert.rejects(context.MTK.Store.saveLead(lead()), /QuotaExceededError/);
  assert.equal(await context.MTK.Store.count('leads'), 0);
});

test('restore transaction abort rolls back leads, sent history, and pending work together', async () => {
  const indexedDB = createIndexedDB();
  const { context } = loadSources(core, { globals: { indexedDB } });
  const store = context.MTK.Store;
  await store.saveLead(lead());
  for (const status of ['pending', 'sent']) await store.saveOutboxEntry({ lead_key: status, status, payload: {} });
  indexedDB.failNextCommit(new Error('restore_commit_failed'), 'outbox');
  await assert.rejects(store.replaceFromBackup(backup({ leads: [lead({ lead_key: 'pid:new', place_id: 'new' })] })), /restore_commit_failed/);
  assert.equal((await store.getAll('leads'))[0].lead_key, 'pid:a');
  assert.ok(await store.getOutboxEntry('pending'));
  assert.ok(await store.getOutboxEntry('sent'));
});

test('failed pre-restore download leaves existing data and credentials untouched', async () => {
  const { fake, context } = setup({ offscreen: true });
  await context.MTK.Store.saveLead(lead());
  await fake.chrome.storage.local.set({ settings: { crm: { baseUrl: 'https://live.example', token: 'live' } } });
  fake.chrome.downloads.download = async () => { throw new Error('disk_full'); };
  const result = await fake.chrome.runtime.sendMessage({ type: 'RESTORE_BACKUP', backup: backup({ leads: [] }) });
  assert.equal(result.ok, false);
  assert.match(result.error, /pre_restore_backup_failed.*disk_full/);
  assert.equal((await context.MTK.Store.getAll('leads'))[0].lead_key, 'pid:a');
  assert.equal(fake.state.local.settings.crm.token, 'live');
});

test('restore requires collection to be stopped and does not silently stop an active run', async () => {
  const { fake, context } = setup();
  await context.MTK.Store.saveLead(lead());
  await fake.chrome.storage.local.set({ running: true });
  const result = await fake.chrome.runtime.sendMessage({ type: 'RESTORE_BACKUP', backup: backup({ leads: [] }) });
  assert.equal(result.error, 'restore_requires_stopped_collection');
  assert.equal(fake.state.local.running, true);
  assert.equal(await context.MTK.Store.count('leads'), 1);
});

test('restore cannot race an in-flight delivery, and stale failures cannot overwrite a requeue', async () => {
  const entered = deferred();
  const release = deferred();
  const { fake, context } = setup({ fetch: async (_url, options) => {
    if (!options?.body) return { json: async () => [] };
    entered.resolve();
    await release.promise;
    throw new Error('network_down');
  } });
  await fake.chrome.storage.local.set({ settings: { crm: { baseUrl: 'https://crm.example', token: 'live' } } });
  await context.MTK.Store.saveLead(lead());
  const sending = fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:a'] });
  await entered.promise;
  const restore = await fake.chrome.runtime.sendMessage({ type: 'RESTORE_BACKUP', backup: backup({ leads: [] }) });
  assert.equal(restore.error, 'restore_busy_stop_and_wait');
  const old = await context.MTK.Store.getOutboxEntry('pid:a');
  await context.MTK.Store.saveOutboxEntry({ ...old, snapshot_id: 'new', payload: { author: 'edited' } });
  release.resolve();
  const result = await sending;
  const current = await context.MTK.Store.getOutboxEntry('pid:a');
  assert.equal(result.failed, 0);
  assert.equal(current.status, 'pending');
  assert.equal(current.attempts, 0);
});

test('branch matching searches all non-unique index hits and rejects conflicting CIDs on a place hit', async () => {
  const { context } = loadSources(core, { globals: { indexedDB: createIndexedDB() } });
  await context.MTK.Store.saveLead(lead({ lead_key: 'pid:first', place_id: 'first', cid: '100' }));
  await context.MTK.Store.saveLead(lead({ lead_key: 'z:weak', place_id: '', cid: '' }));
  const found = await context.MTK.Store.findDuplicate(lead({ place_id: 'second', cid: '200' }));
  assert.equal(found.lead_key, 'z:weak', 'a conflicting first branch must not hide a later compatible hit');
  const conflicting = lead({ place_id: 'first', cid: '999', phone_e164: '', website: '' });
  assert.equal(await context.MTK.Store.findDuplicate(conflicting), null);
  assert.equal(context.MTK.findDuplicate(conflicting, [lead({ place_id: 'first', cid: '100' })]), null);
});

test('offscreen detection works with getContexts and the Chrome 114 clients fallback', async () => {
  for (const method of ['contexts', 'clients']) {
    const fake = createChrome();
    delete fake.chrome.offscreen.hasDocument;
    if (method === 'contexts') fake.chrome.runtime.getContexts = async () => [{ documentUrl: fake.chrome.runtime.getURL('offscreen.html') }];
    fake.chrome.offscreen.createDocument = async () => { assert.fail('an existing offscreen document must be reused'); };
    setup({ fake, offscreen: true, globals: method === 'clients' ? {
      clients: { matchAll: async () => [{ url: fake.chrome.runtime.getURL('offscreen.html') }] }
    } : {} });
    const result = await fake.chrome.runtime.sendMessage({ type: 'EXPORT_JSON' });
    assert.equal(result.ok, true, result.error);
  }
});

test('missing offscreen or download capability returns a clear export error', async () => {
  for (const api of ['downloads', 'offscreen']) {
    const fake = createChrome();
    delete fake.chrome[api];
    setup({ fake });
    const result = await fake.chrome.runtime.sendMessage({ type: 'EXPORT_JSON' });
    assert.equal(result.ok, false);
    assert.equal(result.error, `${api}_unavailable`);
  }
});

test('Blob URLs stay alive during downloads and are released on completion or download failure', async () => {
  const fake = createChrome();
  const revoked = [];
  let sequence = 0;
  const urls = class extends URL {
    static createObjectURL() { return `blob:fixture-${++sequence}`; }
    static revokeObjectURL(value) { revoked.push(value); }
  };
  loadSources(['offscreen.js'], {
    fake: { chrome: { runtime: fake.chrome.runtime }, state: fake.state },
    globals: { URL: urls }
  });
  setup({ fake });
  fake.chrome.downloads.search = async () => [{ state: 'in_progress' }];
  const result = await fake.chrome.runtime.sendMessage({ type: 'EXPORT_JSON' });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(revoked, []);
  await fake.chrome.downloads.onChanged.emit({ id: result.id || 1, state: { current: 'complete' } });
  assert.deepEqual(revoked, ['blob:fixture-1']);
  fake.chrome.downloads.download = async () => { throw new Error('download_failed'); };
  const failed = await fake.chrome.runtime.sendMessage({ type: 'EXPORT_JSON' });
  assert.equal(failed.ok, false);
  assert.deepEqual(revoked, ['blob:fixture-1', 'blob:fixture-2']);
});

test('backup settings allowlist rejects unknown secrets and credential-bearing CRM URLs', () => {
  const { context } = loadSources(['lib/export.js']);
  const value = context.MTK.createBackup({ leads: [], jobs: [], settings: {
    apiKey: 'unknown-secret', crm: { baseUrl: 'https://user:password@crm.example', token: 'secret' },
    activeHours: { enabled: true, start: '09:00', end: '20:00', password: 'nested-secret' }
  } });
  assert.doesNotMatch(JSON.stringify(value), /unknown-secret|nested-secret|user:password|token/);
  assert.deepEqual(plain(value.settings.activeHours), { enabled: true, start: '09:00', end: '20:00' });
});

test('known CRM tokens echoed into event strings are redacted from new and legacy backups', () => {
  const { context } = loadSources(['lib/export.js']);
  const value = backup({ settings: { crm: { token: 'mtkc_sensitive' },
    doNotContact: [{ email: 'blocked@example.test' }] },
    events: [{ id: 1, details: { reason: 'Bearer mtkc_sensitive rejected' } }] });
  for (const result of [context.MTK.createBackup(value), context.MTK.parseBackup(value)]) {
    assert.doesNotMatch(JSON.stringify(result), /mtkc_sensitive/);
    assert.equal(result.events[0].details.reason, 'Bearer [REDACTED] rejected');
    assert.deepEqual(plain(result.settings.doNotContact), [{ email: 'blocked@example.test' }]);
  }
  assert.equal(value.events[0].details.reason, 'Bearer mtkc_sensitive rejected');
});

test('atomic requeue creates a new snapshot while preserving the latest retry ladder', async () => {
  const { context } = loadSources(core, { globals: { indexedDB: createIndexedDB() } });
  const store = context.MTK.Store;
  const original = await store.saveOutboxEntry({ lead_key: 'a', status: 'failed', attempts: 3,
    next_attempt_at: 999999, last_error: 'network', payload: { author: 'old' } });
  const queued = await store.queueOutboxEntry('a', { author: 'new' });
  assert.notEqual(queued.snapshot_id, original.snapshot_id);
  assert.equal(queued.attempts, 3);
  assert.equal(queued.next_attempt_at, 999999);
  assert.equal(queued.last_error, 'network');
  assert.equal(queued.status, 'pending');
  assert.equal(await store.updateOutboxIfCurrent(original, { status: 'sent' }), false);
});

test('winning zero/false facts and newer stronger observations replace values with their own sources', () => {
  const { context } = loadSources(['lib/dedupe.js']);
  const old = { lat: 31.5, sponsored: true, phone: 'old', last_seen: '2026-12-10',
    field_sources: { phone: { v: 'old', conf: 0.8, at: '2026-12-10', src: 'card' } } };
  const result = context.MTK.mergeLead(old, { lat: 0, sponsored: false, phone: 'new', last_seen: '2026-12-16',
    field_sources: { phone: { v: 'new', conf: 0.95, at: '2026-12-16', src: 'panel' } } });
  assert.equal(result.lat, 0);
  assert.equal(result.sponsored, false);
  assert.equal(result.phone, 'new');
  assert.equal(result.field_sources.phone.v, 'new');
  assert.equal(result.field_sources.phone.src, 'panel');
  const stale = context.MTK.mergeLead(old, { phone: 'stale', last_seen: '2026-12-16',
    field_sources: { phone: { v: 'stale', conf: 1, at: '2026-12-01' } } });
  assert.equal(stale.phone, 'old');
  assert.equal(stale.field_sources.phone.v, 'old');
});
