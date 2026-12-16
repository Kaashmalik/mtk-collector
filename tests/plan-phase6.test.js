'use strict';

// Phase 6 of docs/2026-12-16-MTKCODEX-LEAD-ENGINE-PLAN.md (§3.3): organic Google
// Search as a second source through the durable engine. Organic/ads separation,
// prohibited/unsafe/login destination filtering, canonical URLs, wrong-business
// snippet phones, verified paging via the Next cursor, a guard shared with Maps
// (adapter switching can never evade a block), review-first staging that is never
// auto-sent to the CRM, and a default-off kill switch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');
const { createDocument } = require('./fixture-dom');

const root = path.resolve(__dirname, '..');
const core = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js'];
const allScripts = ['shared.js', ...core, 'lib/compliance.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js', 'background.js'];

const fixtureHtml = fs.readFileSync(path.join(root, 'tests/fixtures/google-search-results.html'), 'utf8');

// Organic search is OFF unless the human opts in (plan §14.4 kill switch).
async function setup({ settings = {}, searchStep } = {}) {
  const fake = createChrome();
  const { context } = loadSources(allScripts, { fake, globals: { indexedDB: createIndexedDB(), MTK_SEARCH_READY_TRIES: 1 } });
  if (searchStep) {
    const calls = [];
    fake.chrome.tabs.sendMessage = async (_tabId, message) => {
      if (message.type === 'SEARCH_STEP') { calls.push(message); return searchStep(message); }
      return undefined;
    };
    return { fake, context, searchCalls: calls };
  }
  return { fake, context };
}

const listen = (fake) => fake.chrome.runtime.onMessage.listeners()[0];
const send = (fake, message) => new Promise((resolve) => listen(fake)(message, {}, resolve));

test('P6: the organic parser separates ads, prohibited and unsafe destinations from organic results', () => {
  const { context } = loadSources(['lib/normalize.js', 'lib/compliance.js', 'lib/parse-search.js']);
  const page = context.MTK.parseSearchPage(createDocument(fixtureHtml, 'https://www.google.com/search?q=pharmacy+in+lahore&udm=14'), {});
  assert.equal(page.organic.length, 2, 'only the two organic business results survive');
  const [alnoor, cafe] = page.organic;
  assert.equal(alnoor.title, 'Al Noor Pharmacy — Lahore');
  assert.equal(alnoor.url, 'https://alnoorpharmacy.example/contact', 'a plain organic link is already canonical');
  assert.equal(alnoor.snippet_phone, '0300 1234567', 'a phone-shaped snippet text is recorded');
  assert.ok(!('phone' in alnoor) && !('phone_e164' in alnoor), 'a snippet phone never becomes the business phone (§3.3)');
  // Google /url?q= redirects are unwrapped and tracking parameters stripped.
  assert.equal(cafe.url, 'https://cafe-urs.example/');
  assert.match(cafe.title, /Ürş/, 'Unicode titles survive verbatim');
  assert.match(cafe.snippet, /کافی/, 'local-language snippet text survives verbatim');
  // Each non-organic destination is dropped with its own reason, never silently.
  assert.equal(page.dropped.ads, 1, 'the /aclk ad is an ad');
  assert.equal(page.dropped.prohibited, 1, 'the never-visit social profile is prohibited');
  assert.equal(page.dropped.login, 1, 'the sign-in-only link is a login destination');
  assert.equal(page.dropped.unsafe, 1, 'the javascript: link is unsafe');
  assert.equal(page.dropped.internal, 1, 'the internal search-within-search link is not a business');
  // Verified pagination: the Next link's start cursor is the only paging truth.
  assert.equal(page.next_start, 10);
  assert.ok(page.drift.length, 'selector drift is reported');
});

test('P6: a no-results page is an answer, not drift, and has no next cursor', () => {
  const { context } = loadSources(['lib/normalize.js', 'lib/compliance.js', 'lib/parse-search.js']);
  const empty = context.MTK.parseSearchPage(createDocument('<div id="search"><p>Your search - zzzqq - did not match any documents.</p></div>'), {});
  assert.equal(empty.organic.length, 0, 'an empty results page yields no organic rows');
  assert.equal(empty.no_results, true);
  assert.equal(empty.next_start, null);
});

test('P6: the organic Search source stays off until the human enables it', async () => {
  const { fake, context } = await setup({ settings: {} });
  // Kill switch at queue time: search jobs are refused while the source is off.
  const refused = await send(fake, { type: 'ADD_JOBS', jobs: [{ keyword: 'pharmacy', city: 'Lahore', cc: 'PK', source: 'google_search' }] });
  assert.equal(refused.ok, true);
  assert.equal(refused.added, 0);
  assert.equal(refused.skipped, 1);
  assert.equal((await context.MTK.Store.getAll('jobs')).length, 0, 'no search job is queued while disabled');
  // Enabling it queues the job; a Maps job with the same keyword/city is a different job.
  await fake.chrome.storage.local.set({ settings: { sources: { googleSearch: true } } });
  const accepted = await send(fake, { type: 'ADD_JOBS', jobs: [
    { keyword: 'pharmacy', city: 'Lahore', cc: 'PK', source: 'google_search' },
    { keyword: 'pharmacy', city: 'Lahore', cc: 'PK' }
  ] });
  assert.equal(accepted.added, 2, 'search and Maps are distinct jobs for the same query');
  const jobs = await context.MTK.Store.getAll('jobs');
  assert.equal(jobs.filter((job) => job.source === 'google_search').length, 1);
  assert.equal(jobs.filter((job) => !job.source || job.source === 'maps').length, 1);
  // Disabling it again parks a queued search job: the engine requeues it untouched.
  await fake.chrome.storage.local.set({ settings: {} });
  await send(fake, { type: 'START' });
  const parked = (await context.MTK.Store.getAll('jobs')).find((job) => job.source === 'google_search');
  assert.equal(parked.status, 'queued', 'the disabled search job is never claimed');
  assert.match(parked.last_error, /search_source_disabled/);
  assert.ok(fake.state.tabs.size <= 1, 'no tab was opened for the disabled source');
});

test('P6: search results are staged for review — snippet evidence only, never auto-sent to the CRM', async () => {
  const { fake, context } = await setup({
    searchStep: () => ({
      blocked: false, no_results: false, drift: ['organic:div.g'], dropped: { ads: 1 },
      organic: [
        { title: 'Al Noor Pharmacy', url: 'https://alnoorpharmacy.example/contact', snippet: 'Call 0300 1234567 for refills.', snippet_phone: '0300 1234567' },
        { title: 'Shifa Clinic', url: 'https://shifa.example/', snippet: 'Walk-in clinic in Lahore.' }
      ],
      next_start: null
    })
  });
  await fake.chrome.storage.local.set({ running: true, settings: { sources: { googleSearch: true } },
    workers: [{ tabId: 1, job_key: 's1', owner: 'w', nextActionAt: 0 }] });
  await context.MTK.Store.saveJob({ job_key: 's1', source: 'google_search', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 10, collected: 0, page: 1, attempts: 0, lease_owner: 'w' });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy+in+Lahore&udm=14' });
  const { context: loadedContext } = { context }; // background already loaded via setup
  await new Promise((resolve, reject) => { listen(fake)({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 5000); });
  const leads = await context.MTK.Store.getAll('leads');
  assert.equal(leads.length, 2);
  for (const lead of leads) {
    assert.equal(lead.source_kind, 'google_search');
    assert.equal(lead.needs_review, true, 'search-staged rows wait for human review');
    assert.equal(lead.freshness, 'unverified');
    assert.equal(lead.phone_e164, undefined, 'no phone is ever invented from a snippet');
    assert.ok(lead.lead_key, 'stable identity');
  }
  const withPhone = leads.find((lead) => lead.name === 'Al Noor Pharmacy');
  assert.equal(withPhone.snippet_phone, '0300 1234567', 'the snippet phone is kept as evidence, clearly labeled');
  assert.ok(withPhone.field_sources?.snippet, 'snippet evidence travels with the record');
  const job = await context.MTK.Store.getJob('s1');
  assert.equal(job.status, 'done');
  assert.equal(job.finish_reason, 'search_end_of_results');
  // Review-first hand-off: even a contactable search-staged row is never auto-sent.
  await context.MTK.Store.saveLead({ lead_key: 'h:manual', name: 'Manually enriched search row', source_kind: 'google_search', needs_review: true,
    phone: '0300 1234567', phone_e164: '+923001234567', email: 'x@y.example', city: 'Lahore', country_code: 'PK' });
  const sync = await send(fake, { type: 'SYNC_ALL' });
  assert.equal(sync.queued, 0, 'search-staged rows never reach the CRM without review');
});

test('P6: a search block shares the Google guard with Maps — adapter switching cannot evade it', async () => {
  const { fake, context } = await setup({ searchStep: () => ({ blocked: true, kind: 'captcha' }) });
  await fake.chrome.storage.local.set({ running: true, settings: { sources: { googleSearch: true } },
    workers: [{ tabId: 1, job_key: 's1', owner: 'w', nextActionAt: 0 }] });
  await context.MTK.Store.saveJob({ job_key: 's1', source: 'google_search', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 10, collected: 0, page: 1, attempts: 0, lease_owner: 'w' });
  await context.MTK.Store.saveJob({ job_key: 'm1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'queued', target: 10, collected: 0, page: 1, attempts: 0 });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy+in+Lahore&udm=14' });
  await new Promise((resolve, reject) => { listen(fake)({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 5000); });
  const stored = await fake.chrome.storage.local.get(['guard', 'running']);
  assert.equal(stored.running, false, 'a block stops the whole run');
  assert.equal(stored.guard?.requiresHuman, true, 'the shared guard waits for a human');
  assert.equal(stored.guard?.challenge?.kind, 'captcha');
  // Starting again cannot sneak a Maps job past the block the search lane earned.
  await send(fake, { type: 'START' });
  const mapsJob = await context.MTK.Store.getJob('m1');
  assert.equal(mapsJob.status, 'queued', 'the Maps job stays parked behind the shared guard');
  const openUrls = [...fake.state.tabs.values()].map((entry) => entry.url || '');
  assert.ok(!openUrls.some((url) => /\/maps\//.test(url)), 'no Maps tab is opened while the guard is armed');
  assert.ok(openUrls.every((url) => /google\.com\/search/.test(url)), 'only the blocked search tab the human must resolve stays open');
});

test('P6: paging is the verified Next cursor — a stopped job resumes at its persisted start offset', async () => {
  const { fake, context, searchCalls } = await setup({
    searchStep: () => ({
      blocked: false, no_results: false, drift: [], dropped: {},
      organic: [{ title: 'Al Noor Pharmacy', url: 'https://alnoorpharmacy.example/', snippet: 'Pharmacy in Lahore.' }],
      next_start: 10
    })
  });
  context.MTK.randomGap = () => 25; // keep the paced page gap tiny in tests
  await fake.chrome.storage.local.set({ running: true, settings: { sources: { googleSearch: true } },
    workers: [{ tabId: 1, job_key: 's1', owner: 'w', nextActionAt: 0 }] });
  await context.MTK.Store.saveJob({ job_key: 's1', source: 'google_search', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 30, collected: 0, page: 1, attempts: 0, lease_owner: 'w' });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy+in+Lahore&udm=14' });
  await new Promise((resolve, reject) => { listen(fake)({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 5000); });
  const parked = await context.MTK.Store.getJob('s1');
  assert.equal(parked.next_start, 10, 'the Next cursor is persisted on the job');
  assert.equal(parked.search_pages, 1);
  assert.equal(parked.status, 'running', 'a pager keeps its job open and paced');
  // STOP ends the run; a restart requeues the job (restart reconciliation owns that
  // path, covered by Phase 2 tests) and the resumed tab opens at the saved cursor.
  await send(fake, { type: 'STOP' });
  await context.MTK.Store.updateJob('s1', { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, next_action_at: 0 });
  await send(fake, { type: 'START' });
  const resumedTabs = [...fake.state.tabs.values()].map((entry) => entry.url);
  assert.ok(resumedTabs.some((url) => /google\.com\/search/.test(url) && url.includes('start=10')),
    `the resumed search job reopens at the persisted cursor: ${resumedTabs.join(', ')}`);
});

test('P6 integration: unknown search markup pauses instead of reporting a completed empty job', async () => {
  const { fake, context } = await setup({ searchStep: () => ({
    organic: [], no_results: false, next_start: null, drift: ['missing:div.g']
  }) });
  await fake.chrome.storage.local.set({ running: true, settings: { sources: { googleSearch: true } },
    workers: [{ tabId: 1, job_key: 's1', owner: 'w' }] });
  await context.MTK.Store.saveJob({ job_key: 's1', source: 'google_search', status: 'running',
    target: 10, keyword: 'pharmacy', city: 'Lahore', cc: 'PK', lease_owner: 'w' });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy&udm=14' });
  await new Promise((resolve) => listen(fake)({ type: 'PAGE_READY' }, { tab }, resolve));
  const job = await context.MTK.Store.getJob('s1');
  assert.equal(job.status, 'paused');
  assert.match(job.last_error, /search_not_ready|parser_drift/);
});

test('P6 integration: same-title businesses on different domains cannot overwrite each other', async () => {
  const { fake, context } = await setup({ searchStep: () => ({ no_results: false, next_start: null,
    organic: [{ title: 'Family Pharmacy', url: 'https://one.example/' },
      { title: 'Family Pharmacy', url: 'https://two.example/' }], drift: [] }) });
  await fake.chrome.storage.local.set({ running: true, settings: { sources: { googleSearch: true } },
    workers: [{ tabId: 1, job_key: 's1', owner: 'w' }] });
  await context.MTK.Store.saveJob({ job_key: 's1', source: 'google_search', status: 'running',
    target: 10, keyword: 'pharmacy', city: 'Lahore', cc: 'PK', lease_owner: 'w' });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy&udm=14' });
  await new Promise((resolve) => listen(fake)({ type: 'PAGE_READY' }, { tab }, resolve));
  const leads = await context.MTK.Store.getAll('leads');
  assert.equal(leads.length, 2);
  assert.ok(leads.every((lead) => lead.source_link && lead.query.keyword && lead.requested_geography));
});
test('P6 integration: checkpoint-before-navigation interruption reconciles the tab before parsing', async () => {
  const { fake, context, searchCalls } = await setup({ searchStep: () => ({ organic: [], no_results: true }) });
  await fake.chrome.storage.local.set({ running: true, settings: { sources: { googleSearch: true } },
    workers: [{ tabId: 1, job_key: 's1', owner: 'w' }] });
  await context.MTK.Store.saveJob({ job_key: 's1', source: 'google_search', status: 'running',
    target: 10, keyword: 'pharmacy', city: 'Lahore', cc: 'PK', lease_owner: 'w', next_start: 10 });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy&udm=14' });
  await new Promise((resolve) => listen(fake)({ type: 'PAGE_READY' }, { tab }, resolve));
  assert.equal(searchCalls.length, 0, 'the old page cannot be mistaken for the new cursor');
  assert.match((await fake.chrome.tabs.get(tab.id)).url, /start=10/);
  assert.equal((await context.MTK.Store.getJob('s1')).status, 'running');
});
test('P6 integration: direct sponsored links and foreign Next destinations cannot become organic work', () => {
  const { context } = loadSources(['lib/normalize.js', 'lib/compliance.js', 'lib/parse-search.js']);
  const parsed = context.MTK.parseSearchPage(createDocument(
    '<div id="search"><div data-text-ad="1"><div class="g"><a href="https://advertiser.example"><h3>Business</h3></a></div></div></div><a id="pnnext" href="https://evil.example/search?q=fixture&amp;start=10">Next</a>'),
    { url: 'https://www.google.com/search?q=fixture&udm=14' });
  assert.equal(parsed.organic.length, 0);
  assert.equal(parsed.dropped.ads, 1);
  assert.equal(parsed.next_start, null);
  assert.match(parsed.drift.join(), /next_cursor/);
});
