import { sendToNotebookLM } from './notebooklm.js';
import { runWatchLaterSync, watchLaterStatus } from './watch-later-worker.js';
import { youtubeCommand } from './youtube-api.js';
import { youtubeRefresh } from './youtube-view.js';
import { saveJob, archiveJob, hydrateJobs, discardJob, clearHistory, undoable, STORAGE_FULL } from './job-store.js';
import { measure, newTimings } from './timings.js';
import { assertAccount, exactItems, copyItems, addedCounts, removeItems, assertCopied, counts, reorderPlan, sortPlan, orderPlan, reorderItems, assertPickBasis, restorePlan, restoreItems, restoredEntries, restoredOrder, fromBeforeAdds, sameEntries } from './operations.js';

let busy = false;
/** @type {{ jobId: string | null, stopRequested: boolean } | null} */
let running = null;
let timingWrites = Promise.resolve();
let lastEditAt = 0;
const validPlaylist = id => typeof id === 'string' && /^[A-Za-z0-9_-]{2,128}$/.test(id);
const validVideo = id => typeof id === 'string' && /^[A-Za-z0-9_-]{11}$/.test(id);
// `allVideos` includes the videos YouTube hides as unavailable. Left out, the page decides. A read
// that will be compared with a backup asks for the backup's view, and a destination is read whole,
// or a hidden video just added to it would look as if it never arrived.
function read(tabId, playlistId, pickerVideoId, expectedFingerprint, timings, stage = 'load', allVideos) {
  return measure(timings, stage, () => readPlaylist(tabId, playlistId, pickerVideoId, expectedFingerprint, allVideos));
}
async function readPlaylist(tabId, playlistId, pickerVideoId, expectedFingerprint, allVideos) {
  // Retry incomplete browse snapshots only; mutations and identity errors never retry.
  let fingerprint = expectedFingerprint;
  let snapshot;
  for (const delay of [0, 250, 750]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    snapshot = await api(tabId, { type: 'read', playlistId,
      ...(validVideo(pickerVideoId) ? { pickerVideoId } : {}),
      ...(typeof allVideos === 'boolean' ? { allVideos } : {}) });
    if (snapshot.playlistId !== playlistId) throw new Error('The playlist changed. Operation stopped.');
    if (!snapshot.fingerprint) throw new Error('Cannot identify the YouTube account.');
    if (fingerprint !== undefined && snapshot.fingerprint !== fingerprint) throw new Error('The YouTube account changed. Operation stopped.');
    fingerprint = snapshot.fingerprint;
    if (snapshot.complete !== false) return snapshot;
  }
  return snapshot; // Existing completeness guards fail closed after the retry budget.
}

async function savedProbe() {
  const { queue, activeJob, history = [] } = /** @type {Record<string, any>} */ (await chrome.storage.local.get(['queue', 'activeJob', 'history']));
  return [queue, activeJob, ...history].flatMap(job => [job?.probeVideoId, ...(job?.items || []).map(item => item.videoId)]).find(validVideo);
}

async function api(tabId, command, timings) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab.url?.startsWith('https://www.youtube.com/')) throw Object.assign(new Error('Open a YouTube tab first.'), { refused: true });
  if (['edit', 'create'].includes(command.type)) {
    const wait = Math.max(0, 600 - (Date.now() - lastEditAt));
    if (wait) await measure(timings, 'throttle', () => new Promise(resolve => setTimeout(resolve, wait)));
    lastEditAt = Date.now();
  }
  const results = await measure(timings, 'edit', () => chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: youtubeCommand, args: [command] }));
  const result = results[0]?.result;
  if (!result?.ok) throw Object.assign(new Error(result?.error || 'YouTube returned no usable result.'), { refused: result?.refused === true });
  return result;
}

// An undo of a delete of which YouTube certainly carried out no part. Each group of adds is journaled
// before its first request and closed only by a read, so without an open one everything sent so far
// was refused, or nothing was sent. The delete can then still be undone.
const nothingRestored = job => job.kind === 'restore' && job.step === 'add' && !job.intent && !job.copied.length && !job.unseen;
const storageFull = error => /quota[^.]*exceeded|QUOTA_BYTES/i.test(error?.message || '');
async function save(job) {
  job.updatedAt = Date.now();
  job.stopRequested = running?.jobId === job.id && /** @type {NonNullable<typeof running>} */ (running).stopRequested || job.stopRequested || false;
  await measure(job.timings, 'storage', () => saveJob(chrome.storage.local, job));
}

async function archive(job) {
  const { queue } = /** @type {Record<string, any>} */ (await chrome.storage.local.get('queue'));
  // `queueId` covers a Cut whose unavailable videos were left out of a new playlist.
  const clearCut = job.phase === 'completed' && job.kind === 'move' && queue?.kind === 'move' && queue.sourceId === job.sourceId && (job.queueId && job.queueId === queue.id || JSON.stringify(queue.items.map(item => item.setVideoId)) === JSON.stringify(job.items.map(item => item.setVideoId)));
  return measure(job.timings, 'storage', () => archiveJob(chrome.storage.local, job, clearCut));
}

const unconfirmed = title => `YouTube did not confirm the new playlist “${title}”, so it may exist. Check your playlists before saving again. No originals were removed.`;
// Makes the playlist a save goes into, with the first video in it: the reader does not recognise an
// empty playlist in every language. The request is journaled first and sent once. Nothing resends
// it: without a clear answer the journal keeps saying that the playlist may exist.
async function createPlaylist(tabId, job) {
  const { title, videoId } = job.created, io = makeIO(tabId, job);
  Object.assign(job, { phase: 'creating', intent: { kind: 'create', title } });
  await save(job);
  let made;
  try { made = await api(tabId, { type: 'create', title, videoIds: [videoId], expectedFingerprint: job.fingerprint }, job.timings); }
  catch (/** @type {any} */ error) {
    if (!error.refused) throw new Error(unconfirmed(title));
    await discardJob(chrome.storage.local, job);
    throw new Error(`No playlist was created: ${error.message}`);
  }
  // None of these can be new. As the destination, the source itself would pass for its own copy.
  if ([job.sourceId, 'WL', 'LL'].includes(made.playlistId)) throw new Error(unconfirmed(title));
  // Before anything else, the journal learns which playlist it is. It held nothing before this
  // operation, so the check before originals are removed asks for the first video as well.
  Object.assign(job, { targetId: made.playlistId, intent: null, phase: 'copying',
    targetBefore: { playlistId: made.playlistId, title, allVideos: true, complete: true, editable: true, fingerprint: job.fingerprint, items: [] } });
  try { await save(job); } catch { throw new Error(`“${title}” was created with its first video, but the extension could not save that. Nothing else was saved and no originals were removed. Check your playlists before saving again.`); }
  // YouTube may need a moment before it shows a new playlist.
  for (const delay of [0, 500, 1000, 2000, 4000]) {
    if (delay) await io.wait(delay);
    try {
      const target = await io.read(job.targetId);
      if (target.complete === true && target.editable && target.items.some(item => item.videoId === videoId)) return;
    } catch (/** @type {any} */ error) { if (/account changed/.test(error.message)) throw error; }
  }
  throw new Error(`“${title}” was created, but YouTube does not show it with its first video yet. Nothing else was saved and no originals were removed.`);
}

async function run(message) {
  if (message.type === 'PERFORMANCE') return { entries: (await chrome.storage.local.get('performanceLog')).performanceLog || [] };
  if (message.type === 'STOP') {
    if (!running || !message.jobId || running.jobId !== message.jobId) throw new Error('That operation is no longer running.');
    // The running job reads this flag before its next batch and saves it with its own state.
    running.stopRequested = true;
    return { stopping: true };
  }
  if (message.type === 'SYNC_VIEW') {
    if (busy) throw new Error('Wait for the current operation to finish.');
    busy = true;
    const timings = newTimings();
    try {
      const stored = /** @type {Record<string, any>} */ (await chrome.storage.local.get(['activeJob', 'history']));
      const record = [stored.activeJob, ...(stored.history || [])].find(job => job?.id === message.jobId);
      if (!record) return { updated: false };
      const [job] = await hydrateJobs(chrome.storage.local, [record]);
      if (job.fingerprint !== message.expectedFingerprint) return { updated: false };
      const before = [job.removalBefore, job.sourceBefore, job.targetBefore].find(snapshot => snapshot?.playlistId === message.playlistId);
      if (!before) return { updated: false };
      const after = await read(message.tabId, message.playlistId, job.items?.[0]?.videoId, job.fingerprint, timings, 'load', Boolean(before.allVideos));
      const results = await measure(timings, 'view', () => chrome.scripting.executeScript({ target: { tabId: message.tabId }, world: 'MAIN', func: youtubeRefresh, args: [{ before, after }] }));
      return { updated: results[0]?.result?.updated === true, snapshot: after };
    } finally { busy = false; await recordTimings(timings, 'view', 'checked'); }
  }
  if (message.type === 'READ') {
    if (!validPlaylist(message.playlistId)) throw new Error('Enter a valid playlist URL or ID.');
    if (message.pickerVideoId !== undefined && !validVideo(message.pickerVideoId)) throw new Error('Invalid video ID for playlist lookup.');
    const timings = newTimings();
    try { return await read(message.tabId, message.playlistId, message.pickerVideoId || await savedProbe(), undefined, timings); }
    finally { await recordTimings(timings, 'read', 'checked'); }
  }
  // Rail flyout previews: one request each, first page only.
  if (message.type === 'PEEK') return api(message.tabId, { type: 'peek', playlistId: 'WL', limit: 20 });
  if (message.type === 'PLAYLIST_PEEK') return api(message.tabId, { type: 'library', maxPages: 1 });
  if (message.type === 'PLAYLISTS') return api(message.tabId, { type: 'playlists', videoId: message.videoId || await savedProbe() });
  if (message.type === 'STATUS') {
    if (message.detailed) {
      const stored = /** @type {Record<string, any>} */ (await chrome.storage.local.get(['activeJob', 'history', 'queue', 'undoSort']));
      const [activeJob, ...history] = await hydrateJobs(chrome.storage.local, [stored.activeJob, ...(stored.history || [])]);
      return { ...stored, activeJob, history, busy };
    }
    const stored = await chrome.storage.local.get(['activeJob', 'queue', 'historyCount', 'undoSort']);
    const summary = job => {
      if (!job) return job;
      const { sourceBefore, targetBefore, removalBefore, desiredIds, ...rest } = job;
      const title = snapshot => snapshot ? { playlistId: snapshot.playlistId, title: snapshot.title } : null;
      return { ...rest, sourceBefore: title(sourceBefore), targetBefore: title(targetBefore) };
    };
    [stored.activeJob] = await hydrateJobs(chrome.storage.local, [stored.activeJob], ['items']);
    const historyCount = stored.historyCount ?? /** @type {Record<string, any>} */ (await chrome.storage.local.get('history')).history?.length ?? 0;
    return { activeJob: summary(stored.activeJob), queue: summary(stored.queue), historyCount, undoSort: stored.undoSort || null, busy };
  }
  if (message.type === 'QUEUE') {
    const source = await read(message.tabId, message.playlistId, undefined, message.expectedFingerprint);
    assertAccount(source, message.expectedFingerprint);
    if (message.kind === 'move' && !source.editable) throw new Error('This source playlist cannot be changed.');
    const items = exactItems(message.keys, source);
    const queue = { id: crypto.randomUUID(), kind: message.kind === 'move' ? 'move' : 'copy', sourceId: source.playlistId, fingerprint: source.fingerprint, items, sourceBefore: source, savedAt: Date.now() };
    await chrome.storage.local.set({ queue });
    return { queue };
  }
  if (message.type === 'QUEUE_LINKS') {
    if (message.kind !== 'copy' || !Array.isArray(message.items) || !message.items.length || message.items.length > 5000 || message.items.some(item => !/^[A-Za-z0-9_-]{11}$/.test(item.videoId || ''))) throw new Error('Select valid videos to copy.');
    const account = await api(message.tabId, { type: 'account' });
    const items = message.items.map((item, index) => ({ setVideoId: `link-${index}`, videoId: item.videoId, title: String(item.title || '').slice(0,500), ...(item.playable === false ? { playable: false } : {}) }));
    const queue = { id: crypto.randomUUID(), kind: 'copy', sourceId: null, fingerprint: account.fingerprint, items, sourceBefore: null, savedAt: Date.now() };
    await chrome.storage.local.set({ queue });
    return { queue };
  }
  if (message.type === 'DISMISS') {
    if (busy) throw new Error('Wait for the current step to finish.');
    busy = true;
    try {
      let { activeJob } = /** @type {Record<string, any>} */ (await chrome.storage.local.get('activeJob'));
      [activeJob] = await hydrateJobs(chrome.storage.local, [activeJob]);
      if (message.jobId && message.jobId !== activeJob?.id) throw new Error('The saved operation changed.');
      if (activeJob && nothingRestored(activeJob)) await discardJob(chrome.storage.local, activeJob);
      else if (activeJob) { activeJob.phase = 'stopped'; await archive(activeJob); }
      return {};
    } finally { busy = false; }
  }
  if (message.type === 'CLEAR_HISTORY') {
    // Holds the operation lock: a job that starts meanwhile could otherwise lose its new backups.
    if (busy) throw new Error('Wait for the current step to finish.');
    busy = true;
    try { return await clearHistory(chrome.storage.local); } finally { busy = false; }
  }
  if (busy) throw new Error('An operation is already running.');
  busy = true;
  let job, removalSent = false;
  const timings = newTimings();
  running = { jobId: null, stopRequested: false };
  try {
    const { activeJob, queue } = await measure(timings, 'storage', async () => {
      const stored = await chrome.storage.local.get(['activeJob', 'queue']);
      const [activeJob] = await hydrateJobs(chrome.storage.local, [stored.activeJob]);
      return { ...stored, activeJob };
    });
    if (activeJob) running.jobId = activeJob.id;
    if (message.type === 'CHECK_OPERATION') {
      if (!activeJob || !['copy', 'move'].includes(activeJob.kind)) throw new Error('There is no saved copy or move to check.');
      if (message.jobId && message.jobId !== activeJob.id) throw new Error('The saved operation changed.');
      if (activeJob.removed?.length || ['remove', 'remove_batch'].includes(activeJob.intent?.kind)) throw new Error('Removal already started. Review the saved operation.');
      if (activeJob.created && !activeJob.targetId) throw new Error(unconfirmed(activeJob.created.title));
      const destination = await read(message.tabId, activeJob.targetId, activeJob.items[0]?.videoId, activeJob.fingerprint, timings, 'load', Boolean(activeJob.targetBefore.allVideos));
      assertCopied(activeJob, destination);
      const actual = counts(destination.items), baseline = counts(activeJob.targetBefore.items), added = addedCounts(activeJob);
      if (Object.entries(added).some(([id, count]) => (actual[id] || 0) !== (baseline[id] || 0) + count)) throw new Error('Conflicting destination counts. Review the saved operation.');
      // Assign only after verification so failed checks leave the saved job untouched.
      job = activeJob; job.timings = timings; job.stopRequested = false;
      job.copied = job.items.map(item => item.setVideoId);
      job.intent = null;
      delete job.error;
      job.phase = job.kind === 'move' ? 'ready_to_remove' : 'completed';
      if (job.kind === 'move') await save(job);
      else await archive(job);
      return { job };
    }
    if (message.type === 'FINISH_MOVE') {
      if (activeJob?.phase !== 'ready_to_remove' || activeJob.kind !== 'move' || message.jobId !== activeJob.id) throw new Error('There is no verified move to finish.');
      job = activeJob; job.timings = timings; job.stopRequested = false;
      const [source, destination] = await Promise.all([
        read(message.tabId, job.sourceId, job.items[0]?.videoId, job.fingerprint, timings, 'load', Boolean(job.sourceBefore.allVideos)),
        read(message.tabId, job.targetId, job.items[0]?.videoId, job.fingerprint, timings, 'load', Boolean(job.targetBefore.allVideos)),
      ]);
      assertAccount(source, job.fingerprint);
      assertCopied(job, destination);
      if (!source.editable) throw new Error('The source playlist is not editable.');
      job.phase = 'removing';
      await save(job);
      await removeItems(job, makeIO(message.tabId, job, () => { removalSent = true; }), destination, source);
      job.phase = 'completed';
      await archive(job);
      return { job };
    }
    // A stopped copy cannot remove originals. Preserve it in history when an
    // independently reviewed delete starts; never bypass an unfinished move.
    const archiveStoppedCopy = message.type === 'REMOVE' && activeJob?.kind === 'copy' && activeJob.phase === 'interrupted';
    if (activeJob && !archiveStoppedCopy) throw new Error('Review or stop the saved operation before starting another.');
    if (message.type === 'UNDO_SORT') {
      // Order only. The earlier sort's backup supplies the order to return to and nothing
      // else: the job is an ordinary reorder planned from a fresh read of the playlist.
      const { history = [] } = /** @type {Record<string, any>} */ (await chrome.storage.local.get('history'));
      const last = history[0];
      if (!message.jobId || last?.id !== message.jobId || last.kind !== 'sort' || !undoable(last)) throw new Error('Only the most recent sort can be undone, and something else has run since.');
      if (last.sourceId !== message.playlistId) throw new Error('Open the sorted playlist to undo its sort.');
      if (message.expectedFingerprint !== last.fingerprint) throw new Error('The YouTube account changed. Operation stopped.');
      const [sort] = await hydrateJobs(chrome.storage.local, [last], ['sourceBefore']);
      if (!Array.isArray(sort.sourceBefore?.items)) throw new Error('A saved operation backup is missing. No changes were made.');
      const source = await read(message.tabId, last.sourceId, undefined, last.fingerprint, timings, 'load', Boolean(sort.sourceBefore.allVideos));
      assertAccount(source, last.fingerprint);
      if (!source.editable) throw new Error('The source playlist is not editable.');
      if (!source.canReorder) throw new Error('YouTube does not allow this playlist to be reordered.');
      // Same entries, same videos, or no undo: an order for a different set would be a guess.
      const earlier = new Map(sort.sourceBefore.items.map(item => [item.setVideoId, item.videoId]));
      if (source.items.length !== earlier.size || source.items.some(item => earlier.get(item.setVideoId) !== item.videoId)) throw new Error('Videos were added to or removed from this playlist after the sort. The earlier order cannot be restored.');
      const plan = orderPlan(source, sort.sourceBefore.items.map(item => item.setVideoId));
      if (!plan.actions.length) return { unchanged: true };
      const moving = new Set(plan.actions.map(action => action.setVideoId));
      job = { id: crypto.randomUUID(), kind: 'reorder', restores: last.id, sourceId: last.sourceId, fingerprint: source.fingerprint, sourceBefore: source, items: structuredClone(source.items.filter(item => moving.has(item.setVideoId))), copied: [], removed: [], intent: null, phase: 'reordering', createdAt: Date.now(), timings };
      running.jobId = job.id;
      await save(job);
      await reorderItems(job, plan, makeIO(message.tabId, job));
      job.phase = 'completed';
      await archive(job);
      return { job };
    }
    if (message.type === 'UNDO_DELETE') {
      // Only adds and reorders, never removes. The delete's backup says what was there; nothing is
      // sent unless a fresh read shows exactly that playlist without the deleted entries.
      const refuse = text => { throw new Error(`Nothing was put back: ${text}`); };
      const { history = [] } = /** @type {Record<string, any>} */ (await chrome.storage.local.get('history'));
      const last = history[0];
      if (!message.jobId || last?.id !== message.jobId || last.kind !== 'remove') refuse('only the most recent delete can be undone, and something else has run since.');
      if (last.sourceId !== message.playlistId) refuse('open the playlist the videos were deleted from.');
      if (message.expectedFingerprint !== last.fingerprint) refuse('the YouTube account changed.');
      const [removal] = await hydrateJobs(chrome.storage.local, [last], ['sourceBefore']);
      if (!Array.isArray(removal.sourceBefore?.items)) throw new Error('A saved operation backup is missing. No changes were made.');
      if (!undoable(removal)) refuse('none of the videos of that delete can be added again.');
      const { back, kept, unavailable, repeats } = restorePlan(removal);
      const current = await read(message.tabId, last.sourceId, back[0].videoId, last.fingerprint, timings, 'load', Boolean(removal.sourceBefore.allVideos));
      assertAccount(current, last.fingerprint);
      if (!current.editable) refuse('YouTube does not allow this playlist to be edited.');
      if (!sameEntries(current.items, kept)) refuse('this playlist changed after the delete. The videos and the backup stay in the history.');
      // `step` outlives a stop, when `phase` no longer says what the undo was doing.
      job = { id: crypto.randomUUID(), kind: 'restore', restores: last.id, sourceId: last.sourceId, targetId: last.sourceId, fingerprint: current.fingerprint, targetBefore: current, items: structuredClone(back), copied: [], missing: [], removed: [], deleted: removal.removed.length, unavailable, repeats, intent: null, step: 'add', phase: 'copying', createdAt: Date.now(), timings };
      running.jobId = job.id;
      try { await save(job); } catch (error) {
        if (storageFull(error)) refuse('the extension’s storage is full. Clearing the history would also delete the backup this undo needs, so download that backup first.');
        throw error;
      }
      const io = makeIO(message.tabId, job), gone = new Set(removal.removed);
      let after;
      try { after = await restoreItems(job, io, gone); }
      catch (/** @type {any} */ error) {
        if (error.code !== 'STOPPED' || !nothingRestored(job)) throw error;
        await discardJob(chrome.storage.local, job);
        refuse('the undo was stopped first. You can still undo the delete.');
      }
      const entries = restoredEntries(job, after);
      // An add that YouTube showed late counts: the last read decides, not the first impression.
      if (job.copied.some(id => !entries.has(job.items.find(item => item.setVideoId === id).videoId))) throw new Error('The playlist changed while videos were being put back. Stopped; nothing was removed.');
      job.copied = job.items.filter(item => entries.has(item.videoId)).map(item => item.setVideoId);
      job.missing = job.items.filter(item => !entries.has(item.videoId)).map(item => item.setVideoId);
      if (!entries.size && !job.unseen) {
        // Every request was refused and the last read shows the playlist as the delete left it, so
        // the delete can still be undone.
        await discardJob(chrome.storage.local, job);
        refuse(`YouTube did not add ${back.length === 1 ? 'the video' : `any of the ${back.length} videos`}. ${back.length === 1 ? 'It' : 'They'} may be private or deleted now.`);
      }
      const plan = orderPlan(after, restoredOrder(removal.sourceBefore, job, entries));
      job.inPlace = !plan.actions.length || after.canReorder === true;
      if (plan.actions.length && job.inPlace) {
        // The second journal entry: every video is back, only positions are left.
        Object.assign(job, { sourceBefore: after, step: 'order', phase: 'reordering' });
        try { await save(job); } catch (error) {
          // It did not fit, so no move was sent. Leave a record that fits and still says "add".
          delete job.sourceBefore; Object.assign(job, { step: 'add', inPlace: false });
          throw error;
        }
        await reorderItems(job, plan, io, snapshot => fromBeforeAdds(job, snapshot, gone));
      }
      job.phase = 'completed';
      await archive(job);
      return { job };
    }
    if (!['PASTE', 'TRANSFER', 'REMOVE', 'SORT', 'REORDER'].includes(message.type)) throw new Error('Unsupported command.');
    if (message.type === 'TRANSFER' && message.pickerVideoId !== undefined && !validVideo(message.pickerVideoId)) throw new Error('Invalid video ID for playlist lookup.');
    const pasted = message.type === 'PASTE', creating = message.newTitle !== undefined;
    const title = creating && typeof message.newTitle === 'string' ? message.newTitle.trim() : '';
    if (creating && (!['PASTE', 'TRANSFER'].includes(message.type) || message.targetId !== undefined)) throw new Error('Unsupported command.');
    if (creating && (!title || title.length > 150)) throw new Error('No playlist was created: its name needs 1 to 150 characters.');
    if (pasted && !queue) throw new Error('Copy or cut videos first.');
    if (pasted && message.expectedQueueId !== queue.id) throw new Error('The saved selection changed. Review Paste again.');
    const sourceId = pasted ? queue.sourceId : message.playlistId;
    const kind = message.type === 'REMOVE' ? 'remove' : message.type === 'SORT' ? 'sort' : message.type === 'REORDER' ? 'reorder' : pasted ? queue.kind : message.kind === 'move' ? 'move' : 'copy';
    /** @type {any} */
    let source = null;
    let prefetchedTarget = null;
    let items;
    let fingerprint;
    if (pasted && kind === 'copy') {
      // Copy is a durable list of links; originals do not need to remain present.
      items = structuredClone(queue.items);
      fingerprint = queue.fingerprint;
    } else {
      if (!validPlaylist(sourceId)) throw new Error('No valid source playlist.');
      if (message.type === 'TRANSFER' && !creating && validVideo(message.pickerVideoId)) {
        if (!validPlaylist(message.targetId) || message.targetId === sourceId) throw new Error('Choose a different destination playlist.');
        // Both preflights are fresh reads. Wait for both to settle before
        // releasing the operation lock, even if one fails its account checks.
        const results = await Promise.allSettled([
          read(message.tabId, sourceId, undefined, message.expectedFingerprint, timings),
          read(message.tabId, message.targetId, message.pickerVideoId, message.expectedFingerprint, timings, 'load', true)
        ]);
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        [source, prefetchedTarget] = results.map(result => /** @type {PromiseFulfilledResult<any>} */ (result).value);
      } else {
        source = await read(message.tabId, sourceId, undefined, pasted ? queue.fingerprint : message.expectedFingerprint, timings, 'load', pasted ? Boolean(queue.sourceBefore?.allVideos) : undefined);
      }
      assertAccount(source, pasted ? queue.fingerprint : message.expectedFingerprint);
      fingerprint = source.fingerprint;
      items = exactItems(pasted ? queue.items.map(item => item.setVideoId) : message.keys, source);
      if (pasted && items.some((item, i) => item.videoId !== queue.items[i].videoId)) throw new Error('Saved source videos changed.');
      if (['move', 'remove', 'sort', 'reorder'].includes(kind) && !source.editable) throw new Error('The source playlist is not editable.');
      if (['sort', 'reorder'].includes(kind) && !source.canReorder) throw new Error('YouTube does not allow this playlist to be reordered.');
      // Still before any journal entry or request: nothing has been touched if this refuses.
      if (message.basis !== undefined) { if (kind !== 'remove') throw new Error('Unsupported command.'); assertPickBasis(message.basis, items, source); }
    }
    let placement;
    if (kind === 'reorder') {
      if (JSON.stringify(message.expectedOrder) !== JSON.stringify(source.items.map(item => item.setVideoId))) throw new Error('The playlist order changed. Refresh and choose the position again.');
      placement = reorderPlan(source, message.keys, message.position, message.beforeId);
    }
    if (kind === 'sort') {
      if (message.expectedOrder !== undefined && JSON.stringify(message.expectedOrder) !== JSON.stringify(source.items.map(item => item.setVideoId))) throw new Error('The playlist order changed. Review sorting again.');
      placement = sortPlan(source, message.keys, message.sortBy, message.descending);
    }
    // YouTube may refuse a video it marks unavailable. A new playlist starts without those, and since
    // they are not part of the job, a move leaves their originals alone.
    const selectedCount = items.length;
    if (creating) {
      items = items.filter(item => item.videoId && item.playable !== false);
      if (!items.length) throw new Error('No playlist was created: none of the selected videos is available.');
    }
    if (archiveStoppedCopy) await archive({ ...activeJob, phase: 'stopped' });
    job = { id: crypto.randomUUID(), kind, sourceId, fingerprint, sourceBefore: source || queue?.sourceBefore, items, copied: [], removed: [], intent: null, phase: 'starting', createdAt: Date.now(), timings };
    running.jobId = job.id;
    if (kind === 'copy' || kind === 'move') {
      if (pasted) job.queueId = queue.id;
      if (creating) {
        Object.assign(job, { created: { title, videoId: items[0].videoId }, leftOut: selectedCount - items.length });
        await createPlaylist(message.tabId, job);
      } else {
        if (!validPlaylist(message.targetId) || message.targetId === sourceId) throw new Error('Choose a different destination playlist.');
        const target = prefetchedTarget || await read(message.tabId, message.targetId, items[0]?.videoId, fingerprint, timings, 'load', true);
        assertAccount(target, fingerprint);
        if (!target.editable) throw new Error('The destination playlist is not editable.');
        job.targetId = message.targetId;
        job.targetBefore = target;
        job.phase = 'copying';
        await save(job);
      }
      await copyItems(job, makeIO(message.tabId, job));
      if (kind === 'move') { job.phase = 'ready_to_remove'; await save(job); }
      else { job.phase = 'completed'; await archive(job); }
    } else if (kind === 'remove') {
      job.phase = 'removing';
      await save(job);
      await removeItems(job, makeIO(message.tabId, job));
      job.phase = 'completed';
      return { job, undo: await archive(job) };
    } else if (kind === 'reorder') {
      job.phase = 'reordering';
      await save(job);
      await reorderItems(job, placement, makeIO(message.tabId, job));
      job.phase = 'completed';
      await archive(job);
    } else {
      // Sorting is occurrence-based and never removes any video.
      job.items = placement.items;
      job.sortBy = message.sortBy; job.descending = message.descending ?? true; job.sortPlacement = placement.placement;
      job.phase = 'sorting';
      await save(job);
      await reorderItems(job, placement, makeIO(message.tabId, job));
      job.phase = 'completed';
      await archive(job);
    }
    return { job };
  } catch (/** @type {any} */ error) {
    if (job && (/** @type {Record<string, any>} */ (await chrome.storage.local.get('activeJob'))).activeJob?.id === job.id) {
      // A full store stopped "Finish move" before YouTube was asked to remove anything: the copies
      // are still verified and every original is still there. Leave the move ready to finish, so
      // clearing the history and trying again works. Once a removal may have gone out, the job is
      // interrupted like any other and is only resumed after it has been checked.
      if (message.type === 'FINISH_MOVE' && !removalSent && !job.removed?.length && storageFull(error)) {
        job.phase = 'ready_to_remove'; job.intent = null; delete job.removalBefore; delete job.error;
        try { await save(job); } catch {}
        error.jobId = job.id;
        throw error;
      }
      job.phase = error.code === 'STOPPED' ? 'stopped' : 'interrupted'; job.error = error.message;
      // Where a playlist was created, that is what must be reported, even if the store is full.
      try { await save(job); } catch (saveError) { if (!job.created) throw saveError; }
      if (error.code === 'STOPPED') return { job, stopped: true };
      error.jobId = job.id;
    }
    throw error;
  } finally {
    running = null; busy = false;
    await recordTimings(timings, job?.kind || message.type.toLowerCase(), job?.phase || 'failed');
  }
}

async function recordTimings(timings, kind, phase) {
  timings.elapsedMs = Date.now() - timings.startedAt;
  const entry = structuredClone({ ...timings, kind, phase });
  timingWrites = timingWrites.then(async () => {
    try {
      const { performanceLog = [] } = /** @type {Record<string, any>} */ (await chrome.storage.local.get('performanceLog'));
      await chrome.storage.local.set({ performanceLog: [entry, ...performanceLog].slice(0, 20) });
    } catch { /* Optional metrics must never change a verified mutation outcome. */ }
  });
  await timingWrites;
}

// `sending` runs just before an edit is handed to the page: from then on YouTube may have changed.
function makeIO(tabId, job, sending = () => {}) {
  return {
    beforeBatch: async () => {
      if (running?.stopRequested) throw Object.assign(new Error('Stopped after the last verified batch. Completed changes are saved.'), { code: 'STOPPED' });
    },
    wait: ms => measure(job.timings, 'verification_wait', () => new Promise(resolve => setTimeout(resolve, ms))),
    read: playlistId => {
      const backup = [job.sourceBefore, job.targetBefore].find(snapshot => snapshot?.playlistId === playlistId);
      return read(tabId, playlistId, job.items[0]?.videoId, job.fingerprint, job.timings, 'verification', backup ? Boolean(backup.allVideos) : true);
    },
    edit: (playlistId, action) => { sending(); return api(tabId, { type: 'edit', playlistId, action, expectedFingerprint: job.fingerprint }, job.timings); },
    editBatch: (playlistId, actions) => { sending(); return api(tabId, { type: 'edit', playlistId, actions, expectedFingerprint: job.fingerprint }, job.timings); },
    save,
  };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !sender.tab || !sender.url?.startsWith('https://www.youtube.com/')) return;
  if (message?.type === 'STYLES') {
    fetch(chrome.runtime.getURL('src/ui.css')).then(response => response.text()).then(css => respond({ ok: true, css })).catch(() => respond({ ok: false }));
    return true;
  }
  if (message?.type === 'NOTEBOOKLM') {
    sendToNotebookLM(message.urls).then(result => respond({ ok: true, ...result })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  // One-click Watch Later sync from the in-page menu (no config UI). Same engine as the panel's "Sync now".
  if (message?.type === 'WL_QUICK_SYNC') {
    runWatchLaterSync().then(result => respond({ ok: true, ...result })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === 'WL_SYNC_STATUS') {
    watchLaterStatus().then(status => respond({ ok: true, ...status })).catch(error => respond({ ok: false, error: error.message }));
    return true;
  }
  // Sender identity determines the tab; webpage data cannot redirect an operation.
  const allowed = ['STOP', 'PERFORMANCE', 'SYNC_VIEW', 'READ', 'PLAYLISTS', 'PEEK', 'PLAYLIST_PEEK', 'STATUS', 'QUEUE', 'QUEUE_LINKS', 'DISMISS', 'CLEAR_HISTORY', 'FINISH_MOVE', 'CHECK_OPERATION', 'PASTE', 'TRANSFER', 'REMOVE', 'SORT', 'UNDO_SORT', 'UNDO_DELETE', 'REORDER'];
  if (!message || !allowed.includes(message.type)) { respond({ ok: false, error: 'Unsupported action.' }); return; }
  // Chrome reports a full extension store as a quota error; say what to do about it.
  const explain = error => storageFull(error) ? STORAGE_FULL : error.message;
  run({ ...message, tabId: sender.tab.id }).then(result => respond({ ...result, ok: true })).catch(error => respond({ ok: false, error: explain(error), jobId: error.jobId }));
  return true;
});
