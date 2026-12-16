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
  MTK.jobKey = jobKey;
  MTK.stableShuffle = stableShuffle;
  MTK.createJobs = createJobs;
  MTK.advanceCheckpoint = advanceCheckpoint;
})();
