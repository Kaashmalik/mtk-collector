'use strict';

// 1.3.0 one-field start: "dentists in Lahore" → Maps jobs (+ related searches).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadSources } = require('./harness');

const { context: { MTK } } = loadSources(['lib/normalize.js', 'lib/queue.js']);
const config = (file) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', file), 'utf8'));
const { cities, countries } = config('locations.json');

test('the quick query understands "X in City", commas, and a trailing known city', () => {
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(MTK.parseQuickQuery('dentists in lahore', cities)).cityName, 'Lahore');
  assert.equal(MTK.parseQuickQuery('dentists in lahore', cities).keyword, 'dentists');
  assert.equal(MTK.parseQuickQuery('dentists in lahore', cities).city.country, 'PK');
  assert.equal(MTK.parseQuickQuery('salons, Abu Dhabi', cities).city.id, 'abudhabi');
  assert.equal(MTK.parseQuickQuery('plumbers near New York', cities).city.id, 'newyork');
  const trailing = MTK.parseQuickQuery('car repair Abu Dhabi', cities);
  assert.equal(trailing.keyword, 'car repair');
  assert.equal(trailing.city.id, 'abudhabi');
  const unknown = MTK.parseQuickQuery('bakeries in Sialkot', cities);
  assert.equal(unknown.city, null);
  assert.equal(unknown.cityName, 'Sialkot', 'an unknown place is kept as typed');
  assert.equal(MTK.parseQuickQuery('bakeries', cities).cityName, '');
  assert.equal(MTK.parseQuickQuery('', cities).keyword, '');
});

test('related searches come from the reviewed pack that lists the keyword', () => {
  const { packs } = config('packs.json');
  const related = [...MTK.relatedKeywords('pharmacy', packs)];
  assert.ok(related.includes('medical store'));
  assert.ok(!related.includes('pharmacy'), 'the typed keyword is not repeated');
  assert.ok([...MTK.relatedKeywords('pharmacies', packs)].includes('medical store'), 'plurals match');
  assert.deepEqual([...MTK.relatedKeywords('unicorn groomer', packs)], []);
  assert.ok(MTK.relatedKeywords('pharmacy', packs, 1).length <= 1);
});

test('quick jobs dedupe terms, clamp the size and add organic search only when enabled', () => {
  const base = { keyword: 'Pharmacy', city: 'Lahore', cc: 'PK' };
  const jobs = MTK.quickJobs(base, { related: ['medical store', 'pharmacy'], target: 999 });
  assert.deepEqual([...jobs.map((job) => job.keyword)], ['Pharmacy', 'medical store']);
  assert.ok(jobs.every((job) => job.target === 300 && job.source === 'maps'));
  const withSearch = MTK.quickJobs(base, { organic: true });
  assert.equal(withSearch.at(-1).source, 'google_search');
  assert.equal(MTK.quickJobs({ keyword: '', city: 'Lahore', cc: 'PK' }).length, 0);
});

test('the collection country comes from the browser timezone', () => {
  assert.equal(MTK.countryFromTimezone('Asia/Karachi', countries), 'PK');
  assert.equal(MTK.countryFromTimezone('Mars/Base', countries), '');
});

test('several business types × several cities become one search each, deduped and capped', () => {
  const places = [{ name: 'Lahore', cc: 'PK', region: 'Punjab' }, { name: 'Sialkot', cc: 'PK' }];
  const { jobs, dropped } = MTK.planJobs(['dairy', 'pharmacy', 'Dairy'], places, { target: 30 });
  assert.equal(jobs.length, 4, '2 types × 2 cities; the repeated "Dairy" is dropped');
  assert.deepEqual([...new Set(jobs.map((job) => job.city))], ['Lahore', 'Sialkot']);
  assert.equal(jobs[0].region, 'Punjab');
  assert.equal(dropped, 0);
  const withRelated = MTK.planJobs(['pharmacy'], places.slice(0, 1), { relatedFor: () => ['medical store'] });
  assert.deepEqual([...withRelated.jobs.map((job) => job.keyword)], ['pharmacy', 'medical store']);
  const capped = MTK.planJobs(['a', 'b', 'c', 'd', 'e'], places, { max: 6 });
  assert.equal(capped.jobs.length, 6);
  assert.equal(capped.dropped, 4);
  assert.equal(MTK.planJobs([], places).jobs.length, 0);
});

test('a lane fills its business types and known cities; the founders lane is a note only', () => {
  const lanes = config('campaigns.json');
  const gulf = MTK.laneDraft(lanes.find((lane) => lane.id === 'gulf_sme'), cities);
  assert.equal(gulf.collectible, true);
  assert.deepEqual([...gulf.places.map((place) => place.cc)].sort(), ['AE', 'AE', 'SA', 'SA']);
  assert.ok(gulf.keywords.includes('dental clinic'));
  const founders = MTK.laneDraft(lanes.find((lane) => lane.id === 'founders'), cities);
  assert.equal(founders.collectible, false);
  assert.match(founders.note, /mtk-capture/);
  const unknown = MTK.laneDraft({ keywords: ['x'], cities: ['Atlantis', 'Lahore', 'Lahore'] }, cities);
  assert.deepEqual([...unknown.places.map((place) => place.name)], ['Lahore'], 'unknown cities are dropped, repeats merged');
  assert.equal(MTK.laneDraft(null, cities).collectible, false);
});

test('email-first countries ask for website emails; WhatsApp-first ones do not', () => {
  assert.equal(MTK.needsWebsiteEmails([{ name: 'London', cc: 'GB' }], countries), true);
  assert.equal(MTK.needsWebsiteEmails([{ name: 'Toronto', cc: 'ca' }], countries), true);
  assert.equal(MTK.needsWebsiteEmails([{ name: 'Lahore', cc: 'PK' }, { name: 'Dubai', cc: 'AE' }], countries), false);
  assert.equal(MTK.needsWebsiteEmails([], countries), false);
});

test('typed business types split on commas, semicolons and new lines', () => {
  assert.deepEqual([...MTK.splitKeywords(' dentist, dental clinic ;orthodontist\n\n ')], ['dentist', 'dental clinic', 'orthodontist']);
  assert.deepEqual([...MTK.splitKeywords('')], []);
});
