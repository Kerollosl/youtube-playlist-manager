import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { webcrypto } from 'node:crypto';
import { youtubeCommand } from '../src/youtube-api.js';
import {
  KEYS, extractPlaylistId, normalizeSources, exportSources, parseImport, mergeSources, buildRows, setChosen,
  parseAtomEntries, selectNewEntries, feedLooksTruncated, createSync, addVideoInPage, readWatchLater, fetchPlaylistEntries, isAtomFeed
} from '../src/watch-later.js';

const INNERTUBE = fs.readFileSync(new URL('../src/innertube.js', import.meta.url), 'utf8');
const PL = n => `PLabcdefghij${n}`;

// --- Library playlists parser (fixture InnerTube JSON written for this test) ---
const grid = (id, title, count) => ({ gridPlaylistRenderer: { playlistId: id, title: { runs: [{ text: title }] }, videoCountShortText: { simpleText: count } } });
const lockup = (id, title, badge) => ({ lockupViewModel: { contentId: id, contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
  contentImage: { badge: { text: badge } }, metadata: { lockupMetadataViewModel: { title: { content: title } } } } });
const token = t => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: t } } } });
const firstPage = { contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{
  itemSectionRenderer: { contents: [{ gridRenderer: { items: [grid(PL(1), 'Cooking', '12'), lockup(PL(2), 'Jazz', '40 videos'), grid('WL', 'Watch Later', '9'), token('page2')] } }] } }] } } } }] } } };
const secondPage = { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [
  grid(PL(3), 'Lectures', '5'), grid(PL(1), 'Cooking duplicate', '12'), lockup(PL(4), '', '3 videos'), token('page3')] } }] };
const thirdPage = { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [grid(PL(5), 'Last one', '1')] } }] };

function page(responses) {
  const calls = [];
  const config = { INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.x' }, user: { onBehalfOfUser: 'ch' } },
    SESSION_INDEX: 0, DATASYNC_ID: 'acct', LOGGED_IN: true };
  const sandbox = { location: { origin: 'https://www.youtube.com' }, window: { ytcfg: { get: k => config[k] } },
    document: { cookie: 'SAPISID=secret' }, crypto: webcrypto, TextEncoder, URL, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => { calls.push(JSON.parse(options.body)); const next = responses.shift(); if (next instanceof Error) throw next; return { ok: true, status: 200, json: async () => next }; } };
  vm.createContext(sandbox);
  vm.runInContext(INNERTUBE, sandbox);
  // As the service worker sees the command: a refusal comes back as a value and is raised there.
  const injected = vm.runInContext(`(${youtubeCommand.toString()})`, sandbox);
  return { run: async command => { const result = await injected(command); if (!result?.ok) throw new Error(result?.error || 'YouTube returned no usable result.'); return result; }, calls };
}

test('library command follows continuations, merges both renderer styles, drops WL and duplicates', async () => {
  const { run, calls } = page([firstPage, secondPage, thirdPage]);
  const result = await run({ type: 'library' });
  assert.deepEqual(calls.map(c => c.browseId ?? c.continuation), ['FEplaylist_aggregation', 'page2', 'page3']);
  assert.deepEqual(JSON.parse(JSON.stringify(result.playlists.map(p => [p.id, p.title, p.count]))), [
    [PL(1), 'Cooking', '12'], [PL(2), 'Jazz', '40 videos'], [PL(3), 'Lectures', '5'], [PL(4), PL(4), '3 videos'], [PL(5), 'Last one', '1']]);
  assert.equal(result.truncated, false);
  assert.deepEqual(Object.keys(result).sort(), ['fingerprint', 'ok', 'playlists', 'truncated']);
  assert.ok(!JSON.stringify(result).includes('secret'));
});

test('library command retries a failed continuation page in place', async () => {
  const { run, calls } = page([firstPage, new Error('network'), secondPage, thirdPage]);
  const result = await run({ type: 'library' });
  assert.deepEqual(calls.map(c => c.browseId ?? c.continuation), ['FEplaylist_aggregation', 'page2', 'page2', 'page3']);
  assert.equal(result.playlists.length, 5);
});

test('library command stops on a repeated continuation token and rejects extra fields', async () => {
  const loop = { items: [grid(PL(1), 'A', '1'), token('same')] };
  const { run, calls } = page([loop, loop]);
  const result = await run({ type: 'library' });
  assert.equal(result.playlists.length, 1);
  assert.equal(calls.length, 2);
  await assert.rejects(page([]).run({ type: 'library', extra: 1 }), /Invalid playlist command/);
});

test('library maxPages:1 reads the first page only and reports truncation', async () => {
  const { run, calls } = page([firstPage, secondPage]);
  const result = await run({ type: 'library', maxPages: 1 });
  assert.equal(calls.length, 1);
  assert.equal(result.truncated, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.playlists.map(p => p.id))), [PL(1), PL(2)]);
  await assert.rejects(page([]).run({ type: 'library', maxPages: 0 }), /Invalid page limit/);
});

// --- Source list ---------------------------------------------------------------
test('extractPlaylistId accepts IDs and youtube.com URLs only', () => {
  assert.equal(extractPlaylistId(PL(1)).id, PL(1));
  assert.equal(extractPlaylistId(`https://www.youtube.com/playlist?list=${PL(2)}`).id, PL(2));
  assert.equal(extractPlaylistId(`https://www.youtube.com/watch?v=abcdefghijk&list=${PL(3)}`).id, PL(3));
  for (const bad of ['', 'WL', 'https://evil.example/playlist?list=' + PL(1), 'https://www.youtube.com/watch?v=abcdefghijk', 'not a url!', 'https://www.youtube.com/playlist?list=WL'])
    assert.equal(extractPlaylistId(bad).ok, false, bad);
});

test('export then import round-trips and import validates, dedupes and merges', () => {
  const sources = normalizeSources([{ id: PL(1), label: 'Cooking', addedAt: 5 }, PL(2), { id: PL(1), label: 'dup' }, { id: 'WL' }, null, 7]);
  assert.deepEqual(sources.map(s => s.id), [PL(1), PL(2)]);
  const json = exportSources(sources, 0);
  assert.deepEqual(JSON.parse(json).sources, [{ id: PL(1), label: 'Cooking' }, { id: PL(2), label: '' }]);
  const back = parseImport(json);
  assert.equal(back.ok, true);
  assert.deepEqual(back.sources.map(s => [s.id, s.label]), [[PL(1), 'Cooking'], [PL(2), '']]);
  const mixed = parseImport(JSON.stringify([PL(3), `https://www.youtube.com/playlist?list=${PL(4)}`, 'junk', { id: 'LL' }]));
  assert.deepEqual(mixed.sources.map(s => s.id), [PL(3), PL(4)]);
  assert.equal(mixed.skipped, 2);
  const merged = mergeSources([{ id: PL(1), label: 'Mine', addedAt: 1 }], back.sources, 9);
  assert.deepEqual(merged.map(s => [s.id, s.label]), [[PL(1), 'Mine'], [PL(2), '']]);
  assert.equal(parseImport('{nope').ok, false);
  assert.equal(parseImport(JSON.stringify({ format: 'something-else', sources: [] })).ok, false);
  assert.equal(parseImport(JSON.stringify({ hello: 1 })).ok, false);
});

test('picker rows merge library and manual sources, filter, and select all/none only touch visible rows', () => {
  const library = [{ id: PL(1), title: 'Cooking', kind: 'saved' }, { id: PL(2), title: 'Jazz', kind: 'own' }, { id: PL(3), title: 'Cooking tips', kind: 'saved' }];
  let sources = [{ id: PL(9), label: '', addedAt: 1 }];
  let rows = buildRows(library, sources, 'cook');
  assert.deepEqual(rows.map(r => r.id), [PL(1), PL(3)]);
  sources = setChosen(sources, rows, true, 5);
  assert.deepEqual(sources.map(s => s.id).sort(), [PL(1), PL(3), PL(9)].sort());
  const all = buildRows(library, sources, '');
  assert.deepEqual(all.map(r => [r.id, r.checked]).sort(), [[PL(1), true], [PL(2), false], [PL(3), true], [PL(9), true]]);
  assert.equal(all.find(r => r.id === PL(9)).kind, 'manual');
  sources = setChosen(sources, buildRows(library, sources, 'cook'), false);
  assert.deepEqual(sources.map(s => s.id), [PL(9)]);
});

// --- Feed + sync decisions -------------------------------------------------------
const feed = entries => '<feed>' + entries.map(([id, date, title]) => `<entry><yt:videoId>${id}</yt:videoId><title>${title}</title><published>${date}</published></entry>`).join('') + '</feed>';

test('feed parsing decodes entities and skips malformed entries; new-entry selection honours clock and record', () => {
  const entries = parseAtomEntries(feed([['aaaaaaaaaaa', '2026-01-02T00:00:00Z', 'Tom &amp; Jerry &#39;s'], ['bbbbbbbbbbb', 'bad-date', 'x']]) + '<entry><title>no id</title></entry>');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, "Tom & Jerry 's");
  const two = [{ videoId: 'a', publishedMs: 100 }, { videoId: 'b', publishedMs: 200 }, { videoId: 'c', publishedMs: 300 }];
  assert.deepEqual(selectNewEntries(two, 150, new Set(['c'])).map(e => e.videoId), ['b']);
  assert.equal(selectNewEntries(two, undefined, new Set()).length, 3);
});

// What YouTube serves at /feeds/videos.xml, with or without uploads in it.
const atom = (entries = '') => `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">\n <title>Playlist</title>\n${entries}</feed>\n`;
const upload = (id, ms) => ` <entry>\n  <yt:videoId>${id}</yt:videoId>\n  <title>${id}</title>\n  <published>${new Date(ms).toISOString()}</published>\n </entry>\n`;
const answering = (body, status = 200) => async url => { assert.equal(url, `https://www.youtube.com/feeds/videos.xml?playlist_id=${PL(1)}`); return new Response(body, { status }); };

test('a 200 answer that is not a feed is a failed read; a real feed with no entries is a read', async () => {
  assert.deepEqual((await fetchPlaylistEntries(PL(1), answering(atom(upload('aaaaaaaaaaa', 3000))))).map(entry => [entry.videoId, entry.publishedMs]), [['aaaaaaaaaaa', 3000]]);
  assert.deepEqual(await fetchPlaylistEntries(PL(1), answering(atom())), []);
  assert.deepEqual(await fetchPlaylistEntries(PL(1), answering('\uFEFF' + atom())), []);
  for (const [name, body] of [
    ['a consent page', '<!DOCTYPE html><html><body>Before you continue to YouTube</body></html>'],
    ['an empty body', ''],
    ['JSON', '{"error":"nope"}'],
    ['a page that mentions a feed', '<html><body><feed xmlns="http://www.w3.org/2005/Atom"></feed></body></html>'],
    ['another kind of XML', '<?xml version="1.0"?><rss version="2.0"><channel></channel></rss>'],
    ['a feed cut off part-way', atom(upload('aaaaaaaaaaa', 3000)).split('</feed>')[0]]
  ]) {
    assert.equal(isAtomFeed(body), false, name);
    await assert.rejects(fetchPlaylistEntries(PL(1), answering(body)), /did not return a feed/, name);
  }
  await assert.rejects(fetchPlaylistEntries(PL(1), answering(atom(), 404)), /HTTP 404/);
});

test('a page served in place of a feed does not move that playlist past uploads nobody saw', async () => {
  let body = '<html><body>Before you continue to YouTube</body></html>';
  const h = harness({ sources: [{ id: PL(1) }, { id: PL(2) }], stored: { [KEYS.lastSync]: 1000 }, wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, landing()] });
  h.deps.fetchEntries = id => id === PL(1) ? fetchPlaylistEntries(id, async () => new Response(body, { status: 200 })) : Promise.resolve([]);
  h.deps.now = () => 5000;
  const first = await h.sync.runSync();
  assert.deepEqual([first.added, first.errors], [0, 1]);
  assert.deepEqual(h.data[KEYS.behind], { [PL(1)]: 1000 });
  assert.ok(h.data[KEYS.log].some(entry => entry.level === 'error' && /did not return a feed/.test(entry.text)));
  // The feed is back. Its upload from before the failed sync is still found.
  body = atom(upload('aaaaaaaaaaa', 3000));
  const second = await h.sync.runSync();
  assert.deepEqual([second.added, second.errors], [1, 0]);
  assert.deepEqual(h.added, ['aaaaaaaaaaa']);
  assert.deepEqual(h.data[KEYS.behind], {});
});

function harness({ sources, stored = {}, feeds = {}, wl = [{ ok: true, ids: [], fingerprint: 'fp1' }], addResults = {}, afterIds } = {}) {
  const data = { [KEYS.sources]: sources, ...stored };
  const emitted = [];
  const wlReads = [...wl];
  const added = [];
  let closed = 0;
  const deps = {
    storage: { get: async keys => Object.fromEntries((typeof keys === 'string' ? [keys] : keys).map(k => [k, structuredClone(data[k])])), set: async u => Object.assign(data, structuredClone(u)) },
    fetchEntries: async id => { if (feeds[id] instanceof Error) throw feeds[id]; return feeds[id] || []; },
    ensureTab: async () => ({ tabId: 1, created: true }), closeTab: async () => { closed++; },
    readWatchLater: async () => { const next = wlReads.length > 1 ? wlReads.shift() : wlReads[0]; return typeof next === 'function' ? next(added) : next; },
    addVideo: async (_tab, id, expectedFingerprint) => { assert.equal(expectedFingerprint, 'fp1'); added.push(id); return addResults[id] || { ok: true, status: 200 }; },
    now: () => 1_000_000, pause: async () => {}, emit: m => emitted.push(m)
  };
  return { data, emitted, added, deps, feeds, addResults, wlReads, closed: () => closed, sync: createSync(deps) };
}
const E = (videoId, publishedMs) => ({ videoId, publishedMs, title: videoId });
const landing = (...ids) => added => ({ ok: true, ids: ids.length ? ids : added, fingerprint: 'fp1' });

test('sync adds new videos oldest-first, verifies, records them and advances the clock', async () => {
  const h = harness({ sources: [{ id: PL(1), label: 'A' }], stored: { [KEYS.lastSync]: 100 },
    feeds: { [PL(1)]: [E('new2', 300), E('old', 50), E('new1', 200)] }, wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, landing()] });
  await h.sync.runSync();
  assert.deepEqual(h.added, ['new1', 'new2']);
  assert.deepEqual(h.data[KEYS.added], ['new1', 'new2']);
  assert.equal(h.data[KEYS.lastSync], 1_000_000);
  assert.equal(h.data[KEYS.inProgress], false);
  assert.equal(h.data[KEYS.lastAddedAt], 1_000_000);
  assert.equal(h.closed(), 1);
});

test('sync skips videos already in Watch Later and failed adds keep the clock (retry next time)', async () => {
  const h = harness({ sources: [{ id: PL(1) }], feeds: { [PL(1)]: [E('here', 10), E('bad', 20), E('good', 30)] },
    wl: [{ ok: true, ids: ['here'], fingerprint: 'fp1' }, landing()], addResults: { bad: { ok: false, status: 400, error: 'nope' } } });
  await h.sync.runSync();
  assert.deepEqual(h.added, ['bad', 'good']);
  assert.deepEqual(h.data[KEYS.added].sort(), ['good', 'here']);
  assert.equal(h.data[KEYS.lastSync], undefined);
});

test('verification shortfall un-records videos that never landed', async () => {
  const h = harness({ sources: [{ id: PL(1) }], feeds: { [PL(1)]: [E('v1', 10), E('v2', 20)] },
    wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, { ok: true, ids: ['v1'], fingerprint: 'fp1' }] });
  await h.sync.runSync();
  assert.deepEqual(h.data[KEYS.added], ['v1']);
  assert.equal(h.data[KEYS.lastSync], undefined);
  assert.equal(h.data[KEYS.lastAddedAt], 1_000_000);
});

test('a different signed-in account resets the added record', async () => {
  const h = harness({ sources: [{ id: PL(1) }], stored: { [KEYS.added]: ['old1'], [KEYS.fingerprint]: 'other' },
    feeds: { [PL(1)]: [E('old1', 10), E('n', 20)] }, wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, landing()] });
  await h.sync.runSync();
  assert.deepEqual(h.data[KEYS.added], ['old1', 'n']);
  assert.equal(h.data[KEYS.fingerprint], 'fp1');
});

test('unavailable or changed post-add verification is incomplete and does not replay recorded additions', async () => {
  for (const after of [{ ok: false, error: 'HTTP 503' }, { ok: true, ids: ['new'], fingerprint: 'other' }]) {
    const h = harness({ sources: [{ id: PL(1) }], feeds: { [PL(1)]: [E('new', 10)] },
      stored: { [KEYS.lastSync]: 5 }, wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, after] });
    const result = await h.sync.runSync();
    assert.equal(result.added, 0);
    assert.equal(result.errors, 1);
    assert.equal(h.data[KEYS.lastSync], 5);
    assert.deepEqual(h.data[KEYS.added], ['new']);
  }
});

test('unreadable Watch Later fails closed before any addition', async () => {
  const h = harness({ sources: [{ id: PL(1) }], feeds: { [PL(1)]: [E('new', 10)] },
    wl: [{ ok: false, error: 'HTTP 503', ids: [] }] });
  assert.equal((await h.sync.runSync()).aborted, true);
  assert.deepEqual(h.added, []);
  assert.equal(h.data[KEYS.lastSync], undefined);
});

test('page-side adds reject missing or switched accounts before POST', async () => {
  let posts = 0;
  const sandbox = {
    window: { ytcfg: { get: () => true } }, document: { cookie: 'not-exposed' },
    YTInnertube: {
      getSapisid: () => 'not-exposed', requireContext: () => ({}), accountIdentity: () => ({}),
      accountFingerprint: async () => 'account-b',
      fetchWithBackoff: async () => { posts++; throw new Error('must not reach network'); }
    }
  };
  vm.createContext(sandbox);
  const add = vm.runInContext(`(${addVideoInPage.toString()})`, sandbox);
  for (const fingerprint of [undefined, 'account-a']) {
    const result = await add('abcdefghijk', fingerprint);
    assert.equal(result.status, 403);
    assert.match(result.error, /account changed/);
  }
  assert.equal(posts, 0);
});

// The add as it runs in the page, on the real helper, with a clock the test turns by hand.
function addPage(answers) {
  const timers = [], posts = [];
  const config = { INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.x' } }, SESSION_INDEX: 0, DATASYNC_ID: 'acct', LOGGED_IN: true };
  const sandbox = { location: { origin: 'https://www.youtube.com' }, window: { ytcfg: { get: k => config[k] } }, document: { cookie: 'SAPISID=secret' },
    crypto: webcrypto, TextEncoder, URL, AbortController, clearTimeout: () => {},
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    fetch: (url, init) => {
      posts.push({ body: JSON.parse(init.body), signal: init.signal });
      const next = answers.shift();
      if (next === 'silence') return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))));
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve({ ok: next.status === 200, status: next.status, headers: { get: () => null }, json: async () => next.body ?? {} });
    } };
  vm.createContext(sandbox);
  vm.runInContext(INNERTUBE, sandbox);
  const add = vm.runInContext(`(${addVideoInPage.toString()})`, sandbox);
  const fingerprint = vm.runInContext('YTInnertube.accountFingerprint(name => window.ytcfg.get(name))', sandbox);
  // Lets the page run until it has got as far as the test expects (or two seconds have passed).
  const until = async reached => { for (let turn = 0; turn < 400 && !reached(); turn++) await new Promise(resolve => setTimeout(resolve, 5)); };
  return { add: async id => add(id, await fingerprint), posts, timers, until };
}

test('an add gets 25 seconds per attempt; one that gets no answer is unknown and is not sent again', async () => {
  // Results come from the page's own realm; compare them as plain data.
  const plain = value => JSON.parse(JSON.stringify(value));
  const quiet = addPage(['silence']);
  let answer = null;
  quiet.add('abcdefghijk').then(result => { answer = result; });
  await quiet.until(() => quiet.posts.length);
  assert.equal(quiet.posts.length, 1);
  assert.deepEqual(quiet.timers.map(timer => timer.ms), [25000]);
  assert.equal(answer, null);
  quiet.timers[0].fn();
  await quiet.until(() => answer);
  assert.deepEqual(plain(answer), { ok: false, status: 0, unknown: true, error: 'no answer from YouTube in 25 seconds' });
  assert.equal(quiet.posts.length, 1);
  // A connection that breaks off is as unknown as one that stays silent.
  const broken = addPage([new TypeError('Failed to fetch')]);
  assert.deepEqual(plain(await broken.add('abcdefghijk')), { ok: false, status: 0, unknown: true, error: 'Failed to fetch' });
  assert.equal(broken.posts.length, 1);
  // A 429 was not processed, so it is waited out; the attempt after it has its own 25 seconds.
  const limited = addPage([{ status: 429 }, 'silence']);
  answer = null;
  limited.add('abcdefghijk').then(result => { answer = result; });
  await limited.until(() => limited.timers.length === 2);
  assert.deepEqual(limited.timers.map(timer => timer.ms), [25000, 1000]);
  limited.timers[1].fn();
  await limited.until(() => limited.posts.length === 2);
  assert.deepEqual([limited.posts.length, limited.timers.map(timer => timer.ms), answer], [2, [25000, 1000, 25000], null]);
  limited.timers[2].fn();
  await limited.until(() => answer);
  assert.equal(answer.unknown, true);
  assert.equal(limited.posts.length, 2);
  // An answer, good or bad, is a known outcome.
  const fine = addPage([{ status: 200, body: { status: 'STATUS_SUCCEEDED' } }]);
  assert.deepEqual(plain(await fine.add('abcdefghijk')), { ok: true, status: 200 });
  assert.ok(fine.posts[0].signal, 'the request can be timed out');
  const refused = addPage([{ status: 400, body: { error: { message: 'nope' } } }]);
  assert.deepEqual(plain(await refused.add('abcdefghijk')), { ok: false, status: 400, error: 'nope' });
});

const NO_ANSWER = { ok: false, status: 0, unknown: true, error: 'no answer from YouTube in 25 seconds' };
test('an add with no answer that did land is recorded from the verifying read, without another request', async () => {
  const h = harness({ sources: [{ id: PL(1) }], feeds: { [PL(1)]: [E('slow', 10), E('fine', 20)] },
    wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, landing('slow', 'fine')], addResults: { slow: NO_ANSWER } });
  const result = await h.sync.runSync();
  assert.deepEqual(h.added, ['slow', 'fine']);
  assert.deepEqual([result.added, result.errors, result.aborted], [2, 0, false]);
  assert.deepEqual(h.data[KEYS.added], ['fine', 'slow']);
  assert.equal(h.data[KEYS.lastSync], 1_000_000);
  assert.ok(h.data[KEYS.log].some(entry => entry.level === 'warn' && /No answer adding "slow".*Checking Watch Later/.test(entry.text)));
  assert.ok(h.data[KEYS.log].some(entry => entry.level === 'success' && entry.text === 'Added: "slow" (found in Watch Later)'));
  // The next run has nothing to do: the video is not sent again, even after the user removes it.
  h.wlReads.splice(0, h.wlReads.length, { ok: true, ids: [], fingerprint: 'fp1' });
  await h.sync.runSync();
  assert.deepEqual(h.added, ['slow', 'fine']);
});

test('an add with no answer that did not land is read for even when it was the only add, and is retried next run only', async () => {
  const h = harness({ sources: [{ id: PL(1) }], stored: { [KEYS.lastSync]: 5 }, feeds: { [PL(1)]: [E('slow', 10)] },
    wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, { ok: true, ids: [], fingerprint: 'fp1' }], addResults: { slow: NO_ANSWER } });
  let reads = 0;
  const read = h.deps.readWatchLater;
  h.deps.readWatchLater = async tab => { reads++; return read(tab); };
  const result = await h.sync.runSync();
  assert.equal(reads, 2, 'Watch Later is read again although no add was confirmed');
  assert.deepEqual(h.added, ['slow'], 'sent once in this run');
  assert.deepEqual([result.added, result.errors], [0, 1]);
  assert.deepEqual(h.data[KEYS.added] ?? [], []);
  assert.equal(h.data[KEYS.lastSync], 5, 'the clock stays, so the video is still in the window');
  assert.ok(h.data[KEYS.log].some(entry => entry.level === 'error' && /1 add\(s\) got no answer and are not in Watch Later/.test(entry.text)));
  assert.ok(!h.data[KEYS.log].some(entry => /Verified all 0/.test(entry.text)));
  // Next run: it answers this time.
  delete h.addResults.slow;
  h.wlReads.splice(0, h.wlReads.length, { ok: true, ids: [], fingerprint: 'fp1' }, landing('slow'));
  const next = await h.sync.runSync();
  assert.deepEqual(h.added, ['slow', 'slow']);
  assert.deepEqual([next.added, next.errors, h.data[KEYS.added], h.data[KEYS.lastSync]], [1, 0, ['slow'], 1_000_000]);
});

test('an add with no answer is never recorded on an unreadable Watch Later; the next read settles it', async () => {
  const h = harness({ sources: [{ id: PL(1) }], stored: { [KEYS.lastSync]: 5 }, feeds: { [PL(1)]: [E('slow', 10)] },
    wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, { ok: false, ids: [], error: 'HTTP 503' }], addResults: { slow: NO_ANSWER } });
  const result = await h.sync.runSync();
  assert.deepEqual([result.added, result.errors], [0, 1]);
  assert.deepEqual(h.data[KEYS.added] ?? [], []);
  assert.equal(h.data[KEYS.lastSync], 5);
  assert.ok(h.data[KEYS.log].some(entry => /Could not verify the additions \(HTTP 503\).*1 add\(s\) that got no answer are not recorded/.test(entry.text)));
  // It had landed after all. The next run finds it there and records it without sending anything.
  h.wlReads.splice(0, h.wlReads.length, { ok: true, ids: ['slow'], fingerprint: 'fp1' });
  const next = await h.sync.runSync();
  assert.deepEqual(h.added, ['slow']);
  assert.deepEqual([next.added, next.errors, h.data[KEYS.added], h.data[KEYS.lastSync]], [0, 0, ['slow'], 1_000_000]);
});

test('a call into the page that breaks off mid-add is settled the same way', async () => {
  const h = harness({ sources: [{ id: PL(1) }], feeds: { [PL(1)]: [E('cut', 10), E('lost', 20)] }, wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, landing('cut')] });
  h.deps.addVideo = async (_tab, id) => { h.added.push(id); throw new Error('The tab was closed.'); };
  const result = await h.sync.runSync();
  assert.deepEqual(h.added, ['cut', 'lost']);
  assert.deepEqual([result.added, result.errors], [1, 1]);
  assert.deepEqual(h.data[KEYS.added], ['cut']);
  assert.equal(h.data[KEYS.lastSync], undefined);
});

test('auth error stops the run without advancing the clock; sign-in failure adds nothing', async () => {
  const h = harness({ sources: [{ id: PL(1) }], feeds: { [PL(1)]: [E('a', 10), E('b', 20)] }, addResults: { a: { ok: false, status: 403, error: 'x' } } });
  await h.sync.runSync();
  assert.deepEqual(h.added, ['a']);
  assert.equal(h.data[KEYS.lastSync], undefined);
  const out = harness({ sources: [{ id: PL(1) }], feeds: { [PL(1)]: [E('a', 10)] }, wl: [{ ok: false, ids: [], error: 'Not signed in to YouTube.' }] });
  await out.sync.runSync();
  assert.deepEqual(out.added, []);
  assert.equal(out.data[KEYS.inProgress], false);
});

test('no sources, feed failures, a concurrent run and a thrown error all leave the state clean', async () => {
  const none = harness({ sources: [] });
  assert.equal((await none.sync.runSync()).needsSources, true);
  assert.equal(none.data[KEYS.inProgress], false);
  const failed = harness({ sources: [{ id: PL(1) }], feeds: { [PL(1)]: new Error('HTTP 404') } });
  assert.equal((await failed.sync.runSync()).errors, 1);
  assert.equal(failed.data[KEYS.lastSync], undefined);
  assert.ok(failed.data[KEYS.log].some(l => l.level === 'error'));
  const busy = harness({ sources: [{ id: PL(1) }], stored: { [KEYS.inProgress]: true } });
  assert.equal((await busy.sync.runSync()).started, false);
  const broken = harness({ sources: [{ id: PL(1) }], feeds: { [PL(1)]: [E('a', 1)] } });
  broken.deps.ensureTab = async () => { throw new Error('no tab'); };
  const result = await createSync(broken.deps).runSync();
  assert.equal(result.error, 'no tab');
  assert.equal(broken.data[KEYS.inProgress], false);
});

test('simultaneous sync requests cannot both pass the asynchronous storage check', async () => {
  const h = harness({ sources: [] });
  const results = await Promise.all([h.sync.runSync(), h.sync.runSync()]);
  assert.equal(results.filter(result => result.started).length, 1);
  assert.equal(results.filter(result => result.started === false).length, 1);
  assert.equal(h.data[KEYS.inProgress], false);
});

test('a failed feed keeps its own retry window while the other playlists move on', async () => {
  const h = harness({ sources: [{ id: PL(1) }, { id: PL(2) }], stored: { [KEYS.lastSync]: 5 },
    feeds: { [PL(1)]: new Error('HTTP 503'), [PL(2)]: [E('new', 10)] },
    wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, landing()] });
  const result = await h.sync.runSync();
  assert.equal(result.added, 1);
  assert.equal(result.errors, 1);
  // The playlist that answered is done; the one that did not still stands at 5.
  assert.equal(h.data[KEYS.lastSync], 1_000_000);
  assert.deepEqual(h.data[KEYS.behind], { [PL(1)]: 5 });
  assert.match(h.data[KEYS.log].at(-1).text, /1 playlist feed\(s\) could not be read/);
  assert.equal(h.data[KEYS.log].at(-1).level, 'warn');
  // It comes back with one upload from before its own clock and one from the gap
  // that the shared clock has already passed. Only the gap is added, and nothing twice.
  h.feeds[PL(1)] = [E('before', 3), E('gap', 7)];
  const recovered = await h.sync.runSync();
  assert.deepEqual([recovered.added, recovered.errors], [1, 0]);
  assert.deepEqual(h.added, ['new', 'gap']);
  assert.deepEqual(h.data[KEYS.behind], {});
});

test('a feed that never answers again does not freeze the clock, and keeps its place', async () => {
  let clock = 1000;
  const h = harness({ sources: [{ id: PL(1) }, { id: PL(2) }], stored: { [KEYS.lastSync]: 5 }, feeds: { [PL(1)]: new Error('HTTP 404'), [PL(2)]: [] },
    wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, landing()] });
  h.deps.now = () => (clock += 1000);
  const clocks = [];
  for (let run = 0; run < 3; run++) { assert.equal((await h.sync.runSync()).errors, 1); clocks.push(h.data[KEYS.lastSync]); }
  assert.ok(clocks[0] > 5 && clocks[1] > clocks[0] && clocks[2] > clocks[1], `clock moved on every sync: ${clocks}`);
  assert.deepEqual(h.data[KEYS.behind], { [PL(1)]: 5 });
  // Uploads to the live playlist after each sync are still found: nothing is stuck behind the dead one.
  h.feeds[PL(2)] = [E('old', 4), E('fresh', clocks[2] + 1)];
  assert.equal((await h.sync.runSync()).added, 1);
  assert.deepEqual(h.added, ['fresh']);
});

test('with no feed readable nothing moves: not the clock, not any playlist\'s place', async () => {
  const stored = { [KEYS.lastSync]: 50, [KEYS.behind]: { [PL(1)]: 5 } };
  const h = harness({ sources: [{ id: PL(1) }, { id: PL(2) }], stored, feeds: { [PL(1)]: new Error('offline'), [PL(2)]: new Error('offline') } });
  const result = await h.sync.runSync();
  assert.deepEqual([result.added, result.errors], [0, 2]);
  assert.equal(h.data[KEYS.lastSync], 50);
  assert.deepEqual(h.data[KEYS.behind], { [PL(1)]: 5 });
  assert.equal(h.data[KEYS.inProgress], false);
  assert.equal(h.closed(), 0, 'no tab is opened when there is nothing to add');
});

test('a run that keeps the clock also keeps every playlist\'s place', async () => {
  // PL(1) was behind and answers now, but an add fails: its uploads were not all dealt with.
  const stored = { [KEYS.lastSync]: 50, [KEYS.behind]: { [PL(1)]: 5 } };
  const h = harness({ sources: [{ id: PL(1) }, { id: PL(2) }, { id: PL(3) }], stored,
    feeds: { [PL(1)]: [E('gap', 7)], [PL(2)]: [E('new', 60)], [PL(3)]: new Error('HTTP 503') },
    addResults: { gap: { ok: false, status: 500, error: 'backend' } }, wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, landing()] });
  const result = await h.sync.runSync();
  assert.deepEqual([result.added, result.errors], [1, 2]);
  assert.equal(h.data[KEYS.lastSync], 50);
  assert.deepEqual(h.data[KEYS.behind], { [PL(1)]: 5 });
  // Next time the failed add is retried and the recorded one is not repeated.
  delete h.addResults.gap; h.feeds[PL(3)] = [];
  h.wlReads.splice(0, Infinity, { ok: true, ids: ['new'], fingerprint: 'fp1' }, landing('new', 'gap'));
  const retry = await h.sync.runSync();
  assert.deepEqual([retry.added, retry.errors], [1, 0]);
  assert.deepEqual(h.added, ['gap', 'new', 'gap']);
  assert.equal(h.data[KEYS.lastSync], 1_000_000);
  assert.deepEqual(h.data[KEYS.behind], {});
});

test('a playlist is never ahead of the shared clock, shared videos use the earlier place, and removed playlists are forgotten', async () => {
  // The clock was set back by hand to 2, behind the place PL(1) had kept.
  const back = harness({ sources: [{ id: PL(1) }], stored: { [KEYS.lastSync]: 2, [KEYS.behind]: { [PL(1)]: 5 } }, feeds: { [PL(1)]: [E('three', 3)] },
    wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, landing()] });
  assert.equal((await back.sync.runSync()).added, 1);
  // The same video is in a playlist that is up to date and in one that is behind.
  const shared = harness({ sources: [{ id: PL(1) }, { id: PL(2) }], stored: { [KEYS.lastSync]: 50, [KEYS.behind]: { [PL(2)]: 5, [PL(9)]: 1 } },
    feeds: { [PL(1)]: [E('both', 7), E('early', 8)], [PL(2)]: [E('both', 7)] }, wl: [{ ok: true, ids: [], fingerprint: 'fp1' }, landing()] });
  assert.equal((await shared.sync.runSync()).added, 1);
  assert.deepEqual(shared.added, ['both']);
  // PL(9) is no longer a source: its place goes when the clock moves.
  assert.deepEqual(shared.data[KEYS.behind], {});
});

// --- Reading all of Watch Later (the real page-side reader against synthetic InnerTube pages) ---
const VID = n => `v${String(n).padStart(10, '0')}`;
const wlRow = id => ({ playlistVideoRenderer: { setVideoId: `set-${id}`, videoId: id, title: { runs: [{ text: id }] }, lengthSeconds: '90', isPlayable: true } });
const wlFirst = rows => ({ contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { content: { playlistVideoListRenderer: {
  playlistId: 'WL', targetId: 'WL', isEditable: true, canReorder: true, contents: rows } } } }] } } });
const wlNext = rows => ({ onResponseReceivedActions: [{ appendContinuationItemsAction: { targetId: 'WL', continuationItems: rows } }] });
// A Watch Later of `ids`, served 100 per page like YouTube. `fail(body)` makes a request fail.
// The reader's waits between retries run at once; its per-attempt time limit never fires.
// While `ids` is empty, `emptyState()` supplies the page YouTube shows instead of a list.
function watchLaterPage(ids, fail = () => false, emptyState = null) {
  const requests = [];
  const config = { INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.x' }, user: { onBehalfOfUser: 'ch' } },
    SESSION_INDEX: 0, DATASYNC_ID: 'acct', LOGGED_IN: true };
  const sandbox = { location: { origin: 'https://www.youtube.com' }, window: { ytcfg: { get: k => config[k] } },
    document: { cookie: 'SAPISID=secret' }, crypto: webcrypto, TextEncoder, URL, AbortController,
    setTimeout: (fn, ms) => ms < 20000 ? setTimeout(fn, 0) : 0, clearTimeout,
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      // The reader asks the save picker whether an empty playlist is editable. Sync does not care.
      if (url.includes('get_add_to_playlist')) return { ok: true, status: 200, json: async () => ({ contents: [] }) };
      requests.push(body.continuation ?? body.browseId);
      if (fail(body)) throw new Error('network');
      if (!ids.length && emptyState) return { ok: true, status: 200, json: async () => emptyState() };
      const page = body.continuation ? Number(body.continuation.slice(4)) : 0;
      const rows = ids.slice(page * 100, page * 100 + 100).map(wlRow);
      if (ids.length > (page + 1) * 100) rows.push(token(`page${page + 1}`));
      return { ok: true, status: 200, json: async () => page ? wlNext(rows) : wlFirst(rows) };
    } };
  vm.createContext(sandbox);
  vm.runInContext(INNERTUBE, sandbox);
  const command = vm.runInContext(`(${youtubeCommand.toString()})`, sandbox);
  return { config, requests, command, read: () => readWatchLater(command) };
}
const many = count => Array.from({ length: count }, (_, n) => VID(n));

test('Watch Later is read to its last page, not just the first hundred', async () => {
  const page = watchLaterPage(many(250));
  const read = await page.read();
  assert.equal(read.ok, true);
  assert.deepEqual(read.ids, many(250));
  assert.match(read.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(page.requests, ['VLWL', 'page1', 'page2']);
  const short = await watchLaterPage(many(3)).read();
  assert.deepEqual([short.ok, short.ids.length], [true, 3]);
});

test('a Watch Later read that cannot reach the end is no answer, never a partial list', async () => {
  const page = watchLaterPage(many(250), body => body.continuation === 'page2');
  const read = await page.read();
  assert.equal(read.ok, false);
  assert.deepEqual(read.ids, []);
  assert.match(read.error, /could not be read to the end/);
  // The failing page was retried in place before giving up.
  assert.deepEqual(page.requests, ['VLWL', 'page1', 'page2', 'page2', 'page2']);
  const signedOut = watchLaterPage(many(3)); signedOut.config.LOGGED_IN = false;
  const refused = await signedOut.read();
  assert.deepEqual([refused.ok, refused.ids], [false, []]);
  assert.match(refused.error, /Sign in/);
  assert.deepEqual(signedOut.requests, []);
  // Chrome passes on only what the page function returns; had it thrown, this would be "No result from page."
  const delivered = await readWatchLater(async command => { try { return (await signedOut.command(command)) ?? null; } catch { return null; } });
  assert.match(delivered.error, /Sign in to YouTube/);
  assert.deepEqual(await readWatchLater(async () => undefined), { ok: false, ids: [], error: 'No result from page.' });
  assert.deepEqual(await readWatchLater(async () => ({ ok: false, error: 'nope' })), { ok: false, ids: [], error: 'nope' });
  assert.deepEqual(await readWatchLater(async command => { assert.deepEqual(command, { type: 'read', playlistId: 'WL' }); return { ok: true, complete: true, fingerprint: 'fp', items: [{ videoId: 'a' }, { videoId: null }, { videoId: 'a' }] }; }),
    { ok: true, ids: ['a'], fingerprint: 'fp' });
});

// A sync whose Watch Later reads and additions go through the reader above, against one shared list.
const NEW = 'newvideo001'; // the reader only accepts real 11-character video IDs
function liveHarness({ watchLater, feed, fail = () => false, stored = {}, emptyState = null }) {
  const page = watchLaterPage(watchLater, body => fail(body, page), emptyState);
  const h = harness({ sources: [{ id: PL(1) }], stored: { [KEYS.lastSync]: 5, ...stored }, feeds: { [PL(1)]: feed } });
  h.deps.readWatchLater = () => page.read();
  h.deps.addVideo = async (_tab, id) => { h.added.push(id); watchLater.push(id); return { ok: true, status: 200 }; };
  return { ...h, page, sync: createSync(h.deps) };
}

test('a video added behind a long Watch Later is verified, recorded once and never added again', async () => {
  const watchLater = many(150);
  const h = liveHarness({ watchLater, feed: [E(NEW, 10), E(VID(120), 11)] });
  const first = await h.sync.runSync();
  // VID(120) already sits on the second page: it is recognised, not added a second time.
  assert.deepEqual([first.added, first.errors], [1, 0]);
  assert.deepEqual(h.added, [NEW]);
  assert.ok(h.data[KEYS.log].some(entry => /Verified all 1 in Watch Later/.test(entry.text)));
  assert.deepEqual(h.data[KEYS.added], [VID(120), NEW]);
  assert.equal(h.data[KEYS.lastSync], 1_000_000);
  // The user watches it and removes it. The next sync leaves Watch Later alone.
  watchLater.splice(watchLater.indexOf(NEW), 1);
  h.data[KEYS.lastSync] = 5;
  const second = await h.sync.runSync();
  assert.deepEqual([second.added, second.errors], [0, 0]);
  assert.deepEqual(h.added, [NEW]);
});

test('a later Watch Later page failing before the additions stops the sync with nothing added and the clock kept', async () => {
  const h = liveHarness({ watchLater: many(250), feed: [E(NEW, 10), E(VID(240), 11)], fail: body => body.continuation === 'page2' });
  const result = await h.sync.runSync();
  assert.equal(result.aborted, true);
  assert.deepEqual(h.added, []);
  assert.equal(h.data[KEYS.lastSync], 5);
  assert.equal(h.data[KEYS.added], undefined);
  assert.ok(h.data[KEYS.log].some(entry => entry.level === 'error' && /Could not verify Watch Later/.test(entry.text) && /read to the end/.test(entry.text)));
});

test('a later Watch Later page failing after the additions keeps the clock and the record, so nothing is replayed', async () => {
  let reads = 0;
  // The first read succeeds; from the second read on, page 2 fails.
  const h = liveHarness({ watchLater: many(250), feed: [E(NEW, 10)], fail: body => { if (body.browseId) reads++; return reads >= 2 && body.continuation === 'page2'; } });
  const result = await h.sync.runSync();
  assert.deepEqual([result.added, result.errors, result.aborted], [0, 1, false]);
  assert.deepEqual(h.added, [NEW]);
  assert.equal(h.data[KEYS.lastSync], 5, 'the clock does not pass a video that could not be verified');
  assert.deepEqual(h.data[KEYS.added], [NEW], 'the addition stays on record');
  assert.ok(h.data[KEYS.log].some(entry => /Could not verify the additions/.test(entry.text)));
  // The user removes the video; a later sync, with reads working again, does not put it back.
  h.page.requests.length = 0; reads = -10;
  const again = await h.sync.runSync();
  assert.deepEqual([again.added, again.errors], [0, 0]);
  assert.deepEqual(h.added, [NEW]);
});

// --- An empty Watch Later -------------------------------------------------------------------
// The page YouTube sends for a playlist with nothing in it: a message where the list would be.
const emptyWatchLater = (message, { header = {}, rows, extra = {} } = {}) => ({
  responseContext: { mainAppWebResponseContext: { loggedOut: false } },
  header: { pageHeaderRenderer: { content: { pageHeaderViewModel: {} } }, ...header },
  microformat: { microformatDataRenderer: { urlCanonical: 'https://www.youtube.com/playlist?list=WL' } },
  contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { sectionListRenderer: { contents: [{ itemSectionRenderer: {
    contents: rows || [{ messageRenderer: { text: { simpleText: message } } }] } }] } } } }] } },
  ...extra
});
const ENGLISH = 'No videos in this playlist yet', SPANISH = 'Aún no hay vídeos en esta playlist';
const emptyRead = state => { const page = watchLaterPage([], () => false, state); return { page, read: page.read() }; };

test('an empty Watch Later reads as empty in English and in any other wording, with the account still identified', async () => {
  const english = watchLaterPage([], () => false, () => emptyWatchLater(ENGLISH));
  const strict = await english.command({ type: 'read', playlistId: 'WL' });
  assert.deepEqual([strict.complete, strict.noVideos, strict.items.length], [true, false, 0]);
  const known = await english.read();
  assert.deepEqual([known.ok, known.ids], [true, []]);
  assert.match(known.fingerprint, /^[a-f0-9]{64}$/);

  // The reader itself stays strict about wording it does not know: the playlist tools must not edit on it.
  const spanish = watchLaterPage([], () => false, () => emptyWatchLater(SPANISH));
  const unknown = await spanish.command({ type: 'read', playlistId: 'WL' });
  assert.deepEqual([unknown.ok, unknown.complete, unknown.editable, unknown.noVideos], [true, false, false, true]);
  assert.match(unknown.warnings[0], /structure is unrecognized/);
  // Sync only asks what Watch Later holds, and the answer is "nothing", for the same account.
  assert.deepEqual(await spanish.read(), { ok: true, ids: [], fingerprint: known.fingerprint });
  // Wording for Watch Later that is not a plain message row is fine too, as long as nothing hints at videos.
  const promo = await emptyRead(() => emptyWatchLater('', { rows: [{ backgroundPromoRenderer: { title: { simpleText: 'Guarda vídeos para verlos más tarde' } } }] })).read;
  assert.deepEqual([promo.ok, promo.ids], [true, []]);
  const noCount = await emptyRead(() => emptyWatchLater(SPANISH, { header: { playlistHeaderRenderer: { playlistId: 'WL', stats: [{ simpleText: 'Sin vídeos' }, { simpleText: 'Actualizado el 3 dic 2026' }] } } })).read;
  assert.deepEqual([noCount.ok, noCount.ids], [true, []]);
  // An empty list of continuations is the end, not more to load.
  const ended = await emptyRead(() => { const page = emptyWatchLater(SPANISH); page.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.continuations = []; return page; }).read;
  assert.deepEqual([ended.ok, ended.ids], [true, []]);
});

test('an unrecognized Watch Later page that hints at videos is refused, never read as empty', async () => {
  const refused = async (name, state) => {
    const { page, read } = emptyRead(state);
    const result = await read;
    assert.deepEqual([result.ok, result.ids], [false, []], name);
    assert.match(result.error, /could not be read to the end/, name);
    assert.equal((await page.command({ type: 'read', playlistId: 'WL' })).noVideos, false, name);
  };
  // A list format this reader does not know, with a video in it.
  await refused('a videoId in the body', () => emptyWatchLater(SPANISH, { rows: [{ futureVideoRowViewModel: { onTap: { watchEndpoint: { videoId: VID(1) } } } }] }));
  await refused('a videoId beside the message', () => emptyWatchLater(SPANISH, { rows: [{ messageRenderer: { text: { simpleText: SPANISH } } }, { futureShelf: { items: [{ videoId: VID(2) }] } }] }));
  await refused('a play button pointing at a video', () => emptyWatchLater(SPANISH, { header: { playlistHeaderRenderer: { playlistId: 'WL', playButton: { buttonRenderer: { navigationEndpoint: { watchEndpoint: { videoId: VID(3) } } } } } } }));
  // No list, but the page says the playlist has videos.
  await refused('a positive count in another language', () => emptyWatchLater(SPANISH, { header: { playlistHeaderRenderer: { playlistId: 'WL', stats: [{ runs: [{ text: '3' }, { text: ' vídeos' }] }] } } }));
  await refused('a positive count in the count field', () => emptyWatchLater(SPANISH, { header: { playlistHeaderRenderer: { playlistId: 'WL', numVideosText: { simpleText: '12 vídeos' } } } }));
  await refused('a positive English count in the modern header', () => emptyWatchLater(SPANISH, { header: { pageHeaderRenderer: { content: { pageHeaderViewModel: {
    metadata: { contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: '3 videos' } }] }] } } } } } } }));
  await refused('a positive count in the sidebar', () => emptyWatchLater(SPANISH, { extra: { sidebar: { playlistSidebarRenderer: { items: [{ playlistSidebarPrimaryInfoRenderer: { stats: [{ simpleText: '7 vídeos' }] } }] } } } }));
  // More to load.
  await refused('a continuation row', () => emptyWatchLater(SPANISH, { rows: [{ messageRenderer: { text: { simpleText: SPANISH } } }, token('more')] }));
  await refused('a legacy continuation', () => { const page = emptyWatchLater(SPANISH); page.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.continuations = [{ nextContinuationData: { continuation: 'more' } }]; return page; });
  await refused('a continuation of a kind not seen before', () => { const page = emptyWatchLater(SPANISH); page.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.continuations = [{ futureContinuation: { next: 'more' } }]; return page; });
  // Not a playlist page at all.
  await refused('no body', () => ({ responseContext: {}, alerts: [{ alertRenderer: { type: 'INFO', text: { simpleText: 'x' } } }] }));
  await refused('a signed-out response', () => emptyWatchLater(SPANISH, { extra: { responseContext: { mainAppWebResponseContext: { loggedOut: true } } } }));
  // An error notice or another playlist's page fails the read, as for every other read.
  const failed = await emptyRead(() => emptyWatchLater(SPANISH, { extra: { alerts: [{ alertRenderer: { type: 'ERROR', text: { simpleText: 'La playlist no existe.' } } }] } })).read;
  assert.deepEqual([failed.ok, failed.ids], [false, []]);
  assert.match(failed.error, /reported a playlist error/);
  const other = emptyWatchLater(SPANISH); other.microformat.microformatDataRenderer.urlCanonical = 'https://www.youtube.com/playlist?list=PLabcdefghij1';
  const wrong = await emptyRead(() => other).read;
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /different playlist/);
});

test('a first sync fills an empty Watch Later whatever its wording, then verifies against the real list', async () => {
  const watchLater = [];
  const h = liveHarness({ watchLater, feed: [E(NEW, 10)], emptyState: () => emptyWatchLater(SPANISH), stored: { [KEYS.lastSync]: undefined } });
  const result = await h.sync.runSync();
  assert.deepEqual([result.added, result.errors, result.aborted], [1, 0, false]);
  assert.deepEqual(watchLater, [NEW]);
  assert.ok(h.data[KEYS.log].some(entry => /Verified all 1 in Watch Later/.test(entry.text)));
  assert.deepEqual(h.data[KEYS.added], [NEW]);
  assert.equal(h.data[KEYS.lastSync], 1_000_000);
  assert.match(h.data[KEYS.fingerprint], /^[a-f0-9]{64}$/);
  // The user empties Watch Later again: the video stays on record and is not put back.
  watchLater.length = 0; h.data[KEYS.lastSync] = 5;
  const again = await h.sync.runSync();
  assert.deepEqual([again.added, again.errors], [0, 0]);
  assert.deepEqual(watchLater, []);
});

test('the account check still runs on an empty Watch Later', async () => {
  // The record belongs to another account: it is reset, and the video goes to the one signed in now.
  const watchLater = [];
  const h = liveHarness({ watchLater, feed: [E(NEW, 10)], emptyState: () => emptyWatchLater(SPANISH), stored: { [KEYS.fingerprint]: 'another-account', [KEYS.added]: [NEW] } });
  const result = await h.sync.runSync();
  assert.deepEqual([result.added, result.errors], [1, 0]);
  assert.ok(h.data[KEYS.log].some(entry => /different YouTube account/.test(entry.text)));
  assert.notEqual(h.data[KEYS.fingerprint], 'another-account');
  // An account that changes while the page is being read invalidates the read, empty or not.
  const switching = watchLaterPage([], () => false, () => { switching.config.DATASYNC_ID = 'someone-else'; return emptyWatchLater(SPANISH); });
  const read = await switching.read();
  assert.deepEqual([read.ok, read.ids], [false, []]);
  assert.match(read.error, /account changed/);
});

test('log is capped at 50 entries', async () => {
  const h = harness({ sources: [] });
  for (let i = 0; i < 60; i++) await h.sync.appendLog(`line ${i}`);
  assert.equal(h.data[KEYS.log].length, 50);
  assert.equal(h.data[KEYS.log].at(-1).text, 'line 59');
});

test('feedLooksTruncated flags a fully new feed only after a prior sync', () => {
  const entries = [{ videoId: 'a', publishedMs: 5 }, { videoId: 'b', publishedMs: 6 }];
  assert.equal(feedLooksTruncated(entries, entries, 1), true);
  assert.equal(feedLooksTruncated(entries, entries, 0), false);
  assert.equal(feedLooksTruncated(entries, entries, null), false);
  assert.equal(feedLooksTruncated(entries, entries.slice(1), 1), false);
  assert.equal(feedLooksTruncated([], [], 1), false);
});
