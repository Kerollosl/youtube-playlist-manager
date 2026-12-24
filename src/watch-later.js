// Watch Later sync, ported from the standalone youtube-watch-later-sync extension.
// New uploads of the playlists the user picked (read from YouTube's public RSS
// feeds) are added to Watch Later ("WL") through YouTube's private edit_playlist
// endpoint, running inside a real youtube.com tab so the page's own session
// signs the request. Sync is manual; nothing here schedules itself.
//
// Pure helpers (feed parsing, source list handling, sync decisions) are exported
// for unit tests. addVideoInPage is serialized into the page: it must not close
// over anything in this file.

export const SOURCES_KEY = 'watchLaterSources';
export const KEYS = {
  sources: SOURCES_KEY,
  lastSync: 'wlLastSyncTimestamp',
  added: 'wlAddedVideoIds',
  fingerprint: 'wlAccountFingerprint',
  log: 'wlSyncLog',
  inProgress: 'wlSyncInProgress',
  lastAddedAt: 'wlLastAddedAt',
  library: 'wlLibraryCache',
  // { playlistId: timestamp } for playlists whose feed could not be read: where each one still stands.
  behind: 'wlFeedRetryFrom'
};
export const MAX_LOG_ENTRIES = 50;
export const MAX_ADDED_IDS = 1000;
export const MAX_SOURCES = 500;
export const EXPORT_FORMAT = 'watch-later-sync-sources';

// --- Source list ---------------------------------------------------------

const PLAYLIST_ID = /^[A-Za-z0-9_-]{10,128}$/;
const RESERVED = new Set(['WL', 'LL']);

export function extractPlaylistId(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, error: 'Enter a playlist URL or ID.' };
  if (!text.includes('://') && PLAYLIST_ID.test(text)) return { ok: true, id: text };
  try {
    const url = new URL(text);
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.hostname)) {
      return { ok: false, error: 'That is not a youtube.com link.' };
    }
    const list = url.searchParams.get('list');
    if (!list) return { ok: false, error: 'That URL has no ?list= parameter.' };
    if (!PLAYLIST_ID.test(list)) return { ok: false, error: 'That playlist cannot be synced (Watch Later, Liked videos and mixes are not supported).' };
    return { ok: true, id: list };
  } catch {
    return { ok: false, error: 'Not a playlist URL or ID.' };
  }
}

function cleanSource(entry) {
  const raw = typeof entry === 'string' ? { id: entry } : entry;
  if (!raw || typeof raw !== 'object') return null;
  const parsed = extractPlaylistId(raw.id ?? raw.url ?? '');
  if (!parsed.ok || RESERVED.has(/** @type {string} */ (parsed.id))) return null;
  const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 150) : '';
  const addedAt = Number.isFinite(raw.addedAt) ? raw.addedAt : 0;
  return { id: parsed.id, label, addedAt };
}

// Drops invalid entries and duplicates (first wins); a later duplicate may only
// supply a missing label.
export function normalizeSources(list) {
  const out = new Map();
  for (const entry of Array.isArray(list) ? list : []) {
    const source = cleanSource(entry);
    if (!source) continue;
    const existing = out.get(source.id);
    if (existing) { if (!existing.label && source.label) existing.label = source.label; continue; }
    if (out.size < MAX_SOURCES) out.set(source.id, source);
  }
  return [...out.values()];
}

export function exportSources(sources, now = Date.now()) {
  return JSON.stringify({
    format: EXPORT_FORMAT,
    version: 1,
    exportedAt: new Date(now).toISOString(),
    sources: normalizeSources(sources).map(({ id, label }) => ({ id, label }))
  }, null, 2);
}

// Accepts this extension's export, a bare array, or entries that are strings
// (IDs or URLs). Returns the valid sources and how many entries were ignored.
export function parseImport(text) {
  let data;
  try { data = JSON.parse(String(text)); } catch { return { ok: false, error: 'That file is not valid JSON.' }; }
  let list;
  if (Array.isArray(data)) list = data;
  else if (data && typeof data === 'object' && Array.isArray(data.sources)) {
    if (data.format !== undefined && data.format !== EXPORT_FORMAT) return { ok: false, error: 'That file is not a Watch Later sync list.' };
    list = data.sources;
  } else return { ok: false, error: 'That file has no sources list.' };
  const sources = normalizeSources(list);
  return { ok: true, sources, skipped: list.length - sources.length };
}

// Imported entries are added to the current list; existing labels are kept.
export function mergeSources(current, incoming, now = Date.now()) {
  const merged = normalizeSources([...current, ...incoming.map(source => ({ ...source, addedAt: source.addedAt || now }))]);
  return merged;
}

// Picker rows: loaded library playlists plus any chosen/manual sources that are
// not in the library, filtered by title or ID and sorted by title.
export function buildRows(library, sources, filter = '') {
  const chosen = new Set(sources.map(source => source.id));
  const rows = new Map();
  for (const item of library) rows.set(item.id, { id: item.id, title: item.title || item.id, count: item.count || '', kind: item.kind || 'saved' });
  for (const source of sources) if (!rows.has(source.id)) rows.set(source.id, { id: source.id, title: source.label || source.id, count: '', kind: 'manual' });
  const needle = String(filter).trim().toLowerCase();
  return [...rows.values()]
    .filter(row => !needle || row.title.toLowerCase().includes(needle) || row.id.toLowerCase().includes(needle))
    .map(row => ({ ...row, checked: chosen.has(row.id) }))
    .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
}

// Ticks (or unticks) the given rows, keeping every other source untouched.
export function setChosen(sources, rows, checked, now = Date.now()) {
  const ids = new Set(rows.map(row => row.id));
  const kept = sources.filter(source => !ids.has(source.id));
  if (!checked) return kept;
  const existing = new Map(sources.map(source => [source.id, source]));
  return normalizeSources([...kept, ...rows.map(row => existing.get(row.id) || { id: row.id, label: row.title === row.id ? '' : row.title, addedAt: now })]);
}

// --- RSS parsing (service workers have no DOMParser) ----------------------

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeXmlEntities(text) {
  return text.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, name) => {
    if (name) return Object.hasOwn(XML_ENTITIES, name) ? XML_ENTITIES[name] : match;
    const code = dec !== undefined ? parseInt(dec, 10) : parseInt(hex, 16);
    if (!Number.isInteger(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return match;
    return String.fromCodePoint(code);
  });
}

export function parseAtomEntries(xmlText) {
  const entries = [];
  for (const block of xmlText.split('<entry>').slice(1)) {
    const entryXml = block.split('</entry>')[0];
    const videoId = entryXml.match(/<yt:videoId>([^<]+)<\/yt:videoId>/);
    const published = entryXml.match(/<published>([^<]+)<\/published>/);
    const title = entryXml.match(/<title>([^<]*)<\/title>/);
    if (!videoId || !published) continue;
    const publishedMs = Date.parse(published[1]);
    if (Number.isNaN(publishedMs)) continue;
    entries.push({ videoId: videoId[1], publishedMs, title: title ? decodeXmlEntities(title[1]) : videoId[1] });
  }
  return entries;
}

export async function fetchPlaylistEntries(playlistId, fetchImpl = fetch) {
  const url = `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(playlistId)}`;
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  // A consent, sign-in or error page also answers 200. Read as a feed it has no entries, the
  // playlist would count as checked, and its clock would move past uploads nobody saw.
  if (!isAtomFeed(text)) throw new Error('YouTube did not return a feed');
  return parseAtomEntries(text);
}

// A whole Atom document: the feed element at the root, closed at the end. A real feed with no
// entries passes; a page of HTML or a response cut off part-way does not.
export function isAtomFeed(text) {
  return typeof text === 'string'
    && /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?<feed\s[^>]*xmlns="http:\/\/www\.w3\.org\/2005\/Atom"[^>]*>/.test(text)
    && /<\/feed>\s*$/.test(text);
}

// Sync decision: a video is new if it was published after the last sync and has
// not been confirmed added. Oldest first so Watch Later keeps publish order.
export function selectNewEntries(entries, lastSyncMs, addedIds) {
  return entries.filter(entry => entry.publishedMs > (lastSyncMs ?? 0) && !addedIds.has(entry.videoId));
}

// A feed only carries the ~15 most recent uploads. If every entry is new and a sync has run before,
// older uploads have very likely fallen off the end and can never be seen.
export function feedLooksTruncated(entries, fresh, lastSyncMs) {
  return (lastSyncMs ?? 0) > 0 && entries.length > 0 && fresh.length === entries.length;
}

// --- Page-side functions (serialized into a youtube.com tab) ----------------
// innertube.js must already be present in the page (globalThis.YTInnertube).

export function addVideoInPage(videoId, expectedFingerprint) {
  return (async () => {
    const IT = globalThis.YTInnertube;
    if (!IT) return { ok: false, status: 0, error: 'Helper script did not load.' };
    try {
      const get = name => window.ytcfg?.get?.(name);
      const sapisid = IT.getSapisid(document.cookie);
      if (!sapisid || get('LOGGED_IN') === false) return { ok: false, status: 0, error: 'Not signed in to YouTube.' };
      const context = IT.requireContext(get);
      const { accountIndex, delegated } = IT.accountIdentity(get);
      if (!expectedFingerprint || await IT.accountFingerprint(get) !== expectedFingerprint) {
        return { ok: false, status: 403, error: 'YouTube account changed. Sync stopped before adding.' };
      }
      const authorization = await IT.sapisidHashHeader(sapisid);
      let response;
      try {
        // The same 25 s per attempt as every other playlist edit. A 429 was not processed and is
        // waited out; an attempt that times out or breaks off is never sent again.
        response = await IT.fetchWithBackoff(IT.endpointUrl(get, 'browse/edit_playlist'), {
          method: 'POST',
          credentials: 'include',
          headers: IT.buildHeaders({ get, context, authorization, accountIndex, delegated }),
          body: JSON.stringify({ context, actions: [{ action: 'ACTION_ADD_VIDEO', addedVideoId: videoId }], playlistId: 'WL' })
        }, { timeoutMs: 25000 });
      } catch (/** @type {any} */ err) {
        // The request left and no answer came back: YouTube may or may not have added the video.
        return { ok: false, status: 0, unknown: true, error: err?.name === 'AbortError' ? 'no answer from YouTube in 25 seconds' : err?.message || 'the request was interrupted' };
      }
      // A 200 is NOT proof of success: innertube answers 200 with an error payload.
      let data = /** @type {any} */ (null);
      try { data = await response.json(); } catch { /* non-JSON body: fall back to HTTP status */ }
      if (!response.ok) return { ok: false, status: response.status, error: data?.error?.message || `HTTP ${response.status}` };
      if (data?.error) return { ok: false, status: data.error.code || response.status, error: data.error.message || 'API returned an error' };
      if (data?.status && data.status !== 'STATUS_SUCCEEDED') return { ok: false, status: response.status, error: `API status ${data.status}` };
      return { ok: true, status: response.status };
    } catch (/** @type {any} */ err) {
      return { ok: false, status: 0, error: err.message };
    }
  })();
}

// Reads the real Watch Later contents plus the signed-in account fingerprint, so
// the report is checked against YouTube's own state. `run(command)` executes
// youtubeCommand in a youtube.com tab: the same reader the playlist tools use,
// which follows every continuation page and retries a failed page in place.
// YouTube sends about 100 videos per page. A first-page read made everything past
// it look absent: those videos were added again, failed verification, were
// un-recorded and came back on the next sync, even after the user removed them.
// A read that is not complete is no answer at all; sync must not act on a guess.
// One exception: the reader only knows an empty playlist by its exact English
// message. It also reports, separately, a body that lists no video, continues
// nowhere and shows no count (`noVideos`). That is an empty Watch Later in any
// wording, and a first sync must be able to fill it.
export async function readWatchLater(run) {
  let result;
  try { result = await run({ type: 'read', playlistId: 'WL' }); } catch (/** @type {any} */ err) {
    return { ok: false, ids: [], error: err?.message || 'Watch Later could not be read.' };
  }
  if (!result) return { ok: false, ids: [], error: 'No result from page.' };
  if (!result.ok) return { ok: false, ids: [], error: result.error || 'Watch Later could not be read.' };
  if (!result.complete) {
    if (result.noVideos === true && result.fingerprint) return { ok: true, ids: [], fingerprint: result.fingerprint };
    const detail = result.warnings?.[0];
    return { ok: false, ids: [], fingerprint: result.fingerprint, error: `Watch Later could not be read to the end${detail ? `: ${detail}` : '.'}` };
  }
  const ids = new Set();
  for (const item of Array.isArray(result.items) ? result.items : []) if (typeof item?.videoId === 'string') ids.add(item.videoId);
  return { ok: true, ids: Array.from(ids), fingerprint: result.fingerprint };
}

// --- Sync orchestration ------------------------------------------------------
// deps: storage {get,set}, fetchEntries(id), ensureTab() -> {tabId, created},
// closeTab(tabId), readWatchLater(tabId), addVideo(tabId, videoId), now(),
// pause() (rate-limit gap between adds), emit(message) (live popup updates).

const FEED_CONCURRENCY = 4;

// Promise.allSettled over items, with at most `limit` calls of fn in flight.
export async function mapSettled(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      try { results[i] = { status: 'fulfilled', value: await fn(items[i], i) }; }
      catch (reason) { results[i] = { status: 'rejected', reason }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function createSync(deps) {
  const { storage } = deps;
  let running = false;
  const emit = message => { try { deps.emit?.(message); } catch { /* no popup listening */ } };

  // During a sync, log lines are buffered and written in one storage get+set at checkpoints
  // (state changes, each recorded add, and the end of the run) instead of once per line.
  let pendingLog = /** @type {any[] | null} */ (null);

  async function persistLog(entries) {
    const { [KEYS.log]: log = [] } = await storage.get(KEYS.log);
    await storage.set({ [KEYS.log]: [...log, ...entries].slice(-MAX_LOG_ENTRIES) });
  }

  async function flushLog() {
    if (!pendingLog?.length) return;
    const batch = pendingLog;
    pendingLog = [];
    await persistLog(batch);
  }

  async function appendLog(text, level = 'info') {
    const entry = { ts: deps.now(), text, level };
    if (pendingLog) pendingLog.push(entry);
    else await persistLog([entry]);
    emit({ type: 'WL_PROGRESS', entry });
    return entry;
  }

  // `behind` travels with the clock in one write: a clock that moved without it would
  // leave a playlist's unread uploads outside every window.
  async function setState(inProgress, lastSyncTimestamp, behind) {
    await flushLog();
    const update = { [KEYS.inProgress]: inProgress };
    if (lastSyncTimestamp !== undefined) update[KEYS.lastSync] = lastSyncTimestamp;
    if (behind !== undefined) update[KEYS.behind] = behind;
    await storage.set(update);
    emit({ type: 'WL_STATE', inProgress, lastSyncTimestamp });
  }

  const saveAdded = async addedIds => {
    await flushLog();
    await storage.set({ [KEYS.added]: Array.from(addedIds).slice(-MAX_ADDED_IDS) });
  };

  async function runSync() {
    if (running) return { started: false };
    running = true;
    pendingLog = [];
    try {
      if ((await storage.get(KEYS.inProgress))[KEYS.inProgress]) {
        await appendLog('Sync already in progress, ignoring duplicate request.', 'muted');
        return { started: false };
      }
      const startedAt = deps.now();
      await setState(true);
      await appendLog('Sync started...');
      try {
        return await syncOnce(startedAt);
      } catch (/** @type {any} */ err) {
        await appendLog(`Sync failed: ${err.message}`, 'error');
        await setState(false);
        return { started: true, error: err.message };
      }
    } finally {
      try { await flushLog(); } catch { /* logging must not mask the sync result */ }
      pendingLog = null;
      running = false;
    }
  }

  async function syncOnce(startedAt) {
    const stored = await storage.get([KEYS.sources, KEYS.lastSync, KEYS.added, KEYS.behind]);
    const sources = normalizeSources(stored[KEYS.sources]);
    const lastSync = stored[KEYS.lastSync] ?? 0;
    const addedIds = new Set(stored[KEYS.added] || []);
    // One clock for everything froze it for good as soon as one playlist was deleted or made
    // private: its feed fails on every sync. A playlist whose feed fails now keeps its own
    // place instead, and the others move on. It is never ahead of the shared clock.
    const behind = stored[KEYS.behind] && typeof stored[KEYS.behind] === 'object' ? stored[KEYS.behind] : {};
    const since = source => Number.isFinite(behind[source.id]) ? Math.min(behind[source.id], lastSync) : lastSync;

    if (!sources.length) {
      await appendLog('No playlists selected. Tick some playlists first.');
      await setState(false);
      return { started: true, added: 0, needsSources: true };
    }

    // Phase 1: fetch + parse every selected playlist's feed.
    const candidates = new Map(), unread = {};
    let skipped = 0, feedErrors = 0;
    // Feeds are fetched FEED_CONCURRENCY at a time; results are logged in source order.
    await appendLog(`Checking ${sources.length} playlist feed(s)...`);
    const results = await mapSettled(sources, FEED_CONCURRENCY, source => deps.fetchEntries(source.id));
    for (let s = 0; s < sources.length; s++) {
      const source = sources[s];
      const label = source.label || source.id;
      try {
        if (results[s].status === 'rejected') throw results[s].reason;
        const entries = results[s].value, from = since(source);
        const fresh = selectNewEntries(entries, from, addedIds);
        skipped += entries.length - fresh.length;
        await appendLog(`Found ${fresh.length} new video(s) in "${label}" (of ${entries.length} in feed).`);
        if (feedLooksTruncated(entries, fresh, from)) await appendLog(`Every video in "${label}" is new, so older uploads may have been missed (feeds only list about 15).`, 'warn');
        // Defer filtering the durable added record until the current account is known.
        // A video in two playlists is judged by the one that is further behind.
        for (const entry of entries) {
          const known = candidates.get(entry.videoId);
          if (known) known.since = Math.min(known.since, from);
          else candidates.set(entry.videoId, { ...entry, since: from });
        }
      } catch (/** @type {any} */ err) {
        feedErrors++;
        unread[source.id] = since(source);
        await appendLog(`Failed to fetch/parse playlist "${label}": ${err.message}`, 'error');
      }
    }
    // With no feed read at all (offline, say) nothing was processed, so nothing moves.
    const nothingRead = feedErrors === sources.length;
    const feedNote = feedErrors ? ` ${feedErrors} playlist feed(s) could not be read; their uploads since the last successful check are picked up once they can.` : '';

    let newVideos = Array.from(candidates.values()).sort((a, b) => a.publishedMs - b.publishedMs);
    await appendLog(`${newVideos.length} video(s) to check across all playlists.`);

    if (!newVideos.length) {
      if (nothingRead) {
        await appendLog(`Sync incomplete: ${feedErrors} playlist feed(s) failed. Try again later.`, 'error');
        await setState(false);
      } else {
        await appendLog(`Sync complete: 0 added, ${skipped} skipped (already synced).${feedNote}`, feedErrors ? 'warn' : 'info');
        await setState(false, startedAt, unread);
      }
      return { started: true, added: 0, errors: feedErrors };
    }

    // Phase 2: adds run inside a YouTube tab; acquire one only when there is work.
    let added = 0, errors = 0, aborted = false, verified = /** @type {{ landed: number, attempted: number } | null} */ (null), verificationFailed = false;
    const attempted = [], unsettled = /** @type {any[]} */ ([]);
    const { tabId, created } = await deps.ensureTab();
    try {
      // Read Watch Later BEFORE adding: skip what is already there, repair the record.
      const before = await deps.readWatchLater(tabId);
      if (!before.ok || !before.fingerprint) {
        await appendLog(`Could not verify Watch Later and its account (${before.error || 'account identity unavailable'}). Open YouTube signed in, then try again.`, 'error');
        aborted = true;
        newVideos = [];
      }
      let accountChanged = false;
      if (before.ok && before.fingerprint) {
        // addedVideoIds describes ONE account's Watch Later; a different account makes it meaningless.
        const previous = (await storage.get(KEYS.fingerprint))[KEYS.fingerprint];
        if (previous && previous !== before.fingerprint) {
          accountChanged = true;
          addedIds.clear();
          await storage.set({ [KEYS.added]: [] });
          await appendLog('A different YouTube account is signed in than on the last sync. The added-videos record was reset; videos will be added to the account that is signed in now.', 'muted');
        }
        await storage.set({ [KEYS.fingerprint]: before.fingerprint });
      }
      if (!aborted) {
        newVideos = newVideos.filter(video => video.publishedMs > (accountChanged ? 0 : video.since) && !addedIds.has(video.videoId));
        const present = new Set(before.ids);
        const alreadyThere = newVideos.filter(video => present.has(video.videoId));
        if (alreadyThere.length) {
          await appendLog(`${alreadyThere.length} already in Watch Later - skipping and recording them.`, 'muted');
          for (const video of alreadyThere) addedIds.add(video.videoId);
          await saveAdded(addedIds);
          newVideos = newVideos.filter(video => !present.has(video.videoId));
        }
      }

      for (let i = 0; i < newVideos.length; i++) {
        const video = newVideos[i];
        emit({ type: 'WL_TICK', current: i + 1, total: newVideos.length, title: video.title });
        try {
          const result = await deps.addVideo(tabId, video.videoId, before.fingerprint);
          if (result.ok) {
            await appendLog(`Added: "${video.title}"`, 'success');
            added++;
            attempted.push(video.videoId);
            // Persist after each confirmed add: a worker can be terminated mid-run.
            addedIds.add(video.videoId);
            await saveAdded(addedIds);
          } else if (result.unknown) {
            // Not a failure yet, and never sent again in this run: the read below settles it.
            await appendLog(`No answer adding "${video.title}" (${result.error}). Checking Watch Later before deciding.`, 'warn');
            unsettled.push(video);
          } else if (result.status === 401 || result.status === 403) {
            await appendLog(`Auth error (${result.status}) adding "${video.title}" - session may have expired. Stopping remaining adds.`, 'error');
            errors++;
            aborted = true;
            break;
          } else {
            await appendLog(`Could not add "${video.title}" (${result.error || 'HTTP ' + result.status}). Skipping.`, 'error');
            errors++;
          }
        } catch (/** @type {any} */ err) {
          // The page may have sent the request before the call broke off.
          await appendLog(`No answer adding "${video.title}" (${err.message}). Checking Watch Later before deciding.`, 'warn');
          unsettled.push(video);
        }
        if (i < newVideos.length - 1 && !aborted) await deps.pause();
      }

      // Read Watch Later AFTER adding so the summary reports what YouTube holds.
      if (added > 0 || unsettled.length) {
        const after = await deps.readWatchLater(tabId);
        if (after.ok && after.fingerprint === before.fingerprint) {
          const present = new Set(after.ids);
          // An add that got no answer is settled by what Watch Later holds now.
          for (const video of unsettled.filter(video => present.has(video.videoId))) {
            await appendLog(`Added: "${video.title}" (found in Watch Later)`, 'success');
            added++;
            attempted.push(video.videoId);
            addedIds.add(video.videoId);
            await saveAdded(addedIds);
          }
          const missing = unsettled.filter(video => !present.has(video.videoId));
          if (missing.length) {
            errors += missing.length;
            await appendLog(`${missing.length} add(s) got no answer and are not in Watch Later. They are retried next time.`, 'error');
          }
          const landed = attempted.filter(id => present.has(id));
          verified = { landed: landed.length, attempted: attempted.length };
          if (landed.length < attempted.length) {
            for (const id of attempted.filter(id => !present.has(id))) addedIds.delete(id);
            await saveAdded(addedIds);
            await appendLog(`Verification: only ${landed.length} of ${attempted.length} are actually in Watch Later. The rest were un-recorded and will be retried.`, 'error');
          } else if (landed.length) {
            await appendLog(`Verified all ${landed.length} in Watch Later.`, 'success');
          }
        } else {
          verificationFailed = true;
          errors++;
          const open = unsettled.length ? ` ${unsettled.length} add(s) that got no answer are not recorded and are checked again next time.` : '';
          await appendLog(`Could not verify the additions (${after.error || 'YouTube account changed'}). Last sync time is unchanged; recorded additions are kept to avoid replaying them.${open}`, 'error');
        }
      }
    } finally {
      if (created) await deps.closeTab(tabId).catch(() => {}); // only close what we opened
    }

    const confirmedAdded = verified ? verified.landed : verificationFailed ? 0 : added;
    if (confirmedAdded > 0) await storage.set({ [KEYS.lastAddedAt]: deps.now() });

    // Any branch that keeps the clock also keeps every playlist's own place untouched.
    if (aborted) {
      // Do not advance the clock: videos never attempted must stay inside the window.
      await appendLog(`Sync stopped early: ${added} added, ${errors + feedErrors} error(s). Last sync time left unchanged so the remaining videos are retried next time.`);
      await setState(false);
    } else if (errors > 0 || (verified && verified.landed < verified.attempted)) {
      const shortfall = verified ? verified.attempted - verified.landed : 0;
      const detail = shortfall ? `${added} added but ${shortfall} not found in Watch Later` : `${added} added, ${skipped} skipped`;
      await appendLog(`Sync finished with ${errors + feedErrors} error(s): ${detail}. Last sync time left unchanged so the affected videos are retried next time.`);
      await setState(false);
    } else {
      // Everything that was read was dealt with. Playlists that were not read stay where they were.
      const suffix = verified ? ` (${verified.landed} verified in Watch Later)` : '';
      await appendLog(`Sync complete: ${added} added, ${skipped} skipped (already synced)${suffix}.${feedNote}`, feedErrors ? 'warn' : 'info');
      await setState(false, startedAt, unread);
    }
    const shortfall = verified ? verified.attempted - verified.landed : 0;
    return { started: true, added: confirmedAdded, errors: errors + feedErrors + shortfall, aborted };
  }

  return { runSync, appendLog };
}
