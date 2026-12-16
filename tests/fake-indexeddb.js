'use strict';

function compare(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) { const c = compare(a[i], b[i]); if (c) return c; }
    return a.length - b.length;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}
const IDBKeyRange = {
  lowerBound: (lower, lowerOpen = false) => ({ lower, lowerOpen }),
  upperBound: (upper, upperOpen = false) => ({ upper, upperOpen })
};
const indexedValue = (value, keyPath) => Array.isArray(keyPath) ? keyPath.map((key) => value[key]) : value[keyPath];
function inRange(value, range) {
  if (range == null) return true;
  if (typeof range !== 'object') return compare(value, range) === 0;
  if ('lower' in range && (compare(value, range.lower) < 0 || (range.lowerOpen && compare(value, range.lower) === 0))) return false;
  if ('upper' in range && (compare(value, range.upper) > 0 || (range.upperOpen && compare(value, range.upper) === 0))) return false;
  return true;
}
function requestFor(operation, transaction) {
  const request = { result: undefined, error: null, onsuccess: null, onerror: null };
  transaction?._begin();
  const run = () => {
    try {
      if (transaction?._aborted) throw new Error('AbortError');
      request.result = operation();
      request.onsuccess?.({ target: request });
    } catch (error) {
      request.error = error;
      request.onerror?.({ target: request });
      transaction?._fail(error);
    } finally {
      transaction?._end();
    }
  };
  if (transaction) transaction._schedule(run);
  else queueMicrotask(run);
  return request;
}

function makeObjectStore(backing, transaction) {
  const request = (operation) => requestFor(operation, transaction);
  const keyFor = (value) => {
    if (backing.options.autoIncrement && value[backing.options.keyPath] == null) value[backing.options.keyPath] = backing.nextId++;
    return value[backing.options.keyPath];
  };
  return {
    indexNames: { contains(name) { return backing.indexes.has(name); } },
    createIndex(name, keyPath) { backing.indexes.set(name, keyPath); return { name, keyPath }; },
    index(name) {
      const keyPath = backing.indexes.get(name);
      if (!keyPath) throw new Error(`Missing index: ${name}`);
      return {
        get(value) { return request(() => structuredClone([...backing.data.values()].find((entry) => entry[keyPath] === value))); },
        count(value) { return request(() => [...backing.data.values()].filter((entry) => value === undefined ? entry[keyPath] != null : entry[keyPath] === value).length); },
        openCursor(value, direction) { return makeObjectStore(backing, transaction).openCursor(value, direction, keyPath); }
      };
    },
    get(key) { return request(() => structuredClone(backing.data.get(key))); },
    getAll() { return request(() => [...backing.data.values()].map((value) => structuredClone(value))); },
    count() { return request(() => backing.data.size); },
    openCursor(range, direction = 'next', indexKey) {
      let entries;
      const request = { result: null, error: null, onsuccess: null, onerror: null };
      let position;
      const step = () => {
        transaction?._begin();
        const run = () => {
          try {
            if (transaction?._aborted) return;
            if (!entries) {
              entries = [...backing.data.entries()]
                .filter(([key, value]) => inRange(indexKey ? indexedValue(value, indexKey) : key, range))
                .sort(([a, av], [b, bv]) => (indexKey ? compare(indexedValue(av, indexKey), indexedValue(bv, indexKey)) : 0) || compare(a, b));
              position = direction === 'prev' ? entries.length : 0;
            }
            if ((direction === 'prev' && position <= 0) || (direction !== 'prev' && position >= entries.length)) {
              request.result = null;
              request.onsuccess?.({ target: request });
              return;
            }
            if (direction === 'prev') position -= 1;
            const [key, value] = entries[position];
            if (direction !== 'prev') position += 1;
            request.result = {
              key: indexKey ? indexedValue(value, indexKey) : key,
              primaryKey: key,
              value: structuredClone(value),
              delete() { return requestFor(() => backing.data.delete(key), transaction); },
              update(next) { return requestFor(() => backing.data.set(key, structuredClone(next)), transaction); },
              continue() { step(); }
            };
            request.onsuccess?.({ target: request });
          } catch (error) {
            request.error = error;
            request.onerror?.({ target: request });
            transaction?._fail(error);
          } finally { transaction?._end(); }
        };
        if (transaction) transaction._schedule(run);
        else queueMicrotask(run);
      };
      step();
      return request;
    },
    put(value) { return request(() => { const copy = structuredClone(value); const key = keyFor(copy); if (key == null) throw new Error('DataError'); backing.data.set(key, copy); return key; }); },
    add(value) { return request(() => { const copy = structuredClone(value); const key = keyFor(copy); if (key == null) throw new Error('DataError'); if (backing.data.has(key)) throw new Error('ConstraintError'); backing.data.set(key, copy); return key; }); },
    delete(key) { return request(() => backing.data.delete(key)); },
    clear() { return request(() => { backing.data.clear(); return undefined; }); }
  };
}

function createIndexedDB() {
  const databases = new Map();
  let commitFailure = null;
  return {
    // Inject request-success/transaction-abort failures without pretending a put is durable.
    failNextCommit(error = new Error('QuotaExceededError'), storeName) { commitFailure = { error, storeName }; },
    open(name, version = 1) {
      const request = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, transaction: null };
      queueMicrotask(() => {
        let database = databases.get(name);
        const fresh = !database;
        if (!database) {
          database = {
            stores: new Map(),
            version: 0,
            transactions: [],
            activeTransaction: null,
            startNext() {
              if (database.activeTransaction) return;
              const next = database.transactions.shift();
              if (!next) return;
              database.activeTransaction = next;
              next._start();
            },
            objectStoreNames: { contains(storeName) { return database.stores.has(storeName); } },
            createObjectStore(storeName, options = {}) {
              const store = { options, data: new Map(), nextId: 1, indexes: new Map() };
              database.stores.set(storeName, store);
              return makeObjectStore(store);
            },
            transaction(storeNames, mode = 'readonly') {
              const names = [].concat(storeNames);
              let snapshots = [];
              const failure = mode === 'readwrite' && commitFailure
                && (!commitFailure.storeName || names.includes(commitFailure.storeName)) ? commitFailure.error : null;
              if (failure) commitFailure = null;
              let pending = 0;
              let timer;
              let started = false;
              let completed = false;
              const waiting = [];
              const tx = {
                error: null, oncomplete: null, onabort: null, onerror: null, _aborted: false,
                _schedule(operation) { if (started) queueMicrotask(operation); else waiting.push(operation); },
                _start() {
                  started = true;
                  snapshots = mode === 'readwrite' ? names.map((name) => {
                    const store = database.stores.get(name);
                    return [store, new Map(store.data), store.nextId];
                  }) : [];
                  for (const operation of waiting) queueMicrotask(operation);
                  tx._begin(); tx._end();
                },
                _finish() {
                  completed = true;
                  database.activeTransaction = null;
                  database.startNext();
                },
                _begin() { pending += 1; clearImmediate(timer); },
                _end() {
                  pending -= 1;
                  if (!pending && started && !tx._aborted && !completed) timer = setImmediate(() => {
                    if (failure) tx._fail(failure);
                    else { tx.oncomplete?.({ target: tx }); tx._finish(); }
                  });
                },
                _fail(error) {
                  if (tx._aborted || completed) return;
                  tx._aborted = true;
                  tx.error = error;
                  clearImmediate(timer);
                  for (const [store, data, nextId] of snapshots) { store.data = data; store.nextId = nextId; }
                  tx.onerror?.({ target: tx });
                  tx.onabort?.({ target: tx });
                  tx._finish();
                },
                abort() { tx._fail(new Error('AbortError')); },
                objectStore(storeName) {
                  const nameToUse = Array.isArray(storeNames) ? storeName : storeNames;
                  if (!database.stores.has(nameToUse)) throw new Error(`Missing object store: ${nameToUse}`);
                  return makeObjectStore(database.stores.get(nameToUse), tx);
                }
              };
              database.transactions.push(tx);
              database.startNext();
              return tx;
            }
          };
          databases.set(name, database);
        }
        request.result = database;
        if (fresh || version > database.version) {
          request.transaction = database.transaction([...database.stores.keys()], 'versionchange');
          request.onupgradeneeded?.({ target: request, oldVersion: database.version, newVersion: version });
          database.version = version;
        }
        request.onsuccess?.({ target: request });
      });
      return request;
    }
  };
}

module.exports = { createIndexedDB, IDBKeyRange };
