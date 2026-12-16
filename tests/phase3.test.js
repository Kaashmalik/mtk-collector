'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createIndexedDB } = require('./fake-indexeddb');
const { loadSources } = require('./harness');

const root = path.resolve(__dirname, '..');
const industries = JSON.parse(fs.readFileSync(path.join(root, 'config/industries.json'), 'utf8'));
const scoring = JSON.parse(fs.readFileSync(path.join(root, 'config/scoring.json'), 'utf8'));
const scripts = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/queue.js', 'lib/dedupe.js', 'lib/score.js', 'lib/export.js'];

function sampleLead(overrides = {}) {
  return {
    lead_key: 'pid:pharmacy-1', name: 'Al Noor Pharmacy', category: 'Pharmacy', country_code: 'PK', city: 'Lahore',
    address: '1 Main Road', phone: '0300 1234567', phone_e164: '+923001234567', review_count: 500, rating: 4.8,
    has_website: 'no', freshness: 'fresh', area_tier: 'A', first_seen: '2026-12-01T00:00:00.000Z', last_seen: '2026-12-13T00:00:00.000Z',
    query: { keyword: 'pharmacy' }, ...overrides
  };
}

test('ported scoring config contains no contact credentials or secrets', () => {
  assert.equal(Object.hasOwn(scoring, 'contact'), false);
  assert.equal(JSON.stringify(scoring).match(/api[_-]?key|secret|password|kaash|3038111297/i), null);
});

test('MTK Codex scoring ports type filters, tiers, competitor cap, and industry pitches', () => {
  const { context } = loadSources(scripts);
  const score = (lead) => context.MTK.scoreLead(lead, industries, scoring, new Date('2026-12-13T00:00:00Z'));
  const pharmacy = score(sampleLead());
  assert.equal(pharmacy.business_type, 'Healthcare / Medical');
  assert.equal(pharmacy.industry, 'health');
  assert.equal(pharmacy.products[0], 'meds');
  assert.equal(pharmacy.recommended_pitch, industries.find((entry) => entry.id === 'health').pitch);
  assert.equal(pharmacy.lead_tier, 'A');
  const education = score(sampleLead({ name: 'Bright Future School', category: 'School', review_count: 0 }));
  assert.equal(education.business_type, 'Education / Schools');
  assert.equal(education.industry, 'education');
  const competitor = score(sampleLead({ name: 'Acme Software House', category: 'Software Company' }));
  assert.equal(competitor.lead_score, 25);
  assert.equal(competitor.lead_tier, 'C');
  const locality = score(sampleLead({ name: 'DHA Phase 6 Lahore', category: '', phone_e164: '', review_count: 900 }));
  assert.equal(locality.lead_score, 0);
  assert.equal(locality.excluded, true);
  const closed = score(sampleLead({ closed: 'yes' }));
  assert.equal(closed.lead_tier, 'Closed');
  assert.equal(closed.lead_score, 0);
  assert.equal(context.MTK.isMtkCodexBusiness({ name: 'Bright Future School', category: 'School' }), true);
  assert.equal(context.MTK.isMtkCodexBusiness({ name: 'Acme SEO Agency', category: 'SEO agency' }), false);
});

test('CSV gate enforces contact, freshness, tier, closed status, and DNC', () => {
  const { context } = loadSources(scripts);
  const lead = context.MTK.scoreLead(sampleLead(), industries, scoring, new Date('2026-12-13T00:00:00Z'));
  assert.equal(context.MTK.eligibleForExport(lead), true);
  assert.equal(context.MTK.eligibleForExport({ ...lead, freshness: 'stale' }), false);
  assert.equal(context.MTK.eligibleForExport({ ...lead, phone_e164: '', email: '', email_list: [] }), false);
  assert.equal(context.MTK.eligibleForExport({ ...lead, closed: 'yes' }), false);
  assert.equal(context.MTK.eligibleForExport(lead, ['+92 300 1234567']), false);
  assert.equal(context.MTK.eligibleForExport(lead, ['al noor pharmacy']), false);
  assert.equal(context.MTK.eligibleForExport({ ...lead, lead_tier: 'C' }), false);
});

test('CSV header matches the CRM contract exactly and escapes values', () => {
  const { context } = loadSources(scripts);
  const expected = ['lead_id','icp','name','business_type','category','area','area_section','area_cluster','area_tier','address','city','region','country','lat','lon','phone','phone_e164','whatsapp_link','email','website','instagram_url','facebook_url','services','has_website','has_online_booking','booking_provider','uses_blusha','uses_competitor','description_short','review_quotes','google_rating','google_review_count','five_star_review_count','latest_review_date','review_activity','growth_score','growth_level','lead_score','lead_tier','priority','recommended_pitch','place_id','google_maps_url','source_link','first_seen','last_seen','enrichment_status','last_contacted','next_followup'];
  assert.deepEqual(JSON.parse(JSON.stringify(context.MTK.CSV_HEADERS)), expected);
  const csv = context.MTK.toCsv([sampleLead({ name: 'Al "Noor", Pharmacy', services: ['POS', 'Expiry'], email: 'hello@example.com' })], { industries, scoringConfig: scoring });
  // UTF-8 BOM for Excel/Sheets, then a fully quoted header row.
  assert.equal(csv.charCodeAt(0), 0xFEFF, 'CSV starts with a UTF-8 BOM');
  const headerCells = csv.split('\r\n')[0].replace(/^\uFEFF/, '').split(',').map((cell) => cell.replace(/^"|"$/g, '').replace(/""/g, '"'));
  assert.deepEqual(JSON.parse(JSON.stringify(headerCells)), expected);
  assert.match(csv, /"MTK Meds pharmacy OS: counter POS, batch & expiry/);
  assert.match(csv, /"Al ""Noor"", Pharmacy"/);
  // Formula guard: = or @ cells get a leading apostrophe; + phones stay machine-readable.
  const hostile = context.MTK.toCsv([sampleLead({ name: '=SUM(A1:A9)', description_short: '@import("evil")' })], { industries, scoringConfig: scoring });
  assert.match(hostile, /"'=SUM\(A1:A9\)"/);
  assert.match(hostile, /"'@import\(""evil""\)"/);
  assert.match(hostile, /"\+923001234567"/, 'E.164 phone is quoted but never apostrophe-escaped');
});

test('offscreen downloads accept only collector filenames and use the fake Chrome download API', async () => {
  const fake = require('./harness').createChrome();
  const { chrome } = loadSources(['lib/normalize.js', 'lib/parse-website.js', 'offscreen.js'], {
    fake,
    globals: { setTimeout(callback, delay) { return delay === 60_000 ? 1 : global.setTimeout(callback, delay); } }
  });
  const valid = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'DOWNLOAD_FILE', filename: 'mtk-collector/test.json', mimeType: 'application/json', content: '{"schema_version":1}' });
  assert.equal(valid.ok, true);
  assert.equal(fake.state.downloads[0].filename, 'mtk-collector/test.json');
  const invalid = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'DOWNLOAD_FILE', filename: '../outside.json', content: 'no' });
  assert.equal(invalid.ok, false);
  assert.equal(fake.state.downloads.length, 1);
});

test('backup validation and IndexedDB restore preserve lead counts', async () => {
  const allScripts = [...scripts, 'lib/store.js'];
  const { context } = loadSources(allScripts, { globals: { indexedDB: createIndexedDB() } });
  await context.MTK.Store.saveLead(sampleLead());
  await context.MTK.Store.saveJob({ job_key: 'pharmacy|lahore|PK', keyword: 'pharmacy', city: 'Lahore', cc: 'PK', status: 'done' });
  await context.MTK.Store.saveCheckpoint('pharmacy|lahore|PK', { page: 3, index: 15 });
  await context.MTK.Store.markSeen('pharmacy-1');
  await context.MTK.Store.addEvent({ type: 'test' });
  const backup = context.MTK.createBackup({
    leads: await context.MTK.Store.getAll('leads'), jobs: await context.MTK.Store.getAll('jobs'),
    checkpoints: await context.MTK.Store.getAll('checkpoints'), events: await context.MTK.Store.getAll('events'),
    seen: await context.MTK.Store.getAll('seen'), settings: { doNotContact: [] }, guard: {}, stats: {}
  });
  assert.equal(context.MTK.parseBackup(JSON.stringify(backup)).leads.length, 1);
  await context.MTK.Store.clearAll();
  assert.equal((await context.MTK.Store.getAll('leads')).length, 0);
  for (const lead of backup.leads) await context.MTK.Store.restoreRecord('leads', lead);
  for (const job of backup.jobs) await context.MTK.Store.restoreRecord('jobs', job);
  for (const checkpoint of backup.checkpoints) await context.MTK.Store.restoreRecord('checkpoints', checkpoint);
  for (const event of backup.events) await context.MTK.Store.restoreRecord('events', event);
  for (const entry of backup.seen) await context.MTK.Store.restoreRecord('seen', entry);
  assert.equal((await context.MTK.Store.getAll('leads')).length, 1);
  assert.equal((await context.MTK.Store.getAll('jobs')).length, 1);
  assert.equal((await context.MTK.Store.getAll('checkpoints')).length, 1);
  assert.throws(() => context.MTK.parseBackup({ schema_version: 7, leads: [], jobs: [] }), /Invalid MTK Collector backup/);
});
