'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const DB_NAME = 'mtk-collector';
  const DB_VERSION = 2;
  let dbPromise;
  function open() {
    if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        const leads = db.objectStoreNames.contains('leads') ? request.transaction.objectStore('leads') : db.createObjectStore('leads', { keyPath: 'lead_key' });
        for (const field of ['place_id', 'cid', 'phone_e164', 'website_domain']) if (!leads.indexNames.contains(field)) leads.createIndex(field, field, { unique: false });
        if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs', { keyPath: 'job_key' });
        if (!db.objectStoreNames.contains('checkpoints')) db.createObjectStore('checkpoints', { keyPath: 'job_key' });
        if (!db.objectStoreNames.contains('events')) db.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
        if (!db.objectStoreNames.contains('seen')) db.createObjectStore('seen', { keyPath: 'place_id' });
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
    return action(tx.objectStore(objectStoreName), tx);
  }
  async function getAll(name) { return store(name, 'readonly', (objectStore) => requestResult(objectStore.getAll())); }
  async function clearAll() {
    const names = ['leads', 'jobs', 'checkpoints', 'events', 'seen'];
    const db = await open();
    const tx = db.transaction(names, 'readwrite');
    await Promise.all(names.map((name) => requestResult(tx.objectStore(name).clear())));
  }
  async function restoreRecord(name, value) {
    return store(name, 'readwrite', (objectStore) => requestResult(objectStore.put(value)));
  }
  async function saveLead(lead) {
    const key = lead.lead_key || await MTK.leadKey(lead);
    const normalized = { ...lead, website_domain: MTK.domainOf(lead.website) };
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
      const lookups = [['place_id', lead.place_id], ['cid', lead.cid], ['phone_e164', lead.phone_e164], ['website_domain', MTK.domainOf(lead.website)]];
      let index = 0;
      const next = () => {
        while (index < lookups.length && !lookups[index][1]) index += 1;
        if (index >= lookups.length) {
          if (!lead.name || !Number.isFinite(Number(lead.lat)) || !Number.isFinite(Number(lead.lon))) { resolve(null); return; }
          const allRequest = objectStore.getAll();
          allRequest.onsuccess = () => resolve(MTK.findDuplicate(lead, allRequest.result));
          allRequest.onerror = () => reject(allRequest.error || new Error('Duplicate lookup failed'));
          return;
        }
        const [indexName, value] = lookups[index++];
        const request = objectStore.index(indexName).get(value);
        request.onsuccess = () => request.result ? resolve(request.result) : next();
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
        const getRequest = objectStore.getAll();
        getRequest.onerror = () => reject(getRequest.error || new Error('Event trim failed'));
        getRequest.onsuccess = () => {
          const events = getRequest.result.sort((a, b) => a.id - b.id);
          for (const old of events.slice(0, Math.max(0, events.length - 5000))) objectStore.delete(old.id);
          resolve(true);
        };
      };
    }));
  }
  async function markSeen(placeId) {
    if (!placeId) return;
    await store('seen', 'readwrite', (objectStore) => requestResult(objectStore.put({ place_id: String(placeId), at: Date.now() })));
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
  MTK.Store = Object.freeze({ open, getAll, clearAll, restoreRecord, saveLead, saveJob, saveCheckpoint, getCheckpoint, findDuplicate, addEvent, markSeen, wasSeen, claimNextJob, updateJob });
})();
