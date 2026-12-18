'use strict';

// Phase 3 of docs/2026-12-16-MTKCODEX-LEAD-ENGINE-PLAN.md: enrichment and performance.
// Acceptance: slow sites do not stall discovery; distinct branches survive; no false
// completion; bounded resources (§7.1, §7.3, §7.4, §8.1, §8.3).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');
const { createDocument } = require('./fixture-dom');

const core = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
  'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/parse-panel.js',
  'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js'];
const MAPS = 'https://www.google.com/maps/search/pharmacy+in+Lahore';
const card = (id, index = 0, extra = {}) => ({ card_index: index, place_id: `ChIJ${id}`, name: `Shop ${id}`,
  phone: `0300 12345${String(index).padStart(2, '0')}`, ...extra });
const job = (extra = {}) => ({ job_key: 'k', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running',
  target: 50, collected: 0, page: 1, lease_owner: 'w', lease_expires_at: Date.now() + 120_000, ...extra });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return true; await sleep(5); }
  return false;
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function engine({ fake = createChrome(), indexedDB = createIndexedDB(), globals = {} } = {}) {
  const { context } = loadSources([...core, 'background.js'], { fake, globals: {
    indexedDB, fetch: async () => ({ json: async () => [] }), ...globals
  } });
  context.MTK.panelWorthOpening = () => false;
  context.MTK.randomGap = () => 1;
  return { fake, indexedDB, MTK: context.MTK, handler: fake.chrome.runtime.onMessage.listeners()[0] };
}
const send = (handler, message, sender = {}) => new Promise((resolve) => handler(message, sender, resolve));
async function running(world, { websites = false, jobExtra = {} } = {}) {
  await world.MTK.Store.saveJob(job(jobExtra));
  const tab = await world.fake.chrome.tabs.create({ url: MAPS });
  if (websites) world.fake.state.grantedOrigins.push('https://*/*');
  await world.fake.chrome.storage.local.set({ running: true, settings: { websiteEnrichment: websites },
    workers: [{ tabId: tab.id, job_key: 'k', owner: 'w', nextActionAt: 0 }] });
  return tab;
}
// Answers offscreen ENRICH_WEBSITE requests with `reply(website, call)`; a pending promise
// models a slow site.
function offscreen(world, reply) {
  const calls = [];
  world.fake.chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message?.target !== 'offscreen' || message.type !== 'ENRICH_WEBSITE') return false;
    calls.push(message.website);
    void Promise.resolve(reply(message.website, calls.length)).then(respond);
    return true;
  });
  return calls;
}
const leadsBy = async (MTK) => Object.fromEntries((await MTK.Store.getAll('leads')).map((lead) => [lead.place_id || lead.lead_key, lead]));
const feed = (pages, scroll = () => ({ ok: true, feedReady: true, feedHeight: 100, reachedEnd: false })) => {
  let steps = 0;
  let scrolls = 0;
  const handler = async (_tabId, message) => {
    if (message.type === 'FEED_STEP') return pages(++steps);
    if (message.type === 'FEED_SCROLL') return scroll(++scrolls);
    return undefined;
  };
  handler.counts = () => ({ steps, scrolls });
  return handler;
};
const page = (records, extra = {}) => ({ feedReady: true, reachedEnd: false, cardCount: records.length, records, ...extra });

test('P3: a slow business website does not hold up discovery', async () => {
  const world = engine();
  const tab = await running(world, { websites: true });
  const slow = deferred();
  offscreen(world, () => slow.promise);
  world.fake.chrome.tabs.sendMessage = feed((n) => page([card(`s${n}`, 0, { website: `https://shop${n}.example/` })], { reachedEnd: n >= 2 }));
  const finished = await Promise.race([send(world.handler, { type: 'PAGE_READY' }, { tab }).then(() => true), sleep(1500).then(() => false)]);
  assert.equal(finished, true, 'the feed job finishes while the website is still loading');
  const [done] = await world.MTK.Store.getAll('jobs');
  assert.equal(done.status, 'done');
  assert.equal(done.collected, 2);
  const leads = await leadsBy(world.MTK);
  assert.equal(leads.ChIJs1.stages.website, 'queued');
  // When the site finally answers, the queued work lands on the lead.
  slow.resolve({ ok: true, email: 'hello@shop.example', email_list: ['hello@shop.example'], website_alive: 'yes' });
  assert.ok(await until(async () => (await leadsBy(world.MTK)).ChIJs1.email === 'hello@shop.example'));
  const enriched = (await leadsBy(world.MTK)).ChIJs1;
  assert.equal(enriched.stages.website, 'done');
  assert.equal(enriched.field_sources.email.src, 'website');
  assert.equal(enriched.freshness, 'fresh');
});

test('P3: website work runs one task at a time and reuses a cached site result', async () => {
  const world = engine();
  const tab = await running(world, { websites: true });
  let inFlight = 0;
  let peak = 0;
  const calls = offscreen(world, async () => {
    inFlight += 1; peak = Math.max(peak, inFlight);
    await sleep(10);
    inFlight -= 1;
    return { ok: true, email: 'info@chain.example', email_list: ['info@chain.example'], website_alive: 'yes' };
  });
  // Two branches of one chain share a website; a third business has its own.
  world.fake.chrome.tabs.sendMessage = feed(() => page([
    card('a', 0, { website: 'https://chain.example/gulberg', address: '1 Main Boulevard, Gulberg', lat: 31.51, lon: 74.35 }),
    card('b', 1, { website: 'https://www.chain.example/dha', address: '9 Phase 5, DHA', lat: 31.47, lon: 74.40 }),
    card('c', 2, { website: 'https://other.example/' })
  ], { reachedEnd: true }));
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  assert.ok(await until(async () => Object.values(await leadsBy(world.MTK)).every((lead) => lead.stages?.website === 'done')));
  assert.equal(peak, 1, 'never more than one website request at a time');
  assert.deepEqual(calls.sort(), ['https://chain.example/gulberg', 'https://other.example/'], 'the shared site is fetched once');
  assert.ok((await world.MTK.Store.getAll('events')).some((entry) => entry.type === 'website_cache_hit'));
  assert.equal((await leadsBy(world.MTK)).ChIJb.email, 'info@chain.example');
});

test('P3: transient website failures back off and retry; refusals are not retried', async () => {
  const world = engine();
  const tab = await running(world, { websites: true });
  offscreen(world, (website) => website.includes('flaky')
    ? { ok: false, reason: 'timeout', website_alive: 'unknown' }
    : { ok: false, reason: 'robots_disallow', website_alive: 'unknown' });
  world.fake.chrome.tabs.sendMessage = feed(() => page([
    card('f', 0, { website: 'https://flaky.example/' }), card('r', 1, { website: 'https://robots.example/' })
  ], { reachedEnd: true }));
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  assert.ok(await until(async () => (await world.MTK.Store.getTask('website:pid:ChIJr'))?.status === 'failed'));
  assert.ok(await until(async () => Number((await world.MTK.Store.getTask('website:pid:ChIJf'))?.attempts) === 1));
  const flaky = await world.MTK.Store.getTask('website:pid:ChIJf');
  assert.equal(flaky.status, 'queued', 'a timeout is retried later');
  assert.ok(flaky.due_at > Date.now() + 30_000, 'with a backoff, not immediately');
  const refused = await world.MTK.Store.getTask('website:pid:ChIJr');
  assert.equal(refused.last_error, 'robots_disallow');
  assert.equal((await leadsBy(world.MTK)).ChIJr.stages.website, 'failed');
  assert.equal((await world.MTK.Store.getSiteCache('robots.example')).result.reason, 'robots_disallow', 'the refusal is remembered for the site');
});

test('P3: the website queue is bounded and defers new work instead of growing', async () => {
  const world = engine({ globals: { MTK_WEBSITE_QUEUE_MAX: 2 } });
  const tab = await running(world, { websites: true });
  offscreen(world, () => new Promise(() => {})); // every site hangs
  world.fake.chrome.tabs.sendMessage = feed(() => page([0, 1, 2, 3].map((index) => card(`q${index}`, index, { website: `https://q${index}.example/` })), { reachedEnd: true }));
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  await sleep(30);
  assert.equal(await world.MTK.Store.countOpenTasks(), 2);
  const leads = await leadsBy(world.MTK);
  assert.deepEqual(['ChIJq0', 'ChIJq1', 'ChIJq2', 'ChIJq3'].map((id) => leads[id].stages.website), ['queued', 'queued', 'deferred', 'deferred']);
  assert.ok((await world.MTK.Store.getAll('events')).some((entry) => entry.type === 'website_backpressure'));
  assert.equal((await world.MTK.Store.getAll('jobs'))[0].status, 'done', 'discovery is not blocked by a full queue');
});

test('P3: Stop returns in-flight website work to the queue and drops its late reply', async () => {
  const world = engine();
  const tab = await running(world, { websites: true });
  const entered = deferred();
  const slow = deferred();
  offscreen(world, () => { entered.resolve(); return slow.promise; });
  world.fake.chrome.tabs.sendMessage = feed(() => page([card('x', 0, { website: 'https://x.example/' })], { reachedEnd: true }));
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  await entered.promise;
  await send(world.handler, { type: 'STOP' });
  slow.resolve({ ok: true, email: 'late@x.example', email_list: ['late@x.example'], website_alive: 'yes' });
  await sleep(30);
  const task = await world.MTK.Store.getTask('website:pid:ChIJx');
  assert.equal(task.status, 'queued');
  assert.equal(Number(task.attempts || 0), 0, 'a Stop burns no attempt');
  assert.equal((await leadsBy(world.MTK)).ChIJx.email, undefined, 'the late reply is discarded');
});

test('P3: a restarted worker returns orphaned website leases to the queue', async () => {
  const fake = createChrome();
  const indexedDB = createIndexedDB();
  const before = loadSources(core, { fake, globals: { indexedDB } }).context.MTK;
  await before.Store.saveLead({ place_id: 'ChIJo', name: 'Orphan Shop', website: 'https://o.example/' });
  await before.Store.enqueueTask({ task_id: 'website:pid:ChIJo', kind: 'website', lead_key: 'pid:ChIJo', job_key: 'k', site: 'o.example', url: 'https://o.example/' });
  assert.ok(await before.Store.claimNextTask('website', 'dead-worker', Date.now()));
  const world = engine({ fake, indexedDB });
  assert.ok(await until(async () => (await world.MTK.Store.getTask('website:pid:ChIJo')).status === 'queued'));
  const task = await world.MTK.Store.getTask('website:pid:ChIJo');
  assert.equal(task.lease_owner, '');
  assert.equal(Number(task.attempts || 0), 0);
});

test('P3: branches sharing a phone or website stay separate and are linked for review', async () => {
  const world = engine();
  const tab = await running(world);
  world.fake.chrome.tabs.sendMessage = feed((n) => n === 1
    ? page([{ card_index: 0, place_id: 'ChIJmain', name: 'City Pharmacy', phone: '042 111 222 333', website: 'https://citypharmacy.example/', address: 'Mall Road', lat: 31.56, lon: 74.31 }])
    : page([
      // No place ID on this card: another branch on the same switchboard, 8 km away.
      { card_index: 0, name: 'City Pharmacy', phone: '042 111 222 333', website: 'https://citypharmacy.example/', address: 'Phase 6, DHA', lat: 31.47, lon: 74.40 },
      // The same branch seen again without its place ID, a few metres away: merged.
      { card_index: 1, name: 'City Pharmacy', phone: '042 111 222 333', address: 'Mall Road', lat: 31.5601, lon: 74.3101 }
    ], { reachedEnd: true }));
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  const leads = await world.MTK.Store.getAll('leads');
  assert.equal(leads.length, 2, 'two branches, not one merged record and not three');
  const branch = leads.find((lead) => lead.address === 'Phase 6, DHA');
  assert.ok(branch, 'the second branch survives');
  assert.deepEqual(branch.related_leads.map((entry) => entry.lead_key), ['pid:ChIJmain']);
  assert.equal(leads.find((lead) => lead.place_id === 'ChIJmain').address, 'Mall Road');
});

test('P3: the end-of-list marker gets one final extraction before the job is done', async () => {
  const world = engine();
  const tab = await running(world);
  const handler = feed(
    (n) => page(n === 1 ? [card('a', 0)] : [card('a', 0), card('b', 1)], { reachedEnd: false }),
    () => ({ ok: true, feedReady: true, feedHeight: 100, reachedEnd: true }));
  world.fake.chrome.tabs.sendMessage = handler;
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  assert.deepEqual(Object.keys(await leadsBy(world.MTK)).sort(), ['ChIJa', 'ChIJb'], 'cards rendered by the last scroll are kept');
  const [done] = await world.MTK.Store.getAll('jobs');
  assert.equal(done.status, 'done');
  assert.equal(done.finish_reason, 'end_of_list');
  assert.equal(handler.counts().steps, 2);
});

test('P3: a feed stuck on its loading spinner pauses for diagnosis instead of finishing', async () => {
  const world = engine();
  const tab = await running(world, { jobExtra: { recoveries: 2 } });
  world.fake.chrome.tabs.sendMessage = feed(() => page([card('a', 0)], { loading: true }),
    () => ({ ok: true, feedReady: true, feedHeight: 100, reachedEnd: false, loading: true }));
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  const [paused] = await world.MTK.Store.getAll('jobs');
  assert.equal(paused.status, 'paused', 'no false completion while Maps is still loading');
  assert.equal(paused.last_error, 'feed_stuck_loading');
  assert.equal(paused.collected, 1, 'committed progress is kept');
});

test('P3: hitting the step cap ends a job as partial, not done', async () => {
  const world = engine({ globals: { MTK_FEED_STEP_LIMIT: 3 } });
  const tab = await running(world);
  world.fake.chrome.tabs.sendMessage = feed((n) => page([card(`p${n}`, 0)]), (n) => ({ ok: true, feedReady: true, feedHeight: 100 * n, reachedEnd: false }));
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  const [capped] = await world.MTK.Store.getAll('jobs');
  assert.equal(capped.status, 'partial');
  assert.equal(capped.finish_reason, 'step_limit');
  assert.equal(capped.collected, 3);
});

test('P3: a lone-place result is collected from its detail panel and ends the job', async () => {
  const world = engine();
  world.MTK.panelWorthOpening = () => true;
  const tab = await running(world);
  const at = new Date().toISOString();
  const sent = [];
  world.fake.chrome.tabs.sendMessage = async (_tabId, message) => {
    sent.push(message.type);
    if (message.type !== 'FEED_STEP') return undefined;
    return { feedReady: true, single: true, reachedEnd: true, cardCount: 1, records: [{ card_index: -1, place_id: 'ChIJone', name: 'Only Pharmacy',
      phone: '0300 7654321', address: '5 Canal Road', stages: { panel: 'done' },
      field_sources: { phone: { v: '0300 7654321', src: 'panel', at, conf: 0.95 } } }] };
  };
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  const lead = (await leadsBy(world.MTK)).ChIJone;
  assert.equal(lead.field_sources.phone.src, 'panel', 'panel evidence is kept, not relabelled as a card');
  assert.equal(sent.includes('READ_PANEL'), false, 'no second panel read for a page that is already the panel');
  const [done] = await world.MTK.Store.getAll('jobs');
  assert.equal(done.status, 'done');
  assert.equal(done.finish_reason, 'single_place');
});

test('P3: without a feed, the content script confirms no-results and reads a lone place', () => {
  const load = (html, url) => {
    const fake = createChrome();
    const document = createDocument(html, url);
    loadSources(['shared.js', 'lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'lib/parse-panel.js', 'content.js'],
      { fake, globals: { document, location: document.location } });
    const listener = fake.chrome.runtime.onMessage.listeners()[0];
    let reply;
    listener({ type: 'FEED_STEP', query: {} }, {}, (value) => { reply = value; });
    return reply;
  };
  const none = load('<div role="main"><p>Google Maps can\'t find pharmacy in Nowhere</p></div>', 'https://www.google.com/maps/search/pharmacy+in+Nowhere');
  assert.equal(none.feedReady, true);
  assert.equal(none.noResults, true);
  const place = load('<div role="main"><h1>Only Pharmacy</h1><button data-item-id="address">5 Canal Road</button></div>',
    'https://www.google.com/maps/place/Only+Pharmacy/@31.5,74.3,17z');
  assert.equal(place.single, true);
  assert.equal(place.records[0].name, 'Only Pharmacy');
  assert.equal(place.records[0].address, '5 Canal Road');
  assert.equal(place.records[0].stages.panel, 'done');
  const loading = load('<div role="main"><p>Loading</p></div>', 'https://www.google.com/maps/search/pharmacy');
  assert.equal(loading.feedReady, false, 'an empty page is still "not ready", not an answer');
});
