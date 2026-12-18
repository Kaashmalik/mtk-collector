'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChrome, loadSources } = require('./harness');

const lib = ['lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js'];

function blockStub() {
  const data = { jobs: [], events: [], leads: [] };
  const calls = { saveLead: [], events: [] };
  const MTK = {
    createBackup: (value) => value,
    GUARD_DEFAULTS: { maxTabs: 2, dailyLeadCap: 300 },
    nextCooldown: (strikes) => [15, 30, 60, 120][Math.min(Math.max(0, strikes - 1), 3)],
    recordBlock(state) {
      const day = new Date().toISOString().slice(0, 10);
      const blocksToday = (state.day === day ? Number(state.blocksToday || 0) : 0) + 1;
      const strikes = Number(state.strikes || 0) + 1;
      return { day, strikes, blocksToday, cooldownUntil: Date.now() + MTK.nextCooldown(strikes) * 60_000, stopForDay: blocksToday >= 2, requiresHuman: true };
    },
    randomGap: () => 1,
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
  require('./harness').withDurableStoreStub(MTK);
  return { data, calls, MTK };
}

const fetchConfigGlobals = { fetch: async () => ({ json: async () => [] }) };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('challenge classification separates consent, captcha, and rate limiting', () => {
  const { context } = loadSources(['lib/guard.js']);
  const classify = context.MTK.classifyChallenge;
  assert.deepEqual(JSON.parse(JSON.stringify(classify({ url: 'https://consent.google.com/m?continue=x' }))), { blocked: true, kind: 'consent' });
  assert.deepEqual(JSON.parse(JSON.stringify(classify({ url: '', text: 'Before you continue to Google' }))), { blocked: true, kind: 'consent' });
  assert.deepEqual(JSON.parse(JSON.stringify(classify({ url: 'https://www.google.com/sorry/index' }))), { blocked: true, kind: 'captcha' });
  assert.deepEqual(JSON.parse(JSON.stringify(classify({ text: 'Our systems have detected unusual traffic' }))), { blocked: true, kind: 'captcha' });
  assert.deepEqual(JSON.parse(JSON.stringify(classify({ text: 'Too many requests' }))), { blocked: true, kind: 'rate_limited' });
  assert.deepEqual(JSON.parse(JSON.stringify(classify({ url: 'https://www.google.com/search?q=x', text: 'Results' }))), { blocked: false, kind: '' });
});

test('content ignores hidden captcha widgets and reports challenge status on demand', () => {
  const fake = createChrome();
  const visibleNode = { getClientRects() { return [{}, {}]; } };
  const hiddenNode = { getClientRects() { return []; } };
  const doc = {
    body: { innerText: 'Al Noor Pharmacy results page' },
    querySelectorAll(selector) { return /recaptcha|captcha/.test(selector) ? [hiddenNode, hiddenNode] : []; },
    querySelector: () => null
  };
  const { context, chrome } = loadSources(['shared.js', 'lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'content.js'], {
    fake,
    globals: { document: doc, location: { href: 'https://www.google.com/search?q=pharmacy&udm=local' } }
  });
  assert.equal(context.MTKContent.visibleCaptcha(doc), false, 'hidden widgets do not count');
  assert.equal(context.MTKContent.visibleCaptcha({ ...doc, querySelectorAll: () => [visibleNode] }), true, 'a rendered widget counts');
  const listener = chrome.runtime.onMessage.listeners()[0];
  let cleanStatus = null;
  listener({ type: 'CHALLENGE_STATUS' }, {}, (value) => { cleanStatus = value; });
  assert.deepEqual(JSON.parse(JSON.stringify(cleanStatus)), { blocked: false, kind: '' });
  const sorry = loadSources(['shared.js', 'lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'content.js'], {
    fake: createChrome(),
    globals: { document: doc, location: { href: 'https://www.google.com/sorry/index' } }
  });
  const sorryListener = sorry.chrome.runtime.onMessage.listeners()[0];
  let sorryStatus = null;
  sorryListener({ type: 'CHALLENGE_STATUS' }, {}, (value) => { sorryStatus = value; });
  assert.deepEqual(JSON.parse(JSON.stringify(sorryStatus)), { blocked: true, kind: 'captcha' });
});

test('content feed handlers extract before scrolling and report honest feed metrics', async () => {
  const fake = createChrome();
  const scrolls = [];
  const card = {
    innerText: 'Al Noor Pharmacy',
    getAttribute: () => null,
    querySelector(selector) {
      return selector === 'a[aria-label][href*="/maps/place/"]'
        ? { textContent: '', innerText: '', getAttribute: (name) => (name === 'aria-label' ? 'Al Noor Pharmacy' : null) }
        : null;
    }
  };
  const feed = {
    scrollHeight: 8000,
    textContent: 'Results feed',
    querySelectorAll(selector) { return selector === 'div[role="article"]' ? [card] : []; },
    querySelector: () => null,
    scrollTo(_x, y) { scrolls.push(y); },
    dispatchEvent() { scrolls.push('event'); }
  };
  const doc = {
    body: { innerText: 'Results' },
    querySelector(selector) { return selector === 'div[role="feed"]' ? feed : null; },
    querySelectorAll: () => []
  };
  loadSources(['shared.js', 'lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'content.js'], {
    fake,
    globals: { document: doc, location: { href: 'https://www.google.com/maps/search/pharmacy+in+Lahore' } }
  });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  const step = await new Promise((resolve, reject) => {
    listener({ type: 'FEED_STEP', query: {} }, {}, resolve);
    setTimeout(() => reject(new Error('FEED_STEP did not respond')), 2000);
  });
  assert.equal(step.feedReady, true);
  assert.equal(step.blocked, false);
  assert.equal(step.feedHeight, 8000);
  assert.equal(step.reachedEnd, false, 'the marker text is absent from this feed');
  assert.equal(step.records.length, 1);
  assert.equal(step.records[0].name, 'Al Noor Pharmacy');
  assert.equal(scrolls.length, 0, 'extraction never scrolls — cards are read before Maps can virtualise them away');
  const scroll = await new Promise((resolve, reject) => {
    listener({ type: 'FEED_SCROLL' }, {}, resolve);
    setTimeout(() => reject(new Error('FEED_SCROLL did not respond')), 2000);
  });
  assert.equal(scroll.ok, true);
  assert.equal(scroll.feedHeight, 8000);
  assert.ok(scrolls.length >= 1, 'the feed container itself is scrolled, not the window');
  assert.ok(scrolls.includes(8000), 'the feed is pushed to its bottom edge');
  // A page with no feed reports not-ready instead of pretending to parse.
  doc.querySelector = () => null;
  const noFeed = await new Promise((resolve, reject) => {
    listener({ type: 'FEED_STEP', query: {} }, {}, resolve);
    setTimeout(() => reject(new Error('no-feed step did not respond')), 2000);
  });
  assert.equal(noFeed.feedReady, false);
});

test('a block triggers notification, badge, and a persisted challenge log', async () => {
  const fake = createChrome();
  const { data, MTK } = blockStub();
  data.jobs.push({ job_key: 'pharmacy|Lahore|PK', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', active_tab_id: 1, lease_owner: 'w' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: 1, job_key: 'pharmacy|Lahore|PK', owner: 'w' }] });
  await fake.chrome.tabs.create({ url: 'https://www.google.com/sorry/index' });
  fake.chrome.tabs.sendMessage = async () => ({ blocked: true, kind: 'captcha' });
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals, MTK_CHALLENGE_POLL_MS: 3600_000 } });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  const response = await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: 1 } }, resolve); setTimeout(() => reject(new Error('no response')), 2000); });
  assert.equal(response.ok, true);
  const stored = await fake.chrome.storage.local.get(['guard', 'challengeLog']);
  assert.equal(stored.guard.challenge.kind, 'captcha');
  assert.equal(stored.guard.challenge.tabId, 1);
  assert.equal(stored.challengeLog.at(-1).event, 'blocked');
  assert.equal(stored.challengeLog.at(-1).cooldown_minutes, 15);
  const notification = fake.state.notifications.get('mtk-collector-challenge');
  assert.ok(notification, 'desktop notification created');
  assert.deepEqual(JSON.parse(JSON.stringify(notification.buttons)), [{ title: 'Open the tab' }, { title: 'Stop collection' }]);
  assert.equal(fake.state.badge.text, '!');
});

test('the watcher trusts a solve only after two consecutive clean polls', async () => {
  const fake = createChrome();
  const { data, MTK } = blockStub();
  data.jobs.push({ job_key: 'pharmacy|Lahore|PK', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', active_tab_id: 1, lease_owner: 'w' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: 1, job_key: 'pharmacy|Lahore|PK', owner: 'w' }] });
  await fake.chrome.tabs.create({ url: 'https://www.google.com/sorry/index' });
  let pollResult = { blocked: true, kind: 'captcha' };
  fake.chrome.tabs.sendMessage = async () => pollResult;
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals, MTK_CHALLENGE_POLL_MS: 5 } });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: 1 } }, resolve); setTimeout(() => reject(new Error('no response')), 2000); });
  assert.equal((await fake.chrome.storage.local.get(['guard'])).guard.challenge.solvedAt, null);
  pollResult = { blocked: false, kind: '' };
  await sleep(60);
  const guard = (await fake.chrome.storage.local.get(['guard'])).guard;
  assert.ok(guard.challenge.solvedAt, 'solve detected after clean polls');
  assert.equal(guard.challenge.resolvedBy, 'auto_detected');
  assert.equal(fake.state.badge.text, '', 'badge cleared once solved');
  assert.equal(fake.state.notifications.has('mtk-collector-challenge'), false, 'notification cleared');
  assert.equal((await fake.chrome.storage.local.get(['challengeLog'])).challengeLog.at(-1).event, 'solved');
  assert.equal(guard.requiresHuman, true, 'the human still confirms resume; the cooldown still applies');
});

test('resume reads the solved page in place instead of recreating it', async () => {
  const fake = createChrome();
  const { data, MTK } = blockStub();
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy+in+Lahore&udm=local' });
  const createdTabs = [];
  const originalCreate = fake.chrome.tabs.create.bind(fake.chrome.tabs);
  fake.chrome.tabs.create = async (properties) => { createdTabs.push(properties); return originalCreate(properties); };
  data.jobs.push({ job_key: 'pharmacy|Lahore|PK', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'paused', last_error: 'block_detected', active_tab_id: tab.id, collected: 0, page: 2, target: 10 });
  await fake.chrome.storage.local.set({ running: false, guard: { day: new Date().toISOString().slice(0, 10), requiresHuman: true, stopForDay: false, cooldownUntil: 0, challenge: { tabId: tab.id, kind: 'captcha' } } });
  const scanCalls = [];
  fake.chrome.tabs.sendMessage = async (tabId, message) => {
    if (message.type === 'FEED_STEP') {
      scanCalls.push({ tabId, type: message.type });
      return { blocked: false, drift: false, noResults: false, feedReady: true, reachedEnd: true, cardCount: 1, selectorHits: {}, records: [{ card_index: 0, place_id: 'ChIJx', name: 'Al Noor Pharmacy', phone: '0300 1234567' }] };
    }
    return undefined;
  };
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals, MTK_CHALLENGE_POLL_MS: 3600_000 } });
  const response = await fake.chrome.runtime.sendMessage({ type: 'RESUME_AFTER_HUMAN' });
  assert.equal(response.ok, true);
  assert.equal(createdTabs.length, 0, 'no new tab was created');
  assert.ok(scanCalls.some((entry) => entry.type === 'FEED_STEP' && entry.tabId === tab.id), 'the solved page is scanned in place');
  assert.equal(data.jobs[0].status, 'done', 'the job finishes from the reused tab');
  assert.ok(data.jobs[0].page >= 1, 'the feed step count is persisted as progress');
  assert.equal(fake.state.badge.text, '');
  const log = (await fake.chrome.storage.local.get(['challengeLog'])).challengeLog;
  assert.equal(log.at(-1).event, 'resumed');
  assert.equal(log.at(-1).reused_tabs, 1);
});

test('go-to-blocked-tab activates the interrupted tab from the notification banner', async () => {
  const fake = createChrome();
  const { MTK } = blockStub();
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/sorry/index' });
  await fake.chrome.storage.local.set({ guard: { requiresHuman: true, challenge: { tabId: tab.id, kind: 'captcha' } } });
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals, MTK_CHALLENGE_POLL_MS: 3600_000 } });
  const response = await fake.chrome.runtime.sendMessage({ type: 'GO_TO_BLOCKED_TAB' });
  assert.equal(response.ok, true);
  assert.equal((await fake.chrome.tabs.get(tab.id)).active, true);
});

test('a solved CAPTCHA shortens the cooldown and collection resumes on its own (1.3.2)', async () => {
  const fake = createChrome();
  const { data, MTK } = blockStub();
  data.jobs.push({ job_key: 'pharmacy|Lahore|PK', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', active_tab_id: 1, lease_owner: 'w' });
  await fake.chrome.storage.local.set({ running: true, workers: [{ tabId: 1, job_key: 'pharmacy|Lahore|PK', owner: 'w' }] });
  await fake.chrome.tabs.create({ url: 'https://www.google.com/sorry/index' });
  let pollResult = { blocked: true, kind: 'captcha' };
  fake.chrome.tabs.sendMessage = async () => pollResult;
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals, MTK_CHALLENGE_POLL_MS: 5, MTK_SOLVED_RESUME_MS: 40 } });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: 1 } }, resolve); setTimeout(() => reject(new Error('no response')), 2000); });
  const blocked = (await fake.chrome.storage.local.get(['guard'])).guard;
  assert.ok(blocked.cooldownUntil - Date.now() > 10 * 60_000, 'an unattended block keeps the long cooldown');
  pollResult = { blocked: false, kind: '' };
  await sleep(30);
  const solved = (await fake.chrome.storage.local.get(['guard'])).guard;
  assert.ok(solved.challenge.solvedAt);
  assert.ok(solved.cooldownUntil - Date.now() < 1000, 'the person solved it: only a short settle remains');
  await sleep(800);
  const after = (await fake.chrome.storage.local.get(['guard', 'running'])).guard;
  assert.equal(after.requiresHuman, false, 'resumed without another click');
  assert.ok(data.events.some((entry) => entry.type === 'challenge_auto_resumed'));
  assert.ok(Number(data.jobs[0].pace_heat) >= 2, 'the resumed job runs at a slower pace');
});

test('manual resume after a solve does not wait out the full cooldown (1.3.2)', async () => {
  const fake = createChrome();
  const { data, MTK } = blockStub();
  data.jobs.push({ job_key: 'pharmacy|Lahore|PK', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'paused', last_error: 'block_detected', collected: 0, target: 10 });
  const solvedAt = new Date(Date.now() - 5 * 60_000).toISOString();
  await fake.chrome.storage.local.set({ running: false, guard: { day: new Date().toISOString().slice(0, 10), requiresHuman: true, stopForDay: false,
    cooldownUntil: Date.now() + 10 * 60_000, challenge: { kind: 'captcha', solvedAt } } });
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals, MTK_CHALLENGE_POLL_MS: 3600_000 } });
  const response = await fake.chrome.runtime.sendMessage({ type: 'RESUME_AFTER_HUMAN' });
  assert.equal(response.ok, true);
  assert.equal(data.jobs[0].status, 'queued');
  assert.equal(data.jobs[0].pace_heat, 2);
});

test('an unsolved block still refuses to resume during the cooldown', async () => {
  const fake = createChrome();
  const { MTK } = blockStub();
  await fake.chrome.storage.local.set({ running: false, guard: { day: new Date().toISOString().slice(0, 10), requiresHuman: true, stopForDay: false,
    cooldownUntil: Date.now() + 10 * 60_000, challenge: { kind: 'captcha', solvedAt: null } } });
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals, MTK_CHALLENGE_POLL_MS: 3600_000 } });
  const response = await fake.chrome.runtime.sendMessage({ type: 'RESUME_AFTER_HUMAN' });
  assert.equal(response.ok, false);
  assert.equal(response.error, 'cooldown_active');
});
