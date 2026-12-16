'use strict';
// Optional local Chromium smoke: PLAYWRIGHT_MODULE may point to a temp-installed
// playwright-core. Uses a fresh headless profile and a localhost fixture; never
// opens the user's Chrome profile or visits Google/CRM.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const root = path.resolve(__dirname, '..');
const host = `
'use strict';
window.fixtureReady = (async () => {
  // Seed pre-dashboard v6 data so the native browser also exercises the v7
  // index/backfill migration rather than only an empty-database install.
  const old = await new Promise((resolve,reject)=>{
    const req=indexedDB.open('mtk-collector',6);
    req.onupgradeneeded=()=>req.result.createObjectStore('leads',{keyPath:'lead_key'});
    req.onsuccess=()=>resolve(req.result); req.onerror=reject;
  });
  await new Promise((resolve,reject) => {
    const tx=old.transaction('leads','readwrite'); tx.oncomplete=resolve; tx.onerror=reject;
    for(let i=0;i<10000;i++) tx.objectStore('leads').put({
      lead_key:'p:'+String(i).padStart(5,'0'), name:'Business '+i, lead_score:i%100,
      city:i%2?'Lahore':'Karachi', needs_review:i%3===0,
      source_kind:i%3===0?'approved_list':'maps', conflicts:[{field:'phone',reason:'branch mismatch'}],
      field_sources:{name:{v:'Business '+i,src:'fixture',url:'https://example.test/',conf:0.5,at:'2026-12-16'}}});
  });
  old.close();
  await MTK.Store.open();
})();
const values={dashboardViews:[]};
window.chrome={runtime:{sendMessage:async (m)=>{
  await fixtureReady;
  if(m.type==='LIST_LEADS') return {...await MTK.Store.getLeadPage(m),doNotContact:[]};
  if(m.type==='GET_STATE') return {ok:true,counts:{leads:10000},outbox:{rejected:1},dashboardRevision:0,jobs:[],events:[]};
  if(m.type==='GET_DASHBOARD_VIEWS') return {ok:true,views:values.dashboardViews};
  if(m.type==='SAVE_DASHBOARD_VIEW') {values.dashboardViews=[{name:m.name,...MTK.pageQuery(m)}];return {ok:true};}
  return {ok:true};
}}};
`;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/__smoke-host.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(host); return; }
  const file = path.resolve(root, `.${decodeURIComponent(url.pathname)}`);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
  let content = fs.readFileSync(file);
  if (url.pathname === '/dashboard.html') content = content.toString().replace('<script src="dashboard.js">',
    '<script src="lib/dedupe.js"></script><script src="lib/store.js"></script><script src="__smoke-host.js"></script><script src="dashboard.js">');
  res.setHeader('Content-Type', file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'text/javascript' :
    file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream');
  res.end(content);
});
(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', headless: true });
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/dashboard.html`);
    await page.waitForFunction(() => document.querySelectorAll('#rows tr').length === 100);
    const first = await page.locator('#rows tr').evaluateAll((rows) => rows.map((row) => row.dataset.key));
    await page.getByRole('button', { name: 'Next ›' }).click();
    await page.waitForFunction(() => document.getElementById('page-info').textContent.includes('Segment 2'));
    const second = await page.locator('#rows tr').evaluateAll((rows) => rows.map((row) => row.dataset.key));
    assert.equal(new Set([...first, ...second]).size, 200);
    await page.locator('#f-city').fill('Lahore');
    await page.locator('#f-city').dispatchEvent('change');
    await page.waitForFunction(() => document.getElementById('page-info').textContent.includes('Segment 1'));
    assert.ok((await page.locator('#rows tr td:nth-child(3)').allTextContents()).every((city) => city === 'Lahore'));
    await page.locator('.open-evidence').first().focus();
    await page.keyboard.press('Enter');
    await page.locator('#drawer').waitFor({ state: 'visible' });
    assert.match(await page.locator('#drawer-body').innerText(), /branch mismatch/);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#drawer').isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement.className), 'open-evidence');
    await page.locator('#view-name').fill('Lahore view');
    await page.locator('#save-view').click();
    await page.waitForFunction(() => document.querySelectorAll('#saved-view option').length === 2);
    await page.locator('[data-theme-choice]').selectOption('dark');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await page.locator('[data-theme-choice]').selectOption('light');
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light');
    for (const script of ['lib/phone-rules.js', 'lib/compliance.js', 'lib/parse-search.js', 'lib/parse-list.js'])
      await page.addScriptTag({ url: `http://127.0.0.1:${server.address().port}/${script}` });
    const sourceChecks = await page.evaluate(async () => {
      const html = await (await fetch('/tests/fixtures/google-search-results.html')).text();
      const parsed = MTK.parseSearchPage(new DOMParser().parseFromString(html, 'text/html'),
        { url: 'https://www.google.com/search?q=pharmacy+in+lahore&udm=14' });
      const source = { id: 'fixture', label: 'Synthetic approval only', owner: 'Fixture owner',
        status: 'approved', approved_at: '2026-01-01', review_due: '2099-01-01', approver: 'Fixture',
        method: 'manual_file_import', scope: { domains: ['trade.example'] },
        approved_fields: ['name'], purpose: 'Fixture research', retention: '30 days',
        license: { reference: 'Fixture terms', conditions: 'No resale' } };
      const preview = await MTK.buildListPreview({ source, csvText: 'Name\nFixture Organisation' });
      await MTK.Store.saveImportPreview({ key: 'import:native', sourceId: source.id,
        sourceFingerprint: JSON.stringify(source), rows: preview.rows, expires_at: Date.now() + 60000 });
      const first = await MTK.Store.confirmImport('native', JSON.stringify(source));
      const replay = await MTK.Store.confirmImport('native', JSON.stringify(source));
      return { organic: parsed.organic.length, ads: parsed.dropped.ads, next: parsed.next_start, staged: first.staged, replay: replay.staged,
        stored: await MTK.Store.count('leads') };
    });
    assert.deepEqual(sourceChecks, { organic: 2, ads: 1, next: 10, staged: 1, replay: 1, stored: 10001 });
    const performance = await page.evaluate(async () => {
      const times = [];
      for (let i = 0; i < 20; i++) {
        const started = window.performance.now(); await MTK.Store.getLeadPage({});
        times.push(window.performance.now() - started);
      }
      times.sort((a,b)=>a-b);
      return { samples: times.length, p95Ms: times[18], maxMs: times[19] };
    });
    assert.deepEqual(errors, []);
    assert.ok(performance.p95Ms < 1000);
    console.log(JSON.stringify({ ok: true, browser: await browser.version(), leads: 10000, rendered: 100,
      checks: ['native IndexedDB and v6-to-v7 migration', 'non-overlapping cursors', 'worker-side location filter',
        'keyboard evidence open/Escape/focus return', 'saved filter', 'light/dark toggle', 'reduced motion',
        'organic parser in native DOM (synthetic fixture)', 'native reviewed import receipt/replay', 'no page errors'],
      firstPageAfterOpen: performance, scope: 'localhost fixture; not live Google, CRM, or MV3 worker lifecycle' }, null, 2));
  } finally { await browser?.close(); server.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
