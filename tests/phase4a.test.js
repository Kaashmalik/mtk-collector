'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChrome } = require('./harness');
const { loadSources } = require('./harness');
const { createDocument } = require('./fixture-dom');

const root = path.resolve(__dirname, '..');
const industries = JSON.parse(fs.readFileSync(path.join(root, 'config/industries.json'), 'utf8'));
const scoring = JSON.parse(fs.readFileSync(path.join(root, 'config/scoring.json'), 'utf8'));
const lib = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js'];

function sampleLead(overrides = {}) {
  return {
    lead_key: 'pid:pharmacy-1', name: 'Al Noor Pharmacy', category: 'Pharmacy', country_code: 'PK', city: 'Lahore',
    address: '1 Main Road', phone: '0300 1234567', phone_e164: '+923001234567', review_count: 500, rating: 4.8,
    has_website: 'no', freshness: 'fresh', area_tier: 'A', first_seen: '2026-12-01T00:00:00.000Z', last_seen: '2026-12-13T00:00:00.000Z',
    query: { keyword: 'pharmacy' }, ...overrides
  };
}

test('maps URL coordinates prefer the marker pair and never the camera position', () => {
  const { context } = loadSources(['lib/normalize.js']);
  const coords = context.MTK.coordsFromMapsUrl('https://www.google.com/maps/place/Al-Noor/@31.5,74.3,17z/data=!4m6!1sChIJx!8m2!3d31.5204!4d74.3587!16s');
  assert.deepEqual(JSON.parse(JSON.stringify(coords)), { lat: 31.5204, lon: 74.3587 });
  const fallback = context.MTK.coordsFromMapsUrl('https://www.google.com/maps/place/x/data=!1sChIJy!3d31.1111!4d74.2222!19s');
  assert.deepEqual(JSON.parse(JSON.stringify(fallback)), { lat: 31.1111, lon: 74.2222 });
  assert.equal(context.MTK.coordsFromMapsUrl('https://www.google.com/maps/place/x/@31.5,74.3,17z'), null);
  assert.equal(context.MTK.coordsFromMapsUrl('https://www.google.com/maps/place/x/data=!3d999.1!4d74.2'), null);
  assert.equal(context.MTK.coordsFromMapsUrl(''), null);
});

test('card review count ignores decoy phrases and coordinates come from the place href', () => {
  const node = (text, attrs = {}) => ({ textContent: text, innerText: text, getAttribute(name) { return attrs[name] ?? null; } });
  const card = {
    textContent: 'Al Noor Pharmacy 4.6 stars read 999 reviews on our blog now',
    innerText: 'Al Noor Pharmacy 4.6 stars read 999 reviews on our blog now',
    getAttribute() { return null; },
    querySelector(selector) {
      return ({
        '[role="heading"]': node('Al Noor Pharmacy'),
        '[aria-label*="stars"]': node('4.6', { 'aria-label': '4.6 stars' }),
        '[aria-label*="reviews"]': node('112', { 'aria-label': '112 reviews' }),
        '[data-item-id*="address"]': node('1 Main Road'),
        'a[href^="tel:"]': node('', { href: 'tel:+923001234567' }),
        'a[data-item-id="authority"]': node('', { href: 'https://alnoor.example/' }),
        'a[aria-label*="Website"]': null,
        'button[jsaction*="category"]': node('Pharmacy')
      })[selector] || null;
    }
  };
  card.getAttribute = function getAttribute(name) {
    return ({ href: 'https://www.google.com/maps/place/Al-Noor/@31.5,74.3,17z/data=!4m6!1sChIJfix!8m2!3d31.5204!4d74.3587!16s' })[name] ?? null;
  };
  const results = {
    querySelectorAll(selector) { return selector === 'div[role="article"]' ? [card] : []; },
    querySelector: () => null
  };
  const doc = {
    location: { href: 'https://www.google.com/search?q=pharmacy&udm=local' },
    body: { innerText: 'Results' },
    querySelector(selector) { return selector === 'div[role="feed"]' ? results : selector.includes('Next') ? node('Next') : null; },
    querySelectorAll: () => []
  };
  const { context } = loadSources(lib);
  const parsed = context.MTK.parseCardPage(doc, {});
  assert.equal(parsed.records[0].review_count, 112);
  assert.deepEqual(JSON.parse(JSON.stringify({ lat: parsed.records[0].lat, lon: parsed.records[0].lon })), { lat: 31.5204, lon: 74.3587 });
  assert.equal(parsed.records[0].place_id, 'ChIJfix');
});

test('parsePage reports selector fallback indices so drift is visible before it breaks', () => {
  const card = {
    textContent: 'Salon Glow', innerText: 'Salon Glow', getAttribute: () => null,
    querySelector(selector) { return selector === '[role="heading"]' ? { textContent: 'Salon Glow', innerText: 'Salon Glow', getAttribute: () => null } : null; }
  };
  const results = { querySelectorAll(selector) { return selector === 'div[data-cid]' ? [card] : []; } };
  const doc = {
    location: { href: 'https://www.google.com/search?q=salon&udm=local' },
    body: { innerText: 'Results' },
    querySelector(selector) { return selector === 'div[aria-label*="Results"]' ? results : null; },
    querySelectorAll: () => []
  };
  const { context } = loadSources(lib);
  const parsed = context.MTK.parseCardPage(doc, {});
  assert.equal(parsed.records.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.selectorHits)), { results: 1, cards: 1 });
});

test('panel parser reads coordinates from the place URL and keeps provenance', () => {
  const node = (text, attrs = {}) => ({ textContent: text, innerText: text, getAttribute(name) { return attrs[name] ?? null; } });
  const doc = {
    location: { href: 'https://www.google.com/maps/place/Al-Noor/data=!4m6!1sChIJpanel!8m2!3d31.5204!4d74.3587!16s' },
    body: { innerText: 'Al Noor Pharmacy' },
    querySelector(selector) { return ({ '[role="main"] h1': node('Al Noor Pharmacy') })[selector] || null; }
  };
  const { context } = loadSources(['lib/normalize.js', 'lib/parse-panel.js']);
  const panel = context.MTK.parsePanel(doc);
  assert.deepEqual(JSON.parse(JSON.stringify({ lat: panel.lat, lon: panel.lon })), { lat: 31.5204, lon: 74.3587 });
  assert.equal(panel.field_sources.lat.src, 'panel');
});

test('website parser matches Square on its booking hosts only', () => {
  const anchor = (href) => ({ getAttribute(name) { return name === 'href' ? href : null; } });
  const { context } = loadSources(['lib/normalize.js', 'lib/parse-website.js']);
  const decoy = context.MTK.parseWebsiteDocument({
    body: { innerText: '' },
    querySelectorAll(selector) { return selector === 'a[href]' ? [anchor('https://times-square.example/')] : []; },
    querySelector: () => null
  }, 'https://times-square.example/');
  assert.deepEqual(JSON.parse(JSON.stringify(decoy.booking_providers)), []);
  const real = context.MTK.parseWebsiteDocument({
    body: { innerText: '' },
    querySelectorAll(selector) { return selector === 'a[href]' ? [anchor('https://mysalon.square.site/book')] : []; },
    querySelector: () => null
  }, 'https://mysalon.square.site/');
  assert.deepEqual(JSON.parse(JSON.stringify(real.booking_providers)), ['square']);
});

test('export gate excludes unverified leads by default and includes them when asked, clearly marked', () => {
  const scripts = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/queue.js', 'lib/dedupe.js', 'lib/score.js', 'lib/export.js'];
  const { context } = loadSources(scripts);
  const unverified = context.MTK.scoreLead(sampleLead({ freshness: 'unverified' }), industries, scoring, new Date('2026-12-13T00:00:00Z'));
  const fresh = context.MTK.scoreLead(sampleLead(), industries, scoring, new Date('2026-12-13T00:00:00Z'));
  assert.equal(context.MTK.eligibleForExport(unverified), false);
  assert.equal(context.MTK.eligibleForExport(unverified, [], { includeUnverified: true }), true);
  assert.equal(context.MTK.eligibleForExport(fresh, [], { includeUnverified: true }), true);
  const csv = context.MTK.toCsv([unverified, fresh], { industries, scoringConfig: scoring, includeUnverified: true });
  const rows = csv.trimEnd().split('\r\n');
  assert.equal(rows.length, 3);
  const headerIndex = (name) => context.MTK.CSV_HEADERS.indexOf(name);
  const unverifiedCells = rows[1].split(',').length > 1 ? rows[1].split(',') : null;
  assert.ok(unverifiedCells, 'unverified row must exist');
  assert.match(rows[1], /unverified_card/);
  assert.doesNotMatch(rows[2], /unverified_card/);
  const strict = context.MTK.toCsv([unverified], { industries, scoringConfig: scoring });
  assert.equal(strict.trimEnd().split('\r\n').length, 1, 'unverified lead alone exports header only by default');
  void headerIndex;
});

function backgroundStub(extraStore = {}) {
  const data = { jobs: [], events: [], leads: [], ...extraStore };
  const calls = { saveLead: [], events: [] };
  const MTK = {
    createBackup: (value) => value,
    GUARD_DEFAULTS: { maxTabs: 2, dailyLeadCap: 300 },
    randomGap: () => 1,
    parsePhone: (value) => ({ raw: value, e164: '+923001234567', type: 'mobile' }),
    scoreLead: async (lead) => lead,
    panelWorthOpening: () => false,
    leadKey: async (record) => (record.place_id ? `pid:${record.place_id}` : 'h:none'),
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

test('resume after a human solution requeues every block-paused job, not just the first', async () => {
  const fake = createChrome();
  const today = new Date().toISOString().slice(0, 10);
  const { data, MTK } = backgroundStub({
    jobs: [
      { job_key: 'a', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'paused', last_error: 'block_detected', active_tab_id: 1 },
      { job_key: 'b', keyword: 'salon', city: 'Lahore', cc: 'PK', status: 'paused', last_error: 'block_detected', active_tab_id: 2 },
      { job_key: 'c', keyword: 'tailor', city: 'Lahore', cc: 'PK', status: 'paused', last_error: 'parser_drift' }
    ]
  });
  await fake.chrome.storage.local.set({ running: false, guard: { day: today, requiresHuman: true, stopForDay: false, cooldownUntil: 0 } });
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals } });
  const response = await fake.chrome.runtime.sendMessage({ type: 'RESUME_AFTER_HUMAN' });
  assert.equal(response.ok, true);
  assert.equal(data.jobs.find((job) => job.job_key === 'a').status, 'queued');
  assert.equal(data.jobs.find((job) => job.job_key === 'a').last_error, '');
  assert.equal(data.jobs.find((job) => job.job_key === 'b').status, 'queued');
  assert.equal(data.jobs.find((job) => job.job_key === 'c').status, 'paused');
  assert.equal((await fake.chrome.storage.local.get(['running'])).running, true);
  assert.equal((await fake.chrome.storage.local.get(['guard'])).guard.requiresHuman, false);
});

test('a blocked business website is a soft block: it never touches the Google guard ladder', async () => {
  const fake = createChrome();
  fake.state.grantedOrigins.push('https://*/*');
  const { data, calls, MTK } = backgroundStub({
    jobs: [{ job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 10, collected: 0, page: 1, lease_owner: 'w' }]
  });
  await fake.chrome.storage.local.set({ running: true, settings: { websiteEnrichment: true }, workers: [{ tabId: 1, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy+in+Lahore&udm=local' });
  fake.chrome.tabs.sendMessage = async (tabId, message) => {
    if (message.type === 'FEED_STEP') {
      return {
        blocked: false, drift: false, noResults: false, feedReady: true, reachedEnd: true, cardCount: 2, selectorHits: { results: 0, cards: 0 },
        records: [
          { card_index: 0, place_id: 'ChIJ1', name: 'Al Noor Pharmacy', phone: '0300 1234567', website: 'https://blocked.example/' },
          { card_index: 1, place_id: 'ChIJ2', name: 'Glow Salon', phone: '0301 2345678', website: 'https://blocked2.example/' }
        ]
      };
    }
    return undefined;
  };
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals } });
  fake.chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.target === 'offscreen' && message.type === 'ENRICH_WEBSITE') { sendResponse({ blocked: true, reason: 'challenge_page' }); return false; }
    return undefined;
  });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 2000); });
  // Website work runs on its own queue after discovery, so wait for it to drain.
  for (let waited = 0; waited < 2000 && Number((await fake.chrome.storage.local.get(['websiteGuard'])).websiteGuard?.blocks || 0) < 2; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const stored = await fake.chrome.storage.local.get(['running', 'guard', 'websiteGuard']);
  assert.equal(stored.running, true, 'collection keeps running');
  assert.equal(stored.guard, undefined, 'no Google block was recorded');
  assert.equal(stored.websiteGuard.blocks, 2);
  assert.ok(calls.events.some((event) => event.type === 'website_block' && event.details.blocks === 2));
  assert.equal(data.jobs[0].status, 'done');
  const blockedLead = calls.saveLead.find((lead) => lead.name === 'Al Noor Pharmacy' && lead.stages?.website === 'blocked');
  assert.ok(blockedLead, 'lead is saved with website stage blocked, not dropped');
});

test('three soft website blocks disable website enrichment for the day', async () => {
  const fake = createChrome();
  fake.state.grantedOrigins.push('https://*/*');
  let offscreenCalls = 0;
  const dayKey = `daily-${new Date().toISOString().slice(0, 10)}`;
  const { MTK } = backgroundStub({ jobs: [{ job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 10, collected: 0, page: 1, lease_owner: 'w' }] });
  await fake.chrome.storage.local.set({ running: true, settings: { websiteEnrichment: true }, websiteGuard: { day: dayKey, blocks: 3 }, workers: [{ tabId: 1, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy+in+Lahore&udm=local' });
  fake.chrome.tabs.sendMessage = async () => ({
    blocked: false, drift: false, noResults: false, feedReady: true, reachedEnd: true, cardCount: 1, selectorHits: {},
    records: [{ card_index: 0, place_id: 'ChIJ1', name: 'Al Noor Pharmacy', phone: '0300 1234567', website: 'https://blocked.example/' }]
  });
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals } });
  fake.chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.target === 'offscreen' && message.type === 'ENRICH_WEBSITE') { offscreenCalls += 1; sendResponse({ blocked: true, reason: 'challenge_page' }); return false; }
    return undefined;
  });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 2000); });
  assert.equal(offscreenCalls, 0, 'enrichment is skipped entirely once the daily soft-block cap is hit');
});

test('a verified panel read promotes freshness so the lead can pass the export gate', async () => {
  const fake = createChrome();
  const { calls, MTK } = backgroundStub({ jobs: [{ job_key: 'k1', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'running', target: 10, collected: 0, page: 1, lease_owner: 'w' }] });
  MTK.panelWorthOpening = () => true;
  await fake.chrome.storage.local.set({ running: true, settings: { websiteEnrichment: false }, workers: [{ tabId: 1, job_key: 'k1', owner: 'w', nextActionAt: 0 }] });
  const tab = await fake.chrome.tabs.create({ url: 'https://www.google.com/search?q=pharmacy+in+Lahore&udm=local' });
  fake.chrome.tabs.sendMessage = async (tabId, message) => {
    if (message.type === 'FEED_STEP') {
      return {
        blocked: false, drift: false, noResults: false, feedReady: true, reachedEnd: true, cardCount: 1, selectorHits: {},
        records: [{ card_index: 0, place_id: 'ChIJpanel', name: 'Al Noor Pharmacy', phone: '', website: '', address: '1 Main Road', rating: 4.6 }]
      };
    }
    if (message.type === 'READ_PANEL') {
      const at = new Date().toISOString();
      return { panel: { name: 'Al Noor Pharmacy', phone: '0300 1234567', address: '1 Main Road', lat: 31.5204, lon: 74.3587, field_sources: { phone: { v: '0300 1234567', src: 'panel', at, conf: 0.95 }, address: { v: '1 Main Road', src: 'panel', at, conf: 0.95 } } } };
    }
    return undefined;
  };
  loadSources(['background.js'], { fake, globals: { MTK, ...fetchConfigGlobals } });
  const listener = fake.chrome.runtime.onMessage.listeners()[0];
  await new Promise((resolve, reject) => { listener({ type: 'PAGE_READY' }, { tab: { id: tab.id } }, resolve); setTimeout(() => reject(new Error('no response')), 2000); });
  const promoted = calls.saveLead.filter((lead) => lead.phone === '0300 1234567').at(-1);
  assert.ok(promoted, 'panel-enriched lead was saved');
  assert.equal(promoted.freshness, 'fresh');
  assert.ok(promoted.last_verified_at);
  assert.equal(promoted.phone_e164, '+923001234567');
  assert.deepEqual(JSON.parse(JSON.stringify({ lat: promoted.lat, lon: promoted.lon })), { lat: 31.5204, lon: 74.3587 });
});

test('golden fixture parses every encoded business with 100% field accuracy', () => {
  const html = fs.readFileSync(path.join(root, 'tests/fixtures/pk-results.html'), 'utf8');
  const doc = createDocument(html);
  const { context } = loadSources(lib);
  const parsed = context.MTK.parseCardPage(doc, { keyword: 'pharmacy', city: 'Lahore', cc: 'PK', page: 1 });
  assert.equal(parsed.drift, false);
  assert.equal(parsed.noResults, false);
  assert.equal(parsed.hasNext, true);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.selectorHits)), { results: 0, cards: 0 });
  assert.equal(parsed.records.length, 3);
  const [pharmacy, tailor, market] = parsed.records;
  assert.equal(pharmacy.name, 'Al Noor Pharmacy');
  assert.equal(pharmacy.place_id, 'ChIJalnoorph01');
  assert.equal(pharmacy.cid, '1000000001');
  assert.deepEqual(JSON.parse(JSON.stringify({ lat: pharmacy.lat, lon: pharmacy.lon })), { lat: 31.5497, lon: 74.3436 });
  assert.equal(pharmacy.rating, 4.6);
  assert.equal(pharmacy.review_count, 112);
  assert.equal(pharmacy.category, 'Pharmacy');
  assert.equal(pharmacy.address, '1 Main Road, Lahore');
  assert.equal(pharmacy.phone, '03001234567');
  assert.equal(pharmacy.website, 'https://alnoor.example/');
  assert.equal(pharmacy.sponsored, false);
  assert.equal(tailor.name, 'Lahore Tailoring House');
  assert.equal(tailor.phone, '042111222333');
  assert.equal(tailor.review_count, 37);
  assert.equal(market.name, 'DHA Phase 6 Market');
  assert.equal(market.review_count, 2100);
  assert.equal(market.phone, '');
});

test('maps feed fixture parses Eclair-structure cards: feed facts, ad drop, name fallback', () => {
  const html = fs.readFileSync(path.join(root, 'tests/fixtures/maps-feed.html'), 'utf8');
  const doc = createDocument(html, 'https://www.google.com/maps/search/pharmacy+in+Lahore');
  const { context } = loadSources(lib);
  const parsed = context.MTK.parseCardPage(doc, { keyword: 'pharmacy', city: 'Lahore', cc: 'PK', page: 1 });
  assert.equal(parsed.drift, false);
  assert.equal(parsed.noResults, false);
  assert.equal(parsed.records.length, 3, 'all three feed cards carry a name');
  const [pharmacy, ad, clinic] = parsed.records;
  // The full card: every field comes from the feed-specific markers.
  assert.equal(pharmacy.name, 'Al Noor Pharmacy');
  assert.equal(pharmacy.place_id, 'ChIJfeedalnoor01');
  assert.deepEqual(JSON.parse(JSON.stringify({ lat: pharmacy.lat, lon: pharmacy.lon })), { lat: 31.5497, lon: 74.3436 });
  assert.equal(pharmacy.category, 'Pharmacy');
  assert.equal(pharmacy.address, '12 Main Road, Lahore');
  assert.equal(pharmacy.rating, 4.8);
  assert.equal(pharmacy.review_count, 500, 'the "(500)" feed text is read as a count');
  assert.equal(pharmacy.phone, '0300 1234567');
  assert.equal(pharmacy.website, 'https://alnoor.example/');
  assert.equal(pharmacy.sponsored, false);
  // The ad card: google /aclk redirects are never stored as the business's site.
  assert.equal(ad.name, 'Quick Meds');
  assert.equal(ad.sponsored, true);
  assert.equal(ad.website, '', 'ad redirect dropped');
  assert.equal(ad.has_website, false);
  assert.equal(ad.phone, '042 111 222 333');
  // The minimal card: no overlay aria-label, so the name comes from .qBF1Pd text;
  // no phone or website is invented for it.
  assert.equal(clinic.name, 'City Care Clinic');
  assert.equal(clinic.category, 'Medical clinic');
  assert.equal(clinic.phone, '');
  assert.equal(clinic.website, '');
  assert.equal(clinic.has_website, false);
});
