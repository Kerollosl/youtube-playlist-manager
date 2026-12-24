import test from 'node:test';
import assert from 'node:assert/strict';
let listener;
let data = {};
let edits = [];
let reads = [];
let mutationRequests = [];
let fingerprints = 'account-a';
const item = { setVideoId: 'one', videoId: 'abcdefghijk', title: 'One', index: 0, durationSeconds: 90, channel: 'Channel' };
let playlists;
let readResult;
const clone = value => structuredClone(value);
const payload = (record, field) => record.payloadRefs?.[field] ? data[record.payloadRefs[field]] : record[field];
function reset() {
  data = {}; edits = []; reads = []; mutationRequests = []; fingerprints = 'account-a'; readResult = null;
  playlists = {
    WL: { playlistId: 'WL', complete: true, editable: true, canReorder: true, fingerprint: fingerprints, items: [clone(item)] },
    PLtarget: { playlistId: 'PLtarget', complete: true, editable: true, fingerprint: fingerprints, items: [] }
  };
}
globalThis.chrome = {
  runtime: { id: 'test-extension', onMessage: { addListener: fn => { listener = fn; } } },
  action: { onClicked: { addListener: () => {} } },
  tabs: { get: async id => ({ id, url: 'https://www.youtube.com/playlist?list=WL' }) },
  storage: { local: {
    get: async keys => Object.fromEntries((typeof keys === 'string' ? [keys] : keys).map(key => [key, clone(data[key])])),
    set: async update => { data = { ...data, ...clone(update) }; },
    remove: async keys => { for (const key of keys) delete data[key]; }
  } },
  scripting: { executeScript: async ({ args: [command] }) => {
    if (command.type === 'read') { reads.push(clone(command)); return [{ result: readResult?.(command) ?? { ok: true, ...clone(playlists[command.playlistId]), fingerprint: fingerprints } }]; }
    if (command.type === 'playlists' || command.type === 'account') return [{ result: { ok: true, fingerprint: fingerprints, playlists: [] } }];
    assert.equal(command.expectedFingerprint, fingerprints);
    mutationRequests.push(clone(command));
    for (const action of command.actions || [command.action]) {
      edits.push({ ...clone(command), action });
      if (action.action === 'ACTION_ADD_VIDEO') playlists[command.playlistId].items.push({ ...item, videoId: action.addedVideoId, setVideoId: `new-${edits.length}` });
      else if (action.action === 'ACTION_REMOVE_VIDEO') playlists[command.playlistId].items = playlists[command.playlistId].items.filter(entry => entry.setVideoId !== action.setVideoId);
      else if (action.action === 'ACTION_MOVE_VIDEO_AFTER') {
        const items = playlists[command.playlistId].items;
        const from = items.findIndex(entry => entry.setVideoId === action.setVideoId);
        const [moved] = items.splice(from, 1);
        const predecessor = items.findIndex(entry => entry.setVideoId === action.movedSetVideoIdPredecessor);
        items.splice(predecessor + 1, 0, moved);
      }
    }
    return [{ result: { ok: true } }];
  } }
};
await import('../src/background.js');
const sender = { id: 'test-extension', url: 'https://www.youtube.com/playlist?list=WL', tab: { id: 7 } };
const send = message => new Promise(resolve => listener(message, sender, resolve));

test('masthead status reflects an existing sync without starting another', async () => {
  reset();
  data.wlSyncInProgress = true;
  const result = await send({ type: 'WL_SYNC_STATUS' });
  assert.equal(result.ok, true);
  assert.equal(result.running, true);
  assert.deepEqual(edits, []);
});

test('cut queues durable entries without issuing mutations', async () => {
  reset();
  const result = await send({ type: 'QUEUE', kind: 'move', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  assert.equal(result.ok, true);
  assert.equal(data.queue.items[0].setVideoId, 'one');
  assert.equal(data.queue.sourceBefore.items.length, 1);
  assert.equal(edits.length, 0);
});
test('paste cut selection verifies copies and leaves source pending explicit finish', async () => {
  reset();
  await send({ type: 'QUEUE', kind: 'move', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  const pasted = await send({ type: 'PASTE', targetId: 'PLtarget', expectedQueueId: data.queue.id });
  assert.equal(pasted.ok, true);
  assert.equal(data.activeJob.phase, 'ready_to_remove');
  assert.equal(playlists.WL.items.length, 1);
  assert.equal(playlists.PLtarget.items.length, 1);
  assert.equal(mutationRequests.length, 1);
  assert.ok(reads.filter(read => read.playlistId === 'PLtarget').every(read => read.pickerVideoId === item.videoId));
  const finish = await send({ type: 'FINISH_MOVE', jobId: data.activeJob.id });
  assert.equal(finish.ok, true);
  assert.equal(data.queue, null);
  assert.equal(playlists.WL.items.length, 0);
  assert.equal(playlists.PLtarget.items.length, 1);
  assert.equal(mutationRequests.length, 2);
});
test('read-only diagnostics carry a selected video or durable saved probe without editing', async () => {
  reset();
  const selected = await send({ type: 'READ', playlistId: 'PLtarget', pickerVideoId: item.videoId });
  assert.equal(selected.ok, true);
  assert.equal(reads.at(-1).pickerVideoId, item.videoId);
  data.queue = { items: [item] };
  const saved = await send({ type: 'READ', playlistId: 'PLtarget' });
  assert.equal(saved.ok, true);
  assert.equal(reads.at(-1).pickerVideoId, item.videoId);
  const bad = await send({ type: 'READ', playlistId: 'PLtarget', pickerVideoId: 'invalid' });
  assert.equal(bad.ok, false);
  assert.equal(edits.length, 0);
});
test('account switch after review prevents direct operation before any edits', async () => {
  reset(); fingerprints = 'account-b';
  const result = await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: 'account-a', kind: 'move', targetId: 'PLtarget' });
  assert.equal(result.ok, false);
  assert.match(result.error, /account changed/);
  assert.equal(edits.length, 0);
});
test('copy clipboard remains usable when original entries disappear', async () => {
  reset();
  await send({ type: 'QUEUE', kind: 'copy', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  playlists.WL.items = [];
  const result = await send({ type: 'PASTE', targetId: 'PLtarget', expectedQueueId: data.queue.id });
  assert.equal(result.ok, true);
  assert.equal(playlists.PLtarget.items[0].videoId, item.videoId);
});
test('interrupted persisted job blocks a fresh operation rather than replaying blindly', async () => {
  reset(); data.activeJob = { id: 'interrupted', phase: 'copying' };
  const result = await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
  assert.equal(result.ok, false);
  assert.match(result.error, /saved operation/);
  assert.equal(edits.length, 0);
});
test('page selection can be saved and pasted without any removal source', async () => {
  reset();
  const queued = await send({ type: 'QUEUE_LINKS', kind: 'copy', items: [{ videoId: item.videoId, title: item.title }] });
  assert.equal(queued.ok, true);
  assert.equal(data.queue.sourceId, null);
  const pasted = await send({ type: 'PASTE', targetId: 'PLtarget', expectedQueueId: data.queue.id });
  assert.equal(pasted.ok, true);
  assert.equal(playlists.PLtarget.items.length, 1);
  assert.ok(edits.every(edit => edit.action.action === 'ACTION_ADD_VIDEO'));
});

test('queueing page links checks current identity without another playlist picker request', async () => {
  reset();
  const original = chrome.scripting.executeScript, commands = [];
  chrome.scripting.executeScript = async input => { commands.push(clone(input.args[0])); return original(input); };
  try {
    const queued = await send({ type: 'QUEUE_LINKS', kind: 'copy', items: [item] });
    assert.equal(queued.ok, true, queued.error);
    assert.deepEqual(commands.map(command => command.type), ['account']);
    assert.equal(data.queue.fingerprint, fingerprints);
    fingerprints = 'different-account';
    const pasted = await send({ type: 'PASTE', targetId: 'PLtarget', expectedQueueId: data.queue.id });
    assert.equal(pasted.ok, false);
    assert.match(pasted.error, /account changed/);
    assert.equal(edits.length, 0);
  } finally { chrome.scripting.executeScript = original; }
});

test('failed account check leaves the previous queued selection intact', async () => {
  reset(); data.queue = { id: 'previous', items: [item] };
  const original = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async input => input.args[0].type === 'account'
    ? [{ result: { ok: false, error: 'Sign in to YouTube before managing playlists.' } }] : original(input);
  try {
    const result = await send({ type: 'QUEUE_LINKS', kind: 'copy', items: [item] });
    assert.equal(result.ok, false);
    assert.match(result.error, /Sign in/);
    assert.equal(data.queue.id, 'previous');
    assert.equal(edits.length, 0);
  } finally { chrome.scripting.executeScript = original; }
});

test('direct transfer starts both fresh preflight reads before editing', { timeout: 2000 }, async () => {
  reset();
  const original = chrome.scripting.executeScript, releases = new Map();
  let started;
  const bothStarted = new Promise(resolve => { started = resolve; });
  chrome.scripting.executeScript = async input => {
    const command = input.args[0];
    if (command.type === 'read' && !edits.length) {
      await new Promise(resolve => { releases.set(command.playlistId, resolve); if (releases.size === 2) started(); });
    }
    return original(input);
  };
  const operation = send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget', pickerVideoId: item.videoId });
  try {
    await bothStarted;
    assert.equal(edits.length, 0);
    releases.get('PLtarget')();
    await Promise.resolve();
    assert.equal(edits.length, 0);
    releases.get('WL')();
    const result = await operation;
    assert.equal(result.ok, true, result.error);
    assert.equal(mutationRequests.length, 1);
    assert.equal(reads.filter(command => command.playlistId === 'PLtarget').length, 2);
    assert.ok(reads.filter(command => command.playlistId === 'PLtarget').every(command => command.pickerVideoId === item.videoId));
  } finally { for (const release of releases.values()) release(); chrome.scripting.executeScript = original; }
});

for (const changed of ['WL', 'PLtarget']) test(`parallel preflight rejects changed account in ${changed} before edits`, async () => {
  reset();
  readResult = command => ({ ok: true, ...clone(playlists[command.playlistId]), fingerprint: command.playlistId === changed ? 'different-account' : fingerprints });
  const result = await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget', pickerVideoId: item.videoId });
  assert.equal(result.ok, false);
  assert.match(result.error, /account changed/);
  assert.equal(reads.length, 2);
  assert.equal(edits.length, 0);
  assert.equal(data.activeJob, undefined);
});

test('invalid transfer picker probe rejects before either preflight read', async () => {
  reset();
  const result = await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget', pickerVideoId: 'invalid' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Invalid video ID/);
  assert.equal(reads.length, 0);
  assert.equal(edits.length, 0);
});

test('paste refuses a different clipboard than the one reviewed', async () => {
  reset();
  await send({ type: 'QUEUE', kind: 'copy', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  const reviewedId = data.queue.id;
  await send({ type: 'QUEUE', kind: 'copy', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  const result = await send({ type: 'PASTE', targetId: 'PLtarget', expectedQueueId: reviewedId });
  assert.equal(result.ok, false);
  assert.match(result.error, /selection changed/);
  assert.equal(edits.length, 0);
});


test('post-add incomplete snapshot recovers without replaying the mutation', async () => {
  reset();
  let incomplete = 0;
  readResult = command => {
    if (command.playlistId === 'PLtarget' && edits.length && incomplete++ === 0) {
      return { ok: true, ...clone(playlists.PLtarget), complete: false, items: [] };
    }
  };
  const result = await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
  assert.equal(result.ok, true);
  assert.equal(result.job.phase, 'completed');
  assert.equal(edits.length, 1);
  assert.equal(playlists.PLtarget.items.length, 1);
  assert.equal(playlists.WL.items.length, 1);
  assert.equal(reads.filter(read => read.playlistId === 'PLtarget').length, 3);
});

test('persistently incomplete source exhausts bounded reads and prevents removal', async () => {
  reset(); playlists.WL.complete = false;
  const result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  assert.equal(result.ok, false);
  assert.match(result.error, /Could not fully read/);
  assert.equal(reads.length, 3);
  assert.equal(edits.length, 0);
  assert.equal(playlists.WL.items.length, 1);
});

test('account switch on an incomplete retry stops immediately without edits', async () => {
  reset();
  readResult = command => ({ ok: true, ...clone(playlists[command.playlistId]), complete: false,
    fingerprint: reads.length === 1 ? 'account-a' : 'account-b' });
  const result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  assert.equal(result.ok, false);
  assert.match(result.error, /account changed/);
  assert.equal(reads.length, 2);
  assert.equal(edits.length, 0);
});

test('failed authentication read is not retried', async () => {
  reset(); readResult = () => ({ ok: false, error: 'Sign in again.' });
  const result = await send({ type: 'READ', playlistId: 'WL' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Sign in again/);
  assert.equal(reads.length, 1);
});

test('remove requires editability and the exact reviewed occurrences', async () => {
  reset(); playlists.WL.editable = false;
  let result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  assert.equal(result.ok, false);
  assert.match(result.error, /not editable/);
  assert.equal(edits.length, 0);
  playlists.WL.editable = true;
  result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['missing'], expectedFingerprint: fingerprints });
  assert.equal(result.ok, false);
  assert.match(result.error, /selection changed/);
  assert.equal(edits.length, 0);
});

// A delete that follows "Select duplicates" or "Select unavailable videos" says so, and the worker
// checks that promise again on its own read before anything is journaled or sent.
const VIDEO_B = 'bbbbbbbbbbb';
const repeats = () => { playlists.WL.items = [{ ...item, setVideoId: 'first' }, { ...item, setVideoId: 'repeat' }, { ...item, setVideoId: 'again' }, { ...item, setVideoId: 'other', videoId: VIDEO_B }]; };
const untouchedByRefusal = (result, pattern) => {
  assert.equal(result.ok, false);
  assert.match(result.error, pattern);
  assert.deepEqual(edits, []);
  assert.equal(data.activeJob, undefined);
  assert.equal(data.history, undefined);
};
test('deleting picked duplicates is refused when it would remove a video\'s last copy', async () => {
  reset(); repeats();
  // The copy that was to stay was removed somewhere else after the pick.
  playlists.WL.items = playlists.WL.items.filter(entry => entry.setVideoId !== 'first');
  let result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['repeat', 'again'], basis: 'duplicates', expectedFingerprint: fingerprints });
  untouchedByRefusal(result, /^Nothing deleted: a video’s other copy is gone/);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), ['repeat', 'again', 'other']);
  // One of the two repeats is enough to keep the video: the user took the other out of the pick.
  result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['again'], basis: 'duplicates', expectedFingerprint: fingerprints });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), ['repeat', 'other']);
  // A video with a single entry is never a duplicate, whatever the page believed.
  result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['other'], basis: 'duplicates', expectedFingerprint: fingerprints });
  assert.equal(result.ok, false);
  assert.match(result.error, /^Nothing deleted/);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), ['repeat', 'other']);
});
test('deleting picked duplicates goes ahead while every video keeps an unselected copy', async () => {
  reset(); repeats();
  const result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['repeat', 'again'], basis: 'duplicates', expectedFingerprint: fingerprints });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.job.phase, 'completed');
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), ['first', 'other']);
  assert.equal(mutationRequests.length, 1);
});
test('deleting picked unavailable videos is refused when one is available again', async () => {
  reset();
  playlists.WL.items = [{ ...item, setVideoId: 'gone', playable: false }, { ...item, setVideoId: 'back', videoId: VIDEO_B, playable: true }, { ...item, setVideoId: 'plain', videoId: 'ccccccccccc' }];
  let result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['gone', 'back'], basis: 'unavailable', expectedFingerprint: fingerprints });
  untouchedByRefusal(result, /^Nothing deleted: a selected video is available again/);
  // Without a positive "unplayable" from the read, the entry does not count as unavailable.
  result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['plain'], basis: 'unavailable', expectedFingerprint: fingerprints });
  untouchedByRefusal(result, /^Nothing deleted/);
  result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['gone'], basis: 'unavailable', expectedFingerprint: fingerprints });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), ['back', 'plain']);
});
test('an unknown pick basis, or one on anything but a delete, is refused before any request', async () => {
  reset(); repeats();
  untouchedByRefusal(await send({ type: 'REMOVE', playlistId: 'WL', keys: ['repeat'], basis: 'everything', expectedFingerprint: fingerprints }), /Unsupported command/);
  untouchedByRefusal(await send({ type: 'REMOVE', playlistId: 'WL', keys: ['repeat'], basis: null, expectedFingerprint: fingerprints }), /Unsupported command/);
  untouchedByRefusal(await send({ type: 'SORT', playlistId: 'WL', keys: ['first', 'repeat'], sortBy: 'title', basis: 'duplicates', expectedFingerprint: fingerprints }), /Unsupported command/);
  // An ordinary delete, with no basis, is the user's own choice and may remove every copy.
  const result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['first', 'repeat', 'again'], expectedFingerprint: fingerprints });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), ['other']);
});
test('fifty removals use one mutation request and one verification read', async () => {
  reset();
  playlists.WL.items = Array.from({ length: 50 }, (_, index) => ({
    ...item, setVideoId: `set-${index}`, videoId: String(index).padStart(11, '0'), title: `Video ${index}`
  }));
  const result = await send({ type: 'REMOVE', playlistId: 'WL', keys: playlists.WL.items.map(entry => entry.setVideoId), expectedFingerprint: fingerprints });
  assert.equal(result.ok, true);
  assert.equal(playlists.WL.items.length, 0);
  assert.equal(mutationRequests.length, 1);
  assert.equal(mutationRequests[0].actions.length, 50);
  assert.equal(reads.filter(read => read.playlistId === 'WL').length, 2);
});


function pendingCopy(kind = 'copy') {
  data.activeJob = { id: 'pending', kind, sourceId: 'WL', targetId: 'PLtarget', fingerprint: fingerprints,
    items: [clone(item)], targetBefore: clone(playlists.PLtarget), copied: [], removed: [],
    phase: 'interrupted', error: 'Could not fully read', intent: { kind: 'add', videoId: item.videoId } };
}
for (const kind of ['copy', 'move']) {
  test(`read-only check reconciles a verified ${kind} without mutation`, async () => {
    reset(); pendingCopy(kind);
    playlists.PLtarget.items.push({ ...item, setVideoId: 'copied-one' });
    const result = await send({ type: 'CHECK_OPERATION' });
    assert.equal(result.ok, true);
    assert.equal(result.job.phase, kind === 'copy' ? 'completed' : 'ready_to_remove');
    assert.deepEqual(result.job.copied, ['one']);
    assert.equal(result.job.intent, null);
    assert.equal(result.job.error, undefined);
    assert.equal(edits.length, 0);
    assert.equal(playlists.WL.items.length, 1);
    if (kind === 'copy') {
      assert.equal(data.activeJob, null);
      assert.equal(data.history[0].phase, 'completed');
    } else assert.equal(data.activeJob.phase, 'ready_to_remove');
  });
}
for (const failure of ['missing copy', 'account mismatch', 'incomplete']) {
  test(`read-only check preserves saved job on ${failure}`, async () => {
    reset(); pendingCopy();
    const original = clone(data.activeJob);
    if (failure === 'account mismatch') fingerprints = 'account-b';
    if (failure === 'incomplete') playlists.PLtarget.complete = false;
    const result = await send({ type: 'CHECK_OPERATION' });
    assert.equal(result.ok, false);
    assert.deepEqual(data.activeJob, original);
    assert.equal(data.history, undefined);
    assert.equal(edits.length, 0);
  });
}

test('persistently incomplete post-add reads stop with one mutation and retained intent', async () => {
  reset();
  readResult = command => command.playlistId === 'PLtarget' && edits.length
    ? { ok: true, ...clone(playlists.PLtarget), complete: false, items: [] } : undefined;
  const result = await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Could not fully read/);
  assert.equal(edits.length, 1);
  assert.equal(playlists.PLtarget.items.length, 1);
  assert.equal(playlists.WL.items.length, 1);
  assert.equal(data.activeJob.phase, 'interrupted');
  assert.equal(data.activeJob.intent.kind, 'add_batch');
  assert.equal(reads.filter(read => read.playlistId === 'PLtarget').length, 4);
});

for (const identity of ['missing account', 'wrong playlist']) {
  test(`incomplete read with ${identity} stops without retrying`, async () => {
    reset();
    readResult = () => ({ ok: true, ...clone(playlists.WL), complete: false,
      ...(identity === 'missing account' ? { fingerprint: '' } : { playlistId: 'PLother' }) });
    const result = await send({ type: 'READ', playlistId: 'WL' });
    assert.equal(result.ok, false);
    assert.match(result.error, identity === 'missing account' ? /Cannot identify/ : /playlist changed/);
    assert.equal(reads.length, 1);
    assert.equal(edits.length, 0);
  });
}

 test('reviewed delete archives an interrupted copy without losing its queue', async () => {
  reset(); pendingCopy(); data.queue = { id: 'saved-copy', kind: 'copy', items: [clone(item)] };
  const result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  assert.equal(result.ok, true); assert.equal(playlists.WL.items.length, 0);
  assert.equal(data.history[1].id, 'pending'); assert.equal(data.history[1].phase, 'stopped');
  assert.equal(data.queue.id, 'saved-copy'); assert.equal(edits.length, 1);
 });
 test('invalid delete preserves the interrupted copy unchanged', async () => {
  reset(); pendingCopy(); const original = clone(data.activeJob);
  const result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['missing'], expectedFingerprint: fingerprints });
  assert.equal(result.ok, false); assert.deepEqual(data.activeJob, original); assert.equal(edits.length, 0);
 });
 test('delete cannot bypass an unfinished move', async () => {
  reset(); pendingCopy('move');
  const result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  assert.equal(result.ok, false); assert.equal(edits.length, 0);
 });
 test('delete retries a stale read without replaying removal', async () => {
  reset(); const original = clone(playlists.WL); let stale = 0;
  readResult = command => command.playlistId === 'WL' && edits.length && stale++ < 2 ? { ok: true, ...original } : undefined;
  const result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  assert.equal(result.ok, true); assert.equal(edits.length, 1); assert.equal(playlists.WL.items.length, 0);
  assert.equal(data.performanceLog[0].stages.verification_wait.calls, 2);
 });
for (const problem of ['wrong job', 'removal started', 'batch removal started', 'extra copies']) test(`copy recheck rejects ${problem}`, async () => {
  reset(); pendingCopy('move'); playlists.PLtarget.items.push({ ...item, setVideoId: 'copy-one' });
  if (problem === 'removal started') data.activeJob.intent = { kind: 'remove', setVideoId: 'one' };
  if (problem === 'batch removal started') data.activeJob.intent = { kind: 'remove_batch', setVideoIds: ['one'], batchSize: 1 };
  if (problem === 'extra copies') playlists.PLtarget.items.push({ ...item, setVideoId: 'copy-two' });
  const original = clone(data.activeJob);
  const result = await send({ type: 'CHECK_OPERATION', jobId: problem === 'wrong job' ? 'different' : 'pending' });
  assert.equal(result.ok, false); assert.deepEqual(data.activeJob, original); assert.equal(edits.length, 0);
 });

test('finish move uses the current source snapshot and preserves newly added videos', async () => {
  reset();
  const copied = await send({ type: 'TRANSFER', kind: 'move', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
  assert.equal(copied.ok, true);
  playlists.WL.items.unshift({ ...item, setVideoId: 'unrelated', videoId: 'lmnopqrstuv' });
  const result = await send({ type: 'FINISH_MOVE', jobId: copied.job.id });
  assert.equal(result.ok, true);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), ['unrelated']);
  assert.equal(payload(data.history[0], 'sourceBefore').items.length, 1);
  assert.equal(payload(data.history[0], 'removalBefore').items.length, 2);
});

// The store refuses a write the way Chrome does when it is full: the whole write, nothing kept.
async function withFullStore(refuses, work) {
  const set = chrome.storage.local.set;
  let writes = 0;
  chrome.storage.local.set = async update => { if (refuses(update, ++writes)) throw new Error('QUOTA_BYTES quota exceeded'); return set(update); };
  try { return await work(); } finally { chrome.storage.local.set = set; }
}
const STORAGE_FULL_TEXT = 'Storage is full. Clear the operation history, then try again.';
const readyMove = async () => {
  reset();
  // An earlier operation sits in the history, to be cleared when the store fills.
  playlists.WL.items.push({ ...item, setVideoId: 'spare', videoId: 'lmnopqrstuv' });
  assert.equal((await send({ type: 'REMOVE', playlistId: 'WL', keys: ['spare'], expectedFingerprint: fingerprints })).ok, true);
  const copied = await send({ type: 'TRANSFER', kind: 'move', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
  assert.equal(copied.job.phase, 'ready_to_remove');
  return { id: copied.job.id, sent: mutationRequests.length };
};
for (const [name, refuses] of [
  // The read of the source taken for the removal is the large write; it comes with the first journal entry.
  ['the backup for the removal does not fit', update => Object.keys(update).some(key => key.endsWith(':removalBefore'))],
  ['the first write of the finish does not fit', (update, writes) => writes === 1],
  ['nothing more fits at all', () => true]
]) test(`a finish-move that fills the store before removing anything stays ready: ${name}`, async () => {
  const { id, sent } = await readyMove();
  const full = await withFullStore(refuses, () => send({ type: 'FINISH_MOVE', jobId: id }));
  assert.deepEqual([full.ok, full.error, full.jobId], [false, STORAGE_FULL_TEXT, id]);
  // Nothing was asked of YouTube, and the move is where it was: copies verified, originals kept.
  assert.equal(mutationRequests.length, sent);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), ['one']);
  assert.deepEqual([data.activeJob.id, data.activeJob.phase, data.activeJob.intent, data.activeJob.removed, data.activeJob.error], [id, 'ready_to_remove', null, [], undefined]);
  assert.equal(data.activeJob.payloadRefs.removalBefore, undefined);
  // What the message says to do now works.
  assert.equal((await send({ type: 'CLEAR_HISTORY' })).ok, true);
  const finished = await send({ type: 'FINISH_MOVE', jobId: id });
  assert.equal(finished.ok, true, finished.error);
  assert.equal(finished.job.phase, 'completed');
  assert.deepEqual(playlists.WL.items, []);
  assert.equal(payload(data.history[0], 'removalBefore').items.length, 1);
  assert.equal(mutationRequests.length, sent + 1);
});
for (const [name, lasting] of [['once', false], ['and stays full', true]]) test(`a store that fills after a removal was sent never puts the move back to ready: ${name}`, async () => {
  const { id, sent } = await readyMove();
  let failed = false;
  // The journal entry is written and the removal goes out; the write that records it is refused.
  const full = await withFullStore(() => mutationRequests.length > sent && (lasting || !failed) && (failed = true), () => send({ type: 'FINISH_MOVE', jobId: id }));
  assert.equal(full.ok, false);
  assert.equal(full.error, STORAGE_FULL_TEXT);
  assert.equal(mutationRequests.length, sent + 1);
  assert.deepEqual(playlists.WL.items, []);
  assert.equal(data.activeJob.id, id);
  assert.equal(data.activeJob.phase, lasting ? 'removing' : 'interrupted');
  if (lasting) assert.deepEqual(data.activeJob.intent, { kind: 'remove_batch', setVideoIds: ['one'], batchSize: 1 });
  // It is not offered as a move that is ready to finish, and nothing is sent again.
  assert.equal((await send({ type: 'CLEAR_HISTORY' })).ok, true);
  const again = await send({ type: 'FINISH_MOVE', jobId: id });
  assert.deepEqual([again.ok, again.error], [false, 'There is no verified move to finish.']);
  const check = await send({ type: 'CHECK_OPERATION', jobId: id });
  assert.equal(check.ok, false);
  assert.equal(mutationRequests.length, sent + 1);
});
test('when even putting the move back does not fit, checking the saved move recovers it', async () => {
  const { id, sent } = await readyMove();
  // The first write (the finish has begun) fits; nothing after it does.
  const full = await withFullStore((update, writes) => writes > 1, () => send({ type: 'FINISH_MOVE', jobId: id }));
  assert.deepEqual([full.ok, full.error, full.jobId], [false, STORAGE_FULL_TEXT, id]);
  assert.equal(mutationRequests.length, sent);
  // No removal was journaled, so the check that reads the destination again may make it ready.
  assert.deepEqual([data.activeJob.phase, data.activeJob.intent, data.activeJob.removed], ['removing', null, []]);
  assert.equal((await send({ type: 'CLEAR_HISTORY' })).ok, true);
  const check = await send({ type: 'CHECK_OPERATION', jobId: id });
  assert.equal(check.ok, true, check.error);
  assert.equal(data.activeJob.phase, 'ready_to_remove');
  assert.equal((await send({ type: 'FINISH_MOVE', jobId: id })).ok, true);
  assert.deepEqual(playlists.WL.items, []);
});
test('a finish-move that fails for another reason before removing is still interrupted', async () => {
  const { id, sent } = await readyMove();
  const set = chrome.storage.local.set;
  let writes = 0;
  chrome.storage.local.set = async update => { if (++writes === 2) throw new Error('The disk is on fire.'); return set(update); };
  let result;
  try { result = await send({ type: 'FINISH_MOVE', jobId: id }); } finally { chrome.storage.local.set = set; }
  assert.deepEqual([result.ok, result.error], [false, 'The disk is on fire.']);
  assert.equal(mutationRequests.length, sent);
  assert.equal(data.activeJob.phase, 'interrupted');
});

for (const change of ['missing', 'replaced']) test(`finish move stops before mutation when a source occurrence is ${change}`, async () => {
  reset();
  const copied = await send({ type: 'TRANSFER', kind: 'move', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
  if (change === 'missing') playlists.WL.items = [];
  else playlists.WL.items[0].videoId = 'lmnopqrstuv';
  const result = await send({ type: 'FINISH_MOVE', jobId: copied.job.id });
  assert.equal(result.ok, false);
  assert.match(result.error, /selection changed|source entry changed/);
  assert.equal(mutationRequests.length, 1);
  assert.equal(data.activeJob.removed.length, 0);
});

test('reorder selection uses one batch, keeps all occurrences, and archives the backup', async () => {
  reset();
  playlists.WL.items = ['first', 'second', 'third', 'fourth'].map(setVideoId => ({ ...item, setVideoId }));
  const expectedOrder = playlists.WL.items.map(entry => entry.setVideoId);
  const result = await send({ type: 'REORDER', playlistId: 'WL', keys: ['fourth', 'second'], expectedFingerprint: fingerprints, expectedOrder, position: 'top' });
  assert.equal(result.ok, true);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), ['second', 'fourth', 'first', 'third']);
  assert.equal(mutationRequests.length, 1);
  assert.equal(mutationRequests[0].actions.length, 2);
  assert.equal(reads.length, 2);
  assert.equal(data.activeJob, null);
  assert.deepEqual(payload(data.history[0], 'sourceBefore').items.map(entry => entry.setVideoId), expectedOrder);
});

for (const problem of ['stale order', 'not editable', 'cannot reorder', 'selected target', 'account']) test(`reorder rejects ${problem} before any request`, async () => {
  reset(); playlists.WL.items.push({ ...item, setVideoId: 'two' });
  const args = { type: 'REORDER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, expectedOrder: ['one', 'two'], position: 'bottom' };
  if (problem === 'stale order') args.expectedOrder.reverse();
  if (problem === 'not editable') playlists.WL.editable = false;
  if (problem === 'cannot reorder') playlists.WL.canReorder = false;
  if (problem === 'selected target') { args.position = 'before'; args.beforeId = 'one'; }
  if (problem === 'account') args.expectedFingerprint = 'different';
  const result = await send(args);
  assert.equal(result.ok, false);
  assert.equal(mutationRequests.length, 0);
  assert.equal(data.activeJob, undefined);
});

test('sort batches a reverse playlist and keeps every duplicate occurrence', async () => {
  reset();
  playlists.WL.items = Array.from({ length: 101 }, (_, index) => ({ ...item, setVideoId: `entry-${index}`, title: String(100 - index).padStart(3, '0') }));
  const keys = playlists.WL.items.map(entry => entry.setVideoId);
  const result = await send({ type: 'SORT', playlistId: 'WL', keys, expectedFingerprint: fingerprints, sortBy: 'title', descending: false });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), [...keys].reverse());
  assert.deepEqual(mutationRequests.map(request => request.actions.length), [50, 50]);
  assert.equal(reads.length, 3); // fresh source + one exact verification per batch
  assert.equal(payload(data.history[0], 'sourceBefore').items.length, 101);
  assert.equal(data.history[0].phase, 'completed');
});
test('already sorted playlist completes without mutation or redundant reread', async () => {
  reset();
  const result = await send({ type: 'SORT', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, sortBy: 'title' });
  assert.equal(result.ok, true, result.error); assert.equal(edits.length, 0); assert.equal(reads.length, 1);
});
for (const scattered of [false, true]) test(`sort only selected occurrences ${scattered ? 'at the top when scattered' : 'in place when consecutive'}`, async () => {
  reset();
  playlists.WL.items = ['Other Z', 'B', 'A', 'C', 'Other A'].map((title, index) => ({ ...item, title, setVideoId: `entry-${index}` }));
  const original = playlists.WL.items.map(entry => entry.setVideoId);
  const keys = scattered ? ['entry-3', 'entry-1'] : ['entry-3', 'entry-1', 'entry-2'];
  const result = await send({ type: 'SORT', playlistId: 'WL', keys, expectedOrder: original, expectedFingerprint: fingerprints, sortBy: 'title' });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), scattered
    ? ['entry-3', 'entry-1', 'entry-0', 'entry-2', 'entry-4']
    : ['entry-0', 'entry-3', 'entry-1', 'entry-2', 'entry-4']);
  assert.equal(result.job.items.length, keys.length);
  assert.equal(result.job.descending, true);
  assert.deepEqual(result.job.sourceBefore.items.map(entry => entry.setVideoId), original);
  assert.ok(edits.every(edit => edit.action.action === 'ACTION_MOVE_VIDEO_AFTER'));
});
test('sort rejects changed playlist order before editing or saving a job', async () => {
  reset();
  playlists.WL.items = [item, { ...item, setVideoId: 'two', title: 'Second' }];
  const result = await send({ type: 'SORT', playlistId: 'WL', keys: ['one'], expectedOrder: ['two', 'one'], expectedFingerprint: fingerprints, sortBy: 'title' });
  assert.equal(result.ok, false);
  assert.match(result.error, /order changed/);
  assert.equal(edits.length, 0);
  assert.equal(data.activeJob, undefined);
});
test('routine status omits immutable backups; detailed recovery keeps their exact contents', async () => {
  reset();
  const backup = { ...playlists.WL, items: Array.from({ length: 1000 }, (_, i) => ({ ...item, setVideoId: `entry-${i}` })) };
  data.activeJob = { id: 'saved', kind: 'copy', phase: 'interrupted', items: [item], sourceBefore: backup, targetBefore: backup, desiredIds: backup.items.map(entry => entry.setVideoId) };
  data.queue = { items: [item], sourceBefore: backup };
  data.history = Array.from({ length: 10 }, () => clone(data.activeJob)); data.historyCount = 10;
  const compact = await send({ type: 'STATUS' }), full = await send({ type: 'STATUS', detailed: true });
  assert.equal(compact.historyCount, 10); assert.equal(compact.history, undefined);
  assert.equal(compact.activeJob.sourceBefore.items, undefined);
  assert.equal(compact.queue.items.length, 1);
  assert.deepEqual(full.activeJob.sourceBefore, backup);
  assert.deepEqual(full.history[0].targetBefore, backup);
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length / 100);
  assert.deepEqual(data.activeJob.sourceBefore, backup);
});
test('natural descending sort preserves the source order of equal titles', async () => {
  reset();
  playlists.WL.items = ['Episode 2', 'episode 2', 'Episode 10', 'Episode 1'].map((title, index) => ({ ...item, title, setVideoId: `entry-${index}` }));
  const result = await send({ type: 'SORT', playlistId: 'WL', keys: playlists.WL.items.map(entry => entry.setVideoId), expectedFingerprint: fingerprints, sortBy: 'title', descending: true });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), ['entry-2', 'entry-0', 'entry-1', 'entry-3']);
});

test('stop during an edit verifies that batch and never sends the next batch', async () => {
  reset();
  playlists.WL.items = Array.from({ length: 51 }, (_, i) => ({ ...item, setVideoId: `entry-${i}` }));
  const original = chrome.scripting.executeScript;
  let release, began;
  const started = new Promise(resolve => { began = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  chrome.scripting.executeScript = async input => {
    const response = await original(input);
    if (input.args[0].type === 'edit') { began(); await gate; }
    return response;
  };
  try {
    const operation = send({ type: 'TRANSFER', playlistId: 'WL', keys: playlists.WL.items.map(entry => entry.setVideoId), expectedFingerprint: fingerprints, targetId: 'PLtarget' });
    await started;
    const stopped = await send({ type: 'STOP', jobId: data.activeJob.id });
    assert.equal(stopped.ok, true); release();
    const result = await operation;
    assert.equal(result.stopped, true); assert.equal(result.job.phase, 'stopped');
    assert.equal(result.job.copied.length, 50); assert.equal(result.job.intent, null);
    assert.equal(mutationRequests.length, 1); assert.equal(playlists.WL.items.length, 51);
    const stored = await send({ type: 'STATUS', detailed: true });
    assert.equal(stored.activeJob.sourceBefore.items.length, 51);
    assert.equal(stored.activeJob.items.length, 51);
    assert.equal((await send({ type: 'STOP', jobId: data.activeJob.id })).ok, false);
  } finally { release(); chrome.scripting.executeScript = original; }
});
test('stop cannot turn an unverified batch into a successful stop', async () => {
  reset();
  const original = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async input => {
    const response = await original(input);
    if (input.args[0].type === 'edit') {
      await send({ type: 'STOP', jobId: data.activeJob.id });
      fingerprints = 'changed-account';
    }
    return response;
  };
  try {
    const result = await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
    assert.equal(result.ok, false); assert.equal(data.activeJob.phase, 'interrupted');
    assert.equal(data.activeJob.intent.kind, 'add_batch'); assert.equal(mutationRequests.length, 1);
  } finally { chrome.scripting.executeScript = original; }
});
test('stop during a sort lets the batch in flight finish and be verified, then leaves a job recovery can close', async () => {
  reset();
  // 120 titles in ascending order sorted descending: 119 moves, so three batches.
  playlists.WL.items = Array.from({ length: 120 }, (_, i) => ({ ...item, title: `Title ${String(i).padStart(3, '0')}`, setVideoId: `entry-${i}` }));
  const before = playlists.WL.items.map(entry => entry.setVideoId), keys = [...before];
  const original = chrome.scripting.executeScript;
  let release, began, finished = false;
  const started = new Promise(resolve => { began = resolve; }), gate = new Promise(resolve => { release = resolve; });
  chrome.scripting.executeScript = async input => {
    if (input.args[0].type !== 'edit') return original(input);
    began(); await gate;
    const response = await original(input); finished = true;
    return response;
  };
  try {
    const operation = send({ type: 'SORT', playlistId: 'WL', keys, expectedOrder: keys, expectedFingerprint: fingerprints, sortBy: 'title', descending: true });
    await started;
    // The request is in flight and nothing has been applied yet. Stop is accepted, not acted on.
    assert.equal(data.activeJob.phase, 'sorting'); assert.equal(data.activeJob.intent.kind, 'reorder_batch');
    assert.equal((await send({ type: 'STOP', jobId: 'someone-else' })).ok, false);
    assert.equal((await send({ type: 'STOP', jobId: data.activeJob.id })).ok, true);
    assert.equal(finished, false); assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId), before);
    release();
    const result = await operation;
    assert.equal(result.ok, true, result.error); assert.equal(result.stopped, true);
    assert.equal(finished, true); assert.equal(mutationRequests.length, 1); assert.equal(edits.length, 50);
    // That one batch was applied and verified by a re-read; the journal says exactly that.
    assert.equal(data.activeJob.phase, 'stopped'); assert.equal(data.activeJob.intent, null);
    assert.equal(data.activeJob.reordered.length, 50); assert.equal(data.activeJob.plannedMoves, 119); assert.equal(data.activeJob.stopRequested, true);
    assert.deepEqual(playlists.WL.items.slice(0, 50).map(entry => entry.setVideoId), before.slice(-50).reverse());
    assert.deepEqual(playlists.WL.items.map(entry => entry.setVideoId).sort(), [...before].sort());
    // Recovery as it already works: the stopped job blocks new edits until it is closed, and its backup is whole.
    const blocked = await send({ type: 'SORT', playlistId: 'WL', keys, expectedFingerprint: fingerprints, sortBy: 'title', descending: true });
    assert.equal(blocked.ok, false); assert.match(blocked.error, /Review or stop the saved operation/); assert.equal(mutationRequests.length, 1);
    const detailed = await send({ type: 'STATUS', detailed: true });
    assert.deepEqual(detailed.activeJob.sourceBefore.items.map(entry => entry.setVideoId), before);
    assert.equal((await send({ type: 'DISMISS', jobId: data.activeJob.id })).ok, true);
    assert.equal(data.activeJob, null); assert.equal(data.history[0].kind, 'sort'); assert.equal(data.history[0].phase, 'stopped');
    assert.equal(mutationRequests.length, 1);
  } finally { release(); chrome.scripting.executeScript = original; }
});
// Undo last sort. `sorted()` leaves a finished whole-playlist sort in history.
const titled = count => Array.from({ length: count }, (_, i) => ({ ...item, videoId: `v${String(i).padStart(10, '0')}`, title: `Title ${String(i).padStart(3, '0')}`, setVideoId: `entry-${i}` }));
const order = () => playlists.WL.items.map(entry => entry.setVideoId);
async function sorted(count = 60) {
  reset(); playlists.WL.items = titled(count);
  const before = order();
  const result = await send({ type: 'SORT', playlistId: 'WL', keys: before, expectedOrder: before, expectedFingerprint: fingerprints, sortBy: 'title', descending: true });
  assert.equal(result.ok, true, result.error); assert.deepEqual(order(), [...before].reverse());
  edits = []; mutationRequests = []; reads = [];
  return { before, sortId: result.job.id };
}
const undo = (sortId, extra = {}) => send({ type: 'UNDO_SORT', playlistId: 'WL', jobId: sortId, expectedFingerprint: fingerprints, ...extra });
function untouched(history) { assert.equal(edits.length, 0); assert.equal(mutationRequests.length, 0); assert.equal(data.activeJob, null); assert.equal(data.history.length, history); }
test('undo last sort restores the earlier order as an ordinary journaled reorder', async () => {
  const { before, sortId } = await sorted(60);
  assert.deepEqual(data.undoSort, { jobId: sortId, playlistId: 'WL' });
  assert.deepEqual((await send({ type: 'STATUS' })).undoSort, { jobId: sortId, playlistId: 'WL' });
  // Every edit must find its batch already journaled, exactly like a sort.
  const original = chrome.scripting.executeScript, journal = [];
  chrome.scripting.executeScript = async input => {
    if (input.args[0].type === 'edit') journal.push({ kind: data.activeJob?.kind, phase: data.activeJob?.phase, intent: data.activeJob?.intent?.kind, size: data.activeJob?.intent?.batchSize, sent: input.args[0].actions.length, account: input.args[0].expectedFingerprint });
    return original(input);
  };
  let result;
  try { result = await undo(sortId); } finally { chrome.scripting.executeScript = original; }
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(order(), before);
  assert.deepEqual(journal, [{ kind: 'reorder', phase: 'reordering', intent: 'reorder_batch', size: 50, sent: 50, account: fingerprints }, { kind: 'reorder', phase: 'reordering', intent: 'reorder_batch', size: 9, sent: 9, account: fingerprints }]);
  assert.ok(edits.every(edit => edit.action.action === 'ACTION_MOVE_VIDEO_AFTER')); assert.equal(edits.length, 59);
  // One fresh read to plan from, then one verification read per batch.
  assert.equal(reads.length, 3); assert.ok(reads.every(read => read.playlistId === 'WL'));
  assert.equal(result.job.kind, 'reorder'); assert.equal(result.job.phase, 'completed'); assert.equal(result.job.restores, sortId);
  assert.equal(data.activeJob, null); assert.equal(data.history.length, 2);
  assert.equal(data.history[0].restores, sortId); assert.equal(data.history[1].id, sortId);
  // Its own backup is the sorted order it started from, so nothing is lost by undoing.
  assert.deepEqual(payload(data.history[0], 'sourceBefore').items.map(entry => entry.setVideoId), [...before].reverse());
  // An undo is not itself a sort: there is nothing further to undo.
  assert.equal(data.undoSort, null); assert.equal((await send({ type: 'STATUS' })).undoSort, null);
  const again = await undo(sortId);
  assert.equal(again.ok, false); assert.match(again.error, /most recent/); assert.equal(edits.length, 59);
});
for (const change of ['added', 'removed', 'replaced']) test(`undo last sort refuses when a video was ${change} after the sort`, async () => {
  const { sortId } = await sorted(12);
  if (change === 'added') playlists.WL.items.push({ ...item, videoId: 'zzzzzzzzzzz', setVideoId: 'entry-new' });
  if (change === 'removed') playlists.WL.items.splice(3, 1);
  if (change === 'replaced') playlists.WL.items[3] = { ...playlists.WL.items[3], setVideoId: 'entry-other' };
  const current = order();
  const result = await undo(sortId);
  assert.equal(result.ok, false); assert.match(result.error, /added to or removed from this playlist after the sort/);
  assert.deepEqual(order(), current); untouched(1);
  // The sort stays undoable in principle; nothing was consumed by the refusal.
  assert.deepEqual(data.undoSort, { jobId: sortId, playlistId: 'WL' });
});
test('undo last sort checks the account on the request and on the fresh read', async () => {
  const { sortId } = await sorted(12);
  const stale = await undo(sortId, { expectedFingerprint: 'account-b' });
  assert.equal(stale.ok, false); assert.match(stale.error, /account changed/); assert.equal(reads.length, 0); untouched(1);
  const missing = await undo(sortId, { expectedFingerprint: undefined });
  assert.equal(missing.ok, false); assert.match(missing.error, /account changed/); untouched(1);
  fingerprints = 'account-b';
  const switched = await send({ type: 'UNDO_SORT', playlistId: 'WL', jobId: sortId, expectedFingerprint: 'account-a' });
  assert.equal(switched.ok, false); assert.match(switched.error, /account changed/); untouched(1);
});
test('undo last sort applies only to the most recent operation, on its own playlist', async () => {
  const { sortId } = await sorted(12);
  for (const [extra, pattern] of [[{ jobId: undefined }, /most recent/], [{ jobId: 'unknown' }, /most recent/], [{ playlistId: 'PLtarget' }, /Open the sorted playlist/]]) {
    const result = await undo(sortId, extra);
    assert.equal(result.ok, false); assert.match(result.error, pattern); assert.equal(reads.length, 0); untouched(1);
  }
  for (const flag of ['editable', 'canReorder']) {
    playlists.WL[flag] = false;
    const result = await undo(sortId);
    assert.equal(result.ok, false); untouched(1);
    playlists.WL[flag] = true;
  }
  // Anything else the extension does afterwards ends the offer.
  const copied = await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['entry-0'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
  assert.equal(copied.ok, true, copied.error); assert.equal(data.undoSort, null);
  const sent = mutationRequests.length, sortedOrder = order();
  const late = await undo(sortId);
  assert.equal(late.ok, false); assert.match(late.error, /most recent/);
  assert.equal(mutationRequests.length, sent); assert.deepEqual(order(), sortedOrder);
});
test('undo last sort makes no job when the earlier order is already back, and none without its backup', async () => {
  const { before, sortId } = await sorted(12);
  const byId = new Map(playlists.WL.items.map(entry => [entry.setVideoId, entry]));
  playlists.WL.items = before.map(id => byId.get(id));
  const same = await undo(sortId);
  assert.equal(same.ok, true, same.error); assert.equal(same.unchanged, true); assert.equal(same.job, undefined); untouched(1);
  playlists.WL.items.reverse();
  delete data[data.history[0].payloadRefs.sourceBefore];
  const lost = await undo(sortId);
  assert.equal(lost.ok, false); assert.match(lost.error, /backup is missing/); untouched(1);
  // A record that never had a separate backup and carries no order either is refused the same way.
  delete data.history[0].payloadRefs.sourceBefore;
  const bare = await undo(sortId);
  assert.equal(bare.ok, false); assert.match(bare.error, /backup is missing/); untouched(1);
});
test('a sort that moved nothing leaves nothing to undo, and clearing history withdraws the offer', async () => {
  reset(); playlists.WL.items = titled(5);
  const keys = order();
  const noop = await send({ type: 'SORT', playlistId: 'WL', keys, expectedFingerprint: fingerprints, sortBy: 'title', descending: false });
  assert.equal(noop.ok, true, noop.error); assert.equal(edits.length, 0); assert.equal(data.undoSort, null);
  const refused = await undo(noop.job.id);
  assert.equal(refused.ok, false); assert.match(refused.error, /most recent/);
  const { sortId } = await sorted(5);
  assert.equal(data.undoSort.jobId, sortId);
  assert.equal((await send({ type: 'CLEAR_HISTORY' })).ok, true);
  assert.equal(data.undoSort, null);
  const gone = await undo(sortId);
  assert.equal(gone.ok, false); assert.match(gone.error, /most recent/); assert.equal(edits.length, 0);
});
test('undo last sort also returns a stopped sort to where it started, and can itself be stopped between batches', async () => {
  reset(); playlists.WL.items = titled(120);
  const before = order(), original = chrome.scripting.executeScript;
  // Stop the sort while its first batch is in flight, then close the stopped job.
  let stopped = false;
  chrome.scripting.executeScript = async input => {
    if (input.args[0].type === 'edit' && !stopped) { stopped = true; await send({ type: 'STOP', jobId: data.activeJob.id }); }
    return original(input);
  };
  let sort;
  try { sort = await send({ type: 'SORT', playlistId: 'WL', keys: before, expectedOrder: before, expectedFingerprint: fingerprints, sortBy: 'title', descending: true }); }
  finally { chrome.scripting.executeScript = original; }
  assert.equal(sort.stopped, true); assert.equal(data.activeJob.reordered.length, 50); assert.notDeepEqual(order(), before);
  assert.equal(data.undoSort, undefined);
  // A job waiting for review blocks an undo like any other edit.
  const waiting = await undo(sort.job.id);
  assert.equal(waiting.ok, false); assert.match(waiting.error, /Review or stop the saved operation/); assert.equal(mutationRequests.length, 1);
  await send({ type: 'DISMISS', jobId: sort.job.id });
  assert.deepEqual(data.undoSort, { jobId: sort.job.id, playlistId: 'WL' });
  // Stop the undo the same way: its in-flight batch is verified and the job waits for review.
  edits = []; mutationRequests = []; stopped = false;
  chrome.scripting.executeScript = async input => {
    if (input.args[0].type === 'edit' && !stopped) { stopped = true; assert.equal((await send({ type: 'STOP', jobId: data.activeJob.id })).ok, true); }
    return original(input);
  };
  let halted;
  try {
    // Reverse first so the way back needs more than one batch.
    playlists.WL.items.reverse();
    halted = await undo(sort.job.id);
  } finally { chrome.scripting.executeScript = original; }
  assert.equal(halted.ok, true, halted.error); assert.equal(halted.stopped, true); assert.equal(mutationRequests.length, 1);
  assert.equal(data.activeJob.kind, 'reorder'); assert.equal(data.activeJob.phase, 'stopped'); assert.equal(data.activeJob.intent, null);
  assert.equal(data.activeJob.reordered.length, 50);
  assert.deepEqual(order().sort(), [...before].sort());
  await send({ type: 'DISMISS', jobId: data.activeJob.id });
  assert.equal(data.undoSort, null);
});
test('reverse and shuffle run as sorts: one planned order, journaled, verified, and undoable', async () => {
  reset(); playlists.WL.items = titled(70);
  const before = order();
  const reversed = await send({ type: 'SORT', playlistId: 'WL', keys: before, expectedOrder: before, expectedFingerprint: fingerprints, sortBy: 'reverse' });
  assert.equal(reversed.ok, true, reversed.error); assert.deepEqual(order(), [...before].reverse());
  assert.equal(data.history[0].kind, 'sort'); assert.equal(data.history[0].sortBy, 'reverse');
  const random = Math.random; let draws = 0;
  // A fixed sequence stands in for chance so the planned order can be checked exactly.
  Math.random = () => { draws++; return (draws * 37 % 100) / 100; };
  let shuffled;
  const current = order(); edits = []; mutationRequests = [];
  try { shuffled = await send({ type: 'SORT', playlistId: 'WL', keys: current, expectedOrder: current, expectedFingerprint: fingerprints, sortBy: 'shuffle' }); }
  finally { Math.random = random; }
  assert.equal(shuffled.ok, true, shuffled.error);
  // Chance was consulted once, while planning; verification and later batches reuse that plan.
  assert.equal(draws, 69);
  assert.deepEqual(order(), payload(data.history[0], 'desiredIds'));
  assert.notDeepEqual(order(), current); assert.deepEqual(order().sort(), [...before].sort());
  assert.equal(mutationRequests.length, Math.ceil(edits.length / 50)); assert.ok(mutationRequests.every(request => request.actions.length <= 50));
  assert.equal(data.history[0].sortBy, 'shuffle'); assert.deepEqual(data.undoSort, { jobId: shuffled.job.id, playlistId: 'WL' });
  const undone = await undo(shuffled.job.id);
  assert.equal(undone.ok, true, undone.error); assert.deepEqual(order(), current);
  const unknown = await send({ type: 'SORT', playlistId: 'WL', keys: current, expectedFingerprint: fingerprints, sortBy: 'random' });
  assert.equal(unknown.ok, false); assert.equal(data.activeJob, null);
});
test('performance stores bounded measured stages without playlist contents', async () => {
  reset();
  await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
  const report = await send({ type: 'PERFORMANCE' }), timing = report.entries[0];
  assert.equal(timing.kind, 'copy'); assert.equal(timing.phase, 'completed');
  assert.equal(timing.stages.load.calls, 2); assert.equal(timing.stages.edit.calls, 1);
  assert.equal(timing.stages.verification.calls, 1); assert.equal(timing.stages.storage.calls, 5);
  assert.ok(timing.elapsedMs >= 0);
  assert.equal(JSON.stringify(report).includes(item.videoId), false);
  assert.equal((await send({ type: 'STOP', jobId: 'wrong' })).ok, false);
});
test('stop before the first batch performs no edits and retains the backup', async () => {
  reset();
  const original = chrome.storage.local.set;
  chrome.storage.local.set = async update => {
    await original(update);
    if (update.activeJob?.phase === 'copying' && !update.activeJob.intent) await send({ type: 'STOP', jobId: update.activeJob.id });
  };
  try {
    const result = await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
    assert.equal(result.stopped, true); assert.equal(edits.length, 0);
    assert.equal(payload(data.activeJob, 'sourceBefore').items.length, 1);
  } finally { chrome.storage.local.set = original; }
});
test('stale finish request preserves a pending move, and a new finish clears its old stop flag', async () => {
  reset();
  await send({ type: 'TRANSFER', kind: 'move', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
  data.activeJob.stopRequested = true;
  const before = clone(data.activeJob);
  const stale = await send({ type: 'FINISH_MOVE', jobId: 'stale' });
  assert.equal(stale.ok, false); assert.deepEqual(data.activeJob, before);
  const result = await send({ type: 'FINISH_MOVE', jobId: data.activeJob.id });
  assert.equal(result.ok, true, result.error); assert.equal(result.job.stopRequested, false);
});
test('view reconciliation checks the saved account and uses a fresh read without edits', async () => {
  reset();
  const done = await send({ type: 'SORT', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, sortBy: 'title' });
  const original = chrome.scripting.executeScript;
  let injected = 0;
  chrome.scripting.executeScript = async input => {
    if (input.func.name === 'youtubeRefresh') { injected++; assert.equal(input.args[0].after.playlistId, 'WL'); return [{ result: { updated: true } }]; }
    return original(input);
  };
  try {
    const wrong = await send({ type: 'SYNC_VIEW', jobId: done.job.id, playlistId: 'WL', expectedFingerprint: 'other' });
    assert.equal(wrong.updated, false); assert.equal(injected, 0);
    const synced = await send({ type: 'SYNC_VIEW', jobId: done.job.id, playlistId: 'WL', expectedFingerprint: fingerprints });
    assert.equal(synced.updated, true); assert.equal(synced.snapshot.items.length, 1);
    assert.equal(injected, 1); assert.equal(edits.length, 0);
  } finally { chrome.scripting.executeScript = original; }
});

test('clearing history deletes archived backups, keeps the saved selection, and never runs beside an operation', async () => {
  reset();
  const removed = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  assert.equal(removed.ok, true, removed.error);
  playlists.WL.items = [clone(item)];
  await send({ type: 'QUEUE', kind: 'copy', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
  const backups = Object.values(data.history[0].payloadRefs);
  assert.ok(backups.length && backups.every(key => data[key]));
  const editsBefore = edits.length;
  // A running operation holds the lock, so its new backups cannot be swept.
  let release;
  const original = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async input => { await new Promise(resolve => { release = resolve; }); return original(input); };
  const reading = send({ type: 'SORT', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, sortBy: 'title', descending: false });
  await new Promise(resolve => setTimeout(resolve, 10));
  const refused = await send({ type: 'CLEAR_HISTORY' });
  chrome.scripting.executeScript = original; release();
  assert.equal((await reading).ok, true);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Wait for the current step/);
  assert.equal(data.history.length, 2);
  const cleared = await send({ type: 'CLEAR_HISTORY' });
  assert.equal(cleared.ok, true, cleared.error);
  assert.equal(cleared.cleared, 2);
  assert.deepEqual(data.history, []); assert.equal(data.historyCount, 0);
  assert.ok(backups.every(key => !(key in data)));
  assert.deepEqual(Object.keys(data).filter(key => key.startsWith('job-payload:')), []);
  assert.equal(data.queue.items[0].setVideoId, 'one');
  assert.equal(edits.length, editsBefore);
  assert.equal((await send({ type: 'STATUS' })).historyCount, 0);
});
test('a full extension store stops the operation before any edit and says how to recover', async () => {
  reset();
  const original = chrome.storage.local.set;
  chrome.storage.local.set = async update => { if (update.activeJob) throw new Error('QUOTA_BYTES quota exceeded'); return original(update); };
  try {
    const result = await send({ type: 'REMOVE', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'Storage is full. Clear the operation history, then try again.');
    assert.equal(edits.length, 0);
    assert.equal(playlists.WL.items.length, 1);
  } finally { chrome.storage.local.set = original; }
});

// Waits (request spacing, verification delays) pass at once; their order is unchanged.
async function quickly(work) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = /** @type {any} */ ((fn, _ms, ...args) => real(fn, 0, ...args));
  try { return await work(); } finally { globalThis.setTimeout = real; }
}
// Undo last delete. `deleted()` removes entries by index from a playlist of `count` videos.
async function deleted(indexes, { count = 6, change = () => {} } = {}) {
  reset(); playlists.WL.items = titled(count); change(playlists.WL.items);
  const before = clone(playlists.WL.items);
  const result = await quickly(() => send({ type: 'REMOVE', playlistId: 'WL', keys: indexes.map(index => `entry-${index}`), expectedFingerprint: fingerprints }));
  assert.equal(result.ok, true, result.error);
  edits = []; mutationRequests = []; reads = [];
  return { before, id: result.job.id, undo: result.undo };
}
const undoDelete = (id, extra = {}) => quickly(() => send({ type: 'UNDO_DELETE', playlistId: 'WL', jobId: id, expectedFingerprint: fingerprints, ...extra }));
const videos = () => playlists.WL.items.map(entry => entry.videoId);
// Runs `work` with `answer(command, original)` in YouTube's place for every edit.
async function withEdits(answer, work) {
  const original = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async input => input.args[0].type === 'edit' ? answer(input.args[0], () => original(input)) : original(input);
  try { return await work(); } finally { chrome.scripting.executeScript = original; }
}
const kinds = () => edits.map(edit => edit.action.action);

test('undo delete puts the videos back in their places with new entries, one journaled job in two steps', async () => {
  const { before, id, undo } = await deleted([0, 2, 5]);
  const offer = { jobId: id, playlistId: 'WL', kind: 'remove', removed: 3, back: 3, unavailable: 0, repeats: 0, canReorder: true };
  assert.deepEqual(undo, offer); assert.deepEqual((await send({ type: 'STATUS' })).undoSort, offer);
  const journal = [];
  const result = await withEdits((command, pass) => { const { kind, step, phase, intent } = data.activeJob; journal.push([kind, step, phase, intent.kind, (command.actions || [command.action]).length]); return pass(); }, () => undoDelete(id));
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(videos(), before.map(entry => entry.videoId));
  // Kept entries are the same entries; the returned ones are new.
  assert.deepEqual([1, 3, 4].map(index => order()[index]), ['entry-1', 'entry-3', 'entry-4']);
  assert.ok([0, 2, 5].every(index => order()[index].startsWith('new-')));
  // Every edit found its own step already journaled, and nothing was ever removed.
  assert.deepEqual(journal, [...Array(3).fill(['restore', 'add', 'copying', 'add_batch', 1]), ['restore', 'order', 'reordering', 'reorder_batch', 2]]);
  assert.deepEqual(kinds(), ['ACTION_ADD_VIDEO', 'ACTION_ADD_VIDEO', 'ACTION_ADD_VIDEO', 'ACTION_MOVE_VIDEO_AFTER', 'ACTION_MOVE_VIDEO_AFTER']);
  assert.deepEqual([result.job.copied, result.job.missing, result.job.deleted, result.job.inPlace], [['entry-0', 'entry-2', 'entry-5'], [], 3, true]);
  // There is no undo of an undo, and the same delete cannot be undone twice.
  assert.equal(data.activeJob, null); assert.equal(data.undoSort, null); assert.equal(data.history[0].restores, id);
  const sent = mutationRequests.length, again = await undoDelete(id);
  assert.equal(again.ok, false); assert.match(again.error, /^Nothing was put back: only the most recent delete/); assert.equal(mutationRequests.length, sent);
});
test('undo delete brings back one copy, never one the playlist still has, and skips unavailable videos', async () => {
  const { before, id, undo } = await deleted([0, 1, 2, 4, 5], { count: 7, change: items => {
    items[1].videoId = items[3].videoId;      // another copy stays in the playlist
    items[5].videoId = items[2].videoId;      // both copies are deleted: the first place counts
    items[4].playable = false;
  } });
  assert.deepEqual([undo.removed, undo.back, undo.repeats, undo.unavailable], [5, 2, 2, 1]);
  const result = await undoDelete(id);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(videos(), [0, 2, 3, 6].map(index => before[index].videoId));
  assert.deepEqual(edits.filter(edit => edit.action.addedVideoId).map(edit => edit.action.addedVideoId), [before[0].videoId, before[2].videoId]);
});
for (const [name, indexes, change] of [
  ['every deleted video still has a copy', [1], items => { items[1].videoId = items[0].videoId; }],
  ['every deleted video was unavailable', [1, 2], items => { items[1].playable = items[2].playable = false; }]
]) test(`a delete is not offered for undo when ${name}`, async () => {
  const { id, undo } = await deleted(indexes, { change });
  assert.equal(undo, null); assert.equal(data.undoSort, null);
  const result = await undoDelete(id);
  assert.equal(result.ok, false); assert.match(result.error, /^Nothing was put back: none of the videos/); untouched(1);
});
for (const [name, change] of [
  ['added', () => playlists.WL.items.push({ ...item, videoId: 'zzzzzzzzzzz', setVideoId: 'entry-new' })],
  ['put back by hand', () => playlists.WL.items.push({ ...item, videoId: 'v0000000002', setVideoId: 'entry-new' })],
  ['removed', () => playlists.WL.items.pop()],
  ['moved', () => playlists.WL.items.reverse()],
  ['replaced', () => { playlists.WL.items[0].setVideoId = 'entry-other'; }]
]) test(`undo delete refuses when a video was ${name} after the delete`, async () => {
  const { id, undo } = await deleted([2]);
  change(); const current = order();
  const result = await undoDelete(id);
  assert.equal(result.ok, false); assert.match(result.error, /^Nothing was put back: this playlist changed after the delete/);
  assert.deepEqual(order(), current); untouched(1); assert.deepEqual(data.undoSort, undo);
});
test('undo delete checks the operation, the playlist, the account and that it may edit, before anything is sent', async () => {
  const { id } = await deleted([2]);
  for (const [extra, pattern] of [[{ jobId: undefined }, /most recent/], [{ jobId: 'other' }, /most recent/], [{ playlistId: 'PLtarget' }, /open the playlist/], [{ expectedFingerprint: 'account-b' }, /account changed/]]) {
    const result = await undoDelete(id, extra);
    assert.equal(result.ok, false); assert.match(result.error, pattern); assert.equal(reads.length, 0); untouched(1);
  }
  playlists.WL.editable = false;
  assert.match((await undoDelete(id)).error, /does not allow this playlist to be edited/); untouched(1);
  playlists.WL.editable = true;
  playlists.WL.complete = false;
  assert.match((await undoDelete(id)).error, /Could not fully read/); untouched(1);
  playlists.WL.complete = true; fingerprints = 'account-b';
  assert.match((await undoDelete(id, { expectedFingerprint: 'account-a' })).error, /account changed/); untouched(1);
});
test('each kind of undo takes only its own operation, and an offer saved by the version before still works', async () => {
  const { id } = await deleted([2]);
  assert.match((await undo(id)).error, /most recent sort/); untouched(1);
  const { before, sortId } = await sorted(12);
  // The stored offer of a sort has kept its shape, with no kind.
  assert.deepEqual(data.undoSort, { jobId: sortId, playlistId: 'WL' });
  assert.match((await undoDelete(sortId)).error, /most recent delete/); untouched(1);
  assert.equal((await undo(sortId)).ok, true); assert.deepEqual(order(), before);
});
test('finishing a move offers no undo of its removal', async () => {
  reset(); playlists.WL.items = titled(3);
  const copied = await send({ type: 'TRANSFER', kind: 'move', playlistId: 'WL', keys: ['entry-1'], expectedFingerprint: fingerprints, targetId: 'PLtarget' });
  const finished = await send({ type: 'FINISH_MOVE', jobId: copied.job.id });
  assert.equal(finished.ok, true, finished.error); assert.equal(data.undoSort, null);
  const sent = mutationRequests.length;
  assert.match((await undoDelete(copied.job.id)).error, /most recent delete/); assert.equal(mutationRequests.length, sent);
});
test('where the playlist cannot be reordered the videos stay where they were added, and the offer says so', async () => {
  reset(); playlists.WL.items = titled(4); playlists.WL.canReorder = false;
  const removed = await quickly(() => send({ type: 'REMOVE', playlistId: 'WL', keys: ['entry-0'], expectedFingerprint: fingerprints }));
  assert.equal(removed.undo.canReorder, false); edits = [];
  const result = await undoDelete(removed.job.id);
  assert.equal(result.ok, true, result.error); assert.equal(result.job.inPlace, false); assert.equal(result.job.phase, 'completed');
  assert.deepEqual(kinds(), ['ACTION_ADD_VIDEO']); assert.equal(videos().at(-1), 'v0000000000');
});
test('undoing a delete of every video starts from an empty playlist, which YouTube reports as not sortable', async () => {
  const { before, id, undo } = await deleted([0, 1, 2], { count: 3 });
  assert.equal(undo.canReorder, true);
  readResult = command => ({ ok: true, ...clone(playlists[command.playlistId]), canReorder: playlists[command.playlistId].items.length > 0, fingerprint: fingerprints });
  const result = await undoDelete(id);
  assert.equal(result.ok, true, result.error); assert.deepEqual(videos(), before.map(entry => entry.videoId));
});
const gone = 'v0000000001';
const adds = command => (command.actions || [command.action]).map(action => action.addedVideoId).filter(Boolean);
const refusal = () => [{ result: { ok: false, error: 'YouTube rejected the request (400). Refresh before retrying.', refused: true } }];
// The next `count` reads are answered from an earlier state of the playlist.
const oldReads = (items, count) => { const old = clone(items); readResult = command => ({ ok: true, ...clone(playlists[command.playlistId]), fingerprint: fingerprints, ...(count-- > 0 ? { items: clone(old) } : {}) }); };
for (const [name, answer] of [
  ['refuses it', () => [{ result: { ok: false, error: 'YouTube rejected the request (400). Refresh before retrying.', refused: true } }]],
  ['says yes but leaves it out', () => [{ result: { ok: true } }]]
]) test(`a video that became unavailable does not hold back the others when YouTube ${name}`, async () => {
  const { before, id } = await deleted([0, 1, 2]);
  const sent = [];
  const result = await withEdits((command, pass) => { sent.push(...adds(command)); return adds(command).includes(gone) ? answer() : pass(); }, () => undoDelete(id));
  assert.equal(result.ok, true, result.error); assert.equal(result.job.phase, 'completed');
  assert.deepEqual([result.job.copied, result.job.missing], [['entry-0', 'entry-2'], ['entry-1']]);
  assert.deepEqual(videos(), before.filter(entry => entry.videoId !== gone).map(entry => entry.videoId));
  assert.equal(new Set(sent).size, sent.length); assert.equal(sent.length, 3);
});
test('a long undo groups its adds, and sends the videos of a refused request again one at a time', async () => {
  const { before, id } = await deleted(Array.from({ length: 120 }, (_, i) => i), { count: 121 });
  const requests = [], accepted = [];
  const result = await withEdits((command, pass) => {
    const ids = adds(command); if (ids.length) requests.push(ids);
    if (ids.includes(gone)) return refusal();
    accepted.push(...ids); return pass();
  }, () => undoDelete(id));
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(requests.filter(ids => ids.length === 1), [0, 1, 2].map(index => [before[index].videoId]));
  assert.equal(requests.length, 43); assert.ok(requests.every(ids => [1, 3].includes(ids.length)));
  assert.equal(new Set(accepted).size, accepted.length); assert.equal(accepted.length, 119);
  assert.deepEqual(result.job.missing, ['entry-1']); assert.equal(result.job.copied.length, 119); assert.equal(result.job.inPlace, true);
  assert.deepEqual(videos(), before.map(entry => entry.videoId).filter(videoId => videoId !== gone));
});
test('only a certain refusal is sent again, only for videos that are absent, and never after a rate limit', async () => {
  const all = Array.from({ length: 60 }, (_, i) => i);
  // Accepted but left out, refused yet present, and refused for being too fast.
  for (const how of ['silent', 'present', 'limited']) {
    const { id } = await deleted(all, { count: 61 }), sent = [];
    const result = await withEdits(async (command, pass) => {
      const ids = adds(command); sent.push(...ids);
      if (!ids.includes(gone)) return pass();
      if (how === 'silent') return [{ result: { ok: true } }];
      if (how === 'present') { await pass(); return refusal(); }
      return [{ result: { ok: false, error: 'YouTube request failed (HTTP 429). Refresh before retrying.', refused: true } }];
    }, () => undoDelete(id));
    assert.equal(new Set(sent).size, sent.length, how);
    if (how === 'limited') { assert.equal(result.ok, false); assert.match(result.error, /429/); assert.equal(sent.length, 2); continue; }
    assert.equal(result.ok, true, result.error); assert.equal(result.job.missing.length, how === 'silent' ? 2 : 0);
  }
});
test('an undo can be stopped before the videos of a refused request are tried again', async () => {
  const { id } = await deleted(Array.from({ length: 60 }, (_, i) => i), { count: 61 }); let requests = 0;
  const result = await withEdits(async (command, pass) => {
    if (++requests === 10) await send({ type: 'STOP', jobId: data.activeJob.id });
    return adds(command).includes(gone) ? refusal() : pass();
  }, () => undoDelete(id));
  assert.equal(result.stopped, true, result.error); assert.equal(requests, 10);
  // The two that were refused together have not been tried alone, so neither is called missing.
  assert.deepEqual([result.job.copied.length, result.job.missing, result.job.intent], [18, [], null]);
});
test('when YouTube adds none of them the playlist is as the delete left it, and the undo can be tried later', async () => {
  const { before, id, undo } = await deleted([1, 2]), left = order();
  const none = await withEdits(() => [{ result: { ok: false, error: 'No.', refused: true } }], () => undoDelete(id));
  assert.equal(none.ok, false); assert.equal(none.jobId, undefined);
  assert.equal(none.error, 'Nothing was put back: YouTube did not add any of the 2 videos. They may be private or deleted now.');
  assert.deepEqual(order(), left); assert.equal(data.activeJob, null); assert.deepEqual(data.undoSort, undo); assert.equal(data.history[0].id, id);
  assert.ok(Object.keys(data).filter(key => key.startsWith('job-payload:')).every(key => key.startsWith(`job-payload:${id}:`)));
  assert.equal((await undoDelete(id)).ok, true); assert.deepEqual(videos(), before.map(entry => entry.videoId));
});
test('videos YouTube accepted but never showed are not offered to be sent again', async () => {
  const { id } = await deleted([1, 2]);
  const result = await withEdits(() => [{ result: { ok: true } }], () => undoDelete(id));
  assert.equal(result.ok, true, result.error); assert.deepEqual([result.job.copied, result.job.missing.length], [[], 2]);
  assert.equal(data.undoSort, null); assert.equal(data.history[0].restores, id);
});
test('an unanswered add is settled by reading: present goes on, absent stops without sending anything again', async () => {
  for (const arrived of [true, false]) {
    const { before, id } = await deleted([0, 1, 2]);
    const sent = [];
    const result = await withEdits(async (command, pass) => {
      sent.push(...adds(command));
      if (!adds(command).includes(gone)) return pass();
      if (arrived) await pass();
      return [{ result: { ok: false, error: 'YouTube request interrupted; outcome is unknown. Refresh before retrying.' } }];
    }, () => undoDelete(id));
    if (arrived) { assert.equal(result.ok, true, result.error); assert.deepEqual(videos(), before.map(entry => entry.videoId)); assert.deepEqual(sent, ['v0000000000', gone, 'v0000000002']); continue; }
    assert.equal(result.ok, false); assert.equal(result.jobId, data.activeJob.id); assert.deepEqual(sent, ['v0000000000', gone]);
    assert.deepEqual([data.activeJob.kind, data.activeJob.step, data.activeJob.phase, data.activeJob.intent.kind, data.activeJob.copied, data.activeJob.removed], ['restore', 'add', 'interrupted', 'add_batch', ['entry-0'], []]);
    // It waits for review: no check or finish can act on it, and closing it sends nothing.
    for (const type of ['CHECK_OPERATION', 'FINISH_MOVE', 'UNDO_DELETE']) assert.equal((await send({ type, jobId: result.jobId, playlistId: 'WL', expectedFingerprint: fingerprints })).ok, false);
    assert.equal((await send({ type: 'DISMISS', jobId: result.jobId })).ok, true);
    assert.equal(data.undoSort, null); assert.equal(data.history[1].id, id); assert.deepEqual(sent, ['v0000000000', gone]);
  }
});
test('being rate limited ends the adding instead of blaming the videos', async () => {
  const { id } = await deleted([0, 1, 2]); let sent = 0;
  const result = await withEdits(() => { sent++; return [{ result: { ok: false, error: 'YouTube request failed (HTTP 429). Refresh before retrying.', refused: true } }]; }, () => undoDelete(id));
  assert.equal(result.ok, false); assert.match(result.error, /429/); assert.equal(sent, 1); assert.equal(data.activeJob.phase, 'interrupted');
});
for (const [answer, reads] of [['accepted', 1], ['accepted', 9], ['refused', 1], ['refused', 9], ['lost', 1], ['lost', 9]]) test(`a read from before the delete is not a returned video: adds ${answer}, ${reads} old reads`, async () => {
  // One deleted entry was unavailable: it is in the old read too, and is not part of the undo.
  const { before, id, undo } = await deleted([1, 3, 4], { change: items => { items[4].playable = false; } });
  let first = true;
  const result = await withEdits((_, pass) => {
    if (first) oldReads(before, reads); first = false;
    return answer === 'accepted' ? pass() : answer === 'refused' ? refusal() : [{ result: { ok: false, error: 'YouTube request interrupted; outcome is unknown. Refresh before retrying.' } }];
  }, () => undoDelete(id));
  if (reads === 1 && answer === 'accepted') {
    assert.equal(result.ok, true, result.error); assert.deepEqual([result.job.copied.length, result.job.missing.length, result.job.inPlace], [2, 0, true]);
    assert.deepEqual(videos(), before.filter((_, index) => index !== 4).map(entry => entry.videoId)); return;
  }
  assert.equal(result.ok, false);
  if (reads === 1 && answer === 'refused') { assert.match(result.error, /^Nothing was put back: YouTube did not add any of the 2 videos/); assert.deepEqual(data.undoSort, undo); return; }
  assert.match(result.error, answer === 'lost' ? /outcome is unknown/ : /still shows this playlist as it was before the delete/);
  // Nothing was seen, so nothing is called back or missing, and the open request stays on record.
  assert.deepEqual([data.activeJob.phase, data.activeJob.step, data.activeJob.copied, data.activeJob.missing, data.activeJob.intent.kind], ['interrupted', 'add', [], [], 'add_batch']);
  assert.equal(edits.length, answer === 'accepted' ? 2 : 0);
});
test('a read from before the last adds does not end the undo', async () => {
  // Eleven videos are two groups. The second is one video, refused, and the read after it is older than the first group's last add.
  const { id } = await deleted(Array.from({ length: 11 }, (_, i) => i), { count: 12 });
  const result = await withEdits(async (command, pass) => {
    if (adds(command)[0] !== 'v0000000010') return pass();
    oldReads(playlists.WL.items.slice(0, -1), 1); return refusal();
  }, () => undoDelete(id));
  assert.equal(result.ok, true, result.error); assert.deepEqual(result.job.missing, ['entry-10']); assert.equal(result.job.copied.length, 10); assert.equal(result.job.inPlace, true);
});
for (const state of ['before the delete', 'before the adds', 'between the adds']) test(`a read from ${state} does not end the reordering of an undo`, async () => {
  for (const reads of [1, 9]) {
    const { before, id } = await deleted([1, 3]), left = clone(playlists.WL.items);
    const result = await withEdits(async (command, pass) => {
      if (!adds(command).length) oldReads(state === 'before the delete' ? before : state === 'before the adds' ? left : playlists.WL.items.slice(0, -1), reads);
      return pass();
    }, () => undoDelete(id));
    assert.deepEqual(videos(), before.map(entry => entry.videoId)); assert.equal(kinds().filter(kind => kind === 'ACTION_MOVE_VIDEO_AFTER').length, 2);
    if (reads === 1) { assert.equal(result.ok, true, result.error); assert.equal(result.job.inPlace, true); continue; }
    // It never settled: the order is not claimed, and the videos are still known to be back.
    assert.equal(result.ok, false); assert.match(result.error, /order could not be verified/);
    assert.deepEqual([data.activeJob.step, data.activeJob.copied.length, data.activeJob.intent.kind], ['order', 2, 'reorder_batch']);
  }
});
test('an ordinary sort still stops at once when a read has lost a video', async () => {
  reset(); playlists.WL.items = titled(6); let after = 0;
  const result = await withEdits(async (_, pass) => { const answer = await pass(); oldReads(playlists.WL.items.slice(0, -1), 1); const read = readResult; readResult = command => { after++; return read(command); }; return answer; },
    () => quickly(() => send({ type: 'SORT', playlistId: 'WL', keys: order(), sortBy: 'reverse', expectedFingerprint: fingerprints })));
  assert.equal(result.ok, false); assert.match(result.error, /membership changed/); assert.equal(after, 1);
});
test('undo delete can be stopped between batches while adding and while ordering, and each says which', async () => {
  // Eleven videos are two groups of adds; the stop arrives during the first.
  const first = await deleted(Array.from({ length: 11 }, (_, i) => i), { count: 12 });
  const adding = await withEdits(async (_, pass) => { await send({ type: 'STOP', jobId: data.activeJob.id }); return pass(); }, () => undoDelete(first.id));
  assert.equal(adding.stopped, true, adding.error);
  assert.deepEqual([data.activeJob.phase, data.activeJob.step, data.activeJob.intent, data.activeJob.copied.length, edits.length], ['stopped', 'add', null, 10, 10]);
  assert.deepEqual(kinds().filter(kind => kind !== 'ACTION_ADD_VIDEO'), []);
  // Stopped after the last add: every video is back and no move is sent.
  const second = await deleted([0, 1]);
  const ordering = await withEdits(async (command, pass) => { if (adds(command).includes(gone)) await send({ type: 'STOP', jobId: data.activeJob.id }); return pass(); }, () => undoDelete(second.id));
  assert.equal(ordering.stopped, true, ordering.error);
  assert.deepEqual([data.activeJob.phase, data.activeJob.step, data.activeJob.copied.length, data.activeJob.reordered.length], ['stopped', 'order', 2, 0]);
  assert.deepEqual(kinds(), ['ACTION_ADD_VIDEO', 'ACTION_ADD_VIDEO']);
});
test('an undo that YouTube certainly carried out no part of leaves the delete undoable when it is stopped', async () => {
  const eleven = Array.from({ length: 11 }, (_, i) => i);
  for (const when of ['before the first request', 'after a refused group']) {
    const { before, id, undo } = await deleted(eleven, { count: 12 }), left = order(), set = chrome.storage.local.set; let sent = 0;
    const stop = () => send({ type: 'STOP', jobId: data.activeJob.id });
    if (when === 'before the first request') chrome.storage.local.set = async update => { await set(update); if (data.activeJob?.kind === 'restore') await stop(); };
    let result;
    try { result = await withEdits(async () => { sent++; await stop(); return refusal(); }, () => undoDelete(id)); } finally { chrome.storage.local.set = set; }
    assert.equal(sent, when === 'before the first request' ? 0 : 10);
    assert.equal(result.ok, false); assert.equal(result.jobId, undefined);
    assert.equal(result.error, 'Nothing was put back: the undo was stopped first. You can still undo the delete.');
    assert.deepEqual(order(), left); assert.equal(data.activeJob, null); assert.deepEqual(data.undoSort, undo); assert.equal(data.history[0].id, id);
    assert.equal((await undoDelete(id)).ok, true); assert.deepEqual(videos(), before.map(entry => entry.videoId));
  }
});
test('an undo stopped after YouTube accepted videos it never showed does not offer to send them again', async () => {
  const { id } = await deleted(Array.from({ length: 11 }, (_, i) => i), { count: 12 });
  const result = await withEdits(async () => { await send({ type: 'STOP', jobId: data.activeJob.id }); return [{ result: { ok: true } }]; }, () => undoDelete(id));
  assert.equal(result.stopped, true, result.error); assert.deepEqual([result.job.copied, result.job.missing.length, data.activeJob.phase], [[], 10, 'stopped']);
  await send({ type: 'DISMISS', jobId: result.job.id });
  assert.equal(data.undoSort, null); assert.equal(data.history[0].restores, id);
});
test('closing an undo whose worker died frees the delete only if the journal shows that nothing was sent', async () => {
  for (const sending of [false, true]) {
    const { id, undo } = await deleted([1]), set = chrome.storage.local.set; let journal;
    chrome.storage.local.set = async update => { await set(update); if (data.activeJob?.kind === 'restore' && Boolean(data.activeJob.intent) === sending) journal ||= clone(data); };
    try { await undoDelete(id); } finally { chrome.storage.local.set = set; }
    data = journal;
    assert.equal((await send({ type: 'DISMISS', jobId: data.activeJob.id })).ok, true);
    assert.equal(data.activeJob, null); assert.deepEqual(data.undoSort, sending ? null : undo); assert.equal(data.history.length, sending ? 2 : 1);
  }
});
test('undo delete stops when the playlist changes under it, in either step, and removes nothing', async () => {
  for (const step of ['add', 'order']) {
    const { id } = await deleted([0, 1]);
    const result = await withEdits(async (command, pass) => {
      const answer = await pass();
      if (Boolean(adds(command).length) === (step === 'add') && !videos().includes('zzzzzzzzzzz')) playlists.WL.items.push({ ...item, videoId: 'zzzzzzzzzzz', setVideoId: 'entry-stranger' });
      return answer;
    }, () => undoDelete(id));
    assert.equal(result.ok, false); assert.match(result.error, step === 'add' ? /changed while videos were being put back/ : /membership changed/);
    assert.deepEqual([data.activeJob.phase, data.activeJob.step], ['interrupted', step]);
    assert.ok(!kinds().includes('ACTION_REMOVE_VIDEO'));
  }
});
test('a worker that dies during an undo leaves a journal that names the step', async () => {
  for (const step of ['add', 'order']) {
    const { id } = await deleted([0, 1]);
    let journal;
    await withEdits((command, pass) => { if (Boolean(adds(command).length) === (step === 'add')) journal ||= clone(data); return pass(); }, () => undoDelete(id));
    data = journal;
    const status = await send({ type: 'STATUS' });
    assert.deepEqual([status.activeJob.kind, status.activeJob.step, status.activeJob.phase], ['restore', step, step === 'add' ? 'copying' : 'reordering']);
    const blocked = await undoDelete(id); assert.equal(blocked.ok, false); assert.match(blocked.error, /Review or stop the saved operation/);
    assert.equal(data.history[0].id, id);
  }
});
test('a delete stopped between batches is undone from what it verifiably removed; one with an open batch is not offered', async () => {
  reset(); playlists.WL.items = titled(60);
  const before = videos();
  const halted = await withEdits(async (_, pass) => { await send({ type: 'STOP', jobId: data.activeJob.id }); return pass(); }, () => quickly(() => send({ type: 'REMOVE', playlistId: 'WL', keys: order(), expectedFingerprint: fingerprints })));
  assert.equal(halted.stopped, true); assert.equal(playlists.WL.items.length, 10);
  assert.match((await undoDelete(halted.job.id)).error, /Review or stop/);
  await send({ type: 'DISMISS', jobId: halted.job.id });
  assert.deepEqual([data.undoSort.removed, data.undoSort.back], [50, 50]);
  const result = await undoDelete(halted.job.id);
  assert.equal(result.ok, true, result.error); assert.deepEqual(videos(), before);
  // The removal went out and its answer was lost, with nothing visible: what is gone is not certain.
  reset(); playlists.WL.items = titled(3);
  const lost = await withEdits(() => [{ result: { ok: false, error: 'outcome is unknown' } }], () => quickly(() => send({ type: 'REMOVE', playlistId: 'WL', keys: ['entry-0'], expectedFingerprint: fingerprints })));
  assert.equal(lost.ok, false); await send({ type: 'DISMISS', jobId: lost.jobId }); assert.equal(data.undoSort, null);
});
test('a full store refuses the undo before anything is sent and keeps the backup it needs', async () => {
  const { before, id, undo } = await deleted([1]), sent = edits.length;
  const full = await withFullStore(update => Boolean(update.activeJob), () => undoDelete(id));
  assert.equal(full.ok, false); assert.match(full.error, /^Nothing was put back: the extension’s storage is full.*download that backup first/);
  assert.equal(edits.length, sent); assert.equal(data.activeJob, null); assert.deepEqual(data.undoSort, undo); assert.equal(payload(data.history[0], 'sourceBefore').items.length, 6);
  assert.equal((await undoDelete(id)).ok, true); assert.deepEqual(videos(), before.map(entry => entry.videoId));
});
test('a store that fills between the two steps leaves the videos back and a record that says so', async () => {
  const { id } = await deleted([0, 1]);
  const full = await withFullStore(update => Object.keys(update).some(key => key.endsWith(':sourceBefore')), () => undoDelete(id));
  assert.equal(full.ok, false); assert.equal(full.jobId, data.activeJob.id);
  assert.deepEqual([data.activeJob.phase, data.activeJob.step, data.activeJob.copied.length, data.activeJob.intent], ['interrupted', 'add', 2, null]);
  assert.deepEqual(kinds(), ['ACTION_ADD_VIDEO', 'ACTION_ADD_VIDEO']); assert.equal(playlists.WL.items.length, 6);
  // The delete's backup is still there while its undo waits for review.
  assert.equal(data.history[0].id, id); assert.equal(payload(data.history[0], 'sourceBefore').items.length, 6);
});

// Save to a new playlist. YouTube's side of `create` is played here: `creates` holds every request.
let creates = [];
async function withCreate(work, { answer = null, id = 'PLnew', hiddenReads = 0 } = {}) {
  creates = []; const original = chrome.scripting.executeScript; let hidden = hiddenReads;
  chrome.scripting.executeScript = async input => {
    const command = input.args[0];
    if (command.type === 'read' && command.playlistId === id && hidden-- > 0) return [{ result: { ok: false, error: 'YouTube request failed (HTTP 404).' } }];
    if (command.type !== 'create') return original(input);
    creates.push({ ...clone(command), journal: clone(data.activeJob) });
    if (command.expectedFingerprint !== fingerprints) return [{ result: { ok: false, error: 'YouTube account changed. Review the operation again.', refused: true } }];
    const made = () => { playlists[id] = { playlistId: id, title: command.title, complete: true, editable: true, canReorder: true, items: command.videoIds.map((videoId, i) => ({ ...item, videoId, setVideoId: `seed-${i}` })) }; };
    if (answer) return answer(made);
    made(); return [{ result: { ok: true, playlistId: id, fingerprint: fingerprints } }];
  };
  try { return await quickly(work); } finally { chrome.scripting.executeScript = original; }
}
const saveNew = (keys, extra = {}) => send({ type: 'TRANSFER', playlistId: 'WL', keys: keys.map(index => `entry-${index}`), kind: 'move', newTitle: ' Road trip ', expectedFingerprint: fingerprints, ...extra });
const held = id => playlists[id].items.map(entry => entry.videoId);
const vid = index => `v${String(index).padStart(10, '0')}`;

test('a new playlist is journaled, created once with the first video, then filled in the selected order and verified', async () => {
  reset(); playlists.WL.items = titled(5);
  const result = await withCreate(() => saveNew([3, 0, 4]));
  assert.equal(result.ok, true, result.error);
  assert.equal(creates.length, 1);
  const { journal, ...command } = creates[0];
  assert.deepEqual(command, { type: 'create', title: 'Road trip', videoIds: [vid(3)], expectedFingerprint: fingerprints });
  assert.deepEqual([journal.phase, journal.intent, journal.targetId, journal.created], ['creating', { kind: 'create', title: 'Road trip' }, undefined, { title: 'Road trip', videoId: vid(3) }]);
  assert.deepEqual(held('PLnew'), [3, 0, 4].map(vid));
  assert.deepEqual(edits.map(edit => edit.action.addedVideoId), [vid(0), vid(4)]);
  assert.deepEqual([data.activeJob.phase, data.activeJob.targetId, data.activeJob.targetBefore, data.activeJob.leftOut], ['ready_to_remove', 'PLnew', { playlistId: 'PLnew', title: 'Road trip' }, 0]);
  assert.equal(playlists.WL.items.length, 5);
  const finished = await quickly(() => send({ type: 'FINISH_MOVE', jobId: result.job.id }));
  assert.equal(finished.ok, true, finished.error); assert.deepEqual(order(), ['entry-1', 'entry-2']); assert.equal(creates.length, 1);
});
test('originals are not removed when the first video is no longer in the new playlist', async () => {
  for (const missing of [0, 1]) {
    reset(); playlists.WL.items = titled(3);
    const result = await withCreate(() => saveNew([0, 1]));
    playlists.PLnew.items.splice(missing, 1);
    const finished = await quickly(() => send({ type: 'FINISH_MOVE', jobId: result.job.id }));
    assert.equal(finished.ok, false); assert.match(finished.error, /destination copy is missing/);
    assert.equal(playlists.WL.items.length, 3); assert.ok(!kinds().includes('ACTION_REMOVE_VIDEO'));
  }
});
test('the playlist ID is saved before anything else is asked of YouTube', async () => {
  reset(); playlists.WL.items = titled(2);
  let seen = null; const original = chrome.scripting.executeScript;
  await withCreate(async () => {
    const inner = chrome.scripting.executeScript;
    chrome.scripting.executeScript = async input => { if (creates.length && !seen) seen = clone(data.activeJob); return inner(input); };
    try { return await saveNew([0, 1]); } finally { chrome.scripting.executeScript = inner; }
  });
  assert.equal(chrome.scripting.executeScript, original);
  assert.deepEqual([seen.targetId, seen.intent, seen.phase], ['PLnew', null, 'copying']);
});
test('one selected video needs no further request, and repeats of the first are not added again', async () => {
  for (const kind of ['copy', 'move']) {
    reset(); playlists.WL.items = titled(4); playlists.WL.items[2].videoId = vid(1);
    const single = await withCreate(() => saveNew([1], { kind }));
    assert.equal(single.ok, true, single.error); assert.deepEqual(held('PLnew'), [vid(1)]); assert.equal(edits.length, 0);
    assert.equal(single.job.phase, kind === 'move' ? 'ready_to_remove' : 'completed');
    assert.ok(reads.some(read => read.playlistId === 'PLnew'), 'the created playlist is read, not assumed');
    if (kind === 'move') await send({ type: 'DISMISS' });
    const repeated = await withCreate(() => saveNew([1, 2, 3], { kind }));
    assert.equal(repeated.ok, true, repeated.error); assert.deepEqual(held('PLnew'), [vid(1), vid(3)]); assert.deepEqual(edits.map(edit => edit.action.addedVideoId), [vid(3)]);
  }
});
test('unavailable videos are left out of a new playlist and a move keeps their originals', async () => {
  reset(); playlists.WL.items = titled(4); playlists.WL.items[0].playable = playlists.WL.items[2].playable = false;
  const result = await withCreate(() => saveNew([0, 1, 2, 3]));
  assert.equal(result.ok, true, result.error); assert.equal(result.job.leftOut, 2);
  assert.deepEqual(creates[0].videoIds, [vid(1)]); assert.deepEqual(held('PLnew'), [vid(1), vid(3)]);
  assert.equal((await quickly(() => send({ type: 'FINISH_MOVE', jobId: result.job.id }))).ok, true);
  assert.deepEqual(order(), ['entry-0', 'entry-2']);
  reads = []; const none = await withCreate(() => saveNew([0, 2]));
  assert.equal(none.ok, false); assert.equal(none.error, 'No playlist was created: none of the selected videos is available.');
  assert.equal(creates.length, 0); assert.equal(data.activeJob, null); assert.equal(none.jobId, undefined);
});
test('a saved Cut goes into a new playlist, leaves its unavailable video, and is used up when the move is finished', async () => {
  reset(); playlists.WL.items = titled(3); playlists.WL.items[0].playable = false;
  await send({ type: 'QUEUE', kind: 'move', playlistId: 'WL', keys: ['entry-0', 'entry-1', 'entry-2'], expectedFingerprint: fingerprints });
  const result = await withCreate(() => send({ type: 'PASTE', newTitle: 'Road trip', expectedQueueId: data.queue.id }));
  assert.equal(result.ok, true, result.error); assert.equal(result.job.phase, 'ready_to_remove'); assert.ok(data.queue);
  assert.equal((await quickly(() => send({ type: 'FINISH_MOVE', jobId: result.job.id }))).ok, true);
  assert.equal(data.queue, null); assert.deepEqual(order(), ['entry-0']);
});
test('saved links go into a new playlist, more than 500 of them, with one create and no loss of order', async () => {
  reset(); const items = titled(520);
  const queued = await send({ type: 'QUEUE_LINKS', kind: 'copy', items: [{ ...items[519], videoId: 'zzzzzzzzzzz', playable: false }, ...items] });
  const result = await withCreate(() => send({ type: 'PASTE', newTitle: 'Road trip', expectedQueueId: queued.queue.id }));
  assert.equal(result.ok, true, result.error); assert.equal(result.job.phase, 'completed'); assert.equal(result.job.leftOut, 1);
  assert.equal(creates.length, 1); assert.deepEqual(creates[0].videoIds, [vid(0)]);
  assert.deepEqual(held('PLnew'), items.map(entry => entry.videoId));
  assert.equal(data.history[0].created.title, 'Road trip'); assert.equal(data.history[0].targetId, 'PLnew');
});
for (const [name, answer, exists] of [
  ['the answer is lost', made => { made(); return [{ result: { ok: false, error: 'YouTube request interrupted; outcome is unknown. Refresh before retrying.' } }]; }, true],
  ['the answer names no playlist', () => [{ result: { ok: false, error: 'Playlist creation outcome is unknown. Check your playlists before retrying.' } }], false],
  ['the page goes away', () => { throw new Error('Frame was removed.'); }, false]
]) test(`when ${name}, a new playlist is never asked for again`, async () => {
  reset(); playlists.WL.items = titled(3); const wl = order();
  await withCreate(async () => {
    const result = await saveNew([0, 1]);
    assert.equal(result.ok, false); assert.equal(result.jobId, data.activeJob.id);
    assert.equal(result.error, 'YouTube did not confirm the new playlist “Road trip”, so it may exist. Check your playlists before saving again. No originals were removed.');
    const saved = clone(data.activeJob);
    assert.deepEqual([saved.phase, saved.intent, saved.targetId], ['interrupted', { kind: 'create', title: 'Road trip' }, undefined]);
    // Check again, a second press, Finish: each is refused, before and after a worker restart.
    for (const type of ['CHECK_OPERATION', 'TRANSFER', 'FINISH_MOVE', 'CHECK_OPERATION']) {
      const again = await (type === 'TRANSFER' ? saveNew([0, 1]) : send({ type, jobId: saved.id }));
      assert.equal(again.ok, false); assert.deepEqual(data.activeJob, saved);
      if (type === 'CHECK_OPERATION') assert.match(again.error, /may exist/);
      if (type === 'TRANSFER') assert.match(again.error, /Review or stop the saved operation/);
    }
    assert.equal((await send({ type: 'DISMISS', jobId: saved.id })).ok, true);
    assert.equal(data.history[0].created.title, 'Road trip');
  }, { answer });
  assert.equal(creates.length, 1); assert.equal(edits.length, 0); assert.deepEqual(order(), wl); assert.equal('PLnew' in playlists, exists);
});
for (const named of ['WL', 'LL', 'PLsource']) test(`an answer that names ${named} as the new playlist is not believed`, async () => {
  reset(); const sourceId = named === 'PLsource' ? named : 'WL';
  for (const id of ['LL', 'PLsource']) playlists[id] = { ...clone(playlists.WL), playlistId: id };
  playlists[sourceId].items = titled(3);
  const result = await withCreate(() => saveNew([0], { playlistId: sourceId }), { answer: () => [{ result: { ok: true, playlistId: named } }] });
  assert.equal(result.ok, false); assert.match(result.error, /^YouTube did not confirm the new playlist “Road trip”, so it may exist/);
  assert.deepEqual([data.activeJob.phase, data.activeJob.targetId, data.activeJob.intent.kind], ['interrupted', undefined, 'create']);
  assert.equal((await send({ type: 'FINISH_MOVE', jobId: data.activeJob.id })).ok, false);
  assert.equal(edits.length, 0); assert.equal(playlists[sourceId].items.length, 3);
});
test('a saved move into its own source is neither checked off nor finished', async () => {
  reset(); playlists.WL.items = titled(3);
  assert.equal((await withCreate(() => saveNew([0]))).ok, true);
  data.activeJob.targetId = 'WL';
  // Finishing stops the operation; checking it again cannot make it ready once more.
  for (const type of ['FINISH_MOVE', 'CHECK_OPERATION', 'FINISH_MOVE']) {
    assert.equal((await quickly(() => send({ type, jobId: data.activeJob.id }))).ok, false, type);
    assert.equal(data.activeJob.phase, 'interrupted'); assert.equal(edits.length, 0); assert.equal(playlists.WL.items.length, 3);
  }
});
test('a worker that dies while creating leaves a journal that never creates again', async () => {
  reset(); playlists.WL.items = titled(3);
  let journal; await withCreate(() => saveNew([0, 1]), { answer: made => { journal = clone(data); made(); return [{ result: { ok: true, playlistId: 'PLnew' } }]; } });
  data = journal; assert.equal(data.activeJob.phase, 'creating');
  await withCreate(async () => {
    assert.match((await send({ type: 'CHECK_OPERATION', jobId: data.activeJob.id })).error, /may exist/);
    assert.equal((await saveNew([0, 1])).ok, false);
  });
  assert.equal(creates.length, 0);
});
test('a refused create says so, changes nothing, and leaves no operation behind', async () => {
  const { id, undo } = await deleted([2]);
  const result = await withCreate(() => saveNew([0, 1]), { answer: () => [{ result: { ok: false, error: 'YouTube rejected the request (400). Refresh before retrying.', refused: true } }] });
  assert.equal(result.ok, false); assert.equal(result.error, 'No playlist was created: YouTube rejected the request (400). Refresh before retrying.'); assert.equal(result.jobId, undefined);
  assert.equal(data.activeJob, null); assert.equal(data.history.length, 1); assert.deepEqual(data.undoSort, undo); assert.equal(creates.length, 1);
  assert.ok(Object.keys(data).filter(key => key.startsWith('job-payload:')).every(key => key.startsWith(`job-payload:${id}:`)));
  // Trying again is then an ordinary save.
  assert.equal((await withCreate(() => saveNew([0, 1]))).ok, true); assert.equal(creates.length, 1);
});
test('a new playlist that YouTube shows late is waited for, and one it never shows stops safely', async () => {
  reset(); playlists.WL.items = titled(3);
  const late = await withCreate(() => saveNew([0, 1]), { hiddenReads: 3 });
  assert.equal(late.ok, true, late.error); assert.deepEqual(held('PLnew'), [vid(0), vid(1)]);
  reset(); playlists.WL.items = titled(3);
  const never = await withCreate(() => saveNew([0, 1]), { hiddenReads: Infinity });
  assert.equal(never.ok, false); assert.match(never.error, /“Road trip” was created, but YouTube does not show it/);
  assert.equal(creates.length, 1); assert.equal(edits.length, 0); assert.equal(playlists.WL.items.length, 3);
  assert.deepEqual([data.activeJob.phase, data.activeJob.targetId, data.activeJob.intent], ['interrupted', 'PLnew', null]);
  // Checking later only reads. With one of two videos in it, it is still not a finished copy.
  const check = await send({ type: 'CHECK_OPERATION', jobId: data.activeJob.id });
  assert.equal(check.ok, false); assert.match(check.error, /destination copy is missing/);
  playlists.PLnew.items.push({ ...item, videoId: vid(1), setVideoId: 'by-hand' });
  const later = await send({ type: 'CHECK_OPERATION', jobId: data.activeJob.id });
  assert.equal(later.ok, true, later.error); assert.equal(later.job.phase, 'ready_to_remove'); assert.equal(creates.length, 1); assert.equal(edits.length, 0);
});
test('a full store before the create sends nothing; one right after it still reports the playlist', async () => {
  reset(); playlists.WL.items = titled(3);
  const before = await withCreate(() => withFullStore(update => Boolean(update.activeJob), () => saveNew([0, 1])));
  assert.equal(before.error, STORAGE_FULL_TEXT); assert.equal(creates.length, 0); assert.equal(data.activeJob, undefined);
  const after = await withCreate(() => withFullStore(update => creates.length && update.activeJob, () => saveNew([0, 1])));
  assert.equal(after.ok, false); assert.match(after.error, /“Road trip” was created with its first video, but the extension could not save that/); assert.equal(after.jobId, data.activeJob.id);
  // What did get stored still says the playlist may exist, so nothing creates it again.
  assert.deepEqual([data.activeJob.phase, data.activeJob.intent.kind, data.activeJob.targetId], ['creating', 'create', undefined]);
  assert.match((await send({ type: 'CHECK_OPERATION', jobId: data.activeJob.id })).error, /may exist/); assert.equal(edits.length, 0); assert.equal(creates.length, 1);
});
test('a new playlist needs a usable name, no other destination, and the same account', async () => {
  reset(); playlists.WL.items = titled(2);
  await withCreate(async () => {
    for (const [extra, pattern] of [[{ newTitle: '   ' }, /1 to 150/], [{ newTitle: 'x'.repeat(151) }, /1 to 150/], [{ newTitle: null }, /1 to 150/], [{ targetId: 'PLtarget' }, /Unsupported/], [{ expectedFingerprint: 'account-b' }, /account changed/]]) {
      const result = await saveNew([0], extra); assert.equal(result.ok, false); assert.match(result.error, pattern);
    }
    assert.equal((await send({ type: 'REMOVE', playlistId: 'WL', keys: ['entry-0'], newTitle: 'x', expectedFingerprint: fingerprints })).ok, false);
    assert.equal(creates.length, 0); assert.equal(edits.length, 0); assert.equal(data.activeJob, undefined);
    assert.equal((await saveNew([0], { newTitle: ` ${'x'.repeat(150)} ` })).ok, true);
  });
});
test('a save into a new playlist can be stopped between batches and says which playlist it made', async () => {
  reset(); playlists.WL.items = titled(60);
  const result = await withCreate(() => withEdits(async (_, pass) => { await send({ type: 'STOP', jobId: data.activeJob.id }); return pass(); }, () => saveNew(Array.from({ length: 60 }, (_, i) => i))));
  assert.equal(result.stopped, true, result.error); assert.deepEqual(held('PLnew'), Array.from({ length: 50 }, (_, i) => vid(i)));
  assert.deepEqual([data.activeJob.phase, data.activeJob.targetId, data.activeJob.copied.length], ['stopped', 'PLnew', 50]); assert.equal(playlists.WL.items.length, 60);
});
test('a new playlist that opens without its first video is not reported as saved', async () => {
  // YouTube may accept the create yet leave out a video it no longer has. Nothing says so but a read.
  const answer = made => { made(); playlists.PLnew.items = []; return [{ result: { ok: true, playlistId: 'PLnew' } }]; };
  for (const kind of ['copy', 'move']) {
    reset(); playlists.WL.items = titled(2);
    const result = await withCreate(() => saveNew([0], { kind }), { answer });
    assert.equal(result.ok, false); assert.match(result.error, /does not show it with its first video yet/);
    assert.deepEqual([data.activeJob.phase, data.activeJob.targetId], ['interrupted', 'PLnew']); assert.equal(creates.length, 1); assert.equal(edits.length, 0);
    assert.equal((await send({ type: 'CHECK_OPERATION', jobId: result.jobId })).ok, false); assert.equal(playlists.WL.items.length, 2);
  }
});

test('an operation keeps the view its source was read in and reads the destination whole', async () => {
  for (const shown of [true, false]) {
    reset();
    readResult = command => ({ ok: true, ...clone(playlists[command.playlistId]), fingerprint: fingerprints, allVideos: command.allVideos ?? shown });
    const result = await send({ type: 'TRANSFER', playlistId: 'WL', keys: ['one'], expectedFingerprint: fingerprints, targetId: 'PLtarget', pickerVideoId: item.videoId });
    assert.equal(result.ok, true, result.error);
    const [first, ...later] = reads.filter(command => command.playlistId === 'WL');
    assert.equal(first.allVideos, undefined, 'the first read follows the page');
    assert.ok(later.every(command => command.allVideos === shown));
    const destination = reads.filter(command => command.playlistId === 'PLtarget');
    assert.ok(destination.length && destination.every(command => command.allVideos === true));
    reads.length = 0;
    assert.equal((await send({ type: 'REMOVE', playlistId: 'PLtarget', keys: [playlists.PLtarget.items[0].setVideoId], expectedFingerprint: fingerprints })).ok, true);
    assert.ok(reads.length > 1 && reads.slice(1).every(command => command.allVideos === shown));
  }
});
