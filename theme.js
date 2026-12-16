'use strict';
(() => {
  const normalize = (value) => ({
    theme: ['system', 'light', 'dark'].includes(value?.theme) ? value.theme : 'system',
    accent: ['teal', 'blue', 'violet'].includes(value?.accent) ? value.accent : 'teal'
  });
  globalThis.MTKAppearance = Object.freeze({ normalize });
  if (typeof document === 'undefined') return;
  let appearance;
  try {
    appearance = normalize(JSON.parse(localStorage.getItem('mtk-appearance') || 'null') ||
      { theme: localStorage.getItem('mtk-theme') || 'system' });
  } catch (_) { appearance = normalize(null); }
  const dark = matchMedia('(prefers-color-scheme: dark)');
  function apply(value) {
    appearance = normalize(value);
    document.documentElement.dataset.theme = appearance.theme === 'system' ? (dark.matches ? 'dark' : 'light') : appearance.theme;
    document.documentElement.dataset.accent = appearance.accent;
    try { localStorage.setItem('mtk-appearance', JSON.stringify(appearance)); } catch (_) { /* storage can be unavailable */ }
    for (const node of document.querySelectorAll('[data-theme-choice]')) node.value = appearance.theme;
    for (const node of document.querySelectorAll('[data-accent-choice]')) node.value = appearance.accent;
  }
  apply(appearance);
  dark.addEventListener('change', () => apply(appearance));
  window.addEventListener('storage', (event) => {
    if (event.key === 'mtk-appearance') {
      try { apply(JSON.parse(event.newValue || 'null')); } catch (_) { /* ignore corrupt storage */ }
    }
  });
  try {
    if (globalThis.chrome?.storage?.local) {
      void chrome.storage.local.get(['appearance']).then((stored) => {
        if (stored.appearance) apply(stored.appearance);
      }).catch(() => {});
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.appearance) apply(changes.appearance.newValue);
      });
    }
  } catch (_) { /* localhost browser fixtures have no extension storage */ }
  document.addEventListener('DOMContentLoaded', () => {
    apply(appearance);
    const save = async (value) => {
      apply(value);
      try { await globalThis.chrome?.storage?.local?.set({ appearance }); } catch (_) { /* local cache still applies */ }
    };
    for (const node of document.querySelectorAll('[data-theme-choice]'))
      node.addEventListener('change', () => void save({ ...appearance, theme: node.value }));
    for (const node of document.querySelectorAll('[data-accent-choice]'))
      node.addEventListener('change', () => void save({ ...appearance, accent: node.value }));
  });
})();
