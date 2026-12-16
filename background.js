'use strict';

if (typeof importScripts === 'function') importScripts(
  'lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
  'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/compliance.js', 'lib/parse-panel.js',
  'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js'
);

(() => {
  const ALARM_NAME = 'mtk-collector-tick';
  const VERSION = '1.1.0'; // keep in sync with manifest.json
  const chromeApi = globalThis.chrome;
  const ownerPrefix = `worker-${Date.now().toString(36)}`;
  let ownerSequence = 0;
  const activeScans = new Set();
  let offscreenInFlight = null;
  let restoring = false;
  let activeDrives = 0;
  let activeMutations = 0;
  let drainInFlight = null;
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
    if (!offscreenInFlight) offscreenInFlight = (async () => {
      if (!chromeApi.offscreen?.createDocument) throw new Error('offscreen_unavailable');
      let exists;
      if (chromeApi.offscreen.hasDocument) exists = await chromeApi.offscreen.hasDocument();
      else if (chromeApi.runtime.getContexts) exists = (await chromeApi.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [chromeApi.runtime.getURL('offscreen.html')]
      })).length > 0;
      else if (globalThis.clients?.matchAll) exists = (await globalThis.clients.matchAll()).some((client) =>
        client.url === chromeApi.runtime.getURL('offscreen.html'));
      else throw new Error('offscreen_detection_unavailable');
      if (!exists) await chromeApi.offscreen.createDocument({ url: 'offscreen.html', reasons: ['DOM_PARSER', 'BLOBS'],
        justification: 'Parse public business HTML and create Blob URLs for collector downloads.' });
    })().finally(() => { offscreenInFlight = null; });
    return offscreenInFlight;
  }
  async function releaseDownload(details) {
    try {
      await chromeApi.runtime.sendMessage({ target: 'offscreen', type: 'RELEASE_DOWNLOAD_URL', ...details });
    } catch (_) { /* the offscreen document may already have closed */ }
  }
  async function downloadFile(filename, mimeType, content) {
    if (!/^mtk-collector\/[a-z0-9._-]+$/i.test(String(filename || ''))) return { ok: false, error: 'invalid_filename' };
    if (!chromeApi.downloads?.download || !chromeApi.downloads?.search) return { ok: false, error: 'downloads_unavailable' };
    await ensureOffscreen();
    const created = await withTimeout(chromeApi.runtime.sendMessage({ target: 'offscreen', type: 'CREATE_DOWNLOAD_URL', filename, mimeType, content }));
    if (!created?.ok || !String(created.url).startsWith('blob:')) return { ok: false, error: created?.error || 'download_url_failed' };
    try {
      // Only the worker has chrome.downloads; offscreen contexts only have runtime.
      const id = await chromeApi.downloads.download({ url: created.url, filename, saveAs: false });
      const attached = await withTimeout(chromeApi.runtime.sendMessage({ target: 'offscreen', type: 'ATTACH_DOWNLOAD_ID', url: created.url, id }));
      if (!attached?.ok) throw new Error(attached?.error || 'download_tracking_failed');
      // A small Blob download may finish before ATTACH_DOWNLOAD_ID/onChanged.
      const [download] = await chromeApi.downloads.search({ id });
      if (['complete', 'interrupted'].includes(download?.state)) await releaseDownload({ id });
      return { ok: true, id };
    } catch (error) {
      await releaseDownload({ url: created.url });
      return { ok: false, error: error?.message || 'download_failed' };
    }
  }
  chromeApi.downloads?.onChanged?.addListener((delta) => {
    if (['complete', 'interrupted'].includes(delta.state?.current)) void releaseDownload({ id: delta.id });
  });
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
    if (restoring || activeScans.size || activeDrives || activeMutations || drainInFlight) return { ok: false, error: 'restore_busy_stop_and_wait' };
    restoring = true;
    try {
      const current = await chromeApi.storage.local.get(['running', 'workers', 'settings']);
      if (current.running || current.workers?.length) return { ok: false, error: 'restore_requires_stopped_collection' };
      // A secret-free pre-restore snapshot protects data across settings/IDB boundaries.
      const before = await makeBackup();
      const recovery = await downloadFile(`mtk-collector/pre-restore-${Date.now()}.json`, 'application/json', JSON.stringify(before));
      if (!recovery.ok) return { ok: false, error: `pre_restore_backup_failed: ${recovery.error}` };
      const restoredSettings = { ...(backup.settings || {}) };
      if (current.settings?.crm?.token) restoredSettings.crm = { ...current.settings.crm };
      // All database replacement and sent-history removal commit together. Never swallow
      // an outbox read error or clear pending work to restore it one row at a time.
      const undeliveredKept = await MTK.Store.replaceFromBackup(backup);
      await chromeApi.storage.local.set({ running: false, workers: [], settings: restoredSettings,
        guard: backup.guard || {}, stats: backup.stats || {} });
      await chromeApi.storage.local.remove(['lastBackupDay']);
      await event('backup_restored', { leads: backup.leads.length, undelivered_kept: undeliveredKept });
      return { ok: true, leads: backup.leads.length, undeliveredKept, crmTokenNeeded: !restoredSettings.crm?.token };
    } finally { restoring = false; }
  }
  function scheduleDrive(delayMs) {
    const timer = setTimeout(() => void drive(), delayMs);
    if (typeof timer.unref === 'function') timer.unref();
  }
  function withTimeout(promise, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('message_timeout')), timeoutMs);
      Promise.resolve(promise).then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
    });
  }
  async function isRunning() {
    try { return (await chromeApi.storage.local.get(['running'])).running === true; } catch (_) { return true; }
  }
  // Every pacing sleep resolves early the moment `running` flips false, so STOP is instant
  // even in the middle of a long 60-120s breather or a panel sequence.
  function abortableSleep(ms, intervalMs = 400) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const timer = setInterval(async () => {
        const elapsed = Date.now() - startedAt;
        if (!(await isRunning()) || elapsed >= ms) { clearInterval(timer); resolve(); return; }
      }, Math.max(25, Math.min(intervalMs, ms || intervalMs)));
      if (typeof timer.unref === 'function') timer.unref();
    });
  }
  // Tab operations race tab drags and window-close gestures (Eclair's tabsCall lesson):
  // retry a couple of times before treating the tab as gone.
  async function withTabRetry(operation, attempts = 3) {
    let lastError = new Error('tab_operation_failed');
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try { return await operation(); } catch (error) { lastError = error; await new Promise((resolve) => setTimeout(resolve, 120 * (attempt + 1))); }
    }
    throw lastError;
  }

  // --- Challenge UX engine (Phase B1) -------------------------------------------
  // Ported discipline from Eclair: a block page gets a desktop notification, a toolbar
  // badge, a sidepanel banner, a persisted challenge log, and a 3s watcher that verifies
  // the human's solve with two consecutive clean polls before trusting it. Solved pages
  // are read as-is afterwards; they are never reloaded.
  const CHALLENGE_NOTIFICATION_ID = 'mtk-collector-challenge';
  let challengeWatch = null;

  function setBadge(text) {
    try { void chromeApi.action?.setBadgeText?.({ text }); if (text) void chromeApi.action?.setBadgeBackgroundColor?.({ color: '#f59e0b' }); } catch (_) { /* badge is cosmetic */ }
  }
  async function appendChallengeLog(entry) {
    try {
      const local = await chromeApi.storage.local.get(['challengeLog']);
      const log = [...(local.challengeLog || []), entry].slice(-100);
      await chromeApi.storage.local.set({ challengeLog: log });
      return log;
    } catch (_) { return []; }
  }
  async function showChallengeNotification(challenge) {
    if (!chromeApi.notifications?.create) return;
    try {
      await chromeApi.notifications.create(CHALLENGE_NOTIFICATION_ID, {
        type: 'basic',
        iconUrl: chromeApi.runtime.getURL('icons/icon128.png'),
        title: 'MTK Collector paused',
        message: challenge.kind === 'consent'
          ? 'A Google consent page needs your confirmation in the tab.'
          : `A Google block page (${challenge.kind}) needs you in the tab. Cooldown ${challenge.cooldownMinutes} min.`,
        priority: 2,
        requireInteraction: true,
        buttons: [{ title: 'Open the tab' }, { title: 'Stop collection' }]
      });
    } catch (_) { /* notifications may be unavailable on the platform */ }
  }
  function stopChallengeWatch() {
    if (challengeWatch?.timer) clearTimeout(challengeWatch.timer);
    challengeWatch = null;
  }
  // Polls the interrupted tab until two consecutive clean checks confirm the human solved
  // the challenge (or 5 minutes elapse). The solve is recorded but the deliberate
  // "resume" click and the cooldown ladder still apply.
  function startChallengeWatch(tabId, jobKey, options = {}) {
    stopChallengeWatch();
    const pollMs = Number(options.pollMs || globalThis.MTK_CHALLENGE_POLL_MS || 3000);
    const timeoutMs = Number(options.timeoutMs || 5 * 60_000);
    const watch = { tabId, jobKey, startedAt: Date.now(), okStreak: 0, timer: 0 };
    challengeWatch = watch;
    const poll = async () => {
      if (challengeWatch !== watch) return;
      try {
        if (Date.now() - watch.startedAt >= timeoutMs) { stopChallengeWatch(); return; }
        const status = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'CHALLENGE_STATUS' }), 10_000).catch(() => null);
        if (!status) { stopChallengeWatch(); return; } // tab closed or content gone
        if (status.blocked) {
          watch.okStreak = 0;
        } else {
          watch.okStreak += 1;
          if (watch.okStreak >= 2) {
            const local = await chromeApi.storage.local.get(['guard']);
            const guard = local.guard || {};
            if (guard.requiresHuman) {
              const solvedAt = new Date().toISOString();
              await chromeApi.storage.local.set({ guard: { ...guard, challenge: { ...(guard.challenge || {}), solvedAt, resolvedBy: 'auto_detected' } } });
              await appendChallengeLog({ at: solvedAt, event: 'solved', resolved_by: 'auto_detected', job_key: jobKey });
              setBadge('');
              try { await chromeApi.notifications?.clear?.(CHALLENGE_NOTIFICATION_ID); } catch (_) { /* best effort */ }
              await event('challenge_solved_detected', { tabId });
            }
            stopChallengeWatch();
            return;
          }
        }
        watch.timer = setTimeout(() => void poll(), pollMs);
        if (typeof watch.timer.unref === 'function') watch.timer.unref();
      } catch (_) { stopChallengeWatch(); }
    };
    watch.timer = setTimeout(() => void poll(), pollMs);
    if (typeof watch.timer.unref === 'function') watch.timer.unref();
    return watch;
  }
  // Register once: notification buttons let the human jump to the tab or bail out.
  try {
    chromeApi.notifications?.onButtonClicked?.addListener?.((notificationId, buttonIndex) => {
      void (async () => {
        if (notificationId !== CHALLENGE_NOTIFICATION_ID) return;
        const local = await chromeApi.storage.local.get(['guard']);
        if (buttonIndex === 0) {
          const tabId = local.guard?.challenge?.tabId;
          if (tabId) await chromeApi.tabs.update(tabId, { active: true }).catch(() => {});
        } else {
          await stop('notification');
        }
      })();
    });
    chromeApi.notifications?.onClicked?.addListener?.((notificationId) => {
      void (async () => {
        if (notificationId !== CHALLENGE_NOTIFICATION_ID) return;
        const tabId = (await chromeApi.storage.local.get(['guard'])).guard?.challenge?.tabId;
        if (tabId) await chromeApi.tabs.update(tabId, { active: true }).catch(() => {});
      })();
    });
  } catch (_) { /* notification listeners are optional */ }

  async function state() { return chromeApi.storage.local.get(['running', 'workers', 'settings']); }
  async function event(type, details = {}) {
    try { await MTK.Store.addEvent({ type, details }); } catch (error) { console.error('event write failed', error); }
  }
  // --- CRM sync outbox (Phase D1) ---------------------------------------------------
  // Queue → persist → drain. Entries carry a frozen payload snapshot so a lead edited
  // after queuing never sends different data on retry; client_ref (lead_key) makes a
  // resend the same row on the CRM side, so the whole flow is idempotent.
  async function crmSettings() {
    const local = await chromeApi.storage.local.get(['settings']);
    return { baseUrl: local.settings?.crm?.baseUrl || '', token: local.settings?.crm?.token || '', version: VERSION };
  }
  async function queueForSync(leadKeys) {
    if (!MTK.Sync?.mapsItem) return 0;
    const keys = new Set((leadKeys || []).map(String).filter(Boolean));
    if (!keys.size) return 0;
    const leads = await MTK.Store.getAll('leads');
    let queued = 0;
    for (const lead of leads) {
      const key = String(lead.lead_key || '');
      if (!keys.has(key)) continue;
      // A re-queue refreshes the payload snapshot but keeps the attempt ladder: a human
      // hammering "Sync now" must not reset the exponential backoff.
      await MTK.Store.queueOutboxEntry(key, MTK.Sync.mapsItem(lead));
      queued += 1;
    }
    if (queued) await event('crm_queued', { queued });
    return queued;
  }
  function drainOutbox(options = {}) {
    if (restoring) return Promise.resolve({ ok: false, error: 'restore_in_progress', sent: 0, failed: 0 });
    if (!drainInFlight) drainInFlight = drainOutboxOnce(options).finally(() => { drainInFlight = null; });
    return drainInFlight;
  }
  async function drainOutboxOnce({ force = false } = {}) {
    if (!MTK.Sync?.sendBatch) return { ok: false, error: 'sync_unavailable', sent: 0, failed: 0 };
    const crm = await crmSettings();
    if (!crm.baseUrl || !crm.token) return { ok: false, error: 'not_configured', sent: 0, failed: 0 };
    const batchSize = Number(MTK.Sync.SYNC_BATCH) || 10;
    const maxAttempts = Number(MTK.Sync.MAX_ATTEMPTS) || 8;
    const now = Date.now();
    const due = (await MTK.Store.getAll('outbox'))
      .filter((entry) => entry && entry.payload && entry.status !== 'sent' && entry.status !== 'auth_error')
      .filter((entry) => force || (Number(entry.attempts || 0) < maxAttempts && Number(entry.next_attempt_at || 0) <= now))
      .sort((a, b) => Number(a.queued_at || 0) - Number(b.queued_at || 0))
      .slice(0, batchSize * 10);
    let sent = 0;
    let failed = 0;
    for (let index = 0; index < due.length; index += batchSize) {
      const batch = due.slice(index, index + batchSize);
      try {
        const result = await MTK.Sync.sendBatch(crm, batch.map((entry) => entry.payload), 'maps sync');
        // Inserted and duplicates both mean the CRM holds the row; a resend of the same
        // lead_key is a no-op upsert either way.
        let acknowledged = 0;
        for (const entry of batch) {
          if (await MTK.Store.updateOutboxIfCurrent(entry, { status: 'sent', sent_at: Date.now(), last_error: '' })) acknowledged += 1;
        }
        sent += acknowledged;
        await event('crm_sync', { sent: acknowledged, inserted: result.inserted, duplicates: result.duplicates });
      } catch (error) {
        const authProblem = error?.status === 401 || error?.status === 403;
        let appliedFailures = 0;
        for (const entry of batch) {
          const attempts = Number(entry.attempts || 0) + 1;
          const throttled = error?.status === 429;
          if (await MTK.Store.updateOutboxIfCurrent(entry, {
            status: authProblem ? 'auth_error' : 'failed',
            attempts,
            next_attempt_at: Date.now() + (MTK.Sync.backoffMs ? MTK.Sync.backoffMs(attempts, throttled) : 5 * 60_000),
            last_error: String(error?.message || error).slice(0, 300)
          })) appliedFailures += 1;
        }
        failed += appliedFailures;
        await event('crm_sync_failed', { count: appliedFailures, http: error?.status || 0, error: String(error?.message || error).slice(0, 300) });
        // Auth problems (and dead networks) fail every later batch the same way — stop.
        break;
      }
    }
    return { ok: true, sent, failed };
  }
  function searchUrl(job) {
    // The real Maps search surface (Eclair's verified URL): all results live in a
    // div[role="feed"] that the content script scrolls. The old udm=local search page
    // paginated with a "Next" button that surface no longer offers.
    const query = `${job.keyword} in ${job.city}`;
    return `https://www.google.com/maps/search/${encodeURIComponent(query)}?hl=en&gl=${encodeURIComponent(job.cc || '')}`;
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
    stopChallengeWatch();
    setBadge('');
    try { await chromeApi.notifications?.clear?.(CHALLENGE_NOTIFICATION_ID); } catch (_) { /* best effort */ }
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
  async function blockDetected(tabId, job, guardState, { kind = 'captcha' } = {}) {
    const result = MTK.recordBlock(guardState);
    const cooldownMinutes = MTK.nextCooldown(result.strikes);
    const challenge = { at: new Date().toISOString(), kind, tabId, jobKey: job.job_key, cooldownMinutes, solvedAt: null, resolvedBy: '' };
    await chromeApi.storage.local.set({ guard: { ...result, challenge }, running: false });
    await appendChallengeLog({ at: challenge.at, event: 'blocked', kind, job_key: job.job_key, cooldown_minutes: cooldownMinutes });
    await MTK.Store.updateJob(job.job_key, { status: 'paused', lease_owner: '', lease_expires_at: 0, last_error: 'block_detected', active_tab_id: tabId });
    await event('block', { tabId, job_key: job.job_key, kind, cooldown_minutes: cooldownMinutes, stopForDay: result.stopForDay });
    const jobs = await MTK.Store.getAll('jobs');
    const tabs = await withTabRetry(() => chromeApi.tabs.query({})).catch(() => []);
    for (const tab of tabs) {
      if (tab.id === tabId) continue;
      const otherJob = jobs.find((entry) => entry.active_tab_id === tab.id);
      if (otherJob) {
        await MTK.Store.updateJob(otherJob.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: 'paused_after_block' });
        await chromeApi.tabs.remove(tab.id).catch(() => {});
      }
    }
    await chromeApi.storage.local.set({ workers: [] });
    await showChallengeNotification(challenge);
    setBadge('!');
    startChallengeWatch(tabId, job.job_key);
  }
  async function resumeAfterHuman() {
    const local = await chromeApi.storage.local.get(['guard']);
    const guard = local.guard || {};
    const today = dailyKey();
    if (Number(guard.cooldownUntil || 0) > Date.now()) return { ok: false, error: 'cooldown_active' };
    if (guard.stopForDay && guard.day === today) return { ok: false, error: 'daily_block_limit' };
    const jobs = await MTK.Store.getAll('jobs');
    const paused = jobs.filter((job) => job.status === 'paused' && job.last_error === 'block_detected');
    // Never reload a page the human just unlocked: if the paused job's tab is still alive
    // on Google, it is scanned as-is instead of being recreated from the search URL.
    const reused = [];
    const requeue = [];
    for (const job of paused) {
      const tabId = Number(job.active_tab_id || 0);
      const tab = tabId ? await chromeApi.tabs.get(tabId).catch(() => null) : null;
      if (tab && /^https:\/\/(www\.)?google\.com\//.test(tab.url || '')) reused.push({ job, tabId });
      else requeue.push(job);
    }
    await chromeApi.storage.local.set({ guard: { ...guard, stopForDay: false, requiresHuman: false, challenge: null }, running: true });
    const now = Date.now();
    const workers = [];
    const runningJobs = [];
    for (const { job, tabId } of reused) {
      const running = await MTK.Store.updateJob(job.job_key, { status: 'running', lease_owner: `resume-${now}`, lease_expires_at: now + 120_000, active_tab_id: tabId, heartbeat_at: now, last_error: '' });
      if (running) runningJobs.push({ job: running, tabId });
      workers.push({ tabId, job_key: job.job_key, owner: `resume-${now}`, nextActionAt: 0 });
    }
    for (const job of requeue) await MTK.Store.updateJob(job.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: '' });
    if (workers.length) await chromeApi.storage.local.set({ workers });
    stopChallengeWatch();
    setBadge('');
    try { await chromeApi.notifications?.clear?.(CHALLENGE_NOTIFICATION_ID); } catch (_) { /* best effort */ }
    await appendChallengeLog({ at: new Date().toISOString(), event: 'resumed', resolved_by: 'human', jobs: paused.length, reused_tabs: reused.length });
    await event('human_resumed', { jobs: paused.length, reused_tabs: reused.length });
    for (const { job, tabId } of runningJobs) await scanTab(tabId, job);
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
    try {
      await ensureOffscreen();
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
  // --- Feed collection: Eclair's service-worker-driven loop ---------------------
  // All timing lives in the worker because Chrome throttles in-page timers in
  // background tabs: the tab only acts when told (extract a step, open a panel,
  // scroll once), so the feed keeps streaming even on an unfocused tab.
  const FEED_STEP_LIMIT = 300; // hard stop even if Maps never settles
  const FEED_READY_TRIES = 8; // ~20s for the feed to appear before pausing the job
  const PANELS_PER_STEP = 8;  // panel reads between extraction and the next scroll

  // Shapes and saves the records from one feed step exactly like the old per-page
  // path: country context, confidence, phone parsing, dedupe, provenance.
  async function saveStepRecords(job, rawRecords, settings, collectedStart) {
    const savedRecords = [];
    let added = 0;
    let collected = collectedStart;
    for (const raw of rawRecords) {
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
      if (!duplicate) { collected += 1; added += 1; }
    }
    return { records: savedRecords, added, collected };
  }

  // Panel enrichment happens while the extracted cards are still rendered — Maps
  // virtualises them away once the feed scrolls, so card indexes must be used now.
  // Returns the number of panels opened, or null when a block paused the job.
  async function enrichStepPanels(tabId, job, savedRecords) {
    let panelCount = 0;
    for (const entry of savedRecords) {
      if (panelCount >= PANELS_PER_STEP || !MTK.panelWorthOpening(entry.record)) continue;
      // Stop stays instant mid-run: the sleep is abortable and the loop checks the
      // running flag between panels (records already saved are kept, of course).
      if (!(await isRunning())) return panelCount;
      panelCount += 1;
      await abortableSleep(MTK.randomGap());
      try {
        const panelResult = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'READ_PANEL', cardIndex: entry.cardIndex, name: entry.record.name }), 10_000);
        if (panelResult?.blocked) {
          const local = await chromeApi.storage.local.get(['guard']);
          await blockDetected(tabId, job, local.guard || {}, { kind: panelResult.kind || 'captcha' });
          return null;
        }
        if (!panelResult?.panel) {
          await event('panel_skipped', { job_key: job.job_key, reason: panelResult?.error || 'panel_not_verified' });
          continue;
        }
        const panel = panelResult.panel;
        const enriched = { ...entry.record, field_sources: { ...(entry.record.field_sources || {}) }, stages: { ...(entry.record.stages || {}), panel: 'done' } };
        for (const field of ['name', 'category', 'address', 'phone', 'website', 'hours', 'plus_code', 'cid', 'place_id', 'closed', 'lat', 'lon']) {
          const oldSource = entry.record.field_sources?.[field] || {};
          const newSource = panel.field_sources?.[field] || {};
          if (panel[field] != null && panel[field] !== '' && (enriched[field] == null || enriched[field] === ''
            || (Number(newSource.conf || 0) >= Number(oldSource.conf || 0) && (Date.parse(newSource.at || '') || 0) >= (Date.parse(oldSource.at || '') || 0)))) {
            enriched[field] = panel[field];
            if (panel.field_sources?.[field]) enriched.field_sources[field] = { ...newSource, v: panel[field] };
            else if (entry.record[field] !== panel[field]) delete enriched.field_sources[field];
          }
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
    return panelCount;
  }

  // Closes out a finished feed job: bookkeeping, stats, worker cleanup, next job.
  async function finishFeedJob(tabId, job, collected, startedCollected, steps, reason) {
    await MTK.Store.updateJob(job.job_key, { collected, page: steps, status: 'done', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: '' });
    const stats = await chromeApi.storage.local.get(['stats']);
    const delta = Math.max(0, collected - startedCollected);
    const daily = stats.stats?.daily?.date === dailyKey() ? stats.stats.daily : { date: dailyKey(), leads: 0 };
    await chromeApi.storage.local.set({ stats: { ...(stats.stats || {}), leads: (stats.stats?.leads || 0) + delta, jobs: (stats.stats?.jobs || 0) + 1, daily: { ...daily, leads: daily.leads + delta } } });
    await chromeApi.storage.local.set({ workers: ((await chromeApi.storage.local.get(['workers'])).workers || []).filter((worker) => worker.tabId !== tabId) });
    await chromeApi.tabs.remove(tabId).catch(() => {});
    await event('job_done', { job_key: job.job_key, collected, reason });
    await drive();
  }

  async function collectFeed(tabId, job) {
    const tabUrl = (await withTabRetry(() => chromeApi.tabs.get(tabId))).url || '';
    const settings = (await chromeApi.storage.local.get(['settings'])).settings || {};
    const startedCollected = Number(job.collected || 0);
    let collected = startedCollected;
    let steps = 0;
    let stable = 0;
    let lastHeight = 0;
    let notReadyTries = 0;
    let everCards = false;
    let panelStreak = Number(job.panel_streak || 0);
    let panelLimit = Number(job.panel_streak_limit || 0) || (typeof MTK.newPanelLimit === 'function' ? MTK.newPanelLimit() : 30);
    while (true) {
      // STOP is honored between every step; already-saved records are kept.
      if (!(await isRunning())) return;
      // The loop can outlive a single lease window on long feeds, so renew it.
      await MTK.Store.updateJob(job.job_key, { heartbeat_at: Date.now(), lease_expires_at: Date.now() + 120_000 });
      const response = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'FEED_STEP', query: { keyword: job.keyword, city: job.city, cc: job.cc, page: steps + 1, url: tabUrl } }));
      if (response.blocked) {
        const local = await chromeApi.storage.local.get(['guard']);
        await blockDetected(tabId, job, local.guard || {}, { kind: response.kind || 'captcha' });
        return;
      }
      // The feed renders asynchronously — give it a bounded number of tries before
      // declaring the page unparseable (Eclair's waitForFeed lesson).
      if (!response.feedReady || (!everCards && !Number(response.cardCount || 0) && !response.noResults)) {
        notReadyTries += 1;
        if (notReadyTries >= FEED_READY_TRIES) {
          await MTK.Store.updateJob(job.job_key, { status: 'paused', lease_owner: '', lease_expires_at: 0, active_tab_id: tabId, last_error: 'feed_not_ready' });
          await chromeApi.storage.local.set({ workers: ((await chromeApi.storage.local.get(['workers'])).workers || []).filter((worker) => worker.tabId !== tabId) });
          await event('parser_drift', { job_key: job.job_key, card_count: 0, reason: 'feed_not_ready' });
          return;
        }
        await abortableSleep(Number(globalThis.MTK_FEED_RETRY_MS ?? 2500));
        continue;
      }
      notReadyTries = 0;
      if (Number(response.cardCount || 0) > 0) everCards = true;
      if (response.drift && everCards) {
        await MTK.Store.updateJob(job.job_key, { status: 'paused', lease_owner: '', lease_expires_at: 0, active_tab_id: tabId, last_error: 'parser_drift' });
        await chromeApi.storage.local.set({ workers: ((await chromeApi.storage.local.get(['workers'])).workers || []).filter((worker) => worker.tabId !== tabId) });
        await event('parser_drift', { job_key: job.job_key, card_count: response.cardCount || 0 });
        return;
      }
      const hits = response.selectorHits || {};
      const driftSignals = Object.entries(hits).filter(([, index]) => Number(index) > 0);
      if (driftSignals.length) await event('selector_fallback', { job_key: job.job_key, ...Object.fromEntries(driftSignals) });
      const saved = await saveStepRecords(job, response.records || [], settings, collected);
      collected = saved.collected;
      // Panel reads use the just-extracted card indexes — they are only valid before
      // the next scroll, which is why the scroll happens at the end of the iteration.
      const panels = await enrichStepPanels(tabId, job, saved.records);
      if (panels === null) return; // a block paused the job during enrichment
      panelStreak += panels;
      for (const entry of saved.records) {
        const enriched = await enrichWebsite(entry.record, tabId, job);
        entry.record = enriched;
        entry.record = await scoreLead(enriched);
        await MTK.Store.saveLead(entry.record);
      }
      steps += 1;
      await MTK.Store.saveCheckpoint(job.job_key, { page: steps, index: Number(response.cardCount || 0) });
      const target = Number(job.target || 60);
      if (response.noResults || collected >= target || response.reachedEnd) {
        await finishFeedJob(tabId, job, collected, startedCollected, steps, collected >= target ? 'target_reached' : (response.noResults ? 'no_results' : 'end_of_list'));
        return;
      }
      if (!(await isRunning())) return;
      // Eclair pacing: track opened panels across steps; after every 25-40 of them
      // the next gap grows by a 60-120s breather and the threshold re-rolls. The
      // breather is served by the scheduler, not a sleep, so the worker idles cleanly.
      const pacing = typeof MTK.pacingDecision === 'function' ? MTK.pacingDecision(panelStreak, panelLimit) : null;
      if (pacing?.cooldown) await event('pacing_cooldown', { job_key: job.job_key, panels: panelStreak, ms: pacing.cooldownMs });
      const scroll = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'FEED_SCROLL' }));
      if (scroll.blocked) {
        const local = await chromeApi.storage.local.get(['guard']);
        await blockDetected(tabId, job, local.guard || {}, { kind: scroll.kind || 'captcha' });
        return;
      }
      if (!scroll.feedReady) throw new Error('feed_missing');
      if (scroll.reachedEnd) {
        await finishFeedJob(tabId, job, collected, startedCollected, steps, 'end_of_list');
        return;
      }
      // Three settled scrolls with no new cards and no height change mean Maps is
      // finished, even when it omits the explicit end-of-list marker.
      const height = Number(scroll.feedHeight || 0);
      const settled = saved.added === 0 && height > 0 && height === lastHeight;
      if (height > 0 && !settled) lastHeight = height;
      stable = settled ? stable + 1 : 0;
      if (stable >= 3) {
        await finishFeedJob(tabId, job, collected, startedCollected, steps, 'feed_settled');
        return;
      }
      if (steps >= FEED_STEP_LIMIT) {
        await finishFeedJob(tabId, job, collected, startedCollected, steps, 'step_limit');
        return;
      }
      // Persist progress so a worker restart resumes from honest state.
      await MTK.Store.updateJob(job.job_key, { collected, page: steps, status: 'running', panel_streak: pacing ? pacing.streak : panelStreak, panel_streak_limit: pacing?.cooldown && typeof MTK.newPanelLimit === 'function' ? MTK.newPanelLimit() : panelLimit });
      if (pacing?.cooldown) {
        const workers = (await chromeApi.storage.local.get(['workers'])).workers || [];
        await chromeApi.storage.local.set({ workers: workers.map((worker) => worker.tabId === tabId ? { ...worker, nextActionAt: Date.now() + (pacing.gapMs || 0), nextPage: steps } : worker) });
        scheduleDrive(pacing.gapMs || 0);
        return;
      }
      await abortableSleep(typeof MTK.randomGap === 'function' ? MTK.randomGap() : 5000);
    }
  }
  async function scanTab(tabId, job) {
    // Acquire before the first await; readiness/alarm events can arrive concurrently.
    // Persisted scanning is diagnostic only and cannot lock a restarted worker.
    if (restoring || activeScans.has(tabId)) return;
    activeScans.add(tabId);
    try {
      const currentWorkers = (await chromeApi.storage.local.get(['workers'])).workers || [];
      const currentWorker = currentWorkers.find((worker) => worker.tabId === tabId);
      if (currentWorker?.scanning && currentWorker.scanOwner !== ownerPrefix) {
        await event('stale_scan_recovered', { job_key: job.job_key, previous_owner: String(currentWorker.scanOwner || 'unknown') });
      }
      if (currentWorker) await chromeApi.storage.local.set({ workers: currentWorkers.map((worker) => worker.tabId === tabId
        ? { ...worker, scanning: true, scanOwner: ownerPrefix, scanStartedAt: Date.now() } : worker) });
      // The whole feed scan runs inside collectFeed: extract → save → panels → scroll,
      // one service-worker-driven iteration at a time (Eclair's MAPS_STEP discipline).
      await collectFeed(tabId, job);
    } catch (error) {
      try {
        await chromeApi.scripting.executeScript({ target: { tabId }, files: ['shared.js', 'lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'lib/parse-panel.js', 'content.js'] });
        await collectFeed(tabId, job);
      } catch (retryError) {
        await MTK.Store.updateJob(job.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: retryError.message });
        await chromeApi.tabs.remove(tabId).catch(() => {});
        await chromeApi.storage.local.set({ workers: ((await chromeApi.storage.local.get(['workers'])).workers || []).filter((worker) => worker.tabId !== tabId) });
        await event('content_unavailable', { job_key: job.job_key, reason: retryError.message });
      }
    } finally {
      try {
        const latestWorkers = (await chromeApi.storage.local.get(['workers'])).workers || [];
        if (latestWorkers.some((worker) => worker.tabId === tabId)) {
          await chromeApi.storage.local.set({ workers: latestWorkers.map((worker) => worker.tabId === tabId ? { ...worker, scanning: false } : worker) });
        }
      } finally { activeScans.delete(tabId); }
    }
  }
  function drive() {
    if (restoring) return Promise.resolve();
    activeDrives += 1;
    return driveOnce().finally(() => { activeDrives -= 1; });
  }
  async function driveOnce() {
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
    // Quiet hours: outside the configured collection window drive() idles — jobs and
    // workers are left exactly as they are, and the sidepanel shows the pause reason.
    const settingsLocal = await chromeApi.storage.local.get(['settings', 'quiet']);
    const activeHours = settingsLocal.settings?.activeHours || null;
    const activeNow = typeof MTK.withinActiveHours === 'function' ? MTK.withinActiveHours(activeHours) : true;
    if (!activeNow) {
      if (settingsLocal.quiet !== true) {
        await chromeApi.storage.local.set({ quiet: true });
        await event('quiet_hours', { start: activeHours?.start || '', end: activeHours?.end || '' });
      }
      return;
    }
    if (settingsLocal.quiet === true) await chromeApi.storage.local.set({ quiet: false });
    const workers = local.workers || [];
    for (const worker of workers) {
      const jobs = await MTK.Store.getAll('jobs');
      const job = jobs.find((entry) => entry.job_key === worker.job_key);
      if (!job) continue;
      try {
        const tab = await withTabRetry(() => chromeApi.tabs.get(worker.tabId));
        if (tab.discarded) await chromeApi.tabs.update(worker.tabId, { url: tab.url, active: false });
        await MTK.Store.updateJob(job.job_key, { heartbeat_at: Date.now(), lease_expires_at: Date.now() + 120_000, lease_owner: worker.owner });
        // A scheduled breather (panel-streak pacing) is served by the clock, not a
        // sleep: the worker stays parked until nextActionAt, then scans again.
        if (worker.nextActionAt && worker.nextActionAt > Date.now()) continue;
        await scanTab(worker.tabId, job);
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
      if (restoring && !['PING', 'PING_CONTENT', 'GET_STATE'].includes(message.type)) return sendResponse({ ok: false, error: 'restore_in_progress' });
      if (message.type === 'PING') return sendResponse({ ok: true, version: VERSION });
      // Keep-alive ping from content scripts during active runs: receiving it resets the
      // service-worker idle timer so pacing gaps of 60-120s don't kill the worker mid-run.
      if (message.type === 'PING_CONTENT') return sendResponse({ ok: true, alive: true });
      if (message.type === 'GET_STATE') {
        const stored = await chromeApi.storage.local.get(['running', 'stats', 'settings', 'guard', 'workers', 'quiet']);
        // Poll path stays O(log n): index counts and a reverse-cursor tail of events —
        // never getAll on the whole leads/events stores.
        const [leadCount, phoneCount, websiteCount, emailCount, jobs, events, challengeLog, outbox] = await Promise.all([
          typeof MTK.Store.count === 'function' ? MTK.Store.count('leads') : (await MTK.Store.getAll('leads')).length,
          typeof MTK.Store.countIndexed === 'function' ? MTK.Store.countIndexed('leads', 'phone_e164') : 0,
          typeof MTK.Store.countIndexed === 'function' ? MTK.Store.countIndexed('leads', 'website_domain') : 0,
          typeof MTK.Store.countIndexed === 'function' ? MTK.Store.countIndexed('leads', 'email') : 0,
          MTK.Store.getAll('jobs'),
          typeof MTK.Store.tail === 'function' ? (await MTK.Store.tail('events', 50)).reverse() : (await MTK.Store.getAll('events')).slice(-50),
          chromeApi.storage.local.get(['challengeLog']).then((local) => local.challengeLog || []),
          typeof MTK.Store.countOutbox === 'function' ? MTK.Store.countOutbox() : { pending: 0, sent: 0, failed: 0, auth_error: 0 }
        ]);
        return sendResponse({ ok: true, ...stored, counts: { leads: leadCount, jobs: jobs.length, queued: jobs.filter((job) => job.status === 'queued').length, phones: phoneCount, websites: websiteCount, emails: emailCount }, outbox, jobs: jobs.slice(0, 100).map(({ job_key, keyword, city, cc, status, collected, target, page, attempts, last_error }) => ({ job_key, keyword, city, cc, status, collected, target, page, attempts, last_error })), challenge: stored.guard?.challenge || null, challengeLog: challengeLog.slice(-30), events });
      }
      if (message.type === 'CANCEL_JOB') {
        if (!message.jobKey) return sendResponse({ ok: false, error: 'missing_job_key' });
        const jobKey = String(message.jobKey);
        const jobs = await MTK.Store.getAll('jobs');
        const tabId = Number(jobs.find((entry) => entry.job_key === jobKey)?.active_tab_id || 0);
        const updated = await MTK.Store.updateJob(jobKey, { status: 'cancelled', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: 'cancelled_by_user' });
        if (tabId) {
          await withTabRetry(() => chromeApi.tabs.remove(tabId)).catch(() => {});
          const local = await chromeApi.storage.local.get(['workers']);
          await chromeApi.storage.local.set({ workers: (local.workers || []).filter((worker) => worker.job_key !== jobKey) });
        }
        await event('job_cancelled', { job_key: jobKey });
        return sendResponse({ ok: Boolean(updated) });
      }
      if (message.type === 'RETRY_JOB') {
        if (!message.jobKey) return sendResponse({ ok: false, error: 'missing_job_key' });
        const updated = await MTK.Store.updateJob(String(message.jobKey), { status: 'queued', attempts: 0, lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: '' });
        await event('job_retried', { job_key: String(message.jobKey) });
        if (updated) await drive();
        return sendResponse({ ok: Boolean(updated) });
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
      if (message.type === 'CRM_TEST') {
        if (!MTK.Sync?.testConnection) return sendResponse({ ok: false, error: 'sync_unavailable' });
        try {
          const result = await MTK.Sync.testConnection(await crmSettings());
          return sendResponse(result);
        } catch (error) {
          return sendResponse({ ok: false, error: String(error?.message || error).slice(0, 300), status: error?.status || 0 });
        }
      }
      if (message.type === 'QUEUE_SYNC') {
        const queued = await queueForSync(message.leadKeys || []);
        const drained = await drainOutbox({ force: true });
        return sendResponse({ ok: true, queued, ...drained });
      }
      if (message.type === 'SYNC_ALL') {
        // Bulk hand-off: every lead with a usable contact channel, DNC-filtered.
        const [leads, local] = await Promise.all([MTK.Store.getAll('leads'), chromeApi.storage.local.get(['settings'])]);
        const dnc = local.settings?.doNotContact || [];
        const keys = leads.filter((lead) => (lead.phone_e164 || lead.email) && !(typeof MTK.dncMatch === 'function' && MTK.dncMatch(lead, dnc))).map((lead) => String(lead.lead_key || ''));
        const queued = await queueForSync(keys);
        const drained = await drainOutbox({ force: true });
        return sendResponse({ ok: true, queued, ...drained });
      }
      if (message.type === 'LIST_LEADS') {
        // Dashboard bulk load: one-shot snapshot the page filters/renders locally.
        const [leads, outbox, local] = await Promise.all([MTK.Store.getAll('leads'), MTK.Store.getAll('outbox'), chromeApi.storage.local.get(['settings'])]);
        return sendResponse({
          ok: true, leads,
          // Per-lead sync badges; payload is dropped — the dashboard only needs status.
          outbox: outbox.map(({ lead_key, status, attempts, last_error, sent_at, next_attempt_at }) => ({ lead_key, status, attempts, last_error, sent_at, next_attempt_at })),
          doNotContact: local.settings?.doNotContact || []
        });
      }
      if (message.type === 'DELETE_LEAD') {
        if (!message.leadKey) return sendResponse({ ok: false, error: 'missing_lead_key' });
        await MTK.Store.deleteLead(String(message.leadKey));
        await event('lead_deleted', { lead_key: String(message.leadKey) });
        return sendResponse({ ok: true });
      }
      if (message.type === 'EXPORT_CSV_SELECTED') {
        const [leads, local, industries, scoring] = await Promise.all([MTK.Store.getAll('leads'), chromeApi.storage.local.get(['settings']), getConfig('config/industries.json', 'industries'), getConfig('config/scoring.json', 'scoring')]);
        const keys = new Set((message.leadKeys || []).map(String));
        const content = MTK.toCsv(leads, { doNotContact: local.settings?.doNotContact || [], industries, scoringConfig: scoring, selectedKeys: keys });
        const filename = `mtk-collector/leads-selected-${new Date().toISOString().slice(0, 10)}.csv`;
        const result = await downloadFile(filename, 'text/csv;charset=utf-8', content);
        return sendResponse({ ok: Boolean(result?.ok), filename, rows: Math.max(0, content.trimEnd().split(/\r?\n/).length - 1), requested: keys.size, error: result?.error || '' });
      }
      if (message.type === 'RESTORE_BACKUP') return sendResponse(await restoreBackup(message.backup));
      if (message.type === 'RESUME_AFTER_HUMAN') return sendResponse(await resumeAfterHuman());
      if (message.type === 'GO_TO_BLOCKED_TAB') {
        const local = await chromeApi.storage.local.get(['guard']);
        const tabId = Number(local.guard?.challenge?.tabId || 0);
        if (tabId) await chromeApi.tabs.update(tabId, { active: true }).catch(() => {});
        return sendResponse({ ok: Boolean(tabId) });
      }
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
    const mutation = ['START', 'STOP', 'ADD_JOBS', 'CANCEL_JOB', 'RETRY_JOB', 'RESUME_AFTER_HUMAN',
      'DELETE_LEAD', 'QUEUE_SYNC', 'SYNC_ALL'].includes(message?.type);
    if (mutation) activeMutations += 1;
    void handleMessage(message, sender, sendResponse).finally(() => { if (mutation) activeMutations -= 1; });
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
    if (alarm.name === ALARM_NAME) { void drive(); void drainOutbox({}); }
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
    // A service worker may have died while a challenge was open: restart the watcher so
    // the solve is still detected once the human finishes in the tab.
    const guard = (await chromeApi.storage.local.get(['guard'])).guard || {};
    if (guard.requiresHuman && guard.challenge?.tabId && !guard.challenge.solvedAt) startChallengeWatch(Number(guard.challenge.tabId), guard.challenge.jobKey || '');
    await dailyBackup();
  }
  chromeApi.runtime.onInstalled.addListener(() => void initialize());
  chromeApi.runtime.onStartup.addListener(() => void initialize());
  void initialize();
})();
