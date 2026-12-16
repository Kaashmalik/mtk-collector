'use strict';

// Phase 4 of docs/2026-12-16-MTKCODEX-LEAD-ENGINE-PLAN.md (§4/§5): approved catalog
// snapshot, reviewed audience packs and local deterministic keyword/campaign
// suggestions. No paid AI, no fabricated claims, no auto-expansion past user caps.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');

const root = path.resolve(__dirname, '..');
const catalog = JSON.parse(fs.readFileSync(path.join(root, 'config/catalog.json'), 'utf8'));
const packsFile = JSON.parse(fs.readFileSync(path.join(root, 'config/packs.json'), 'utf8'));
const locations = JSON.parse(fs.readFileSync(path.join(root, 'config/locations.json'), 'utf8'));
const core = ['lib/normalize.js', 'lib/campaign.js'];

function campaignLib() {
  return loadSources(core, { fake: createChrome() }).context.MTK;
}

test('P4: the catalog is a provenance-carrying snapshot, not a hand-made price list', () => {
  assert.ok(catalog.catalog_version, 'a versioned catalog');
  assert.ok(catalog.provenance?.generated_at && Array.isArray(catalog.provenance?.sources),
    'records which CRM inputs it was generated from');
  assert.ok(Number(catalog.stale_after_days) > 0, 'stale-data behavior is configured');
  assert.ok(catalog.offerings.length >= 10);
  for (const offering of catalog.offerings) {
    assert.ok(offering.id && offering.name, 'id and name');
    assert.ok(['saas', 'custom_service', 'reference_project', 'partner_program'].includes(offering.kind), `${offering.id} kind`);
    assert.ok(['Live', 'Beta', 'Available'].includes(offering.status), `${offering.id} status`);
    assert.ok(typeof offering.sales_eligible === 'boolean', `${offering.id} sales eligibility`);
    assert.ok(offering.reviewed_at, `${offering.id} review date`);
    if (offering.sales_eligible) assert.ok(Array.isArray(offering.markets) && offering.markets.length, `${offering.id} markets`);
  }
  // A Live label alone does not validate a disabled public URL (claims register): those
  // entries must carry the conflict note instead of pretending the site is up.
  const instalease = catalog.offerings.find((entry) => entry.id === 'instalease');
  assert.equal(instalease.status, 'Live');
  assert.match(instalease.claims_notes || '', /offline|expired|disabled/i, 'Live label with a dead URL is flagged');
  assert.equal(instalease.urls?.live || '', '', 'no live URL is claimed while the site is down');
});

test('P4: every selectable offering has a reviewed pack or an honest unsupported explanation', () => {
  const packs = packsFile.packs;
  for (const pack of packs) {
    assert.ok(pack.pack_id && pack.pack_version, 'pack id and version');
    assert.ok(catalog.offerings.some((entry) => entry.id === pack.offering_id), `${pack.pack_id} references a catalog offering`);
    assert.ok(Array.isArray(pack.primary) && pack.primary.length, `${pack.pack_id} primary keywords`);
    assert.ok(Array.isArray(pack.qualification) && pack.qualification.length, `${pack.pack_id} qualification questions`);
    assert.ok(Array.isArray(pack.sources) && pack.sources.length, `${pack.pack_id} sources`);
  }
  for (const offering of catalog.offerings) {
    const hasPack = packs.some((pack) => pack.offering_id === offering.id);
    assert.ok(hasPack || offering.unsupported_maps,
      `${offering.id} needs a reviewed pack or an unsupported-source explanation`);
  }
  // The downloader stays informational (plan §4.1) and services get honest lanes (§4.3).
  const downloader = catalog.offerings.find((entry) => entry.id === 'mtk-download-manager');
  assert.equal(downloader.sales_eligible, false);
  assert.match(downloader.unsupported_maps, /informational/i);
  const rescue = catalog.offerings.find((entry) => entry.id === 'service-ai-app-rescue');
  assert.ok(rescue?.unsupported_maps, 'never infer founder pain from a Maps listing');
  const audits = catalog.offerings.find((entry) => entry.id === 'service-maintenance-audit');
  assert.match(audits.unsupported_maps, /never infer technical faults/i);
});

test('P4: stale packs and expired approvals are not silently reused', () => {
  const MTK = campaignLib();
  const day = 24 * 3600_000;
  const now = Date.parse('2026-12-16T00:00:00Z');
  const fresh = { catalog, packs: packsFile.packs, cities: locations.cities };
  const oldPack = packsFile.packs.map((pack) => ({ ...pack, reviewed_at: '2024-01-01' }));
  assert.equal(MTK.suggestSearches({ ...fresh, now, offeringId: 'mtk-meds', cityId: 'lahore' }).ok, true);
  const stale = MTK.suggestSearches({ catalog, packs: oldPack,
    cities: locations.cities, now, offeringId: 'mtk-meds', cityId: 'lahore' });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /stale|reviewed/i);
  const expired = MTK.suggestSearches({ ...fresh, now,
    packs: packsFile.packs.map((pack) => ({ ...pack, valid_until: '2026-12-01' })),
    offeringId: 'mtk-meds', cityId: 'lahore' });
  assert.equal(expired.ok, false);
  assert.match(expired.reason, /expired/i);
});

test('P4: suggestions are deterministic, mode-scoped and never exceed the user cap', () => {
  const MTK = campaignLib();
  const inputs = (mode, maxQueries) => ({ catalog, packs: packsFile.packs, cities: locations.cities,
    offeringId: 'mtk-meds', purpose: 'client', cityId: 'lahore', mode, maxQueries });
  const first = MTK.suggestSearches(inputs('balanced'));
  const second = MTK.suggestSearches(inputs('balanced'));
  assert.deepEqual(first, second, 'the same inputs always suggest the same queries');
  const discover = MTK.suggestSearches(inputs('discover'));
  const deep = MTK.suggestSearches(inputs('deep'));
  assert.ok(discover.queries.length <= first.queries.length, 'discover stays on primary categories');
  assert.ok(deep.queries.length >= first.queries.length, 'deep mode may add related/synonym variants');
  const capped = MTK.suggestSearches(inputs('balanced', 1));
  assert.equal(capped.queries.length, 1);
  assert.ok(capped.warnings.some((entry) => /cap/i.test(entry)), 'the cap is visible to the user');
  const huge = MTK.suggestSearches({ ...inputs('deep', 100_000), maxQueries: 100_000 });
  assert.ok(huge.queries.length <= MTK.CAMPAIGN_LIMITS.hardMaxQueries, 'a hard ceiling exists beyond the user cap');
  for (const query of first.queries) {
    assert.equal(query.source, 'maps');
    assert.equal(query.offering_id, 'mtk-meds');
    assert.equal(query.purpose, 'client');
    assert.equal(query.city_id, 'lahore');
    assert.ok(query.pack_id && query.pack_version);
    assert.ok(query.keyword && query.location);
    assert.ok(query.query_id, 'stable query identity');
    assert.ok(query.reason, 'each query says why it was suggested');
  }
  const again = MTK.suggestSearches(inputs('balanced'));
  assert.deepEqual(again.queries.map((entry) => entry.query_id), first.queries.map((entry) => entry.query_id),
    'query ids are stable, not random');
});

test('P4: duplicate keywords fold across case, spacing and Unicode without losing local terms', () => {
  const MTK = campaignLib();
  const packs = [...packsFile.packs];
  const pharmacy = packs.find((pack) => pack.pack_id === 'pk-pharmacy-independent');
  packs.splice(packs.indexOf(pharmacy), 1, { ...pharmacy, pack_version: 2,
    primary: ['Pharmacy', '  medical   store ', 'MEDICAL STORE', 'pharmacy '],
    related: ['Chemist', 'café'] });
  const result = MTK.suggestSearches({ catalog, packs, cities: locations.cities,
    offeringId: 'mtk-meds', cityId: 'lahore', mode: 'balanced' });
  const keywords = result.queries.map((entry) => entry.keyword);
  const normalized = new Set(keywords.map((keyword) => MTK.normText(keyword)));
  assert.equal(normalized.size, keywords.length, 'no duplicate keyword survives folding');
  assert.ok(result.queries.some((entry) => /chemist/i.test(entry.keyword)), 'related terms still appear');
  assert.ok(result.queries.some((entry) => /café/i.test(entry.keyword)), 'accented local terms are preserved, not stripped');
});

test('P4: exclusions surface as fit filters, never as negative query terms', () => {
  const MTK = campaignLib();
  const result = MTK.suggestSearches({ catalog, packs: packsFile.packs, cities: locations.cities,
    offeringId: 'mtk-dairy', cityId: 'lahore', mode: 'balanced' });
  assert.ok(result.exclusions.length, 'milk retail is called out as a fit filter');
  assert.match(result.exclusions.join(' '), /milk/i);
  for (const query of result.queries) {
    assert.doesNotMatch(query.keyword, /-/, 'no minus-term tricks the source cannot honor');
  }
  assert.ok(result.qualifications.length, 'qualification questions travel with the campaign');
  assert.ok(result.warnings.some((entry) => /overlap|duplicate/i.test(entry)),
    'overlapping searches warn about duplicate businesses');
});

test('P4: offerings without a Maps lane explain themselves instead of inventing keywords', () => {
  const MTK = campaignLib();
  const downloader = MTK.suggestSearches({ catalog, packs: packsFile.packs, cities: locations.cities,
    offeringId: 'mtk-download-manager', cityId: 'lahore' });
  assert.equal(downloader.ok, false);
  assert.match(downloader.reason, /informational/i);
  assert.equal(downloader.queries.length, 0);
  const rescue = MTK.suggestSearches({ catalog, packs: packsFile.packs, cities: locations.cities,
    offeringId: 'service-ai-app-rescue', cityId: 'london' });
  assert.equal(rescue.ok, false);
  assert.match(rescue.reason, /explicit help|referral|inbound/i);
});

test('P4: SUGGEST_QUERIES serves bounded suggestions through the background, and the confirmed subset queues', async () => {
  const { createChrome: fresh, loadSources: load } = require('./harness');
  const fake = fresh();
  const indexedDB = createIndexedDB();
  const scripts = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
    'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/parse-panel.js',
    'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js', 'lib/campaign.js', 'background.js'];
  const { context } = load(scripts, { fake, globals: {
    indexedDB,
    fetch: async (url) => {
      const name = String(url).split('/').pop();
      const serve = { 'catalog.json': catalog, 'packs.json': packsFile, 'locations.json': locations,
        'industries.json': [], 'scoring.json': { rules_version: 'test' } };
      return { json: async () => serve[name] ?? {} };
    }
  } });
  const handler = fake.chrome.runtime.onMessage.listeners()[0];
  const send = (message) => new Promise((resolve) => handler(message, {}, resolve));
  const suggested = await send({ type: 'SUGGEST_QUERIES', offeringId: 'mtk-meds', cityId: 'lahore', mode: 'balanced' });
  assert.ok(suggested.ok);
  assert.ok(suggested.queries.length >= 2, 'several reviewed queries');
  assert.ok(suggested.queries.every((query) => query.keyword && query.city_id === 'lahore'));
  // The human edits the chips down to two and confirms; only those queue.
  const chosen = suggested.queries.slice(0, 2).map((query) => query.keyword);
  const queued = await send({ type: 'ADD_JOBS', jobs: chosen.map((keyword) => ({ keyword, city: 'Lahore', cc: 'PK' })) });
  assert.equal(queued.ok, true);
  const jobs = await context.MTK.Store.getAll('jobs');
  assert.equal(jobs.length, 2);
  await send({ type: 'STOP' });
});
