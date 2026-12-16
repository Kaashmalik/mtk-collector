'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createChrome, loadSources } = require('./harness');
const { createIndexedDB } = require('./fake-indexeddb');
const source = { id: 'reviewed', label: 'Synthetic permitted list', owner: 'Fixture owner',
  method: 'manual_file_import', scope: { domains: ['trade.example'], paths: ['/members'] },
  license: { reference: 'Fixture license', conditions: 'Attribution required' },
  approved_fields: ['name', 'phone', 'website', 'city', 'email'], default_cc: 'PK',
  purpose: 'Organisational prospect research', approver: 'Fixture approver',
  approved_at: '2026-01-01', review_due: '2099-01-01', status: 'approved',
  retention: 'Review after 30 days', limits: { max_rows_per_import: 100 } };
const csv = 'Business Name,Phone,Website,Email\n"Doe, Pharmacy",03001112223,https://doe.example,a@doe.example\n,03009998887,,\nBad Email,,,bad\nExisting,03003334445,,';
const scripts = ['shared.js', 'lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js',
  'lib/parse-card.js', 'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/compliance.js',
  'lib/parse-list.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js',
  'lib/store.js', 'lib/sync.js', 'background.js'];
function setup() {
  const fake = createChrome();
  const indexedDB = createIndexedDB();
  const registry = { schema_version: 1, sources: [structuredClone(source)] };
  const { context } = loadSources(scripts, { fake, globals: { indexedDB,
    fetch: async () => ({ json: async () => registry }) } });
  return { fake, registry, indexedDB, context, send: (message) => fake.chrome.runtime.sendMessage(message) };
}
test('P7: no list ships approved; invalid, expired and prohibited source approvals fail closed', () => {
  const { context: { MTK } } = setup();
  assert.equal(JSON.parse(fs.readFileSync(path.join(__dirname, '../config/sources.json'))).sources.length, 0);
  assert.equal(MTK.listSourceStatus(source), 'approved');
  for (const patch of [{ review_due: '2000-01-01' }, { review_due: '' }, { approver: '' },
    { approved_fields: [] }, { license: {} }, { scope: { domains: ['facebook.com'] } },
    { approved_at: '2099-01-01' }]) assert.notEqual(MTK.listSourceStatus({ ...source, ...patch }), 'approved');
  assert.equal(MTK.listSourceStatus({ ...source, status: 'suspended' }), 'suspended');
});
test('P7: CSV normalization retains row errors, quotes, attribution and never invents consent', async () => {
  const { context: { MTK } } = setup();
  const preview = await MTK.buildListPreview({ source, csvText: csv,
    findDuplicate: async (row) => row.name === 'Existing' ? { lead_key: 'pid:existing' } : null });
  assert.equal(preview.ok, true);
  assert.equal(preview.rows.length, 4);
  assert.equal(preview.rows[0].name, 'Doe, Pharmacy');
  assert.equal(preview.rows[0].phone_e164, '+923001112223');
  assert.match(preview.rows[1].errors.join(), /missing_name/);
  assert.match(preview.rows[2].errors.join(), /invalid_email/);
  assert.equal(preview.rows[3].duplicate.lead_key, 'pid:existing');
  const lead = preview.rows[0].lead;
  assert.equal(lead.source_license, source.license.reference);
  assert.equal(lead.source_conditions, source.license.conditions);
  assert.equal(lead.source_retention, source.retention);
  assert.equal(lead.needs_review, true);
  assert.ok(!Object.keys(lead).some((key) => /consent|opt_in|whatsapp/.test(key)));
});
test('P7: mapping cannot smuggle unapproved fields, malformed CSV and unsafe websites are visible', async () => {
  const { context: { MTK } } = setup();
  const limited = { ...source, approved_fields: ['name'] };
  const denied = await MTK.buildListPreview({ source: limited, csvText: csv, columns: { name: 0, email: 3 } });
  assert.equal(denied.ok, false);
  assert.match(denied.reason, /mapping/);
  const preview = await MTK.buildListPreview({ source: limited, csvText: csv });
  assert.equal(preview.rows[0].lead.email, undefined);
  assert.equal((await MTK.buildListPreview({ source, csvText: 'Name\n"unterminated' })).ok, false);
  const unsafe = await MTK.buildListPreview({ source, csvText: 'Name,Website\nBusiness,javascript:alert(1)' });
  assert.match(unsafe.rows[0].errors.join(), /invalid_website/);
});
test('P7: import is opt-in; confirmation requires durable reviewed preview and remains idempotent', async () => {
  const { fake, context: { MTK }, send } = setup();
  assert.equal((await send({ type: 'PREVIEW_IMPORT', sourceId: 'reviewed', csvText: csv })).ok, false);
  await fake.chrome.storage.local.set({ settings: { sources: { listImports: true } } });
  await MTK.Store.saveLead({ lead_key: 'pid:existing', name: 'Existing', phone_e164: '+923003334445' });
  const unknown = await send({ type: 'PREVIEW_IMPORT', sourceId: 'unknown', csvText: csv });
  assert.equal(unknown.reason, 'unknown_source');
  assert.equal((await send({ type: 'CONFIRM_IMPORT', sourceId: 'reviewed', csvText: csv })).ok, false);
  const preview = await send({ type: 'PREVIEW_IMPORT', sourceId: 'reviewed', csvText: csv });
  assert.equal(preview.ok, true);
  assert.ok(preview.previewId);
  const result = await send({ type: 'CONFIRM_IMPORT', previewId: preview.previewId, skipLines: [] });
  assert.equal(result.ok, true);
  assert.equal(result.staged, 1);
  assert.equal(result.duplicates, 1, 'duplicates are skipped, never silently overwrite existing work');
  assert.equal(result.refused.length, 2);
  assert.equal((await MTK.Store.getAll('leads')).length, 2);
  assert.equal((await send({ type: 'CONFIRM_IMPORT', previewId: preview.previewId })).staged, 1,
    'replaying a consumed preview returns its durable receipt');
  assert.equal((await MTK.Store.getAll('leads')).length, 2);
  const again = await send({ type: 'PREVIEW_IMPORT', sourceId: 'reviewed', csvText: csv });
  assert.equal((await send({ type: 'CONFIRM_IMPORT', previewId: again.previewId })).staged, 0);
  assert.equal((await send({ type: 'SYNC_ALL' })).queued, 1, 'only the existing non-staged row can bulk sync');
});
test('P7: expiry, source edits and kill switch are rechecked at confirm; user exclusions survive', async () => {
  const { fake, registry, context: { MTK }, send } = setup();
  await fake.chrome.storage.local.set({ settings: { sources: { listImports: true } } });
  const preview = await send({ type: 'PREVIEW_IMPORT', sourceId: 'reviewed', csvText: 'Name\nBusiness' });
  registry.sources[0].license.reference = 'Changed license';
  assert.equal((await send({ type: 'CONFIRM_IMPORT', previewId: preview.previewId })).ok, false);
  registry.sources[0].license.reference = source.license.reference;
  const excluded = await send({ type: 'CONFIRM_IMPORT', previewId: preview.previewId, skipLines: [2] });
  assert.equal(excluded.staged, 0);
  assert.equal((await MTK.Store.getAll('leads')).length, 0);
  await fake.chrome.storage.local.set({ settings: {} });
  assert.equal((await send({ type: 'CONFIRM_IMPORT', previewId: preview.previewId })).ok, false);
});
test('P7 integration: an import transaction abort rolls back rows and receipt; retry is safe', async () => {
  const { fake, indexedDB, context: { MTK }, send } = setup();
  await fake.chrome.storage.local.set({ settings: { sources: { listImports: true } } });
  const preview = await send({ type: 'PREVIEW_IMPORT', sourceId: 'reviewed', csvText: 'Name\nBusiness' });
  indexedDB.failNextCommit(new Error('QuotaExceededError'), 'leads');
  assert.equal((await send({ type: 'CONFIRM_IMPORT', previewId: preview.previewId })).ok, false);
  assert.equal((await MTK.Store.getAll('leads')).length, 0);
  assert.equal((await MTK.Store.getExecution(`import:${preview.previewId}`)).result, undefined);
  assert.equal((await send({ type: 'CONFIRM_IMPORT', previewId: preview.previewId })).staged, 1);
});
