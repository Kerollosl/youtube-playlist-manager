import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
const root = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json')));
assert.equal(manifest.manifest_version, 3);
assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
assert.deepEqual(manifest.host_permissions, ['https://www.youtube.com/*', 'https://notebook.google.com/*']);
assert.ok(!manifest.permissions.includes('cookies'));
const files = [manifest.background.service_worker, manifest.action.default_popup, ...Object.values(manifest.icons), ...manifest.content_scripts.flatMap(script => [...script.js, ...(script.css || [])])];
assert.ok(manifest.description.length <= 132, 'Manifest description is over 132 characters');
assert.deepEqual(manifest.web_accessible_resources, [{
  resources: ['src/popup.html'], matches: ['https://www.youtube.com/*']
}], 'Only the embedded panel entry point should be web-accessible, only to YouTube');
files.push('src/ui.css', 'src/popup.css', 'src/popup.js', 'src/watch-later.js', 'src/watch-later-worker.js', 'src/notebooklm.js');
assert.deepEqual(manifest.permissions.slice().sort(), ['clipboardWrite', 'scripting', 'storage']);
for (const file of files) assert.ok(fs.existsSync(path.join(root, file)), `Missing ${file}`);
for (const file of fs.readdirSync(path.join(root, 'src')).filter(file => file.endsWith('.js'))) {
  const result = spawnSync(process.execPath, ['--check', path.join(root, 'src', file)], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}
// The store package is an explicit list. A source file left off it ships a broken extension
// that still passes every test, so the list must match src/ and cover what the manifest names.
const packaging = fs.readFileSync(path.join(root, 'scripts/package.sh'), 'utf8').replace(/\\\n/g, ' ');
const zipLine = packaging.split('\n').find(line => /^\s*zip\s/.test(line));
assert.ok(zipLine, 'scripts/package.sh has no zip command');
const packaged = zipLine.trim().split(/\s+/).filter(word => /^(manifest\.json$|src\/|icons\/)/.test(word));
assert.equal(new Set(packaged).size, packaged.length, 'scripts/package.sh lists a file twice');
const sources = fs.readdirSync(path.join(root, 'src'), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => path.posix.join(path.relative(root, entry.parentPath).split(path.sep).join('/'), entry.name));
assert.deepEqual(packaged.filter(file => file.startsWith('src/')).sort(), sources.sort(), 'scripts/package.sh must list exactly the files in src/');
for (const file of ['manifest.json', ...files]) assert.ok(packaged.includes(file), `scripts/package.sh does not package ${file}`);
for (const file of packaged) assert.ok(fs.existsSync(path.join(root, file)), `scripts/package.sh packages a missing file: ${file}`);
console.log('Manifest, permissions, referenced files, packaging list, and JS syntax checks passed.');
// MV3: no inline scripts or handlers in the popup.
const popup = fs.readFileSync(path.join(root, manifest.action.default_popup), 'utf8');
assert.ok(!/<script(?![^>]*\ssrc=)/i.test(popup) && !/\son[a-z]+\s*=/i.test(popup), 'Popup must not contain inline scripts');
