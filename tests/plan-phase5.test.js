'use strict';

// Phase 5 of docs/2026-12-16-MTKCODEX-LEAD-ENGINE-PLAN.md (§9): CRM fidelity.
// Additive versioned sync envelope, per-item delivery receipts with an old-server
// fallback, terminal rejections routed to human review instead of retry, honest
// per-item sync counts, and server-directed cooldowns that manual retries cannot
// bypass. The CRM-side schema/board work stays pending in mtkcodex.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');

const root = path.resolve(__dirname, '..');
const core = ['lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js'];
const allScripts = ['shared.js', ...core, 'lib/compliance.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js', 'background.js'];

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

const configs = {};
for (const name of ['catalog.json', 'packs.json', 'scoring.json', 'industries.json', 'locations.json', 'campaigns.json']) {
  configs[name] = JSON.parse(fs.readFileSync(path.join(root, `config/${name}`), 'utf8'));
}

// A scripted CRM: captures POST bodies, serves the extension's bundled configs, and
// lets each test pick the reply per request (by post index).
function makeCrm(script) {
  const posts = [];
  const fetchFn = async (url, options = {}) => {
    const text = String(url);
    if (text.includes('config/')) {
      const file = text.split('/').pop();
      if (configs[file]) return { ok: true, status: 200, json: async () => configs[file] };
    }
    if (!options?.body) return { ok: true, status: 200, json: async () => ({ ok: true }) };
    const body = JSON.parse(options.body);
    const reply = script(body, posts.length) || {};
    posts.push({ url: text, body, headers: options.headers });
    return {
      ok: (reply.status || 200) < 400,
      status: reply.status || 200,
      headers: { get: (key) => (reply.headers || {})[key] ?? null },
      json: async () => reply.json ?? {}
    };
  };
  return { posts, fetch: fetchFn };
}

async function setup(crm) {
  const fake = createChrome();
  const { context } = loadSources(allScripts, { fake, globals: { indexedDB: createIndexedDB(), fetch: crm.fetch } });
  await fake.chrome.storage.local.set({ settings: { crm: { baseUrl: 'https://crm.example', token: 'mtkc_test' } } });
  return { fake, context };
}

test('P5: the sync request carries an additive versioned envelope and per-item revisions', async () => {
  const crm = makeCrm(() => ({ json: { ok: true, received: 1, inserted: 1, duplicates: 0 } }));
  const { fake, context } = await setup(crm);
  await context.MTK.Store.saveLead(sampleLead());
  const drained = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:pharmacy-1'] });
  assert.equal(drained.sent, 1);
  const post = crm.posts[0];
  // The old wire contract stays intact so an older CRM still stages rows.
  assert.equal(post.body.mode, 'manual');
  assert.equal(post.body.kind, 'client');
  assert.ok(Array.isArray(post.body.items));
  // The additive envelope negotiates client family, version, sources and receipts (§9.1).
  assert.equal(post.body.envelope.schema_version, 2);
  assert.equal(post.body.envelope.client_family, 'collector');
  assert.equal(post.body.envelope.client_version, '1.4.0');
  assert.equal(post.body.envelope.receipts_requested, true);
  assert.equal(post.body.envelope.sources.catalog_version, configs['catalog.json'].catalog_version);
  assert.equal(post.body.envelope.sources.packs_version, configs['packs.json'].packs_version);
  assert.equal(post.body.envelope.sources.rules_version, String(configs['scoring.json'].version));
  // Collector-side revision identity: every stored lead carries a data revision.
  const [lead] = await context.MTK.Store.getAll('leads');
  assert.equal(lead.revision, 1);
  assert.equal(post.body.items[0].maps.revision, 1, 'the item tells the CRM which revision it was built from');
  assert.equal(post.headers['X-MTK-Capture-Version'], post.body.envelope.client_version,
    'the header and the envelope report the same collector version');
});

test('P5: per-item receipts acknowledge each lead separately; HTTP 200 alone is not an acknowledgement', async () => {
  const crm = makeCrm(() => ({ json: { ok: true, receipts: [
    { client_ref: 'pid:created', outcome: 'created', revision: 41, crm_ref: 'raw_1' },
    { client_ref: 'pid:current', outcome: 'already_current', revision: 41, crm_ref: 'raw_2' },
    { client_ref: 'pid:rejected', outcome: 'rejected', reason: 'protected_field: owner-edited row', revision: 7, crm_ref: 'raw_3' },
    { client_ref: 'pid:retryable', outcome: 'retryable_failure', reason: 'temporarily_unavailable' }
    // pid:missing gets no receipt at all.
  ] } }));
  const { fake, context } = await setup(crm);
  const keys = ['pid:created', 'pid:current', 'pid:rejected', 'pid:retryable', 'pid:missing'];
  for (const key of keys) await context.MTK.Store.saveLead(sampleLead({ lead_key: key, place_id: key.slice(4) }));
  const drained = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: keys });
  assert.equal(drained.sent, 2);
  assert.equal(drained.rejected, 1);
  assert.equal(drained.receipts_mode, 'per_item');
  const created = await context.MTK.Store.getOutboxEntry('pid:created');
  assert.equal(created.status, 'sent');
  assert.equal(created.receipt_outcome, 'created');
  assert.equal(created.crm_ref, 'raw_1');
  assert.equal(created.crm_revision, 41);
  assert.equal(created.receipts_mode, 'per_item');
  const current = await context.MTK.Store.getOutboxEntry('pid:current');
  assert.equal(current.status, 'sent');
  assert.equal(current.receipt_outcome, 'already_current');
  // A rejected row keeps the reason and asks for review instead of retrying.
  const rejected = await context.MTK.Store.getOutboxEntry('pid:rejected');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.needs_review, true);
  assert.equal(rejected.attempts, 0, 'rejections never burn the retry ladder');
  assert.match(rejected.last_error, /protected_field/);
  assert.equal(rejected.crm_ref, 'raw_3');
  // Retryable failures enter the normal backoff ladder.
  const retryable = await context.MTK.Store.getOutboxEntry('pid:retryable');
  assert.equal(retryable.status, 'failed');
  assert.equal(retryable.attempts, 1);
  assert.ok(retryable.next_attempt_at > Date.now(), 'a retryable failure never retries immediately');
  assert.match(retryable.last_error, /temporarily_unavailable/);
  // A 200 without a receipt for an item acknowledges nothing.
  const missing = await context.MTK.Store.getOutboxEntry('pid:missing');
  assert.equal(missing.status, 'pending');
  // Honest per-item counts through GET_STATE — no false sync badges.
  const state = await fake.chrome.runtime.sendMessage({ type: 'GET_STATE' });
  assert.deepEqual(JSON.parse(JSON.stringify(state.outbox)), { pending: 1, sent: 2, failed: 1, auth_error: 0, rejected: 1 });
  // A forced manual sync retries only the retryable rows — never the rejected one.
  await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: [] });
  assert.deepEqual(crm.posts[1].body.items.map((item) => item.maps.client_ref).sort(), ['pid:missing', 'pid:retryable']);
});

test('P5: stale-revision rejections keep the server revision and are never resent', async () => {
  const crm = makeCrm(() => ({ json: { ok: true, receipts: [
    { client_ref: 'pid:pharmacy-1', outcome: 'rejected', reason: 'stale_revision: the CRM holds revision 12 for this row', revision: 12, crm_ref: 'raw_9' }
  ] } }));
  const { fake, context } = await setup(crm);
  await context.MTK.Store.saveLead(sampleLead());
  const first = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:pharmacy-1'] });
  assert.equal(first.rejected, 1);
  const entry = await context.MTK.Store.getOutboxEntry('pid:pharmacy-1');
  assert.equal(entry.status, 'rejected');
  assert.equal(entry.needs_review, true);
  assert.match(entry.last_error, /stale_revision/);
  assert.equal(entry.crm_revision, 12, 'the server revision is kept for the human review');
  // Even a forced manual sync does not resend a row the CRM rejected: the server
  // already holds newer data, and a resend cannot fix that.
  await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: [] });
  assert.equal(crm.posts.length, 1, 'the rejected row was not resent');
  // A rejected row is also excluded from the bulk hand-off.
  await fake.chrome.runtime.sendMessage({ type: 'SYNC_ALL' });
  assert.equal(crm.posts.length, 1, 'SYNC_ALL skips rejected rows too');
});

test('P5: an old CRM without receipts gets the batch path, and skipped rows are never claimed as saved', async () => {
  const replies = [
    { json: { ok: true, received: 2, inserted: 2, duplicates: 0 } },
    // The real CRM's shape: skipped rows are identified by URL, each with a reason.
    { json: { ok: true, received: 2, inserted: 1, duplicates: 0,
      skipped: [{ url: 'https://www.google.com/maps/search/?q=a', reason: 'Older than 30 days' }] } },
    // A shape that cannot identify the rows: nothing may be claimed as saved.
    { json: { ok: true, received: 2, inserted: 2, duplicates: 0, skipped: 1 } },
    { json: { ok: true, received: 2, inserted: 2, duplicates: 0 } }
  ];
  const crm = makeCrm((_body, index) => replies[index]);
  const { fake, context } = await setup(crm);
  const keys = ['pid:a', 'pid:b'];
  for (const key of keys) await context.MTK.Store.saveLead(sampleLead({ lead_key: key, place_id: key.slice(4) }));
  const plain = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: keys });
  assert.equal(plain.sent, 2);
  assert.equal(plain.receipts_mode, 'legacy');
  const sentEntry = await context.MTK.Store.getOutboxEntry('pid:a');
  assert.equal(sentEntry.status, 'sent');
  assert.equal(sentEntry.receipts_mode, 'legacy', 'the compatibility state is explicit, not silent');
  assert.equal(sentEntry.crm_ref, '', 'a batch acknowledgement carries no per-item CRM reference');
  // The old server skipped one row and named it: that row keeps the CRM's own reason,
  // and only the other row is acknowledged.
  const partial = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: keys });
  assert.equal(partial.sent, 1);
  assert.equal(partial.failed, 1);
  const skippedEntry = await context.MTK.Store.getOutboxEntry('pid:a');
  assert.equal(skippedEntry.status, 'failed');
  assert.match(skippedEntry.last_error, /crm_skipped: Older than 30 days/);
  assert.equal((await context.MTK.Store.getOutboxEntry('pid:b')).status, 'sent');
  // When the skipped rows cannot be identified, nothing in the batch is marked sent.
  const ambiguous = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: keys });
  assert.equal(ambiguous.sent, 0);
  assert.equal(ambiguous.failed, 2);
  const ambiguousEntry = await context.MTK.Store.getOutboxEntry('pid:a');
  assert.match(ambiguousEntry.last_error, /legacy_server_skipped_rows/);
  assert.ok(ambiguousEntry.next_attempt_at > Date.now(), 'a resend is scheduled — the client_ref upsert makes it safe');
  // Once the old server stops skipping, the same rows go out and get acknowledged.
  const recovered = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: keys });
  assert.equal(recovered.sent, 2);
  assert.equal((await context.MTK.Store.getOutboxEntry('pid:b')).status, 'sent');
});

test('P5: a server-directed Retry-After cooldown cannot be bypassed by manual retries', async () => {
  const crm = makeCrm((_body, index) => (index === 0
    ? { status: 429, headers: { 'Retry-After': '3600' }, json: { error: 'rate_limited' } }
    : { json: { ok: true, received: 1, inserted: 1, duplicates: 0 } }));
  const { fake, context } = await setup(crm);
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:cool', place_id: 'cool' }));
  await context.MTK.Store.saveLead(sampleLead({ lead_key: 'pid:new', place_id: 'new' }));
  const throttled = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:cool'] });
  assert.equal(throttled.failed, 1);
  const entry = await context.MTK.Store.getOutboxEntry('pid:cool');
  assert.equal(entry.status, 'failed');
  assert.ok(entry.server_cooldown_until > Date.now(), 'the server-directed cooldown is recorded');
  // "Sync now" is a forced drain — it may jump the routine backoff, but never a
  // cooldown the server itself directed.
  const forced = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:new'] });
  assert.equal(forced.sent, 1);
  assert.deepEqual(crm.posts[1].body.items.map((item) => item.maps.client_ref), ['pid:new'],
    'the cooling entry stays out of the forced batch');
  assert.equal((await context.MTK.Store.getOutboxEntry('pid:cool')).status, 'failed');
  // After the cooldown lapses, the row is deliverable again (idempotent upsert).
  const cooling = await context.MTK.Store.getOutboxEntry('pid:cool');
  await context.MTK.Store.saveOutboxEntry({ ...cooling, server_cooldown_until: 0 });
  const later = await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: [] });
  assert.equal(later.sent, 1);
  assert.equal((await context.MTK.Store.getOutboxEntry('pid:cool')).status, 'sent');
});

test('P5: the dashboard sees per-lead sync truth: statuses, reasons, review flags, no payloads', async () => {
  const crm = makeCrm(() => ({ json: { ok: true, receipts: [
    { client_ref: 'pid:ok', outcome: 'created', revision: 3, crm_ref: 'raw_ok' },
    { client_ref: 'pid:blocked', outcome: 'rejected', reason: 'dnc: suppressed on the CRM side', revision: 3, crm_ref: 'raw_7' }
  ] } }));
  const { fake, context } = await setup(crm);
  for (const key of ['pid:ok', 'pid:blocked']) await context.MTK.Store.saveLead(sampleLead({ lead_key: key, place_id: key.slice(4) }));
  await fake.chrome.runtime.sendMessage({ type: 'QUEUE_SYNC', leadKeys: ['pid:ok', 'pid:blocked'] });
  const listed = await fake.chrome.runtime.sendMessage({ type: 'LIST_LEADS' });
  const byKey = Object.fromEntries(listed.outbox.map((row) => [row.lead_key, row]));
  assert.equal(byKey['pid:ok'].status, 'sent');
  assert.equal(byKey['pid:ok'].crm_ref, 'raw_ok');
  assert.equal(byKey['pid:blocked'].status, 'rejected');
  assert.equal(byKey['pid:blocked'].needs_review, true);
  assert.equal(byKey['pid:blocked'].crm_ref, 'raw_7');
  assert.match(byKey['pid:blocked'].last_error, /dnc/);
  assert.ok(listed.outbox.every((row) => !('payload' in row)), 'payloads never reach the dashboard');
});
