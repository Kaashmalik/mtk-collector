'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createIndexedDB } = require('./fake-indexeddb');
const { loadSources } = require('./harness');

const core = [
  'lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
  'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js'
];
function loadCore(globals = {}) { return loadSources(core, { globals }); }
function node(text, attrs = {}) {
  return {
    textContent: text,
    innerText: text,
    getAttribute(name) { return attrs[name] ?? null; }
  };
}

test('Unicode normalization preserves Arabic and Urdu letters and folds accents', () => {
  const { context } = loadCore();
  assert.equal(context.MTK.normText('Pâtisserie Café'), 'patisserie cafe');
  assert.equal(context.MTK.normText('صيدلية النهدي'), 'صيدلية النهدي');
  assert.equal(context.MTK.normText('میڈیکل سٹور'), 'میڈیکل سٹور');
});

test('phone rules normalize supported markets and preserve unknowns without guessing', () => {
  const { context } = loadCore();
  const parse = context.MTK.parsePhone;
  assert.deepEqual(JSON.parse(JSON.stringify(parse('0300 1234567', 'PK'))), { raw: '0300 1234567', e164: '+923001234567', type: 'mobile' });
  assert.equal(parse('042 111 123456', 'PK').e164, '+9242111123456');
  assert.equal(parse('0501234567', 'AE').e164, '+971501234567');
  assert.equal(parse('+44 7700 900123', 'GB').e164, '+447700900123');
  assert.equal(parse('(212) 555-0123', 'US').e164, '+12125550123');
  assert.equal(parse('not a phone', 'PK').e164, '');
  assert.equal(parse('not a phone', 'PK').raw, 'not a phone');
});

test('card parser extracts key fields and flags a results-container drift', () => {
  const rating = node('4.6 stars · 1,234 reviews', { 'aria-label': '4.6 stars 1,234 reviews' });
  const card = {
    textContent: 'Al Noor Pharmacy 4.6 stars 1,234 reviews Pharmacy',
    innerText: 'Al Noor Pharmacy 4.6 stars 1,234 reviews Pharmacy',
    getAttribute(name) { return ({ 'data-place-id': 'ChIJexample', href: '/maps/place/Al-Noor' })[name] ?? null; },
    querySelector(selector) {
      return ({
        '[role="heading"]': node('Al Noor Pharmacy'),
        '[aria-label*="stars"]': rating,
        '[data-item-id*="address"]': node('1 Main Road'),
        'a[href^="tel:"]': node('', { href: 'tel:+923001234567' }),
        'a[aria-label*="Website"]': node('', { href: 'https://alnoor.example/' }),
        '[data-category], .category': node('Pharmacy')
      })[selector] || null;
    }
  };
  const results = { querySelectorAll(selector) { return selector === 'div[role="article"]' ? [card] : []; } };
  const doc = {
    querySelector(selector) { return selector === 'div[role="feed"]' ? results : selector.includes('Next') ? node('Next') : null; },
    querySelectorAll() { return []; }
  };
  const { context } = loadCore();
  const parsed = context.MTK.parseCardPage(doc, { keyword: 'pharmacy', city: 'Lahore', cc: 'PK' });
  assert.equal(parsed.drift, false);
  assert.equal(parsed.hasNext, true);
  assert.equal(parsed.records[0].name, 'Al Noor Pharmacy');
  assert.equal(parsed.records[0].place_id, 'ChIJexample');
  assert.equal(parsed.records[0].rating, 4.6);
  assert.equal(parsed.records[0].review_count, 1234);
  assert.equal(parsed.records[0].address, '1 Main Road');
  assert.equal(parsed.records[0].phone, '+923001234567');
  const broken = context.MTK.parseCardPage({ ...doc, querySelector: (selector) => selector === 'div[role="feed"]' ? { querySelectorAll: () => [card, { querySelector: () => null, getAttribute: () => '' }, { querySelector: () => null, getAttribute: () => '' }] } : null }, {});
  assert.equal(broken.drift, true);
  const empty = context.MTK.parseCardPage({
    body: { innerText: 'Your search did not match any places' },
    querySelector: () => null,
    querySelectorAll: () => []
  }, { url: 'https://www.google.com/search?q=none' });
  assert.equal(empty.noResults, true);
  assert.equal(empty.drift, false);
});

test('dedupe keys prioritize place id and fallback to a stable normalized-name hash', async () => {
  const { context } = loadCore();
  assert.equal(await context.MTK.leadKey({ place_id: 'abc', name: 'Store' }), 'pid:abc');
  const first = await context.MTK.leadKey({ name: 'Pâtisserie Café', address: '1 Main St' });
  const second = await context.MTK.leadKey({ name: 'Patisserie Cafe', address: '1 Main St' });
  assert.match(first, /^h:[a-f0-9]{40}$/);
  assert.equal(first, second);
  const near = context.MTK.findDuplicate({ name: 'Al Noor Pharmac', lat: 31.5204, lon: 74.3587 }, [{ name: 'Al Noor Pharmacy', lat: 31.5205, lon: 74.3588 }]);
  assert.ok(near);
  assert.equal(context.MTK.findDuplicate({ name: 'Al Noor Pharmacy', lat: 31.5204, lon: 74.3587 }, [{ name: 'Al Noor Pharmacy', lat: 31.6, lon: 74.4 }]), null);
  const preserved = context.MTK.mergeLead({ phone: 'old', last_seen: '2026-01-02', field_sources: { phone: { conf: 0.9, at: '2026-01-02' } } }, { phone: 'new', last_seen: '2026-01-03', field_sources: { phone: { conf: 0.8, at: '2026-01-03' } } });
  assert.equal(preserved.phone, 'old');
});

test('queue ordering is stable and checkpoints never move backward', () => {
  const { context } = loadCore();
  const shuffled = context.MTK.stableShuffle([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'seed').map((item) => item.id);
  assert.deepEqual(shuffled, context.MTK.stableShuffle([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'seed').map((item) => item.id));
  assert.deepEqual(JSON.parse(JSON.stringify(context.MTK.advanceCheckpoint({ page: 3, index: 5 }, { page: 2, index: 99 }))), { page: 3, index: 5 });
  assert.deepEqual(JSON.parse(JSON.stringify(context.MTK.advanceCheckpoint({ page: 3, index: 5 }, { page: 3, index: 6 }))), { page: 3, index: 6 });
});

test('block detection applies the 15→30→60→120 ladder and stops on two blocks', () => {
  const { context } = loadCore();
  assert.equal(context.MTK.detectBlock({ url: 'https://www.google.com/sorry/index' }), true);
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => context.MTK.nextCooldown(n)), [15, 30, 60, 120, 120]);
  const first = context.MTK.recordBlock({}, 1000);
  const second = context.MTK.recordBlock(first, 2000);
  assert.equal(first.cooldownUntil, 901000);
  assert.equal(second.stopForDay, true);
  assert.equal(context.MTK.GUARD_DEFAULTS.maxTabs, 2);
  assert.equal(context.MTK.GUARD_DEFAULTS.dailyLeadCap, 300);
  assert.equal(context.MTK.randomGap(4000, 9000, () => 0) >= 4000, true);
  assert.equal(context.MTK.randomGap(5000, 10000, () => 0.999) <= 10000, true);
});

test('IndexedDB store writes leads, monotonic checkpoints, and expiring leases', async () => {
  const { context } = loadSources([...core, 'lib/store.js'], { globals: { indexedDB: createIndexedDB() } });
  const saved = await context.MTK.Store.saveLead({ place_id: 'pid-one', name: 'Al Noor', address: 'Main Road', phone_e164: '+923001234567' });
  assert.equal(saved.lead_key, 'pid:pid-one');
  // A shared phone only joins the same branch (matching name and address, plan §8.1).
  assert.equal((await context.MTK.Store.findDuplicate({ name: 'Al Noor', address: 'Main Road', phone_e164: '+923001234567' })).lead_key, 'pid:pid-one');
  assert.equal(await context.MTK.Store.findDuplicate({ name: 'Al Noor', address: 'Canal Bank Road', phone_e164: '+923001234567' }), null);
  await context.MTK.Store.addEvent({ type: 'test_event' });
  assert.equal((await context.MTK.Store.getAll('events'))[0].type, 'test_event');
  await context.MTK.Store.saveCheckpoint('job-one', { page: 4, index: 2 });
  const checkpoint = await context.MTK.Store.saveCheckpoint('job-one', { page: 2, index: 99 });
  assert.deepEqual(JSON.parse(JSON.stringify(checkpoint)), { page: 4, index: 2, job_key: 'job-one', updated_at: checkpoint.updated_at });
  await context.MTK.Store.saveJob({ job_key: 'job-one', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', lease_expires_at: 1, attempts: 0 });
  const claimed = await context.MTK.Store.claimNextJob('worker-a', 1000);
  assert.equal(claimed.lease_owner, 'worker-a');
  assert.equal(claimed.attempts, 1);
  assert.equal(claimed.lease_expires_at, 121000);
});

test('background queue insertion is idempotent and does not reset saved progress', async () => {
  const fake = require('./harness').createChrome();
  const data = { jobs: [], events: [] };
  const MTK = {
    createBackup: (value) => value,
    jobKey: (job) => `${job.keyword}|${job.city}|${job.cc}`,
    Store: {
      async getAll(name) { return data[name] || []; },
      async saveJob(job) { data.jobs.push(job); return job; },
      async addEvent(event) { data.events.push(event); },
      async releaseTasks() { return 0; }
    }
  };
  loadSources(['background.js'], { fake, globals: { MTK } });
  const job = { keyword: 'pharmacy', city: 'Lahore', cc: 'PK', target: 60 };
  await fake.chrome.runtime.sendMessage({ type: 'ADD_JOBS', jobs: [job] });
  data.jobs[0].page = 3;
  data.jobs[0].collected = 18;
  await fake.chrome.runtime.sendMessage({ type: 'ADD_JOBS', jobs: [job] });
  assert.equal(data.jobs.length, 1);
  assert.equal(data.jobs[0].page, 3);
  assert.equal(data.jobs[0].collected, 18);
});

test('blocked result pauses collection, starts cooldown, and leaves the page for the human', async () => {
  const fake = require('./harness').createChrome();
  const data = { jobs: [{ job_key: 'pharmacy|Lahore|PK', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', active_tab_id: 1, lease_owner: 'worker' }], events: [] };
  const MTK = {
    createBackup: (value) => value,
    GUARD_DEFAULTS: { maxTabs: 2, dailyLeadCap: 300 },
    nextCooldown: (strikes) => [15, 30, 60, 120][Math.min(strikes - 1, 3)],
    recordBlock(state) { const strikes = (state.strikes || 0) + 1; return { strikes, blocksToday: (state.blocksToday || 0) + 1, cooldownUntil: Date.now() + 900000, stopForDay: (state.blocksToday || 0) + 1 >= 2, requiresHuman: true, day: new Date().toISOString().slice(0, 10) }; },
    Store: {
      async getAll(name) { return data[name] || []; },
      async updateJob(key, changes) { const job = data.jobs.find((entry) => entry.job_key === key); Object.assign(job, changes); return job; },
      async addEvent(event) { data.events.push(event); }
    }
  };
  await fake.chrome.tabs.create({ url: 'https://www.google.com/sorry/index' });
  require('./harness').withDurableStoreStub(MTK);
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: 1, job_key: data.jobs[0].job_key, owner: 'worker' }] });
  fake.chrome.tabs.sendMessage = async () => ({ blocked: true });
  loadSources(['background.js'], { fake, globals: { MTK } });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  const response = await new Promise((resolve, reject) => {
    listener({ type: 'PAGE_READY' }, { tab: { id: 1 } }, resolve);
    setTimeout(() => reject(new Error('background did not respond')), 500);
  });
  assert.equal(response.ok, true);
  const stored = await fake.chrome.storage.local.get(['running', 'guard', 'workers']);
  assert.equal(stored.running, false);
  assert.equal(stored.guard.requiresHuman, true);
  assert.equal(stored.guard.cooldownUntil > Date.now(), true);
  assert.equal(data.jobs[0].status, 'paused');
  assert.equal(data.jobs[0].active_tab_id, 1);
  assert.equal(fake.state.tabs.has(1), true);
});
