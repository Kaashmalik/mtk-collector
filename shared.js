'use strict';

(() => {
  const MTK = globalThis.MTK || (globalThis.MTK = {});

  MTK.waitFor = function waitFor(predicate, { timeoutMs = 8000, intervalMs = 100 } = {}) {
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const check = () => {
        let value;
        try { value = predicate(); } catch (error) { reject(error); return; }
        if (value) { resolve(value); return; }
        if (Date.now() - startedAt >= timeoutMs) {
          reject(new Error(`Timed out waiting after ${timeoutMs}ms`));
          return;
        }
        setTimeout(check, intervalMs);
      };
      check();
    });
  };

  MTK.sendResponse = function sendResponse(sendResponse, payload) {
    try { sendResponse(payload); } catch (_) { /* the receiver may have closed */ }
  };
})();
