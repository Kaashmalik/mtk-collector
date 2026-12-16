'use strict';

// Minimal DOM shim for golden-fixture tests. Parses the small, well-formed subset of HTML
// used by tests/fixtures/*.html and supports the selector forms the collectors' parsers
// use: tag, [attr], [attr="v"], [attr*="v"], [attr^="v"], .class, #id, and descendant
// combinations (e.g. '[role="main"] h1'), with comma lists. It exists only so real captured
// Google pages can be parsed by node --test without a browser; it is not a general HTML
// parser and is never shipped with the extension.

const VOID_TAGS = new Set(['br', 'hr', 'img', 'meta', 'link', 'input', 'source', 'wbr']);
const TAG_RE = /<\/?([a-zA-Z][\w-]*)((?:\s+[^<>]*?)?)(\/?)>/g;

function decodeEntities(value) {
  return String(value)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

function parseAttrs(raw) {
  const attrs = {};
  const attrRe = /([-\w]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let match;
  while ((match = attrRe.exec(raw || ''))) attrs[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  return attrs;
}

function createNode(tagName, attrs, parent) {
  const node = {
    // Match Chrome's HTML DOM rather than hiding case-sensitive parser bugs.
    tagName: String(tagName || '').startsWith('#') ? String(tagName) : String(tagName || '').toUpperCase(),
    localName: String(tagName || '').toLowerCase(),
    attrs,
    parent: parent || null,
    childNodes: [],
    get children() { return node.childNodes.filter((child) => child.tagName != null); },
    get textContent() { return node.childNodes.map((child) => child.textContent ?? child.text ?? '').join(''); },
    get innerText() { return node.textContent; },
    getAttribute(name) { const value = node.attrs[String(name).toLowerCase()]; return value === undefined ? null : value; },
    get classList() { return String(node.attrs.class || '').split(/\s+/).filter(Boolean); },
    click() { throw new Error('fixture-dom click is not supported'); }
  };
  return node;
}

function parseHtml(html) {
  const root = createNode('#document', {}, null);
  const body = createNode('body', {}, root);
  root.childNodes.push(body);
  const stack = [{ node: root, seenBody: true }, { node: body, seenBody: true }];
  let lastIndex = 0;
  let match;
  const pushText = (text) => {
    if (text) stack[stack.length - 1].node.childNodes.push({ text });
  };
  TAG_RE.lastIndex = 0;
  while ((match = TAG_RE.exec(html))) {
    pushText(decodeEntities(html.slice(lastIndex, match.index)));
    lastIndex = TAG_RE.lastIndex;
    const [, rawTag, rawAttrs, selfClose] = match;
    const tag = String(rawTag).toLowerCase();
    if (match[0].startsWith('</')) {
      for (let index = stack.length - 1; index > 0; index -= 1) {
        if (stack[index].node.localName === tag) { stack.length = index; break; }
      }
      continue;
    }
    const node = createNode(tag, parseAttrs(rawAttrs), stack[stack.length - 1].node);
    stack[stack.length - 1].node.childNodes.push(node);
    if (!selfClose && !VOID_TAGS.has(tag)) stack.push({ node });
  }
  pushText(decodeEntities(html.slice(lastIndex)));
  return { root, body };
}

function parseCompound(compound) {
  const conditions = [];
  let rest = compound.trim();
  const tagMatch = rest.match(/^(\*|[a-zA-Z][\w-]*)/);
  const tag = tagMatch ? tagMatch[1].toLowerCase() : '';
  if (tagMatch) rest = rest.slice(tagMatch[0].length);
  const pieceRe = /(?:\[[^\]]+\])|(?:\.[\w-]+)|(?:#[\w-]+)/g;
  let piece;
  while ((piece = pieceRe.exec(rest))) {
    const value = piece[0];
    if (value.startsWith('.')) conditions.push({ kind: 'class', value: value.slice(1) });
    else if (value.startsWith('#')) conditions.push({ kind: 'id', value: value.slice(1) });
    else {
      const attrMatch = value.match(/^\[\s*([-\w]+)\s*(?:(\^|\*)?=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\s*\]$/);
      if (!attrMatch) return null;
      // A bare [attr] is an existence check (CSS semantics); an explicit =, ^= or *=
      // comparison carries the operator and the value.
      const bare = !value.includes('=');
      conditions.push({ kind: 'attr', name: attrMatch[1].toLowerCase(), op: bare ? undefined : (attrMatch[2] || '='), value: (attrMatch[3] ?? attrMatch[4] ?? attrMatch[5] ?? '') });
    }
  }
  return { tag, conditions };
}

function matchesCompound(node, parsed) {
  if (!node || node.tagName == null || !parsed) return false;
  if (parsed.tag && parsed.tag !== '*' && node.localName !== parsed.tag) return false;
  for (const condition of parsed.conditions) {
    if (condition.kind === 'class') { if (!node.classList.includes(condition.value)) return false; continue; }
    if (condition.kind === 'id') { if (node.attrs.id !== condition.value) return false; continue; }
    const actual = node.attrs[condition.name];
    if (actual === undefined) return false;
    if (!condition.op) continue; // bare [attr]: existence is the whole condition
    if (condition.op === '=') { if (actual !== condition.value) return false; }
    else if (condition.op === '*') { if (!actual.includes(condition.value)) return false; }
    else if (condition.op === '^') { if (!actual.startsWith(condition.value)) return false; }
  }
  return true;
}

function matchesChain(node, compounds) {
  // The candidate must match the LAST compound itself; earlier compounds are satisfied by
  // ancestor chain lookups in order.
  if (!matchesCompound(node, compounds[compounds.length - 1])) return false;
  let current = node.parent;
  let index = compounds.length - 2;
  while (index >= 0 && current) {
    if (matchesCompound(current, compounds[index])) index -= 1;
    current = current.parent;
  }
  return index < 0;
}

function descendants(node) {
  const output = [];
  const walk = (entry) => {
    for (const child of entry.childNodes) {
      if (child.tagName == null) continue;
      output.push(child);
      walk(child);
    }
  };
  walk(node);
  return output;
}

function querySelectorAll(node, selector) {
  const results = [];
  const seen = new Set();
  for (const part of String(selector).split(',')) {
    const compounds = part.trim().split(/\s+/).filter(Boolean).map(parseCompound);
    if (compounds.some((entry) => entry === null)) continue;
    for (const candidate of descendants(node)) {
      if (seen.has(candidate)) continue;
      if (matchesChain(candidate, compounds)) { seen.add(candidate); results.push(candidate); }
    }
  }
  return results;
}

function createDocument(html, url = 'https://www.google.com/search?q=fixture&udm=local') {
  const { root, body } = parseHtml(String(html));
  const api = {
    location: { href: url },
    body,
    querySelector(selector) { return querySelectorAll(root, selector)[0] || null; },
    querySelectorAll(selector) { return querySelectorAll(root, selector); }
  };
  // Content nodes need subtree queries too.
  for (const node of [root, ...descendants(root)]) {
    node.querySelector = function (selector) { return querySelectorAll(node, selector)[0] || null; };
    node.querySelectorAll = function (selector) { return querySelectorAll(node, selector); };
  }
  body.querySelector = api.querySelector;
  body.querySelectorAll = api.querySelectorAll;
  return api;
}

module.exports = { createDocument };
