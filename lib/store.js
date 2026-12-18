'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const DB_NAME = 'mtk-collector';
  const DB_VERSION = 7;
  const PAGE_SORTS = ['name', 'city', 'lead_score', 'lead_tier', 'review_count', 'last_seen'];
  const PAGE_FILTERS = ['search', 'country', 'city', 'tier', 'freshness', 'category', 'phone', 'website',
    'hideDnc', 'source', 'review', 'delivery', 'offering', 'purpose', 'campaign', 'ageDays'];
  function pageLead(lead) {
    const value = { ...lead };
    for (const key of PAGE_SORTS) value[`_sort_${key}`] = ['lead_score', 'review_count'].includes(key)
      ? (Number.isFinite(Number(lead[key])) ? Number(lead[key]) : -1) : String(lead[key] || '').toLowerCase();
    return value;
  }
  function pageQuery(options = {}) {
    const filters = {};
    for (const key of PAGE_FILTERS) {
      const value = options.filters?.[key];
      if (['phone', 'website', 'hideDnc', 'review'].includes(key)) {
        if (typeof value === 'boolean') filters[key] = value;
      } else if (['string', 'number'].includes(typeof value)) filters[key] = String(value).slice(0, 200);
    }
    return { filters, sort: { key: PAGE_SORTS.includes(options.sort?.key) ? options.sort.key : 'lead_score',
      dir: options.sort?.dir === 1 ? 1 : -1 } };
  }
  // The dashboard filters, shared by the paged table and "Send all matching filters" (1.4.0),
  // so what is sent is exactly what the table shows. `f` is pageQuery(...).filters.
  function leadFieldsMatch(lead, f, dnc = []) {
    if (f.search && !`${lead.name || ''} ${lead.phone || ''} ${lead.phone_e164 || ''} ${lead.address || ''} ${lead.category || ''} ${lead.city || ''}`.toLowerCase().includes(String(f.search).toLowerCase())) return false;
    for (const [filter, field] of [['country', 'country_code'], ['city', 'city'], ['tier', 'lead_tier'],
      ['freshness', 'freshness'], ['category', 'category'],
      ['purpose', 'purpose'], ['campaign', 'campaign_id']]) {
      const value = lead[field] || (filter === 'country' ? lead.country : filter === 'purpose' ? lead.source_purpose : filter === 'tier' ? '—' : '');
      if (f[filter] && value !== f[filter]) return false;
    }
    if (f.source && (lead.source_kind || 'maps') !== f.source) return false;
    if (f.offering && !(lead.offering_id === f.offering || lead.offering_fit?.some?.((fit) => fit.offering_id === f.offering))) return false;
    if (f.phone && !(lead.phone_e164 || lead.phone)) return false;
    if (f.website && !(lead.website || lead.has_website === 'yes')) return false;
    if (f.hideDnc && MTK.dncMatch?.(lead, dnc)) return false;
    if (Number(f.ageDays) > 0 && (Date.parse(lead.last_seen || '') || 0) < Date.now() - Number(f.ageDays) * 86400_000) return false;
    return true;
  }
  function deliveryMatches(lead, f, badge) {
    return (!f.delivery || (badge?.status || 'not_queued') === f.delivery) &&
      (!f.review || Boolean(lead.needs_review || badge?.needs_review || badge?.status === 'rejected'));
  }
  function leadMatches(lead, filters, dnc = [], badge = null) {
    return leadFieldsMatch(lead, filters, dnc) && deliveryMatches(lead, filters, badge);
  }
  let dbPromise;
  function open() {
    if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        const leads = db.objectStoreNames.contains('leads') ? request.transaction.objectStore('leads') : db.createObjectStore('leads', { keyPath: 'lead_key' });
        for (const field of ['place_id', 'cid', 'phone_e164', 'website_domain', 'email']) if (!leads.indexNames.contains(field)) leads.createIndex(field, field, { unique: false });
        for (const key of PAGE_SORTS) if (!leads.indexNames.contains(`page_${key}`)) leads.createIndex(`page_${key}`, [`_sort_${key}`, 'lead_key']);
        const migration = leads.openCursor();
        migration.onsuccess = () => {
          const cursor = migration.result;
          if (cursor) { cursor.update(pageLead(cursor.value)); cursor.continue(); }
        };
        if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs', { keyPath: 'job_key' });
        if (!db.objectStoreNames.contains('checkpoints')) db.createObjectStore('checkpoints', { keyPath: 'job_key' });
        if (!db.objectStoreNames.contains('events')) db.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
        if (!db.objectStoreNames.contains('seen')) db.createObjectStore('seen', { keyPath: 'place_id' });
        if (!db.objectStoreNames.contains('execution')) db.createObjectStore('execution', { keyPath: 'key' });
        // CRM sync outbox (v4): one entry per lead_key; status index feeds the poll counts.
        if (!db.objectStoreNames.contains('outbox')) {
          const outbox = db.createObjectStore('outbox', { keyPath: 'lead_key' });
          outbox.createIndex('status', 'status', { unique: false });
        }
        // Enrichment task queue and per-site result cache (v6, lead-engine Phase 3).
        if (!db.objectStoreNames.contains('tasks')) {
          const tasks = db.createObjectStore('tasks', { keyPath: 'task_id' });
          tasks.createIndex('status', 'status', { unique: false });
          tasks.createIndex('job_key', 'job_key', { unique: false });
        }
        if (!db.objectStoreNames.contains('site_cache')) db.createObjectStore('site_cache', { keyPath: 'site' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB open failed'));
    });
    return dbPromise;
  }
  async function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
    });
  }
  async function store(name, mode, action) {
    const db = await open();
    const names = Array.isArray(name) ? [...name] : [name];
    const writesLeads = mode === 'readwrite' && (names.includes('leads') || names.includes('outbox'));
    if (writesLeads && !names.includes('execution')) names.push('execution');
    const tx = db.transaction(names, mode);
    const objectStoreName = Array.isArray(name) ? name[0] : name;
    const committed = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    });
    try {
      if (writesLeads) {
        const execution = tx.objectStore('execution');
        const revision = execution.get('dashboard_revision');
        revision.onsuccess = () => execution.put({ key: 'dashboard_revision', value: Number(revision.result?.value || 0) + 1 });
      }
      // Request success is not a durability acknowledgement: the transaction can still abort.
      const [result] = await Promise.all([action(tx.objectStore(objectStoreName), tx), committed]);
      return result;
    } catch (error) {
      // An action can throw synchronously before Promise.all attaches to committed.
      void committed.catch(() => {});
      try { tx.abort(); } catch (_) { /* already completed/aborted */ }
      throw error;
    }
  }
  async function getAll(name) { return store(name, 'readonly', (objectStore) => requestResult(objectStore.getAll())); }
  async function clearAll() {
    const names = ['leads', 'jobs', 'checkpoints', 'events', 'seen', 'outbox', 'execution', 'tasks', 'site_cache'];
    await store(names, 'readwrite', (_objectStore, tx) =>
      Promise.all(names.map((name) => requestResult(tx.objectStore(name).clear()))));
  }
  async function replaceFromBackup(backup) {
    const names = ['leads', 'jobs', 'checkpoints', 'events', 'seen', 'outbox', 'execution'];
    return store(names, 'readwrite', (_objectStore, tx) => new Promise((resolve, reject) => {
      // Keep unresolved delivery intents in place: no read/copy/clear loss window.
      let undelivered = 0;
      const request = tx.objectStore('outbox').openCursor();
      request.onerror = () => reject(request.error || new Error('Outbox restore read failed'));
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          if (cursor.value.status === 'sent') cursor.delete();
          else undelivered += 1;
          cursor.continue();
          return;
        }
        const writes = [];
        // An imported backup cannot revive execution or lower today's durable budget.
        writes.push(requestResult(tx.objectStore('execution').put({ key: 'runtime', run_id: '', running: false })));
        for (const name of names.filter((entry) => !['outbox', 'execution'].includes(entry))) {
          const objectStore = tx.objectStore(name);
          writes.push(requestResult(objectStore.clear()));
          for (const row of backup[name] || []) {
            // No tab/lease from a different browser session is valid after restore.
            const value = name === 'jobs' ? { ...row, status: row.status === 'running' ? 'queued' : row.status,
              lease_owner: '', lease_expires_at: 0, active_tab_id: null } : row;
            writes.push(requestResult(objectStore.put(name === 'leads' ? pageLead(value) : value)));
          }
        }
        Promise.all(writes).then(() => resolve(undelivered), reject);
      };
    }));
  }
  async function restoreRecord(name, value) {
    return store(name, 'readwrite', (objectStore) => requestResult(objectStore.put(name === 'leads' ? pageLead(value) : value)));
  }
  async function getExecution(key) {
    return store('execution', 'readonly', (objectStore) => requestResult(objectStore.get(key)));
  }
  async function saveImportPreview(preview) {
    return store('execution', 'readwrite', async (execution) => {
      const imports = [];
      await new Promise((resolve, reject) => {
        const request = execution.openCursor();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { resolve(); return; }
          if (String(cursor.key).startsWith('import:')) imports.push(cursor.value);
          cursor.continue();
        };
      });
      const pending = imports.filter((entry) => !entry.result).sort((a, b) => b.expires_at - a.expires_at);
      const receipts = imports.filter((entry) => entry.result).sort((a, b) => b.completed_at - a.completed_at);
      const remove = [...pending.filter((entry, i) => i >= 4 || entry.expires_at < Date.now()),
        ...receipts.filter((entry, i) => i >= 100 || entry.completed_at < Date.now() - 7 * 86400_000)];
      for (const entry of remove) await requestResult(execution.delete(entry.key));
      await requestResult(execution.put(preview));
    });
  }
  async function getLeadPage(options = {}) {
    const query = pageQuery(options);
    const fingerprint = JSON.stringify({ ...query, dnc: options.dnc || [] });
    const token = options.cursor;
    if (token && (token.fingerprint !== fingerprint || !Array.isArray(token.after) || token.after.length !== 2))
      throw new Error('cursor_query_changed');
    return store(['leads', 'execution', 'outbox'], 'readonly', async (leads, tx) => {
      const revision = (await requestResult(tx.objectStore('execution').get('dashboard_revision')))?.value || 0;
      if (token && token.revision !== revision) throw new Error('cursor_stale');
      const total = await requestResult(leads.count());
      const descending = query.sort.dir === -1;
      const range = token ? (descending ? IDBKeyRange.upperBound(token.after, true) : IDBKeyRange.lowerBound(token.after, true)) : null;
      const rows = [], badges = [];
      let scanned = 0, after = null, more = false;
      const f = query.filters;
      const matches = (lead) => leadFieldsMatch(lead, f, options.dnc || []);
      await new Promise((resolve, reject) => {
        const request = leads.index(`page_${query.sort.key}`).openCursor(range, descending ? 'prev' : 'next');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { resolve(); return; }
          const lead = cursor.value;
          scanned += 1;
          const accept = async () => {
            let badge = null;
            if (matches(lead)) {
              badge = await requestResult(tx.objectStore('outbox').get(lead.lead_key));
              if (deliveryMatches(lead, f, badge)) {
                if (rows.length >= 100) { more = true; resolve(); return; }
                for (const key of Object.keys(lead)) if (key.startsWith('_sort_')) delete lead[key];
                rows.push(lead);
                if (badge) {
                  const { lead_key, status, attempts, last_error, sent_at, next_attempt_at, needs_review,
                    crm_ref, crm_revision, receipts_mode, server_cooldown_until } = badge;
                  badges.push({ lead_key, status, attempts, last_error, sent_at, next_attempt_at,
                    needs_review: needs_review || false, crm_ref: crm_ref || '', crm_revision: crm_revision ?? null,
                    receipts_mode: receipts_mode || '', server_cooldown_until: Number(server_cooldown_until || 0) });
                }
              }
            }
            after = cursor.key;
            if (scanned >= 1000) { more = true; resolve(); return; }
            cursor.continue();
          };
          void accept().catch(reject);
        };
      });
      return { ok: true, leads: rows, outbox: badges, total, scanned, revision,
        partial: more && rows.length < 100, nextCursor: more && after ? { after, fingerprint, revision } : null };
    });
  }
  // The reviewed file is durable work. Rows and receipt commit together; replay
  // after a worker restart returns the receipt rather than importing twice.
  async function confirmImport(previewId, sourceFingerprint, skipLines = []) {
    return store(['execution', 'leads'], 'readwrite', async (execution, tx) => {
      const preview = await requestResult(execution.get(`import:${previewId}`));
      if (!preview || preview.sourceFingerprint !== sourceFingerprint) return { ok: false, reason: 'preview_missing_or_source_changed' };
      if (preview.result) return preview.result;
      if (preview.expires_at < Date.now()) return { ok: false, reason: 'preview_expired' };
      const skipped = new Set(skipLines.map(Number));
      const leads = tx.objectStore('leads');
      const result = { ok: true, staged: 0, duplicates: 0, skipped_by_review: 0, refused: [] };
      for (const row of preview.rows) {
        if (row.errors.length) { result.refused.push({ line: row.line, reason: row.errors.join(', ') }); continue; }
        if (skipped.has(row.line)) { result.skipped_by_review += 1; continue; }
        const lead = row.lead;
        const matches = await Promise.all([
          requestResult(leads.get(lead.lead_key)),
          ...[['phone_e164', lead.phone_e164], ['email', lead.email], ['website_domain', MTK.domainOf(lead.website)]]
            .filter(([, value]) => value).map(([index, value]) => requestResult(leads.index(index).get(value)))
        ]);
        if (row.duplicate || matches.some(Boolean)) { result.duplicates += 1; continue; }
        await requestResult(leads.put(pageLead({ ...lead, website_domain: MTK.domainOf(lead.website) || null, revision: 1 })));
        result.staged += 1;
      }
      const counters = await requestResult(execution.get('counters'));
      const stats = counters?.stats || { leads: 0, jobs: 0 };
      stats.leads = Number(stats.leads || 0) + result.staged;
      await requestResult(execution.put({ key: 'counters', stats }));
      await requestResult(execution.put({ key: preview.key, sourceId: preview.sourceId,
        sourceFingerprint, result, completed_at: Date.now() }));
      return result;
    });
  }
  async function saveLead(lead) {
    const key = lead.lead_key || await MTK.leadKey(lead);
    // website_domain must be null (not '') when absent: empty strings are valid IndexedDB
    // keys and would put website-less leads into the domain index, breaking index counts.
    const websiteDomain = MTK.domainOf(lead.website);
    const normalized = { ...lead, website_domain: websiteDomain || null };
    return store('leads', 'readwrite', (objectStore) => new Promise((resolve, reject) => {
      const getRequest = objectStore.get(key);
      getRequest.onerror = () => reject(getRequest.error || new Error('Lead lookup failed'));
      getRequest.onsuccess = () => {
        const existing = getRequest.result;
        const now = new Date().toISOString();
        const incoming = { ...normalized, lead_key: key, first_seen: lead.first_seen || now, last_seen: lead.last_seen || now };
        // Every write creates a new immutable data revision (plan §9.3): the sync item
        // records which revision it was built from, so the CRM can detect stale payloads.
        const value = { ...(existing ? MTK.mergeLead(existing, incoming) : incoming), revision: Number(existing?.revision || 0) + 1 };
        const putRequest = objectStore.put(pageLead(value));
        putRequest.onsuccess = () => resolve(value);
        putRequest.onerror = () => reject(putRequest.error || new Error('Lead save failed'));
      };
    }));
  }
  async function saveJob(job) {
    const value = { ...job, job_key: job.job_key || MTK.jobKey(job), updated_at: Date.now() };
    await store('jobs', 'readwrite', (objectStore) => requestResult(objectStore.put(value)));
    return value;
  }
  async function saveCheckpoint(jobKey, checkpoint) {
    return store('checkpoints', 'readwrite', (objectStore) => new Promise((resolve, reject) => {
      const getRequest = objectStore.get(jobKey);
      getRequest.onerror = () => reject(getRequest.error || new Error('Checkpoint lookup failed'));
      getRequest.onsuccess = () => {
        const old = getRequest.result || { job_key: jobKey, page: 1, index: 0 };
        const monotonic = MTK.advanceCheckpoint(old, checkpoint);
        const value = { ...monotonic, job_key: jobKey, updated_at: Date.now() };
        const putRequest = objectStore.put(value);
        putRequest.onsuccess = () => resolve(value);
        putRequest.onerror = () => reject(putRequest.error || new Error('Checkpoint save failed'));
      };
    }));
  }
  async function getCheckpoint(jobKey) {
    return store('checkpoints', 'readonly', (objectStore) => requestResult(objectStore.get(jobKey)));
  }
  async function findDuplicate(lead) {
    return store('leads', 'readonly', (objectStore) => new Promise((resolve, reject) => {
      // Index-only hot path (place_id → cid → phone_e164 → website_domain): an O(log n)
      // lookup per field. The O(n) geo scan lives in MTK.findDuplicate and is used at
      // export/audit time, never during collection.
      const lookups = [['place_id', lead.place_id], ['cid', lead.cid], ['phone_e164', lead.phone_e164], ['website_domain', MTK.domainOf(lead.website)]];
      let index = 0;
      const next = () => {
        while (index < lookups.length && !lookups[index][1]) index += 1;
        if (index >= lookups.length) { resolve(null); return; }
        const [indexName, value] = lookups[index++];
        // A non-unique phone/domain index can contain several sibling branches.
        const request = objectStore.index(indexName).openCursor(value);
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { next(); return; }
          if (MTK.identityConflict(lead, cursor.value)) { cursor.continue(); return; }
          // Phone/domain hits must also be the same branch; place ID/CID hits are identity.
          if (['phone_e164', 'website_domain'].includes(indexName) && typeof MTK.sameBranch === 'function'
            && !MTK.sameBranch(lead, cursor.value)) { cursor.continue(); return; }
          resolve(cursor.value);
        };
        request.onerror = () => reject(request.error || new Error('Duplicate index lookup failed'));
      };
      next();
    }));
  }
  async function addEvent(event) {
    return store('events', 'readwrite', (objectStore) => new Promise((resolve, reject) => {
      const addRequest = objectStore.add({ at: new Date().toISOString(), ...event });
      addRequest.onerror = () => reject(addRequest.error || new Error('Event write failed'));
      addRequest.onsuccess = () => {
        // Trim with count + forward cursor only: never getAll() the whole log on each write.
        const countRequest = objectStore.count();
        countRequest.onerror = () => reject(countRequest.error || new Error('Event trim failed'));
        countRequest.onsuccess = () => {
          const excess = countRequest.result - 5000;
          if (excess <= 0) { resolve(true); return; }
          const cursorRequest = objectStore.openCursor(null, 'next');
          let deleted = 0;
          cursorRequest.onerror = () => reject(cursorRequest.error || new Error('Event trim failed'));
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor || deleted >= excess) { resolve(true); return; }
            cursor.delete();
            deleted += 1;
            cursor.continue();
          };
        };
      };
    }));
  }
  async function count(name) { return store(name, 'readonly', (objectStore) => requestResult(objectStore.count())); }
  // --- CRM sync outbox -----------------------------------------------------------------
  // One entry per lead_key: { lead_key, status: pending|sent|failed|auth_error, attempts,
  // next_attempt_at, last_error, queued_at, sent_at, payload }. Entries carry their frozen
  // payload snapshot so a lead edited after queuing never sends different data on retry.
  async function saveOutboxEntry(entry) {
    const value = { status: 'pending', attempts: 0, snapshot_id: crypto.randomUUID(), ...entry, lead_key: String(entry.lead_key || '') };
    if (!value.lead_key) throw new Error('Outbox entry needs a lead_key');
    return store('outbox', 'readwrite', (objectStore) => writeOutboxEntry(objectStore, value));
  }
  function writeOutboxEntry(objectStore, value) {
    return new Promise((resolve, reject) => {
      const putRequest = objectStore.put(value);
      putRequest.onerror = () => reject(putRequest.error || new Error('Outbox write failed'));
      putRequest.onsuccess = () => {
        // Unresolved work may exceed the cap. Only acknowledged history is disposable.
        const countRequest = objectStore.count();
        countRequest.onerror = () => reject(countRequest.error || new Error('Outbox trim failed'));
        countRequest.onsuccess = () => {
          const excess = countRequest.result - (Number(MTK.OUTBOX_CAP) || 10_000);
          if (excess <= 0) { resolve(value); return; }
          const cursorRequest = objectStore.index('status').openCursor('sent');
          let deleted = 0;
          cursorRequest.onerror = () => reject(cursorRequest.error || new Error('Outbox trim failed'));
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor || deleted >= excess) { resolve(value); return; }
            if (cursor.value.status === 'sent') {
              cursor.delete();
              deleted += 1;
            }
            cursor.continue();
          };
        };
      };
    });
  }
  async function queueOutboxEntry(leadKey, payload) {
    const key = String(leadKey || '');
    if (!key) throw new Error('Outbox entry needs a lead_key');
    return store('outbox', 'readwrite', (objectStore) => new Promise((resolve, reject) => {
      const request = objectStore.get(key);
      request.onerror = () => reject(request.error || new Error('Outbox lookup failed'));
      request.onsuccess = () => {
        const existing = request.result || {};
        // Preserve the latest backoff inside this same transaction, not via a separate read.
        // A fresh payload snapshot gets fresh acknowledgement state: the previous
        // receipt/review flags described the previous payload, not this one.
        void writeOutboxEntry(objectStore, { lead_key: key, snapshot_id: crypto.randomUUID(),
          status: 'pending', attempts: Number(existing.attempts || 0),
          next_attempt_at: Number(existing.next_attempt_at || 0), last_error: existing.last_error || '',
          queued_at: Date.now(), sent_at: 0, needs_review: false, receipt_outcome: '',
          crm_ref: '', crm_revision: null, receipts_mode: '', payload }).then(resolve, reject);
      };
    }));
  }
  async function getOutboxEntry(leadKey) {
    return store('outbox', 'readonly', (objectStore) => requestResult(objectStore.get(String(leadKey))));
  }
  async function updateOutboxIfCurrent(expected, changes) {
    return store('outbox', 'readwrite', (objectStore) => new Promise((resolve, reject) => {
      const request = objectStore.get(expected.lead_key);
      request.onerror = () => reject(request.error || new Error('Outbox lookup failed'));
      request.onsuccess = () => {
        const latest = request.result;
        // Compare and write in one transaction: timestamps alone collide under rapid requeue.
        if (!latest || latest.snapshot_id !== expected.snapshot_id || latest.status !== expected.status
          || latest.attempts !== expected.attempts
          || latest.queued_at !== expected.queued_at
          || JSON.stringify(latest.payload) !== JSON.stringify(expected.payload)) { resolve(false); return; }
        const put = objectStore.put({ ...latest, ...changes });
        put.onerror = () => reject(put.error || new Error('Outbox update failed'));
        put.onsuccess = () => resolve(true);
      };
    }));
  }
  async function countOutbox() {
    const [pending, sent, failed, auth, rejected] = await Promise.all(['pending', 'sent', 'failed', 'auth_error', 'rejected']
      .map((status) => countByKey('outbox', 'status', status)));
    // `rejected` is terminal server feedback, not a retry state: counts must show it
    // separately so no rejected row is ever badged as synced (plan §9.3).
    return { pending: pending + auth, sent, failed, auth_error: auth, rejected };
  }
  // Index counts feed the poll path: records missing the indexed field are excluded from
  // the index, so this stays O(log n) instead of loading every lead to tally fields.
  async function countIndexed(name, indexName) {
    return store(name, 'readonly', (objectStore) => requestResult(objectStore.index(indexName).count()));
  }
  // Counts records whose indexed field equals `value` (IDBIndex.count accepts a key).
  async function countByKey(name, indexName, value) {
    return store(name, 'readonly', (objectStore) => requestResult(objectStore.index(indexName).count(value)));
  }
  // Reads only the newest `limit` records via a reverse cursor — the poll path must never
  // materialize the whole store.
  async function tail(name, limit) {
    return store(name, 'readonly', (objectStore) => new Promise((resolve, reject) => {
      const results = [];
      const request = objectStore.openCursor(null, 'prev');
      request.onerror = () => reject(request.error || new Error('Tail read failed'));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || results.length >= limit) { resolve(results); return; }
        results.push(cursor.value);
        cursor.continue();
      };
    }));
  }
  async function markSeen(placeId) {
    if (!placeId) return;
    await store('seen', 'readwrite', (objectStore) => requestResult(objectStore.put({ place_id: String(placeId), at: Date.now() })));
  }
  async function deleteLead(leadKey) {
    return store('leads', 'readwrite', (objectStore) => requestResult(objectStore.delete(leadKey)));
  }
  async function wasSeen(placeId) {
    if (!placeId) return false;
    return Boolean(await store('seen', 'readonly', (objectStore) => requestResult(objectStore.get(String(placeId)))));
  }
  // options.parkIf lets the scheduler set aside whole source lanes (the organic
  // search kill switch) without claiming them: parked jobs keep their queue
  // position and get options.parkReason recorded, so a disabled source is visible
  // on the job instead of silently never running.
  async function claimNextJob(owner, now = Date.now(), runId = '', options = {}) {
    const parkIf = typeof options.parkIf === 'function' ? options.parkIf : null;
    const parkReason = String(options.parkReason || 'source_disabled');
    return store(runId ? ['jobs', 'execution'] : 'jobs', 'readwrite', (objectStore, tx) => new Promise((resolve, reject) => {
      const claim = () => {
      const request = objectStore.getAll();
      request.onerror = () => reject(request.error || new Error('Job list failed'));
      request.onsuccess = () => {
        const parked = [];
        const candidates = request.result.filter((job) => {
          const claimable = job.status === 'queued' || (job.status === 'running' && Number(job.lease_expires_at) <= now);
          if (claimable && parkIf && parkIf(job)) { parked.push(job); return false; }
          return claimable;
        });
        for (const job of parked) objectStore.put({ ...job, last_error: parkReason, updated_at: now });
        candidates.sort((a, b) => Number(a.updated_at || 0) - Number(b.updated_at || 0));
        const job = candidates.find((entry) => Number(entry.attempts || 0) < 3);
        for (const exhausted of candidates.filter((entry) => Number(entry.attempts || 0) >= 3)) objectStore.put({ ...exhausted, status: 'failed', last_error: 'lease_expired_3_times', updated_at: now });
        if (!job) { resolve(null); return; }
        const claimed = { ...job, ...(runId ? { run_id: runId } : {}), status: 'running', lease_owner: owner, lease_expires_at: now + 120_000, attempts: Number(job.attempts || 0) + (job.status === 'running' ? 1 : 0), heartbeat_at: now, updated_at: now };
        const putRequest = objectStore.put(claimed);
        putRequest.onsuccess = () => resolve(claimed);
        putRequest.onerror = () => reject(putRequest.error || new Error('Lease claim failed'));
      };
      };
      if (!runId) { claim(); return; }
      const runtime = tx.objectStore('execution').get('runtime');
      runtime.onerror = () => reject(runtime.error);
      runtime.onsuccess = () => runtime.result?.running && runtime.result.run_id === runId ? claim() : resolve(null);
    }));
  }
  async function updateJob(jobKey, changes) {
    return store('jobs', 'readwrite', (objectStore) => new Promise((resolve, reject) => {
      const request = objectStore.get(jobKey);
      request.onerror = () => reject(request.error || new Error('Job lookup failed'));
      request.onsuccess = () => {
        if (!request.result) { resolve(null); return; }
        const value = { ...request.result, ...changes, updated_at: Date.now() };
        const putRequest = objectStore.put(value);
        putRequest.onsuccess = () => resolve(value);
        putRequest.onerror = () => reject(putRequest.error || new Error('Job update failed'));
      };
    }));
  }
  async function getJob(jobKey) {
    return store('jobs', 'readonly', (objectStore) => requestResult(objectStore.get(String(jobKey))));
  }
  function mergeStats(persisted = {}, seed = {}, day) {
    const count = (value) => Math.max(0, Number(value) || 0);
    return { ...seed, ...persisted, leads: Math.max(count(persisted.leads), count(seed.leads)),
      jobs: Math.max(count(persisted.jobs), count(seed.jobs)),
      daily: { date: day, leads: Math.max(persisted.daily?.date === day ? count(persisted.daily.leads) : 0,
        seed.daily?.date === day ? count(seed.daily.leads) : 0) } };
  }
  async function beginRun(runId, seed, day) {
    return store('execution', 'readwrite', (objectStore) => new Promise((resolve, reject) => {
      const request = objectStore.get('counters');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const stats = mergeStats(request.result?.stats, seed, day);
        Promise.all([
          requestResult(objectStore.put({ key: 'runtime', run_id: runId, running: true })),
          requestResult(objectStore.put({ key: 'counters', stats }))
        ]).then(() => resolve(stats), reject);
      };
    }));
  }
  async function getStats() {
    return store('execution', 'readonly', async (objectStore) => (await requestResult(objectStore.get('counters')))?.stats || null);
  }
  function ownsJob(job, runtime, fence, now = Date.now()) {
    return Boolean(job && fence?.owner && runtime?.running && runtime.run_id === fence.runId
      && job.run_id === fence.runId && job.status === 'running' && job.lease_owner === fence.owner
      && Number(job.lease_expires_at || 0) > now
      && (!fence.tabId || job.active_tab_id === fence.tabId));
  }
  async function ownedTransaction(fence, names, action, mode = 'readwrite') {
    return store(['jobs', 'execution', ...names], mode, (objectStore, tx) => new Promise((resolve, reject) => {
      Promise.all([requestResult(objectStore.get(fence.jobKey)),
        requestResult(tx.objectStore('execution').get('runtime'))]).then(([job, runtime]) => {
        if (!ownsJob(job, runtime, fence)) { resolve(null); return; }
        Promise.resolve(action(job, tx)).then(resolve, reject);
      }, reject).catch(reject);
    }));
  }
  async function isJobCurrent(fence) {
    return Boolean(await ownedTransaction(fence, [], () => true, 'readonly'));
  }
  async function attachJobToRun(jobKey, owner, runId, tabId) {
    return store(['jobs', 'execution'], 'readwrite', (objectStore, tx) => new Promise((resolve, reject) => {
      Promise.all([requestResult(objectStore.get(jobKey)),
        requestResult(tx.objectStore('execution').get('runtime'))]).then(([job, runtime]) => {
        if (!job || job.status !== 'running' || !runtime?.running || runtime.run_id !== runId
          || (job.lease_owner && job.lease_owner !== owner) || (job.run_id && job.run_id !== runId)
          || (job.lease_expires_at && Number(job.lease_expires_at) <= Date.now())) { resolve(null); return; }
        const value = { ...job, run_id: runId, lease_owner: owner, active_tab_id: tabId,
          lease_expires_at: Math.max(Number(job.lease_expires_at || 0), Number(job.next_action_at || 0) + 120_000, Date.now() + 120_000),
          heartbeat_at: Date.now(), updated_at: Date.now() };
        requestResult(objectStore.put(value)).then(() => resolve(value), reject);
      }, reject);
    }));
  }
  async function updateJobIfOwner(jobKey, owner, changes, runId = '') {
    if (runId) return ownedTransaction({ jobKey, owner, runId }, [], async (job, tx) => {
      const value = { ...job, ...changes, updated_at: Date.now() };
      await requestResult(tx.objectStore('jobs').put(value));
      return value;
    });
    // Cleanup/reconciliation may release an expired lease, but cannot steal another.
    return store('jobs', 'readwrite', (objectStore) => new Promise((resolve, reject) => {
      const request = objectStore.get(jobKey);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const job = request.result;
        if (!job || job.status !== 'running' || job.lease_owner !== owner) { resolve(null); return; }
        const value = { ...job, ...changes, updated_at: Date.now() };
        requestResult(objectStore.put(value)).then(() => resolve(value), reject);
      };
    }));
  }
  async function saveLeadIfOwner(lead, fence, { discover = false, day, cap = 300 } = {}) {
    const key = lead.lead_key || await MTK.leadKey(lead);
    return ownedTransaction(fence, ['leads', 'seen'], async (job, tx) => {
      const leads = tx.objectStore('leads');
      const execution = tx.objectStore('execution');
      const [existing, counters] = await Promise.all([requestResult(leads.get(key)),
        requestResult(execution.get('counters'))]);
      const stats = mergeStats(counters?.stats, {}, day);
      if (discover && Number(job.collected || 0) >= Number(job.target || 60)) return { targetReached: true, collected: job.collected, stats };
      if (!existing && !discover) return null;
      if (!existing && stats.daily.leads >= cap) return { capReached: true, collected: job.collected, stats };
      const now = new Date().toISOString();
      const incoming = { ...lead, lead_key: key, website_domain: MTK.domainOf(lead.website) || null,
        first_seen: lead.first_seen || now, last_seen: lead.last_seen || now };
      const value = { ...(existing ? MTK.mergeLead(existing, incoming) : incoming), revision: Number(existing?.revision || 0) + 1 };
      const added = discover && !existing;
      if (added) { stats.leads += 1; stats.daily.leads += 1; }
      const updated = { ...job, collected: Number(job.collected || 0) + (added ? 1 : 0), updated_at: Date.now() };
      const writes = [requestResult(leads.put(pageLead(value))), requestResult(tx.objectStore('jobs').put(updated)),
        requestResult(execution.put({ key: 'counters', stats }))];
      if (value.place_id) writes.push(requestResult(tx.objectStore('seen').put({ place_id: String(value.place_id), at: Date.now() })));
      await Promise.all(writes);
      return { lead: value, added, collected: updated.collected, stats };
    });
  }
  async function saveCheckpointIfOwner(fence, checkpoint) {
    return ownedTransaction(fence, ['checkpoints'], async (_job, tx) => {
      const objectStore = tx.objectStore('checkpoints');
      const previous = await requestResult(objectStore.get(fence.jobKey)) || { page: 1, index: 0 };
      const value = { ...MTK.advanceCheckpoint(previous, checkpoint), job_key: fence.jobKey, updated_at: Date.now() };
      await requestResult(objectStore.put(value));
      return value;
    });
  }
  async function finishJobIfOwner(fence, changes) {
    return ownedTransaction(fence, [], async (job, tx) => {
      const value = { ...job, ...changes, updated_at: Date.now() };
      const objectStore = tx.objectStore('execution');
      const counters = await requestResult(objectStore.get('counters'));
      const stats = counters?.stats || { leads: 0, jobs: 0 };
      stats.jobs = Number(stats.jobs || 0) + 1;
      await Promise.all([requestResult(tx.objectStore('jobs').put(value)),
        requestResult(objectStore.put({ key: 'counters', stats }))]);
      return value;
    });
  }
  async function endRun(runId, reason, blockedJob = '', blockedTab = null) {
    return store(['jobs', 'execution'], 'readwrite', (objectStore, tx) => new Promise((resolve, reject) => {
      const execution = tx.objectStore('execution');
      Promise.all([requestResult(execution.get('runtime')), requestResult(objectStore.getAll())]).then(([runtime, jobs]) => {
        if (runtime?.run_id !== runId) { resolve(null); return; }
        const owned = jobs.filter((job) => job.status === 'running' && (!job.run_id || job.run_id === runId));
        const writes = owned.map((job) => requestResult(objectStore.put({ ...job,
          status: job.job_key === blockedJob ? 'paused' : 'queued',
          last_error: job.job_key === blockedJob ? 'block_detected' : reason === 'user' ? '' : reason,
          lease_owner: '', lease_expires_at: 0, active_tab_id: job.job_key === blockedJob ? blockedTab : null,
          run_id: '', updated_at: Date.now() })));
        writes.push(requestResult(execution.put({ key: 'runtime', run_id: '', running: false })));
        Promise.all(writes).then(() => resolve(owned), reject);
      }, reject);
    }));
  }
  // --- Enrichment tasks (Phase 3) ---------------------------------------------------
  // { task_id, kind, lead_key, job_key, site, url, status: queued|leased|done|failed|
  //   skipped|cancelled, attempts, due_at, lease_owner, lease_expires_at, last_error }.
  // Discovery only enqueues; a separate bounded worker leases one task at a time, so a
  // slow business website can never hold up the Maps feed.
  const OPEN_TASK_STATES = ['queued', 'leased'];
  function cursorAll(source, query) {
    return new Promise((resolve, reject) => {
      const rows = [];
      const request = source.openCursor(query);
      request.onerror = () => reject(request.error || new Error('Task cursor failed'));
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { resolve(rows); return; }
        rows.push(cursor.value);
        cursor.continue();
      };
    });
  }
  async function countOpenTasksIn(objectStore) {
    const counts = await Promise.all(OPEN_TASK_STATES.map((status) => requestResult(objectStore.index('status').count(status))));
    return counts.reduce((sum, value) => sum + Number(value || 0), 0);
  }
  async function enqueueTask(task, { maxOpen = 200 } = {}) {
    if (!task?.task_id) throw new Error('Task needs a task_id');
    return store('tasks', 'readwrite', async (objectStore) => {
      const existing = await requestResult(objectStore.get(task.task_id));
      if (existing && OPEN_TASK_STATES.includes(existing.status)) return { queued: false, reason: 'already_queued', task: existing };
      // Backpressure: the queue is bounded; past the cap new work is deferred, not queued.
      const open = await countOpenTasksIn(objectStore);
      if (open >= maxOpen) return { queued: false, reason: 'backpressure', open };
      const now = Date.now();
      const value = { attempts: 0, due_at: now, ...task, status: 'queued', lease_owner: '', lease_expires_at: 0,
        last_error: '', created_at: existing?.created_at || now, updated_at: now };
      await requestResult(objectStore.put(value));
      return { queued: true, task: value, open: open + 1 };
    });
  }
  async function claimNextTask(kind, owner, now = Date.now(), { leaseMs = 90_000, maxAttempts = 3 } = {}) {
    return store('tasks', 'readwrite', async (objectStore) => {
      const index = objectStore.index('status');
      const [queued, leased] = await Promise.all([cursorAll(index, 'queued'), cursorAll(index, 'leased')]);
      // An expired lease is a crashed attempt: it counts, and a task that keeps dying fails.
      for (const stale of leased.filter((task) => Number(task.lease_expires_at || 0) < now)) {
        const attempts = Number(stale.attempts || 0) + 1;
        const value = attempts >= maxAttempts
          ? { ...stale, status: 'failed', attempts, lease_owner: '', lease_expires_at: 0, last_error: 'lease_expired', updated_at: now }
          : { ...stale, status: 'queued', attempts, lease_owner: '', lease_expires_at: 0, due_at: now, updated_at: now };
        await requestResult(objectStore.put(value));
        if (value.status === 'queued') queued.push(value);
      }
      const due = queued.filter((task) => task.kind === kind && Number(task.due_at || 0) <= now)
        .sort((a, b) => Number(a.due_at || 0) - Number(b.due_at || 0) || Number(a.created_at || 0) - Number(b.created_at || 0));
      if (!due.length) return null;
      const value = { ...due[0], status: 'leased', lease_owner: owner, lease_expires_at: now + leaseMs, updated_at: now };
      await requestResult(objectStore.put(value));
      return value;
    });
  }
  // Commits a task outcome and, optionally, the lead facts it produced in ONE transaction,
  // and only while the caller still holds the lease: a Stop, a cancel or a reclaimed
  // lease discards late results instead of writing them.
  async function finishTask(taskId, owner, changes, leadPatch = null) {
    return store(['tasks', 'leads'], 'readwrite', async (objectStore, tx) => {
      const task = await requestResult(objectStore.get(taskId));
      if (!task || task.status !== 'leased' || !owner || task.lease_owner !== owner) return null;
      let lead = null;
      if (leadPatch) {
        const leads = tx.objectStore('leads');
        const existing = await requestResult(leads.get(task.lead_key));
        if (existing) {
          lead = MTK.mergeLead(existing, { ...leadPatch, lead_key: existing.lead_key });
          lead.website_domain = MTK.domainOf(lead.website) || null;
          await requestResult(leads.put(pageLead(lead)));
        }
      }
      const value = { ...task, ...changes, lease_owner: '', lease_expires_at: 0, updated_at: Date.now() };
      await requestResult(objectStore.put(value));
      return { task: value, lead };
    });
  }
  async function releaseTasks(reason = '') {
    return store('tasks', 'readwrite', async (objectStore) => {
      const leased = await cursorAll(objectStore.index('status'), 'leased');
      for (const task of leased) await requestResult(objectStore.put({ ...task, status: 'queued', lease_owner: '',
        lease_expires_at: 0, last_error: reason, due_at: Date.now(), updated_at: Date.now() }));
      return leased.length;
    });
  }
  async function cancelTasksForJob(jobKey) {
    return store('tasks', 'readwrite', async (objectStore) => {
      const rows = (await cursorAll(objectStore.index('job_key'), String(jobKey))).filter((task) => OPEN_TASK_STATES.includes(task.status));
      for (const task of rows) await requestResult(objectStore.put({ ...task, status: 'cancelled', lease_owner: '',
        lease_expires_at: 0, last_error: 'job_cancelled', updated_at: Date.now() }));
      return rows.length;
    });
  }
  async function countOpenTasks() { return store('tasks', 'readonly', (objectStore) => countOpenTasksIn(objectStore)); }
  async function getTask(taskId) { return store('tasks', 'readonly', (objectStore) => requestResult(objectStore.get(String(taskId)))); }
  async function getLead(leadKey) { return store('leads', 'readonly', (objectStore) => requestResult(objectStore.get(String(leadKey)))); }
  async function getSiteCache(site) { return store('site_cache', 'readonly', (objectStore) => requestResult(objectStore.get(String(site)))); }
  async function putSiteCache(entry) { return store('site_cache', 'readwrite', (objectStore) => requestResult(objectStore.put(entry))); }
  async function findRelated(lead, limit = 5) {
    // Leads sharing a phone or website domain without being the same branch: a company
    // relationship candidate for review, never a merge (plan §8.1).
    return store('leads', 'readonly', async (objectStore) => {
      const related = new Map();
      for (const [indexName, value, kind] of [['phone_e164', lead.phone_e164, 'shared_phone'], ['website_domain', MTK.domainOf(lead.website), 'shared_domain']]) {
        if (!value) continue;
        for (const candidate of await cursorAll(objectStore.index(indexName), value)) {
          if (candidate.lead_key === lead.lead_key || related.size >= limit) continue;
          if (!related.has(candidate.lead_key)) related.set(candidate.lead_key, kind);
        }
      }
      return [...related].map(([lead_key, kind]) => ({ lead_key, kind }));
    });
  }
  MTK.Store = Object.freeze({ open, getAll, clearAll, replaceFromBackup, restoreRecord, saveLead, saveJob, saveCheckpoint, getCheckpoint, findDuplicate, addEvent, count, countIndexed, countByKey, countOutbox, saveOutboxEntry, queueOutboxEntry, getOutboxEntry, updateOutboxIfCurrent, tail, markSeen, wasSeen, claimNextJob, updateJob, deleteLead,
    getJob, beginRun, getStats, isJobCurrent, attachJobToRun, updateJobIfOwner, saveLeadIfOwner, saveCheckpointIfOwner, finishJobIfOwner, endRun,
    enqueueTask, claimNextTask, finishTask, releaseTasks, cancelTasksForJob, countOpenTasks, getTask, getLead, getSiteCache, putSiteCache, findRelated,
    getExecution, saveImportPreview, confirmImport, getLeadPage });
  MTK.pageLead = pageLead;
  MTK.pageQuery = pageQuery;
  MTK.leadMatches = leadMatches;
})();
