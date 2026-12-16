'use strict';

if (typeof importScripts === 'function') importScripts(
  'lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
  'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/parse-panel.js', 'lib/score.js', 'lib/export.js', 'lib/store.js'
);

(() => {
  const ALARM_NAME = 'mtk-collector-tick';
  const chromeApi = globalThis.chrome;
  const ownerPrefix = `worker-${Date.now().toString(36)}`;
  let ownerSequence = 0;
  let industriesPromise;
  let scoringConfigPromise;
  const dailyKey = () => `daily-${new Date().toISOString().slice(0, 10)}`;
  async function getConfig(filename, kind) {
    if (kind === 'industries') {
      industriesPromise ||= fetch(chromeApi.runtime.getURL(filename)).then((response) => response.json());
      return industriesPromise;
    }
    scoringConfigPromise ||= fetch(chromeApi.runtime.getURL(filename)).then((response) => response.json());
    return scoringConfigPromise;
  }
  async function scoreLead(lead) {
    const [industries, scoring] = await Promise.all([getConfig('config/industries.json', 'industries'), getConfig('config/scoring.json', 'scoring')]);
    return MTK.scoreLead(lead, industries, scoring);
  }
  async function ensureOffscreen() {
    if (!await chromeApi.offscreen.hasDocument()) await chromeApi.offscreen.createDocument({ url: 'offscreen.html', reasons: ['DOM_PARSER'], justification: 'Parse websites and create user-requested export downloads.' });
  }
  async function downloadFile(filename, mimeType, content) {
    await ensureOffscreen();
    return withTimeout(chromeApi.runtime.sendMessage({ target: 'offscreen', type: 'DOWNLOAD_FILE', filename, mimeType, content }), 20_000);
  }
  async function makeBackup() {
    const [leads, jobs, checkpoints, events, seen, local] = await Promise.all([
      MTK.Store.getAll('leads'), MTK.Store.getAll('jobs'), MTK.Store.getAll('checkpoints'), MTK.Store.getAll('events'), MTK.Store.getAll('seen'),
      chromeApi.storage.local.get(['settings', 'guard', 'stats'])
    ]);
    return MTK.createBackup({ leads, jobs, checkpoints, events, seen, settings: local.settings || {}, guard: local.guard || {}, stats: local.stats || {} });
  }
  async function dailyBackup() {
    const day = dailyKey();
    const local = await chromeApi.storage.local.get(['lastBackupDay']);
    if (local.lastBackupDay === day) return;
    const backup = await makeBackup();
    if (!backup.leads.length) return;
    const result = await downloadFile(`mtk-collector/backup-${day}.json`, 'application/json', JSON.stringify(backup));
    if (result?.ok) await chromeApi.storage.local.set({ lastBackupDay: day });
  }
  async function restoreBackup(value) {
    const backup = MTK.parseBackup(value);
    await stop('restore');
    await MTK.Store.clearAll();
    for (const lead of backup.leads) await MTK.Store.restoreRecord('leads', lead);
    for (const job of backup.jobs) await MTK.Store.restoreRecord('jobs', job);
    for (const checkpoint of backup.checkpoints || []) await MTK.Store.restoreRecord('checkpoints', checkpoint);
    for (const item of backup.events || []) await MTK.Store.restoreRecord('events', item);
    for (const item of backup.seen || []) await MTK.Store.restoreRecord('seen', item);
    await chromeApi.storage.local.set({ running: false, workers: [], settings: backup.settings || {}, guard: backup.guard || {}, stats: backup.stats || {} });
    await chromeApi.storage.local.remove(['lastBackupDay']);
    await event('backup_restored', { leads: backup.leads.length });
    return { ok: true, leads: backup.leads.length };
  }
  function scheduleDrive(delayMs) { setTimeout(() => void drive(), delayMs); }
  function withTimeout(promise, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('message_timeout')), timeoutMs);
      Promise.resolve(promise).then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
    });
  }

  async function state() { return chromeApi.storage.local.get(['running', 'workers', 'settings']); }
  async function event(type, details = {}) {
    try { await MTK.Store.addEvent({ type, details }); } catch (error) { console.error('event write failed', error); }
  }
  function searchUrl(job) {
    const query = `${job.keyword} in ${job.city}`;
    const offset = Math.max(0, Number(job.page || 1) - 1) * 20;
    return `https://www.google.com/search?q=${encodeURIComponent(query)}&udm=local&hl=en&gl=${encodeURIComponent(job.cc)}&start=${offset}`;
  }
  async function start(jobs = []) {
    const existing = new Set((await MTK.Store.getAll('jobs')).map((job) => job.job_key));
    for (const job of jobs) {
      const jobKey = job.job_key || MTK.jobKey(job);
      if (!existing.has(jobKey)) await MTK.Store.saveJob({ ...job, job_key: jobKey, status: 'queued', target: job.target || 60, collected: 0, page: 1, attempts: 0 });
    }
    await chromeApi.storage.local.set({ running: true });
    await event('start', { jobs: jobs.length });
    await drive();
    return { ok: true };
  }
  async function stop(reason = 'user') {
    await chromeApi.storage.local.set({ running: false, workers: [] });
    const allJobs = await MTK.Store.getAll('jobs');
    for (const job of allJobs.filter((entry) => entry.status === 'running')) await MTK.Store.updateJob(job.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, last_error: reason === 'user' ? '' : reason });
    const tabs = await chromeApi.tabs.query({});
    for (const tab of tabs) {
      const tracked = allJobs.some((job) => job.active_tab_id === tab.id);
      if (tracked) await chromeApi.tabs.remove(tab.id).catch(() => {});
    }
    await event('stop', { reason });
    return { ok: true };
  }
  async function blockDetected(tabId, job, guardState) {
    const result = MTK.recordBlock(guardState);
    await chromeApi.storage.local.set({ guard: result, running: false });
    await MTK.Store.updateJob(job.job_key, { status: 'paused', lease_owner: '', lease_expires_at: 0, last_error: 'block_detected', active_tab_id: tabId });
    await event('block', { tabId, job_key: job.job_key, cooldown_minutes: MTK.nextCooldown(result.strikes), stopForDay: result.stopForDay });
    const jobs = await MTK.Store.getAll('jobs');
    const tabs = await chromeApi.tabs.query({});
    for (const tab of tabs) {
      if (tab.id === tabId) continue;
      const otherJob = jobs.find((entry) => entry.active_tab_id === tab.id);
      if (otherJob) {
        await MTK.Store.updateJob(otherJob.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: 'paused_after_block' });
        await chromeApi.tabs.remove(tab.id).catch(() => {});
      }
    }
    await chromeApi.storage.local.set({ workers: [] });
  }
  async function resumeAfterHuman() {
    const local = await chromeApi.storage.local.get(['guard']);
    const guard = local.guard || {};
    const today = dailyKey();
    if (guard.cooldownUntil > Date.now()) return { ok: false, error: 'cooldown_active' };
    if (guard.stopForDay && guard.day === today) return { ok: false, error: 'daily_block_limit' };
    const jobs = await MTK.Store.getAll('jobs');
    const paused = jobs.filter((job) => job.status === 'paused' && job.last_error === 'block_detected');
    for (const job of paused) await MTK.Store.updateJob(job.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: '' });
    await chromeApi.storage.local.set({ guard: { ...guard, stopForDay: false, requiresHuman: false }, running: true });
    await event('human_resumed', { jobs: paused.length });
    await drive();
    return { ok: true };
  }
  async function websiteGuardState() {
    const day = dailyKey();
    const local = await chromeApi.storage.local.get(['websiteGuard']);
    const guard = local.websiteGuard?.day === day ? local.websiteGuard : { day, blocks: 0 };
    return guard;
  }
  // A block on a third-party business website is NOT a Google block: it must not start the
  // Google cooldown ladder or count toward the daily block cap. We count soft blocks per day
  // and simply stop website enrichment for the day after three of them.
  async function recordWebsiteBlock(record) {
    const guard = await websiteGuardState();
    guard.blocks = Number(guard.blocks || 0) + 1;
    await chromeApi.storage.local.set({ websiteGuard: guard });
    await event('website_block', { lead_key: record.lead_key || '', blocks: guard.blocks, enrichment_disabled: guard.blocks >= 3 });
    return guard;
  }
  async function websiteEnrichmentEnabled() {
    const guard = await websiteGuardState();
    return Number(guard.blocks || 0) < 3;
  }
  async function enrichWebsite(record, tabId, job) {
    const stored = await chromeApi.storage.local.get(['settings']);
    if (!stored.settings?.websiteEnrichment || !record.website || record.email || record.email_list?.length) return record;
    if (!await websiteEnrichmentEnabled()) return record;
    const granted = await chromeApi.permissions.contains({ origins: ['https://*/*'] });
    if (!granted) { await event('website_permission_missing', { lead_key: record.lead_key }); return record; }
    if (!await chromeApi.offscreen.hasDocument()) {
      await chromeApi.offscreen.createDocument({ url: 'offscreen.html', reasons: ['DOM_PARSER'], justification: 'Parse the business website HTML selected by the user for public contact details.' });
    }
    try {
      const result = await withTimeout(chromeApi.runtime.sendMessage({ target: 'offscreen', type: 'ENRICH_WEBSITE', website: record.website }), 60_000);
      if (result?.blocked) {
        await recordWebsiteBlock(record);
        const blocked = { ...record, stages: { ...(record.stages || {}), website: 'blocked' } };
        await MTK.Store.saveLead(blocked);
        return blocked;
      }
      if (!result?.ok) {
        await event('website_failed', { lead_key: record.lead_key, reason: result?.reason || 'no_offscreen_response' });
        const failed = { ...record, stages: { ...(record.stages || {}), website: 'failed' } };
        await MTK.Store.saveLead(failed);
        return failed;
      }
      const { ok: _ok, ...websiteData } = result;
      const now = new Date().toISOString();
      const enriched = { ...record, ...websiteData, has_online_booking: Boolean(result.booking_providers?.length), booking_provider: result.booking_providers?.[0] || '', last_seen: now, last_verified_at: now, freshness: 'fresh', stages: { ...(record.stages || {}), website: 'done' } };
      enriched.field_sources = { ...(record.field_sources || {}) };
      for (const field of ['email', 'email_list', 'whatsapp_link', 'social_links', 'website_alive']) {
        if (result[field] != null && result[field] !== '' && (!Array.isArray(result[field]) || result[field].length)) enriched.field_sources[field] = { v: result[field], src: 'website', at: now, conf: 0.95 };
      }
      enriched.confidence = enriched.phone && enriched.website_alive === 'yes' ? 0.95 : enriched.confidence;
      await MTK.Store.saveLead(enriched);
      return enriched;
    } catch (error) {
      await event('website_failed', { lead_key: record.lead_key, reason: error.message || 'website_stage_error' });
      return { ...record, stages: { ...(record.stages || {}), website: 'failed' } };
    }
  }
  async function collectPage(tabId, job, response) {
    if (!response || response.error) {
      await MTK.Store.updateJob(job.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: response?.error || 'no_content_response' });
      await chromeApi.tabs.remove(tabId).catch(() => {});
      await chromeApi.storage.local.set({ workers: ((await chromeApi.storage.local.get(['workers'])).workers || []).filter((worker) => worker.tabId !== tabId) });
      await event('content_error', { job_key: job.job_key, error: response?.error || 'no_content_response' });
      return;
    }
    if (response.blocked) {
      const local = await chromeApi.storage.local.get(['guard']);
      await blockDetected(tabId, job, local.guard || {});
      return;
    }
    if (response.drift) {
      await MTK.Store.updateJob(job.job_key, { status: 'paused', lease_owner: '', lease_expires_at: 0, active_tab_id: tabId, last_error: 'parser_drift' });
      await chromeApi.storage.local.set({ workers: ((await chromeApi.storage.local.get(['workers'])).workers || []).filter((worker) => worker.tabId !== tabId) });
      await event('parser_drift', { job_key: job.job_key, card_count: response.cardCount || 0 });
      return;
    }
    const hits = response.selectorHits || {};
    const driftSignals = Object.entries(hits).filter(([, index]) => Number(index) > 0);
    if (driftSignals.length) await event('selector_fallback', { job_key: job.job_key, ...Object.fromEntries(driftSignals) });
    let collected = Number(job.collected || 0);
    let pageAdded = 0;
    const settings = (await chromeApi.storage.local.get(['settings'])).settings || {};
    const pageIds = (response.records || []).map((record) => record.place_id).filter(Boolean);
    const previousIds = job.last_page_ids || [];
    const overlap = pageIds.length ? pageIds.filter((placeId) => previousIds.includes(placeId)).length / Math.max(1, previousIds.length) : 0;
    const repeatedPage = previousIds.length > 0 && overlap >= 0.7;
    const savedRecords = [];
    for (const raw of response.records || []) {
      if (raw.sponsored && !settings.includeSponsored) continue;
      const cardIndex = raw.card_index;
      const record = { ...raw, country_code: job.cc, city: job.city, region: job.region || '', collected_from_country: settings.collectedFromCountry || '', last_seen: new Date().toISOString(), freshness: 'unverified' };
      delete record.card_index;
      record.confidence = record.phone ? 0.75 : (record.name && record.address ? 0.5 : 0.4);
      record.field_sources = Object.fromEntries(['name', 'category', 'rating', 'review_count', 'address', 'phone', 'place_id', 'cid', 'lat', 'lon'].filter((field) => record[field] != null && record[field] !== '').map((field) => [field, { v: record[field], src: 'card', at: record.last_seen, conf: 0.85 }]));
      if (record.phone) {
        const parsedPhone = MTK.parsePhone(record.phone, job.cc);
        record.phone_e164 = parsedPhone.e164;
        record.phone_type = parsedPhone.type;
      }
      const duplicate = await MTK.Store.findDuplicate(record);
      if (duplicate) record.lead_key = duplicate.lead_key;
      else record.lead_key = await MTK.leadKey(record);
      const saved = await MTK.Store.saveLead(record);
      if (record.place_id) await MTK.Store.markSeen(record.place_id);
      savedRecords.push({ record: saved, cardIndex });
      if (!duplicate) { collected += 1; pageAdded += 1; }
    }
    let panelCount = 0;
    for (const entry of savedRecords) {
      if (panelCount >= 8 || !MTK.panelWorthOpening(entry.record)) continue;
      panelCount += 1;
      await new Promise((resolve) => setTimeout(resolve, MTK.randomGap()));
      try {
        const panelResult = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'READ_PANEL', cardIndex: entry.cardIndex, name: entry.record.name }), 10_000);
        if (panelResult?.blocked) {
          const local = await chromeApi.storage.local.get(['guard']);
          await blockDetected(tabId, job, local.guard || {});
          return;
        }
        if (!panelResult?.panel) {
          await event('panel_skipped', { job_key: job.job_key, reason: panelResult?.error || 'panel_not_verified' });
          continue;
        }
        const panel = panelResult.panel;
        const enriched = { ...entry.record, field_sources: { ...(entry.record.field_sources || {}), ...(panel.field_sources || {}) }, stages: { ...(entry.record.stages || {}), panel: 'done' } };
        for (const field of ['name', 'category', 'address', 'phone', 'website', 'hours', 'plus_code', 'cid', 'place_id', 'closed', 'lat', 'lon']) {
          const oldSource = entry.record.field_sources?.[field] || {};
          const newSource = panel.field_sources?.[field] || {};
          if (panel[field] && (!enriched[field] || (Number(newSource.conf || 0) >= Number(oldSource.conf || 0) && (Date.parse(newSource.at || '') || 0) >= (Date.parse(oldSource.at || '') || 0)))) enriched[field] = panel[field];
        }
        enriched.has_website = enriched.website ? 'yes' : 'no';
        if (enriched.phone) {
          const parsedPhone = MTK.parsePhone(enriched.phone, job.cc);
          enriched.phone_e164 = parsedPhone.e164 || enriched.phone_e164 || '';
          enriched.phone_type = parsedPhone.type;
        }
        enriched.confidence = enriched.website && enriched.phone ? 0.95 : enriched.phone ? 0.85 : enriched.confidence;
        // A verified panel read is direct evidence the listing is live: promote freshness so
        // the lead passes the export gate instead of being stuck at 'unverified'.
        enriched.freshness = 'fresh';
        enriched.last_verified_at = new Date().toISOString();
        await MTK.Store.saveLead(enriched);
        entry.record = enriched;
      } catch (error) {
        await event('panel_skipped', { job_key: job.job_key, reason: error.message });
      }
    }
    for (const entry of savedRecords) {
      const enriched = await enrichWebsite(entry.record, tabId, job);
      entry.record = enriched;
      entry.record = await scoreLead(enriched);
      await MTK.Store.saveLead(entry.record);
    }
    const nextPage = Number(job.page || 1) + 1;
    const emptyPages = pageAdded === 0 ? Number(job.empty_pages || 0) + 1 : 0;
    await MTK.Store.saveCheckpoint(job.job_key, { page: Number(job.page || 1), index: Number(response.cardCount || 0) });
    const done = collected >= Number(job.target || 60) || !response.hasNext || repeatedPage || emptyPages >= 3;
    await MTK.Store.updateJob(job.job_key, { collected, empty_pages: emptyPages, last_page_ids: pageIds, page: done ? Number(job.page || 1) : nextPage, status: done ? 'done' : 'running', lease_owner: done ? '' : job.lease_owner, lease_expires_at: done ? 0 : Date.now() + 120_000, active_tab_id: done ? null : tabId, last_error: repeatedPage ? 'repeated_page_end' : '' });
    const stats = await chromeApi.storage.local.get(['stats']);
    const delta = Math.max(0, collected - Number(job.collected || 0));
    const daily = stats.stats?.daily?.date === dailyKey() ? stats.stats.daily : { date: dailyKey(), leads: 0 };
    await chromeApi.storage.local.set({ stats: { ...(stats.stats || {}), leads: (stats.stats?.leads || 0) + delta, jobs: (stats.stats?.jobs || 0) + (done ? 1 : 0), daily: { ...daily, leads: daily.leads + delta } } });
    if (done) {
      await chromeApi.storage.local.set({ workers: ((await chromeApi.storage.local.get(['workers'])).workers || []).filter((worker) => worker.tabId !== tabId) });
      await chromeApi.tabs.remove(tabId).catch(() => {});
      await event('job_done', { job_key: job.job_key, collected });
      await drive();
    } else {
      const workers = (await chromeApi.storage.local.get(['workers'])).workers || [];
      const gap = MTK.randomGap();
      await chromeApi.storage.local.set({ workers: workers.map((worker) => worker.tabId === tabId ? { ...worker, nextActionAt: Date.now() + gap, nextPage: nextPage } : worker) });
      scheduleDrive(gap);
    }
  }
  async function scanTab(tabId, job) {
    const tabUrl = (await chromeApi.tabs.get(tabId)).url || '';
    const currentWorkers = (await chromeApi.storage.local.get(['workers'])).workers || [];
    const currentWorker = currentWorkers.find((worker) => worker.tabId === tabId);
    if (currentWorker?.scanning) return;
    if (currentWorker) await chromeApi.storage.local.set({ workers: currentWorkers.map((worker) => worker.tabId === tabId ? { ...worker, scanning: true } : worker) });
    try {
      const response = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'SCAN_PAGE', query: { keyword: job.keyword, city: job.city, cc: job.cc, page: job.page, url: tabUrl } }));
      await collectPage(tabId, job, response);
    } catch (error) {
      try {
        await chromeApi.scripting.executeScript({ target: { tabId }, files: ['shared.js', 'lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'lib/parse-panel.js', 'content.js'] });
        const response = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'SCAN_PAGE', query: { keyword: job.keyword, city: job.city, cc: job.cc, page: job.page, url: tabUrl } }));
        await collectPage(tabId, job, response);
      } catch (retryError) {
        await MTK.Store.updateJob(job.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: retryError.message });
        await chromeApi.tabs.remove(tabId).catch(() => {});
        await chromeApi.storage.local.set({ workers: ((await chromeApi.storage.local.get(['workers'])).workers || []).filter((worker) => worker.tabId !== tabId) });
        await event('content_unavailable', { job_key: job.job_key, reason: retryError.message });
      }
    } finally {
      const latestWorkers = (await chromeApi.storage.local.get(['workers'])).workers || [];
      if (latestWorkers.some((worker) => worker.tabId === tabId)) {
        await chromeApi.storage.local.set({ workers: latestWorkers.map((worker) => worker.tabId === tabId ? { ...worker, scanning: false } : worker) });
      }
    }
  }
  async function drive() {
    const current = await state();
    if (!current.running) return;
    const local = await chromeApi.storage.local.get(['guard', 'stats', 'workers']);
    let guard = local.guard || {};
    const todayKey = dailyKey();
    if (guard.day !== todayKey && guard.stopForDay) {
      guard = { ...guard, day: todayKey, blocksToday: 0, stopForDay: false };
      await chromeApi.storage.local.set({ guard });
    }
    if (Number(guard.cooldownUntil || 0) > Date.now() || guard.stopForDay || guard.requiresHuman) return;
    const daily = local.stats?.daily || {};
    const today = daily.date === dailyKey() ? daily : { date: dailyKey(), leads: 0 };
    if (Number(today.leads || 0) >= MTK.GUARD_DEFAULTS.dailyLeadCap) {
      await chromeApi.storage.local.set({ running: false });
      await event('daily_cap', { cap: MTK.GUARD_DEFAULTS.dailyLeadCap });
      return;
    }
    const workers = local.workers || [];
    for (const worker of workers) {
      const jobs = await MTK.Store.getAll('jobs');
      const job = jobs.find((entry) => entry.job_key === worker.job_key);
      if (!job) continue;
      try {
        const tab = await chromeApi.tabs.get(worker.tabId);
        if (tab.discarded) await chromeApi.tabs.update(worker.tabId, { url: tab.url, active: false });
        await MTK.Store.updateJob(job.job_key, { heartbeat_at: Date.now(), lease_expires_at: Date.now() + 120_000, lease_owner: worker.owner });
        if (worker.nextActionAt && worker.nextActionAt <= Date.now()) {
          const response = await withTimeout(chromeApi.tabs.sendMessage(worker.tabId, { type: 'NEXT_PAGE' }));
          if (!response?.ok) throw new Error(response?.error || 'pagination_not_verified');
          const currentWorkers = (await chromeApi.storage.local.get(['workers'])).workers || [];
          await chromeApi.storage.local.set({ workers: currentWorkers.map((entry) => entry.tabId === worker.tabId ? { ...entry, nextActionAt: 0 } : entry) });
          await scanTab(worker.tabId, job);
        }
      } catch (error) {
        await MTK.Store.updateJob(job.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: error.message || 'tab_unavailable' });
        await chromeApi.tabs.remove(worker.tabId).catch(() => {});
        const currentWorkers = (await chromeApi.storage.local.get(['workers'])).workers || [];
        await chromeApi.storage.local.set({ workers: currentWorkers.filter((entry) => entry.tabId !== worker.tabId) });
        await event('tab_reaped', { job_key: worker.job_key, reason: error.message || 'tab_unavailable' });
      }
    }
    const refreshed = (await chromeApi.storage.local.get(['workers'])).workers || [];
    while (refreshed.length < MTK.GUARD_DEFAULTS.maxTabs) {
      const owner = `${ownerPrefix}-${++ownerSequence}`;
      const job = await MTK.Store.claimNextJob(owner);
      if (!job) break;
      const tab = await chromeApi.tabs.create({ url: searchUrl(job), active: false });
      job.active_tab_id = tab.id;
      await MTK.Store.updateJob(job.job_key, { active_tab_id: tab.id });
      refreshed.push({ tabId: tab.id, job_key: job.job_key, owner, nextActionAt: 0 });
      await chromeApi.storage.local.set({ workers: refreshed });
    }
  }
  async function handleMessage(message, sender, sendResponse) {
    try {
      if (!message || typeof message.type !== 'string') return sendResponse({ ok: false, error: 'invalid_message' });
      if (message.type === 'PING') return sendResponse({ ok: true, version: '0.1.0' });
      if (message.type === 'GET_STATE') {
        const stored = await chromeApi.storage.local.get(['running', 'stats', 'settings', 'guard', 'workers']);
        const [leads, jobs, events] = await Promise.all([MTK.Store.getAll('leads'), MTK.Store.getAll('jobs'), MTK.Store.getAll('events')]);
        return sendResponse({ ok: true, ...stored, counts: { leads: leads.length, jobs: jobs.length, queued: jobs.filter((job) => job.status === 'queued').length, phones: leads.filter((lead) => Boolean(lead.phone || lead.phone_e164)).length, websites: leads.filter((lead) => Boolean(lead.website) || lead.has_website === 'yes').length, emails: leads.filter((lead) => Boolean(lead.email) || Boolean(lead.email_list?.length)).length }, events: events.slice(-50) });
      }
      if (message.type === 'ADD_JOBS') {
        const existing = new Set((await MTK.Store.getAll('jobs')).map((job) => job.job_key));
        let added = 0;
        for (const job of message.jobs || []) {
          const jobKey = job.job_key || MTK.jobKey(job);
          if (existing.has(jobKey)) continue;
          await MTK.Store.saveJob({ ...job, job_key: jobKey, status: 'queued', target: job.target || 60, collected: 0, page: 1, attempts: 0 });
          added += 1;
        }
        await event('queue_added', { count: added });
        return sendResponse({ ok: true });
      }
      if (message.type === 'START') return sendResponse(await start(message.jobs || []));
      if (message.type === 'STOP') return sendResponse(await stop());
      if (message.type === 'EXPORT_CSV') {
        const [leads, local, industries, scoring] = await Promise.all([MTK.Store.getAll('leads'), chromeApi.storage.local.get(['settings']), getConfig('config/industries.json', 'industries'), getConfig('config/scoring.json', 'scoring')]);
        const content = MTK.toCsv(leads, { doNotContact: local.settings?.doNotContact || [], industries, scoringConfig: scoring, includeUnverified: Boolean(message.includeUnverified) });
        const filename = `mtk-collector/leads-${new Date().toISOString().slice(0, 10)}.csv`;
        const result = await downloadFile(filename, 'text/csv;charset=utf-8', content);
        return sendResponse({ ok: Boolean(result?.ok), filename, rows: Math.max(0, content.trimEnd().split(/\r?\n/).length - 1), error: result?.error || '' });
      }
      if (message.type === 'EXPORT_JSON') {
        const backup = await makeBackup();
        const filename = `mtk-collector/backup-${new Date().toISOString().slice(0, 10)}.json`;
        const result = await downloadFile(filename, 'application/json', JSON.stringify(backup));
        return sendResponse({ ok: Boolean(result?.ok), filename, leads: backup.leads.length, error: result?.error || '' });
      }
      if (message.type === 'RESTORE_BACKUP') return sendResponse(await restoreBackup(message.backup));
      if (message.type === 'RESUME_AFTER_HUMAN') return sendResponse(await resumeAfterHuman());
      if (message.type === 'PAGE_READY') {
        const workers = (await chromeApi.storage.local.get(['workers'])).workers || [];
        const worker = workers.find((entry) => entry.tabId === sender.tab?.id);
        if (worker) {
          const job = (await MTK.Store.getAll('jobs')).find((entry) => entry.job_key === worker.job_key);
          if (job) await scanTab(sender.tab.id, job);
        }
        return sendResponse({ ok: true });
      }
      return sendResponse({ ok: false, error: 'unsupported_message' });
    } catch (error) {
      await event('message_error', { type: message?.type, reason: error.message });
      return sendResponse({ ok: false, error: error.message || 'internal_error' });
    }
  }
  chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.target === 'offscreen') return false;
    void handleMessage(message, sender, sendResponse);
    return true;
  });
  chromeApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete' || !/^https:\/\/(www\.)?google\.com\//.test(tab.url || '')) return;
    void chromeApi.storage.local.get(['workers']).then(async ({ workers = [] }) => {
      const worker = workers.find((entry) => entry.tabId === tabId);
      if (!worker) return;
      const job = (await MTK.Store.getAll('jobs')).find((entry) => entry.job_key === worker.job_key);
      if (job) await scanTab(tabId, job);
    });
  });
  chromeApi.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) void drive();
    if (alarm.name === 'mtk-collector-daily-backup') void dailyBackup();
  });
  chromeApi.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    void chromeApi.storage.local.get(['workers']).then(async ({ workers = [] }) => {
      const worker = workers.find((entry) => entry.tabId === removedTabId);
      if (!worker) return;
      await chromeApi.storage.local.set({ workers: workers.map((entry) => entry.tabId === removedTabId ? { ...entry, tabId: addedTabId } : entry) });
      const job = (await MTK.Store.getAll('jobs')).find((entry) => entry.job_key === worker.job_key);
      if (job) await MTK.Store.updateJob(job.job_key, { active_tab_id: addedTabId });
    });
  });
  chromeApi.tabs.onRemoved.addListener((tabId) => {
    void chromeApi.storage.local.get(['workers']).then(async ({ workers = [] }) => {
      const worker = workers.find((entry) => entry.tabId === tabId);
      if (!worker) return;
      await chromeApi.storage.local.set({ workers: workers.filter((entry) => entry.tabId !== tabId) });
      const jobs = await MTK.Store.getAll('jobs');
      const job = jobs.find((entry) => entry.job_key === worker.job_key);
      if (job?.status === 'running') await MTK.Store.updateJob(job.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: 'tab_closed' });
    });
  });
  async function initialize() {
    await chromeApi.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
    await chromeApi.alarms.create('mtk-collector-daily-backup', { periodInMinutes: 1440 });
    await chromeApi.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    await dailyBackup();
  }
  chromeApi.runtime.onInstalled.addListener(() => void initialize());
  chromeApi.runtime.onStartup.addListener(() => void initialize());
  void initialize();
})();
