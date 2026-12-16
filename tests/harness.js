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

// Adapter for older unit fixtures that spy on a tiny in-memory Store. Phase-2
// acceptance tests do NOT use it: they exercise the real transactional store.
function withDurableStoreStub(MTK) {
  const old = MTK.Store;
  let runtime = '';
  let stats = null;
  const tasks = new Map();
  const siteCache = new Map();
  const getJob = async (key) => (await old.getAll('jobs')).find((job) => job.job_key === key);
  const current = async (fence) => {
    const job = await getJob(fence.jobKey);
    return Boolean(runtime === fence.runId && job?.status === 'running' && job.lease_owner === fence.owner
      && job.run_id === fence.runId && (!fence.tabId || job.active_tab_id === fence.tabId));
  };
  MTK.Store = {
    ...old, getJob,
    async beginRun(id, seed = {}, day) {
      runtime = id;
      stats = { ...(stats || seed), leads: Math.max(stats?.leads || 0, seed.leads || 0),
        jobs: Math.max(stats?.jobs || 0, seed.jobs || 0),
        daily: { date: day, leads: Math.max(stats?.daily?.date === day ? stats.daily.leads : 0,
          seed.daily?.date === day ? seed.daily.leads : 0) } };
      return structuredClone(stats);
    },
    async getStats() { return stats ? structuredClone(stats) : null; },
    isJobCurrent: current,
    async attachJobToRun(key, owner, runId, tabId) {
      const job = await getJob(key);
      if (runtime !== runId || job?.status !== 'running' || (job.lease_owner && job.lease_owner !== owner)) return null;
      return old.updateJob(key, { lease_owner: owner, run_id: runId, active_tab_id: tabId, lease_expires_at: Date.now() + 120_000 });
    },
    async updateJobIfOwner(key, owner, changes, runId) {
      const job = await getJob(key);
      if (job?.status !== 'running' || job.lease_owner !== owner || (runId && !(await current({ jobKey: key, owner, runId })))) return null;
      return old.updateJob(key, changes);
    },
    async claimNextJob(owner, now, runId) {
      const job = await old.claimNextJob?.(owner, now);
      if (job) await old.updateJob(job.job_key, { status: 'running', lease_owner: owner, run_id: runId, lease_expires_at: Date.now() + 120_000 });
      return job;
    },
    async saveLeadIfOwner(lead, fence, { discover, cap }) {
      if (!(await current(fence))) return null;
      const job = await getJob(fence.jobKey);
      const added = Boolean(discover && !(await old.getAll('leads')).some((row) => row.lead_key === lead.lead_key));
      if (added && stats.daily.leads >= cap) return { capReached: true, collected: job.collected, stats };
      if (discover && job.collected >= (job.target || 60)) return { targetReached: true, collected: job.collected, stats };
      const saved = await old.saveLead(lead);
      if (added) {
        stats.leads += 1;
        stats.daily.leads += 1;
        await old.updateJob(job.job_key, { collected: Number(job.collected || 0) + 1 });
      }
      return { lead: saved, added, collected: Number(job.collected || 0), stats: structuredClone(stats) };
    },
    async saveCheckpointIfOwner(fence, checkpoint) {
      return (await current(fence)) ? old.saveCheckpoint(fence.jobKey, checkpoint) : null;
    },
    async finishJobIfOwner(fence, changes) {
      if (!(await current(fence))) return null;
      stats.jobs += 1;
      return old.updateJob(fence.jobKey, changes);
    },
    // Phase 3 enrichment queue: an in-memory model of the task/site-cache store methods.
    async enqueueTask(task, { maxOpen = 200 } = {}) {
      const existing = tasks.get(task.task_id);
      if (existing && ['queued', 'leased'].includes(existing.status)) return { queued: false, reason: 'already_queued', task: existing };
      const open = [...tasks.values()].filter((entry) => ['queued', 'leased'].includes(entry.status)).length;
      if (open >= maxOpen) return { queued: false, reason: 'backpressure', open };
      const value = { attempts: 0, due_at: Date.now(), ...task, status: 'queued', lease_owner: '', lease_expires_at: 0, created_at: Date.now() };
      tasks.set(task.task_id, value);
      return { queued: true, task: structuredClone(value), open: open + 1 };
    },
    async claimNextTask(kind, owner, now = Date.now(), { leaseMs = 90_000 } = {}) {
      const due = [...tasks.values()].filter((entry) => entry.kind === kind && entry.status === 'queued' && entry.due_at <= now)
        .sort((a, b) => a.due_at - b.due_at);
      if (!due.length) return null;
      Object.assign(due[0], { status: 'leased', lease_owner: owner, lease_expires_at: now + leaseMs });
      return structuredClone(due[0]);
    },
    async finishTask(taskId, owner, changes, leadPatch = null) {
      const task = tasks.get(taskId);
      if (!task || task.status !== 'leased' || task.lease_owner !== owner) return null;
      let lead = null;
      if (leadPatch) {
        const existing = (await old.getAll('leads')).find((row) => row.lead_key === task.lead_key);
        if (existing) lead = await old.saveLead({ ...existing, ...leadPatch, field_sources: { ...(existing.field_sources || {}), ...(leadPatch.field_sources || {}) }, lead_key: existing.lead_key });
      }
      Object.assign(task, changes, { lease_owner: '', lease_expires_at: 0 });
      return { task: structuredClone(task), lead };
    },
    async releaseTasks() {
      let count = 0;
      for (const task of tasks.values()) if (task.status === 'leased') { Object.assign(task, { status: 'queued', lease_owner: '' }); count += 1; }
      return count;
    },
    async cancelTasksForJob(jobKey) {
      let count = 0;
      for (const task of tasks.values()) if (task.job_key === jobKey && ['queued', 'leased'].includes(task.status)) { Object.assign(task, { status: 'cancelled', lease_owner: '' }); count += 1; }
      return count;
    },
    async countOpenTasks() { return [...tasks.values()].filter((entry) => ['queued', 'leased'].includes(entry.status)).length; },
    async getTask(taskId) { return tasks.has(taskId) ? structuredClone(tasks.get(taskId)) : undefined; },
    async getLead(leadKey) { return (await old.getAll('leads')).find((row) => row.lead_key === leadKey); },
    async getSiteCache(site) { return siteCache.get(site); },
    async putSiteCache(entry) { siteCache.set(entry.site, structuredClone(entry)); return entry.site; },
    async findRelated() { return []; },
    async endRun(id, reason, blockedJob, blockedTab) {
      if (runtime !== id) return null;
      runtime = '';
      const jobs = (await old.getAll('jobs')).filter((job) => job.status === 'running');
      for (const job of jobs) await old.updateJob(job.job_key, {
        status: job.job_key === blockedJob ? 'paused' : 'queued',
        last_error: job.job_key === blockedJob ? 'block_detected' : reason === 'user' ? '' : reason,
        lease_owner: '', lease_expires_at: 0, active_tab_id: job.job_key === blockedJob ? blockedTab : null
      });
      return jobs;
    }
  };
  return MTK;
}

module.exports = { createChrome, eventSlot, loadSource, loadSources, loadScriptText, withDurableStoreStub };
