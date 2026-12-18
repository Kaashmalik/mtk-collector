'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');

const core = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js'];
const storeScripts = [...core, 'lib/store.js'];
const fetchConfigGlobals = { fetch: async () => ({ json: async () => [] }) };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, timeoutMs = 2500) {
  const startedAt = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error('condition never became true');
    await sleep(20);
  }
}

// A background stub whose MTK object is augmented by the REAL lib/guard.js loaded into the
// same vm-visible object, so pacing, quiet hours, and block state run production code.
function stubWithRealGuard(jobs = []) {
  const data = { jobs: [...jobs], events: [], leads: [] };
  const calls = { events: [], saveLead: [], claims: 0 };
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
      async saveLead(lead) { calls.saveLead.push(lead); data.leads.push(lead); return lead; },
      async saveJob(job) { data.jobs.push(job); return job; },
      async updateJob(jobKey, changes) { const job = data.jobs.find((entry) => entry.job_key === jobKey); if (job) Object.assign(job, changes); return job; },
      async saveCheckpoint(jobKey, checkpoint) { return { job_key: jobKey, ...checkpoint }; },
      async findDuplicate() { return null; },
      async markSeen() {},
      async addEvent(event) { calls.events.push(event); data.events.push(event); },
      async claimNextJob() { calls.claims += 1; return null; }
    }
  };
  return { data, calls, MTK };
}
// Loads the real guard into the stub, then the background orchestrator on top.
function loadBackgroundWithRealGuard(fake, MTK) {
  require('./harness').withDurableStoreStub(MTK);
  loadSources(['lib/guard.js'], { globals: { MTK } });
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals } });
  return fake.chrome.runtime.onMessage.listeners()[0];
}

test('quiet hours window is inclusive of start, exclusive of end, and wraps midnight', () => {
  const { context } = loadSources(['lib/guard.js']);
  const at = (hour, minute) => new Date(2026, 11, 16, hour, minute);
  assert.equal(context.MTK.withinActiveHours(null, at(3, 0)), true, 'no config means always active');
  assert.equal(context.MTK.withinActiveHours({ enabled: false, start: '09:00', end: '21:00' }, at(3, 0)), true);
  const day = { enabled: true, start: '09:00', end: '21:00' };
  assert.equal(context.MTK.withinActiveHours(day, at(9, 0)), true);
  assert.equal(context.MTK.withinActiveHours(day, at(20, 59)), true);
  assert.equal(context.MTK.withinActiveHours(day, at(21, 0)), false);
  assert.equal(context.MTK.withinActiveHours(day, at(3, 0)), false);
  const night = { enabled: true, start: '20:00', end: '09:00' };
  assert.equal(context.MTK.withinActiveHours(night, at(23, 30)), true);
  assert.equal(context.MTK.withinActiveHours(night, at(3, 0)), true);
  assert.equal(context.MTK.withinActiveHours(night, at(12, 0)), false);
  assert.equal(context.MTK.withinActiveHours({ enabled: true, start: 'nope', end: '' }, at(3, 0)), true, 'invalid values can never wedge collection');
});

test('pacing adds a 60-120s breather after every 25-40 opened panels once Google shows strain', () => {
  const { context } = loadSources(['lib/guard.js']);
  const calm = context.MTK.pacingDecision(10, 25);
  assert.equal(calm.cooldown, false);
  assert.ok(calm.gapMs >= 1200 && calm.gapMs <= 2200, `calm step gap is Eclair pace (1.2-2.2s), got ${calm.gapMs}`);
  assert.equal(calm.streak, 10);
  const calmLong = context.MTK.pacingDecision(40, 25, 0);
  assert.equal(calmLong.cooldown, false, 'a calm run never takes a forced breather');
  assert.equal(calmLong.streak, 0);
  const rest = context.MTK.pacingDecision(40, 25, 2);
  assert.equal(rest.cooldown, true);
  assert.ok(rest.gapMs >= 60000 + 4200 && rest.gapMs <= 120000 + 7700, `breather is 60-120s on top of the heated step gap, got ${rest.gapMs}`);
  assert.equal(rest.streak, 0, 'the streak resets so the next breather is not immediate');
  for (let index = 0; index < 200; index += 1) {
    const limit = context.MTK.newPanelLimit();
    assert.ok(limit >= 25 && limit <= 40, `limit must roll in 25-40, got ${limit}`);
  }
});

test('drive idles outside the collection window and resumes inside it', async () => {
  const fake = createChrome();
  const { data, calls, MTK } = stubWithRealGuard([{ job_key: 'pharmacy|Lahore|PK', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'queued', collected: 0, page: 1, attempts: 0 }]);
  // A one-hour window that starts two hours from now: it can never contain the current time.
  const now = new Date();
  const startMinutes = (now.getHours() * 60 + now.getMinutes() + 120) % 1440;
  const endMinutes = (startMinutes + 60) % 1440;
  const fmt = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  await fake.chrome.storage.local.set({ running: true, settings: { activeHours: { enabled: true, start: fmt(startMinutes), end: fmt(endMinutes) } } });
  loadBackgroundWithRealGuard(fake, MTK);
  await fake.chrome.alarms.onAlarm.emit({ name: 'mtk-collector-tick' });
  await until(async () => (await fake.chrome.storage.local.get(['quiet'])).quiet === true);
  assert.equal(fake.state.tabs.size, 0, 'no collection tabs opened while quiet');
  assert.equal(data.jobs[0].status, 'queued', 'jobs are untouched while quiet');
  assert.ok(calls.events.some((entry) => entry.type === 'quiet_hours'));
  assert.equal(calls.claims, 0, 'nothing is claimed while quiet');
  // Disabling the window lets drive proceed again and clears the flag.
  await fake.chrome.storage.local.set({ settings: { activeHours: { enabled: false } } });
  await fake.chrome.alarms.onAlarm.emit({ name: 'mtk-collector-tick' });
  await until(async () => (await fake.chrome.storage.local.get(['quiet'])).quiet === false);
  assert.equal(calls.claims >= 1, true, 'the queue is worked once the window opens');
});

test('flipping stop mid-page ends the panel loop between reads', async () => {
  const fake = createChrome();
  const { MTK } = stubWithRealGuard([{ job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 10, collected: 0, page: 1, lease_owner: 'w' }]);
  MTK.panelWorthOpening = () => true;
  loadBackgroundWithRealGuard(fake, MTK);
  MTK.randomGap = () => 1; // panel reads run at test speed
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/pharmacy+in+Lahore' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  const panelCalls = [];
  fake.chrome.tabs.sendMessage = async (tabId, message) => {
    if (message.type === 'FEED_STEP') {
      return {
        blocked: false, drift: false, noResults: false, feedReady: true, reachedEnd: false, cardCount: 3, selectorHits: {},
        records: [
          { card_index: 0, place_id: 'ChIJ1', name: 'Al Noor Pharmacy', phone: '0300 1234567' },
          { card_index: 1, place_id: 'ChIJ2', name: 'Glow Salon', phone: '0301 2345678' },
          { card_index: 2, place_id: 'ChIJ3', name: 'DHA Tailors', phone: '0302 3456789' }
        ]
      };
    }
    if (message.type === 'FEED_SCROLL') return { ok: true, feedReady: true, feedHeight: 100, reachedEnd: false };
    if (message.type === 'READ_PANEL') {
      panelCalls.push(message.cardIndex);
      await fake.chrome.storage.local.set({ running: false }); // the human hits Stop mid-loop
      const at = new Date().toISOString();
      return { panel: { name: 'Al Noor Pharmacy', phone: '0300 1234567', field_sources: { phone: { v: '0300 1234567', src: 'panel', at, conf: 0.95 } } } };
    }
    return undefined;
  };
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 3000); });
  assert.equal(panelCalls.length, 1, `the loop stops after the running flag flips (opened ${panelCalls.length} panels)`);
});

test('a long panel streak inserts a 60-120s breather before the next page', async () => {
  const fake = createChrome();
  const { data, calls, MTK } = stubWithRealGuard([{ job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 10, collected: 0, page: 2, lease_owner: 'w', panel_streak: 40, panel_streak_limit: 25, pace_heat: 2 }]);
  loadBackgroundWithRealGuard(fake, MTK);
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/pharmacy+in+Lahore' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  fake.chrome.tabs.sendMessage = async (tabId, message) => {
    if (message.type === 'FEED_STEP') {
      return { blocked: false, drift: false, noResults: false, feedReady: true, reachedEnd: false, cardCount: 1, selectorHits: {}, records: [{ card_index: 0, place_id: 'ChIJ1', name: 'Al Noor Pharmacy', phone: '0300 1234567' }] };
    }
    if (message.type === 'FEED_SCROLL') return { ok: true, feedReady: true, feedHeight: 100, reachedEnd: false };
    return undefined;
  };
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 3000); });
  const cooldownEvent = calls.events.find((entry) => entry.type === 'pacing_cooldown');
  assert.ok(cooldownEvent, 'breather is recorded in the event log');
  assert.ok(cooldownEvent.details.ms >= 60000 && cooldownEvent.details.ms <= 120000, `breather is 60-120s, got ${cooldownEvent.details.ms}`);
  const workers = (await fake.chrome.storage.local.get(['workers'])).workers;
  assert.ok(workers[0].nextActionAt - Date.now() > 60000, `the next feed scan waits at least 60s, got ${workers[0].nextActionAt - Date.now()}ms`);
  assert.equal(data.jobs[0].status, 'running');
  assert.equal(data.jobs[0].panel_streak, 0, 'streak resets after the breather');
  assert.ok(data.jobs[0].panel_streak_limit >= 25 && data.jobs[0].panel_streak_limit <= 40, 'the limit re-rolls after a breather');
});

test('content pings a keep-alive every interval and the worker answers it', async () => {
  const fake = createChrome();
  const sent = [];
  const originalSend = fake.chrome.runtime.sendMessage;
  fake.chrome.runtime.sendMessage = (message, callback) => { sent.push(message); return originalSend(message, callback); };
  const doc = { body: { innerText: 'Results' }, querySelectorAll: () => [], querySelector: () => null };
  loadSources(['shared.js', 'lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'content.js'], {
    fake,
    globals: { document: doc, location: { href: 'https://www.google.com/search?q=x&udm=local' }, MTK_KEEPALIVE_MS: 120 }
  });
  await until(() => sent.some((message) => message?.type === 'PING_CONTENT'));
  const workerFake = createChrome();
  const { MTK } = stubWithRealGuard([]);
  loadBackgroundWithRealGuard(workerFake, MTK);
  const response = await workerFake.chrome.runtime.sendMessage({ type: 'PING_CONTENT' });
  assert.deepEqual(JSON.parse(JSON.stringify(response)), { ok: true, alive: true });
});

test('events trim by cursor and the tail read stays O(log n) at scale', async () => {
  const { context } = loadSources(storeScripts, { globals: { indexedDB: createIndexedDB() } });
  for (let n = 0; n < 5005; n += 1) await context.MTK.Store.addEvent({ type: 'noise', n });
  assert.equal(await context.MTK.Store.count('events'), 5000, 'the log is capped at 5000');
  const newest = await context.MTK.Store.tail('events', 3);
  assert.deepEqual(JSON.parse(JSON.stringify(newest.map((entry) => entry.n))), [5004, 5003, 5002], 'tail reads newest-first without getAll');
});

test('index counts feed the poll path without loading every lead', async () => {
  const { context } = loadSources(storeScripts, { globals: { indexedDB: createIndexedDB() } });
  await context.MTK.Store.saveLead({ place_id: 'p1', name: 'Al Noor', phone_e164: '+923001234567' });
  await context.MTK.Store.saveLead({ place_id: 'p2', name: 'Glow Salon', email: 'hi@glow.example', website: 'https://glow.example/' });
  await context.MTK.Store.saveLead({ place_id: 'p3', name: 'DHA Tailors' });
  assert.equal(await context.MTK.Store.count('leads'), 3);
  assert.equal(await context.MTK.Store.countIndexed('leads', 'phone_e164'), 1);
  assert.equal(await context.MTK.Store.countIndexed('leads', 'email'), 1);
  assert.equal(await context.MTK.Store.countIndexed('leads', 'website_domain'), 1);
});

test('collection-time dedupe is index-only — the O(n) geo scan never runs mid-run', async () => {
  const { context } = loadSources(storeScripts, { globals: { indexedDB: createIndexedDB() } });
  await context.MTK.Store.saveLead({ place_id: 'geo1', name: 'Al Noor Pharmacy', lat: 31.5204, lon: 74.3587 });
  assert.equal(await context.MTK.Store.findDuplicate({ name: 'Al Noor Pharmac', lat: 31.5205, lon: 74.3588 }), null, 'near-duplicate geo matching is an export-time concern, never a hot-path lookup');
  assert.ok(await context.MTK.Store.findDuplicate({ place_id: 'geo1' }), 'exact identity still resolves through the index');
});

test('GET_STATE counts leads via indexes and tails events, never a full-table load', async () => {
  const fake = createChrome();
  const all = ['shared.js', ...core, 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'background.js'];
  const { context } = loadSources(all, { fake, globals: { indexedDB: createIndexedDB(), ...fetchConfigGlobals } });
  await context.MTK.Store.addEvent({ type: 'e1' });
  await context.MTK.Store.addEvent({ type: 'e2' });
  await context.MTK.Store.saveLead({ place_id: 'p1', name: 'Al Noor', phone_e164: '+923001234567' });
  await context.MTK.Store.saveLead({ place_id: 'p2', name: 'Glow Salon' });
  const state = await fake.chrome.runtime.sendMessage({ type: 'GET_STATE' });
  assert.equal(state.ok, true);
  assert.equal(state.counts.leads, 2);
  assert.equal(state.counts.phones, 1);
  assert.equal(state.counts.websites, 0);
  assert.equal(state.counts.emails, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(state.events.map((entry) => entry.type))), ['e1', 'e2'], 'events arrive oldest-to-newest like before');
});
