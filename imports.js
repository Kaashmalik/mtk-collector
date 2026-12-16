'use strict';
const byId = (id) => document.getElementById(id);
let previewId = '', csvText = '', sources = [], columns, requestSequence = 0;
const send = (type, details = {}) => chrome.runtime.sendMessage({ type, ...details });
function invalidate() { requestSequence += 1; previewId = ''; byId('confirm').disabled = true; }
function sourceChanged() {
  invalidate(); columns = undefined; byId('mapping').replaceChildren();
  const source = sources.find((entry) => entry.id === byId('source').value);
  byId('license').textContent = source ? `${source.license.reference} — ${source.license.conditions || ''} · ${source.purpose} · review due ${source.review_due} · ${source.retention}` : 'No approved source available.';
}
byId('source').addEventListener('change', sourceChanged);
byId('enabled').addEventListener('change', async () => {
  invalidate();
  const { settings = {} } = await chrome.storage.local.get(['settings']);
  await chrome.storage.local.set({ settings: { ...settings, sources: { ...settings.sources, listImports: byId('enabled').checked } } });
});
byId('file').addEventListener('change', async () => {
  invalidate(); columns = undefined; byId('mapping').replaceChildren();
  const file = byId('file').files[0];
  csvText = '';
  if (!file || file.size > 2_000_000) { byId('status').textContent = 'Select a CSV file under 2 MB.'; return; }
  const sequence = requestSequence;
  const text = await file.text();
  if (sequence === requestSequence) csvText = text;
});
byId('preview').addEventListener('click', async () => {
  invalidate();
  const sequence = requestSequence;
  const result = await send('PREVIEW_IMPORT', { sourceId: byId('source').value, csvText, columns });
  if (sequence !== requestSequence) return;
  byId('status').textContent = result.ok ? `${result.summary.valid} valid · ${result.summary.duplicates} duplicates · ${result.errors.length} errors. Review all rows before confirming.` : result.reason || result.error;
  if (result.headers && !columns) {
    const source = sources.find((entry) => entry.id === byId('source').value);
    columns = { ...(result.columns || {}) };
    byId('mapping').replaceChildren(...(source?.approved_fields || []).map((field) => {
      const label = document.createElement('label'); label.textContent = `${field} `;
      const select = document.createElement('select');
      select.append(new Option('Not mapped', ''), ...result.headers.map((text, i) => new Option(text, String(i))));
      select.value = columns[field] == null ? '' : String(columns[field]);
      select.addEventListener('change', () => { invalidate(); if (select.value === '') delete columns[field]; else columns[field] = Number(select.value); });
      label.append(select); return label;
    }));
  }
  byId('rows').replaceChildren(...(result.rows || []).map((row) => {
    const tr = document.createElement('tr');
    const cell = document.createElement('td'), checkbox = document.createElement('input');
    checkbox.type = 'checkbox'; checkbox.dataset.line = row.line;
    checkbox.checked = !row.errors.length && !row.duplicate; checkbox.disabled = !checkbox.checked;
    checkbox.setAttribute('aria-label', `Stage file line ${row.line}`); cell.append(checkbox); tr.append(cell);
    for (const text of [row.line, row.name || 'Missing name', row.errors.join(', ') || (row.duplicate ? `Duplicate ${row.duplicate.lead_key} — skipped` : 'Valid')]) {
      const td = document.createElement('td'); td.textContent = text; tr.append(td);
    }
    return tr;
  }));
  if (result.ok) { previewId = result.previewId; byId('confirm').disabled = false; }
});
byId('confirm').addEventListener('click', async () => {
  byId('confirm').disabled = true;
  const skipLines = [...byId('rows').querySelectorAll('input')].filter((node) => !node.checked).map((node) => Number(node.dataset.line));
  const result = await send('CONFIRM_IMPORT', { previewId, skipLines });
  byId('status').textContent = result.ok ? `${result.staged} staged · ${result.duplicates} duplicates skipped · ${result.refused.length} invalid rows refused.` : result.reason || result.error;
  invalidate();
});
void (async () => {
  const [registry, { settings = {} }] = await Promise.all([send('LIST_SOURCES'), chrome.storage.local.get(['settings'])]);
  sources = registry.sources || [];
  byId('enabled').checked = settings.sources?.listImports === true;
  byId('source').replaceChildren(...sources.filter((s) => s.status === 'approved').map((s) => new Option(s.label, s.id)));
  sourceChanged();
})();
