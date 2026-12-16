'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSources } = require('./harness');

const scripts = ['lib/normalize.js', 'lib/compliance.js', 'lib/parse-panel.js', 'lib/parse-website.js'];
function textNode(value, attrs = {}) {
  return { textContent: value, innerText: value, getAttribute(name) { return attrs[name] ?? null; } };
}

test('panel parser records verified public business fields and closure status', () => {
  const map = {
    '[role="main"] h1': textNode('Al Noor Pharmacy'),
    '[data-item-id*="address"]': textNode('1 Main Road'),
    'a[href^="tel:"]': textNode('', { href: 'tel:+923001234567' }),
    'a[data-item-id="authority"]': textNode('', { href: 'https://alnoor.example/' }),
    '[data-item-id="category"]': textNode('Pharmacy'),
    '[data-item-id*="oh"]': textNode('Open 9am to 10pm'),
    '[data-item-id*="oloc"]': textNode('Plus code: 8Q7X+5M'),
    'button[jsaction*="category"]': null,
    'h1[aria-label]': null,
    'button[aria-label*="Address"]': null,
    '[data-item-id*="phone"]': null,
    'a[aria-label*="Website"]': null,
    'table[aria-label*="Hours"]': null,
    '[aria-label*="Plus code"]': null,
    'h1': null
  };
  const doc = { location: { href: 'https://www.google.com/maps/place/Al-Noor/data=!1sChIJpanel?cid=12345' }, body: { innerText: 'Al Noor Pharmacy Permanently closed' }, querySelector(selector) { return map[selector] || null; } };
  const { context } = loadSources(scripts);
  const panel = context.MTK.parsePanel(doc);
  assert.equal(panel.name, 'Al Noor Pharmacy');
  assert.equal(panel.address, '1 Main Road');
  assert.equal(panel.phone, '+923001234567');
  assert.equal(panel.website, 'https://alnoor.example/');
  assert.equal(panel.closed, 'yes');
  assert.equal(panel.place_id, 'ChIJpanel');
  assert.equal(panel.cid, '12345');
  assert.equal(panel.field_sources.phone.src, 'panel');
  assert.equal(context.MTK.panelWorthOpening({ name: 'Al Noor', category: 'Pharmacy' }), true);
  assert.equal(context.MTK.panelWorthOpening({ name: 'SearchCo', category: 'SEO agency', address: 'Office' }), false);
});

test('content opens a matching card only after verification and returns panel fields', async () => {
  const fake = require('./harness').createChrome();
  let showingPanel = false;
  let clicks = 0;
  const node = (text, attrs = {}) => ({ textContent: text, innerText: text, getAttribute(name) { return attrs[name] ?? null; } });
  const card = {
    textContent: 'Al Noor Pharmacy', innerText: 'Al Noor Pharmacy',
    getAttribute(name) { return name === 'data-place-id' ? 'ChIJtest' : null; },
    querySelector(selector) { return selector === '[role="heading"]' ? node('Al Noor Pharmacy') : null; },
    click() { clicks += 1; showingPanel = true; }
  };
  const results = { querySelectorAll(selector) { return selector === 'div[role="article"]' ? [card] : []; } };
  const panelFields = {
    '[role="main"] h1': node('Al Noor Pharmacy'),
    '[data-item-id*="address"]': node('1 Main Road'),
    'a[href^="tel:"]': node('', { href: 'tel:+923001234567' }),
    'a[data-item-id="authority"]': node('', { href: 'https://alnoor.example/' })
  };
  const doc = {
    location: { href: 'https://www.google.com/search?q=pharmacy' },
    body: { innerText: 'Results' },
    querySelector(selector) {
      if (selector === 'div[role="feed"]') return results;
      if (selector.includes('recaptcha') || selector.includes('Next')) return null;
      return showingPanel ? panelFields[selector] || null : null;
    },
    querySelectorAll() { return []; }
  };
  const { context, chrome } = loadSources(['shared.js', 'lib/normalize.js', 'lib/selectors.js', 'lib/parse-card.js', 'lib/guard.js', 'lib/parse-panel.js', 'content.js'], {
    fake,
    globals: { document: doc, location: doc.location }
  });
  const listener = chrome.runtime.onMessage.listeners()[0];
  const result = await new Promise((resolve, reject) => {
    listener({ type: 'READ_PANEL', cardIndex: 0, name: 'Al Noor Pharmacy' }, {}, resolve);
    setTimeout(() => reject(new Error('panel response timed out')), 500);
  });
  assert.equal(clicks, 1);
  assert.equal(result.panel.phone, '+923001234567');
  assert.equal(result.panel.website, 'https://alnoor.example/');
});

test('robots rules honor disallow, more-specific allow, wildcard, and crawl-delay', () => {
  const { context } = loadSources(scripts);
  const robots = 'User-agent: *\nDisallow: /private\nAllow: /private/public\nDisallow: /tmp/*.pdf$\nCrawl-delay: 3';
  assert.equal(context.MTK.parseRobots(robots, '/private/page').allowed, false);
  assert.equal(context.MTK.parseRobots(robots, '/private/public/page').allowed, true);
  assert.equal(context.MTK.parseRobots(robots, '/tmp/catalog.pdf').allowed, false);
  assert.equal(context.MTK.parseRobots(robots, '/tmp/catalog.html').allowed, true);
  assert.equal(context.MTK.parseRobots(robots, '/public').crawlDelay, 3);
});

test('website parser extracts first-party contact data and only records social URLs', () => {
  const anchors = [
    textNode('Email', { href: 'mailto:hello@alnoor.example?subject=Hello' }),
    textNode('WhatsApp', { href: 'https://wa.me/923001234567' }),
    textNode('Instagram', { href: 'https://instagram.com/alnoor' }),
    textNode('Facebook', { href: 'https://facebook.com/alnoor' }),
    textNode('Contact us', { href: '/contact' }),
    textNode('Book now', { href: 'https://calendly.com/alnoor' })
  ];
  const doc = {
    body: { innerText: 'Public contact hello@alnoor.example', textContent: 'Public contact hello@alnoor.example' },
    documentElement: { innerHTML: '<div class="wp-content">' },
    querySelectorAll(selector) { return selector === 'a[href]' ? anchors : []; },
    querySelector() { return null; }
  };
  const { context } = loadSources(scripts);
  const parsed = context.MTK.parseWebsiteDocument(doc, 'https://alnoor.example/');
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.email_list)), ['hello@alnoor.example']);
  assert.equal(parsed.whatsapp_link, 'https://wa.me/923001234567');
  assert.equal(parsed.social_links.instagram, 'https://instagram.com/alnoor');
  assert.equal(parsed.social_links.facebook, 'https://facebook.com/alnoor');
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.contact_pages)), ['https://alnoor.example/contact']);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.booking_providers)), ['calendly']);
  assert.equal(parsed.cms, 'wordpress');
});

test('offscreen website fetch refuses social domains and obeys a robots disallow', async () => {
  const fake = require('./harness').createChrome();
  const calls = [];
  const response = (body, status = 200, contentType = 'text/plain') => ({
    status,
    ok: status >= 200 && status < 300,
    type: 'basic',
    url: '',
    headers: { get(name) { return name.toLowerCase() === 'content-type' ? contentType : name.toLowerCase() === 'content-length' ? String(Buffer.byteLength(body)) : null; } },
    async arrayBuffer() { return Buffer.from(body); }
  });
  const { context } = loadSources([...scripts, 'offscreen.js'], {
    fake,
    globals: {
      AbortController,
      fetch: async (url) => { calls.push(url); return response('User-agent: *\nDisallow: /'); }
    }
  });
  const social = await context.MTKOffscreen.collectWebsite('https://instagram.com/some-business');
  assert.equal(social.ok, false);
  assert.equal((await context.MTKOffscreen.collectWebsite('https://wa.me/923001234567')).ok, false);
  assert.equal((await context.MTKOffscreen.collectWebsite('https://drap.gov.pk/index')).ok, false);
  assert.equal(calls.length, 0);
  const blocked = await context.MTKOffscreen.collectWebsite('https://business.example/');
  assert.equal(blocked.reason, 'robots_disallow');
  assert.equal(calls.length, 1);
  assert.match(calls[0], /robots\.txt$/);
});
