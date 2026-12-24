import test from 'node:test';
import assert from 'node:assert/strict';
import { sortPlan } from '../src/operations.js';

const snapshot = values => ({ complete: true, playlistId: 'WL', fingerprint: 'account', items: values.map((value, index) => ({ setVideoId: `entry-${index}`, videoId: 'abcdefghijk', title: value, channel: value, durationSeconds: Number(value) || 0 })) });
const keys = (...indices) => indices.map(index => `entry-${index}`);

test('consecutive selection sorts within its original positions, descending by default', () => {
  const before = snapshot(['Untouched first', 'Episode 2', 'Episode 10', 'Episode 1', 'Untouched last']);
  const plan = sortPlan(before, keys(3, 1, 2), 'title');
  assert.deepEqual(plan.desiredIds, keys(0, 2, 1, 3, 4));
  assert.equal(plan.placement, 'in_place');
  assert.deepEqual(plan.items.map(item => item.setVideoId), keys(2, 1, 3));
  assert.ok(plan.actions.every(action => keys(1, 2, 3).includes(action.setVideoId)));
  assert.deepEqual(before.items.map(item => item.setVideoId), keys(0, 1, 2, 3, 4));
});

test('scattered selection sorts to the top and preserves every other occurrence in order', () => {
  const before = snapshot(['Unselected Z', 'B', 'Unselected A', 'C', 'A', 'Unselected M']);
  const plan = sortPlan(before, keys(4, 1, 3), 'title');
  assert.deepEqual(plan.desiredIds, keys(3, 1, 4, 0, 2, 5));
  assert.equal(plan.placement, 'top');
  assert.equal(new Set(plan.desiredIds).size, before.items.length);
});

test('a scattered selection already sorted still moves to the top', () => {
  const plan = sortPlan(snapshot(['Other', 'C', 'Other', 'B', 'A']), keys(1, 3, 4), 'title');
  assert.deepEqual(plan.desiredIds, keys(1, 3, 4, 0, 2));
});

test('equal values stay in source order, including duplicate videos selected in reverse click order', () => {
  const plan = sortPlan(snapshot(['Other', 'Episode 2', 'episode 2', 'EPISODE 2', 'Other']), keys(3, 1, 2), 'title');
  assert.deepEqual(plan.desiredIds, keys(0, 1, 2, 3, 4));
  assert.equal(plan.actions.length, 0);
});

for (const sortBy of ['title', 'channel', 'duration']) test(`${sortBy} supports explicit ascending and default descending for a full playlist`, () => {
  const before = snapshot(['2', '10', '1']);
  assert.deepEqual(sortPlan(before, keys(0, 1, 2), sortBy).desiredIds, keys(1, 0, 2));
  assert.deepEqual(sortPlan(before, keys(0, 1, 2), sortBy, false).desiredIds, keys(2, 0, 1));
});

test('a single selected occurrence stays at its original position', () => {
  const plan = sortPlan(snapshot(['C', 'A', 'B']), keys(1), 'title');
  assert.deepEqual(plan.desiredIds, keys(0, 1, 2));
  assert.equal(plan.actions.length, 0);
});

test('invalid selections, sort fields, and incomplete snapshots fail before planning moves', () => {
  const before = snapshot(['A', 'B']);
  for (const selected of [[], keys(0, 0), keys(3), null]) assert.throws(() => sortPlan(before, selected, 'title'));
  assert.throws(() => sortPlan({ ...before, complete: false }, keys(0), 'title'));
  assert.throws(() => sortPlan(before, keys(0), 'unsupported'));
  assert.throws(() => sortPlan(before, keys(0), 'title', 'descending'));
});

test('reverse flips the current order of the whole playlist, a run in place, or a scattered pick at the top', () => {
  const before = snapshot(['A', 'B', 'C', 'D', 'E']);
  const whole = sortPlan(before, keys(0, 1, 2, 3, 4), 'reverse');
  assert.deepEqual(whole.desiredIds, keys(4, 3, 2, 1, 0)); assert.equal(whole.placement, 'in_place');
  // Click order does not matter, and neither does the direction that only value sorts use.
  for (const descending of [true, false]) assert.deepEqual(sortPlan(before, keys(3, 1, 2), 'reverse', descending).desiredIds, keys(0, 3, 2, 1, 4));
  const scattered = sortPlan(before, keys(0, 2, 4), 'reverse');
  assert.deepEqual(scattered.desiredIds, keys(4, 2, 0, 1, 3)); assert.equal(scattered.placement, 'top');
  assert.deepEqual(scattered.items.map(item => item.setVideoId), keys(4, 2, 0));
  assert.equal(sortPlan(before, keys(2), 'reverse').actions.length, 0);
});
test('shuffle is decided once by the random source and only rearranges the chosen occurrences', () => {
  const before = snapshot(['A', 'B', 'C', 'D', 'E']);
  // A source that always answers 0 makes Fisher-Yates rotate the list by one.
  assert.deepEqual(sortPlan(before, keys(0, 1, 2, 3, 4), 'shuffle', true, () => 0).desiredIds, keys(1, 2, 3, 4, 0));
  assert.deepEqual(sortPlan(before, keys(1, 2, 3), 'shuffle', true, () => 0).desiredIds, keys(0, 2, 3, 1, 4));
  assert.deepEqual(sortPlan(before, keys(0, 2, 4), 'shuffle', false, () => 0).desiredIds, keys(2, 4, 0, 1, 3));
  // A source that always answers just under 1 swaps nothing.
  assert.equal(sortPlan(before, keys(0, 1, 2, 3, 4), 'shuffle', true, () => 0.999999).actions.length, 0);
  const calls = []; sortPlan(before, keys(0, 1, 2, 3, 4), 'shuffle', true, () => { calls.push(1); return 0.5; });
  assert.equal(calls.length, 4);
});
test('shuffle with the default source keeps every occurrence exactly once, duplicates included', () => {
  const large = snapshot(Array.from({ length: 200 }, (_, i) => `Title ${i % 7}`));
  large.items.forEach((item, index) => { item.videoId = `video-${index % 50}`; });
  const ids = large.items.map(item => item.setVideoId), seen = new Set();
  for (let round = 0; round < 5; round++) {
    const plan = sortPlan(large, ids, 'shuffle');
    assert.deepEqual([...plan.desiredIds].sort(), [...ids].sort());
    assert.ok(plan.actions.every(action => action.action === 'ACTION_MOVE_VIDEO_AFTER'));
    seen.add(plan.desiredIds.join());
  }
  // Five shuffles of 200 entries that all agree would mean nothing is being shuffled.
  assert.ok(seen.size > 1);
  const part = sortPlan(large, ids.slice(20, 60), 'shuffle');
  assert.deepEqual(part.desiredIds.slice(0, 20), ids.slice(0, 20)); assert.deepEqual(part.desiredIds.slice(60), ids.slice(60));
  assert.deepEqual(part.desiredIds.slice(20, 60).sort(), ids.slice(20, 60).sort());
});
