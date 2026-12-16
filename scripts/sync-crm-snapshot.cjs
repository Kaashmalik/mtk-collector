'use strict';
// Explicit generated runtime snapshot; never copies tests, docs, .git or secrets.
// No removals: an unfamiliar target file is reported, never discarded.
const fs = require('node:fs');
const path = require('node:path');
const source = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const index = args.indexOf('--crm');
if (index < 0 || !args[index + 1] || !args.some((arg) => ['--check', '--write'].includes(arg))) {
  console.error('Usage: node scripts/sync-crm-snapshot.cjs --crm <mtkcodex-root> --check|--write');
  process.exit(1);
}
const target = path.resolve(args[index + 1], 'extension', 'mtk-collector');
if (target === source || target.startsWith(source + path.sep)) throw new Error('Snapshot target must be a separate CRM repository');
const files = JSON.parse(fs.readFileSync(path.join(__dirname, 'runtime-files.json'), 'utf8'));
for (const file of files) {
  if (!/^(?:(?:config|icons|lib)\/)?[a-zA-Z0-9.-]+$/.test(file)) throw new Error(`Unsafe runtime path: ${file}`);
  if (!fs.statSync(path.join(source, file)).isFile()) throw new Error(`Missing runtime file: ${file}`);
}
const differences = files.filter((file) => !fs.existsSync(path.join(target, file)) ||
  !fs.readFileSync(path.join(source, file)).equals(fs.readFileSync(path.join(target, file))));
if (args.includes('--write')) for (const file of differences) {
  fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
  fs.copyFileSync(path.join(source, file), path.join(target, file));
}
console.log(JSON.stringify({ mode: args.includes('--write') ? 'write' : 'check', target, runtimeFiles: files.length,
  changed: differences, version: JSON.parse(fs.readFileSync(path.join(source, 'manifest.json'))).version }, null, 2));
if (!args.includes('--write') && differences.length) process.exitCode = 1;
