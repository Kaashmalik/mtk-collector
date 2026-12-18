'use strict';

// Live-use fixes after 1.2.0: the Maps list must keep loading (or say why it cannot),
// suggested campaigns keep their purpose, website lookups stay off local networks, CRM
// calls have deadlines, and the pages scroll on small screens.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');

const core = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
  'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/parse-panel.js',
  'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js'];
const MAPS = 'https://www.google.com/maps/search/pharmacy+in+Lahore';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (handler, message, sender = {}) => new Promise((resolve) => handler(message, sender, resolve));
const job = (extra = {}) => ({ job_key: 'k', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running',
  target: 50, collected: 0, page: 1, lease_owner: 'w', lease_expires_at: Date.now() + 120_000, ...extra });
function withWindows(fake) {
  const windows = new Map();
  let nextId = 900;
  const calls = { create: [], update: [] };
  fake.chrome.windows = {
    async create(options) {
      calls.create.push(options);
      const id = nextId++;
      const tab = await fake.chrome.tabs.create({ url: options.url, active: true, windowId: id });
      windows.set(id, { id, state: options.state || 'normal', focused: Boolean(options.focused) });
      return { id, tabs: [tab] };
    },
    async get(id) { return { ...windows.get(id) }; },
    async update(id, changes) { calls.update.push({ id, ...changes }); Object.assign(windows.get(id) || {}, changes); return { ...windows.get(id) }; },
    async remove(id) { windows.delete(id); }
  };
  return { windows, calls };
}
function engine({ fake = createChrome(), globals = {} } = {}) {
  const { context } = loadSources([...core, 'background.js'], { fake, globals: {
    indexedDB: createIndexedDB(), fetch: async () => ({ json: async () => [] }), ...globals } });
  context.MTK.panelWorthOpening = () => false;
  context.MTK.randomGap = () => 1;
  return { fake, MTK: context.MTK, handler: fake.chrome.runtime.onMessage.listeners()[0] };
}
async function running(world, extra = {}) {
  await world.MTK.Store.saveJob(job(extra));
  const tab = await world.fake.chrome.tabs.create({ url: MAPS });
  await world.fake.chrome.storage.local.set({ running: true, settings: {},
    workers: [{ tabId: tab.id, job_key: 'k', owner: 'w', nextActionAt: 0 }] });
  return tab;
}
const step = (id) => ({ feedReady: true, reachedEnd: false, cardCount: 1, records: [{ card_index: 0, place_id: `ChIJ${id}`, name: `Shop ${id}` }] });

test('a Maps list that stops growing in a hidden tab pauses with a reason instead of finishing', async () => {
  const world = engine();
  const tab = await running(world, { recoveries: 2 });
  const updates = [];
  const update = world.fake.chrome.tabs.update;
  world.fake.chrome.tabs.update = async (id, props) => { updates.push(props); return update(id, props); };
  world.fake.chrome.tabs.sendMessage = async (_id, message) => {
    if (message.type === 'FEED_STEP') return step('a');
    if (message.type === 'FEED_SCROLL') return { ok: true, feedReady: true, feedHeight: 100, reachedEnd: false, moved: true, atBottom: true, visible: false };
    return undefined;
  };
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  const [paused] = await world.MTK.Store.getAll('jobs');
  assert.equal(paused.status, 'paused', 'never "done" while Maps could not load more');
  assert.equal(paused.last_error, 'feed_tab_hidden');
  assert.equal(paused.collected, 1, 'what was found is kept');
  assert.ok(updates.some((props) => props.active === true), 'it first tries to bring the tab back on screen');
  assert.ok((await world.MTK.Store.getAll('events')).some((entry) => entry.type === 'feed_tab_hidden'));
});

test('a results box that cannot move pauses as stuck, while a visible list at its end still finishes', async () => {
  const stuck = engine();
  const tab = await running(stuck, { recoveries: 2 });
  stuck.fake.chrome.tabs.sendMessage = async (_id, message) => {
    if (message.type === 'FEED_STEP') return step('a');
    if (message.type === 'FEED_SCROLL') return { ok: true, feedReady: true, feedHeight: 100, reachedEnd: false, moved: false, atBottom: false, visible: true };
    return undefined;
  };
  await send(stuck.handler, { type: 'PAGE_READY' }, { tab });
  assert.equal((await stuck.MTK.Store.getAll('jobs'))[0].last_error, 'feed_scroll_stuck');

  const done = engine();
  const tab2 = await running(done);
  done.fake.chrome.tabs.sendMessage = async (_id, message) => {
    if (message.type === 'FEED_STEP') return step('a');
    if (message.type === 'FEED_SCROLL') return { ok: true, feedReady: true, feedHeight: 100, reachedEnd: false, moved: false, atBottom: true, visible: true };
    return undefined;
  };
  await send(done.handler, { type: 'PAGE_READY' }, { tab: tab2 });
  const [finished] = await done.MTK.Store.getAll('jobs');
  assert.equal(finished.status, 'done');
  assert.equal(finished.finish_reason, 'feed_settled');
});

test('each Maps tab opens as the active tab of its own unfocused window', async () => {
  const fake = createChrome();
  const { calls } = withWindows(fake);
  const world = engine({ fake });
  await world.MTK.Store.saveJob({ ...job(), status: 'queued', lease_owner: '', lease_expires_at: 0 });
  await send(world.handler, { type: 'START' });
  assert.ok(await (async () => { for (let i = 0; i < 100 && !calls.create.length; i += 1) await sleep(10); return calls.create.length; })());
  assert.equal(calls.create[0].focused, false, 'the person keeps their own window in front');
  assert.match(calls.create[0].url, /google\.com\/maps\/search/);
  const workers = (await fake.chrome.storage.local.get(['workers'])).workers;
  assert.equal(workers.length, 1);
  assert.equal(fake.state.tabs.get(workers[0].tabId).windowId, 900);
  await send(world.handler, { type: 'STOP' });
});

test('"Show Maps window" brings a paused job\'s tab and window to the front', async () => {
  const fake = createChrome();
  const { calls } = withWindows(fake);
  const world = engine({ fake });
  const created = await fake.chrome.windows.create({ url: MAPS, focused: false });
  await world.MTK.Store.saveJob(job({ status: 'paused', lease_owner: '', active_tab_id: created.tabs[0].id, last_error: 'feed_tab_hidden' }));
  const shown = await send(world.handler, { type: 'SHOW_JOB_TAB', jobKey: 'k' });
  assert.equal(shown.ok, true);
  assert.deepEqual(calls.update.at(-1), { id: created.id, focused: true, state: 'normal' });
  await fake.chrome.tabs.remove(created.tabs[0].id);
  assert.equal((await send(world.handler, { type: 'SHOW_JOB_TAB', jobKey: 'k' })).error, 'tab_closed');
});

test('content scrolls the element that really overflows and reports visibility', () => {
  const fake = createChrome();
  const style = (overflowY) => ({ overflowY });
  // Like a browser, scrollTop is clamped to the scrollable range.
  let top = 0;
  const wrapper = { scrollHeight: 5000, clientHeight: 600, parentElement: null, style: style('auto'),
    get scrollTop() { return top; }, set scrollTop(value) { top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); },
    scrollTo(_x, y) { this.scrollTop = y; }, dispatchEvent() {} };
  const feed = { scrollHeight: 600, clientHeight: 600, scrollTop: 0, parentElement: wrapper, style: style('visible'), textContent: '',
    querySelectorAll: () => [], scrollTo() { throw new Error('the feed itself does not scroll here'); }, dispatchEvent() {} };
  const doc = { visibilityState: 'hidden', documentElement: {}, body: { innerText: 'Results' },
    defaultView: { getComputedStyle: (node) => node.style },
    querySelector: (selector) => (selector === 'div[role="feed"]' ? feed : null), querySelectorAll: () => [] };
  loadSources(['shared.js', 'lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'content.js'],
    { fake, globals: { document: doc, location: { href: MAPS } } });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  let reply;
  listener({ type: 'FEED_SCROLL' }, {}, (value) => { reply = value; });
  assert.equal(wrapper.scrollTop, 4400, 'the scrollable wrapper moved to its bottom edge');
  assert.equal(reply.moved, true);
  assert.equal(reply.atBottom, true);
  assert.equal(reply.visible, false, 'a hidden page is reported so the worker does not trust a still list');
  assert.equal(reply.feedHeight, 5000);
});

test('confirmed suggestions keep their lane, offering, purpose and pack, and leads inherit them', async () => {
  const { context: { MTK } } = loadSources(['lib/normalize.js', 'lib/queue.js']);
  const city = { id: 'pk-lhr', name: 'Lahore', region: 'Punjab', country: 'PK' };
  const query = { keyword: 'pharmacy', source: 'google_search', offering_id: 'pos', purpose: 'client', pack_id: 'retail', pack_version: '3', query_id: 'q1', reason: 'x' };
  const made = MTK.jobFromSuggestion(query, city, '9999');
  assert.deepEqual({ ...made }, { keyword: 'pharmacy', city: 'Lahore', region: 'Punjab', cc: 'PK', source: 'google_search', target: 300,
    offering_id: 'pos', purpose: 'client', pack_id: 'retail', pack_version: '3', query_id: 'q1' });
  assert.equal(MTK.jobFromSuggestion({ keyword: 'x', source: 'evil' }, city).source, 'maps');

  const world = engine();
  await send(world.handler, { type: 'ADD_JOBS', jobs: [MTK.jobFromSuggestion({ ...query, source: 'maps' }, city, 5)] });
  const [stored] = await world.MTK.Store.getAll('jobs');
  assert.equal(stored.offering_id, 'pos');
  assert.equal(stored.purpose, 'client');
  await world.MTK.Store.saveJob({ ...stored, status: 'running', lease_owner: 'w', lease_expires_at: Date.now() + 120_000 });
  const tab = await world.fake.chrome.tabs.create({ url: MAPS });
  await world.fake.chrome.storage.local.set({ running: true, settings: {}, workers: [{ tabId: tab.id, job_key: stored.job_key, owner: 'w', nextActionAt: 0 }] });
  world.fake.chrome.tabs.sendMessage = async (_id, message) => (message.type === 'FEED_STEP' ? { ...step('z'), reachedEnd: true } : undefined);
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  const [lead] = await world.MTK.Store.getAll('leads');
  assert.equal(lead.offering_id, 'pos');
  assert.equal(lead.purpose, 'client');
});

test('job problems are explained in plain words', () => {
  const { context: { MTK } } = loadSources(['lib/normalize.js', 'lib/queue.js']);
  assert.match(MTK.jobProblemText('feed_tab_hidden'), /window is hidden or minimized/);
  assert.match(MTK.jobProblemText('feed_scroll_stuck'), /stopped moving/);
  assert.match(MTK.jobProblemText('some_new_code'), /some new code/);
  assert.equal(MTK.jobProblemText(''), '');
});

test('website lookups never reach local or private network addresses', async () => {
  const fake = createChrome();
  const calls = [];
  const { context } = loadSources(['lib/normalize.js', 'lib/compliance.js', 'lib/parse-website.js', 'offscreen.js'], {
    fake, globals: { AbortController, fetch: async (url) => { calls.push(url); throw new Error('should not fetch'); } } });
  const { MTK, MTKOffscreen } = context;
  for (const url of ['https://localhost/', 'https://127.0.0.1/', 'https://10.0.0.5/', 'https://192.168.1.1/', 'https://[::1]/',
    'https://router.local/', 'https://nas.home.arpa/', 'https://shop.example:8443/', 'http://shop.example/', 'https://2130706433/', 'https://intranet/']) {
    assert.equal(MTK.isUnsafeFetchUrl(url), true, url);
    assert.equal((await MTKOffscreen.collectWebsite(url)).ok, false, url);
  }
  assert.equal(calls.length, 0, 'nothing was fetched');
  assert.equal(MTK.isUnsafeFetchUrl('https://www.alnoor-pharmacy.pk/contact'), false);
});

test('a website body is read with a hard size cap, even without a length header', async () => {
  const fake = createChrome();
  let cancelled = false;
  const chunk = new Uint8Array(64 * 1024);
  let sent = 0;
  const response = { status: 200, ok: true, type: 'basic', url: 'https://big.example/', headers: { get: () => null },
    body: { getReader: () => ({ async read() { sent += 1; return sent > 1000 ? { done: true } : { done: false, value: chunk }; }, async cancel() { cancelled = true; } }) } };
  const { context } = loadSources(['lib/normalize.js', 'lib/compliance.js', 'lib/parse-website.js', 'offscreen.js'], {
    fake, globals: { AbortController, fetch: async () => response } });
  const result = await context.MTKOffscreen.fetchBounded('https://big.example/', { maxBytes: 256 * 1024, delayMs: 0 });
  assert.equal(result.reason, 'size_limit');
  assert.equal(cancelled, true, 'the download is stopped, not read to the end');
  assert.ok(sent < 10);
});

test('a CRM call that never answers fails with a timeout instead of hanging', async () => {
  const { context: { MTK } } = loadSources(['lib/normalize.js', 'lib/sync.js'], { globals: { AbortController, MTK_SYNC_TIMEOUT_MS: 40,
    fetch: (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))) } });
  const started = Date.now();
  await assert.rejects(MTK.Sync.testConnection({ baseUrl: 'https://crm.example', token: 't' }), (error) => error.message === 'timeout' && error.status === 0);
  assert.ok(Date.now() - started < 2000);
});

test('a long panel streak breather stays within 60-120 s and the logged length is the wait served', () => {
  for (const value of [0, 0.5, 0.999999]) {
    const fixedMath = Object.assign(Object.create(Math), { random: () => value });
    const { context } = loadSources(['lib/normalize.js', 'lib/guard.js'], { globals: { Math: fixedMath } });
    const decision = context.MTK.pacingDecision(40, 25, 2);
    assert.ok(decision.cooldownMs >= 60_000 && decision.cooldownMs <= 120_000, String(decision.cooldownMs));
    const pageGap = decision.gapMs - decision.cooldownMs;
    assert.ok(pageGap >= 4200 && pageGap <= 7700, `heated step gap ${pageGap}`);
  }
});

test('long lists scroll inside their own boxes on small screens', () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  assert.match(read('sidepanel.css'), /\.jobs \{[^}]*max-height[^}]*overflow-y: auto/);
  assert.match(read('dashboard.css'), /nav\.tabs \{[^}]*overflow-x: auto/);
  assert.match(read('dashboard.css'), /\.drawer-body \{[^}]*min-height: 0[^}]*overflow: auto/);
  assert.match(read('imports.html'), /<div class="table-wrap"><table class="import-table">/);
  assert.match(read('sidepanel.html'), /lib\/queue\.js[\s\S]*sidepanel\.js/);
});

test('1.3.0: a stuck list is reloaded twice on its own before it pauses for a person', async () => {
  const world = engine();
  const tab = await running(world);
  const navigations = [];
  const update = world.fake.chrome.tabs.update;
  world.fake.chrome.tabs.update = async (id, props) => { if (props.url) navigations.push(props.url); return update(id, props); };
  world.fake.chrome.tabs.sendMessage = async (_id, message) => {
    if (message.type === 'FEED_STEP') return step('a');
    if (message.type === 'FEED_SCROLL') return { ok: true, feedReady: true, feedHeight: 100, reachedEnd: false, moved: false, atBottom: false, visible: true };
    return undefined;
  };
  for (let round = 1; round <= 3; round += 1) await send(world.handler, { type: 'PAGE_READY' }, { tab });
  const [job] = await world.MTK.Store.getAll('jobs');
  const events = await world.MTK.Store.getAll('events');
  assert.equal(navigations.length, 2, 'two automatic reloads of the same search');
  assert.ok(navigations.every((url) => url.includes('/maps/search/')));
  assert.equal(events.filter((entry) => entry.type === 'feed_recovering').length, 2);
  assert.equal(job.status, 'paused', 'the third time it pauses with a reason');
  assert.equal(job.last_error, 'feed_scroll_stuck');
});
