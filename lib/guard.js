'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});
  const COOL_OFF_MINUTES = [15, 30, 60, 120];
  const DEFAULTS = Object.freeze({ maxTabs: 2, gapMinMs: 4000, gapMaxMs: 9000, dailyLeadCap: 300, dailyBlockCap: 2 });
  function detectBlock({ url = '', text = '', hasCaptcha = false } = {}) {
    return /\/sorry(?:\/|$)/i.test(url) || /consent\.google\.com/i.test(url) || hasCaptcha || /unusual traffic|automated queries|captcha|recaptcha|too many requests/i.test(text);
  }
  function nextCooldown(strikes) { return COOL_OFF_MINUTES[Math.min(Math.max(0, strikes - 1), COOL_OFF_MINUTES.length - 1)]; }
  function shouldStopForDay(blocksToday) { return Number(blocksToday) >= DEFAULTS.dailyBlockCap; }
  function randomGap(random = Math.random) { return DEFAULTS.gapMinMs + Math.floor(random() * (DEFAULTS.gapMaxMs - DEFAULTS.gapMinMs + 1)); }
  function recordBlock(state, now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    const blocksToday = (state.day === day ? Number(state.blocksToday || 0) : 0) + 1;
    const strikes = Number(state.strikes || 0) + 1;
    return { day, strikes, blocksToday, cooldownUntil: now + nextCooldown(strikes) * 60_000, stopForDay: shouldStopForDay(blocksToday), requiresHuman: true };
  }
  MTK.GUARD_DEFAULTS = DEFAULTS;
  MTK.detectBlock = detectBlock;
  MTK.nextCooldown = nextCooldown;
  MTK.recordBlock = recordBlock;
  MTK.randomGap = randomGap;
})();
