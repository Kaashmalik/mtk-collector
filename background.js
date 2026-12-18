'use strict';

if (typeof importScripts === 'function') importScripts(
  'lib/normalize.js', 'lib/phone-rules.js', 'lib/selectors.js', 'lib/parse-card.js',
  'lib/dedupe.js', 'lib/queue.js', 'lib/guard.js', 'lib/compliance.js', 'lib/parse-panel.js',
  'lib/score.js', 'lib/export.js', 'lib/store.js', 'lib/sync.js', 'lib/campaign.js', 'lib/parse-list.js'
);

(() => {
  const ALARM_NAME = 'mtk-collector-tick';
  const VERSION = '1.4.0'; // keep in sync with manifest.json
  const chromeApi = globalThis.chrome;
  const ownerPrefix = `worker-${crypto.randomUUID()}`;
  const bootAt = Date.now();
  let ownerSequence = 0;
  const activeScans = new Set();
  let offscreenInFlight = null;
  let restoring = false;
  let activeDrives = 0;
  let activeMutations = 0;
  let drainInFlight = null;
  let driveInFlight = null;
  let driveAgain = false;
  let controlTail = Promise.resolve();
  let stateTail = Promise.resolve();
  let bootReady;
  let reconciled = false;
  let websiteDrain = null;
  let websiteAgain = false;
  let websiteTimer = null;
  let websiteSequence = 0;
  let industriesPromise;
  let scoringConfigPromise;
  const campaignConfigPromises = new Map();
  const dailyKey = () => `daily-${new Date().toISOString().slice(0, 10)}`;
  async function getConfig(filename, kind) {
    if (kind === 'industries') {
      industriesPromise ||= fetch(chromeApi.runtime.getURL(filename)).then((response) => response.json());
      return industriesPromise;
    }
    if (kind === 'scoring') {
      scoringConfigPromise ||= fetch(chromeApi.runtime.getURL(filename)).then((response) => response.json());
      return scoringConfigPromise;
    }
    // Campaign configs (catalog/packs/locations) are each fetched once per worker life.
    let promise = campaignConfigPromises.get(filename);
    if (!promise) {
      promise = fetch(chromeApi.runtime.getURL(filename)).then((response) => response.json());
      campaignConfigPromises.set(filename, promise);
    }
    return promise;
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
    const stats = typeof MTK.Store.getStats === 'function' ? await MTK.Store.getStats() : null;
    return MTK.createBackup({ leads, jobs, checkpoints, events, seen, settings: local.settings || {}, guard: local.guard || {}, stats: stats || local.stats || {} });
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
      await chromeApi.storage.local.set({ running: false, run: { id: '', reason: 'restore' }, workers: [], settings: restoredSettings,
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
    try { return (await chromeApi.storage.local.get(['running'])).running === true; } catch (_) { return false; }
  }
  // Every pacing sleep resolves early the moment `running` flips false, so STOP is instant
  // even in the middle of a long 60-120s breather or a panel sequence.
  function abortableSleep(ms, intervalMs = 400, fence = null) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const timer = setInterval(async () => {
        const elapsed = Date.now() - startedAt;
        let current = false;
        try { current = await (fence ? stillCurrent(fence) : isRunning()); } catch (_) { /* fail closed */ }
        if (!current || elapsed >= ms) { clearInterval(timer); resolve(); return; }
      }, Math.max(25, Math.min(intervalMs, ms || intervalMs)));
      // No unref(): the sleep always ends (elapsed or fenced), and an unref'd timer lets
      // Node's test runner exit mid-sleep, cancelling the scan under test.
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
  // Wait after a person solves a CAPTCHA before collection resumes on its own.
  const SOLVED_RESUME_MS = Number(globalThis.MTK_SOLVED_RESUME_MS ?? 2 * 60_000);
  function scheduleSolvedResume(resumeAt) {
    const timer = setTimeout(() => void autoResumeIfSolved(), Math.max(0, resumeAt - Date.now()) + 500);
    if (typeof timer.unref === 'function') timer.unref();
  }
  // Restart-safe: also called from the periodic alarm, so a sleeping worker still resumes.
  async function autoResumeIfSolved() {
    const guard = (await chromeApi.storage.local.get(['guard'])).guard || {};
    if (!guard.requiresHuman || !guard.challenge?.solvedAt || guard.stopForDay) return null;
    if (Number(guard.cooldownUntil || 0) > Date.now()) return null;
    await event('challenge_auto_resumed', { solved_at: guard.challenge.solvedAt });
    const result = await resumeAfterHuman();
    if (!result?.ok) await event('auto_resume_failed', { reason: result?.error || 'unknown' });
    return result;
  }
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
              // A person solved it: the long cooldown is for unattended blocks. Resume
              // after a short settle instead (slower pace, see resumeAfterHuman); the
              // second block of the day still stops collection until tomorrow.
              const resumeAt = Math.min(Number(guard.cooldownUntil || 0) || Infinity, Date.now() + SOLVED_RESUME_MS);
              await chromeApi.storage.local.set({ guard: { ...guard, cooldownUntil: resumeAt, challenge: { ...(guard.challenge || {}), solvedAt, resolvedBy: 'auto_detected' } } });
              scheduleSolvedResume(resumeAt);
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
          if (tabId) await showTab(tabId);
        } else {
          await stop('notification');
        }
      })();
    });
    chromeApi.notifications?.onClicked?.addListener?.((notificationId) => {
      void (async () => {
        if (notificationId === 'mtk-collector-done') {
          await chromeApi.tabs.create({ url: chromeApi.runtime.getURL('dashboard.html') }).catch(() => {});
          return;
        }
        if (notificationId !== CHALLENGE_NOTIFICATION_ID) return;
        const tabId = (await chromeApi.storage.local.get(['guard'])).guard?.challenge?.tabId;
        if (tabId) await showTab(tabId);
      })();
    });
  } catch (_) { /* notification listeners are optional */ }

  async function state() { return chromeApi.storage.local.get(['running', 'run', 'workers', 'settings']); }
  // Search tabs at once: the owner's side-panel choice (1-3), else the guard default.
  function tabLimit(settings) {
    const chosen = Math.floor(Number(settings?.maxTabs) || 0);
    return chosen >= 1 ? Math.min(3, chosen) : MTK.GUARD_DEFAULTS.maxTabs;
  }
  function control(operation) {
    const pending = controlTail.then(operation);
    controlTail = pending.catch(() => {});
    return pending;
  }
  function stateWrite(operation) {
    const pending = stateTail.then(operation);
    stateTail = pending.catch(() => {});
    return pending;
  }
  function mutateWorkers(change) {
    return stateWrite(async () => {
      const workers = (await chromeApi.storage.local.get(['workers'])).workers || [];
      const next = change(workers);
      await chromeApi.storage.local.set({ workers: next });
      return next;
    });
  }
  async function getJob(jobKey) { return MTK.Store.getJob(jobKey); }
  function newRunId() { return `run-${crypto.randomUUID()}`; }
  async function ensureRunUnlocked() {
    const local = await chromeApi.storage.local.get(['running', 'run', 'stats']);
    if (!local.running) return '';
    const run = local.run?.id ? local.run : { id: newRunId(), started_at: Date.now() };
    const stats = await MTK.Store.beginRun(run.id, local.stats || {}, dailyKey());
    await stateWrite(() => chromeApi.storage.local.set({ run, stats }));
    return run.id;
  }
  async function ensureRun() {
    await bootReady;
    return control(ensureRunUnlocked);
  }
  async function stillCurrent(fence) {
    if (!fence?.runId || !fence.owner) return false;
    const local = await chromeApi.storage.local.get(['running', 'run']);
    return local.running === true && local.run?.id === fence.runId && MTK.Store.isJobCurrent(fence);
  }
  function publishStats() {
    return stateWrite(async () => {
      const stats = await MTK.Store.getStats();
      if (stats) await chromeApi.storage.local.set({ stats });
      return stats;
    });
  }
  async function releaseWorker(tabId, fence, close = false) {
    let removed = false;
    let detailTabId = null;
    await mutateWorkers((workers) => workers.filter((worker) => {
      const mine = worker.tabId === tabId && worker.job_key === fence.jobKey && worker.owner === fence.owner
        && (!worker.runId || worker.runId === fence.runId);
      if (mine) { removed = true; if (worker.detailTabId != null) detailTabId = worker.detailTabId; }
      return !mine;
    }));
    // The detail tab is only a helper: it always goes with its worker, even when the
    // search tab is kept open for a person to look at.
    if (detailTabId != null && detailTabId !== tabId) await chromeApi.tabs.remove(detailTabId).catch(() => {});
    if (removed && close) {
      const workers = (await chromeApi.storage.local.get(['workers'])).workers || [];
      if (!workers.some((worker) => worker.tabId === tabId)) await chromeApi.tabs.remove(tabId).catch(() => {});
    }
    return removed;
  }
  function updateOwned(fence, changes) {
    return MTK.Store.updateJobIfOwner(fence.jobKey, fence.owner, changes, fence.runId);
  }
  async function parkJob(tabId, fence, reason) {
    const parked = await updateOwned(fence, { status: 'queued', lease_owner: '', lease_expires_at: 0,
      active_tab_id: null, last_error: reason });
    if (!parked) return false;
    await releaseWorker(tabId, fence, true);
    return true;
  }
  async function mayAct(tabId, fence) {
    if (!(await stillCurrent(fence))) return false;
    const local = await chromeApi.storage.local.get(['settings', 'guard']);
    if (typeof MTK.withinActiveHours === 'function' && !MTK.withinActiveHours(local.settings?.activeHours)) {
      if (await parkJob(tabId, fence, 'quiet_hours')) {
        await chromeApi.storage.local.set({ quiet: true });
        await event('quiet_hours', { job_key: fence.jobKey, in_run: true });
      }
      return false;
    }
    if (local.guard?.requiresHuman || local.guard?.stopForDay || Number(local.guard?.cooldownUntil || 0) > Date.now()) return false;
    return stillCurrent(fence);
  }
  async function commitLead(record, fence, discover = false) {
    if (!(await stillCurrent(fence))) return null;
    const result = await MTK.Store.saveLeadIfOwner(record, fence, {
      discover, day: dailyKey(), cap: MTK.GUARD_DEFAULTS.dailyLeadCap
    });
    if (result) await publishStats();
    return result;
  }
  function launchScan(tabId, job) {
    void scanTab(tabId, job).catch((error) => event('scan_failed', { job_key: job.job_key, reason: error.message }));
  }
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
  let sourceMetaPromise;
  // Best-effort provenance for the versioned envelope (§9.1): which catalog/pack/rules
  // versions the collector's payloads were built from. A missing config is never a
  // sync blocker — the CRM treats empty versions as "unreported".
  function syncSourceMeta() {
    sourceMetaPromise ||= Promise.all([
      getConfig('config/catalog.json', 'catalog').catch(() => null),
      getConfig('config/packs.json', 'packs').catch(() => null),
      getConfig('config/scoring.json', 'scoring').catch(() => null)
    ]).then(([catalog, packs, scoring]) => ({
      catalog_version: catalog?.catalog_version || '',
      packs_version: packs?.packs_version || '',
      // scoring.json mirrors the CRM's rules and versions them with a plain `version`.
      rules_version: scoring?.rules_version || String(scoring?.version || '')
    }));
    return sourceMetaPromise;
  }
  // Bulk hand-off: every lead with a usable contact channel, DNC-filtered, optionally
  // narrowed (auto-sync passes one finished job's campaign).
  async function bulkSyncKeys(narrow = () => true) {
    const [leads, local] = await Promise.all([MTK.Store.getAll('leads'), chromeApi.storage.local.get(['settings'])]);
    const dnc = local.settings?.doNotContact || [];
    // Rows the CRM rejected stay in human review: a bulk hand-off must not resurrect
    // them. Re-syncing a specific lead one by one stays a deliberate human decision.
    const rejectedKeys = new Set((await MTK.Store.getAll('outbox'))
      .filter((entry) => entry?.status === 'rejected').map((entry) => String(entry.lead_key || '')));
    return leads
      // Organic-search staging is review-first (plan §3.3): snippet-level rows —
      // even contactable-looking ones — never hand off to the CRM in bulk.
      .filter((lead) => !(['google_search', 'approved_list'].includes(lead.source_kind) && lead.needs_review))
      .filter((lead) => (lead.phone_e164 || lead.email) && !(typeof MTK.dncMatch === 'function' && MTK.dncMatch(lead, dnc)))
      .filter(narrow)
      .map((lead) => String(lead.lead_key || ''))
      .filter((key) => key && !rejectedKeys.has(key));
  }
  // Send-to-CRM plan (1.4.0): what a send would hand off and why the rest is held back,
  // shown before anything is queued. Modes: 'selected' (ticked rows), 'filters' (every row
  // matching the dashboard filters, across pages) and 'new' (eligible rows never queued).
  // Do-not-contact and contact-less rows are never sent and rows already in the CRM are not
  // resent. Bulk modes also hold back CRM-rejected and review-first search rows, which a
  // person can still resend deliberately by ticking them.
  const SYNC_SKIPS = ['already_sent', 'in_queue', 'no_contact', 'do_not_contact', 'rejected', 'review_first'];
  function syncSkipReason(lead, badge, mode, dnc) {
    if (typeof MTK.dncMatch === 'function' && MTK.dncMatch(lead, dnc)) return 'do_not_contact';
    if (!(lead.phone_e164 || lead.email)) return 'no_contact';
    const status = badge?.status || '';
    if (status === 'sent') return 'already_sent';
    if (mode === 'selected') return '';
    if (status === 'rejected') return 'rejected';
    if (['google_search', 'approved_list'].includes(lead.source_kind) && lead.needs_review) return 'review_first';
    if (mode === 'new' && ['pending', 'failed'].includes(status)) return 'in_queue';
    return '';
  }
  async function syncPlan({ mode = 'new', leadKeys = [], filters = null } = {}) {
    const [leads, outbox, local] = await Promise.all([MTK.Store.getAll('leads'), MTK.Store.getAll('outbox'),
      chromeApi.storage.local.get(['settings'])]);
    const dnc = local.settings?.doNotContact || [];
    const badges = new Map(outbox.map((entry) => [String(entry.lead_key || ''), entry]));
    const wanted = mode === 'selected' ? new Set((leadKeys || []).map(String)) : null;
    const query = mode === 'filters' ? MTK.pageQuery({ filters: filters || {} }).filters : null;
    const skipped = Object.fromEntries(SYNC_SKIPS.map((reason) => [reason, 0]));
    const keys = [];
    let considered = 0;
    for (const lead of leads) {
      const key = String(lead.lead_key || '');
      if (!key || (wanted && !wanted.has(key))) continue;
      const badge = badges.get(key) || null;
      if (query && !MTK.leadMatches(lead, query, dnc, badge)) continue;
      considered += 1;
      const reason = syncSkipReason(lead, badge, mode, dnc);
      if (reason) skipped[reason] += 1; else keys.push(key);
    }
    return { mode, considered, ready: keys.length, skipped, keys };
  }
  // After each finished job (1.3.0): send its leads to the CRM when a connection is saved
  // (Settings → "Send new leads automatically", on by default), and tell the person once
  // the whole queue is done. Never blocks or fails the job itself.
  const DONE_NOTIFICATION_ID = 'mtk-collector-done';
  async function afterJobDone(job) {
    try {
      const settings = (await chromeApi.storage.local.get(['settings'])).settings || {};
      if (settings.crm?.baseUrl && settings.crm?.token && settings.autoSync !== false) {
        const campaign = job.campaign_id || job.job_key;
        const keys = await bulkSyncKeys((lead) => (lead.campaign_id || '') === campaign);
        if (keys.length && await queueForSync(keys)) {
          await event('crm_auto_sync', { job_key: job.job_key, queued: keys.length });
          void drainOutbox({}).catch((error) => event('sync_failed', { reason: error.message }));
        }
      }
      const jobs = await MTK.Store.getAll('jobs');
      if (jobs.some((entry) => ['queued', 'running'].includes(entry.status))) return;
      const runId = (await chromeApi.storage.local.get(['run'])).run?.id || job.run_id || '';
      const finished = jobs.filter((entry) => runId && entry.run_id === runId);
      const collected = finished.reduce((sum, entry) => sum + Number(entry.collected || 0), 0);
      const total = typeof MTK.Store.count === 'function' ? await MTK.Store.count('leads') : 0;
      const phones = typeof MTK.Store.countIndexed === 'function' ? await MTK.Store.countIndexed('leads', 'phone_e164') : 0;
      await chromeApi.notifications?.create?.(DONE_NOTIFICATION_ID, {
        type: 'basic',
        iconUrl: chromeApi.runtime.getURL('icons/icon128.png'),
        title: 'MTK Collector finished',
        message: `${finished.length || 1} search${finished.length === 1 ? '' : 'es'} done${collected ? `, ${collected} leads in this run` : ''}. ` +
          `${total ? `${total} leads saved, ${phones} with a phone.` : ''}`.trim(),
        priority: 1
      });
    } catch (error) {
      await event('after_job_failed', { job_key: job.job_key, reason: error?.message || String(error) });
    }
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
    if (restoring) return Promise.resolve({ ok: false, error: 'restore_in_progress', sent: 0, failed: 0, rejected: 0 });
    if (!drainInFlight) drainInFlight = drainOutboxOnce(options).finally(() => { drainInFlight = null; });
    return drainInFlight;
  }
  // An old server identifies skipped rows only by URL: matching is safe only when every
  // entry in the batch has a distinct non-empty URL.
  const canMatchSkippedByURL = (batch) => {
    const urls = batch.map((entry) => String(entry.payload?.url || ''));
    return urls.every(Boolean) && new Set(urls).size === batch.length;
  };
  async function drainOutboxOnce({ force = false } = {}) {
    if (!MTK.Sync?.sendBatch) return { ok: false, error: 'sync_unavailable', sent: 0, failed: 0, rejected: 0 };
    const crm = await crmSettings();
    if (!crm.baseUrl || !crm.token) return { ok: false, error: 'not_configured', sent: 0, failed: 0, rejected: 0 };
    const batchSize = Number(MTK.Sync.SYNC_BATCH) || 10;
    const maxAttempts = Number(MTK.Sync.MAX_ATTEMPTS) || 8;
    const now = Date.now();
    const due = (await MTK.Store.getAll('outbox'))
      .filter((entry) => entry && entry.payload
        && entry.status !== 'sent' && entry.status !== 'auth_error' && entry.status !== 'rejected')
      // Manual retries may jump the routine backoff, but never a cooldown the server
      // itself directed via Retry-After (plan §9.3).
      .filter((entry) => Number(entry.server_cooldown_until || 0) <= now)
      .filter((entry) => force || (Number(entry.attempts || 0) < maxAttempts && Number(entry.next_attempt_at || 0) <= now))
      .sort((a, b) => Number(a.queued_at || 0) - Number(b.queued_at || 0))
      .slice(0, batchSize * 10);
    let sent = 0;
    let failed = 0;
    let rejected = 0;
    let receiptsMode = '';
    for (let index = 0; index < due.length; index += batchSize) {
      const batch = due.slice(index, index + batchSize);
      const backoffFor = (attempts) => Date.now() + (MTK.Sync.backoffMs ? MTK.Sync.backoffMs(attempts) : 5 * 60_000);
      try {
        const result = await MTK.Sync.sendBatch(crm, batch.map((entry) => entry.payload), 'maps sync',
          { sources: await syncSourceMeta() });
        receiptsMode = result.receipts_mode;
        if (result.receipts_mode === 'per_item') {
          // New server: each item is acknowledged on its own. Only a receipt marks a row
          // sent — HTTP 200 alone is not an acknowledgement (plan §9.3).
          const byRef = new Map(result.receipts.map((receipt) => [String(receipt.client_ref), receipt]));
          let acknowledged = 0;
          let unacknowledged = 0;
          for (const entry of batch) {
            const ref = String(entry.payload?.maps?.client_ref || entry.lead_key);
            const receipt = byRef.get(ref);
            if (!receipt) { unacknowledged += 1; continue; }
            const outcome = String(receipt.outcome || '');
            const shared = {
              crm_ref: String(receipt.crm_ref || '').slice(0, 200),
              crm_revision: receipt.revision ?? null,
              receipt_outcome: outcome,
              receipts_mode: 'per_item'
            };
            if (outcome === 'created' || outcome === 'updated' || outcome === 'already_current') {
              // Inserted, updated and already-current all mean the CRM holds the row; a
              // resend of the same lead_key is a no-op upsert either way.
              if (await MTK.Store.updateOutboxIfCurrent(entry, { status: 'sent', sent_at: Date.now(), last_error: '', ...shared })) acknowledged += 1;
            } else if (outcome === 'rejected') {
              // Rejections are terminal on the wire — protected fields, stale revisions,
              // policy rules. A human must review them: retrying cannot fix the reason.
              if (await MTK.Store.updateOutboxIfCurrent(entry, { status: 'rejected', needs_review: true,
                last_error: String(receipt.reason || 'rejected_by_server').slice(0, 300), ...shared })) rejected += 1;
            } else {
              // retryable_failure (an unknown outcome is treated conservatively as
              // retryable: resends are idempotent upserts).
              const attempts = Number(entry.attempts || 0) + 1;
              const serverWait = Number(receipt.retry_after_ms || 0);
              const changes = { status: 'failed', attempts,
                next_attempt_at: Math.max(backoffFor(attempts), serverWait ? Date.now() + serverWait : 0),
                last_error: String(receipt.reason || outcome || 'retryable_failure').slice(0, 300) };
              if (serverWait > 0) changes.server_cooldown_until = Date.now() + serverWait;
              if (await MTK.Store.updateOutboxIfCurrent(entry, changes)) failed += 1;
            }
          }
          sent += acknowledged;
          if (unacknowledged) await event('crm_sync_unacknowledged', { count: unacknowledged });
          await event('crm_sync', { sent: acknowledged, rejected, inserted: result.inserted, duplicates: result.duplicates, receipts_mode: 'per_item' });
        } else if (result.skipped_rows.length && canMatchSkippedByURL(batch)) {
          // Old server, but its skipped rows are identified by URL: acknowledge exactly
          // the rows it stored and show each skipped row its real CRM reason, instead of
          // pretending the batch was saved (plan §9.3).
          const skipped = new Map(result.skipped_rows.map((row) => [String(row.url || ''), row.reason || '']));
          let acknowledged = 0;
          for (const entry of batch) {
            const url = String(entry.payload?.url || '');
            if (skipped.has(url)) {
              const attempts = Number(entry.attempts || 0) + 1;
              if (await MTK.Store.updateOutboxIfCurrent(entry, { status: 'failed', attempts,
                next_attempt_at: backoffFor(attempts),
                last_error: `crm_skipped: ${String(skipped.get(url)).slice(0, 200)}`.slice(0, 300) })) failed += 1;
            } else if (await MTK.Store.updateOutboxIfCurrent(entry, { status: 'sent', sent_at: Date.now(), last_error: '', receipts_mode: 'legacy' })) {
              acknowledged += 1;
            }
          }
          sent += acknowledged;
          await event('crm_sync', { sent: acknowledged, failed: batch.length - acknowledged, inserted: result.inserted, duplicates: result.duplicates, skipped: result.skipped_rows.length, receipts_mode: 'legacy' });
        } else if (result.skipped > 0) {
          // The old server skipped rows it cannot identify (or shares empty URLs), so
          // nothing in this batch may be marked sent: a batch ack is not a per-row ack.
          // The scheduled resend is safe — client_ref makes every row an upsert.
          throw new MTK.Sync.SyncError(`legacy_server_skipped_rows: this CRM reports no per-item receipts and skipped ${result.skipped} row(s)`, 0, null);
        } else {
          let acknowledged = 0;
          for (const entry of batch) {
            if (await MTK.Store.updateOutboxIfCurrent(entry, { status: 'sent', sent_at: Date.now(), last_error: '', receipts_mode: 'legacy' })) acknowledged += 1;
          }
          sent += acknowledged;
          await event('crm_sync', { sent: acknowledged, inserted: result.inserted, duplicates: result.duplicates, receipts_mode: 'legacy' });
        }
      } catch (error) {
        const authProblem = error?.status === 401 || error?.status === 403;
        const cooldownUntil = Number(error?.retryAfterMs || 0) > 0 ? Date.now() + Number(error.retryAfterMs) : 0;
        let appliedFailures = 0;
        for (const entry of batch) {
          const attempts = Number(entry.attempts || 0) + 1;
          const throttled = error?.status === 429;
          const changes = {
            status: authProblem ? 'auth_error' : 'failed',
            attempts,
            next_attempt_at: Date.now() + (MTK.Sync.backoffMs ? MTK.Sync.backoffMs(attempts, throttled) : 5 * 60_000),
            last_error: String(error?.message || error).slice(0, 300)
          };
          if (cooldownUntil) changes.server_cooldown_until = cooldownUntil;
          if (await MTK.Store.updateOutboxIfCurrent(entry, changes)) appliedFailures += 1;
        }
        failed += appliedFailures;
        await event('crm_sync_failed', { count: appliedFailures, http: error?.status || 0, error: String(error?.message || error).slice(0, 300), ...(cooldownUntil ? { cooldown_ms: Number(error.retryAfterMs) } : {}) });
        // Auth problems (and dead networks) fail every later batch the same way — stop.
        break;
      }
    }
    return { ok: true, sent, failed, rejected, receipts_mode: receiptsMode };
  }
  function organicSearchUrl(job) {
    // Web-results-only surface (udm=14): plain organic links, no Maps unit mixing.
    // The persisted Next cursor (`next_start`) is the only paging truth, so a
    // restarted job reopens exactly where it left off (plan §3.3 verified paging).
    const query = `${job.keyword} in ${job.city}`;
    const base = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&gl=${encodeURIComponent(job.cc || '')}&udm=14`;
    const start = Number(job.next_start || 0);
    return start > 0 ? `${base}&start=${start}` : base;
  }
  function searchUrl(job) {
    if (String(job.source || '') === 'google_search') return organicSearchUrl(job);
    // The real Maps search surface (Eclair's verified URL): all results live in a
    // div[role="feed"] that the content script scrolls. The old udm=local search page
    // paginated with a "Next" button that surface no longer offers.
    const query = `${job.keyword} in ${job.city}`;
    return `https://www.google.com/maps/search/${encodeURIComponent(query)}?hl=en&gl=${encodeURIComponent(job.cc || '')}`;
  }
  function searchSourceEnabled(settings) { return settings?.sources?.googleSearch === true; }
  async function start(jobs = []) {
    await bootReady;
    await control(async () => {
    const local = await chromeApi.storage.local.get(['settings']);
    const existing = new Set((await MTK.Store.getAll('jobs')).map((job) => job.job_key));
    for (const job of jobs) {
      // The organic-search kill switch applies at queue time too: a START carrying
      // search jobs while the source is off queues nothing for that lane.
      if (String(job.source || '') === 'google_search' && !searchSourceEnabled(local.settings)) continue;
      const jobKey = job.job_key || MTK.jobKey(job);
      if (!existing.has(jobKey)) await MTK.Store.saveJob({ ...job, job_key: jobKey, status: 'queued', target: job.target || 60, collected: 0, page: 1, attempts: 0 });
    }
    await stateWrite(() => chromeApi.storage.local.set({ running: true }));
    await ensureRunUnlocked();
    await event('start', { jobs: jobs.length });
    });
    await drive();
    scheduleWebsiteDrain(0); // queued enrichment resumes with the run
    return { ok: true };
  }
  async function stop(reason = 'user', expectedFence = null) {
    await bootReady;
    return control(async () => {
    if (expectedFence) {
      const valid = expectedFence.owner ? await stillCurrent(expectedFence)
        : (await chromeApi.storage.local.get(['run'])).run?.id === expectedFence.runId;
      if (!valid) return { ok: false, error: 'stale_run' };
    }
    const local = await chromeApi.storage.local.get(['running', 'run', 'workers']);
    const runId = local.running ? await ensureRunUnlocked() : local.run?.id || '';
    const allJobs = await MTK.Store.getAll('jobs');
    if (runId) await MTK.Store.endRun(runId, reason);
    await stateWrite(() => chromeApi.storage.local.set({ running: false, workers: [],
      run: { id: '', ended_at: Date.now(), reason } }));
    stopChallengeWatch();
    setBadge('');
    try { await chromeApi.notifications?.clear?.(CHALLENGE_NOTIFICATION_ID); } catch (_) { /* best effort */ }
    const tabs = new Set([...(local.workers || []).flatMap((worker) => [worker.tabId, worker.detailTabId]), ...allJobs.map((job) => job.active_tab_id)].filter(Boolean));
    for (const tabId of tabs) await chromeApi.tabs.remove(tabId).catch(() => {});
    // In-flight website work goes back to the queue unchanged (no attempt burned); its late
    // reply is discarded because the lease it held is gone.
    await MTK.Store.releaseTasks(`stopped_${reason}`);
    await event('stop', { reason });
    return { ok: true };
    });
  }
  async function blockDetected(tabId, job, guardState, { kind = 'captcha', fence } = {}) {
    return control(async () => {
    if (!fence || !(await stillCurrent(fence))) return;
    const result = MTK.recordBlock(guardState);
    const cooldownMinutes = MTK.nextCooldown(result.strikes);
    const challenge = { at: new Date().toISOString(), kind, tabId, jobKey: job.job_key, cooldownMinutes, solvedAt: null, resolvedBy: '' };
    if (!(await MTK.Store.endRun(fence.runId, 'paused_after_block', job.job_key, tabId))) return;
    const workers = (await chromeApi.storage.local.get(['workers'])).workers || [];
    await stateWrite(() => chromeApi.storage.local.set({ guard: { ...result, challenge }, running: false, workers: [],
      run: { id: '', ended_at: Date.now(), reason: 'block' } }));
    await appendChallengeLog({ at: challenge.at, event: 'blocked', kind, job_key: job.job_key, cooldown_minutes: cooldownMinutes });
    await event('block', { tabId, job_key: job.job_key, kind, cooldown_minutes: cooldownMinutes, stopForDay: result.stopForDay });
    for (const worker of workers) {
      for (const id of [worker.tabId, worker.detailTabId]) if (id != null && id !== tabId) await chromeApi.tabs.remove(id).catch(() => {});
    }
    await showChallengeNotification(challenge);
    setBadge('!');
    startChallengeWatch(tabId, job.job_key);
    });
  }
  async function resumeAfterHuman() {
    await bootReady;
    const prepared = await control(async () => {
    const local = await chromeApi.storage.local.get(['guard']);
    const guard = local.guard || {};
    const today = dailyKey();
    const settleUntil = guard.challenge?.solvedAt ? Math.min(Number(guard.cooldownUntil || 0), Date.parse(guard.challenge.solvedAt) + SOLVED_RESUME_MS) : Number(guard.cooldownUntil || 0);
    if (settleUntil > Date.now()) return { ok: false, error: 'cooldown_active', until: settleUntil };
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
    const runId = newRunId();
    const stats = await MTK.Store.beginRun(runId, (await chromeApi.storage.local.get(['stats'])).stats || {}, dailyKey());
    await stateWrite(() => chromeApi.storage.local.set({ guard: { ...guard, stopForDay: false, requiresHuman: false, challenge: null },
      running: true, run: { id: runId, started_at: Date.now() }, stats }));
    const now = Date.now();
    const workers = [];
    const runningJobs = [];
    for (const { job, tabId } of reused) {
      if (workers.length >= tabLimit((await chromeApi.storage.local.get(['settings'])).settings)) { requeue.push(job); continue; }
      const owner = `${ownerPrefix}-${++ownerSequence}`;
      const running = await MTK.Store.updateJob(job.job_key, { status: 'running', lease_owner: owner, run_id: runId, lease_expires_at: now + 120_000, active_tab_id: tabId, heartbeat_at: now, last_error: '', pace_heat: Math.max(2, Number(job.pace_heat || 0)) });
      if (running) runningJobs.push({ job: running, tabId });
      workers.push({ tabId, job_key: job.job_key, owner, runId, nextActionAt: 0 });
    }
    for (const job of requeue) await MTK.Store.updateJob(job.job_key, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: '', pace_heat: Math.max(2, Number(job.pace_heat || 0)) });
    await mutateWorkers(() => workers);
    stopChallengeWatch();
    setBadge('');
    try { await chromeApi.notifications?.clear?.(CHALLENGE_NOTIFICATION_ID); } catch (_) { /* best effort */ }
    await appendChallengeLog({ at: new Date().toISOString(), event: 'resumed', resolved_by: 'human', jobs: paused.length, reused_tabs: reused.length });
    await event('human_resumed', { jobs: paused.length, reused_tabs: reused.length });
    return { ok: true, runningJobs };
    });
    if (!prepared.ok) return prepared;
    for (const { job, tabId } of prepared.runningJobs) await scanTab(tabId, job);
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
  // --- Website enrichment queue (plan §7.1/§7.3/§8.3, Phase 3) -------------------------
  // Discovery never waits on a business website. It enqueues one durable task per lead;
  // a separate single-flight worker runs ONE task at a time, reuses a per-site cache for
  // the same rules version, retries only transient failures with backoff, and refuses new
  // work past a fixed queue depth (backpressure) instead of growing without bound.
  const WEBSITE_RULES_VERSION = 'website-v1';
  const WEBSITE_QUEUE_MAX = Number(globalThis.MTK_WEBSITE_QUEUE_MAX ?? 200);
  const WEBSITE_TIMEOUT_MS = Number(globalThis.MTK_WEBSITE_TIMEOUT_MS ?? 60_000);
  const WEBSITE_BACKOFF_MS = Number(globalThis.MTK_WEBSITE_BACKOFF_MS ?? 60_000);
  const WEBSITE_BATCH = 20; // tasks per drain pass before yielding to the event loop
  const WEBSITE_MAX_ATTEMPTS = 3;
  const WEBSITE_CACHE_MS = { ok: 7 * 24 * 3600_000, final: 24 * 3600_000 };
  const TRANSIENT_WEBSITE = /^(timeout|fetch_failed|no_offscreen_response|offscreen_error|http_5\d\d)$/;
  function siteOf(url) {
    try {
      const parsed = new URL(url);
      if (!['https:', 'http:'].includes(parsed.protocol)) return '';
      return parsed.hostname.toLowerCase().replace(/^www\./, '');
    } catch (_) { return ''; }
  }
  async function queueWebsiteWork(record, job) {
    if (!record.website || record.email || record.email_list?.length) return { record, queued: false };
    if (['done', 'blocked', 'failed', 'skipped'].includes(record.stages?.website)) return { record, queued: false };
    const stored = await chromeApi.storage.local.get(['settings']);
    if (!stored.settings?.websiteEnrichment || !(await websiteEnrichmentEnabled())) return { record, queued: false };
    const granted = await chromeApi.permissions.contains({ origins: ['https://*/*'] });
    if (!granted) { await event('website_permission_missing', { lead_key: record.lead_key }); return { record, queued: false }; }
    const site = siteOf(record.website);
    if (!site) return { record, queued: false };
    const result = await MTK.Store.enqueueTask({ task_id: `website:${record.lead_key}`, kind: 'website',
      lead_key: record.lead_key, job_key: job.job_key, site, url: record.website }, { maxOpen: WEBSITE_QUEUE_MAX });
    if (!result.queued && result.reason === 'backpressure') {
      await event('website_backpressure', { lead_key: record.lead_key, open: result.open });
      return { record: { ...record, stages: { ...(record.stages || {}), website: 'deferred' } }, queued: false };
    }
    return { record: { ...record, stages: { ...(record.stages || {}), website: 'queued' } }, queued: result.queued };
  }
  function scheduleWebsiteDrain(delayMs = 0) {
    if (websiteTimer) return;
    websiteTimer = setTimeout(() => { websiteTimer = null; void drainWebsiteQueue(); }, Math.max(0, delayMs));
  }
  function drainWebsiteQueue() {
    if (restoring) return Promise.resolve();
    if (websiteDrain) { websiteAgain = true; return websiteDrain; }
    websiteDrain = (async () => {
      await bootReady;
      let more = false;
      do {
        websiteAgain = false;
        more = await drainWebsiteOnce();
      } while (websiteAgain && !restoring);
      if (more) scheduleWebsiteDrain(0); // batch full: yield, then continue
    })().catch((error) => event('website_queue_error', { reason: error.message || 'website_queue_error' }))
      .finally(() => { websiteDrain = null; });
    return websiteDrain;
  }
  async function websiteMayRun(runId) {
    const local = await chromeApi.storage.local.get(['running', 'run', 'settings', 'guard']);
    if (local.running !== true || !runId || local.run?.id !== runId || !local.settings?.websiteEnrichment) return false;
    if (typeof MTK.withinActiveHours === 'function' && !MTK.withinActiveHours(local.settings?.activeHours)) return false;
    return websiteEnrichmentEnabled();
  }
  // Returns true when a full batch ran and more work may be waiting.
  async function drainWebsiteOnce() {
    const runId = (await chromeApi.storage.local.get(['run'])).run?.id || '';
    for (let processed = 0; processed < WEBSITE_BATCH; processed += 1) {
      if (!(await websiteMayRun(runId))) return false;
      const owner = `${ownerPrefix}-web-${++websiteSequence}`;
      const task = await MTK.Store.claimNextTask('website', owner, Date.now(),
        { leaseMs: WEBSITE_TIMEOUT_MS + 30_000, maxAttempts: WEBSITE_MAX_ATTEMPTS });
      if (!task) return false;
      await runWebsiteTask(task, owner, runId);
    }
    return true;
  }
  function websitePatch(result, now) {
    const { ok: _ok, ...websiteData } = result;
    const patch = { ...websiteData, has_online_booking: Boolean(result.booking_providers?.length),
      booking_provider: result.booking_providers?.[0] || '', last_seen: now, last_verified_at: now, freshness: 'fresh',
      stages: { website: 'done' }, field_sources: {} };
    for (const field of ['email', 'email_list', 'whatsapp_link', 'social_links', 'website_alive']) {
      if (result[field] != null && result[field] !== '' && (!Array.isArray(result[field]) || result[field].length)) patch.field_sources[field] = { v: result[field], src: 'website', at: now, conf: 0.95 };
    }
    return patch;
  }
  async function runWebsiteTask(task, owner, runId) {
    const lead = await MTK.Store.getLead(task.lead_key);
    if (!lead) { await MTK.Store.finishTask(task.task_id, owner, { status: 'skipped', last_error: 'lead_missing' }); return; }
    if (lead.email || lead.email_list?.length) { await MTK.Store.finishTask(task.task_id, owner, { status: 'done', last_error: 'already_enriched' }); return; }
    const cached = await MTK.Store.getSiteCache(task.site);
    const fresh = cached && cached.rules_version === WEBSITE_RULES_VERSION
      && Date.now() - Number(cached.fetched_at || 0) < (cached.result?.ok ? WEBSITE_CACHE_MS.ok : WEBSITE_CACHE_MS.final);
    let result;
    if (fresh) {
      result = cached.result;
      await event('website_cache_hit', { lead_key: task.lead_key, site: task.site });
    } else {
      try {
        await ensureOffscreen();
        result = await withTimeout(chromeApi.runtime.sendMessage({ target: 'offscreen', type: 'ENRICH_WEBSITE', website: task.url }), WEBSITE_TIMEOUT_MS);
        if (!result) result = { ok: false, reason: 'no_offscreen_response' };
      } catch (error) {
        result = { ok: false, reason: /timeout/i.test(error.message || '') ? 'timeout' : 'offscreen_error' };
      }
    }
    // A late reply after Stop, a cancel or another lease is discarded, not written.
    if (!(await websiteMayRun(runId))) {
      if (!fresh && result && !TRANSIENT_WEBSITE.test(result.reason || '')) await cacheWebsiteResult(task.site, result);
      return;
    }
    const now = new Date().toISOString();
    if (result.ok) {
      if (!fresh) await cacheWebsiteResult(task.site, result);
      const applied = await MTK.Store.finishTask(task.task_id, owner, { status: 'done', last_error: '' }, websitePatch(result, now));
      if (applied?.lead) {
        const scored = await scoreLead({ ...applied.lead, confidence: applied.lead.phone && applied.lead.website_alive === 'yes' ? 0.95 : applied.lead.confidence });
        await MTK.Store.saveLead(scored);
      }
      return;
    }
    const transient = TRANSIENT_WEBSITE.test(result.reason || '') && !result.blocked;
    const attempts = Number(task.attempts || 0) + 1;
    if (transient && attempts < WEBSITE_MAX_ATTEMPTS) {
      const retried = await MTK.Store.finishTask(task.task_id, owner, { status: 'queued', attempts,
        due_at: Date.now() + WEBSITE_BACKOFF_MS * 2 ** (attempts - 1), last_error: result.reason });
      if (retried) await event('website_retry', { lead_key: task.lead_key, reason: result.reason, attempts });
      return;
    }
    if (!transient && !fresh) await cacheWebsiteResult(task.site, result);
    const stage = result.blocked ? 'blocked' : 'failed';
    const finished = await MTK.Store.finishTask(task.task_id, owner,
      { status: 'failed', attempts, last_error: transient ? 'retries_exhausted' : (result.reason || stage) },
      { stages: { website: stage }, last_seen: now });
    if (!finished) return;
    if (result.blocked && !fresh) await recordWebsiteBlock({ lead_key: task.lead_key });
    else await event('website_failed', { lead_key: task.lead_key, reason: result.reason || 'website_failed' });
  }
  async function cacheWebsiteResult(site, result) {
    await MTK.Store.putSiteCache({ site, rules_version: WEBSITE_RULES_VERSION, fetched_at: Date.now(), result });
  }
  // --- Worker tabs -----------------------------------------------------------------
  // Maps only loads more results while its page is on screen: Chrome pauses rendering
  // in background tabs, so a list in a hidden tab never grows. Each worker therefore
  // gets its own unfocused window where its tab is the active one, which keeps it
  // rendering without taking over the tab the person is using. Without the windows API
  // (tests, restricted builds) it falls back to a background tab and the stall checks
  // in the feed loop report a hidden tab instead of finishing early.
  async function openWorkerTab(url) {
    if (typeof chromeApi.windows?.create === 'function') {
      try {
        const created = await chromeApi.windows.create({ url, focused: false, state: 'normal', width: 1200, height: 900 });
        const tab = created?.tabs?.[0];
        if (tab?.id != null) return tab;
        if (created?.id != null) await chromeApi.windows.remove?.(created.id).catch?.(() => {});
      } catch (error) {
        await event('worker_window_failed', { reason: error?.message || 'windows_create_failed' });
      }
    }
    return chromeApi.tabs.create({ url, active: false });
  }
  // Puts a worker tab back on screen without stealing focus: makes it the active tab
  // and un-minimizes its window.
  async function revealWorkerTab(tabId) {
    try {
      await chromeApi.tabs.update(tabId, { active: true });
      const tab = await chromeApi.tabs.get(tabId);
      if (tab?.windowId != null && typeof chromeApi.windows?.update === 'function') {
        const win = await chromeApi.windows.get?.(tab.windowId).catch?.(() => null);
        if (!win || win.state === 'minimized') await chromeApi.windows.update(tab.windowId, { state: 'normal' });
      }
    } catch (_) { /* the stall check reports it if the tab stays hidden */ }
  }
  // For a person's request ("show me the blocked tab"): the tab and its window come to
  // the front, since activating a tab inside a background window shows nothing.
  async function showTab(tabId) {
    if (!tabId) return;
    try {
      const tab = await chromeApi.tabs.update(tabId, { active: true });
      const windowId = tab?.windowId ?? (await chromeApi.tabs.get(tabId))?.windowId;
      if (windowId != null && typeof chromeApi.windows?.update === 'function') await chromeApi.windows.update(windowId, { focused: true, state: 'normal' });
    } catch (_) { /* tab already closed */ }
  }
  // --- Feed collection: Eclair's service-worker-driven loop ---------------------
  // All timing lives in the worker because Chrome throttles in-page timers in
  // background tabs: the tab only acts when told (extract a step, open a panel,
  // scroll once), so the feed keeps streaming even on an unfocused tab.
  const FEED_STEP_LIMIT = Number(globalThis.MTK_FEED_STEP_LIMIT ?? 300); // hard stop even if Maps never settles
  const FEED_READY_TRIES = 8; // ~20s for the feed to appear before pausing the job
  const PANELS_PER_STEP = 8;  // panel reads between extraction and the next scroll
  const FEED_LOADING_LIMIT = 6; // steps of spinner without progress before a diagnostic pause
  const FEED_STALL_LIMIT = 3;   // steps where the list could not move (hidden tab or stuck box) before a pause
  const FEED_RECOVERIES = 2;    // automatic reloads of a stuck search before it pauses for a person
  const PANEL_REUSE_MS = 30 * 24 * 3600_000; // a place checked this recently is not reopened

  // Shapes and saves the records from one feed step exactly like the old per-page
  // path: country context, confidence, phone parsing, dedupe, provenance.
  async function saveStepRecords(job, rawRecords, settings, collectedStart, fence) {
    const savedRecords = [];
    let added = 0;
    let collected = collectedStart;
    // One full guard check per step; commitLead still fences every single write.
    if (!(await mayAct(fence.tabId, fence))) return { records: savedRecords, added, collected, fenced: true };
    for (const raw of rawRecords) {
      if (raw.sponsored && !settings.includeSponsored) continue;
      const cardIndex = raw.card_index;
      const record = { ...raw, source_kind: 'maps', campaign_id: job.campaign_id || job.job_key,
        offering_id: job.offering_id || '', purpose: job.purpose || '',
        country_code: job.cc, city: job.city, region: job.region || '', collected_from_country: settings.collectedFromCountry || '', last_seen: new Date().toISOString(), freshness: 'unverified' };
      delete record.card_index;
      record.confidence = record.phone ? 0.75 : (record.name && record.address ? 0.5 : 0.4);
      // A lone-place result was read from the detail panel, so it keeps panel evidence.
      record.field_sources = raw.stages?.panel === 'done' && raw.field_sources ? { ...raw.field_sources }
        : Object.fromEntries(['name', 'category', 'rating', 'review_count', 'address', 'phone', 'place_id', 'cid', 'lat', 'lon'].filter((field) => record[field] != null && record[field] !== '').map((field) => [field, { v: record[field], src: 'card', at: record.last_seen, conf: 0.85 }]));
      if (record.phone) {
        const parsedPhone = MTK.parsePhone(record.phone, job.cc);
        record.phone_e164 = parsedPhone.e164;
        record.phone_type = parsedPhone.type;
      }
      const duplicate = await MTK.Store.findDuplicate(record);
      if (duplicate) {
        record.lead_key = duplicate.lead_key;
        // Seen again in a later job: a place page checked in the last 30 days is not
        // opened again, and a card re-read must not downgrade it to 'unverified'.
        const verifiedAt = Date.parse(duplicate.last_verified_at || '') || 0;
        if (duplicate.stages?.panel === 'done' && Date.now() - verifiedAt < PANEL_REUSE_MS) {
          record.stages = { ...(record.stages || {}), panel: 'done' };
          record.freshness = duplicate.freshness || 'fresh';
          record.last_verified_at = duplicate.last_verified_at;
        }
      } else {
        record.lead_key = await MTK.leadKey(record);
        // Another branch sharing this phone/website is a relationship to review, not a merge.
        const related = typeof MTK.Store.findRelated === 'function' ? await MTK.Store.findRelated(record) : [];
        if (related.length) record.related_leads = related;
      }
      const saved = await commitLead(record, fence, true);
      if (!saved) return { records: savedRecords, added, collected, fenced: true };
      collected = saved.collected;
      if (saved.capReached) return { records: savedRecords, added, collected, capReached: true };
      if (saved.targetReached) break;
      savedRecords.push({ record: saved.lead, cardIndex });
      if (saved.added) added += 1;
      if (saved.stats.daily.leads >= MTK.GUARD_DEFAULTS.dailyLeadCap) return { records: savedRecords, added, collected, capReached: true };
    }
    return { records: savedRecords, added, collected };
  }

  // Merges one verified place-panel read into a saved record (shared by the in-tab
  // click path and the detail lane). Panel values win when they are at least as
  // confident and as fresh as what the card gave us.
  function mergePanel(record, panel, job) {
    const enriched = { ...record, field_sources: { ...(record.field_sources || {}) }, stages: { ...(record.stages || {}), panel: 'done' } };
    for (const field of ['name', 'category', 'address', 'phone', 'website', 'hours', 'plus_code', 'cid', 'place_id', 'closed', 'lat', 'lon']) {
      const oldSource = record.field_sources?.[field] || {};
      const newSource = panel.field_sources?.[field] || {};
      if (panel[field] != null && panel[field] !== '' && (enriched[field] == null || enriched[field] === ''
        || (Number(newSource.conf || 0) >= Number(oldSource.conf || 0) && (Date.parse(newSource.at || '') || 0) >= (Date.parse(oldSource.at || '') || 0)))) {
        enriched[field] = panel[field];
        if (panel.field_sources?.[field]) enriched.field_sources[field] = { ...newSource, v: panel[field] };
        else if (record[field] !== panel[field]) delete enriched.field_sources[field];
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
    return enriched;
  }
  function gapFor(kind, heat) {
    if (typeof MTK.randomGap !== 'function') return 1500;
    const bounds = typeof MTK.paceBounds === 'function' ? MTK.paceBounds(kind, heat) : null;
    return bounds ? MTK.randomGap(bounds.min, bounds.max) : MTK.randomGap();
  }

  // --- Detail lane (1.3.0) -------------------------------------------------------------
  // Eclair's speed trick: the search tab only scrolls and reads cards, while a second
  // "detail" tab in the same worker window opens each business's own place page from a
  // queue. The list never waits for detail reads. The lane is in-memory: a worker
  // restart only loses pending enrichment, never a saved lead. Three failed reads in a
  // row (for example a place page that will not render in a hidden tab) switch the job
  // back to the older in-tab click path.
  const DETAIL_QUEUE_HIGH = 16;
  const DETAIL_QUEUE_LOW = 8;
  const DETAIL_FAILS_TO_DISABLE = 3;
  // In-list panel clicks time out (10s each) when the Maps window is hidden or busy.
  // Two in a row stop them for the rest of the search; card details are kept.
  const IN_TAB_FAILS_TO_STOP = 2;
  const inTabFails = new Map();
  const DETAIL_LOAD_MS = Number(globalThis.MTK_DETAIL_LOAD_MS ?? 15_000);
  const DETAIL_RETRY_MS = Number(globalThis.MTK_DETAIL_RETRY_MS ?? 600);
  const DETAIL_READ_TRIES = 14; // ~8 s of hydration polling per place
  const detailLanes = new Map();
  function placeUrl(record) {
    const href = String(record?.source_link || '');
    if (!/\/maps\/place\//.test(href)) return '';
    try {
      const url = new URL(href, 'https://www.google.com');
      if (url.protocol !== 'https:' || !/^(www\.)?google\.com$/i.test(url.hostname)) return '';
      url.searchParams.set('hl', 'en');
      return url.href;
    } catch (_) { return ''; }
  }
  function createDetailLane(feedTabId, job, fence) {
    const lane = { feedTabId, tabId: null, queue: [], busy: null, fails: 0, disabled: false, stopped: false, reads: 0, warning: false, heat: 0 };
    const sleep = (ms) => abortableSleep(ms, 200, fence);
    async function ensureTab(url) {
      if (lane.tabId != null) {
        const alive = await chromeApi.tabs.get(lane.tabId).catch(() => null);
        if (alive) { await chromeApi.tabs.update(lane.tabId, { url, active: false }); return lane.tabId; }
        lane.tabId = null;
      }
      const workers = (await chromeApi.storage.local.get(['workers'])).workers || [];
      const mine = workers.find((worker) => worker.tabId === feedTabId && worker.owner === fence.owner);
      if (!mine) return null;
      const known = mine.detailTabId != null ? await chromeApi.tabs.get(mine.detailTabId).catch(() => null) : null;
      if (known) {
        lane.tabId = known.id;
        await chromeApi.tabs.update(lane.tabId, { url, active: false });
        return lane.tabId;
      }
      const feedTab = await chromeApi.tabs.get(feedTabId).catch(() => null);
      const created = await chromeApi.tabs.create({ url, active: false, ...(feedTab?.windowId != null ? { windowId: feedTab.windowId } : {}) });
      lane.tabId = created.id;
      let kept = false;
      await mutateWorkers((latest) => latest.map((worker) => {
        if (worker.tabId !== feedTabId || worker.owner !== fence.owner) return worker;
        kept = true;
        return { ...worker, detailTabId: created.id };
      }));
      if (!kept) { await chromeApi.tabs.remove(created.id).catch(() => {}); lane.tabId = null; return null; }
      return lane.tabId;
    }
    async function readPlace(url, name) {
      const tabId = await ensureTab(url);
      if (tabId == null) return { ok: false, error: 'detail_tab_unavailable' };
      const deadline = Date.now() + DETAIL_LOAD_MS;
      while (Date.now() < deadline) {
        if (!(await stillCurrent(fence))) return { ok: false, error: 'fenced' };
        const tab = await chromeApi.tabs.get(tabId).catch(() => null);
        if (!tab) { lane.tabId = null; return { ok: false, error: 'detail_tab_closed' }; }
        if (tab.status === 'complete') break;
        await sleep(250);
      }
      // The page hydrates after "complete": poll from the worker (never throttled) until
      // the place panel shows the expected name, like Eclair's GET_MAPS_ADDRESS retries.
      let last = { ok: false, error: 'detail_unreachable' };
      for (let attempt = 0; attempt < DETAIL_READ_TRIES; attempt += 1) {
        if (!(await stillCurrent(fence))) return { ok: false, error: 'fenced' };
        try {
          const result = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'READ_PLACE', name }), 5_000);
          if (result?.blocked || result?.panel) return result;
          if (result) last = result;
        } catch (_) { /* content script still loading */ }
        await sleep(DETAIL_RETRY_MS);
      }
      return last;
    }
    // Every handed-over record is finished here (panel merge when possible, then website
    // queueing, scoring and the save), because the feed loop skips records it hands over.
    async function finish(entry, panel) {
      let record = panel ? mergePanel(entry.record, panel, job) : entry.record;
      const queued = await queueWebsiteWork(record, job);
      record = await scoreLead(queued.record);
      const saved = await commitLead(record, fence);
      if (saved && queued.queued) scheduleWebsiteDrain(0);
      if (saved) entry.record = record;
    }
    async function run() {
      while (lane.queue.length && !lane.stopped) {
        const entry = lane.queue.shift();
        if (!(await mayAct(feedTabId, fence))) { lane.stopped = true; await event('detail_lane_stopped', { job_key: job.job_key, reason: 'not_current' }); break; }
        if (lane.disabled) { await finish(entry, null); continue; }
        await sleep(gapFor('panel', lane.heat));
        let result;
        try { result = await readPlace(entry.url, entry.record.name); } catch (error) { result = { ok: false, error: error.message }; }
        if (result?.error === 'fenced') { lane.stopped = true; await event('detail_lane_stopped', { job_key: job.job_key, reason: 'fenced' }); break; }
        if (result?.blocked) {
          lane.stopped = true;
          const local = await chromeApi.storage.local.get(['guard']);
          await blockDetected(lane.tabId ?? feedTabId, job, local.guard || {}, { kind: result.kind || 'captcha', fence });
          break;
        }
        if (result?.panel) {
          lane.fails = 0;
          lane.reads += 1;
          await finish(entry, result.panel);
          continue;
        }
        lane.fails += 1;
        lane.warning = true;
        await event('panel_skipped', { job_key: job.job_key, reason: result?.error || 'detail_not_verified', lane: 'detail' });
        if (lane.fails >= DETAIL_FAILS_TO_DISABLE && !lane.disabled) {
          lane.disabled = true;
          await event('detail_lane_disabled', { job_key: job.job_key, reason: result?.error || 'detail_not_verified' });
        }
        await finish(entry, null);
      }
    }
    function wake() {
      if (lane.busy || lane.stopped || !lane.queue.length) return;
      lane.busy = run().catch((error) => event('detail_lane_failed', { job_key: job.job_key, reason: error.message }))
        .finally(() => { lane.busy = null; wake(); });
    }
    lane.enqueue = (entry) => { lane.queue.push(entry); wake(); };
    // Waits for the queue to fall to `low` items (backpressure) or to empty (drain).
    lane.waitBelow = async (low = 0) => {
      while (!lane.stopped && (lane.queue.length > low || (low === 0 && lane.busy))) {
        wake();
        if (!lane.busy) break;
        await lane.busy;
      }
    };
    lane.drain = () => lane.waitBelow(0);
    lane.takeReads = () => { const reads = lane.reads; lane.reads = 0; return reads; };
    lane.takeWarning = () => { const warning = lane.warning; lane.warning = false; return warning; };
    lane.stop = () => { lane.stopped = true; lane.queue.length = 0; };
    return lane;
  }

  async function noteInTabFail(failKey, job, reason) {
    const fails = Number(inTabFails.get(failKey) || 0) + 1;
    inTabFails.set(failKey, fails);
    if (inTabFails.size > 50) inTabFails.delete(inTabFails.keys().next().value);
    if (fails === IN_TAB_FAILS_TO_STOP) await event('panel_reads_stopped', { job_key: job.job_key, reason });
  }
  // Panel enrichment. Records with a place link go to the detail lane (non-blocking);
  // the rest are read in-tab by clicking their card, which must happen now, while the
  // extracted cards are still rendered — Maps virtualises them away once the feed scrolls.
  // Returns the number of in-tab panels opened, or null when a block paused the job.
  async function enrichStepPanels(tabId, job, savedRecords, fence, lane = null, heat = 0) {
    let panelCount = 0;
    for (const entry of savedRecords) {
      if (entry.record.stages?.panel === 'done' || !MTK.panelWorthOpening(entry.record)) continue;
      const url = lane && !lane.disabled && !lane.stopped ? placeUrl(entry.record) : '';
      if (url) {
        entry.lane = true;
        lane.enqueue({ record: entry.record, url });
        continue;
      }
      if (panelCount >= PANELS_PER_STEP) continue;
      const failKey = `${fence.runId}|${fence.jobKey}`;
      if (Number(inTabFails.get(failKey) || 0) >= IN_TAB_FAILS_TO_STOP) continue;
      // Stop stays instant mid-run: the sleep is abortable and the loop checks the
      // running flag between panels (records already saved are kept, of course).
      if (!(await mayAct(tabId, fence))) return null;
      panelCount += 1;
      await abortableSleep(gapFor('panel', heat), 400, fence);
      try {
        if (!(await mayAct(tabId, fence))) return null;
        const panelResult = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'READ_PANEL', cardIndex: entry.cardIndex, name: entry.record.name }), 10_000);
        if (!(await stillCurrent(fence))) return null;
        if (panelResult?.blocked) {
          const local = await chromeApi.storage.local.get(['guard']);
          await blockDetected(tabId, job, local.guard || {}, { kind: panelResult.kind || 'captcha', fence });
          return null;
        }
        if (!panelResult?.panel) {
          await event('panel_skipped', { job_key: job.job_key, reason: panelResult?.error || 'panel_not_verified' });
          await noteInTabFail(failKey, job, panelResult?.error || 'panel_not_verified');
          continue;
        }
        inTabFails.delete(failKey);
        const enriched = mergePanel(entry.record, panelResult.panel, job);
        if (!(await commitLead(enriched, fence))) return null;
        entry.record = enriched;
      } catch (error) {
        await event('panel_skipped', { job_key: job.job_key, reason: error.message });
        await noteInTabFail(failKey, job, error.message);
      }
    }
    if (lane && lane.queue.length > DETAIL_QUEUE_HIGH) await lane.waitBelow(DETAIL_QUEUE_LOW);
    return panelCount;
  }

  // Closes out a finished feed job: bookkeeping, stats, worker cleanup, next job.
  // A cap ends a job as 'partial' (continuation possible); a real end of list is 'done'.
  // finish_reason records which signal ended it (plan §7.4).
  async function finishFeedJob(tabId, job, collected, startedCollected, steps, reason, fence, status = 'done') {
    // Pending detail reads finish first: they belong to this job and need its lease.
    await detailLanes.get(tabId)?.drain();
    if (!(await stillCurrent(fence))) return;
    const done = await MTK.Store.finishJobIfOwner(fence, { page: steps, feed_steps: steps, status, finish_reason: reason,
      lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: status === 'partial' ? reason : '' });
    if (!done) return;
    await publishStats();
    await releaseWorker(tabId, fence, true);
    await event('job_done', { job_key: job.job_key, collected, reason });
    scheduleDrive(0);
    void afterJobDone(job);
  }

  // --- Organic search collection (plan §3.3) -------------------------------------------
  // Page-at-a-time through the verified Next cursor. Results are STAGED for review:
  // snippet evidence only, never a confirmed phone, never auto-sent to the CRM.
  const SEARCH_NOT_READY_LIMIT = Number(globalThis.MTK_SEARCH_READY_TRIES ?? 6);

  async function scanJob(tabId, job, fence) {
    if (String(job.source || '') === 'google_search') return collectSearch(tabId, job, fence);
    return collectFeed(tabId, job, fence);
  }

  // Stages organic results (plan §3.3): a snippet is a lower-confidence observation,
  // so every row waits for human review and a snippet phone is kept as labeled
  // evidence — never parsed into the business's phone.
  async function saveSearchRecords(job, organicRecords, settings, collectedStart, fence) {
    const savedRecords = [];
    let added = 0;
    let collected = collectedStart;
    for (const raw of organicRecords || []) {
      if (!(await mayAct(fence.tabId, fence))) return { records: savedRecords, added, collected, fenced: true };
      if (!raw?.title || !raw?.url) continue;
      let destination;
      try {
        destination = new URL(raw.url);
        if (!['http:', 'https:'].includes(destination.protocol) || destination.username || destination.password ||
          MTK.isNeverVisitHost(destination.hostname)) continue;
      } catch (_) { continue; }
      const now = new Date().toISOString();
      const record = {
        name: raw.title,
        website: raw.url,
        source_kind: 'google_search',
        snippet: raw.snippet || '',
        source_link: (await chromeApi.tabs.get(fence.tabId)).url,
        query: { keyword: job.keyword, city: job.city, cc: job.cc, start: Number(job.next_start || 0) },
        requested_geography: { city: job.city, country_code: job.cc },
        observed_geography: null,
        campaign_id: job.campaign_id || job.job_key,
        offering_id: job.offering_id || '', purpose: job.purpose || '',
        collected_from_country: settings.collectedFromCountry || '',
        last_seen: now,
        freshness: 'unverified',
        needs_review: true,
        confidence: 0.35
      };
      if (raw.snippet_phone) record.snippet_phone = String(raw.snippet_phone).slice(0, 40);
      // The snippet (and any phone-shaped number in it) travels as provenance, so
      // the reviewer sees exactly what the search page said and nothing invented.
      record.field_sources = {
        name: { v: raw.title, src: 'google_search_title', url: record.source_link, at: now, conf: 0.4,
          rationale: 'Search title, not verified first-party identity' },
        website: { v: raw.url, src: 'google_search_destination', url: record.source_link, at: now, conf: 0.4,
          rationale: 'Canonical candidate destination; no first-party visit has verified the business' },
        snippet: { v: raw.snippet || '', src: 'google_search_snippet', url: record.source_link, at: now, conf: 0.4,
          rationale: 'Lower-confidence result snippet; phone-shaped text is not a verified business phone' }
      };
      // Search titles alone cannot identify a business or branch. Keep the
      // canonical destination identity separate from higher-confidence Maps rows.
      record.lead_key = `search:${await MTK.sha1(destination.href)}`;
      record.related_leads = await MTK.Store.findRelated(record);
      const saved = await commitLead(record, fence, true);
      if (!saved) return { records: savedRecords, added, collected, fenced: true };
      collected = saved.collected;
      if (saved.capReached) return { records: savedRecords, added, collected, capReached: true };
      if (saved.targetReached) break;
      savedRecords.push(saved.lead);
      if (saved.added) added += 1;
      if (saved.stats.daily.leads >= MTK.GUARD_DEFAULTS.dailyLeadCap) return { records: savedRecords, added, collected, capReached: true };
    }
    return { records: savedRecords, added, collected };
  }

  async function finishSearchJob(tabId, job, collected, pages, reason, fence, status = 'done') {
    if (!(await stillCurrent(fence))) return;
    const done = await MTK.Store.finishJobIfOwner(fence, { status, finish_reason: reason, search_pages: pages,
      lease_owner: '', lease_expires_at: 0, active_tab_id: null, next_action_at: 0,
      last_error: status === 'partial' ? reason : '' });
    if (!done) return;
    await publishStats();
    await releaseWorker(tabId, fence, true);
    await event('job_done', { job_key: job.job_key, collected, reason, source: 'google_search' });
    scheduleDrive(0);
    void afterJobDone(job);
  }

  async function collectSearch(tabId, job, fence) {
    let settings = (await chromeApi.storage.local.get(['settings'])).settings || {};
    const startedCollected = Number(job.collected || 0);
    let collected = startedCollected;
    let pages = Number(job.search_pages || 0);
    let currentStart = Number(job.next_start || 0) || null;
    let notReadyTries = 0;
    while (true) {
      if (!(await mayAct(tabId, fence))) return;
      settings = (await chromeApi.storage.local.get(['settings'])).settings || {};
      if (!(await updateOwned(fence, { heartbeat_at: Date.now(), lease_expires_at: Date.now() + 120_000 }))) return;
      if (!(await mayAct(tabId, fence))) return;
      // The kill switch is re-checked live: switching the source off mid-run parks
      // the job at the next page boundary instead of continuing to search.
      if (!searchSourceEnabled(settings)) {
        if (!(await updateOwned(fence, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null,
          next_start: currentStart || 0, last_error: 'search_source_disabled' }))) return;
        await releaseWorker(tabId, fence, true);
        await event('search_source_disabled', { job_key: job.job_key });
        return;
      }
      // If the worker died between checkpoint and navigation, the old page may
      // still be open. Reconcile it to the durable cursor before reading again.
      const actualUrl = new URL((await chromeApi.tabs.get(tabId)).url);
      if (Number(actualUrl.searchParams.get('start') || 0) !== Number(currentStart || 0)) {
        if (!(await mayAct(tabId, fence))) return;
        await chromeApi.tabs.update(tabId, { url: organicSearchUrl({ ...job, next_start: currentStart }), active: false });
        return;
      }
      let response = null;
      try {
        response = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'SEARCH_STEP', query: { keyword: job.keyword, city: job.city, cc: job.cc, page: pages + 1, start: currentStart } }));
      } catch (_) { response = null; }
      if (!(await stillCurrent(fence))) return;
      if (response?.blocked) {
        const local = await chromeApi.storage.local.get(['guard']);
        await blockDetected(tabId, job, local.guard || {}, { kind: response.kind || 'captcha', fence });
        return;
      }
      // A page that is still rendering is never a parse failure — bounded retries,
      // and only then a diagnostic pause (never a fake "no results").
      if (!response || (!Array.isArray(response.organic) && !response.no_results) ||
        (!response.no_results && !response.organic?.length && response.drift?.length)) {
        notReadyTries += 1;
        if (notReadyTries >= SEARCH_NOT_READY_LIMIT) {
          if (!(await updateOwned(fence, { status: 'paused', lease_owner: '', lease_expires_at: 0, active_tab_id: tabId, last_error: 'search_not_ready' }))) return;
          await releaseWorker(tabId, fence);
          await event('parser_drift', { job_key: job.job_key, reason: 'search_not_ready' });
          return;
        }
        await abortableSleep(Number(globalThis.MTK_FEED_RETRY_MS ?? 2500), 400, fence);
        continue;
      }
      notReadyTries = 0;
      if (Array.isArray(response.drift) && response.drift.length) await event('search_drift', { job_key: job.job_key, signals: response.drift.slice(0, 10).join('|') });
      const saved = await saveSearchRecords(job, response.organic || [], settings, collected, fence);
      collected = saved.collected;
      if (saved.fenced) return;
      if (saved.capReached) {
        await event('daily_cap', { cap: MTK.GUARD_DEFAULTS.dailyLeadCap, in_run: true });
        await stop('daily_cap', fence);
        return;
      }
      pages += 1;
      if (!(await MTK.Store.saveCheckpointIfOwner(fence, { page: pages, index: (response.organic || []).length }))) return;
      if (response.drift?.some?.((signal) => /^next_cursor/.test(signal))) {
        if (!(await updateOwned(fence, { status: 'paused', search_pages: pages, lease_owner: '',
          lease_expires_at: 0, active_tab_id: tabId, last_error: 'search_pagination_drift' }))) return;
        await releaseWorker(tabId, fence);
        return;
      }
      const target = Number(job.target || 60);
      if (collected >= target) {
        await finishSearchJob(tabId, job, collected, pages, 'search_target_reached', fence, 'partial');
        return;
      }
      const nextStart = response.no_results ? null
        : (Number(response.next_start) > 0 ? Number(response.next_start) : null);
      if (nextStart != null && (!Number.isInteger(nextStart) || nextStart <= Number(currentStart || 0))) {
        if (!(await updateOwned(fence, { status: 'paused', lease_owner: '', lease_expires_at: 0,
          active_tab_id: tabId, last_error: 'search_cursor_not_monotonic' }))) return;
        await releaseWorker(tabId, fence);
        return;
      }
      if (nextStart == null || nextStart === currentStart) {
        await finishSearchJob(tabId, job, collected, pages, response.no_results && collected === startedCollected ? 'search_no_results' : 'search_end_of_results', fence);
        return;
      }
      if (pages >= Math.min(30, Number(job.max_search_pages || 20))) {
        await finishSearchJob(tabId, job, collected, pages, 'search_page_budget', fence, 'partial');
        return;
      }
      currentStart = nextStart;
      // Persist the verified cursor before navigating so a crash between pages
      // resumes honestly instead of re-collecting or skipping results.
      const gapMs = typeof MTK.randomGap === 'function' ? MTK.randomGap() : 5000;
      if (!(await updateOwned(fence, { next_start: currentStart, search_pages: pages,
        next_action_at: Date.now() + gapMs, lease_expires_at: Date.now() + gapMs + 120_000 }))) return;
      if (!(await stillCurrent(fence))) return;
      await abortableSleep(gapMs, 400, fence);
      if (!(await mayAct(tabId, fence))) return;
      await chromeApi.tabs.update(tabId, { url: organicSearchUrl({ ...job, next_start: currentStart }), active: false });
      if (!(await stillCurrent(fence))) return;
      // The scan ends here on purpose: the next page's content script reports
      // PAGE_READY and scanTab resumes from the persisted cursor; the periodic
      // drive alarm is the restart-safe fallback if that signal is lost.
      scheduleDrive(Number(globalThis.MTK_SEARCH_RESUME_MS ?? 30_000));
      return;
    }
  }

  async function collectFeed(tabId, job, fence) {
    const lane = createDetailLane(tabId, job, fence);
    detailLanes.set(tabId, lane);
    try {
      return await collectFeedSteps(tabId, job, fence, lane);
    } finally {
      lane.stop();
      if (detailLanes.get(tabId) === lane) detailLanes.delete(tabId);
    }
  }
  async function collectFeedSteps(tabId, job, fence, lane) {
    const tabUrl = (await withTabRetry(() => chromeApi.tabs.get(tabId))).url || '';
    let settings = (await chromeApi.storage.local.get(['settings'])).settings || {};
    const startedCollected = Number(job.collected || 0);
    let collected = startedCollected;
    let steps = Number(job.feed_steps || 0);
    let stable = 0;
    let lastHeight = 0;
    let lastSignature = '';
    let loadingStreak = 0;
    let stalls = 0;
    let finalPass = false;
    let notReadyTries = 0;
    let everCards = false;
    let panelStreak = Number(job.panel_streak || 0);
    let panelLimit = Number(job.panel_streak_limit || 0) || (typeof MTK.newPanelLimit === 'function' ? MTK.newPanelLimit() : 30);
    // Adaptive pacing state (guard.js nextHeat): persisted on the job so a resumed job
    // keeps its caution level.
    let pace = { heat: Number(job.pace_heat || 0), clean: 0 };
    const warmUp = async (reason) => {
      if (typeof MTK.nextHeat !== 'function') return;
      const before = pace.heat;
      pace = MTK.nextHeat(pace, { warning: true });
      lane.heat = pace.heat;
      if (pace.heat !== before) await event('pace_slower', { job_key: job.job_key, heat: pace.heat, reason });
    };
    lane.heat = pace.heat;
    // Recover before pausing (1.3.0): a list that never appears, keeps spinning or stops
    // moving is reloaded up to FEED_RECOVERIES times. The reload lands back in scanTab
    // through the tab's "complete" event (or the next alarm), resuming from the saved
    // step count; dedupe skips what was already saved. Returns true when it reloaded.
    const recover = async (reason) => {
      const attempts = Number(job.recoveries || 0);
      if (attempts >= FEED_RECOVERIES) return false;
      if (!(await updateOwned(fence, { recoveries: attempts + 1, page: steps, feed_steps: steps, last_error: '' }))) return true;
      await event('feed_recovering', { job_key: job.job_key, reason, attempt: attempts + 1 });
      if (reason === 'feed_tab_hidden') await revealWorkerTab(tabId);
      await warmUp(reason);
      if (!(await mayAct(tabId, fence))) return true;
      await chromeApi.tabs.update(tabId, { url: searchUrl(job) }).catch(() => {});
      return true;
    };
    while (true) {
      // STOP is honored between every step; already-saved records are kept.
      if (!(await mayAct(tabId, fence))) return;
      settings = (await chromeApi.storage.local.get(['settings'])).settings || {};
      // The loop can outlive a single lease window on long feeds, so renew it.
      if (!(await updateOwned(fence, { heartbeat_at: Date.now(), lease_expires_at: Date.now() + 120_000 }))) return;
      if (!(await mayAct(tabId, fence))) return;
      const response = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'FEED_STEP', query: { keyword: job.keyword, city: job.city, cc: job.cc, page: steps + 1, url: tabUrl } }));
      if (!(await stillCurrent(fence))) return;
      if (response.blocked) {
        const local = await chromeApi.storage.local.get(['guard']);
        await blockDetected(tabId, job, local.guard || {}, { kind: response.kind || 'captcha', fence });
        return;
      }
      // The feed renders asynchronously — give it a bounded number of tries before
      // declaring the page unparseable (Eclair's waitForFeed lesson).
      if (!response.feedReady || (!everCards && !Number(response.cardCount || 0) && !response.noResults)) {
        notReadyTries += 1;
        if (notReadyTries >= FEED_READY_TRIES) {
          if (await recover('feed_not_ready')) return;
          if (!(await updateOwned(fence, { status: 'paused', lease_owner: '', lease_expires_at: 0, active_tab_id: tabId, last_error: 'feed_not_ready' }))) return;
          await releaseWorker(tabId, fence);
          await event('parser_drift', { job_key: job.job_key, card_count: 0, reason: 'feed_not_ready' });
          return;
        }
        if (notReadyTries === 3) await warmUp('feed_slow');
        await abortableSleep(Number(globalThis.MTK_FEED_RETRY_MS ?? 2500), 400, fence);
        continue;
      }
      notReadyTries = 0;
      if (Number(response.cardCount || 0) > 0) everCards = true;
      if (response.drift && everCards) {
        if (!(await updateOwned(fence, { status: 'paused', lease_owner: '', lease_expires_at: 0, active_tab_id: tabId, last_error: 'parser_drift' }))) return;
        await releaseWorker(tabId, fence);
        await event('parser_drift', { job_key: job.job_key, card_count: response.cardCount || 0 });
        return;
      }
      const hits = response.selectorHits || {};
      const driftSignals = Object.entries(hits).filter(([, index]) => Number(index) > 0);
      if (driftSignals.length) await event('selector_fallback', { job_key: job.job_key, ...Object.fromEntries(driftSignals) });
      const saved = await saveStepRecords(job, response.records || [], settings, collected, fence);
      collected = saved.collected;
      if (saved.fenced) return;
      if (saved.capReached) {
        await event('daily_cap', { cap: MTK.GUARD_DEFAULTS.dailyLeadCap, in_run: true });
        await stop('daily_cap', fence);
        return;
      }
      // Panel reads use the just-extracted card indexes — they are only valid before
      // the next scroll, which is why the scroll happens at the end of the iteration.
      const panels = await enrichStepPanels(tabId, job, saved.records, fence, lane, pace.heat);
      if (panels === null) return; // a block paused the job during enrichment
      panelStreak += panels + lane.takeReads();
      let websiteQueued = false;
      if (!(await mayAct(tabId, fence))) return;
      for (const entry of saved.records) {
        // Records handed to the detail lane are scored and saved there, after their panel read.
        if (entry.lane) continue;
        const queued = await queueWebsiteWork(entry.record, job);
        websiteQueued ||= queued.queued;
        entry.record = await scoreLead(queued.record);
        if (!(await commitLead(entry.record, fence))) return;
      }
      if (websiteQueued) scheduleWebsiteDrain(0);
      steps += 1;
      if (!(await stillCurrent(fence))) return;
      if (!(await MTK.Store.saveCheckpointIfOwner(fence, { page: steps, index: Number(response.cardCount || 0) }))) return;
      const target = Number(job.target || 60);
      if (response.noResults || collected >= target || response.reachedEnd) {
        await finishFeedJob(tabId, job, collected, startedCollected, steps, collected >= target ? 'target_reached' : (response.noResults ? 'no_results' : response.single ? 'single_place' : 'end_of_list'), fence);
        return;
      }
      if (!(await mayAct(tabId, fence))) return;
      // Eclair pacing: track opened panels across steps; after every 25-40 of them
      // the next gap grows by a 60-120s breather and the threshold re-rolls. The
      // breather is served by the scheduler, not a sleep, so the worker idles cleanly.
      const loadingNow = Boolean(response.loading) && saved.added === 0;
      const stepWarning = lane.takeWarning() || loadingNow;
      if (stepWarning) await warmUp(loadingNow ? 'feed_loading' : 'detail_reads_failing');
      else if (typeof MTK.nextHeat === 'function') {
        const before = pace.heat;
        pace = MTK.nextHeat(pace, {});
        lane.heat = pace.heat;
        if (pace.heat < before) await event('pace_faster', { job_key: job.job_key, heat: pace.heat });
      }
      const pacing = typeof MTK.pacingDecision === 'function' ? MTK.pacingDecision(panelStreak, panelLimit, pace.heat) : null;
      if (pacing?.cooldown) await event('pacing_cooldown', { job_key: job.job_key, panels: panelStreak, ms: pacing.cooldownMs });
      if (!(await mayAct(tabId, fence))) return;
      const scroll = await withTimeout(chromeApi.tabs.sendMessage(tabId, { type: 'FEED_SCROLL' }));
      if (!(await stillCurrent(fence))) return;
      if (scroll.blocked) {
        const local = await chromeApi.storage.local.get(['guard']);
        await blockDetected(tabId, job, local.guard || {}, { kind: scroll.kind || 'captcha', fence });
        return;
      }
      if (!scroll.feedReady) throw new Error('feed_missing');
      if (scroll.reachedEnd) {
        // The last scroll can render the final cards together with the end marker: run
        // one more extraction before calling the list exhausted (plan §7.4).
        if (finalPass) {
          await finishFeedJob(tabId, job, collected, startedCollected, steps, 'end_of_list', fence);
          return;
        }
        finalPass = true;
      }
      // Settling needs more than a constant height: the rendered listing keys must be
      // unchanged, nothing new may have committed, and Maps must not be loading. A feed
      // that keeps loading without progress is a diagnostic pause, never a completion.
      const height = Number(scroll.feedHeight || 0);
      const signature = (response.records || []).map((record) => record.place_id || record.cid || MTK.normText(record.name || '')).join('|');
      const loading = Boolean(scroll.loading || response.loading);
      loadingStreak = loading && saved.added === 0 ? loadingStreak + 1 : 0;
      if (loadingStreak >= FEED_LOADING_LIMIT) {
        if (await recover('feed_stuck_loading')) return;
        if (!(await updateOwned(fence, { status: 'paused', lease_owner: '', lease_expires_at: 0, active_tab_id: tabId, page: steps, feed_steps: steps, last_error: 'feed_stuck_loading' }))) return;
        await releaseWorker(tabId, fence);
        await event('parser_drift', { job_key: job.job_key, card_count: response.cardCount || 0, reason: 'feed_stuck_loading' });
        return;
      }
      // A list only "settles" when it really sits at the bottom of a visible page. Maps
      // stops loading in a hidden tab and a box that cannot move looks identical to the
      // end of the list, so both are stalls to fix or report, never a completion.
      const noProgress = !finalPass && !loading && saved.added === 0 && height > 0 && height === lastHeight && signature === lastSignature;
      const hidden = scroll.visible === false;
      const boxStuck = scroll.moved === false && scroll.atBottom === false;
      if (noProgress && (hidden || boxStuck)) {
        stalls += 1;
        if (hidden && stalls === 1) await revealWorkerTab(tabId);
        if (stalls >= FEED_STALL_LIMIT) {
          const reason = hidden ? 'feed_tab_hidden' : 'feed_scroll_stuck';
          if (await recover(reason)) return;
          if (!(await updateOwned(fence, { status: 'paused', lease_owner: '', lease_expires_at: 0, active_tab_id: tabId, page: steps, feed_steps: steps, last_error: reason }))) return;
          await releaseWorker(tabId, fence);
          await event(reason, { job_key: job.job_key, card_count: response.cardCount || 0, scroll_top: Number(scroll.scrollTop || 0), scrollable: scroll.scrollable !== false });
          return;
        }
      } else if (!noProgress) stalls = 0;
      const settled = noProgress && !hidden && !boxStuck;
      if (height > 0 && !settled) lastHeight = height;
      lastSignature = signature;
      stable = settled ? stable + 1 : 0;
      if (stable >= 3) {
        await finishFeedJob(tabId, job, collected, startedCollected, steps, 'feed_settled', fence);
        return;
      }
      if (steps >= FEED_STEP_LIMIT) {
        await finishFeedJob(tabId, job, collected, startedCollected, steps, 'step_limit', fence, 'partial');
        return;
      }
      // Persist progress so a worker restart resumes from honest state.
      const nextActionAt = pacing?.cooldown ? Date.now() + pacing.gapMs : 0;
      if (!(await updateOwned(fence, { page: steps, feed_steps: steps, next_action_at: nextActionAt,
        lease_expires_at: Math.max(Date.now(), nextActionAt) + 120_000,
        panel_streak: pacing ? pacing.streak : panelStreak, pace_heat: pace.heat,
        ...(saved.added > 0 && Number(job.recoveries || 0) ? { recoveries: 0 } : {}),
        panel_streak_limit: pacing?.cooldown && typeof MTK.newPanelLimit === 'function' ? MTK.newPanelLimit() : panelLimit }))) return;
      if (pacing?.cooldown) {
        await lane.drain();
        if (!(await stillCurrent(fence))) return;
        await mutateWorkers((workers) => workers.map((worker) => worker.tabId === tabId && worker.owner === fence.owner
          ? { ...worker, nextActionAt, nextPage: steps } : worker));
        scheduleDrive(pacing.gapMs || 0);
        return;
      }
      await abortableSleep(gapFor('step', pace.heat), 400, fence);
    }
  }
  async function scanTab(tabId, job) {
    // Acquire before the first await; readiness/alarm events can arrive concurrently.
    // Persisted scanning is diagnostic only and cannot lock a restarted worker.
    if (restoring || activeScans.has(tabId)) return;
    activeScans.add(tabId);
    let fence = null;
    try {
      await bootReady;
      const currentWorkers = (await chromeApi.storage.local.get(['workers'])).workers || [];
      const currentWorker = currentWorkers.find((worker) => worker.tabId === tabId);
      if (currentWorker?.scanning && currentWorker.scanOwner !== ownerPrefix) {
        await event('stale_scan_recovered', { job_key: job.job_key, previous_owner: String(currentWorker.scanOwner || 'unknown') });
      }
      if (!currentWorker) return;
      const runId = await ensureRun();
      if (!runId || (currentWorker.runId && currentWorker.runId !== runId)) return;
      const owner = String(currentWorker.owner || job.lease_owner || `${ownerPrefix}-${++ownerSequence}`);
      const attached = await MTK.Store.attachJobToRun(job.job_key, owner, runId, tabId);
      if (!attached) return;
      fence = { runId, owner, jobKey: job.job_key, tabId };
      if (!(await stillCurrent(fence))) return;
      if (Math.max(Number(currentWorker.nextActionAt || 0), Number(attached.next_action_at || 0)) > Date.now()) return;
      await mutateWorkers((workers) => workers.map((worker) => worker.tabId === tabId && worker.job_key === job.job_key
        ? { ...worker, owner, runId, scanning: true, scanOwner: ownerPrefix, scanStartedAt: Date.now() } : worker));
      // The whole feed scan runs inside collectFeed: extract → save → panels → scroll,
      // one service-worker-driven iteration at a time (Eclair's MAPS_STEP discipline).
      // Source routing: every adapter rides the same durable engine — one scheduler,
      // one lease/fence discipline, one shared Google guard. A new source is a scan
      // flavor, never a second loop with its own rules.
      await scanJob(tabId, attached, fence);
    } catch (error) {
      if (!fence || !(await stillCurrent(fence))) return;
      try {
        if (!(await mayAct(tabId, fence))) return;
        await chromeApi.scripting.executeScript({ target: { tabId }, files: ['shared.js', 'lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'lib/compliance.js', 'lib/parse-search.js', 'lib/parse-panel.js', 'content.js'] });
        if (!(await stillCurrent(fence))) return;
        await scanJob(tabId, await getJob(job.job_key), fence);
      } catch (retryError) {
        if (!(await updateOwned(fence, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: retryError.message }))) return;
        await releaseWorker(tabId, fence, true);
        await event('content_unavailable', { job_key: job.job_key, reason: retryError.message });
      }
    } finally {
      try {
        if (fence) await mutateWorkers((workers) => workers.map((worker) =>
          worker.tabId === tabId && worker.owner === fence.owner && worker.runId === fence.runId
            ? { ...worker, scanning: false } : worker));
      } finally { activeScans.delete(tabId); }
    }
  }
  function drive() {
    if (restoring) return Promise.resolve();
    if (driveInFlight) { driveAgain = true; return driveInFlight; }
    activeDrives += 1;
    driveInFlight = (async () => {
      await bootReady;
      let passes = 0;
      do {
        driveAgain = false;
        await driveOnce();
      } while (driveAgain && ++passes < 2 && !restoring);
    })().finally(() => {
      activeDrives -= 1;
      driveInFlight = null;
      if (driveAgain && !restoring) scheduleDrive(0);
    });
    return driveInFlight;
  }
  async function driveOnce() {
    const current = await state();
    if (!current.running) return;
    const runId = await ensureRun();
    if (!runId) return;
    const local = await chromeApi.storage.local.get(['guard', 'stats', 'workers']);
    let guard = local.guard || {};
    const todayKey = dailyKey();
    if (guard.day !== todayKey && guard.stopForDay) {
      guard = { ...guard, day: todayKey, blocksToday: 0, stopForDay: false };
      await chromeApi.storage.local.set({ guard });
    }
    if (Number(guard.cooldownUntil || 0) > Date.now() || guard.stopForDay || guard.requiresHuman) return;
    const durableStats = await MTK.Store.getStats();
    const daily = durableStats?.daily || local.stats?.daily || {};
    const today = daily.date === dailyKey() ? daily : { date: dailyKey(), leads: 0 };
    if (Number(today.leads || 0) >= MTK.GUARD_DEFAULTS.dailyLeadCap) {
      await stop('daily_cap', { runId });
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
      if ((await chromeApi.storage.local.get(['run', 'running'])).run?.id !== runId) return;
      const job = await getJob(worker.job_key);
      const fence = { runId, owner: worker.owner, jobKey: worker.job_key, tabId: worker.tabId };
      if (!job || (worker.runId && worker.runId !== runId)) { await releaseWorker(worker.tabId, fence); continue; }
      try {
        const attached = await MTK.Store.attachJobToRun(job.job_key, worker.owner, runId, worker.tabId);
        if (!attached) {
          const released = await MTK.Store.updateJobIfOwner(job.job_key, worker.owner, {
            status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: 'lease_lost' });
          await releaseWorker(worker.tabId, fence, Boolean(released));
          await event('stale_worker_dropped', { job_key: job.job_key });
          continue;
        }
        const tab = await withTabRetry(() => chromeApi.tabs.get(worker.tabId));
        if (!(await stillCurrent(fence))) continue;
        if (tab.discarded) {
          if (await mayAct(worker.tabId, fence)) await chromeApi.tabs.update(worker.tabId, { url: tab.url, active: false });
          continue;
        }
        // A scheduled breather (panel-streak pacing) is served by the clock, not a
        // sleep: the worker stays parked until nextActionAt, then scans again.
        if (Math.max(Number(worker.nextActionAt || 0), Number(attached.next_action_at || 0)) > Date.now()) continue;
        if (tab.status === 'complete') launchScan(worker.tabId, attached);
      } catch (error) {
        const requeued = await MTK.Store.updateJobIfOwner(job.job_key, worker.owner,
          { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: error.message || 'tab_unavailable' });
        await releaseWorker(worker.tabId, fence, Boolean(requeued));
        await event('tab_reaped', { job_key: worker.job_key, reason: error.message || 'tab_unavailable' });
      }
    }
    let created = 0;
    const limit = tabLimit(settingsLocal.settings);
    while (created < limit) {
      const latest = await chromeApi.storage.local.get(['run', 'running', 'workers']);
      if (!latest.running || latest.run?.id !== runId || (latest.workers || []).length >= limit) break;
      const owner = `${ownerPrefix}-${++ownerSequence}`;
      // A disabled source lane is parked untouched (status stays queued, no attempt
      // burned, no tab opened); it resumes the moment the source is enabled again.
      const job = await MTK.Store.claimNextJob(owner, Date.now(), runId,
        searchSourceEnabled(settingsLocal.settings) ? {} : { parkIf: (entry) => String(entry.source || '') === 'google_search', parkReason: 'search_source_disabled' });
      if (!job) break;
      let tab;
      try {
        tab = await openWorkerTab(searchUrl(job));
        const attached = await MTK.Store.updateJobIfOwner(job.job_key, owner, { active_tab_id: tab.id }, runId);
        if (!attached) { await chromeApi.tabs.remove(tab.id).catch(() => {}); break; }
        const registered = await stateWrite(async () => {
          const local = await chromeApi.storage.local.get(['run', 'running', 'workers']);
          if (!local.running || local.run?.id !== runId) return false;
          await chromeApi.storage.local.set({ workers: [...(local.workers || []),
            { tabId: tab.id, job_key: job.job_key, owner, runId, nextActionAt: Number(job.next_action_at || 0) }] });
          return true;
        });
        if (!registered) { await chromeApi.tabs.remove(tab.id).catch(() => {}); break; }
        created += 1;
      } catch (error) {
        await MTK.Store.updateJobIfOwner(job.job_key, owner, { status: 'queued', lease_owner: '', lease_expires_at: 0,
          active_tab_id: null, last_error: error.message }, runId);
        if (tab) await chromeApi.tabs.remove(tab.id).catch(() => {});
        await event('tab_create_failed', { job_key: job.job_key, reason: error.message });
        break;
      }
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
        if (typeof MTK.Store.getExecution === 'function') stored.dashboardRevision = (await MTK.Store.getExecution('dashboard_revision'))?.value || 0;
        if (typeof MTK.Store.countByKey === 'function') {
          stored.enrichment = Object.fromEntries(await Promise.all(['queued', 'leased', 'done', 'failed', 'skipped', 'cancelled']
            .map(async (status) => [status, await MTK.Store.countByKey('tasks', 'status', status)])));
        }
        if (typeof MTK.Store.getStats === 'function') stored.stats = (await MTK.Store.getStats()) || stored.stats;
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
        return sendResponse({ ok: true, ...stored, counts: { leads: leadCount, jobs: jobs.length, queued: jobs.filter((job) => job.status === 'queued').length, phones: phoneCount, websites: websiteCount, emails: emailCount }, outbox, jobs: jobs.slice(0, 100).map(({ job_key, keyword, city, cc, status, collected, target, page, attempts, last_error, source }) => ({ job_key, keyword, city, cc, status, collected, target, page, attempts, last_error, source: source || '' })), challenge: stored.guard?.challenge || null, challengeLog: challengeLog.slice(-30), events });
      }
      if (message.type === 'CANCEL_JOB') {
        await bootReady;
        if (!message.jobKey) return sendResponse({ ok: false, error: 'missing_job_key' });
        return sendResponse(await control(async () => {
        const jobKey = String(message.jobKey);
        const job = await getJob(jobKey);
        const tabId = Number(job?.active_tab_id || 0);
        const workers = ((await chromeApi.storage.local.get(['workers'])).workers || []).filter((worker) => worker.job_key === jobKey);
        const updated = await MTK.Store.updateJob(jobKey, { status: 'cancelled', run_id: '', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: 'cancelled_by_user' });
        // Cancelled work takes its pending enrichment with it, including in-flight replies.
        await MTK.Store.cancelTasksForJob(jobKey);
        for (const worker of workers) await releaseWorker(worker.tabId, { jobKey, owner: worker.owner, runId: worker.runId }, true);
        if (tabId && !workers.some((worker) => worker.tabId === tabId)) await chromeApi.tabs.remove(tabId).catch(() => {});
        await event('job_cancelled', { job_key: jobKey });
        return { ok: Boolean(updated) };
        }));
      }
      if (message.type === 'RETRY_JOB') {
        await bootReady;
        if (!message.jobKey) return sendResponse({ ok: false, error: 'missing_job_key' });
        const updated = await control(async () => {
          const jobKey = String(message.jobKey);
          const workers = ((await chromeApi.storage.local.get(['workers'])).workers || []).filter((worker) => worker.job_key === jobKey);
          const value = await MTK.Store.updateJob(jobKey, { status: 'queued', run_id: '', attempts: 0, lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: '' });
          for (const worker of workers) await releaseWorker(worker.tabId, { jobKey, owner: worker.owner, runId: worker.runId }, true);
          return value;
        });
        await event('job_retried', { job_key: String(message.jobKey) });
        if (updated) await drive();
        return sendResponse({ ok: Boolean(updated) });
      }
      if (message.type === 'SUGGEST_QUERIES') {
        await bootReady;
        if (typeof MTK.suggestSearches !== 'function') return sendResponse({ ok: false, queries: [], reason: 'campaign_intelligence_unavailable' });
        const [catalog, packs, locations] = await Promise.all([
          getConfig('config/catalog.json', 'catalog'), getConfig('config/packs.json', 'packs'), getConfig('config/locations.json', 'campaign-locations')
        ]);
        return sendResponse(await MTK.suggestSearches({
          catalog, packs: packs.packs || [], cities: locations.cities || [],
          offeringId: String(message.offeringId || ''), cityId: String(message.cityId || ''),
          mode: String(message.mode || 'balanced'), maxQueries: Number(message.maxQueries)
        }));
      }
      if (['LIST_SOURCES', 'PREVIEW_IMPORT', 'CONFIRM_IMPORT'].includes(message.type)) {
        await bootReady;
        const registry = await getConfig('config/sources.json', 'sources');
        if (message.type === 'LIST_SOURCES') return sendResponse({ ok: true, sources:
          (registry.sources || []).map((source) => ({ ...source, status: MTK.listSourceStatus(source) })) });
        const local = await chromeApi.storage.local.get(['settings']);
        if (local.settings?.sources?.listImports !== true) return sendResponse({ ok: false, reason: 'list_imports_disabled' });
        const prior = message.type === 'CONFIRM_IMPORT'
          ? await MTK.Store.getExecution(`import:${String(message.previewId || '')}`) : null;
        const sourceId = prior?.sourceId || message.sourceId;
        const source = (registry.sources || []).find((entry) => entry.id === sourceId);
        if (!source) return sendResponse({ ok: false, reason: 'unknown_source' });
        const status = MTK.listSourceStatus(source);
        if (status !== 'approved') return sendResponse({ ok: false, reason: `source_${status}` });
        const sourceFingerprint = JSON.stringify(source);
        if (message.type === 'CONFIRM_IMPORT') {
          const result = await MTK.Store.confirmImport(String(message.previewId || ''), sourceFingerprint,
            Array.isArray(message.skipLines) ? message.skipLines : []);
          if (result.ok) await publishStats();
          return sendResponse(result);
        }
        const preview = await MTK.buildListPreview({ source, csvText: message.csvText, columns: message.columns,
          findDuplicate: async (lead) => await MTK.Store.getLead(lead.lead_key) || await MTK.Store.findDuplicate(lead) });
        if (!preview.ok) return sendResponse(preview);
        const previewId = crypto.randomUUID();
        await MTK.Store.saveImportPreview({ key: `import:${previewId}`, sourceId: source.id,
          sourceFingerprint, rows: preview.rows, expires_at: Date.now() + 30 * 60_000 });
        return sendResponse({ ...preview, previewId });
      }
      if (message.type === 'ADD_JOBS') {
        await bootReady;
        const local = await chromeApi.storage.local.get(['settings']);
        const existing = new Set((await MTK.Store.getAll('jobs')).map((job) => job.job_key));
        let added = 0;
        let skipped = 0;
        for (const job of message.jobs || []) {
          // Organic search is opt-in (plan §14.4 kill switch): queue-time refusal is
          // reported back, not silently ignored.
          if (String(job.source || '') === 'google_search' && !searchSourceEnabled(local.settings)) { skipped += 1; continue; }
          const jobKey = job.job_key || MTK.jobKey(job);
          if (existing.has(jobKey)) continue;
          await MTK.Store.saveJob({ ...job, job_key: jobKey, status: 'queued', target: job.target || 60, collected: 0, page: 1, attempts: 0 });
          added += 1;
        }
        await event('queue_added', { count: added, skipped });
        return sendResponse({ ok: true, added, skipped });
      }
      if (message.type === 'START') return sendResponse(await start(message.jobs || []));
      if (message.type === 'STOP') return sendResponse(await stop());
      if (message.type === 'PREVIEW_EXPORT') {
        const selected = Array.isArray(message.leadKeys);
        const keys = selected ? [...new Set(message.leadKeys.map(String))].slice(0, 5000) : null;
        const [leads, local, industries, scoring] = await Promise.all([
          selected ? Promise.all(keys.map((key) => MTK.Store.getLead(key))) : MTK.Store.getAll('leads'),
          chromeApi.storage.local.get(['settings']), getConfig('config/industries.json', 'industries'), getConfig('config/scoring.json', 'scoring')]);
        let eligible = 0, missing = 0;
        const excluded = {};
        for (const raw of leads) {
          if (!raw) { missing += 1; continue; }
          const lead = MTK.scoreLead(raw, industries, scoring);
          const reasons = MTK.exportReasons(lead, local.settings?.doNotContact || [],
            { selected, includeUnverified: Boolean(message.includeUnverified) });
          if (!reasons.length) eligible += 1;
          for (const reason of reasons) excluded[reason] = (excluded[reason] || 0) + 1;
        }
        return sendResponse({ ok: true, scope: selected ? 'explicit selected keys (including other pages)' : 'all stored leads, not the active filters',
          requested: leads.length, eligible, missing, excluded });
      }
      if (message.type === 'EXPORT_CSV') {
        const [leads, local, industries, scoring] = await Promise.all([MTK.Store.getAll('leads'), chromeApi.storage.local.get(['settings']), getConfig('config/industries.json', 'industries'), getConfig('config/scoring.json', 'scoring')]);
        const content = MTK.toCsv(leads, { doNotContact: local.settings?.doNotContact || [], industries, scoringConfig: scoring, includeUnverified: Boolean(message.includeUnverified) });
        const filename = `mtk-collector/leads-${new Date().toISOString().slice(0, 10)}.csv`;
        const result = await downloadFile(filename, 'text/csv;charset=utf-8', content);
        const rows = leads.filter((raw) => !MTK.exportReasons(MTK.scoreLead(raw, industries, scoring),
          local.settings?.doNotContact || [], { includeUnverified: Boolean(message.includeUnverified) }).length).length;
        return sendResponse({ ok: Boolean(result?.ok), filename, rows, error: result?.error || '' });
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
      if (message.type === 'PLAN_SYNC' || message.type === 'SEND_SYNC_PLAN') {
        const mode = ['selected', 'filters', 'new'].includes(message.mode) ? message.mode : 'new';
        // Rebuilt on send, never trusted from the page: a stale preview cannot send a row
        // that became do-not-contact or was sent in the meantime.
        const { keys, ...summary } = await syncPlan({ mode, leadKeys: message.leadKeys, filters: message.filters });
        const crm = await crmSettings();
        const connected = Boolean(crm.baseUrl && crm.token);
        if (message.type === 'PLAN_SYNC') return sendResponse({ ok: true, connected, ...summary });
        if (!connected) return sendResponse({ ok: false, error: 'not_configured', connected, ...summary });
        const queued = await queueForSync(keys);
        const drained = queued ? await drainOutbox({ force: true }) : { sent: 0, failed: 0, rejected: 0 };
        return sendResponse({ ...drained, ok: true, connected, queued, ...summary });
      }
      if (message.type === 'SYNC_ALL') {
        const queued = await queueForSync(await bulkSyncKeys());
        const drained = await drainOutbox({ force: true });
        return sendResponse({ ok: true, queued, ...drained });
      }
      if (message.type === 'LIST_LEADS') {
        const local = await chromeApi.storage.local.get(['settings']);
        const dnc = local.settings?.doNotContact || [];
        return sendResponse({ ...(await MTK.Store.getLeadPage({ filters: message.filters, sort: message.sort,
          cursor: message.cursor, dnc })), doNotContact: dnc });
      }
      if (['GET_DASHBOARD_VIEWS', 'SAVE_DASHBOARD_VIEW'].includes(message.type)) {
        const local = await chromeApi.storage.local.get(['dashboardViews']);
        let views = Array.isArray(local.dashboardViews) ? local.dashboardViews.slice(0, 20) : [];
        if (message.type === 'SAVE_DASHBOARD_VIEW') {
          const name = String(message.name || '').trim().slice(0, 80);
          if (!name) return sendResponse({ ok: false, error: 'missing_view_name' });
          views = [...views.filter((view) => view.name !== name), { name, ...MTK.pageQuery(message) }].slice(-20);
          await chromeApi.storage.local.set({ dashboardViews: views });
        }
        return sendResponse({ ok: true, views });
      }
      if (message.type === 'DELETE_LEAD') {
        if (!message.leadKey) return sendResponse({ ok: false, error: 'missing_lead_key' });
        await MTK.Store.deleteLead(String(message.leadKey));
        await event('lead_deleted', { lead_key: String(message.leadKey) });
        return sendResponse({ ok: true });
      }
      if (message.type === 'EXPORT_CSV_SELECTED') {
        const keys = new Set((message.leadKeys || []).map(String));
        const [records, local, industries, scoring] = await Promise.all([Promise.all([...keys].map((key) => MTK.Store.getLead(key))),
          chromeApi.storage.local.get(['settings']), getConfig('config/industries.json', 'industries'), getConfig('config/scoring.json', 'scoring')]);
        const leads = records.filter(Boolean);
        const content = MTK.toCsv(leads, { doNotContact: local.settings?.doNotContact || [], industries, scoringConfig: scoring, selectedKeys: keys });
        const filename = `mtk-collector/leads-selected-${new Date().toISOString().slice(0, 10)}.csv`;
        const result = await downloadFile(filename, 'text/csv;charset=utf-8', content);
        const rows = leads.filter((lead) => !MTK.dncMatch(lead, local.settings?.doNotContact || [])).length;
        return sendResponse({ ok: Boolean(result?.ok), filename, rows, requested: keys.size, error: result?.error || '' });
      }
      if (message.type === 'RESTORE_BACKUP') return sendResponse(await restoreBackup(message.backup));
      if (message.type === 'RESUME_AFTER_HUMAN') return sendResponse(await resumeAfterHuman());
      if (message.type === 'SHOW_JOB_TAB') {
        await bootReady;
        const job = message.jobKey ? await getJob(String(message.jobKey)) : null;
        const tabId = Number(job?.active_tab_id || 0);
        if (!tabId) return sendResponse({ ok: false, error: 'no_tab' });
        const exists = await chromeApi.tabs.get(tabId).then(() => true, () => false);
        if (!exists) return sendResponse({ ok: false, error: 'tab_closed' });
        await showTab(tabId);
        return sendResponse({ ok: true });
      }
      if (message.type === 'GO_TO_BLOCKED_TAB') {
        const local = await chromeApi.storage.local.get(['guard']);
        const tabId = Number(local.guard?.challenge?.tabId || 0);
        if (tabId) await showTab(tabId);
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
      'DELETE_LEAD', 'QUEUE_SYNC', 'SYNC_ALL', 'SEND_SYNC_PLAN', 'PREVIEW_IMPORT', 'CONFIRM_IMPORT'].includes(message?.type);
    if (mutation) activeMutations += 1;
    void handleMessage(message, sender, sendResponse).finally(() => { if (mutation) activeMutations -= 1; });
    return true;
  });
  chromeApi.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete' || !/^https:\/\/(www\.)?google\.com\//.test(tab.url || '')) return;
    return bootReady.then(() => chromeApi.storage.local.get(['workers'])).then(async ({ workers = [] }) => {
      const worker = workers.find((entry) => entry.tabId === tabId);
      if (!worker) return;
      const job = await getJob(worker.job_key);
      if (job) launchScan(tabId, job);
    }).catch((error) => event('tab_update_failed', { reason: error.message }));
  });
  chromeApi.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) return Promise.all([
      autoResumeIfSolved().catch((error) => event('auto_resume_failed', { reason: error.message })),
      drive().catch((error) => event('drive_failed', { reason: error.message })),
      drainWebsiteQueue(),
      drainOutbox({}).catch((error) => event('sync_failed', { reason: error.message }))
    ]);
    if (alarm.name === 'mtk-collector-daily-backup') return dailyBackup().catch((error) => event('backup_failed', { reason: error.message }));
  });
  chromeApi.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
    return bootReady.then(() => chromeApi.storage.local.get(['workers'])).then(async ({ workers = [] }) => {
      const worker = workers.find((entry) => entry.tabId === removedTabId);
      if (!worker) return;
      const moved = await MTK.Store.updateJobIfOwner(worker.job_key, worker.owner, { active_tab_id: addedTabId }, worker.runId || '');
      if (!moved) return;
      await mutateWorkers((latest) => latest.map((entry) => entry.tabId === removedTabId && entry.owner === worker.owner
        ? { ...entry, tabId: addedTabId, scanning: false } : entry));
    }).catch((error) => event('tab_replace_failed', { reason: error.message }));
  });
  chromeApi.tabs.onRemoved.addListener((tabId) => {
    return bootReady.then(() => chromeApi.storage.local.get(['workers'])).then(async ({ workers = [] }) => {
      const worker = workers.find((entry) => entry.tabId === tabId);
      if (!worker) return;
      const job = await getJob(worker.job_key);
      if (!job?.active_tab_id || job.active_tab_id === tabId) {
        await MTK.Store.updateJobIfOwner(worker.job_key, worker.owner, { status: 'queued', lease_owner: '', lease_expires_at: 0, active_tab_id: null, last_error: 'tab_closed' });
      }
      await releaseWorker(tabId, { jobKey: worker.job_key, owner: worker.owner, runId: worker.runId });
    }).catch((error) => event('tab_remove_failed', { reason: error.message }));
  });
  async function reconcileAfterRestart() {
    const local = await chromeApi.storage.local.get(['workers', 'running', 'run', 'settings']);
    const workers = local.workers || [];
    const jobs = await MTK.Store.getAll('jobs');
    const runId = local.running ? await control(ensureRunUnlocked) : '';
    const alive = [];
    const reapAfterBoot = new Set();
    for (const rawWorker of workers) {
      // Detail lanes live in memory, so their tabs never survive a worker restart.
      if (rawWorker.detailTabId != null) await chromeApi.tabs.remove(rawWorker.detailTabId).catch(() => {});
      const { detailTabId: _detail, ...worker } = rawWorker;
      const job = jobs.find((entry) => entry.job_key === worker.job_key);
      const tab = await chromeApi.tabs.get(worker.tabId).catch(() => null);
      const validTab = tab && /^https:\/\/(www\.)?google\.com\//.test(tab.url || '');
      const owner = worker.owner || job?.lease_owner || `${ownerPrefix}-${++ownerSequence}`;
      if (runId && validTab && alive.length < tabLimit(local.settings)
        && job?.status === 'running' && (!job.lease_owner || job.lease_owner === owner)) {
        const attached = await MTK.Store.attachJobToRun(job.job_key, owner, runId, worker.tabId);
        if (attached) {
          if (worker.scanning) await event('stale_scan_recovered', { job_key: job.job_key, previous_owner: worker.scanOwner || 'unknown' });
          alive.push({ ...worker, owner, runId, scanning: false,
            nextActionAt: Math.max(Number(worker.nextActionAt || 0), Number(job.next_action_at || 0)) });
          continue;
        }
      }
      const released = job && await MTK.Store.updateJobIfOwner(job.job_key, owner, { status: 'queued', lease_owner: '',
        lease_expires_at: 0, active_tab_id: null, last_error: 'reconciled_after_restart' });
      if (validTab && (released || !job || job.status === 'cancelled')) reapAfterBoot.add(worker.tabId);
      await event('worker_reconciled', { job_key: worker.job_key, tab_alive: Boolean(tab) });
    }
    const owners = new Set(alive.map((worker) => `${worker.job_key}|${worker.owner}`));
    for (const listed of jobs.filter((job) => job.status === 'running')) {
      const job = await getJob(listed.job_key);
      if (!job || job.status !== 'running' || owners.has(`${job.job_key}|${job.lease_owner}`)
        || Number(job.updated_at || 0) >= bootAt) continue;
      const tabId = job.active_tab_id;
      const released = await MTK.Store.updateJobIfOwner(job.job_key, job.lease_owner, { status: 'queued', lease_owner: '',
        lease_expires_at: 0, active_tab_id: null, last_error: 'reconciled_after_restart' });
      if (released && tabId) reapAfterBoot.add(tabId);
      await event('job_reconciled', { job_key: job.job_key });
    }
    // Website tasks leased by a dead worker go back to the queue without burning an attempt.
    const releasedTasks = await MTK.Store.releaseTasks('reconciled_after_restart');
    if (releasedTasks) await event('tasks_reconciled', { count: releasedTasks });
    // Boot is a barrier: no scheduler/readiness mutation can race this reconciliation.
    await mutateWorkers((latest) => [...alive, ...latest.filter((worker) => !workers.some((old) =>
      old.tabId === worker.tabId && old.owner === worker.owner) && !alive.some((entry) => entry.tabId === worker.tabId))]);
    // Tab events themselves wait for bootReady; defer removal to avoid a boot/event cycle.
    for (const tabId of reapAfterBoot) void bootReady.then(async () => {
      const latest = (await chromeApi.storage.local.get(['workers'])).workers || [];
      if (!latest.some((worker) => worker.tabId === tabId)) await chromeApi.tabs.remove(tabId).catch(() => {});
    }).catch((error) => event('orphan_reap_failed', { reason: error.message }));
  }
  async function initialize() {
    await chromeApi.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
    await chromeApi.alarms.create('mtk-collector-daily-backup', { periodInMinutes: 1440 });
    if (!reconciled) {
      reconciled = true;
      try { await reconcileAfterRestart(); } catch (error) { reconciled = false; throw error; }
    }
    await chromeApi.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    // A service worker may have died while a challenge was open: restart the watcher so
    // the solve is still detected once the human finishes in the tab.
    const guard = (await chromeApi.storage.local.get(['guard'])).guard || {};
    if (guard.requiresHuman && guard.challenge?.tabId && !guard.challenge.solvedAt) startChallengeWatch(Number(guard.challenge.tabId), guard.challenge.jobKey || '');
    // Backups are not a readiness barrier; Stop and recovery must not wait on a download.
    void dailyBackup().catch((error) => event('backup_failed', { reason: error.message }));
  }
  chromeApi.runtime.onInstalled.addListener(() => bootReady.catch(() => {}).then(initialize));
  chromeApi.runtime.onStartup.addListener(() => bootReady.catch(() => {}).then(initialize));
  bootReady = initialize();
  void bootReady.catch((error) => event('initialization_failed', { reason: error.message }));
})();
