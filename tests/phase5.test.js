'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');

const root = path.resolve(__dirname, '..');
const industriesConfig = JSON.parse(fs.readFileSync(path.join(root, 'config/industries.json'), 'utf8'));
const scoringConfig = JSON.parse(fs.readFileSync(path.join(root, 'config/scoring.json'), 'utf8'));
// The sidepanel preset row is generated from industries.json; every industry must carry
// an explicit Google search keyword for it.
test('every industry carries a search keyword for the sidepanel presets', () => {
  assert.ok(industriesConfig.length >= 10);
  for (const industry of industriesConfig) assert.match(industry.search || '', /\S/, `${industry.id} needs a search keyword`);
});

const libScripts = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/queue.js', 'lib/dedupe.js', 'lib/score.js', 'lib/export.js'];
function sampleLead(overrides = {}) {
  return {
    lead_key: 'pid:pharmacy-1', place_id: 'pharmacy-1', name: 'Al Noor Pharmacy', category: 'Pharmacy', country_code: 'PK', city: 'Lahore',
    address: '1 Main Road', phone: '0300 1234567', phone_e164: '+923001234567', review_count: 500, rating: 4.8,
    has_website: 'no', freshness: 'fresh', area_tier: 'A', first_seen: '2026-12-01T00:00:00.000Z', last_seen: '2026-12-13T00:00:00.000Z',
    query: { keyword: 'pharmacy' }, ...overrides
  };
}

test('export selected waives tier and freshness gates but never the do-not-contact list', () => {
  const { context } = loadSources(libScripts);
  const leads = [
    sampleLead(), // eligible A-tier, but the human did not tick it
    sampleLead({ lead_key: 'pid:c-tier', place_id: 'c-tier', name: 'Acme Software House', category: 'Software Company' }), // scores tier C
    sampleLead({ lead_key: 'pid:unverified', place_id: 'unverified', freshness: 'unverified' }),
    sampleLead({ lead_key: 'pid:dnc', place_id: 'dnc', name: 'Blocked Pharmacy', phone: '0300 9998888', phone_e164: '+923009998888' })
  ];
  const csv = context.MTK.toCsv(leads, {
    doNotContact: ['+92 300 999 8888'],
    industries: industriesConfig,
    scoringConfig: scoringConfig,
    selectedKeys: new Set(['pid:c-tier', 'pid:unverified', 'pid:dnc'])
  });
  const lines = csv.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
  assert.equal(lines.length, 1 + 2, 'header + only the selected leads that are not on the DNC list');
  assert.match(csv, /Acme Software House/, 'a C-tier lead is exported when the human explicitly selected it');
  assert.match(csv, /Al Noor Pharmacy/);
  assert.doesNotMatch(csv, /Blocked Pharmacy/, 'a do-not-contact hit is never exported, even when selected');
  // The same set with no selection exports only the gated-eligible A-tier lead.
  const gated = context.MTK.toCsv(leads, { doNotContact: ['+92 300 999 8888'], industries: industriesConfig, scoringConfig: scoringConfig });
  assert.equal(gated.replace(/^\uFEFF/, '').trimEnd().split('\r\n').length, 2, 'the gated path still exports only the eligible lead');
});

// Background stub whose Store is backed by plain objects; the real lib/guard.js is loaded
// into the same vm-visible MTK so drive() runs production guard logic.
function stubWithRealGuard(jobs = []) {
  const data = { jobs: [...jobs], events: [], leads: [] };
  const calls = { events: [] };
  const MTK = {
    createBackup: (value) => value,
    GUARD_DEFAULTS: { maxTabs: 2, dailyLeadCap: 300 },
    parsePhone: (value) => ({ raw: value, e164: '+923001234567', type: 'mobile' }),
    scoreLead: async (lead) => lead,
    panelWorthOpening: () => false,
    leadKey: async (record) => `pid:${record.place_id}`,
    jobKey: (job) => `${job.keyword}|${job.city}|${job.cc}`,
    Store: {
      async getAll(name) { return data[name] || []; },
      async updateJob(jobKey, changes) { const job = data.jobs.find((entry) => entry.job_key === jobKey); if (job) Object.assign(job, changes); return job; },
      async addEvent(event) { calls.events.push(event); data.events.push(event); }
    }
  };
  require('./harness').withDurableStoreStub(MTK);
  return { data, calls, MTK };
}

test('CANCEL_JOB cancels the lease, closes its tab, and drops its worker; RETRY_JOB requeues it', async () => {
  const fake = createChrome();
  const { data, calls, MTK } = stubWithRealGuard([
    { job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', collected: 3, target: 10, page: 1, attempts: 2, lease_owner: 'w', active_tab_id: 7 }
  ]);
  loadSources(['lib/guard.js'], { globals: { MTK } });
  loadSources(['background.js'], { fake, globals: { MTK, fetch: async () => ({ json: async () => [] }) } });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy+in+Lahore&udm=local' });
  data.jobs[0].active_tab_id = tab.id;
  await fake.chrome.storage.local.set({ workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  const cancelled = await fake.chrome.runtime.sendMessage({ type: 'CANCEL_JOB', jobKey: 'k1' });
  assert.equal(cancelled.ok, true);
  assert.equal(data.jobs[0].status, 'cancelled');
  assert.equal(data.jobs[0].lease_owner, '');
  assert.equal(fake.state.tabs.size, 0, 'the collection tab is closed on cancel');
  assert.deepEqual((await fake.chrome.storage.local.get(['workers'])).workers, [], 'the worker entry is dropped');
  assert.ok(calls.events.some((entry) => entry.type === 'job_cancelled'));
  const retried = await fake.chrome.runtime.sendMessage({ type: 'RETRY_JOB', jobKey: 'k1' });
  assert.equal(retried.ok, true);
  assert.equal(data.jobs[0].status, 'queued');
  assert.equal(data.jobs[0].attempts, 0);
  assert.equal(data.jobs[0].last_error, '');
  assert.ok(calls.events.some((entry) => entry.type === 'job_retried'));
  assert.equal(await fake.chrome.runtime.sendMessage({ type: 'RETRY_JOB' }).then((response) => response.ok), false, 'a missing job key is rejected');
});

test('LIST_LEADS serves the dashboard snapshot and DELETE_LEAD removes and logs', async () => {
  const fake = createChrome();
  const all = ['shared.js', 'lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'background.js'];
  const { context } = loadSources(all, { fake, globals: { indexedDB: createIndexedDB(), fetch: async () => ({ json: async () => [] }) } });
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:keep', place_id: 'keep' }));
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:gone', place_id: 'gone', name: 'Gone Pharmacy' }));
  await fake.chrome.storage.local.set({ settings: { doNotContact: ['Gone Pharmacy'] } });
  const listed = await fake.chrome.runtime.sendMessage({ type: 'LIST_LEADS' });
  assert.equal(listed.ok, true);
  assert.equal(listed.leads.length, 2);
  assert.equal(listed.doNotContact.length, 1);
  const removed = await fake.chrome.runtime.sendMessage({ type: 'DELETE_LEAD', leadKey: 'pid:gone' });
  assert.equal(removed.ok, true);
  const remaining = await context.MTK.Store.getAll('leads');
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].lead_key, 'pid:keep');
  const tail = await context.MTK.Store.tail('events', 5);
  assert.ok(tail.some((entry) => entry.type === 'lead_deleted' && entry.details?.lead_key === 'pid:gone'));
  assert.equal((await fake.chrome.runtime.sendMessage({ type: 'DELETE_LEAD' })).ok, false, 'a missing lead key is rejected');
});

test('EXPORT_CSV_SELECTED downloads a collector-named CSV with only the requested rows', async () => {
  const fake = createChrome();
  const all = ['shared.js', 'lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/parse-website.js', 'offscreen.js', 'background.js'];
  const { context } = loadSources(all, {
    fake,
    globals: {
      indexedDB: createIndexedDB(),
      fetch: async (url) => ({ json: async () => (String(url).includes('scoring') ? scoringConfig : industriesConfig) }),
      // The offscreen revoke timer (60s) would hold node --test open; shrink it like phase3.
      setTimeout(callback, delay) { return delay === 60_000 ? 1 : global.setTimeout(callback, delay); }
    }
  });
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:picked', place_id: 'picked', name: 'Picked Pharmacy' }));
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:dnced', place_id: 'dnced', name: 'DNC Pharmacy', phone: '0300 9998888', phone_e164: '+923009998888' }));
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:skipped', place_id: 'skipped', name: 'Skipped Pharmacy' }));
  await fake.chrome.storage.local.set({ settings: { doNotContact: ['+92 300 999 8888'] } });
  const result = await fake.chrome.runtime.sendMessage({ type: 'EXPORT_CSV_SELECTED', leadKeys: ['pid:picked', 'pid:dnced'] });
  assert.equal(result.ok, true);
  assert.match(result.filename, /^mtk-collector\/leads-selected-\d{4}-\d{2}-\d{2}\.csv$/);
  assert.equal(result.requested, 2);
  assert.equal(result.rows, 1, 'the DNC-selected lead is still filtered out of the download');
  // initialize() also runs the daily backup download through the same offscreen listener,
  // so scope the assertion to the leads-selected file.
  const selected = fake.state.downloads.filter((entry) => String(entry.filename || '').startsWith('mtk-collector/leads-selected-'));
  assert.equal(selected.length, 1);
  assert.equal(selected[0].filename, result.filename);
});
