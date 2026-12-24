export const videoUrl = id => `https://www.youtube.com/watch?v=${id}`;
export const linksText = items => items.map(item => videoUrl(item.videoId)).join('\n');
export const counts = items => items.reduce((out, item) => {
  out[item.videoId] = (out[item.videoId] || 0) + 1;
  return out;
}, Object.create(null));
export const BATCH_SIZE = 50;
const chunks = items => Array.from({ length: Math.ceil(items.length / BATCH_SIZE) }, (_, index) => items.slice(index * BATCH_SIZE, (index + 1) * BATCH_SIZE));
const wait = (io, ms) => (io.wait || (delay => new Promise(resolve => setTimeout(resolve, delay))))(ms);
async function editBatch(io, playlistId, actions) {
  if (io.editBatch) return io.editBatch(playlistId, actions);
  for (const action of actions) await io.edit(playlistId, action);
}

export function assertComplete(snapshot) {
  if (snapshot?.complete !== true) {
    const name = snapshot?.title || snapshot?.playlistId || 'this playlist';
    const reason = snapshot?.warnings?.[0] || 'YouTube did not return a complete playlist.';
    throw new Error(`Could not fully read ${name}. ${reason} No further changes were made. Check playlist reader details for more information.`);
  }
  if (!snapshot.fingerprint) throw new Error('Cannot identify the YouTube account.');
  const ids = snapshot.items.map(item => item.setVideoId);
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw new Error('Missing or ambiguous playlist occurrence IDs. Changes are disabled.');
}

export function assertAccount(snapshot, expected) {
  assertComplete(snapshot);
  if (snapshot.fingerprint !== expected) throw new Error('The YouTube account changed. Operation stopped.');
}

export function exactItems(keys, snapshot) {
  assertComplete(snapshot);
  if (!Array.isArray(keys) || !keys.length || new Set(keys).size !== keys.length) throw new Error('Select one or more distinct playlist entries.');
  const byId = new Map(snapshot.items.map(item => [item.setVideoId, item]));
  return keys.map(key => {
    const item = byId.get(key);
    if (!item) throw new Error('The selection changed. Reload and select again.');
    return structuredClone(item);
  });
}

// Videos already in the destination are skipped, like YouTube's own Save.
// Watch later cannot hold duplicates at all, so adding one again is a no-op
// that would never verify. Each missing video is added once.
export function addedCounts(job) {
  const baseline = counts(job.targetBefore.items), out = Object.create(null);
  for (const item of job.items) if (!baseline[item.videoId]) out[item.videoId] = 1;
  return out;
}

export function assertCopied(job, destination) {
  assertAccount(destination, job.fingerprint);
  if (destination.playlistId !== job.targetId) throw new Error('The destination changed.');
  // Every check before a removal comes through here: a source is never its own copy.
  if (job.kind === 'move' && job.targetId === job.sourceId) throw new Error('The destination is the same playlist as the source. Source videos will be kept.');
  const actual = counts(destination.items);
  const baseline = counts(job.targetBefore.items);
  const added = addedCounts(job);
  for (const [videoId, count] of Object.entries(added)) {
    if ((actual[videoId] || 0) < (baseline[videoId] || 0) + count) {
      throw new Error('A destination copy is missing. Source videos will be kept.');
    }
  }
  // Videos that were already there were not added, but they are the copy that will be left.
  if (job.items.some(item => !actual[item.videoId])) throw new Error('A destination copy is missing. Source videos will be kept.');
}

export function reorderPlan(snapshot, keys, position, beforeId) {
  const selected = new Set(exactItems(keys, snapshot).map(item => item.setVideoId));
  const moving = snapshot.items.filter(item => selected.has(item.setVideoId));
  const remaining = snapshot.items.filter(item => !selected.has(item.setVideoId));
  let index;
  if (position === 'top') index = 0;
  else if (position === 'bottom') index = remaining.length;
  else if (position === 'before') {
    index = remaining.findIndex(item => item.setVideoId === beforeId);
    if (index < 0) throw new Error('Choose an unselected video as the placement target.');
  } else throw new Error('Choose top, bottom, or a playlist position.');
  const desired = [...remaining.slice(0, index), ...moving, ...remaining.slice(index)];
  return orderPlan(snapshot, desired.map(item => item.setVideoId));
}

// `reverse` and `shuffle` rearrange the current order instead of comparing values, so
// `descending` does not apply to them. A shuffle is drawn here, once: the job then
// journals and verifies that one planned order like any other sort.
export function sortPlan(snapshot, keys, sortBy, descending = true, random = Math.random) {
  const selected = new Set(exactItems(keys, snapshot).map(item => item.setVideoId));
  if (!['title', 'channel', 'duration', 'reverse', 'shuffle'].includes(sortBy)) throw new Error('Choose title, channel, duration, reverse, or shuffle.');
  if (typeof descending !== 'boolean') throw new Error('Choose ascending or descending order.');
  // Start in playlist order so equal values stay stable regardless of click order.
  const moving = snapshot.items.filter(item => selected.has(item.setVideoId));
  const first = snapshot.items.findIndex(item => selected.has(item.setVideoId));
  const consecutive = snapshot.items.slice(first, first + moving.length).every(item => selected.has(item.setVideoId));
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const compare = sortBy === 'duration' ? (a, b) => (a.durationSeconds || 0) - (b.durationSeconds || 0) : (a, b) => collator.compare(a[sortBy] || '', b[sortBy] || '');
  if (sortBy === 'reverse') moving.reverse();
  else if (sortBy === 'shuffle') for (let i = moving.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [moving[i], moving[j]] = [moving[j], moving[i]];
  } else moving.sort((a, b) => (descending ? -1 : 1) * compare(a, b));
  const desired = consecutive
    ? [...snapshot.items.slice(0, first), ...moving, ...snapshot.items.slice(first + moving.length)]
    : [...moving, ...snapshot.items.filter(item => !selected.has(item.setVideoId))];
  return { ...orderPlan(snapshot, desired.map(item => item.setVideoId)), items: moving, placement: consecutive ? 'in_place' : 'top' };
}

// Preserve a longest ordered subsequence: every other occurrence moves once.
// This is the minimum number of single-entry moves for an exact permutation.
export function orderPlan(snapshot, desiredIds) {
  assertComplete(snapshot);
  const positions = new Map(snapshot.items.map((item, index) => [item.setVideoId, index]));
  if (!Array.isArray(desiredIds) || desiredIds.length !== positions.size || new Set(desiredIds).size !== positions.size || desiredIds.some(id => !positions.has(id))) throw new Error('The desired order must contain every playlist occurrence exactly once.');
  const tails = [], previous = new Int32Array(desiredIds.length).fill(-1);
  for (let i = 0; i < desiredIds.length; i++) {
    const position = positions.get(desiredIds[i]);
    let low = 0, high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (positions.get(desiredIds[tails[middle]]) < position) low = middle + 1;
      else high = middle;
    }
    if (low) previous[i] = tails[low - 1];
    tails[low] = i;
  }
  const keep = new Set();
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]) keep.add(desiredIds[i]);
  const actions = [];
  desiredIds.forEach((id, index) => {
    if (!keep.has(id)) actions.push({ action: 'ACTION_MOVE_VIDEO_AFTER', setVideoId: id,
      ...(index ? { movedSetVideoIdPredecessor: desiredIds[index - 1] } : {}) });
  });
  return { actions, desiredIds: [...desiredIds] };
}

// `isOldRead` lets a caller that knows what an outdated read looks like wait for a newer one. Without
// it any change of membership ends the reordering.
export async function reorderItems(job, plan, io, isOldRead = _snapshot => false) {
  let current = job.sourceBefore.items.map(item => item.setVideoId);
  const videos = new Map(job.sourceBefore.items.map(item => [item.setVideoId, item.videoId]));
  job.reordered = [];
  job.plannedMoves = plan.actions.length;
  job.desiredIds = plan.desiredIds;
  for (const batch of chunks(plan.actions)) {
    await io.beforeBatch?.();
    const expected = [...current];
    for (const action of batch) {
      expected.splice(expected.indexOf(action.setVideoId), 1);
      expected.splice(action.movedSetVideoIdPredecessor ? expected.indexOf(action.movedSetVideoIdPredecessor) + 1 : 0, 0, action.setVideoId);
    }
    job.intent = { kind: 'reorder_batch', setVideoIds: batch.map(action => action.setVideoId), batchSize: batch.length };
    await io.save(job);
    let mutationError;
    try { await editBatch(io, job.sourceId, batch); }
    catch (error) { mutationError = error; }
    let verified = false;
    for (const [attempt, delay] of [0, 250, 500, 1000, 2000].entries()) {
      if (delay) await wait(io, delay);
      const after = await io.read(job.sourceId);
      assertAccount(after, job.fingerprint);
      if (after.playlistId !== job.sourceId) throw new Error('The source playlist changed.');
      if (isOldRead(after)) continue;
      if (after.items.length !== videos.size || after.items.some(item => videos.get(item.setVideoId) !== item.videoId)) throw new Error('Playlist membership changed. Reordering stopped.');
      const actual = after.items.map(item => item.setVideoId);
      job.verification = { attempts: attempt + 1, batchSize: batch.length, completed: job.reordered.length, checkedAt: Date.now() };
      if (JSON.stringify(actual) === JSON.stringify(expected)) { verified = true; break; }
      if (JSON.stringify(actual) !== JSON.stringify(current)) break;
    }
    if (!verified) throw new Error(mutationError?.message || 'Playlist order could not be verified. Reordering stopped.');
    current = expected;
    job.reordered.push(...batch.map(action => action.setVideoId));
    job.intent = null;
    await io.save(job);
  }
  if (JSON.stringify(current) !== JSON.stringify(plan.desiredIds)) throw new Error('Final playlist order could not be verified.');
}

export async function copyItems(job, io) {
  const baseline = counts(job.targetBefore.items);
  const toAdd = (items, planned) => items.filter(item => !baseline[item.videoId] && !planned.has(item.videoId) && planned.add(item.videoId));
  // A new playlist was created with its first video already in it, so that one is not sent again.
  // Its baseline is still empty: every check that counts copies counts that video like the others.
  const plannedBefore = new Set(job.created ? [job.created.videoId] : []);
  let processed = 0;
  for (const batch of chunks(job.items)) {
    await io.beforeBatch?.();
    const planned = new Set(plannedBefore), adds = toAdd(batch, planned);
    const beforeAdded = counts([...plannedBefore].map(videoId => ({ videoId })));
    const expectedAdded = counts([...planned].map(videoId => ({ videoId })));
    if (!adds.length) {
      // Everything in this batch is already in the destination.
      processed += batch.length;
      job.copied.push(...batch.map(item => item.setVideoId));
      await io.save(job);
      continue;
    }
    const actions = adds.map(item => ({ action: 'ACTION_ADD_VIDEO', addedVideoId: item.videoId }));
    job.intent = { kind: 'add_batch', videoIds: adds.map(item => item.videoId), batchSize: adds.length };
    await io.save(job);
    let mutationError;
    try { await editBatch(io, job.targetId, actions); }
    catch (error) { mutationError = error; }
    let observed = Object.create(null);
    const delays = [0, 250, 500, 1000, 2000];
    for (const [attempt, delay] of delays.entries()) {
      if (delay) await wait(io, delay);
      const after = await io.read(job.targetId);
      assertAccount(after, job.fingerprint);
      if (after.playlistId !== job.targetId) throw new Error('The destination changed.');
      const actual = counts(after.items);
      const ids = adds.map(item => item.videoId);
      const exact = ids.every(id => (actual[id] || 0) === (baseline[id] || 0) + expectedAdded[id]);
      const unchanged = ids.every(id => (actual[id] || 0) === (baseline[id] || 0) + (beforeAdded[id] || 0));
      observed = Object.fromEntries(ids.map(id => [id, actual[id] || 0]));
      job.verification = { attempts: attempt + 1, batchSize: batch.length, completed: processed,
        expected: Object.fromEntries(ids.map(id => [id, (baseline[id] || 0) + expectedAdded[id]])), observed, checkedAt: Date.now() };
      if (exact) break;
      if (!unchanged) throw new Error('Destination counts changed unexpectedly. Stopped; no source videos were removed.');
    }
    const verified = Object.entries(job.verification.expected).every(([id, expected]) => observed[id] === expected);
    if (!verified) {
      throw new Error(mutationError?.message || `Copy batch could not be verified after ${job.verification.attempts} checks. Stopped; no source videos were removed.`);
    }
    processed += batch.length;
    for (const videoId of planned) plannedBefore.add(videoId);
    job.copied.push(...batch.map(item => item.setVideoId));
    job.intent = null;
    await io.save(job);
  }
}

// What an undo of a delete can put back, from the delete's own backup. A deleted entry comes back
// unless YouTube already marked its video unavailable, or the video still has a copy in the
// playlist: YouTube keeps one copy, so of several deleted copies the first position is restored.
export function restorePlan(job) {
  const removed = new Set(job.removed), kept = job.sourceBefore.items.filter(item => !removed.has(item.setVideoId));
  const present = new Set(kept.map(item => item.videoId)), back = [];
  let unavailable = 0, repeats = 0;
  for (const item of job.sourceBefore.items) {
    if (!removed.has(item.setVideoId)) continue;
    if (!item.videoId || item.playable === false) unavailable++;
    else if (present.has(item.videoId)) repeats++;
    else { present.add(item.videoId); back.push(item); }
  }
  return { back, kept, unavailable, repeats };
}
export const sameEntries = (items, expected) => items.length === expected.length && items.every((item, index) => item.setVideoId === expected[index].setVideoId && item.videoId === expected[index].videoId);

// YouTube may answer a read from an older copy of the playlist. During an undo such a read shows
// entries under the occurrence IDs that were deleted (`gone`). Those are never returned videos.
const fromBeforeDelete = (snapshot, gone) => snapshot.items.some(item => gone.has(item.setVideoId));
// After the adds, an older copy can also lack some or all of the returned videos. It is otherwise
// exactly the playlist as it was before the first move; anything else is a real change.
export function fromBeforeAdds(job, snapshot, gone) {
  if (fromBeforeDelete(snapshot, gone)) return true;
  const kept = new Set(job.targetBefore.items.map(item => item.setVideoId)), seen = new Set(snapshot.items.map(item => item.setVideoId));
  return snapshot.items.length < job.sourceBefore.items.length && sameEntries(snapshot.items, job.sourceBefore.items.filter(item => kept.has(item.setVideoId) || seen.has(item.setVideoId)));
}

// The entries an undo has added so far: video ID to new entry. YouTube gives a returning video a new
// occurrence ID. Everything else must be exactly what was there when the undo began.
export function restoredEntries(job, snapshot) {
  const before = new Set(job.targetBefore.items.map(item => item.setVideoId)), wanted = new Set(job.items.map(item => item.videoId)), back = new Map();
  let intact = sameEntries(snapshot.items.filter(item => before.has(item.setVideoId)), job.targetBefore.items);
  for (const item of snapshot.items) if (!before.has(item.setVideoId)) {
    if (!wanted.has(item.videoId) || back.has(item.videoId)) intact = false;
    back.set(item.videoId, item.setVideoId);
  }
  if (!intact) throw new Error('The playlist changed while videos were being put back. Stopped; nothing was removed.');
  return back;
}

// Adds deleted videos back. Journaled, sent once and checked by reading, like a copy. A copy stops
// at the first video that does not arrive; here one video that has become unavailable must not hold
// back the others, whether YouTube then refuses the whole request or leaves that video out. So up to
// 50 videos go in a request each, and a longer list in at most about 50 requests. When YouTube
// certainly refused a request of several and a read shows them absent, each is sent once more, alone:
// only a video refused by itself, or answered for and absent from every read, is recorded as missing.
// An unanswered request whose videos never show up ends the run, because its outcome is unknown.
// `gone` holds the occurrence IDs of all deleted entries. Returns the last read that is not an old one.
export async function restoreItems(job, io, gone) {
  const perRequest = Math.min(BATCH_SIZE, Math.ceil(job.items.length / BATCH_SIZE));
  let after = job.targetBefore;
  const requests = [];
  for (let at = 0; at < job.items.length; at += perRequest) requests.push(job.items.slice(at, at + perRequest));
  while (requests.length) {
    await io.beforeBatch?.();
    // One check covers up to ten requests and 50 videos.
    let size = 0;
    const until = requests.findIndex((request, index) => index === 10 || (size += request.length) > BATCH_SIZE);
    const group = requests.splice(0, until < 0 ? requests.length : until), batch = group.flat(), tried = [], refused = new Set(), alone = new Set();
    job.intent = { kind: 'add_batch', videoIds: batch.map(item => item.videoId), batchSize: batch.length };
    await io.save(job);
    let unanswered = /** @type {any} */ (null);
    while (group.length && !unanswered) {
      const request = /** @type {any[]} */ (group.shift());
      tried.push(...request);
      try { await editBatch(io, job.targetId, request.map(item => ({ action: 'ACTION_ADD_VIDEO', addedVideoId: item.videoId }))); }
      catch (/** @type {any} */ error) {
        // Being rate limited says nothing about the video, and the next request would fare no better.
        if (!error.refused || /HTTP 429/.test(error.message)) unanswered = error;
        else for (const item of request) { refused.add(item); if (request.length > 1) alone.add(item); }
      }
    }
    const known = new Set(job.copied), earlier = job.items.filter(item => known.has(item.setVideoId));
    let back = new Map(), settled = false;
    for (const [attempt, delay] of [0, 250, 500, 1000, 2000].entries()) {
      if (delay) await wait(io, delay);
      const read = await io.read(job.targetId);
      assertAccount(read, job.fingerprint);
      if (read.playlistId !== job.targetId) throw new Error('The playlist changed. Stopped; nothing was removed.');
      if (fromBeforeDelete(read, gone)) continue;
      after = read; settled = true;
      back = restoredEntries(job, after);
      job.verification = { attempts: attempt + 1, batchSize: tried.length, completed: back.size, checkedAt: Date.now() };
      if (earlier.every(item => back.has(item.videoId)) && tried.every(item => back.has(item.videoId) || refused.has(item))) break;
    }
    // Without one usable read nothing is known about these videos: neither back nor missing.
    if (!settled) throw unanswered || new Error('YouTube still shows this playlist as it was before the delete, so it is not known which videos are back. Nothing was removed. Refresh the page later to see.');
    job.copied.push(...tried.filter(item => back.has(item.videoId)).map(item => item.setVideoId));
    const absent = tried.filter(item => !back.has(item.videoId));
    if (absent.length && unanswered) throw unanswered;
    const again = absent.filter(item => alone.has(item)), missing = absent.filter(item => !alone.has(item));
    job.missing.push(...missing.map(item => item.setVideoId));
    // Accepted yet never seen. It could still turn up, so it must not be offered to be sent again.
    if (missing.some(item => !refused.has(item))) job.unseen = true;
    requests.unshift(...again.map(item => [item]), ...group);
    job.intent = null;
    await io.save(job);
  }
  return after;
}

// The order an undo returns to: the backup's, with each returned video's new entry in the place
// its deleted entry had. Entries that did not come back are left out.
export function restoredOrder(backup, job, back) {
  const kept = new Set(job.targetBefore.items.map(item => item.setVideoId)), returning = new Set(job.items.map(item => item.setVideoId));
  return backup.items.flatMap(item => kept.has(item.setVideoId) ? [item.setVideoId] : returning.has(item.setVideoId) && back.has(item.videoId) ? [back.get(item.videoId)] : []);
}

// A delete that comes from "Select duplicates" or "Select unavailable videos" carries what that
// pick stood for. The pick was made from an earlier read; the promise is checked again on the read
// made just before the first request. `items` are the selected entries as that fresh read has them.
export function assertPickBasis(basis, items, source) {
  if (basis === 'duplicates') {
    const chosen = new Set(items.map(item => item.setVideoId));
    const kept = new Set(source.items.filter(entry => !chosen.has(entry.setVideoId)).map(entry => entry.videoId));
    if (items.some(item => !kept.has(item.videoId))) throw new Error('Nothing deleted: a video’s other copy is gone, so this would remove its last one. Refresh and select again.');
  } else if (basis === 'unavailable') {
    if (items.some(item => item.playable !== false)) throw new Error('Nothing deleted: a selected video is available again. Refresh and select again.');
  } else throw new Error('Unsupported command.');
}
export async function removeItems(job, io, verifiedDestination, verifiedSource = job.sourceBefore) {
  assertAccount(verifiedSource, job.fingerprint);
  if (verifiedSource.playlistId !== job.sourceId) throw new Error('The source playlist changed.');
  const current = exactItems(job.items.map(item => item.setVideoId), verifiedSource);
  if (current.some((item, index) => item.videoId !== job.items[index].videoId)) throw new Error('A source entry changed. Stopped; review the playlist.');
  if (job.kind === 'move') job.removalBefore = verifiedSource;
  const original = verifiedSource.items;
  let processed = 0;
  for (const batch of chunks(job.items)) {
    await io.beforeBatch?.();
    if (job.kind === 'move') assertCopied(job, processed === 0 && verifiedDestination ? verifiedDestination : await io.read(job.targetId));
    const beforeRemoved = new Set(job.items.slice(0, processed).map(item => item.setVideoId));
    const removed = new Set(job.items.slice(0, processed + batch.length).map(item => item.setVideoId));
    const beforeIds = original.filter(item => !beforeRemoved.has(item.setVideoId)).map(item => item.setVideoId);
    const expectedIds = original.filter(item => !removed.has(item.setVideoId)).map(item => item.setVideoId);
    const actions = batch.map(item => ({ action: 'ACTION_REMOVE_VIDEO', setVideoId: item.setVideoId }));
    job.intent = { kind: 'remove_batch', setVideoIds: batch.map(item => item.setVideoId), batchSize: batch.length };
    await io.save(job);
    let mutationError;
    try { await editBatch(io, job.sourceId, actions); }
    catch (error) { mutationError = error; }
    let verified = false;
    for (const [attempt, delay] of [0, 250, 500, 1000, 2000].entries()) {
      if (delay) await wait(io, delay);
      const after = await io.read(job.sourceId);
      assertAccount(after, job.fingerprint);
      if (after.playlistId !== job.sourceId) throw new Error('The source playlist changed.');
      const actualIds = after.items.map(entry => entry.setVideoId);
      job.verification = { attempts: attempt + 1, batchSize: batch.length, completed: processed,
        expectedItems: expectedIds.length, observedItems: actualIds.length, checkedAt: Date.now() };
      if (JSON.stringify(actualIds) === JSON.stringify(expectedIds)) { verified = true; break; }
      if (JSON.stringify(actualIds) !== JSON.stringify(beforeIds)) break;
    }
    if (!verified) throw new Error(mutationError?.message || 'Removal batch did not match the reviewed playlist. Stopped.');
    processed += batch.length;
    job.removed.push(...batch.map(item => item.setVideoId));
    job.intent = null;
    await io.save(job);
  }
}
