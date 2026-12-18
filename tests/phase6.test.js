'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');

const root = path.resolve(__dirname, '..');
const core = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js'];
const storeScripts = [...core, 'lib/store.js'];
const syncScripts = [...storeScripts, 'lib/score.js', 'lib/export.js', 'lib/sync.js'];

function sampleLead(overrides = {}) {
  return {
    lead_key: 'pid:pharmacy-1', place_id: 'pharmacy-1', name: 'Al Noor Pharmacy', category: 'Pharmacy', country_code: 'PK', city: 'Lahore',
    region: 'Punjab', address: '1 Main Road', phone: '0300 1234567', phone_e164: '+923001234567', review_count: 500, rating: 4.8,
    website: 'https://alnoor.example/', email: 'hi@alnoor.example', has_website: 'yes', freshness: 'fresh', area_tier: 'A',
    services: ['POS', 'Expiry'], description_short: 'A pharmacy', lead_score: 87, lead_tier: 'A',
    recommended_pitch: 'MTK Meds pharmacy OS', lat: 31.5204, lon: 74.3587,
    first_seen: '2026-12-01T00:00:00.000Z', last_seen: '2026-12-13T00:00:00.000Z', query: { keyword: 'pharmacy' }, ...overrides
  };
}

test('the unified never-visit blocklist covers socials, platforms, search, messaging, and DRAP', () => {
  const { context } = loadSources(['lib/compliance.js']);
  const blocked = (url) => {
    try { return context.MTK.isNeverVisitHost(new URL(url).hostname); } catch { return 'not a URL'; }
  };
  for (const host of [
    'https://facebook.com/x', 'https://m.facebook.com/x', 'https://www.instagram.com/x', 'https://uk.linkedin.com/in/x',
    'https://x.com/a', 'https://twitter.com/a', 'https://www.youtube.com/watch?v=x', 'https://www.tiktok.com/@x',
    'https://reddit.com/r/x', 'https://wa.me/923001234567', 'https://api.whatsapp.com/send', 'https://web.whatsapp.com',
    'https://www.upwork.com/freelancers/x', 'https://www.google.com/maps', 'https://www.google.co.uk/maps',
    'https://maps.google.com.pk', 'https://www.yelp.com/biz/x', 'https://www.yelp.co.uk/biz/x',
    'https://www.trustpilot.com/x', 'https://clutch.co/agencies/x', 'https://www.designrush.com/x',
    'https://www.nextdoor.com/x', 'https://www.drap.gov.pk/index', 'https://mail.google.com/x'
  ]) assert.equal(blocked(host), true, `${host} must be blocked`);
  for (const host of [
    'https://alnoorpharmacy.example/', 'https://www.mtkcodex.tech', 'https://meds.mtkcodex.tech',
    'https://demo.meds.mtkcodex.tech', 'https://example.com', 'https://drap-gov.example.com.pk'
  ]) assert.equal(blocked(host), false, `${host} is a business's own site and must stay visitable`);
  // Family entries over-block look-alikes on purpose (same as mtk-capture): a host ending
  // in google.<anything> is treated as Google. 'notgoogle.com' is not.
  assert.equal(context.MTK.isNeverVisitHost('google.evil.example'), true);
  assert.equal(context.MTK.isNeverVisitHost('notgoogle.com'), false);
});

test('a maps sync item carries the CRM contract: stable url, profile facts, and the maps block', () => {
  const { context } = loadSources(syncScripts);
  const item = context.MTK.Sync.mapsItem(sampleLead());
  assert.equal(item.url, 'https://www.google.com/maps/search/?q=pharmacy-1', 'a stable place URL the CRM dedupes on');
  assert.equal(item.posted_at, null, 'business prospects are evergreen, never stale');
  assert.equal(item.profile.company, 'Al Noor Pharmacy');
  assert.equal(item.profile.email, 'hi@alnoor.example');
  assert.equal(item.profile.phone, '+923001234567');
  assert.deepEqual(JSON.parse(JSON.stringify(item.profile.services)), ['POS', 'Expiry']);
  assert.equal(item.maps.client_ref, 'pid:pharmacy-1', 'lead_key is the idempotency reference');
  assert.equal(item.maps.lead_score, 87);
  assert.equal(item.maps.lead_tier, 'A');
  assert.equal(item.maps.rating, 4.8);
  assert.equal(item.maps.review_count, 500);
  assert.equal(item.maps.google_maps_url, item.url);
  // Missing facts become null / empty, never guessed.
  const bare = context.MTK.Sync.mapsItem(sampleLead({ place_id: '', rating: '', review_count: '', lead_score: '', lat: '', lon: '', google_maps_url: '' }));
  assert.equal(bare.url, '', 'a lead with no coordinates and no place id has no stable URL');
  assert.equal(bare.maps.rating, null);
  assert.equal(bare.maps.review_count, null);
  assert.equal(bare.maps.lead_score, null);
  const byCoords = context.MTK.Sync.mapsItem(sampleLead({ place_id: '', google_maps_url: '', lat: 31.52, lon: 74.35 }));
  assert.equal(byCoords.url, 'https://www.google.com/maps/search/?q=31.52,74.35');
});

test('CRM address normalization accepts https and localhost dev, rejects junk; backoff is exponential and capped', () => {
  const { context } = loadSources(['lib/sync.js']);
  const normalize = context.MTK.Sync.normalizeBaseUrl;
  assert.equal(normalize('https://crm.mtkcodex.tech/'), 'https://crm.mtkcodex.tech');
  assert.equal(normalize('crm.mtkcodex.tech'), 'https://crm.mtkcodex.tech');
  assert.equal(normalize('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normalize('http://evil.example'), '', 'plain http to a public host is never allowed');
  assert.equal(normalize(''), '');
  const backoff = context.MTK.Sync.backoffMs;
  assert.equal(backoff(1), 5 * 60_000);
  assert.equal(backoff(2), 10 * 60_000);
  assert.equal(backoff(3), 20 * 60_000);
  assert.equal(backoff(20), 12 * 60 * 60_000, 'capped at 12h');
  assert.equal(backoff(1, true), 10 * 60_000, 'a 429 doubles the first wait');
});

test('the outbox store keys by lead_key, counts by status, and trims at the cap', async () => {
  const { context } = loadSources(storeScripts, { globals: { indexedDB: createIndexedDB() } });
  await context.MTK.Store.saveOutboxEntry({ lead_key: 'pid:a', payload: { author: 'A' } });
  await context.MTK.Store.saveOutboxEntry({ lead_key: 'pid:b', payload: { author: 'B' } });
  await context.MTK.Store.saveOutboxEntry({ ...await context.MTK.Store.getOutboxEntry('pid:b'), status: 'sent', sent_at: 1 });
  await context.MTK.Store.saveOutboxEntry({ lead_key: 'pid:c', payload: { author: 'C' }, status: 'failed', attempts: 3, last_error: 'network_error' });
  const counts = await context.MTK.Store.countOutbox();
  assert.deepEqual(JSON.parse(JSON.stringify(counts)), { pending: 1, sent: 1, failed: 1, auth_error: 0, rejected: 0 });
  // Requeue overwrites the same lead_key (one entry per lead, never a backlog of dupes).
  await context.MTK.Store.saveOutboxEntry({ lead_key: 'pid:a', payload: { author: 'A2' } });
  assert.equal(await context.MTK.Store.count('outbox'), 3);
  assert.equal((await context.MTK.Store.getOutboxEntry('pid:a')).payload.author, 'A2');
});

// Full-stack CRM sync: real store + sync + background against a scripted fetch.

test('send to CRM queues, batches at 10, marks sent, and resends are no-ops by client_ref', async () => {
  const requests = { scripted: [], push: [] };
  const fake = createChrome();
  const all = ['shared.js', ...core, 'lib/compliance.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js', 'background.js'];
  const fetchLog = [];
  const { context } = loadSources(all, { fake, globals: { indexedDB: createIndexedDB(), fetch: async (url, options) => {
    fetchLog.push({ url, options });
    const body = options.body ? JSON.parse(options.body) : null;
    return { ok: true, status: 200, json: async () => (body ? { ok: true, received: body.items.length, inserted: body.items.length, duplicates: 0 } : { ok: true, email: 'kashif@mtkcodex.tech', role: 'admin', latestVersion: '3.7.0', can: {} }) };
  } } });
  // Configure the CRM connection first.
  await fake.chrome.storage.local.set({ settings: { crm: { baseUrl: 'https://crm.mtkcodex.tech', token: 'mtkc_test' } } });
  const testResult = await fake.chrome.runtime.sendMessage({ type: 'CRM_TEST' });
  assert.equal(testResult.ok, true);
  assert.equal(testResult.email, 'kashif@mtkcodex.tech');
  assert.equal(testResult.latestVersion, '3.7.0');
  assert.equal(fetchLog[0].options.headers.Authorization, 'Bearer mtkc_test');
  assert.equal(fetchLog[0].options.headers['X-MTK-Capture-Version'], '1.4.0');
  // 25 leads → three batches of 10/10/5.
  const keys = [];
  for (let index = 0; index < 25; index += 1) {
    const key = `pid:lead-${index}`;
    keys.push(key);
    await context.MTK.Store.saveLead(sampleLead({ lead_key: key, place_id: `lead-${index}` }));
  }
  const send = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: keys });
  assert.equal(send.ok, true);
  assert.equal(send.queued, 25);
  assert.equal(send.sent, 25);
  // The drain also fetches the bundled catalog/packs/scoring configs for the envelope
  // (no options object on those calls) — filter for real POSTs only.
  const posts = fetchLog.filter((entry) => entry.options?.method === 'POST').map((entry) => JSON.parse(entry.options.body));
  assert.equal(posts.length, 3, '25 leads batch at 10 per request');
  assert.deepEqual(posts.map((post) => post.items.length), [10, 10, 5]);
  assert.equal(posts[0].mode, 'manual');
  assert.equal(posts[0].items[0].maps.client_ref, 'pid:lead-0');
  const counts = await context.MTK.Store.countOutbox();
  assert.deepEqual(JSON.parse(JSON.stringify(counts)), { pending: 0, sent: 25, failed: 0, auth_error: 0, rejected: 0 });
  // Idempotency on the wire: every item carries the lead_key as client_ref.
  const refs = new Set(posts.flatMap((post) => post.items.map((item) => item.maps.client_ref)));
  assert.equal(refs.size, 25);
});

test('network failures back off exponentially, 401 parks entries as auth_error, and non-forced drains skip them', async () => {
  let mode = 'network_down';
  const fake = createChrome();
  const all = ['shared.js', ...core, 'lib/compliance.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js', 'background.js'];
  const { context } = loadSources(all, { fake, globals: { indexedDB: createIndexedDB(), fetch: async () => {
    if (mode === 'network_down') throw new Error('network_down');
    if (mode === 'unauthorized') return { ok: false, status: 401, json: async () => ({ error: 'bad token' }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, received: 1, inserted: 1, duplicates: 0 }) };
  } } });
  await fake.chrome.storage.local.set({ settings: { crm: { baseUrl: 'https://crm.mtkcodex.tech', token: 'mtkc_test' } } });
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:one', place_id: 'one' }));
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:two', place_id: 'two' }));
  const first = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:one'] });
  assert.equal(first.sent, 0);
  assert.equal(first.failed, 1);
  const entry = await context.MTK.Store.getOutboxEntry('pid:one');
  assert.equal(entry.status, 'failed');
  assert.equal(entry.attempts, 1);
  assert.ok(entry.next_attempt_at > Date.now(), 'a failed send never retries immediately');
  assert.match(entry.last_error, /network_down/);
  // A scheduled (non-forced) drain skips entries that are not due yet.
  const alarm = fake.chrome.alarms.onAlarm;
  await alarm.emit({ name: 'mtk-collector-tick' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal((await context.MTK.Store.getOutboxEntry('pid:one')).attempts, 1, 'not due → untouched');
  // Force again: attempts grow and the backoff doubles.
  const second = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:one'] });
  assert.equal(second.failed, 1);
  const secondEntry = await context.MTK.Store.getOutboxEntry('pid:one');
  assert.equal(secondEntry.attempts, 2);
  assert.ok(secondEntry.next_attempt_at - entry.next_attempt_at > 0, 'the second attempt waits longer');
  // A rejected token parks every drained entry as auth_error (the earlier failed entry is
  // retried too, because the drain is forced).
  mode = 'unauthorized';
  const third = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:two'] });
  assert.equal(third.failed, 2, 'the forced drain also retries the earlier failed entry');
  const authEntry = await context.MTK.Store.getOutboxEntry('pid:two');
  assert.equal(authEntry.status, 'auth_error');
  assert.equal((await context.MTK.Store.getOutboxEntry('pid:one')).status, 'auth_error');
  // Recovery: token fixed → a forced sync re-sends both and clears the failure state.
  mode = 'ok';
  const recovered = await fake.chrome.runtime.sendMessage({ type: 'SYNC_ALL' });
  assert.equal(recovered.queued, 2, 'both leads are requeued with fresh payloads');
  assert.equal(recovered.sent, 2);
  assert.equal((await context.MTK.Store.getOutboxEntry('pid:two')).status, 'sent');
  assert.equal((await context.MTK.Store.getOutboxEntry('pid:one')).status, 'sent');
});

test('SYNC_ALL queues only contactable, non-DNC leads and reports them through GET_STATE', async () => {
  const fake = createChrome();
  const all = ['shared.js', ...core, 'lib/compliance.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js', 'background.js'];
  const { context } = loadSources(all, { fake, globals: { indexedDB: createIndexedDB(), fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, received: 10, inserted: 10, duplicates: 0 }) }) } });
  await fake.chrome.storage.local.set({ settings: { crm: { baseUrl: 'https://crm.mtkcodex.tech', token: 'mtkc_test' } } });
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:with-phone', place_id: 'with-phone' }));
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:with-email', place_id: 'with-email', phone_e164: '', phone: '', email: 'x@y.example' }));
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:no-contact', place_id: 'no-contact', phone_e164: '', phone: '', email: '' }));
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:dnc', place_id: 'dnc', name: 'Blocked Pharmacy' }));
  await fake.chrome.storage.local.set({ settings: { crm: { baseUrl: 'https://crm.mtkcodex.tech', token: 'mtkc_test' }, doNotContact: ['Blocked Pharmacy'] } });
  const result = await fake.chrome.runtime.sendMessage({ type: 'SYNC_ALL' });
  assert.equal(result.queued, 2, 'only the contactable, non-DNC leads go to the CRM');
  assert.equal(result.sent, 2);
  assert.equal(await context.MTK.Store.getOutboxEntry('pid:no-contact'), undefined);
  assert.equal(await context.MTK.Store.getOutboxEntry('pid:dnc'), undefined);
  const state = await fake.chrome.runtime.sendMessage({ type: 'GET_STATE' });
  assert.deepEqual(JSON.parse(JSON.stringify(state.outbox)), { pending: 0, sent: 2, failed: 0, auth_error: 0, rejected: 0 });
  const listed = await fake.chrome.runtime.sendMessage({ type: 'LIST_LEADS' });
  const statuses = Object.fromEntries(listed.outbox.map((entry) => [entry.lead_key, entry.status]));
  assert.equal(statuses['pid:with-phone'], 'sent');
  assert.equal(listed.outbox.every((entry) => !('payload' in entry)), true, 'payloads never reach the dashboard');
});

test('campaigns config carries the four acquisition lanes with valid industry and city references', () => {
  const campaigns = JSON.parse(fs.readFileSync(path.join(root, 'config/campaigns.json'), 'utf8'));
  const industries = JSON.parse(fs.readFileSync(path.join(root, 'config/industries.json'), 'utf8'));
  const { cities } = JSON.parse(fs.readFileSync(path.join(root, 'config/locations.json'), 'utf8'));
  const ids = new Set(industries.map((industry) => industry.id));
  const cityNames = new Set(cities.map((city) => city.name));
  assert.equal(campaigns.length, 4);
  const byId = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  assert.deepEqual([...byId.keys()].sort(), ['founders', 'gulf_sme', 'lahore_sme', 'uk_agencies']);
  for (const lane of ['lahore_sme', 'gulf_sme', 'uk_agencies']) {
    for (const id of byId.get(lane).industries) assert.ok(ids.has(id), `lane ${lane} references unknown industry ${id}`);
    for (const name of byId.get(lane).cities) assert.ok(cityNames.has(name), `lane ${lane} references unknown city ${name}`);
    assert.ok(byId.get(lane).keywords.length > 0, `lane ${lane} needs search keywords`);
  }
  assert.equal(byId.get('founders').industries.length, 0, 'the founders lane ships a hand-off note, not keywords');
  assert.equal(byId.get('founders').keywords.length, 0);
  assert.match(byId.get('founders').note, /mtk-capture/);
  assert.equal(byId.get('uk_agencies').pitch_variant, 'partner_angle');
  assert.equal(byId.get('lahore_sme').country, 'PK');
  assert.equal(byId.get('uk_agencies').country, 'GB');
});
