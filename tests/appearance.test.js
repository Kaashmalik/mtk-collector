'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadSources } = require('./harness');
test('appearance preferences are allowlisted and default to system/teal', () => {
  const { context: { MTKAppearance } } = loadSources(['theme.js']);
  assert.equal(MTKAppearance.normalize({ theme: 'dark', accent: 'violet' }).theme, 'dark');
  assert.equal(MTKAppearance.normalize({ theme: 'url(evil)', accent: '#bad' }).accent, 'teal');
  assert.equal(MTKAppearance.normalize(null).theme, 'system');
});
test('dashboard, sidepanel and imports share appearance assets and accessible choices', () => {
  for (const file of ['dashboard.html', 'sidepanel.html', 'imports.html']) {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(html, /theme\.css/);
    assert.match(html, /theme\.js/);
    assert.match(html, /data-theme-choice/);
    assert.match(html, /data-accent-choice/);
  }
  const css = fs.readFileSync(path.join(__dirname, '../sidepanel.css'), 'utf8');
  assert.match(css, /input\[type=['"]checkbox['"]\]/);
  assert.match(css, /label\.checkbox/);
});
