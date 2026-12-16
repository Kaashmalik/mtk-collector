'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const DB_NAME = 'mtk-collector';
  const DB_VERSION = 4;
  let dbPromise;
  function open() {
    if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        const leads = db.objectStoreNames.contains('leads') ? request.transaction.objectStore('leads') : db.createObjectStore('leads', { keyPath: 'lead_key' });
        for (const field of ['place_id', 'cid', 'phone_e164', 'website_domain', 'email']) if (!leads.indexNames.contains(field)) leads.createIndex(field, field, { unique: false });
        if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs', { keyPath: 'job_key' });
        if (!db.objectStoreNames.contains('checkpoints')) db.createObjectStore('checkpoints', { keyPath: 'job_key' });
        if (!db.objectStoreNames.contains('events')) db.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
        if (!db.objectStoreNames.contains('seen')) db.createObjectStore('seen', { keyPath: 'place_id' });
        // CRM sync outbox (v4): one entry per lead_key; status index feeds the poll counts.
        if (!db.objectStoreNames.contains('outbox')) {
          const outbox = db.createObjectStore('outbox', { keyPath: 'lead_key' });
          outbox.createIndex('status', 'status', { unique: false });
        }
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
    const tx = db.transaction(name, mode);
    const objectStoreName = Array.isArray(name) ? name[0] : name;
    const committed = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    });
    try {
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
    const names = ['leads', 'jobs', 'checkpoints', 'events', 'seen', 'outbox'];
    await store(names, 'readwrite', (_objectStore, tx) =>
      Promise.all(names.map((name) => requestResult(tx.objectStore(name).clear()))));
  }
  async function replaceFromBackup(backup) {
    const names = ['leads', 'jobs', 'checkpoints', 'events', 'seen', 'outbox'];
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
        for (const name of names.filter((entry) => entry !== 'outbox')) {
          const objectStore = tx.objectStore(name);
          writes.push(requestResult(objectStore.clear()));
          for (const row of backup[name] || []) {
            // No tab/lease from a different browser session is valid after restore.
            const value = name === 'jobs' ? { ...row, status: row.status === 'running' ? 'queued' : row.status,
              lease_owner: '', lease_expires_at: 0, active_tab_id: null } : row;
            writes.push(requestResult(objectStore.put(value)));
          }
        }
        Promise.all(writes).then(() => resolve(undelivered), reject);
      };
    }));
  }
  async function restoreRecord(name, value) {
    return store(name, 'readwrite', (objectStore) => requestResult(objectStore.put(value)));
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
        const value = existing ? MTK.mergeLead(existing, incoming) : incoming;
        const putRequest = objectStore.put(value);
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
        void writeOutboxEntry(objectStore, { lead_key: key, snapshot_id: crypto.randomUUID(),
          status: 'pending', attempts: Number(existing.attempts || 0),
          next_attempt_at: Number(existing.next_attempt_at || 0), last_error: existing.last_error || '',
          queued_at: Date.now(), sent_at: 0, payload }).then(resolve, reject);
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
    const [pending, sent, failed, auth] = await Promise.all(['pending', 'sent', 'failed', 'auth_error'].map((status) => countByKey('outbox', 'status', status)));
    return { pending: pending + auth, sent, failed, auth_error: auth };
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
  async function claimNextJob(owner, now = Date.now()) {
    return store('jobs', 'readwrite', (objectStore) => new Promise((resolve, reject) => {
      const request = objectStore.getAll();
      request.onerror = () => reject(request.error || new Error('Job list failed'));
      request.onsuccess = () => {
        const candidates = request.result.filter((job) => job.status === 'queued' || (job.status === 'running' && Number(job.lease_expires_at) <= now));
        candidates.sort((a, b) => Number(a.updated_at || 0) - Number(b.updated_at || 0));
        const job = candidates.find((entry) => Number(entry.attempts || 0) < 3);
        for (const exhausted of candidates.filter((entry) => Number(entry.attempts || 0) >= 3)) objectStore.put({ ...exhausted, status: 'failed', last_error: 'lease_expired_3_times', updated_at: now });
        if (!job) { resolve(null); return; }
        const claimed = { ...job, status: 'running', lease_owner: owner, lease_expires_at: now + 120_000, attempts: Number(job.attempts || 0) + (job.status === 'running' ? 1 : 0), heartbeat_at: now, updated_at: now };
        const putRequest = objectStore.put(claimed);
        putRequest.onsuccess = () => resolve(claimed);
        putRequest.onerror = () => reject(putRequest.error || new Error('Lease claim failed'));
      };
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
  MTK.Store = Object.freeze({ open, getAll, clearAll, replaceFromBackup, restoreRecord, saveLead, saveJob, saveCheckpoint, getCheckpoint, findDuplicate, addEvent, count, countIndexed, countByKey, countOutbox, saveOutboxEntry, queueOutboxEntry, getOutboxEntry, updateOutboxIfCurrent, tail, markSeen, wasSeen, claimNextJob, updateJob, deleteLead });
})();
