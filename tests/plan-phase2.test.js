'use strict';

// Phase 2 patch acceptance, using the production worker/store and controllable Chrome I/O.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');
const core = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
  'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/parse-panel.js',
  'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js'];
const MAPS = 'https://www.google.com/maps/search/pharmacy+in+Lahore';
const card = (id, index = 0) => ({ card_index: index, place_id: `ChIJ${id}`, name: `Shop ${id}`,
  phone: `0300 12345${String(index).padStart(2, '0')}` });
const job = (extra = {}) => ({ job_key: 'k', keyword: 'pharmacy', city: 'Lahore', cc: 'PK',
  status: 'running', target: 50, collected: 0, page: 1, lease_owner: 'w',
  lease_expires_at: Date.now() + 120_000, ...extra });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await sleep(5); }
  throw new Error('condition not reached');
}
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
function libs(fake, indexedDB) {
  return loadSources(core, { fake, globals: { indexedDB } }).context.MTK;
}
function engine({ fake = createChrome(), indexedDB = createIndexedDB() } = {}) {
  const { context } = loadSources([...core, 'background.js'], { fake, globals: {
    indexedDB, fetch: async () => ({ json: async () => [] })
  } });
  context.MTK.panelWorthOpening = () => false;
  context.MTK.randomGap = () => 1;
  return { fake, indexedDB, MTK: context.MTK, handler: fake.chrome.runtime.onMessage.listeners()[0] };
}
const send = (handler, message, sender = {}) => new Promise((resolve) => handler(message, sender, resolve));
async function running({ fake, MTK }, jobExtra = {}, workerExtra = {}) {
  await MTK.Store.saveJob(job(jobExtra));
  const tab = await fake.chrome.tabs.create({ url: MAPS });
  await fake.chrome.storage.local.set({ running: true, workers: [{
    tabId: tab.id, job_key: 'k', owner: 'w', nextActionAt: 0, ...workerExtra
  }] });
  return tab;
}
const placeIds = async (MTK) => (await MTK.Store.getAll('leads')).map((lead) => lead.place_id).sort();
const step = (records, extra = {}) => ({ feedReady: true, reachedEnd: true,
  cardCount: records.length, records, ...extra });

test('P2: a job cancelled mid-step stays cancelled when the step then fails', async () => {
  const world = engine();
  const tab = await running(world);
  world.fake.chrome.scripting.executeScript = async () => { throw new Error('tab gone'); };
  world.fake.chrome.tabs.sendMessage = async () => {
    await send(world.handler, { type: 'CANCEL_JOB', jobKey: 'k' });
    throw new Error('Receiving end does not exist');
  };
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  const after = (await world.MTK.Store.getAll('jobs'))[0];
  assert.equal(after.status, 'cancelled');
  assert.equal(after.last_error, 'cancelled_by_user');
});

test('P2: a stale scan cannot commit records after its lease moved to another owner', async () => {
  const world = engine();
  const tab = await running(world);
  world.fake.chrome.tabs.sendMessage = async () => {
    await world.MTK.Store.updateJob('k', { lease_owner: 'other', lease_expires_at: Date.now() + 120_000 });
    return step([card('a', 0), card('b', 1)]);
  };
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  assert.deepEqual(await placeIds(world.MTK), []);
  const after = (await world.MTK.Store.getAll('jobs'))[0];
  assert.equal(after.status, 'running');
  assert.equal(after.lease_owner, 'other');
  assert.equal(world.fake.state.tabs.has(tab.id), true);
});

test('P2: stop then start fences the old loop out of the new run', async () => {
  const world = engine();
  const tab = await running(world);
  world.fake.chrome.tabs.sendMessage = async (tabId) => {
    if (tabId === tab.id) {
      await send(world.handler, { type: 'STOP' });
      await send(world.handler, { type: 'START', jobs: [] });
      return step([card('old')]);
    }
    return step([card('new')]);
  };
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  assert.equal((await placeIds(world.MTK)).includes('ChIJold'), false);
  assert.notEqual((await world.MTK.Store.getAll('jobs'))[0].lease_owner, 'w');
  assert.equal(world.fake.state.local.running, true);
  assert.ok(world.fake.state.local.run?.id);
  await send(world.handler, { type: 'STOP' });
});

test('P2: closing a tab requeues only the job that tab still owns', async () => {
  const world = engine();
  const staleTab = await running(world, { lease_owner: 'other' }, { owner: 'stale' });
  await world.fake.chrome.tabs.remove(staleTab.id);
  await until(async () => !world.fake.state.local.workers?.length);
  await sleep(20);
  assert.equal((await world.MTK.Store.getAll('jobs'))[0].lease_owner, 'other');
  assert.equal((await world.MTK.Store.getAll('jobs'))[0].status, 'running');
  const owned = engine();
  const tab = await running(owned);
  await owned.fake.chrome.tabs.remove(tab.id);
  await until(async () => (await owned.MTK.Store.getAll('jobs'))[0].status === 'queued');
  assert.equal((await owned.MTK.Store.getAll('jobs'))[0].last_error, 'tab_closed');
});

test('P2: restart reconciles dead tabs and orphaned leases without reviving cancelled jobs', async () => {
  const fake = createChrome();
  const indexedDB = createIndexedDB();
  const before = libs(fake, indexedDB);
  const live = await fake.chrome.tabs.create({ url: MAPS });
  for (const entry of [job({ job_key: 'live', lease_owner: 'w-live' }),
    job({ job_key: 'deadtab', lease_owner: 'w-dead' }),
    job({ job_key: 'orphan', lease_owner: 'w-gone' }),
    job({ job_key: 'cancelled', status: 'cancelled', lease_owner: '' })]) await before.Store.saveJob(entry);
  await fake.chrome.storage.local.set({ running: true, workers: [
    { tabId: live.id, job_key: 'live', owner: 'w-live', nextActionAt: Date.now() + 60_000, scanning: true },
    { tabId: 9999, job_key: 'deadtab', owner: 'w-dead' },
    { tabId: live.id + 1, job_key: 'cancelled', owner: 'w-x' }
  ] });
  await sleep(5);
  const world = engine({ fake, indexedDB });
  const byKey = async () => Object.fromEntries((await world.MTK.Store.getAll('jobs')).map((entry) => [entry.job_key, entry]));
  await until(async () => (await byKey()).orphan.status === 'queued');
  const jobs = await byKey();
  assert.equal(jobs.deadtab.status, 'queued');
  assert.equal(jobs.deadtab.last_error, 'reconciled_after_restart');
  assert.equal(Number(jobs.orphan.attempts || 0), 0);
  assert.equal(jobs.live.status, 'running');
  assert.equal(jobs.cancelled.status, 'cancelled');
  await until(async () => fake.state.local.workers.length === 1);
  assert.equal(fake.state.local.workers[0].job_key, 'live');
  assert.ok(fake.state.local.workers[0].nextActionAt > Date.now());
  assert.ok(fake.state.local.run?.id);
  await send(world.handler, { type: 'STOP' });
});

test('P2: concurrent drive triggers stay within maxTabs while scans are busy', async () => {
  const world = engine();
  for (const city of ['Lahore', 'Karachi', 'Multan', 'Quetta', 'Sialkot']) {
    await world.MTK.Store.saveJob({ keyword: 'pharmacy', city, cc: 'PK', status: 'queued', target: 10, attempts: 0 });
  }
  const release = deferred();
  world.fake.chrome.tabs.sendMessage = async () => { await release.promise; return step([card('late')]); };
  await world.fake.chrome.storage.local.set({ running: true, run: { id: 'run-test' } });
  await Promise.all([1, 2, 3, 4].map(() => world.fake.chrome.alarms.onAlarm.emit({ name: 'mtk-collector-tick' })));
  await sleep(50);
  const tabs = world.fake.state.tabs.size;
  const leases = (await world.MTK.Store.getAll('jobs')).filter((entry) => entry.status === 'running').length;
  await send(world.handler, { type: 'STOP' });
  release.resolve();
  assert.ok(tabs <= 2, `opened ${tabs} tabs`);
  assert.ok(leases <= 2, `leased ${leases} jobs`);
});

test('P2: daily cap is enforced per committed lead inside a feed step', async () => {
  const world = engine();
  const tab = await running(world);
  const today = `daily-${new Date().toISOString().slice(0, 10)}`;
  await world.fake.chrome.storage.local.set({ stats: { leads: 299, jobs: 4, daily: { date: today, leads: 299 } } });
  world.fake.chrome.tabs.sendMessage = async () => step([card('a', 0), card('b', 1), card('c', 2)]);
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  assert.equal((await placeIds(world.MTK)).length, 1);
  assert.equal(world.fake.state.local.stats.daily.leads, 300);
  assert.equal(world.fake.state.local.stats.leads, 300);
  assert.equal(world.fake.state.local.running, false);
  const after = (await world.MTK.Store.getAll('jobs'))[0];
  assert.equal(after.status, 'queued');
  assert.equal(after.collected, 1);
});

test('P2: a collection window closing mid-run parks progress and releases the tab', async () => {
  const world = engine();
  const tab = await running(world);
  const hour = new Date().getHours();
  const at = (offset) => `${String((hour + offset) % 24).padStart(2, '0')}:00`;
  let steps = 0;
  world.fake.chrome.tabs.sendMessage = async (_tabId, message) => {
    if (message.type === 'FEED_STEP') { steps += 1; return step([card(`s${steps}`)], { reachedEnd: false }); }
    await world.fake.chrome.storage.local.set({ settings: { activeHours: { enabled: true, start: at(2), end: at(3) } } });
    return { ok: true, feedReady: true, feedHeight: 100, reachedEnd: false };
  };
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  const after = (await world.MTK.Store.getAll('jobs'))[0];
  assert.equal(steps, 1);
  assert.equal(after.status, 'queued');
  assert.equal(after.last_error, 'quiet_hours');
  assert.equal(after.collected, 1);
  assert.equal(Number(after.attempts || 0), 0);
  assert.equal(world.fake.state.tabs.has(tab.id), false);
  assert.equal(world.fake.state.local.quiet, true);
});

test('P2: committed leads and counters survive a later scan failure', async () => {
  const world = engine();
  const tab = await running(world);
  let steps = 0;
  world.fake.chrome.tabs.sendMessage = async (_tabId, message) => {
    if (message.type !== 'FEED_STEP') return { ok: true, feedReady: true, feedHeight: 100, reachedEnd: false };
    if (++steps === 1) return step([card('a', 0), card('b', 1)], { reachedEnd: false });
    throw new Error('worker interruption');
  };
  world.fake.chrome.scripting.executeScript = async () => { throw new Error('tab gone'); };
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  assert.equal((await placeIds(world.MTK)).length, 2);
  assert.equal(world.fake.state.local.stats?.daily.leads, 2);
  assert.equal(world.fake.state.local.stats.leads, 2);
  const after = (await world.MTK.Store.getAll('jobs'))[0];
  assert.equal(after.status, 'queued');
  assert.equal(after.collected, 2);
});

async function durableStore(seed = {}) {
  const indexedDB = createIndexedDB();
  const MTK = libs(createChrome(), indexedDB);
  const day = `daily-${new Date().toISOString().slice(0, 10)}`;
  await MTK.Store.beginRun('run-test', seed, day);
  const fences = [];
  for (const index of [1, 2]) {
    const fence = { runId: 'run-test', owner: `w${index}`, jobKey: `k${index}`, tabId: index };
    await MTK.Store.saveJob(job({ job_key: fence.jobKey, lease_owner: fence.owner,
      run_id: fence.runId, active_tab_id: index }));
    fences.push(fence);
  }
  const record = (id) => ({ lead_key: `pid:${id}`, place_id: id, name: id });
  const commit = (id, fence) => MTK.Store.saveLeadIfOwner(record(id), fence, { discover: true, day, cap: 300 });
  return { MTK, indexedDB, day, fences, record, commit };
}

test('P2 atomicity: failed lead commit rolls back its budget, seen marker and job progress', async () => {
  const world = await durableStore();
  world.indexedDB.failNextCommit(new Error('disk_full'), 'leads');
  await assert.rejects(world.commit('a', world.fences[0]), /disk_full/);
  assert.equal(await world.MTK.Store.count('leads'), 0);
  assert.equal(await world.MTK.Store.wasSeen('a'), false);
  assert.equal((await world.MTK.Store.getStats()).daily.leads, 0);
  assert.equal((await world.MTK.Store.getJob('k1')).collected, 0);
  await world.commit('a', world.fences[0]);
  assert.equal((await world.MTK.Store.getStats()).daily.leads, 1);
});

test('P2 atomicity: two tabs cannot both consume the last daily slot', async () => {
  const day = `daily-${new Date().toISOString().slice(0, 10)}`;
  const world = await durableStore({ leads: 299, daily: { date: day, leads: 299 } });
  const results = await Promise.all([world.commit('a', world.fences[0]), world.commit('b', world.fences[1])]);
  assert.equal(results.filter((result) => result.added).length, 1);
  assert.equal(results.filter((result) => result.capReached).length, 1);
  assert.equal(await world.MTK.Store.count('leads'), 1);
  assert.equal((await world.MTK.Store.getStats()).leads, 300);
  assert.equal((await world.MTK.Store.getStats()).daily.leads, 300);
  const progress = (await world.MTK.Store.getAll('jobs')).reduce((sum, row) => sum + row.collected, 0);
  assert.equal(progress, 1);
});

test('P2 atomicity: concurrent captures of the same identity count once', async () => {
  const world = await durableStore();
  const results = await Promise.all(world.fences.map((fence) => world.commit('same', fence)));
  assert.equal(results.filter((result) => result.added).length, 1);
  assert.equal(await world.MTK.Store.count('leads'), 1);
  assert.equal((await world.MTK.Store.getStats()).daily.leads, 1);
});

test('P2 fencing: cancelled jobs cannot accept late facts, checkpoints or finish writes', async () => {
  const world = await durableStore();
  await world.MTK.Store.updateJob('k1', { status: 'cancelled', lease_owner: '' });
  const fence = world.fences[0];
  assert.equal(await world.commit('late', fence), null);
  assert.equal(await world.MTK.Store.saveCheckpointIfOwner(fence, { page: 9, index: 2 }), null);
  assert.equal(await world.MTK.Store.finishJobIfOwner(fence, { status: 'done' }), null);
  assert.equal(await world.MTK.Store.updateJobIfOwner('k1', fence.owner, { status: 'queued' }, fence.runId), null);
  assert.equal((await world.MTK.Store.getJob('k1')).status, 'cancelled');
  assert.equal(await world.MTK.Store.getCheckpoint('k1'), undefined);
});

test('P2 fencing: an expired lease cannot renew or commit work without being reclaimed', async () => {
  const world = await durableStore();
  await world.MTK.Store.updateJob('k1', { lease_expires_at: Date.now() - 1 });
  const fence = world.fences[0];
  assert.equal(await world.MTK.Store.updateJobIfOwner('k1', fence.owner,
    { lease_expires_at: Date.now() + 120_000 }, fence.runId), null);
  assert.equal(await world.commit('late', fence), null);
  assert.equal(await world.MTK.Store.isJobCurrent(fence), false);
});

// Phase 3 moved website work onto its own queue: discovery checkpoints and finishes the
// step without waiting, and cancellation now fences the pending website task instead.
test('P2 fencing: a late website reply after cancellation cannot enrich the lead', async () => {
  const world = engine();
  const tab = await running(world);
  world.fake.state.grantedOrigins.push('https://*/*');
  await world.fake.chrome.storage.local.set({ settings: { websiteEnrichment: true } });
  const entered = deferred();
  const release = deferred();
  world.fake.chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message.type !== 'ENRICH_WEBSITE' || message.target !== 'offscreen') return false;
    entered.resolve();
    void release.promise.then(() => respond({ ok: true, email: 'late@example.test', website_alive: 'yes' }));
    return true;
  });
  world.fake.chrome.tabs.sendMessage = async () => step([{ ...card('a'), website: 'https://business.example/' }]);
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  await entered.promise;
  await send(world.handler, { type: 'CANCEL_JOB', jobKey: 'k' });
  release.resolve();
  await sleep(50);
  const [lead] = await world.MTK.Store.getAll('leads');
  assert.equal(lead.email, undefined);
  assert.equal(lead.freshness, 'unverified');
  assert.equal((await world.MTK.Store.getTask('website:pid:ChIJa')).status, 'cancelled');
  assert.equal((await world.MTK.Store.getStats()).daily.leads, 1);
});

test('P2 recovery: Stop during tab creation cannot publish an old worker into the next run', async () => {
  const world = engine();
  await world.MTK.Store.saveJob(job({ status: 'queued', lease_owner: '', active_tab_id: null }));
  const entered = deferred();
  const release = deferred();
  const originalCreate = world.fake.chrome.tabs.create.bind(world.fake.chrome.tabs);
  let firstTab;
  let calls = 0;
  world.fake.chrome.tabs.create = async (options) => {
    if (++calls === 1) { entered.resolve(); await release.promise; firstTab = await originalCreate(options); return firstTab; }
    return originalCreate(options);
  };
  const starting = send(world.handler, { type: 'START' });
  await entered.promise;
  await send(world.handler, { type: 'STOP' }); // must not wait for the tab-creation promise
  const restarting = send(world.handler, { type: 'START' });
  await until(async () => Boolean(world.fake.state.local.run?.id && world.fake.state.local.running));
  const newRun = world.fake.state.local.run.id;
  release.resolve();
  await Promise.all([starting, restarting]);
  assert.equal(world.fake.state.tabs.has(firstTab.id), false);
  assert.ok(world.fake.state.local.workers.every((worker) => worker.runId === newRun));
  assert.ok(world.fake.state.tabs.size <= 2);
  await send(world.handler, { type: 'STOP' });
});

test('P2 recovery: tab replacement fences the old tab while retaining the new owner and progress', async () => {
  const world = engine();
  const old = await running(world);
  const entered = deferred();
  const release = deferred();
  world.fake.chrome.tabs.sendMessage = async (tabId) => {
    if (tabId === old.id) { entered.resolve(); await release.promise; return step([card('old')]); }
    return step([card('new')]);
  };
  const scanning = send(world.handler, { type: 'PAGE_READY' }, { tab: old });
  await entered.promise;
  const replacement = await world.fake.chrome.tabs.create({ url: MAPS });
  await world.fake.chrome.tabs.onReplaced.emit(replacement.id, old.id);
  release.resolve();
  await scanning;
  assert.deepEqual(await placeIds(world.MTK), []);
  assert.equal(world.fake.state.local.workers[0].tabId, replacement.id);
  await send(world.handler, { type: 'PAGE_READY' }, { tab: replacement });
  assert.deepEqual(await placeIds(world.MTK), ['ChIJnew']);
  await send(world.handler, { type: 'STOP' });
});

test('P2 pacing: readiness cannot skip a persisted breather or shorten its lease', async () => {
  const world = engine();
  const due = Date.now() + 129_000;
  const tab = await running(world, { next_action_at: due, lease_expires_at: due + 120_000 }, { nextActionAt: due });
  let reads = 0;
  world.fake.chrome.tabs.sendMessage = async () => { reads += 1; return step([card('early')]); };
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  assert.equal(reads, 0);
  assert.ok((await world.MTK.Store.getJob('k')).lease_expires_at >= due + 120_000);
  await send(world.handler, { type: 'STOP' });
});

test('P2 progress: job target is a per-commit limit rather than a whole-page overshoot', async () => {
  const world = engine();
  const tab = await running(world, { target: 1 });
  world.fake.chrome.tabs.sendMessage = async () => step([card('a', 0), card('b', 1), card('c', 2)]);
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  assert.equal((await placeIds(world.MTK)).length, 1);
  assert.equal((await world.MTK.Store.getJob('k')).collected, 1);
});

test('P2 progress: GET_STATE reads committed counters even if the UI mirror was lost', async () => {
  const world = engine();
  const tab = await running(world);
  world.fake.chrome.tabs.sendMessage = async () => step([card('a')]);
  await send(world.handler, { type: 'PAGE_READY' }, { tab });
  await world.fake.chrome.storage.local.set({ stats: { leads: 0, daily: { leads: 0 } } });
  const response = await send(world.handler, { type: 'GET_STATE' });
  assert.equal(response.stats.leads, 1);
  assert.equal(response.stats.daily.leads, 1);
});
