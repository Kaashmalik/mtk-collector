'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function eventSlot() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    removeListener(listener) {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    },
    async emit(...args) {
      return Promise.all(listeners.map((listener) => listener(...args)));
    },
    get size() { return listeners.length; },
    listeners() { return [...listeners]; }
  };
}

function createChrome() {
  const state = { local: {}, session: {}, tabs: new Map(), alarms: new Map(), downloads: [], grantedOrigins: [], offscreen: false, notifications: new Map(), badge: { text: '', color: '' } };
  let nextTabId = 1;
  const chrome = {
    runtime: {
      lastError: null,
      getPlatformInfo: async () => ({ os: 'test' }),
      onMessage: eventSlot(),
      onInstalled: eventSlot(),
      onStartup: eventSlot(),
      getURL(relativePath) { return `chrome-extension://test/${relativePath}`; },
      sendMessage: async (message) => new Promise((resolve, reject) => {
        let settled = false;
        let expectsAsync = false;
        const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error('No response from message listener')); } }, 1000);
        const callback = (response) => { if (!settled) { settled = true; clearTimeout(timer); resolve(response); } };
        try {
          for (const listener of chrome.runtime.onMessage.listeners()) expectsAsync = listener(message, { id: 'test' }, callback) === true || expectsAsync;
          if (!expectsAsync && !settled) { settled = true; clearTimeout(timer); resolve(undefined); }
        } catch (error) { clearTimeout(timer); reject(error); }
      })
    },
    action: {
      async setBadgeText({ text }) { state.badge.text = text; },
      async setBadgeBackgroundColor({ color }) { state.badge.color = color; }
    },
    notifications: {
      onButtonClicked: eventSlot(),
      onClicked: eventSlot(),
      async create(id, options) { state.notifications.set(id, structuredClone(options)); return id; },
      async clear(id) { return state.notifications.delete(id); }
    },
    storage: {
      local: {
        async get(keys) {
          if (keys == null) return structuredClone(state.local);
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((key) => key in state.local).map((key) => [key, structuredClone(state.local[key])]));
        },
        async set(values) { Object.assign(state.local, structuredClone(values)); },
        async remove(keys) { for (const key of [].concat(keys)) delete state.local[key]; },
        async clear() { state.local = {}; }
      },
      session: {
        async get(keys) {
          if (keys == null) return structuredClone(state.session);
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((key) => key in state.session).map((key) => [key, structuredClone(state.session[key])]));
        },
        async set(values) { Object.assign(state.session, structuredClone(values)); },
        async remove(keys) { for (const key of [].concat(keys)) delete state.session[key]; }
      },
      onChanged: eventSlot()
    },
    alarms: {
      onAlarm: eventSlot(),
      async create(name, info) { state.alarms.set(name, structuredClone(info)); },
      async clear(name) { return state.alarms.delete(name); },
      async getAll() { return [...state.alarms].map(([name, alarmInfo]) => ({ name, ...alarmInfo })); }
    },
    tabs: {
      onRemoved: eventSlot(), onReplaced: eventSlot(), onUpdated: eventSlot(),
      async create(properties) {
        const tab = { id: nextTabId++, active: false, status: 'complete', ...structuredClone(properties) };
        state.tabs.set(tab.id, tab);
        return structuredClone(tab);
      },
      async get(id) {
        if (!state.tabs.has(id)) throw new Error(`No tab ${id}`);
        return structuredClone(state.tabs.get(id));
      },
      async query(queryInfo = {}) {
        return [...state.tabs.values()].filter((tab) => queryInfo.url == null || tab.url === queryInfo.url).map((tab) => structuredClone(tab));
      },
      async remove(ids) {
        for (const id of [].concat(ids)) {
          if (!state.tabs.delete(id)) throw new Error(`No tab ${id}`);
          await chrome.tabs.onRemoved.emit(id, { isWindowClosing: false });
        }
      },
      async update(id, properties) {
        if (!state.tabs.has(id)) throw new Error(`No tab ${id}`);
        const tab = { ...state.tabs.get(id), ...structuredClone(properties) };
        state.tabs.set(id, tab);
        return structuredClone(tab);
      },
      async sendMessage() { return undefined; }
    },
    scripting: { async executeScript() { return []; } },
    sidePanel: { async setPanelBehavior() {}, async open() {} },
    downloads: {
      onChanged: eventSlot(),
      async download(options) { state.downloads.push(structuredClone(options)); return state.downloads.length; },
      async search({ id }) { return state.downloads[id - 1] ? [{ id, state: 'complete' }] : []; }
    },
    permissions: {
      async request({ origins = [] } = {}) { state.grantedOrigins = [...new Set([...state.grantedOrigins, ...origins])]; return true; },
      async contains({ origins = [] } = {}) { return origins.every((origin) => state.grantedOrigins.includes(origin)); }
    },
    offscreen: { async createDocument() { state.offscreen = true; }, async closeDocument() { state.offscreen = false; }, async hasDocument() { return state.offscreen; } }
  };
  return { chrome, state };
}

function loadSource(relativePath, options = {}) {
  const filename = path.resolve(__dirname, '..', relativePath);
  const { chrome, state } = options.fake ?? createChrome();
  const context = vm.createContext({
    chrome,
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Blob,
    structuredClone,
    crypto: require('node:crypto').webcrypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    ...options.globals
  });
  const source = fs.readFileSync(filename, 'utf8');
  vm.runInContext(source, context, { filename });
  return { context, chrome, state };
}

function loadSources(relativePaths, options = {}) {
  const fake = options.fake ?? createChrome();
  const context = vm.createContext({
    chrome: fake.chrome,
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Blob,
    structuredClone,
    crypto: require('node:crypto').webcrypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    ...options.globals
  });
  for (const relativePath of relativePaths) {
    const filename = path.resolve(__dirname, '..', relativePath);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
  }
  return { context, chrome: fake.chrome, state: fake.state };
}

function loadScriptText(relativePath) {
  return fs.readFileSync(path.resolve(__dirname, '..', relativePath), 'utf8');
}

module.exports = { createChrome, eventSlot, loadSource, loadSources, loadScriptText };
