'use strict';

function requestFor(operation) {
  const request = { result: undefined, error: null, onsuccess: null, onerror: null };
  queueMicrotask(() => {
    try {
      request.result = operation();
      request.onsuccess?.({ target: request });
    } catch (error) {
      request.error = error;
      request.onerror?.({ target: request });
    }
  });
  return request;
}

function makeObjectStore(backing) {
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
        get(value) { return requestFor(() => structuredClone([...backing.data.values()].find((entry) => entry[keyPath] === value))); },
        count(value) { return requestFor(() => [...backing.data.values()].filter((entry) => value === undefined ? entry[keyPath] != null : entry[keyPath] === value).length); }
      };
    },
    get(key) { return requestFor(() => structuredClone(backing.data.get(key))); },
    getAll() { return requestFor(() => [...backing.data.values()].map((value) => structuredClone(value))); },
    count() { return requestFor(() => backing.data.size); },
    openCursor(_range, direction = 'next') {
      const entries = [...backing.data.entries()];
      const request = { result: null, error: null, onsuccess: null, onerror: null };
      let position = direction === 'prev' ? entries.length : 0;
      const step = () => {
        queueMicrotask(() => {
          if ((direction === 'prev' && position <= 0) || (direction !== 'prev' && position >= entries.length)) {
            request.result = null;
            request.onsuccess?.({ target: request });
            return;
          }
          if (direction === 'prev') position -= 1;
          const [key, value] = entries[position];
          if (direction !== 'prev') position += 1;
          request.result = {
            key,
            value: structuredClone(value),
            delete() { backing.data.delete(key); },
            continue() { step(); }
          };
          request.onsuccess?.({ target: request });
        });
      };
      step();
      return request;
    },
    put(value) { return requestFor(() => { const copy = structuredClone(value); const key = keyFor(copy); backing.data.set(key, copy); return key; }); },
    add(value) { return requestFor(() => { const copy = structuredClone(value); const key = keyFor(copy); if (backing.data.has(key)) throw new Error('ConstraintError'); backing.data.set(key, copy); return key; }); },
    delete(key) { return requestFor(() => backing.data.delete(key)); },
    clear() { return requestFor(() => { backing.data.clear(); return undefined; }); }
  };
}

function createIndexedDB() {
  const databases = new Map();
  return {
    open(name) {
      const request = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, transaction: null };
      queueMicrotask(() => {
        let database = databases.get(name);
        const fresh = !database;
        if (!database) {
          database = {
            stores: new Map(),
            objectStoreNames: { contains(storeName) { return database.stores.has(storeName); } },
            createObjectStore(storeName, options = {}) {
              const store = { options, data: new Map(), nextId: 1, indexes: new Map() };
              database.stores.set(storeName, store);
              return makeObjectStore(store);
            },
            transaction(storeNames) {
              return {
                objectStore(storeName) {
                  const nameToUse = Array.isArray(storeNames) ? storeName : storeNames;
                  if (!database.stores.has(nameToUse)) throw new Error(`Missing object store: ${nameToUse}`);
                  return makeObjectStore(database.stores.get(nameToUse));
                }
              };
            }
          };
          databases.set(name, database);
        }
        request.result = database;
        request.transaction = database.transaction([...database.stores.keys()], 'versionchange');
        if (fresh) request.onupgradeneeded?.({ target: request });
        request.onsuccess?.({ target: request });
      });
      return request;
    }
  };
}

module.exports = { createIndexedDB };
