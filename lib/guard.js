'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const COOL_OFF_MINUTES = [15, 30, 60, 120];
  const DEFAULTS = Object.freeze({ maxTabs: 2, gapMinMs: 4000, gapMaxMs: 9000, dailyLeadCap: 300, dailyBlockCap: 2 });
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
  // Gap between listing/panel reads (default 4-9s). Callers may pass explicit bounds, e.g.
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
  // Eclair pacing: a longer 60-120s breather after every 25-40 opened panels. The limit is
  // re-rolled after each breather so the pattern never becomes exactly periodic.
  function newPanelLimit(random = Math.random) { return 25 + Math.floor(random() * 16); }
  function pacingDecision(panelStreak = 0, panelLimit = newPanelLimit()) {
    const pageGapMs = randomGap(5000, 10000);
    const streak = Number(panelStreak) || 0;
    const limit = Number(panelLimit) || newPanelLimit();
    if (streak < limit) return { cooldown: false, gapMs: pageGapMs, streak, cooldownMs: 0 };
    // One draw for the breather, so the logged length is the wait actually served, and
    // it stays inside the documented 60-120 s (the old 61 000 range reached 120.999 s).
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
})();
