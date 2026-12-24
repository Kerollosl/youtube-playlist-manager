import test from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../src/job-store.js';
const { saveJob, hydrateJobs, archiveJob } = store;
const clone = value => structuredClone(value);
function memory() {
  const data = {}, writes = [], removed = [];
  return { data, writes, removed,
    get: async keys => keys === null ? clone(data) : Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(key => [key, clone(data[key])])),
    set: async update => { writes.push(clone(update)); Object.assign(data, clone(update)); },
    remove: async keys => { removed.push(...keys); keys.forEach(key => delete data[key]); }
  };
}
function job(id = 'job') {
  const items = Array.from({ length: 1000 }, (_, i) => ({ setVideoId: `entry-${i}`, videoId: 'abcdefghijk', title: `Video ${i}` }));
  return { id, kind: 'copy', items, sourceBefore: { playlistId: 'WL', items }, targetBefore: { playlistId: 'PLtarget', items }, copied: [], phase: 'copying' };
}
test('immutable backups and selection are written once; checkpoints are over 100 times smaller', async () => {
  const storage = memory(), operation = job();
  await saveJob(storage, operation);
  operation.copied.push('entry-0'); operation.intent = null;
  await saveJob(storage, operation);
  assert.equal(Object.keys(storage.writes[1]).length, 1);
  assert.ok(JSON.stringify(storage.writes[1]).length < JSON.stringify(storage.writes[0]).length / 100);
  const [restored] = await hydrateJobs(storage, [storage.data.activeJob]);
  assert.deepEqual(restored.sourceBefore, operation.sourceBefore);
  assert.deepEqual(restored.items, operation.items);
  assert.equal(storage.data.activeJob.items, undefined);
  assert.equal(storage.data.activeJob.sourceBefore.items, undefined);
});
test('worker restart hydrates every backup and a later removal baseline writes once', async () => {
  const storage = memory(); await saveJob(storage, job());
  const [restarted] = await hydrateJobs(storage, [storage.data.activeJob]);
  restarted.removalBefore = { playlistId: 'WL', items: [...restarted.items, { setVideoId: 'new', videoId: 'lmnopqrstuv' }] };
  await saveJob(storage, restarted); await saveJob(storage, restarted);
  assert.equal(Object.keys(storage.writes[1]).filter(key => key.startsWith('job-payload:')).length, 1);
  assert.deepEqual(Object.keys(storage.writes[2]), ['activeJob']);
  assert.equal((await hydrateJobs(storage, [storage.data.activeJob]))[0].removalBefore.items.length, 1001);
});
test('legacy inline records stay readable and migrate atomically on next checkpoint', async () => {
  const storage = memory(), legacy = job(); storage.data.activeJob = clone(legacy);
  const [restored] = await hydrateJobs(storage, [storage.data.activeJob]); assert.deepEqual(restored, legacy);
  await saveJob(storage, restored);
  assert.equal(storage.writes.length, 1);
  assert.deepEqual((await hydrateJobs(storage, [storage.data.activeJob]))[0].targetBefore, legacy.targetBefore);
});
test('missing immutable payload fails closed; failed write never installs references', async () => {
  const storage = memory(), operation = job();
  storage.set = async () => { throw new Error('Quota exceeded'); };
  await assert.rejects(saveJob(storage, operation), /Quota/);
  assert.equal(operation.payloadRefs, undefined);
  await assert.rejects(hydrateJobs(storage, [{ payloadRefs: { items: 'missing' } }]), /backup is missing/);
});
test('archive evicts only expired payloads after the compact history commits', async () => {
  const storage = memory();
  for (let index = 0; index < 11; index++) await archiveJob(storage, job(`job-${index}`), false);
  assert.equal(storage.data.history.length, 10); assert.equal(storage.data.historyCount, 10);
  assert.ok(storage.removed.every(key => key.startsWith('job-payload:job-0:')));
  assert.deepEqual((await hydrateJobs(storage, storage.data.history)).map(record => record.id), Array.from({ length: 10 }, (_, i) => `job-${10-i}`));
});
test('cleanup failure leaves the committed backup and history recoverable', async () => {
  const storage = memory(); storage.remove = async () => { throw new Error('Cleanup unavailable'); };
  for (let i = 0; i < 11; i++) await archiveJob(storage, job(`job-${i}`), false);
  assert.equal((await hydrateJobs(storage, storage.data.history)).length, 10);
});

// chrome.storage.local accounting: each key's length plus the JSON length of its value, 10 MB in all.
const QUOTA = 10485760;
const stored = data => Object.entries(data).reduce((sum, [key, value]) => sum + key.length + Buffer.byteLength(JSON.stringify(value)), 0);
function quotaStorage({ bytesInUse = true } = {}) {
  const storage = memory(), set = storage.set;
  storage.set = async update => { if (stored({ ...storage.data, ...update }) > QUOTA) throw new Error('QUOTA_BYTES quota exceeded'); return set(update); };
  if (bytesInUse) storage.getBytesInUse = async keys => stored(Object.fromEntries(keys.filter(key => key in storage.data).map(key => [key, storage.data[key]])));
  storage.used = () => stored(storage.data);
  return storage;
}
// Sorting a whole playlist stores it twice (the backup and the sorted entries), about 3 MB for 5,000 videos.
function sortJob(id, size = 5000) {
  const items = Array.from({ length: size }, (_, i) => ({ key: `PLxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx:56B44F6D1055${String(i).padStart(4, '0')}`, setVideoId: `56B44F6D1055${String(i).padStart(4, '0')}`, videoId: 'abcdefghijk',
    title: `An ordinary video title of a realistic length, part ${i}`, channel: 'Some Channel Name', duration: '12:34', durationSeconds: 754, index: i, displayIndex: String(i + 1), playable: true }));
  return { id, kind: 'sort', sourceId: 'WL', fingerprint: 'f'.repeat(64), items, sourceBefore: { playlistId: 'WL', title: 'Watch later', complete: true, items }, desiredIds: items.map(item => item.setVideoId), copied: [], removed: [], phase: 'sorting' };
}
async function finish(storage, operation) { await saveJob(storage, operation); operation.phase = 'completed'; await archiveJob(storage, operation, false); }
const payloadKeys = storage => Object.keys(storage.data).filter(key => key.startsWith('job-payload:'));

for (const bytesInUse of [true, false]) test(`repeated whole-playlist sorts of 5,000 videos never fill storage (getBytesInUse ${bytesInUse ? 'available' : 'missing'})`, async () => {
  const storage = quotaStorage({ bytesInUse });
  for (let i = 0; i < 6; i++) {
    await finish(storage, sortJob(`sort-${i}`));
    // The operation that just finished always keeps its backup.
    assert.equal(storage.data.history[0].id, `sort-${i}`);
    assert.deepEqual((await hydrateJobs(storage, [storage.data.history[0]]))[0].sourceBefore.items.length, 5000);
    assert.equal(storage.data.historyCount, storage.data.history.length);
    // Every stored backup still belongs to a history record, and together they respect the budget.
    const referenced = new Set(storage.data.history.flatMap(record => Object.values(record.payloadRefs)));
    assert.deepEqual(payloadKeys(storage).filter(key => !referenced.has(key)), []);
    assert.ok(storage.data.history.length === 1 || storage.used() <= store.HISTORY_BYTES + 65536, `history holds ${storage.used()} bytes`);
  }
});
test('small operations still keep the last ten backups', async () => {
  const storage = quotaStorage();
  for (let i = 0; i < 12; i++) await finish(storage, sortJob(`small-${i}`, 100));
  assert.equal(storage.data.history.length, 10);
  assert.equal(storage.data.history.at(-1).id, 'small-2');
});
test('size pruning drops the oldest records first and never the one being archived', async () => {
  const storage = quotaStorage();
  for (let i = 0; i < 4; i++) await finish(storage, sortJob(`medium-${i}`, 1500));
  const before = storage.data.history.map(record => record.id);
  await finish(storage, sortJob('huge', 5000));
  assert.equal(storage.data.history[0].id, 'huge');
  assert.deepEqual(storage.data.history.slice(1).map(record => record.id), before.slice(0, storage.data.history.length - 1));
  assert.ok(storage.data.history.length < 5);
  assert.ok(payloadKeys(storage).every(key => storage.data.history.some(record => Object.values(record.payloadRefs).includes(key))));
});
test('a failed size check never blocks the archive of a finished operation', async () => {
  const storage = quotaStorage();
  storage.getBytesInUse = async () => { throw new Error('Unavailable'); };
  for (let i = 0; i < 3; i++) await finish(storage, sortJob(`job-${i}`, 100));
  assert.deepEqual(storage.data.history.map(record => record.id), ['job-2', 'job-1', 'job-0']);
  assert.equal(storage.data.activeJob, null);
});
test('clearing history deletes archived backups and stray payloads, keeping the active operation and saved selection', async () => {
  const storage = quotaStorage();
  for (let i = 0; i < 3; i++) await finish(storage, sortJob(`past-${i}`, 100));
  const active = sortJob('active', 100); await saveJob(storage, active);
  storage.data.queue = { id: 'queue', items: active.items.slice(0, 2), sourceBefore: active.sourceBefore };
  storage.data['job-payload:orphan:items'] = [1, 2, 3];
  storage.data.watchLaterSources = [{ id: 'PLabcdefghij1' }];
  const result = await store.clearHistory(storage);
  assert.deepEqual(result, { cleared: 3 });
  assert.deepEqual(storage.data.history, []); assert.equal(storage.data.historyCount, 0);
  assert.deepEqual(payloadKeys(storage).sort(), Object.values(storage.data.activeJob.payloadRefs).sort());
  assert.equal((await hydrateJobs(storage, [storage.data.activeJob]))[0].items.length, 100);
  assert.equal(storage.data.queue.items.length, 2);
  assert.deepEqual(storage.data.watchLaterSources, [{ id: 'PLabcdefghij1' }]);
  assert.deepEqual(await store.clearHistory(storage), { cleared: 0 });
});
test('the undo offer is written with the archive it belongs to and follows the newest record only', async () => {
  const storage = memory(), sort = { ...job('sort-1'), kind: 'sort', sourceId: 'WL', plannedMoves: 3, phase: 'completed' };
  await archiveJob(storage, sort);
  // One write holds the history and the offer, so they cannot disagree after a restart.
  assert.deepEqual(storage.writes.at(-1).undoSort, { jobId: 'sort-1', playlistId: 'WL' });
  assert.equal(storage.writes.at(-1).history[0].id, 'sort-1');
  await archiveJob(storage, { ...job('copy-1'), phase: 'completed' });
  assert.equal(storage.data.undoSort, null); assert.equal(storage.data.history[1].id, 'sort-1');
  await archiveJob(storage, { ...job('sort-2'), kind: 'sort', sourceId: 'WL', plannedMoves: 0, phase: 'completed' });
  assert.equal(storage.data.undoSort, null);
  await archiveJob(storage, { ...job('sort-3'), kind: 'sort', sourceId: 'PLother', plannedMoves: 1, phase: 'stopped' });
  assert.deepEqual(storage.data.undoSort, { jobId: 'sort-3', playlistId: 'PLother' });
  await store.clearHistory(storage);
  assert.equal(storage.data.undoSort, null);
});
test('the offer for a delete carries its numbers, and only a delete with nothing unaccounted for has one', async () => {
  const entry = (id, videoId, extra = {}) => ({ setVideoId: id, videoId, ...extra });
  const items = [entry('a', 'aaaaaaaaaaa'), entry('b', 'bbbbbbbbbbb'), entry('c', 'aaaaaaaaaaa'), entry('d', 'ddddddddddd', { playable: false })];
  const removal = extra => ({ id: 'del', kind: 'remove', sourceId: 'WL', items: items.slice(1), removed: ['b', 'c', 'd'], intent: null, phase: 'completed', sourceBefore: { playlistId: 'WL', canReorder: true, items }, ...extra });
  const storage = memory(), offer = { jobId: 'del', playlistId: 'WL', kind: 'remove', removed: 3, back: 1, unavailable: 1, repeats: 1, canReorder: true };
  assert.deepEqual(await archiveJob(storage, removal()), offer); assert.deepEqual(storage.writes.at(-1).undoSort, offer);
  // Stopped between batches: `removed` is exactly what is gone. With a batch still open it is not.
  assert.equal(store.undoable(removal({ phase: 'stopped', removed: ['b'] })).removed, 1);
  for (const extra of [{ intent: { kind: 'remove_batch' } }, { removed: [] }, { removed: ['c', 'd'] }, { kind: 'move' }, { kind: 'restore' }, { sourceBefore: { playlistId: 'WL' } }]) assert.equal(store.undoable(removal(extra)), null);
});
test('discarding an operation removes its record and backups and leaves the one before it undoable', async () => {
  const storage = memory(), sort = { ...job('sort-1'), kind: 'sort', sourceId: 'WL', plannedMoves: 3, phase: 'completed' }, next = job('next');
  await archiveJob(storage, sort); await saveJob(storage, next);
  await store.discardJob(storage, next);
  assert.equal(storage.data.activeJob, null); assert.deepEqual(storage.data.undoSort, { jobId: 'sort-1', playlistId: 'WL' });
  assert.equal(storage.data.history.length, 1); assert.ok(payloadKeys(storage).every(key => key.startsWith('job-payload:sort-1:')));
});
