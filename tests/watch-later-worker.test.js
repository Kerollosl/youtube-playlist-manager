import test from 'node:test';
import assert from 'node:assert/strict';
import { KEYS } from '../src/watch-later.js';

let listener;
const data = { [KEYS.inProgress]: true, [KEYS.sources]: [] };
const base = 'chrome-extension://test-extension/';
globalThis.chrome = {
  runtime: {
    id: 'test-extension', getURL: path => base + path,
    onMessage: { addListener: fn => { listener = fn; } },
    sendMessage: async () => {}
  },
  storage: { local: {
    get: async keys => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, structuredClone(data[key])])),
    set: async update => Object.assign(data, structuredClone(update))
  } },
  tabs: { query: async () => [{ id: 7 }] },
  scripting: { executeScript: async request => request.files ? [] : [{ result: { ok: true, playlists: [], truncated: false } }] }
};
const { runWatchLaterSync, ensureYouTubeTab } = await import('../src/watch-later-worker.js');
const send = (sender, type) => new Promise(resolve => {
  assert.equal(listener({ type }, sender, resolve), true, 'Keep the response channel alive until completion');
});
const sender = { id: chrome.runtime.id, url: base + 'src/popup.html' };
const realFetch = globalThis.fetch;
const FEED = '<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">'
  + '<entry><yt:videoId>abcdefghijk</yt:videoId><published>2026-01-02T00:00:00Z</published><title>New</title></entry></feed>\n';

test('a worker restart clears the stale running flag before accepting sync', async () => {
  assert.equal((await send(sender, 'WL_STATUS')).running, false);
  assert.equal((await runWatchLaterSync()).needsSources, true);
  assert.equal(data[KEYS.inProgress], false);
});

test('action popup and embedded extension frame both receive actual sync completion', async () => {
  for (const context of [sender, { ...sender, url: sender.url + '?embed=1&theme=dark', tab: { id: 7 }, frameId: 3 }]) {
    const result = await send(context, 'WL_START_SYNC');
    assert.equal(result.ok, true);
    assert.equal(result.needsSources, true);
    assert.equal(data[KEYS.inProgress], false);
  }
});

test('embedded configuration can load the library', async () => {
  const result = await send({ ...sender, url: sender.url + '?embed=1', tab: { id: 7 } }, 'WL_LOAD_LIBRARY');
  assert.equal(result.ok, true);
  assert.deepEqual(result.playlists, []);
});

test('web pages, content scripts, and lookalike extension URLs cannot drive the panel worker', () => {
  for (const untrusted of [
    { ...sender, id: 'another-extension' },
    { ...sender, url: 'https://www.youtube.com/playlist?list=WL', tab: { id: 7 } },
    { ...sender, url: sender.url + '.spoof' },
    { ...sender, url: 'https://example.com/' }
  ]) {
    let responded = false;
    assert.equal(listener({ type: 'WL_START_SYNC' }, untrusted, () => { responded = true; }), undefined);
    assert.equal(responded, false);
  }
});

// A browser with no YouTube tab open: the worker opens one in the background and waits for it.
function noYouTubeTab({ inject = async () => [] } = {}) {
  const updated = new Set(), removed = new Set(), closed = [], injected = [];
  const saved = { tabs: chrome.tabs, scripting: chrome.scripting };
  chrome.tabs = {
    query: async () => [], create: async () => ({ id: 9 }), remove: async id => { closed.push(id); },
    onUpdated: { addListener: fn => updated.add(fn), removeListener: fn => updated.delete(fn) },
    onRemoved: { addListener: fn => removed.add(fn), removeListener: fn => removed.delete(fn) }
  };
  chrome.scripting = { executeScript: async request => { injected.push(request.target.tabId); return inject(request); } };
  const listening = async () => { while (!updated.size) await new Promise(resolve => setImmediate(resolve)); };
  return { updated, removed, closed, injected, listening, restore: () => Object.assign(chrome, saved) };
}

test('a background tab that never finishes loading fails the wait, is closed, and leaves no listener behind', async t => {
  const browser = noYouTubeTab(); t.after(browser.restore);
  await assert.rejects(ensureYouTubeTab(20), /YouTube did not finish loading/);
  assert.deepEqual(browser.closed, [9]);
  assert.deepEqual([browser.updated.size, browser.removed.size], [0, 0]);
  assert.deepEqual(browser.injected, []);
  // The library loader sits on the same wait: it reports the failure instead of hanging.
  const pending = ensureYouTubeTab(20).catch(error => error.message);
  await browser.listening();
  for (const listener of browser.updated) listener(9, { status: 'loading' });
  for (const listener of browser.updated) listener(4, { status: 'complete' });
  assert.match(await pending, /did not finish loading/);
});

test('closing the background tab by hand ends the wait at once', async t => {
  const browser = noYouTubeTab(); t.after(browser.restore);
  const pending = ensureYouTubeTab(60000);
  await browser.listening();
  for (const listener of browser.removed) listener(4);
  for (const listener of browser.removed) listener(9);
  await assert.rejects(pending, /closed before it finished loading/);
  assert.deepEqual([browser.updated.size, browser.removed.size], [0, 0]);
});

test('a background tab that loads is used and handed back for closing; a failed injection closes it', async t => {
  const browser = noYouTubeTab(); t.after(browser.restore);
  const pending = ensureYouTubeTab(60000);
  await browser.listening();
  for (const listener of browser.updated) listener(9, { status: 'complete' });
  assert.deepEqual(await pending, { tabId: 9, created: true });
  assert.deepEqual([browser.injected, browser.closed, browser.updated.size, browser.removed.size], [[9], [], 0, 0]);
  browser.restore();
  const broken = noYouTubeTab({ inject: async () => { throw new Error('Cannot access contents of the page.'); } }); t.after(broken.restore);
  const failing = ensureYouTubeTab(60000);
  await broken.listening();
  for (const listener of broken.updated) listener(9, { status: 'complete' });
  await assert.rejects(failing, /Cannot access contents/);
  assert.deepEqual(broken.closed, [9]);
});

test('a sync that cannot get a YouTube tab ends cleanly and can be started again', async t => {
  const browser = noYouTubeTab(); t.after(() => { browser.restore(); globalThis.fetch = realFetch; data[KEYS.sources] = []; });
  data[KEYS.sources] = [{ id: 'PLabcdefghij1' }];
  globalThis.fetch = async () => ({ ok: true, text: async () => FEED });
  const pending = runWatchLaterSync();
  await browser.listening();
  for (const listener of browser.removed) listener(9);
  const result = await pending;
  assert.match(result.error, /closed before it finished loading/);
  assert.equal(data[KEYS.inProgress], false);
  assert.equal(data[KEYS.lastSync], undefined);
});

test('sync reads Watch Later through the playlist reader and refuses to add on an incomplete read', async t => {
  const calls = [];
  let read = { ok: true, complete: true, fingerprint: 'f'.repeat(64), items: [] };
  const saved = chrome.scripting;
  t.after(() => { chrome.scripting = saved; globalThis.fetch = realFetch; data[KEYS.sources] = []; });
  chrome.scripting = { executeScript: async request => {
    if (request.files) return [];
    calls.push([request.func.name, ...request.args]);
    if (request.func.name === 'youtubeCommand') return [{ result: typeof read === 'function' ? read() : read }];
    read = { ...read, items: [{ videoId: request.args[0] }] };
    return [{ result: { ok: true, status: 200 } }];
  } };
  data[KEYS.sources] = [{ id: 'PLabcdefghij1' }];
  globalThis.fetch = async () => ({ ok: true, text: async () => FEED });
  const incomplete = read;
  read = { ...incomplete, complete: false, warnings: ['Could not read YouTube. Try again.'] };
  const refused = await runWatchLaterSync();
  assert.equal(refused.aborted, true);
  assert.deepEqual(calls, [['youtubeCommand', { type: 'read', playlistId: 'WL' }]]);
  assert.equal(data[KEYS.lastSync], undefined);
  calls.length = 0; read = incomplete;
  const done = await runWatchLaterSync();
  assert.deepEqual([done.added, done.errors], [1, 0]);
  assert.deepEqual(calls, [
    ['youtubeCommand', { type: 'read', playlistId: 'WL' }],
    ['addVideoInPage', 'abcdefghijk', 'f'.repeat(64)],
    ['youtubeCommand', { type: 'read', playlistId: 'WL' }]
  ]);
  assert.deepEqual(data[KEYS.added], ['abcdefghijk']);
  assert.ok(data[KEYS.lastSync] > 0);
});

test('an add whose page call returns nothing is settled by reading Watch Later, not sent twice', async t => {
  const calls = [];
  let read = { ok: true, complete: true, fingerprint: 'f'.repeat(64), items: [] };
  const saved = chrome.scripting, savedData = { ...data };
  t.after(() => { chrome.scripting = saved; globalThis.fetch = realFetch; for (const key of Object.keys(data)) delete data[key]; Object.assign(data, savedData); });
  chrome.scripting = { executeScript: async request => {
    if (request.files) return [];
    calls.push(request.func.name);
    if (request.func.name === 'youtubeCommand') return [{ result: read }];
    // The page navigated while the request was out: Chrome has no result, but YouTube added the video.
    read = { ...read, items: [{ videoId: request.args[0] }] };
    return [{ result: null }];
  } };
  for (const key of [KEYS.added, KEYS.lastSync, KEYS.behind, KEYS.fingerprint]) delete data[key];
  data[KEYS.sources] = [{ id: 'PLabcdefghij1' }];
  globalThis.fetch = async () => ({ ok: true, text: async () => FEED });
  const done = await runWatchLaterSync();
  assert.deepEqual([done.added, done.errors], [1, 0]);
  assert.deepEqual(calls, ['youtubeCommand', 'addVideoInPage', 'youtubeCommand']);
  assert.deepEqual(data[KEYS.added], ['abcdefghijk']);
});
