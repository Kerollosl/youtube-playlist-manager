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
