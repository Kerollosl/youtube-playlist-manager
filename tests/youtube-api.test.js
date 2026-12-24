import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { webcrypto, createHash } from 'node:crypto';
import fs from 'node:fs';
import { youtubeCommand } from '../src/youtube-api.js';

const INNERTUBE_SOURCE = fs.readFileSync(new URL('../src/innertube.js', import.meta.url), 'utf8');

const VIDEO = 'abcdefghijk';
const OTHER = 'lmnopqrstuv';
const FINGERPRINT = createHash('sha256').update(JSON.stringify(['2', 'channel-test', 'test-account-identity'])).digest('hex');
const row = (setVideoId, videoId = VIDEO) => ({ playlistVideoRenderer: {
  setVideoId, videoId, title: { runs: [{ text: 'Video' }] },
  shortBylineText: { simpleText: 'Channel' }, lengthSeconds: '90',
  index: { simpleText: '1' }, isPlayable: true
} });
const continuation = token => ({ continuationItemRenderer: {
  continuationEndpoint: { continuationCommand: { token } }
} });
const initial = contents => ({ contents: { twoColumnBrowseResultsRenderer: {
  tabs: [{ tabRenderer: { content: { playlistVideoListRenderer: {
    playlistId: 'PLtest', targetId: 'playlist-video-list', isEditable: true, canReorder: true, contents
  } } } }]
} }, metadata: { playlistMetadataRenderer: { title: 'Test playlist' } } });
const emptyPlaylist = () => ({
  header: { pageHeaderRenderer: { content: { pageHeaderViewModel: {} } } },
  microformat: { microformatDataRenderer: { urlCanonical: 'https://www.youtube.com/playlist?list=PLtest' } },
  contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: {
    selected: true, content: { sectionListRenderer: { contents: [{ itemSectionRenderer: {
      contents: [{ messageRenderer: { text: { simpleText: 'No videos in this playlist yet' } } }]
    } }] } }
  } }] } }
});
const picker = (playlistId = 'PLtest') => ({ contents: [{ addToPlaylistRenderer: {
  playlists: [{ playlistAddToOptionRenderer: { playlistId, title: { simpleText: 'Test' } } }]
} }] });

// Virtual clock: timers fire in time order, one per macrotask, with no real waiting.
function virtualTimers() {
  let now = 0, sequence = 0, pumping = false;
  const queue = new Map();
  const schedule = () => { if (!pumping && queue.size) { pumping = true; setImmediate(pump); } };
  function pump() {
    pumping = false;
    const next = [...queue.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
    if (!next) return;
    queue.delete(next[0]); now = next[1].at; next[1].fn();
    schedule();
  }
  return {
    setTimeout: (fn, ms = 0) => { const id = ++sequence; queue.set(id, { at: now + ms, fn }); schedule(); return id; },
    clearTimeout: id => { queue.delete(id); },
    now: () => now
  };
}
const addOne = { type: 'edit', playlistId: 'PLtest', expectedFingerprint: FINGERPRINT, action: { action: 'ACTION_ADD_VIDEO', addedVideoId: VIDEO } };
const hang = call => new Promise((_, reject) => call.options.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError'))));
const rateLimited = retryAfter => () => ({ ok: false, status: 429, headers: { get: name => name === 'Retry-After' ? retryAfter : null } });

function page(responses, configOverrides = {}, timers = { setTimeout, clearTimeout }) {
  const calls = [];
  const config = {
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.current' },
      user: { onBehalfOfUser: 'channel-test' } },
    SESSION_INDEX: 2, DATASYNC_ID: 'test-account-identity', LOGGED_IN: true,
    ...configOverrides
  };
  const sandbox = { location: { origin: 'https://www.youtube.com' },
    window: { ytcfg: { get: key => config[key] } },
    document: { cookie: 'SAPISID=test-secret-cookie' },
    crypto: webcrypto, TextEncoder, URL, AbortController, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    fetch: async (url, options) => {
      // Like the real fetch, a request whose signal is already aborted is never sent.
      if (options.signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
      calls.push({ url, options, body: JSON.parse(options.body) });
      const next = responses.shift();
      if (typeof next === 'function') return next(calls.at(-1), config, sandbox.document);
      if (next instanceof Error) throw next;
      return { ok: true, status: 200, json: async () => next };
    }
  };
  // This verifies that Chrome's serialized function has no module closures.
  vm.createContext(sandbox);
  vm.runInContext(INNERTUBE_SOURCE, sandbox); // what the MAIN-world content script provides
  const injected = vm.runInContext(`(${youtubeCommand.toString()})`, sandbox);
  // `run` is the command as the service worker sees it: it turns a refusal into an error, as api() in
  // background.js does. `injected` is the bare page function, whose result is all Chrome passes on.
  const run = async command => { const result = await injected(command); if (!result?.ok) throw new Error(result?.error || 'YouTube returned no usable result.'); return result; };
  return { run, injected, calls, config, document: sandbox.document };
}

test('account identity check avoids network requests and exposes no credentials', async () => {
  const { run, calls } = page([]);
  const result = await run({ type: 'account' });
  assert.equal(result.ok, true);
  assert.equal(result.fingerprint, FINGERPRINT);
  assert.deepEqual(Object.keys(result).sort(), ['fingerprint', 'ok']);
  assert.equal(calls.length, 0);
});

for (const missing of ['identity', 'cookie', 'signed-in session']) test(`account identity check rejects missing ${missing} before any request`, async () => {
  const { run, calls, config, document } = page([]);
  if (missing === 'identity') {
    config.DATASYNC_ID = '';
    config.INNERTUBE_CONTEXT.user = {};
  } else if (missing === 'cookie') document.cookie = '';
  else config.LOGGED_IN = false;
  await assert.rejects(run({ type: 'account' }), /identity is unavailable|Sign in/);
  assert.equal(calls.length, 0);
});

test('account identity check rejects a session switch during asynchronous hashing', async () => {
  const { run, calls, config } = page([]);
  const pending = run({ type: 'account' });
  config.DATASYNC_ID = 'changed-account';
  await assert.rejects(pending, /account changed/);
  assert.equal(calls.length, 0);
});

test('serialized read retains duplicate occurrences and scopes continuation', async () => {
  const first = initial([row('one'), continuation('page-two')]);
  first.sidebar = { playlistVideoRenderer: { videoId: OTHER, setVideoId: 'unrelated' } };
  first.header = continuation('unrelated-continuation');
  const { run, calls } = page([first, { onResponseReceivedActions: [{ appendContinuationItemsAction: {
    targetId: 'playlist-video-list', continuationItems: [row('two')]
  } }] }]);
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, true);
  assert.equal(result.items.length, 2);
  assert.deepEqual(Array.from(result.items, item => item.setVideoId), ['one', 'two']);
  assert.deepEqual(Array.from(result.items, item => item.videoId), [VIDEO, VIDEO]);
  assert.equal(calls[1].body.continuation, 'page-two');
  assert.equal(calls[0].options.headers['X-Goog-AuthUser'], '2');
  assert.equal(calls[0].options.headers['X-Goog-PageId'], 'channel-test');
  assert.match(result.fingerprint, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(result).includes('test-secret-cookie'));
});

test('read reports incomplete on unknown response and repeated continuation', async () => {
  const unknown = page([initial([row('one'), continuation('next')]), { contents: {} }]);
  assert.equal((await unknown.run({ type: 'read', playlistId: 'PLtest' })).complete, false);
  const repeated = page([initial([row('one'), continuation('next')]), {
    onResponseReceivedEndpoints: [{ appendContinuationItemsAction: {
      continuationItems: [row('two'), continuation('next')]
    } }]
  }]);
  const result = await repeated.run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, false);
  assert.equal(repeated.calls.length, 2);
});

test('read marks unsupported rows and overlapping occurrence IDs incomplete', async () => {
  const { run } = page([initial([row('one'), row('one'), { lockupViewModel: {} }])]);
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, false);
  assert.equal(result.items.length, 2);
});

test('read preserves partial results when a page keeps failing', async () => {
  const { run, calls } = page([initial([row('one'), continuation('next')]), new Error('network'), new Error('network'), new Error('network'), nextPage([row('two')])], {}, virtualTimers());
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, false);
  assert.equal(result.items.length, 1);
  assert.match(result.warnings[0], /Could not read YouTube/);
  // The first try plus two retries in place, then the read gives up on this page.
  assert.deepEqual(calls.map(call => call.body.continuation ?? call.body.browseId), ['VLPLtest', 'next', 'next', 'next']);
});

const nextPage = rows => ({ onResponseReceivedActions: [{ appendContinuationItemsAction: { targetId: 'playlist-video-list', continuationItems: rows } }] });
for (const [name, failure] of [
  ['a network error', new Error('network')],
  ['HTTP 503', () => ({ ok: false, status: 503 })],
  ['an unreadable body', () => ({ ok: true, status: 200, json: async () => { throw new Error('truncated'); } })]
]) test(`a continuation page that fails once with ${name} is retried in place and the read completes`, async () => {
  const clock = virtualTimers();
  const { run, calls } = page([initial([row('one'), continuation('two')]), nextPage([row('two'), continuation('three')]), failure, nextPage([row('three')])], {}, clock);
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, true);
  assert.deepEqual(Array.from(result.items, item => item.setVideoId), ['one', 'two', 'three']);
  assert.deepEqual(result.warnings.length, 0);
  // Only the failed page is requested again; the pages already read are kept.
  assert.deepEqual(calls.map(call => call.body.continuation ?? call.body.browseId), ['VLPLtest', 'two', 'three', 'three']);
  assert.equal(result.pages, 3);
  assert.equal(clock.now(), 400);
});

test('page retries stop for a changed account, a rejection, a rate limit that persists and a timeout', async () => {
  const first = () => initial([row('one'), continuation('next')]);
  const switched = page([first(), (_call, config) => { config.DATASYNC_ID = 'changed-account'; throw new Error('network'); }, nextPage([row('two')])], {}, virtualTimers());
  const afterSwitch = await switched.run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(afterSwitch.complete, false);
  assert.match(afterSwitch.warnings[0], /account changed/);
  assert.equal(switched.calls.length, 2);
  for (const failure of [{ error: { code: 403 } }, () => ({ ok: false, status: 403 }), hang]) {
    const { run, calls } = page([first(), failure, nextPage([row('two')])], {}, virtualTimers());
    assert.equal((await run({ type: 'read', playlistId: 'PLtest' })).complete, false);
    assert.equal(calls.length, 2);
  }
  const limited = page([first(), rateLimited('1'), rateLimited('1'), rateLimited('1'), rateLimited('1'), nextPage([row('two')])], {}, virtualTimers());
  assert.equal((await limited.run({ type: 'read', playlistId: 'PLtest' })).complete, false);
  assert.equal(limited.calls.length, 5);
});

test('a failed edit is never sent again, whatever the failure', async () => {
  for (const failure of [new Error('network'), () => ({ ok: false, status: 503 }), () => ({ ok: true, status: 200, json: async () => { throw new Error('truncated'); } })]) {
    const { run, calls } = page([failure, { status: 'STATUS_SUCCEEDED' }], {}, virtualTimers());
    await assert.rejects(run(addOne), /unknown|Refresh before retrying|refresh before retrying/);
    assert.equal(calls.length, 1);
  }
});

test('rejects a mismatched playlist', async () => {
  const data = initial([]);
  data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.playlistVideoListRenderer.playlistId = 'PLwrong';
  const { run } = page([data]);
  await assert.rejects(run({ type: 'read', playlistId: 'PLtest' }), /different playlist/);
});

test('allows only exact safe actions and acknowledges without claiming verification', async () => {
  const { run, calls } = page([{ status: 'STATUS_SUCCEEDED' }, { status: 'STATUS_SUCCEEDED' }]);
  await assert.rejects(run({ type: 'edit', playlistId: 'PLtest', expectedFingerprint: FINGERPRINT, action: { action: 'ACTION_DELETE_PLAYLIST' } }), /not permitted/);
  await assert.rejects(run({ type: 'edit', playlistId: 'PLtest', expectedFingerprint: FINGERPRINT, action: { action: 'ACTION_REMOVE_VIDEO', videoId: VIDEO } }), /not permitted/);
  await assert.rejects(run({ type: 'edit', playlistId: 'PLtest', expectedFingerprint: FINGERPRINT, action: { action: 'toString' } }), /not permitted/);
  assert.equal(calls.length, 0);
  const result = await run({ type: 'edit', playlistId: 'PLtest', expectedFingerprint: FINGERPRINT, action: { action: 'ACTION_REMOVE_VIDEO', setVideoId: 'one' } });
  assert.equal(result.verified, false);
  assert.equal(calls[0].body.actions[0].setVideoId, 'one');
  const batch = await run({ type: 'edit', playlistId: 'PLtest', expectedFingerprint: FINGERPRINT, actions: [
    { action: 'ACTION_ADD_VIDEO', addedVideoId: VIDEO },
    { action: 'ACTION_REMOVE_VIDEO', setVideoId: 'two' }
  ] });
  assert.equal(batch.verified, false);
  assert.equal(calls[1].body.actions.length, 2);
});

test('invalid batches are rejected in full before any network request', async () => {
  const { run, calls } = page([]);
  const valid = { action: 'ACTION_ADD_VIDEO', addedVideoId: VIDEO };
  for (const actions of [[], Array.from({ length: 51 }, () => valid), [valid, { action: 'ACTION_DELETE_PLAYLIST' }]]) {
    await assert.rejects(run({ type: 'edit', playlistId: 'PLtest', expectedFingerprint: FINGERPRINT, actions }), /playlist actions|not permitted/);
  }
  await assert.rejects(run({ type: 'edit', playlistId: 'PLtest', expectedFingerprint: FINGERPRINT, action: valid, actions: [valid] }), /not permitted/);
  assert.equal(calls.length, 0);
});

test('HTTP 200 error, unknown and unreadable mutation responses fail closed', async () => {
  for (const response of [{ error: { code: 403, message: 'sensitive response' } }, {},
    () => ({ ok: true, status: 200, json: async () => { throw new Error('not-json'); } })]) {
    const { run } = page([response]);
    await assert.rejects(run({ type: 'edit', playlistId: 'PLtest', expectedFingerprint: FINGERPRINT, action: {
      action: 'ACTION_ADD_VIDEO', addedVideoId: VIDEO
    } }), /rejected|unknown|unreadable/);
  }
});

test('the 25 s limit applies to each attempt, so waiting out a rate limit does not abort the retry', async () => {
  const clock = virtualTimers();
  const { run, calls } = page([rateLimited('30'), rateLimited('30'), { status: 'STATUS_SUCCEEDED' }], {}, clock);
  const result = await run(addOne);
  assert.equal(result.acknowledged, true);
  assert.equal(calls.length, 3);
  assert.equal(clock.now(), 60000);
  const read = page([rateLimited('30'), initial([row('one')])], {}, virtualTimers());
  assert.equal((await read.run({ type: 'read', playlistId: 'PLtest' })).complete, true);
});

test('an attempt that hangs times out as unknown and is never sent again', async () => {
  const clock = virtualTimers();
  const { run, calls } = page([rateLimited('1'), hang, { status: 'STATUS_SUCCEEDED' }], {}, clock);
  await assert.rejects(run(addOne), /outcome is unknown/);
  assert.equal(calls.length, 2);
  assert.equal(clock.now(), 26000);
});

test('an account change while waiting out a rate limit stops before the retry', async () => {
  const { run, calls } = page([(_call, config) => { config.DATASYNC_ID = 'changed-account'; return rateLimited('30')(); }, { status: 'STATUS_SUCCEEDED' }], {}, virtualTimers());
  await assert.rejects(run(addOne), /account changed/);
  assert.equal(calls.length, 1);
});

test('stops pagination when the signed-in account changes', async () => {
  const { run, calls } = page([(_call, config) => {
    config.SESSION_INDEX = 3;
    return { ok: true, status: 200, json: async () => initial([row('one'), continuation('next')]) };
  }]);
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, false);
  assert.match(result.warnings[0], /account changed/);
  assert.equal(calls.length, 1);
});

test('playlist picker parses known menu and private creation returns only ID', async () => {
  const { run, calls } = page([{ contents: [{ addToPlaylistRenderer: { playlists: [
    { playlistAddToOptionRenderer: { playlistId: 'PLtarget', title: { simpleText: 'Target' }, privacy: 'PRIVATE' } }
  ] } }] }, { playlistId: 'PLnew' }]);
  const menus = await run({ type: 'playlists', videoId: VIDEO });
  assert.equal(menus.playlists[0].title, 'Target');
  const created = await run({ type: 'create', title: 'New', videoIds: [VIDEO], expectedFingerprint: FINGERPRINT });
  assert.equal(created.playlistId, 'PLnew');
  assert.equal(calls[1].body.privacyStatus, 'PRIVATE');
});

test('mutation account fingerprint is required and checked before any fetch', async () => {
  const { run, calls } = page([]);
  const action = { action: 'ACTION_REMOVE_VIDEO', setVideoId: 'one' };
  await assert.rejects(run({ type: 'edit', playlistId: 'PLtest', action }), /Refresh|fingerprint/);
  await assert.rejects(run({ type: 'edit', playlistId: 'PLtest', action, expectedFingerprint: 'a'.repeat(64) }), /account changed/);
  await assert.rejects(run({ type: 'create', title: 'Test', videoIds: [], expectedFingerprint: 'a'.repeat(64) }), /account changed/);
  assert.equal(calls.length, 0);
});

test('missing stable account identity rejects read and edit before fetch', async () => {
  const { run, calls } = page([], {
    DATASYNC_ID: undefined,
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: 'test' }, user: {} }
  });
  await assert.rejects(run({ type: 'read', playlistId: 'PLtest' }), /account identity is unavailable/);
  await assert.rejects(run({ type: 'edit', playlistId: 'PLtest', expectedFingerprint: FINGERPRINT,
    action: { action: 'ACTION_REMOVE_VIDEO', setVideoId: 'one' } }), /account identity is unavailable/);
  assert.equal(calls.length, 0);
});

test('delegated identity can identify a session without DATASYNC_ID', async () => {
  const { run } = page([initial([row('one')])], { DATASYNC_ID: undefined });
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, true);
  assert.match(result.fingerprint, /^[a-f0-9]{64}$/);
});

test('authentication cookie change stops pagination without exposing cookie values', async () => {
  const { run, calls } = page([(_call, _config, document) => {
    document.cookie = 'SAPISID=changed-secret-cookie';
    return { ok: true, status: 200, json: async () => initial([row('one'), continuation('next')]) };
  }]);
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, false);
  assert.match(result.warnings[0], /account changed/);
  assert.equal(calls.length, 1);
  assert.ok(!JSON.stringify(result).includes('secret-cookie'));
});

test('modern empty playlist proves enumeration and verifies editability with account-bound picker', async () => {
  const { run, calls } = page([emptyPlaylist(), picker()]);
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, true);
  assert.equal(result.editable, true);
  assert.equal(result.items.length, 0);
  assert.equal(result.pages, 1);
  assert.equal(result.diagnostics.identity.canonical, true);
  assert.deepEqual(Array.from(result.diagnostics.bodyRowRenderers), ['messageRenderer']);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].url.includes('/playlist/get_add_to_playlist'));
  assert.ok(!JSON.stringify(result.diagnostics).includes('PLtest'));
  assert.ok(!JSON.stringify(result.diagnostics).includes('secret-cookie'));
});

test('authoritative header identity and editability support empty playlists without a picker', async () => {
  const data = emptyPlaylist();
  delete data.microformat;
  data.header = { playlistHeaderRenderer: { playlistId: 'PLtest', isEditable: true,
    numVideosText: { simpleText: 'No videos' } } };
  const { run, calls } = page([data]);
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, true);
  assert.equal(result.editable, true);
  assert.equal(calls.length, 1);
});

test('empty playlist header edit endpoint must target exact playlist', async () => {
  const data = emptyPlaylist();
  delete data.microformat;
  data.header.pageHeaderRenderer.content.pageHeaderViewModel.actions = {
    playlistEditEndpoint: { playlistId: 'PLtest', actions: [{ action: 'ACTION_SET_PLAYLIST_NAME' }] }
  };
  const { run, calls } = page([data]);
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.editable, true);
  assert.equal(result.complete, true);
  assert.equal(result.diagnostics.identity.headerActions, true);
  assert.equal(calls.length, 1);
});

test('modern empty header playlist navigation proves identity and uses a real picker video', async () => {
  const data = emptyPlaylist();
  delete data.microformat;
  data.header.pageHeaderRenderer.content.pageHeaderViewModel.actions = {
    flexibleActionsViewModel: { actionsRows: [{ actions: [{ buttonViewModel: {
      onTap: { innertubeCommand: { browseEndpoint: { browseId: 'VLPLtest' } } }
    } }] }] }
  };
  const { run, calls } = page([data, picker()]);
  const result = await run({ type: 'read', playlistId: 'PLtest', pickerVideoId: VIDEO });
  assert.equal(result.complete, true);
  assert.equal(result.editable, true);
  assert.deepEqual(Array.from(calls[1].body.videoIds), [VIDEO]);
  assert.equal(result.diagnostics.identity.headerActions, true);
  assert.ok(result.diagnostics.headerIdentityPaths[0].endsWith('.browseEndpoint.browseId'));
  assert.ok(result.diagnostics.headerActionSchemaPaths.some(path => path.endsWith('.buttonViewModel')));
  assert.ok(!JSON.stringify(result.diagnostics).includes('PLtest'));
});

test('modern header playlist references reject conflicting IDs before picker', async () => {
  for (const reference of [
    { playlistEditEndpoint: { playlistId: 'PLwrong' } },
    { browseEndpoint: { browseId: 'VLPLwrong' } }
  ]) {
    const data = emptyPlaylist();
    data.header.pageHeaderRenderer.content.pageHeaderViewModel.actions = {
      commands: [{ playlistEditEndpoint: { playlistId: 'PLtest' } }, reference]
    };
    const { run, calls } = page([data]);
    await assert.rejects(run({ type: 'read', playlistId: 'PLtest' }), /different playlist/);
    assert.equal(calls.length, 1);
  }
});

test('unrelated identity and metadata title cannot establish an empty playlist', async () => {
  const data = emptyPlaylist();
  delete data.microformat;
  data.metadata = { playlistMetadataRenderer: { title: 'Test' } };
  data.sidebar = { playlistEditEndpoint: { playlistId: 'PLtest' } };
  data.header.pageHeaderRenderer.content.pageHeaderViewModel.title = { playlistId: 'PLtest' };
  const { run, calls } = page([data, picker('PLunrelated')]);
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, false);
  assert.equal(calls.length, 2);
});

test('ID-free modern empty response uses exact unique owned picker ID and metadata title', async () => {
  const data = emptyPlaylist();
  delete data.microformat;
  data.metadata = { playlistMetadataRenderer: { title: 'Test' } };
  const { run, calls } = page([data, picker()]);
  const result = await run({ type: 'read', playlistId: 'PLtest', pickerVideoId: VIDEO });
  assert.equal(result.complete, true);
  assert.equal(result.editable, true);
  assert.equal(result.diagnostics.identity.ownedPicker, true);
  assert.equal(result.items.length, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(Array.from(calls[1].body.videoIds), [VIDEO]);
});

test('ID-free empty response rejects absent, conflicting and ambiguous owned picker evidence', async () => {
  const wrongTitle = picker();
  wrongTitle.contents[0].addToPlaylistRenderer.playlists[0].playlistAddToOptionRenderer.title.simpleText = 'Different';
  const duplicateTitle = picker();
  duplicateTitle.contents[0].addToPlaylistRenderer.playlists.push({
    playlistAddToOptionRenderer: { playlistId: 'PLother', title: { simpleText: 'Test' } }
  });
  const duplicateId = picker();
  duplicateId.contents[0].addToPlaylistRenderer.playlists.push({
    playlistAddToOptionRenderer: { playlistId: 'PLtest', title: { simpleText: 'Other title' } }
  });
  for (const response of [picker('PLwrong'), wrongTitle, duplicateTitle, duplicateId,
    { contents: [] }, new Error('offline')]) {
    const data = emptyPlaylist();
    delete data.microformat;
    data.metadata = { playlistMetadataRenderer: { title: 'Test' } };
    const result = await page([data, response]).run({ type: 'read', playlistId: 'PLtest', pickerVideoId: VIDEO });
    assert.equal(result.complete, false);
    assert.equal(result.editable, false);
    assert.equal(result.diagnostics.identity.ownedPicker, false);
  }
});

test('owned picker cannot override contradictory identity, positive count or hidden continuation', async () => {
  for (const modify of [
    data => { data.header.pageHeaderRenderer.content.pageHeaderViewModel.actions = {
      playlistEditEndpoint: { playlistId: 'PLwrong' }
    }; },
    data => { data.header.pageHeaderRenderer.content.pageHeaderViewModel.metadata = {
      contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: '1 video' } }] }] }
    }; },
    data => { data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer
      .continuations = [{ nextContinuationData: { continuation: 'hidden' } }]; }
  ]) {
    const data = emptyPlaylist();
    delete data.microformat;
    data.metadata = { playlistMetadataRenderer: { title: 'Test' } };
    modify(data);
    const { run, calls } = page([data, picker()]);
    try {
      assert.equal((await run({ type: 'read', playlistId: 'PLtest', pickerVideoId: VIDEO })).complete, false);
    } catch (error) {
      assert.match(error.message, /different playlist/);
    }
    assert.equal(calls.length, 1);
  }
});

test('ID-free empty verification aborts if account changes during picker response', async () => {
  const data = emptyPlaylist();
  delete data.microformat;
  data.metadata = { playlistMetadataRenderer: { title: 'Test' } };
  const { run } = page([data, (_call, config) => {
    config.DATASYNC_ID = 'another-account';
    return { ok: true, status: 200, json: async () => picker() };
  }]);
  await assert.rejects(run({ type: 'read', playlistId: 'PLtest', pickerVideoId: VIDEO }), /account changed/);
});

test('read rejects invalid picker video IDs before fetch', async () => {
  const { run, calls } = page([]);
  await assert.rejects(run({ type: 'read', playlistId: 'PLtest', pickerVideoId: 'invalid' }), /picker video/);
  assert.equal(calls.length, 0);
});

test('missing list ID can use matching canonical identity but rejects disagreement', async () => {
  const data = initial([row('one')]);
  delete data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.playlistVideoListRenderer.playlistId;
  data.microformat = emptyPlaylist().microformat;
  const good = page([data]);
  assert.equal((await good.run({ type: 'read', playlistId: 'PLtest' })).complete, true);
  data.header = { playlistHeaderRenderer: { playlistId: 'PLdifferent' } };
  await assert.rejects(page([data]).run({ type: 'read', playlistId: 'PLtest' }), /different playlist/);
});

test('empty-looking unsupported or ambiguous bodies remain incomplete', async () => {
  const modifications = [
    data => { delete data.microformat; },
    data => { data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents[0]
      .itemSectionRenderer.contents[0].messageRenderer.text.simpleText = 'Playlist unavailable'; },
    data => { data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents[0]
      .itemSectionRenderer.contents.push({ lockupViewModel: {} }); },
    data => { data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents[0]
      .itemSectionRenderer.contents.push(continuation('next')); },
    data => { data.header.playlistHeaderRenderer = { playlistId: 'PLtest', numVideosText: { simpleText: '2 videos' } }; },
    data => { data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer = {}; },
    data => { data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.unknownBody = {}; },
    data => { data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.sectionListRenderer.contents[0]
      .itemSectionRenderer.unknownBody = {}; },
    data => { data.header.pageHeaderRenderer.content.pageHeaderViewModel.metadata = {
      contentMetadataViewModel: { metadataRows: [{ metadataParts: [{ text: { content: '2 videos' } }] }] }
    }; }
  ];
  for (const modify of modifications) {
    const data = emptyPlaylist();
    modify(data);
    const { run, calls } = page([data]);
    const result = await run({ type: 'read', playlistId: 'PLtest' });
    assert.equal(result.complete, false);
    assert.equal(calls.length, 1);
  }
});

test('empty read does not infer editability from absent or unavailable picker target', async () => {
  for (const response of [picker('PLother'), new Error('network')]) {
    const { run } = page([emptyPlaylist(), response]);
    const result = await run({ type: 'read', playlistId: 'PLtest' });
    assert.equal(result.complete, true);
    assert.equal(result.editable, false);
  }
});

test('empty read rejects conflicting canonical identity and account change during picker', async () => {
  const data = emptyPlaylist();
  data.microformat.microformatDataRenderer.urlCanonical = 'https://www.youtube.com/playlist?list=PLwrong';
  await assert.rejects(page([data]).run({ type: 'read', playlistId: 'PLtest' }), /different playlist/);
  const changed = page([emptyPlaylist(), (_call, config) => {
    config.DATASYNC_ID = 'another-account';
    return { ok: true, status: 200, json: async () => picker() };
  }]);
  await assert.rejects(changed.run({ type: 'read', playlistId: 'PLtest' }), /account changed/);
});

test('peek reads only the first page, skips recommendations, caps items and returns display fields only', async () => {
  const recommended = { playlistVideoRenderer: { ...row('rec', OTHER).playlistVideoRenderer, style: 'PLAYLIST_VIDEO_RENDERER_STYLE_RECOMMENDED_VIDEO' } };
  const data = initial([recommended, row('one'), row('two', OTHER), row('three'), continuation('page-two')]);
  const { run, calls } = page([data]);
  const result = await run({ type: 'peek', playlistId: 'PLtest', limit: 2 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.browseId, 'VLPLtest');
  assert.deepEqual(JSON.parse(JSON.stringify(result.items)), [
    { videoId: VIDEO, title: 'Video', channel: 'Channel', duration: '' },
    { videoId: OTHER, title: 'Video', channel: 'Channel', duration: '' }
  ]);
  await assert.rejects(page([]).run({ type: 'peek', playlistId: 'PLtest', limit: 500 }), /Invalid item limit/);
  await assert.rejects(page([]).run({ type: 'peek' }), /valid playlist ID/);
});

test('navigationEndpoint accepts only same-origin watch, playlist and feed paths', () => {
  const sandbox = { URL };
  vm.createContext(sandbox);
  vm.runInContext(INNERTUBE_SOURCE, sandbox);
  const nav = sandbox.YTInnertube.navigationEndpoint;
  assert.equal(nav('/watch?v=abcdefghijk&list=WL').watchEndpoint.playlistId, 'WL');
  assert.equal(nav('/playlist?list=PLtest').browseEndpoint.browseId, 'VLPLtest');
  assert.equal(nav('/feed/playlists').browseEndpoint.browseId, 'FEplaylist_aggregation');
  for (const bad of ['https://evil.example/watch?v=abcdefghijk', '/watch?v=short', '/feed/history', 'javascript:alert(1)']) assert.equal(nav(bad), null, bad);
});

const shortTile = (setVideoId, videoId = VIDEO, playlistId = 'PLtest') => ({ richItemRenderer: { content: { shortsLockupViewModel: {
  entityId: setVideoId, overlayMetadata: { primaryText: { content: `Short ${setVideoId}` } },
  onTap: { innertubeCommand: { reelWatchEndpoint: { videoId, playlistId } } },
  menuOnTap: { innertubeCommand: { showSheetCommand: { items: [
    { playlistEditEndpoint: { playlistId, actions: [{ setVideoId, action: 'ACTION_REMOVE_VIDEO' }] } },
    { playlistEditEndpoint: { playlistId, actions: [{ setVideoId, action: 'ACTION_MOVE_VIDEO_AFTER' }] } }
  ] } } }
} } } });
const shortsGrid = (tiles, tail = [continuation('end')]) => ({
  microformat: { microformatDataRenderer: { urlCanonical: 'https://www.youtube.com/playlist?list=PLtest' } },
  contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { sectionListRenderer: {
    contents: [{ itemSectionRenderer: { contents: [{ richGridRenderer: { contents: tiles, style: 'RICH_GRID_STYLE_SHORTS_GRID_SLIM' } }] } }, ...tail]
  } } } }] } }
});

test('a Shorts grid page that fails once is retried in place', async () => {
  const appended = { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [shortTile('c', VIDEO), continuation('end')] } }] };
  const { run, calls } = page([shortsGrid([shortTile('a'), shortTile('b', OTHER)], [continuation('more')]), new Error('network'), appended, {}], {}, virtualTimers());
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, true);
  assert.equal(result.items.length, 3);
  assert.deepEqual(calls.map(call => call.body.continuation ?? call.body.browseId), ['VLPLtest', 'more', 'more', 'end']);
});

test('all-Shorts playlists read from the Shorts grid with exact occurrence IDs', async () => {
  const appended = { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [shortTile('c', VIDEO), continuation('end')] } }] };
  const { run, calls } = page([shortsGrid([shortTile('a'), shortTile('b', OTHER)], [continuation('more')]), appended, {}]);
  const result = await run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(result.complete, true);
  assert.equal(result.editable, true);
  assert.equal(result.canReorder, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.items.map(item => [item.setVideoId, item.videoId]))), [['a', VIDEO], ['b', OTHER], ['c', VIDEO]]);
  assert.deepEqual(calls.map(call => call.body.continuation ?? call.body.browseId), ['VLPLtest', 'more', 'end']);
});

test('Shorts grids that point elsewhere, repeat occurrences or lack IDs stay safe', async () => {
  const foreign = await page([shortsGrid([shortTile('a', VIDEO, 'PLother')]), {}]).run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(foreign.complete, false);
  const repeated = await page([shortsGrid([shortTile('a'), shortTile('a', OTHER)]), {}]).run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(repeated.complete, false);
  const bare = shortTile('a'); bare.richItemRenderer.content.shortsLockupViewModel.menuOnTap = {};
  const readOnly = await page([shortsGrid([bare]), {}]).run({ type: 'read', playlistId: 'PLtest' });
  assert.equal(readOnly.complete, true);
  assert.equal(readOnly.editable, false);
  assert.equal(readOnly.items[0].setVideoId, null);
});

// Chrome gives the worker the injected function's return value and nothing else: when the function
// throws, the worker receives null and the reason is gone.
const asChromeDelivers = async promise => { try { return (await promise) ?? null; } catch { return null; } };
test('every refusal leaves the page as a value with its reason, never as an exception', async () => {
  const cases = [
    ['signed out', () => page([], { LOGGED_IN: false }), { type: 'read', playlistId: 'PLtest' }, /^Sign in to YouTube before managing playlists\.$/],
    ['no account identity', () => page([], { DATASYNC_ID: '', INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: '2.current' } } }), { type: 'account' }, /identity is unavailable/],
    ['an invalid command', () => page([]), { type: 'read', playlistId: 'PLtest', surprise: true }, /^Invalid playlist command\.$/],
    ['a missing fingerprint on an edit', () => page([]), { type: 'edit', playlistId: 'PLtest', action: addOne.action }, /confirm your YouTube account/],
    ['another account', () => page([]), { ...addOne, expectedFingerprint: 'f'.repeat(64) }, /^YouTube account changed\. Review the operation again\.$/],
    ['a different playlist', () => page([{ ...initial([row('one')]), header: { playlistHeaderRenderer: { playlistId: 'PLother' } } }]), { type: 'read', playlistId: 'PLtest' }, /different playlist/],
    ['an HTTP error', () => page([() => ({ ok: false, status: 403 })]), addOne, /HTTP 403/],
    ['an interrupted edit', () => page([new Error('network')]), addOne, /outcome is unknown/],
    ['an error payload', () => page([{ error: { code: 400 } }]), addOne, /rejected the request \(400\)/]
  ];
  for (const [name, open, command, reason] of cases) {
    const result = await asChromeDelivers(open().injected(command));
    assert.notEqual(result, null, `${name}: the reason must not be lost`);
    assert.equal(result.ok, false, name);
    assert.match(result.error, reason, name);
    // An edit adds one word: `refused`, when it certainly was not carried out.
    const refused = command.type === 'edit' && name !== 'an interrupted edit';
    assert.deepEqual(Object.keys(result).sort(), refused ? ['error', 'ok', 'refused'] : ['error', 'ok'], `${name}: nothing but the reason leaves the page`);
    assert.equal(result.refused, refused || undefined, name);
  }
  // A refusal is still a refusal for the worker, and a successful command is untouched.
  await assert.rejects(page([], { LOGGED_IN: false }).run({ type: 'read', playlistId: 'PLtest' }), /Sign in to YouTube/);
  const fine = await asChromeDelivers(page([initial([row('one')])]).injected({ type: 'read', playlistId: 'PLtest' }));
  assert.deepEqual([fine.ok, fine.complete, fine.items.length], [true, true, 1]);
});

test('a change says whether YouTube certainly refused it or the outcome is unknown', async () => {
  const create = { type: 'create', title: 'New', videoIds: [VIDEO], expectedFingerprint: FINGERPRINT };
  const http = status => () => ({ ok: false, status, headers: { get: () => null }, json: async () => ({}) });
  const alert = { alerts: [{ alertRenderer: { type: 'ERROR' } }] };
  for (const [name, answer, refusedEdit, refusedCreate] of [
    ['HTTP 403', http(403), true, true], ['HTTP 408', http(408), false, false], ['HTTP 500', http(500), false, false],
    ['no connection', new Error('offline'), false, false],
    ['an unreadable answer', () => ({ ok: true, status: 200, json: async () => { throw new Error('cut off'); } }), false, false],
    ['a rejection', { error: { code: 400 } }, true, true], ['a server error in the body', { error: { code: 503 } }, false, false],
    ['a failed status', { status: 'STATUS_FAILED' }, true, true], ['no confirmation at all', {}, false, false],
    // An answered edit is settled; a playlist may have been made even though a notice came with it.
    ['an error notice', alert, true, false],
    // Nor is a failure that names a playlist proof that there is none.
    ['a failed status with a playlist', { status: 'STATUS_FAILED', playlistId: 'PLnew' }, true, false],
    ['a rejection with a playlist', { error: { code: 400 }, playlistId: 'PLnew' }, true, false]
  ]) for (const [command, refused] of [[addOne, refusedEdit], [create, refusedCreate]]) {
    const { injected, calls } = page([answer]);
    const result = await injected(command);
    assert.equal(result.ok, false); assert.equal(result.refused === true, refused, `${name}, ${command.type}`);
    assert.equal(calls.length, 1);
  }
  // Nothing was sent at all: the account changed, or the request is not valid.
  for (const command of [{ ...create, expectedFingerprint: 'a'.repeat(64) }, { ...create, title: ' ' }, { ...addOne, expectedFingerprint: 'a'.repeat(64) }]) {
    const { injected, calls } = page([]);
    assert.equal((await injected(command)).refused, true); assert.equal(calls.length, 0);
  }
  // Rate limited to the end, or the account changed while waiting it out: never carried out.
  const limited = page([rateLimited('0'), rateLimited('0'), rateLimited('0'), rateLimited('0')], {}, virtualTimers());
  assert.equal((await limited.injected(create)).refused, true); assert.equal(limited.calls.length, 4);
  const switched = page([(_, config) => { config.DATASYNC_ID = 'someone-else'; return rateLimited('0')(); }], {}, virtualTimers());
  assert.equal((await switched.injected(create)).refused, true); assert.equal(switched.calls.length, 1);
  // A read has no such field.
  assert.deepEqual(Object.keys(await page([http(403)]).injected({ type: 'read', playlistId: 'PLtest' })).sort(), ['error', 'ok']);
});

test('a read follows the page\'s "Show unavailable videos" view, unless the caller names one', async () => {
  const offers = (params, playlistId = 'PLtest') => () => [{ data: { header: { menu: [{ browseEndpoint: { browseId: `VL${playlistId}`, params } }] } } }];
  for (const [name, shown, command, expected] of [
    ['hidden on the page', offers('wgYCCAA%3D'), {}, false],
    ['shown on the page', offers('wgYCCAE%3D'), {}, true],
    ['another playlist on screen', offers('wgYCCAE%3D', 'PLother'), {}, false],
    ['caller asks for all', offers('wgYCCAA%3D'), { allVideos: true }, true],
    ['caller asks for the hidden view', offers('wgYCCAE%3D'), { allVideos: false }, false]
  ]) {
    const { run, calls, document } = page([initial([row('one')])]);
    document.querySelectorAll = shown;
    const result = await run({ type: 'read', playlistId: 'PLtest', ...command });
    assert.equal(result.allVideos, expected, name);
    assert.equal(calls[0].body.params, expected ? 'wgYCCAA=' : undefined, name);
  }
});
