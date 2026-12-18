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
    search_source_disabled: 'Waiting: Organic Search is turned off in Settings.',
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
  // --- One-field start (1.3.0) ------------------------------------------------------
  const norm = (value) => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // "dentists in Lahore", "salons near Dubai", "plumbers, Manchester" or "dentists Lahore".
  // Known cities are matched case-insensitively; an unknown place after "in"/"near" is
  // still accepted as typed (the caller supplies the country).
  function parseQuickQuery(text, cities = []) {
    const raw = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!raw) return { keyword: '', cityName: '', city: null };
    const findCity = (name) => cities.find((city) => norm(city.name) === norm(name)) || null;
    const split = raw.match(/^(.+?)\s*(?:\s(?:in|near|at|around)\s|,)\s*(.+)$/i);
    if (split) {
      const keyword = split[1].trim();
      const cityName = split[2].trim();
      const city = findCity(cityName);
      return { keyword, cityName: city ? city.name : cityName, city };
    }
    // No separator: try the longest known city name at the end of the text.
    const lowered = norm(raw);
    const byLength = [...cities].sort((a, b) => norm(b.name).length - norm(a.name).length);
    for (const city of byLength) {
      const name = norm(city.name);
      if (lowered === name) return { keyword: '', cityName: city.name, city };
      if (lowered.endsWith(` ${name}`)) {
        const words = name.split(' ').length;
        const keyword = raw.split(' ').slice(0, -words).join(' ').trim();
        return { keyword, cityName: city.name, city };
      }
    }
    return { keyword: raw, cityName: '', city: null };
  }
  // Related Maps searches for a keyword from the reviewed packs: the pack that lists the
  // keyword (or its singular) contributes its other primary and related terms.
  function relatedKeywords(keyword, packs = [], max = 3) {
    const wanted = norm(keyword);
    if (!wanted) return [];
    const variants = new Set([wanted, wanted.replace(/ies$/, 'y'), wanted.replace(/s$/, ''), `${wanted}s`]);
    for (const pack of packs) {
      if (Array.isArray(pack.sources) && pack.sources.length && !pack.sources.includes('maps')) continue;
      const terms = [...(pack.primary || []), ...(pack.related || [])];
      if (!terms.some((term) => variants.has(norm(term)))) continue;
      return terms.filter((term) => !variants.has(norm(term))).slice(0, Math.max(0, max));
    }
    return [];
  }
  // Collection country from the browser's timezone (provenance only), or '' if unknown.
  function countryFromTimezone(timeZone, countries = {}) {
    const match = Object.entries(countries).find(([, country]) => country.timezone === timeZone);
    return match ? match[0] : '';
  }
  // The jobs one Start press queues: the typed search, its related searches, and, when
  // the owner turned Organic Search on, one review-first web search for the same words.
  function quickJobs({ keyword, city, region = '', cc }, { related = [], target = 60, organic = false } = {}) {
    const clean = String(keyword || '').trim();
    if (!clean || !city || !cc) return [];
    const size = Math.max(1, Math.min(300, Number(target) || 60));
    const seen = new Set();
    const jobs = [];
    for (const term of [clean, ...related]) {
      const key = norm(term);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      jobs.push({ keyword: String(term).trim(), city, region, cc, source: 'maps', target: size });
    }
    if (organic) jobs.push({ keyword: clean, city, region, cc, source: 'google_search', target: size });
    return jobs;
  }
  // Every business type in every place (1.3.1). `relatedFor(keyword)` supplies the
  // similar names to add; the whole plan is capped so one Start cannot flood the queue.
  const MAX_PLANNED_JOBS = 40;
  function planJobs(keywords = [], places = [], { relatedFor = () => [], target = 60, organic = false, max = MAX_PLANNED_JOBS } = {}) {
    const jobs = [];
    const seen = new Set();
    for (const place of places) {
      for (const keyword of keywords) {
        for (const job of quickJobs({ keyword, city: place.name, region: place.region || '', cc: place.cc },
          { related: relatedFor(keyword) || [], target, organic })) {
          const key = `${job.source}|${norm(job.keyword)}|${norm(job.city)}|${job.cc}`;
          if (seen.has(key)) continue;
          seen.add(key);
          jobs.push(job);
        }
      }
    }
    return { jobs: jobs.slice(0, Math.max(1, max)), dropped: Math.max(0, jobs.length - Math.max(1, max)) };
  }
  // Splits typed text into business types: commas, semicolons or new lines.
  function splitKeywords(text) {
    return String(text || '').split(/[,;\n]+/).map((part) => part.replace(/\s+/g, ' ').trim().slice(0, 80)).filter(Boolean);
  }
  // 1.4.0 lanes (config/campaigns.json): one tap fills the business types and cities of an
  // acquisition lane. Cities are looked up by name in locations.json; unknown names are
  // dropped, never guessed. A lane with no keywords (founders) is a hand-off note only.
  function laneDraft(lane, cities = []) {
    const keywords = (Array.isArray(lane?.keywords) ? lane.keywords : []).map((k) => String(k).replace(/\s+/g, ' ').trim()).filter(Boolean);
    const places = [];
    for (const name of Array.isArray(lane?.cities) ? lane.cities : []) {
      const city = cities.find((c) => MTK.normText(c.name) === MTK.normText(name));
      if (city && !places.some((p) => p.name === city.name && p.cc === city.country)) places.push({ name: city.name, cc: city.country, region: city.region || '' });
    }
    return { keywords, places, collectible: keywords.length > 0 && places.length > 0, note: String(lane?.note || '') };
  }
  // Countries where WhatsApp is not the first channel (locations.json whatsapp_primary: false)
  // need a published email, which only the website lookup finds.
  function needsWebsiteEmails(places = [], countries = {}) {
    return places.some((place) => countries[String(place.cc || '').toUpperCase()]?.whatsapp_primary === false);
  }
  MTK.laneDraft = laneDraft;
  MTK.needsWebsiteEmails = needsWebsiteEmails;
  MTK.planJobs = planJobs;
  MTK.splitKeywords = splitKeywords;
  MTK.parseQuickQuery = parseQuickQuery;
  MTK.relatedKeywords = relatedKeywords;
  MTK.countryFromTimezone = countryFromTimezone;
  MTK.quickJobs = quickJobs;
  MTK.jobFromSuggestion = jobFromSuggestion;
  MTK.jobProblemText = jobProblemText;
  MTK.jobKey = jobKey;
  MTK.stableShuffle = stableShuffle;
  MTK.createJobs = createJobs;
  MTK.advanceCheckpoint = advanceCheckpoint;
})();
