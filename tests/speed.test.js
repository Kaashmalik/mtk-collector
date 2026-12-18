'use strict';

// 1.3.0 speed work: adaptive pacing (guard.js heat) and the detail lane that reads
// place pages in a second tab so the feed never waits for business details.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createChrome, loadSources, withDurableStoreStub } = require('./harness');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, timeoutMs = 4000) {
  const startedAt = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error('condition never became true');
    await sleep(20);
  }
}

test('heat rises on a warning, cools after five clean steps, and stays within 0-3', () => {
  const { context: { MTK } } = loadSources(['lib/guard.js']);
  let pace = { heat: 0, clean: 0 };
  pace = MTK.nextHeat(pace, { warning: true });
  assert.equal(pace.heat, 1);
  for (let index = 0; index < 10; index += 1) pace = MTK.nextHeat(pace, { warning: true });
  assert.equal(pace.heat, MTK.HEAT_MAX, 'heat is capped');
  for (let index = 0; index < 4; index += 1) pace = MTK.nextHeat(pace, {});
  assert.equal(pace.heat, 3, 'four clean steps are not enough to cool down');
  pace = MTK.nextHeat(pace, {});
  assert.equal(pace.heat, 2, 'the fifth clean step lowers heat one level');
  assert.deepEqual({ ...MTK.paceBounds('step', 0) }, { min: 1200, max: 2200 });
  assert.deepEqual({ ...MTK.paceBounds('panel', 0) }, { min: 900, max: 2000 });
  assert.ok(MTK.paceBounds('panel', 3).min >= 4000, 'hot pace is much slower');
  assert.deepEqual({ ...MTK.paceBounds('step', 99) }, { ...MTK.paceBounds('step', 3) }, 'out-of-range heat is clamped');
});

function setup({ readPlace, count = 2, duplicate = null, noLinks = false }) {
  const fake = createChrome();
  const data = { jobs: [{ job_key: 'k1', keyword: 'dentist', city: 'Lahore', cc: 'PK', status: 'running', target: 10, collected: 0, page: 1, lease_owner: 'w' }], events: [], leads: [] };
  const events = [];
  const MTK = {
    createBackup: (value) => value,
    GUARD_DEFAULTS: { maxTabs: 2, dailyLeadCap: 300 },
    parsePhone: (value) => ({ raw: value, e164: value ? '+923001234567' : '', type: 'mobile' }),
    scoreLead: (lead) => ({ ...lead, scored: true }),
    panelWorthOpening: () => true,
    leadKey: async (record) => `pid:${record.place_id}`,
    jobKey: (job) => `${job.keyword}|${job.city}|${job.cc}`,
    Store: {
      async getAll(name) { return data[name] || []; },
      async saveLead(lead) {
        const index = data.leads.findIndex((row) => row.lead_key === lead.lead_key);
        if (index >= 0) data.leads[index] = { ...data.leads[index], ...lead }; else data.leads.push(lead);
        return lead;
      },
      async updateJob(jobKey, changes) { const job = data.jobs.find((entry) => entry.job_key === jobKey); if (job) Object.assign(job, changes); return job; },
      async saveCheckpoint(jobKey, checkpoint) { return { job_key: jobKey, ...checkpoint }; },
      async findDuplicate(record) { return duplicate ? duplicate(record) : null; },
      async addEvent(event) { events.push(event); },
      async claimNextJob() { return null; }
    }
  };
  withDurableStoreStub(MTK);
  loadSources(['lib/guard.js'], { globals: { MTK } });
  MTK.randomGap = () => 1;
  loadSources(['background.js'], { fake, globals: { MTK, MTK_DETAIL_RETRY_MS: 1, MTK_DETAIL_LOAD_MS: 200, fetch: async () => ({ json: async () => [] }) } });
  const sent = [];
  fake.chrome.tabs.sendMessage = async (tabId, message) => {
    sent.push({ tabId, type: message.type, name: message.name });
    if (message.type === 'FEED_STEP') {
      const names = ['Smile Dental', 'City Dentist', 'Bright Teeth', 'Care Dental'];
      return { blocked: false, drift: false, noResults: false, feedReady: true, reachedEnd: true, cardCount: count, selectorHits: {},
        records: names.slice(0, count).map((name, index) => ({ card_index: index, place_id: `ChIJ${index + 1}`, name,
          source_link: noLinks ? '' : `https://www.google.com/maps/place/${encodeURIComponent(name)}/data=!1sChIJ${index + 1}` })) };
    }
    if (message.type === 'READ_PLACE') return readPlace(message);
    if (message.type === 'READ_PANEL') return { ok: false, error: 'card_missing' };
    return undefined;
  };
  return { fake, data, events, sent };
}

test('place pages are read in a separate detail tab and the panel facts are saved', async () => {
  const { fake, data, sent } = setup({
    readPlace: (message) => ({ blocked: false, panel: { name: message.name, phone: '0300 1234567', website: 'https://smile.example/', address: '12 Main Blvd, Lahore', field_sources: {} } })
  });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/dentist+in+Lahore', windowId: 7 });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve) => listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve));
  await until(() => data.jobs[0].status === 'done');
  const placeReads = sent.filter((entry) => entry.type === 'READ_PLACE');
  assert.equal(new Set(placeReads.map((entry) => entry.name)).size, 2, 'both businesses were read on their place pages');
  assert.ok(placeReads.every((entry) => entry.tabId !== tab.id), 'detail reads never use the search tab');
  assert.equal(sent.some((entry) => entry.type === 'READ_PANEL'), false, 'no in-tab clicks were needed');
  const smile = data.leads.find((lead) => lead.place_id === 'ChIJ1');
  assert.equal(smile.website, 'https://smile.example/');
  assert.equal(smile.address, '12 Main Blvd, Lahore');
  assert.equal(smile.stages.panel, 'done');
  assert.equal(smile.freshness, 'fresh');
  assert.equal(smile.scored, true, 'the lane scores what it saves');
  const detailTabId = placeReads[0].tabId;
  await until(() => !fake.state.tabs.has(detailTabId));
  assert.equal(fake.state.tabs.has(detailTabId), false, 'the detail tab closes with its finished job');
});

test('three failed place reads turn the detail lane off; every record is still saved', async () => {
  const { fake, data, events, sent } = setup({ readPlace: () => ({ ok: false, error: 'place_not_ready' }), count: 4 });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/dentist+in+Lahore' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve) => listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve));
  await until(() => data.jobs[0].status === 'done');
  const tried = new Set(sent.filter((entry) => entry.type === 'READ_PLACE').map((entry) => entry.name));
  assert.equal(tried.size, 3, 'the fourth business is not tried once the lane is off');
  assert.equal(events.filter((entry) => entry.type === 'detail_lane_disabled').length, 1);
  assert.equal(data.leads.length, 4);
  assert.ok(data.leads.every((lead) => lead.scored), 'failed reads still score and save the card data');
  assert.ok(data.leads.every((lead) => lead.stages?.panel !== 'done'));
});

test('a block seen on a place page pauses collection for a human', async () => {
  const { fake, data } = setup({ readPlace: () => ({ blocked: true, kind: 'captcha' }) });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/dentist+in+Lahore' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve) => listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve));
  await until(async () => (await fake.chrome.storage.local.get(['guard'])).guard?.requiresHuman === true);
  const local = await fake.chrome.storage.local.get(['running', 'guard']);
  assert.equal(local.running, false);
  assert.equal(local.guard.challenge.kind, 'captcha');
  assert.notEqual(data.jobs[0].status, 'done', 'a blocked job is not reported as finished');
});

// The side panel's "Tabs at once" (1-3) caps how many searches run in parallel.
for (const [chosen, expected] of [[1, 1], [3, 3], [9, 3]]) {
  test(`maxTabs ${chosen} opens at most ${expected} search tab(s)`, async () => {
    const { createIndexedDB } = require('./fake-indexeddb');
    const core = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
      'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js'];
    const fake = createChrome();
    const { context: { MTK } } = loadSources([...core, 'background.js'], { fake, globals: { indexedDB: createIndexedDB(), fetch: async () => ({ json: async () => [] }) } });
    MTK.panelWorthOpening = () => false;
    for (const city of ['Lahore', 'Karachi', 'Multan', 'Quetta', 'Sialkot']) {
      await MTK.Store.saveJob({ keyword: 'pharmacy', city, cc: 'PK', status: 'queued', target: 10, attempts: 0 });
    }
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    fake.chrome.tabs.sendMessage = async () => { await hold; return undefined; };
    await fake.chrome.storage.local.set({ running: true, run: { id: 'run-test' }, settings: { maxTabs: chosen } });
    await fake.chrome.alarms.onAlarm.emit({ name: 'mtk-collector-tick' });
    await sleep(50);
    const tabs = fake.state.tabs.size;
    const handler = fake.chrome.runtime.onMessage.listeners()[0];
    await new Promise((resolve) => handler({ type: 'STOP' }, {}, resolve));
    release();
    assert.equal(tabs, expected);
  });
}

test('a place checked in the last 30 days is not reopened and stays fresh', async () => {
  const checked = new Date(Date.now() - 2 * 86400_000).toISOString();
  const { fake, data, sent } = setup({
    count: 1,
    readPlace: () => ({ ok: false, error: 'should_not_be_called' }),
    duplicate: (record) => ({ lead_key: `pid:${record.place_id}`, place_id: record.place_id, stages: { panel: 'done' }, freshness: 'fresh', last_verified_at: checked })
  });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/dentist+in+Lahore' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve) => listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve));
  await until(() => data.jobs[0].status === 'done');
  assert.equal(sent.some((entry) => entry.type === 'READ_PLACE' || entry.type === 'READ_PANEL'), false, 'no detail read for a known place');
  assert.equal(data.leads[0].freshness, 'fresh');
  assert.equal(data.leads[0].last_verified_at, checked);
});

async function finishOneJob(settings) {
  const { createIndexedDB } = require('./fake-indexeddb');
  const core = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
    'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js'];
  const fake = createChrome();
  const { context: { MTK } } = loadSources([...core, 'background.js'], { fake, globals: { indexedDB: createIndexedDB(),
    fetch: async (url) => String(url).startsWith('https://crm.example')
      ? { ok: false, status: 503, headers: { get: () => null }, json: async () => ({}), text: async () => '' }
      : { json: async () => [] } } });
  MTK.panelWorthOpening = () => false;
  MTK.randomGap = () => 1;
  await MTK.Store.saveJob({ job_key: 'k', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 50, collected: 0, page: 1, lease_owner: 'w', lease_expires_at: Date.now() + 120_000 });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/pharmacy+in+Lahore' });
  await fake.chrome.storage.local.set({ running: true, settings,
    workers: [{ tabId: tab.id, job_key: 'k', owner: 'w', nextActionAt: 0 }] });
  fake.chrome.tabs.sendMessage = async (_id, message) => message.type === 'FEED_STEP'
    ? { feedReady: true, reachedEnd: true, cardCount: 2, records: [
      { card_index: 0, place_id: 'ChIJa', name: 'Al Noor Pharmacy', phone: '0300 1234567' },
      { card_index: 1, place_id: 'ChIJb', name: 'No Phone Chemist' }] }
    : undefined;
  const handler = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve) => handler({ type: 'PAGE_READY' }, { tab }, resolve));
  await until(() => fake.state.notifications.has('mtk-collector-done'));
  return { events: await MTK.Store.getAll('events'), message: fake.state.notifications.get('mtk-collector-done').message };
}


test('a finished job sends its leads to a connected CRM and the last one notifies', async () => {
  const { events, message } = await finishOneJob({ crm: { baseUrl: 'https://crm.example', token: 'mtkc_x' } });
  const auto = events.find((entry) => entry.type === 'crm_auto_sync');
  assert.ok(auto, 'the job queued its leads for the CRM');
  assert.equal(auto.details.queued, 1, 'only the lead with a phone is sent');
  assert.match(message, /1 search done/);
});

test('nothing is sent without a CRM connection or with auto-send turned off', async () => {
  for (const settings of [{}, { crm: { baseUrl: 'https://crm.example', token: 'mtkc_x' }, autoSync: false }]) {
    const { events, message } = await finishOneJob(settings);
    assert.equal(events.some((entry) => entry.type === 'crm_auto_sync'), false);
    assert.match(message, /search done/, 'the finish notification still appears');
  }
});

test('two failed in-list reads stop further clicks for that search; card details are kept (1.3.2)', async () => {
  const { fake, data, events, sent } = setup({ readPlace: () => ({ ok: false }), count: 4, noLinks: true });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/dentist+in+Lahore', windowId: 7 });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve) => listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve));
  await until(() => data.jobs[0].status === 'done');
  assert.equal(sent.filter((entry) => entry.type === 'READ_PANEL').length, 2, 'clicks stop after two failures');
  assert.equal(events.filter((entry) => entry.type === 'panel_reads_stopped').length, 1);
  assert.equal(data.leads.length, 4, 'every business is still saved from its card');
});
