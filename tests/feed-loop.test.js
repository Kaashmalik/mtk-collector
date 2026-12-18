'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChrome, loadSources } = require('./harness');

const fetchConfigGlobals = { fetch: async () => ({ json: async () => [] }) };

// Background stub whose MTK object is augmented by the REAL lib/guard.js loaded into the
// same vm-visible object, so pacing and block state run production code (phase4c pattern).
function feedStub(jobs = []) {
  const data = { jobs: [...jobs], events: [], leads: [] };
  const calls = { events: [], saveLead: [] };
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
      async claimNextJob() { return null; }
    }
  };
  return { data, calls, MTK };
}

function loadBackground(fake, MTK, globals = {}) {
  require('./harness').withDurableStoreStub(MTK);
  loadSources(['lib/guard.js'], { globals: { MTK } });
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals, ...globals } });
  MTK.randomGap = () => 1; // steps run at test speed (guard.js may have defined a 4-9s gap)
  return fake.chrome.runtime.onMessage.listeners()[0];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, timeoutMs = 2500) {
  const startedAt = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error('condition never became true');
    await sleep(20);
  }
}

function record(index, placeId, name, phone) {
  return { card_index: index, place_id: placeId, name, phone };
}

test('jobs open the real Google Maps search surface, not the paginated search page', async () => {
  const fake = createChrome();
  const { MTK } = feedStub([{ job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'queued' }]);
  let claimed = 0;
  MTK.Store.claimNextJob = async () => (claimed += 1) === 1
    ? { job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', target: 10, collected: 0, page: 1 }
    : null;
  await fake.chrome.storage.local.set({ running: true });
  loadBackground(fake, MTK);
  await fake.chrome.alarms.onAlarm.emit({ name: 'mtk-collector-tick' });
  await until(async () => claimed >= 1); // drive claims past the first job, then stops on null
  const tab = [...fake.state.tabs.values()][0];
  assert.ok(tab, 'a collection tab was opened');
  assert.ok(tab.url.startsWith('https://www.google.com/maps/search/'), `the Maps feed surface is used, got ${tab.url}`);
  assert.ok(tab.url.includes(encodeURIComponent('pharmacy in Lahore')), 'the keyword+city query is embedded in the path');
  assert.ok(tab.url.includes('hl=en'), 'English UI keeps card markup stable');
});

test('the feed loop settles: three steps with no new cards end the job cleanly', async () => {
  const fake = createChrome();
  const { data, calls, MTK } = feedStub([{ job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 10, collected: 0, page: 1, lease_owner: 'w' }]);
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/pharmacy+in+Lahore' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  // Steps 1-2 stream new cards; steps 3-6 return the same rendered window with nothing
  // new while the feed height never changes. Settling needs the listing signature to
  // repeat (Phase 3), so step 3 only sets the baseline and steps 4-6 are the three
  // settled observations.
  const batches = [
    [record(0, 'ChIJ1', 'Al Noor Pharmacy', '0300 1234567'), record(1, 'ChIJ2', 'Glow Salon', '0301 2345678')],
    [record(0, 'ChIJ3', 'DHA Tailors', '0302 3456789')],
    [], [], []
  ];
  const stepMessages = [];
  const scrollMessages = [];
  fake.chrome.tabs.sendMessage = async (tabId, message) => {
    if (message.type === 'FEED_STEP') {
      stepMessages.push(message);
      const records = batches[Math.min(stepMessages.length - 1, batches.length - 1)];
      return { blocked: false, drift: false, noResults: false, feedReady: true, reachedEnd: false, cardCount: records.length, selectorHits: {}, records };
    }
    if (message.type === 'FEED_SCROLL') {
      scrollMessages.push(message);
      return { ok: true, feedReady: true, feedHeight: 9000, reachedEnd: false };
    }
    return undefined;
  };
  const listener = loadBackground(fake, MTK);
  await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 5000); });
  const done = calls.events.find((entry) => entry.type === 'job_done');
  assert.ok(done, 'the job finished');
  assert.equal(done.details.reason, 'feed_settled');
  assert.equal(done.details.collected, 3);
  assert.equal(data.jobs[0].status, 'done');
  assert.equal(data.jobs[0].collected, 3);
  assert.equal(data.jobs[0].page, 6, 'the step count is persisted as progress');
  assert.equal(stepMessages.length, 6, 'extraction ran once per step');
  assert.equal(scrollMessages.length, 6, 'every step scrolled once — stability is only observable after a scroll');
  assert.equal((await fake.chrome.storage.local.get(['workers'])).workers.length, 0, 'the worker is released');
  assert.equal(fake.state.tabs.has(tab.id), false, 'the tab is closed');
  const stats = (await fake.chrome.storage.local.get(['stats'])).stats;
  assert.equal(stats.leads, 3);
});

test('a feed that never renders pauses the job as feed_not_ready once its reloads are used up', async () => {
  const fake = createChrome();
  const { data, calls, MTK } = feedStub([{ job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 10, collected: 0, page: 1, lease_owner: 'w', recoveries: 2 }]);
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/pharmacy+in+Lahore' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  let stepMessages = 0;
  fake.chrome.tabs.sendMessage = async (tabId, message) => {
    if (message.type === 'FEED_STEP') {
      stepMessages += 1;
      return { blocked: false, feedReady: false, records: [], cardCount: 0, feedHeight: 0, reachedEnd: false, loading: false };
    }
    return undefined;
  };
  const listener = loadBackground(fake, MTK, { MTK_FEED_RETRY_MS: 1 });
  await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 5000); });
  assert.equal(stepMessages, 8, 'the feed gets a bounded number of chances to appear');
  assert.equal(data.jobs[0].status, 'paused');
  assert.equal(data.jobs[0].last_error, 'feed_not_ready');
  assert.ok(calls.events.some((entry) => entry.type === 'parser_drift' && entry.details.reason === 'feed_not_ready'));
  assert.equal((await fake.chrome.storage.local.get(['workers'])).workers.length, 0, 'the worker is released so the next job can start');
});

test('reaching the target ends the loop without scrolling the feed further', async () => {
  const fake = createChrome();
  const { data, calls, MTK } = feedStub([{ job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 2, collected: 0, page: 1, lease_owner: 'w' }]);
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/maps/search/pharmacy+in+Lahore' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: tab.id, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  let scrollMessages = 0;
  fake.chrome.tabs.sendMessage = async (tabId, message) => {
    if (message.type === 'FEED_STEP') {
      return { blocked: false, drift: false, noResults: false, feedReady: true, reachedEnd: false, cardCount: 2, selectorHits: {}, records: [record(0, 'ChIJ1', 'Al Noor Pharmacy', '0300 1234567'), record(1, 'ChIJ2', 'Glow Salon', '0301 2345678')] };
    }
    if (message.type === 'FEED_SCROLL') { scrollMessages += 1; return { ok: true, feedReady: true, feedHeight: 9000, reachedEnd: false }; }
    return undefined;
  };
  const listener = loadBackground(fake, MTK);
  await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 5000); });
  const done = calls.events.find((entry) => entry.type === 'job_done');
  assert.ok(done, 'the job finished');
  assert.equal(done.details.reason, 'target_reached');
  assert.equal(data.jobs[0].status, 'done');
  assert.equal(data.jobs[0].collected, 2);
  assert.equal(scrollMessages, 0, 'no extra scrolling once the target is met');
});
