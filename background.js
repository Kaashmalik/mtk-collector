'use strict';

(() => {
  const ALARM_NAME = 'mtk-collector-tick';
  const TICK_MINUTES = 0.5;
  const chromeApi = globalThis.chrome;

  async function ensureAlarm() {
    await chromeApi.alarms.create(ALARM_NAME, { periodInMinutes: TICK_MINUTES });
  }

  async function handleMessage(message, sender, sendResponse) {
    if (!message || typeof message.type !== 'string') {
      sendResponse({ ok: false, error: 'invalid_message' });
      return;
    }
    if (message.type === 'PING') {
      sendResponse({ ok: true, version: '0.1.0' });
      return;
    }
    sendResponse({ ok: false, error: 'unsupported_message' });
  }

  chromeApi.runtime.onMessage.addListener((message, sender, sendResponse) => {
    Promise.resolve(handleMessage(message, sender, sendResponse)).catch((error) => {
      sendResponse({ ok: false, error: error.message || 'internal_error' });
    });
    return true;
  });

  chromeApi.runtime.onInstalled.addListener(ensureAlarm);
  chromeApi.runtime.onStartup.addListener(ensureAlarm);
  chromeApi.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_NAME) void ensureAlarm();
  });
  void ensureAlarm();
})();
