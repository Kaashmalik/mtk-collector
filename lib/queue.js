'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  // Job identity includes the source lane: an organic-search job for "pharmacy in
  // Lahore" is a different job from the Maps job for the same query, so both can
  // be queued (and reported) independently.
  function jobKey(job) {
    const base = `${MTK.normText(job.keyword)}|${MTK.normText(job.city)}|${String(job.cc).toUpperCase()}`;
    return String(job.source || '') === 'google_search' ? `search|${base}` : base;
  }
  function seededHash(value) {
    let hash = 2166136261;
    for (const char of String(value)) { hash ^= char.codePointAt(0); hash = Math.imul(hash, 16777619); }
    return hash >>> 0;
  }
  function stableShuffle(items, seed = '') {
    return [...items].sort((a, b) => seededHash(`${seed}|${a.id || a.city || a}`) - seededHash(`${seed}|${b.id || b.city || b}`));
  }
  function createJobs(keywords, cities, options = {}) {
    const jobs = [];
    for (const city of stableShuffle(cities, options.seed || 'mtk')) {
      for (const keyword of keywords) jobs.push({ keyword, city: city.name, cc: city.country, status: 'queued', target: options.target || 60, collected: 0, page: 1, attempts: 0, strikes: 0, updated_at: Date.now() });
    }
    return jobs.map((job) => ({ ...job, job_key: jobKey(job) }));
  }
  function advanceCheckpoint(current = { page: 1, index: 0 }, next) {
    const before = [Number(current.page || 1), Number(current.index || 0)];
    const after = [Number(next.page || 1), Number(next.index || 0)];
    if (after[0] < before[0] || (after[0] === before[0] && after[1] < before[1])) return { ...current };
    return { page: after[0], index: after[1] };
  }
  // A confirmed campaign suggestion becomes a job that keeps everything the suggestion
  // knew (plan §5.1, audit A06): the lane it was suggested for, the offering and purpose
  // it serves, and the reviewed pack and query it came from. Leads collected by the job
  // inherit offering_id and purpose, so the CRM sees why each lead was collected.
  function jobFromSuggestion(query = {}, city = {}, target = 60) {
    const source = ['maps', 'google_search'].includes(String(query.source || '')) ? String(query.source) : 'maps';
    const job = { keyword: String(query.keyword || '').trim(), city: city.name, region: city.region || '', cc: city.country,
      source, target: Math.max(1, Math.min(300, Number(target) || 60)) };
    for (const field of ['offering_id', 'purpose', 'pack_id', 'pack_version', 'query_id']) {
      if (query[field] != null && query[field] !== '') job[field] = String(query[field]);
    }
    return job;
  }
  // Plain-language reasons for a job that stopped, for the side panel. Unknown codes
  // fall back to the code itself so nothing is hidden.
  const JOB_PROBLEMS = Object.freeze({
    feed_tab_hidden: 'Paused: Google Maps stops loading results while its window is hidden or minimized. Keep the Maps window open on screen (it can sit behind other windows only if part of it stays visible), then press Retry.',
    feed_scroll_stuck: 'Paused: the results list stopped moving before the end. Open the Maps window to check the page, then press Retry.',
    feed_stuck_loading: 'Paused: Google Maps kept showing its loading spinner. Check your connection or the Maps window, then press Retry.',
    feed_not_ready: 'Paused: the Maps results list never appeared. Check the Maps window (sign-in, consent or a changed page), then press Retry.',
    parser_drift: 'Paused: the Maps page looks different from what the collector expects. Check the Maps window, then press Retry.',
    step_limit: 'Stopped at the scroll limit for one search. The leads found so far are saved.',
    tab_closed: 'The Maps window was closed. Press Retry to continue from where it stopped.',
    lease_lost: 'This job was handed back after a restart. It will continue on its own.',
    reconciled_after_restart: 'Chrome restarted during this job. It will continue on its own.',
    search_source_disabled: 'Waiting: Organic Search is turned off under Optional sources.',
    search_not_ready: 'Paused: the Google results page did not load. Check the Search window, then press Retry.',
    search_pagination_drift: 'Paused: Google changed how its result pages link together. Press Retry to try again.',
    search_cursor_not_monotonic: 'Paused: Google returned an earlier results page than expected. Press Retry to try again.',
    cancelled_by_user: 'Cancelled.'
  });
  function jobProblemText(code) {
    const key = String(code || '').trim();
    if (!key) return '';
    if (JOB_PROBLEMS[key]) return JOB_PROBLEMS[key];
    if (/^stopped_/.test(key)) return 'Stopped. Press Start to continue the queue.';
    return `Stopped with an error: ${key.replace(/_/g, ' ')}. Press Retry to try again.`;
  }
  MTK.jobFromSuggestion = jobFromSuggestion;
  MTK.jobProblemText = jobProblemText;
  MTK.jobKey = jobKey;
  MTK.stableShuffle = stableShuffle;
  MTK.createJobs = createJobs;
  MTK.advanceCheckpoint = advanceCheckpoint;
})();
