'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const COOL_OFF_MINUTES = [15, 30, 60, 120];
  // Eclair-speed defaults (1.3.0): short gaps while Google answers normally; the adaptive
  // "heat" below stretches every gap as soon as Google shows strain.
  const DEFAULTS = Object.freeze({ maxTabs: 2, gapMinMs: 900, gapMaxMs: 2000, stepMinMs: 1200, stepMaxMs: 2200, dailyLeadCap: 300, dailyBlockCap: 2 });
  // Heat 0 = calm (Eclair pace) … 3 = hot (about 5x slower plus breathers).
  const HEAT_MULTIPLIER = [1, 2, 3.5, 5];
  const HEAT_MAX = HEAT_MULTIPLIER.length - 1;
  const CLEAN_STEPS_TO_COOL = 5;
  function detectBlock({ url = '', text = '', hasCaptcha = false } = {}) {
    return /\/sorry(?:\/|$)/i.test(url) || /consent\.google\.com/i.test(url) || hasCaptcha || /unusual traffic|automated queries|captcha|recaptcha|too many requests/i.test(text);
  }
  // Classifies the kind of interruption so the sidepanel banner and the challenge log can
  // tell the human exactly what to do. Google interruption pages come in two flavors.
  function classifyChallenge({ url = '', text = '', hasCaptcha = false } = {}) {
    if (/consent\.google\.com/i.test(url) || /before you continue to google/i.test(text)) return { blocked: true, kind: 'consent' };
    if (/\/sorry(?:\/|$)/i.test(url) || /unusual traffic|automated queries/i.test(text) || hasCaptcha || /captcha|recaptcha/i.test(text)) return { blocked: true, kind: 'captcha' };
    if (/too many requests|you have been blocked/i.test(text)) return { blocked: true, kind: 'rate_limited' };
    return { blocked: false, kind: '' };
  }
  function nextCooldown(strikes) { return COOL_OFF_MINUTES[Math.min(Math.max(0, strikes - 1), COOL_OFF_MINUTES.length - 1)]; }
  function shouldStopForDay(blocksToday) { return Number(blocksToday) >= DEFAULTS.dailyBlockCap; }
  // Gap between listing/panel reads (default 0.9-2s, scaled by heat via paceBounds). Callers may pass explicit bounds, e.g.
  // the 5-10s page gap; tests stub this with a fixed value that ignores the bounds.
  function randomGap(minMs = DEFAULTS.gapMinMs, maxMs = DEFAULTS.gapMaxMs, random = Math.random) {
    const min = Math.max(0, Number(minMs));
    const max = Math.max(min, Number(maxMs));
    return min + Math.floor(random() * (max - min + 1));
  }
  // Collection window (quiet hours). When enabled, drive() only acts inside [start, end)
  // local time; a wrap-around window like 20:00-09:00 works. Invalid values disable the
  // check so a typo can never wedge collection forever.
  function withinActiveHours(hours, date = new Date()) {
    if (!hours || !hours.enabled) return true;
    const toMinutes = (value) => { const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || '')); return match ? Number(match[1]) * 60 + Number(match[2]) : null; };
    const start = toMinutes(hours.start);
    const end = toMinutes(hours.end);
    if (start === null || end === null || start === end) return true;
    const now = date.getHours() * 60 + date.getMinutes();
    return start < end ? now >= start && now < end : now >= start || now < end;
  }
  // Adaptive pacing. Warning signs (a spinner that will not finish, a feed that is slow to
  // appear, detail reads that time out) raise the heat one level; every
  // CLEAN_STEPS_TO_COOL clean steps lower it one level. Blocks are handled separately
  // (pause for a human) — heat only decides how long the ordinary gaps are.
  function nextHeat(state = {}, signals = {}) {
    const heat = Math.min(HEAT_MAX, Math.max(0, Number(state.heat) || 0));
    const clean = Math.max(0, Number(state.clean) || 0);
    if (signals.warning) return { heat: Math.min(HEAT_MAX, heat + 1), clean: 0 };
    if (clean + 1 >= CLEAN_STEPS_TO_COOL) return { heat: Math.max(0, heat - 1), clean: 0 };
    return { heat, clean: clean + 1 };
  }
  // Gap bounds for one kind of wait at the current heat: 'panel' (between detail reads)
  // or 'step' (between feed scrolls).
  function paceBounds(kind = 'panel', heat = 0) {
    const level = Math.min(HEAT_MAX, Math.max(0, Number(heat) || 0));
    const factor = HEAT_MULTIPLIER[level];
    const [min, max] = kind === 'step' ? [DEFAULTS.stepMinMs, DEFAULTS.stepMaxMs] : [DEFAULTS.gapMinMs, DEFAULTS.gapMaxMs];
    return { min: Math.round(min * factor), max: Math.round(max * factor) };
  }
  function newPanelLimit(random = Math.random) { return 25 + Math.floor(random() * 16); }
  // The 60-120s breather after 25-40 opened panels now only applies once Google is
  // showing strain (heat >= 2). A calm run keeps Eclair pace without forced pauses.
  function pacingDecision(panelStreak = 0, panelLimit = newPanelLimit(), heat = 0) {
    const bounds = paceBounds('step', heat);
    const pageGapMs = randomGap(bounds.min, bounds.max);
    const streak = Number(panelStreak) || 0;
    const limit = Number(panelLimit) || newPanelLimit();
    if (streak < limit || (Number(heat) || 0) < 2) return { cooldown: false, gapMs: pageGapMs, streak: streak < limit ? streak : 0, cooldownMs: 0 };
    // One draw for the breather, so the logged length is the wait actually served, and
    // it stays inside the documented 60-120 s.
    const breatherMs = 60_000 + Math.floor(Math.random() * 60_001);
    return { cooldown: true, gapMs: pageGapMs + breatherMs, streak: 0, cooldownMs: breatherMs };
  }
  function recordBlock(state, now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    const blocksToday = (state.day === day ? Number(state.blocksToday || 0) : 0) + 1;
    const strikes = Number(state.strikes || 0) + 1;
    return { day, strikes, blocksToday, cooldownUntil: now + nextCooldown(strikes) * 60_000, stopForDay: shouldStopForDay(blocksToday), requiresHuman: true };
  }
  MTK.GUARD_DEFAULTS = DEFAULTS;
  MTK.detectBlock = detectBlock;
  MTK.classifyChallenge = classifyChallenge;
  MTK.nextCooldown = nextCooldown;
  MTK.recordBlock = recordBlock;
  MTK.randomGap = randomGap;
  MTK.withinActiveHours = withinActiveHours;
  MTK.newPanelLimit = newPanelLimit;
  MTK.pacingDecision = pacingDecision;
  MTK.nextHeat = nextHeat;
  MTK.paceBounds = paceBounds;
  MTK.HEAT_MAX = HEAT_MAX;
})();
