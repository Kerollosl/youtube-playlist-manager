import { restorePlan } from './operations.js';
// Immutable payloads are written once; checkpoints and history hold references.
// A single storage.set commits new payloads and their record before any edit.
const fields = ['sourceBefore', 'targetBefore', 'removalBefore', 'items', 'desiredIds'];
export function packJob(job) {
  const refs = { ...job.payloadRefs }, writes = {}, record = { ...job };
  for (const field of fields) {
    if (job[field] != null && !refs[field]) {
      const key = `job-payload:${job.id}:${field}`;
      refs[field] = key; writes[key] = job[field];
    }
    delete record[field];
  }
  record.payloadRefs = refs;
  record.itemCount = job.items?.length ?? job.itemCount ?? 0;
  record.probeVideoId = job.items?.find(item => item.videoId)?.videoId || job.probeVideoId;
  for (const field of ['sourceBefore', 'targetBefore']) if (job[field]) record[field] = { playlistId: job[field].playlistId, title: job[field].title };
  return { record, writes, refs };
}
export async function hydrateJobs(storage, records, fieldsToLoad = fields) {
  const keys = [...new Set(records.flatMap(record => fieldsToLoad.map(field => record?.payloadRefs?.[field]).filter(Boolean)))];
  const payloads = keys.length ? await storage.get(keys) : {};
  return records.map(record => {
    if (!record) return record;
    const job = { ...record };
    for (const field of fieldsToLoad) {
      const key = record.payloadRefs?.[field];
      if (!key) continue; // Version 1.5 and earlier contain inline backups.
      if (!Object.hasOwn(payloads, key) || payloads[key] == null) throw new Error('A saved operation backup is missing. No changes were made.');
      job[field] = payloads[key];
    }
    return job;
  });
}
export async function saveJob(storage, job) {
  const { record, writes, refs } = packJob(job);
  await storage.set({ ...writes, activeJob: record });
  job.payloadRefs = refs;
}
export const HISTORY_LIMIT = 10;
// chrome.storage.local holds 10 MB in all. Archived backups may use this much of
// it, so the next operation on a full 5,000-video playlist and a saved selection
// still fit. One whole-playlist sort of that size is about 3 MB.
export const HISTORY_BYTES = 4 * 1024 * 1024;
export const STORAGE_FULL = 'Storage is full. Clear the operation history, then try again.';
const encoder = new TextEncoder();
const size = value => encoder.encode(JSON.stringify(value)).length;
// Bytes one record and its backups occupy, counted the way chrome.storage does.
async function recordBytes(storage, record, writes) {
  const keys = Object.values(record.payloadRefs || {}), saved = keys.filter(key => !Object.hasOwn(writes, key));
  let total = size(record) + keys.filter(key => Object.hasOwn(writes, key)).reduce((sum, key) => sum + key.length + size(writes[key]), 0);
  if (!saved.length) return total;
  if (storage.getBytesInUse) return total + await storage.getBytesInUse(saved);
  const values = await storage.get(saved);
  return total + saved.reduce((sum, key) => sum + key.length + size(values[key] ?? null), 0);
}
// Only the newest archived operation can be undone: a sort that set out to move something, or a
// delete of which something can come back. A delete stopped between batches counts, for `removed`
// then lists exactly what is gone; one that ended with a batch unaccounted for does not. Stored
// beside history (as `undoSort`, with no `kind` for a sort) so routine status never loads the
// records. For a delete it carries the numbers its dialog states, so it needs the job's backup.
export function undoable(job) {
  if (job?.kind === 'sort' && job.plannedMoves > 0) return { jobId: job.id, playlistId: job.sourceId };
  if (job?.kind !== 'remove' || !job.removed?.length || job.intent || !Array.isArray(job.sourceBefore?.items)) return null;
  const { back, unavailable, repeats } = restorePlan(job);
  return back.length ? { jobId: job.id, playlistId: job.sourceId, kind: 'remove', removed: job.removed.length, back: back.length, unavailable, repeats, canReorder: job.sourceBefore.canReorder === true } : null;
}
export async function archiveJob(storage, job, clearCut) {
  const { history = [], queue } = await storage.get(['history', 'queue']);
  const { record, writes, refs } = packJob(job);
  let next = [record, ...history].slice(0, HISTORY_LIMIT);
  // Keep the newest records that fit the byte budget; the operation being archived
  // always stays. Without sizes the count limit alone applies: measuring must
  // never stop a finished operation from being recorded.
  try {
    const sizes = await Promise.all(next.map(entry => recordBytes(storage, entry, writes)));
    let total = sizes[0], kept = 1;
    while (kept < next.length && total + sizes[kept] <= HISTORY_BYTES) total += sizes[kept++];
    next = next.slice(0, kept);
  } catch {}
  const undo = undoable(job);
  await storage.set({ ...writes, history: next, historyCount: next.length, undoSort: undo, activeJob: null, ...(clearCut ? { queue: null } : {}) });
  job.payloadRefs = refs;
  const retained = new Set([...next, ...(!clearCut && queue ? [queue] : [])].flatMap(entry => Object.values(entry.payloadRefs || {})));
  const expired = [...new Set(history.flatMap(entry => Object.values(entry.payloadRefs || {})))].filter(key => !retained.has(key));
  // Cleanup is after the durable commit. A cleanup failure cannot undo success.
  if (expired.length && storage.remove) { try { await storage.remove(expired); } catch {} }
  return undo;
}
// Forgets an operation that YouTube certainly did not carry out in any part. Nothing changed, so it
// leaves no record, and the operation before it stays the latest one (and stays undoable).
export async function discardJob(storage, job) {
  await storage.set({ activeJob: null });
  const keys = Object.values(job.payloadRefs || {});
  if (keys.length && storage.remove) { try { await storage.remove(keys); } catch {} }
}
// Deletes every archived operation and its backups. The active operation and the
// saved selection keep theirs. Backups that no record refers to are swept as well.
// The caller holds the operation lock, so no job can start while this runs.
export async function clearHistory(storage) {
  const { history = [], activeJob, queue } = await storage.get(['history', 'activeJob', 'queue']);
  const retained = new Set([activeJob, queue].flatMap(entry => Object.values(entry?.payloadRefs || {})));
  await storage.set({ history: [], historyCount: 0, undoSort: null });
  let keys = history.flatMap(entry => Object.values(entry.payloadRefs || {}));
  try { keys = keys.concat(storage.getKeys ? await storage.getKeys() : Object.keys(await storage.get(null))); } catch {}
  const expired = [...new Set(keys)].filter(key => key.startsWith('job-payload:') && !retained.has(key));
  if (expired.length && storage.remove) await storage.remove(expired);
  return { cleared: history.length };
}
