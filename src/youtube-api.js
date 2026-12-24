/**
 * Serialized into YouTube's MAIN world. Keep every dependency inside this
 * function; credentials and raw responses must never leave the page.
 * InnerTube is undocumented. Renderer/action references:
 * https://github.com/LuanRT/YouTube.js/blob/main/src/core/managers/PlaylistManager.ts
 */
export async function youtubeCommand(command) {
  // Chrome hands the worker `null` when an injected function throws, so the reason for a refusal
  // ("Sign in to YouTube…", "account changed") never arrived and every one of them read as "no
  // usable result". Nothing leaves this function as an exception: a refusal is a value with its reason.
  // For a change, `refused` says whether YouTube certainly did not carry it out: the request never
  // left, or YouTube answered no. Without it the outcome is unknown, and only a read can settle it.
  let changeSent = false;
  try { return await run(); } catch (/** @type {any} */ error) {
    const refused = ['edit', 'create'].includes(command?.type) && (!changeSent || error?.refused === true);
    return { ok: false, error: typeof error?.message === 'string' && error.message ? error.message : 'YouTube returned no usable result.', ...(refused ? { refused } : {}) };
  }
  async function run() {
    const origin = 'https://www.youtube.com';
    if (location.origin !== origin) throw new Error('Open a YouTube page to use playlist tools.');
    const ownKeys = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).every(key => allowed.includes(key));
    const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{2,128}$/.test(value);
    const videoId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{11}$/.test(value);
    const occurrenceId = value => typeof value === 'string' && value.length > 0
      && value.length <= 2048 && !/[\u0000-\u0020\u007f]/.test(value);
    const commandSchemas = {
      read: ['type', 'playlistId', 'pickerVideoId', 'allVideos'], edit: ['type', 'playlistId', 'action', 'actions', 'expectedFingerprint'],
      playlists: ['type', 'videoId'], library: ['type', 'maxPages'], peek: ['type', 'playlistId', 'limit'], account: ['type'], create: ['type', 'title', 'videoIds', 'expectedFingerprint']
    };
    if (!Object.hasOwn(commandSchemas, command?.type) || !ownKeys(command, commandSchemas[command.type])) {
      throw new Error('Invalid playlist command.');
    }
    if (['edit', 'create'].includes(command.type)
      && (typeof command.expectedFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(command.expectedFingerprint))) {
      throw new Error('Refresh the playlist to confirm your YouTube account before making changes.');
    }
    if (['read', 'edit', 'peek'].includes(command.type) && !id(command.playlistId)) {
      throw new Error('A valid playlist ID is required.');
    }
    if (command.type === 'read' && command.pickerVideoId !== undefined && !videoId(command.pickerVideoId)) {
      throw new Error('Invalid playlist picker video ID.');
    }
    if (command.type === 'read' && command.allVideos !== undefined && typeof command.allVideos !== 'boolean') {
      throw new Error('Invalid playlist command.');
    }
    if (command.type === 'edit') {
      const actions = command.actions || (command.action ? [command.action] : []);
      const schemas = {
        ACTION_ADD_VIDEO: ['action', 'addedVideoId'],
        ACTION_REMOVE_VIDEO: ['action', 'setVideoId'],
        ACTION_MOVE_VIDEO_AFTER: ['action', 'setVideoId', 'movedSetVideoIdPredecessor']
      };
      if (!Array.isArray(actions) || !actions.length || actions.length > 50) {
        throw new Error('Provide between 1 and 50 playlist actions.');
      }
      for (const action of actions) {
        if (!Object.hasOwn(schemas, action?.action) || !ownKeys(action, schemas[action.action])) {
          throw new Error('This playlist action is not permitted.');
        }
        if (action.action === 'ACTION_ADD_VIDEO' ? !videoId(action.addedVideoId) : !occurrenceId(action.setVideoId)) {
          throw new Error('The action needs an exact video or playlist occurrence ID.');
        }
        if (action.action === 'ACTION_MOVE_VIDEO_AFTER' && action.movedSetVideoIdPredecessor !== undefined
          && (!occurrenceId(action.movedSetVideoIdPredecessor) || action.setVideoId === action.movedSetVideoIdPredecessor)) {
          throw new Error('The reorder predecessor is invalid.');
        }
      }
      if (command.action && command.actions) {
        throw new Error('This playlist action is not permitted.');
      }
    } else if (command.type === 'playlists') {
      if (command.videoId !== undefined && !videoId(command.videoId)) throw new Error('Invalid video ID.');
    } else if (command.type === 'create') {
      if (typeof command.title !== 'string' || !command.title.trim() || command.title.length > 150
        || !Array.isArray(command.videoIds) || command.videoIds.length > 500 || !command.videoIds.every(videoId)) {
        throw new Error('Provide a playlist title and valid video IDs (at most 500).');
      }
    } else if (command.type === 'library') {
      if (command.maxPages !== undefined && !(Number.isInteger(command.maxPages) && command.maxPages >= 1 && command.maxPages <= 40)) {
        throw new Error('Invalid page limit.');
      }
    } else if (command.type === 'peek') {
      if (command.limit !== undefined && !(Number.isInteger(command.limit) && command.limit >= 1 && command.limit <= 50)) {
        throw new Error('Invalid item limit.');
      }
    } else if (!['read', 'account'].includes(command.type)) {
      throw new Error('Unknown playlist command.');
    }

    // innertube.js is injected into the MAIN world by a manifest content script
    // (world: MAIN) and exposes this helper object.
    const IT = globalThis.YTInnertube;
    if (!IT) throw new Error('YouTube helper did not load. Reload YouTube and try again.');
    const cfg = window.ytcfg;
    const config = name => cfg?.get?.(name);
    const context = IT.requireContext(config);
    const { accountIndex, delegated, seed: identitySeed } = IT.accountIdentity(config);
    const fingerprint = await IT.digestHex('SHA-256', identitySeed);
    if (command.expectedFingerprint && command.expectedFingerprint !== fingerprint) {
      throw new Error('YouTube account changed. Review the operation again.');
    }
    const sapisid = IT.getSapisid(document.cookie);
    if (!sapisid || config('LOGGED_IN') === false) throw new Error('Sign in to YouTube before managing playlists.');
    const text = value => typeof value === 'string' ? value : value?.simpleText
      || (Array.isArray(value?.runs) ? value.runs.map(run => run.text || '').join('') : '');
    // Locate named containers, never collect videos or continuations globally.
    function containers(node, name, output = [], depth = 0) {
      if (!node || typeof node !== 'object' || depth > 30) return output;
      if (Array.isArray(node)) {
        for (const child of node) containers(child, name, output, depth + 1);
      } else if (Object.hasOwn(node, name)) {
        output.push(node[name]);
      } else {
        for (const child of Object.values(node)) containers(child, name, output, depth + 1);
      }
      return output;
    }
    function assertSession() {
      if (IT.accountIdentity(config).seed !== identitySeed
        || IT.getSapisid(document.cookie) !== sapisid
        || config('LOGGED_IN') === false) {
        throw new Error('YouTube account changed. Review the operation again.');
      }
    }
    async function request(path, body, mutation = false) {
      assertSession();
      const authorization = await IT.sapisidHashHeader(sapisid);
      assertSession();
      const headers = IT.buildHeaders({ get: config, context, authorization, accountIndex, delegated });
      const url = { href: IT.endpointUrl(config, path) };
      let response, sessionError = /** @type {any} */ (null);
      if (mutation) changeSent = true;
      try {
        // The 25 s limit is per attempt. A 429 was not processed, so waiting it out
        // must not use up the limit and turn a known outcome into an unknown one.
        response = await IT.fetchWithBackoff(url.href, {
          method: 'POST', credentials: 'include', headers,
          body: JSON.stringify({ context, ...body })
        }, {
          timeoutMs: 25000,
          // A retry is a new request: the same account must still be signed in.
          // Every attempt before it was turned away with a 429, so nothing was carried out.
          beforeRetry: () => { try { assertSession(); } catch (/** @type {any} */ error) { error.refused = true; sessionError = error; throw error; } }
        });
      } catch (/** @type {any} */ error) {
        if (sessionError) throw sessionError;
        // A read that failed fast may be tried again; one that timed out already used its limit.
        throw Object.assign(new Error(mutation ? 'YouTube request interrupted; outcome is unknown. Refresh before retrying.'
          : 'Could not read YouTube. Check your connection and try again.'), { transient: !mutation && error?.name !== 'AbortError' });
      }
      if (!response.ok) {
        throw Object.assign(new Error(`YouTube request failed (HTTP ${response.status}).${mutation ? ' Refresh before retrying.' : ''}`),
          { transient: !mutation && response.status >= 500, refused: response.status >= 400 && response.status < 500 && response.status !== 408 });
      }
      let data;
      try { data = await response.json(); } catch {
        throw Object.assign(new Error('YouTube returned an unreadable response; refresh before retrying.'), { transient: !mutation });
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('YouTube returned an unexpected response.');
      if (data.error || (data.status && data.status !== 'STATUS_SUCCEEDED')) {
        throw Object.assign(new Error(`YouTube rejected the request${data.error?.code ? ` (${data.error.code})` : ''}. Refresh before retrying.`),
          // A failed create that still names a playlist may have made it.
          { refused: !(data.error?.code >= 500) && !(path === 'playlist/create' && data.playlistId) });
      }
      if (containers(data.alerts, 'alertRenderer').some(alert => alert.type === 'ERROR')) {
        // An answered edit is settled. A new playlist may exist even beside an error notice.
        throw Object.assign(new Error('YouTube reported a playlist error. Refresh before retrying.'), { refused: path !== 'playlist/create' });
      }
      return data;
    }
    // Continuation pages are read-only. A transient failure (network error, HTTP
    // 5xx, unreadable body) is tried again in place, twice at most, instead of
    // discarding every page already read. Each try rechecks the session first;
    // account changes, rejections, rate limits and timeouts are never retried here.
    async function requestPage(token) {
      for (let attempt = 0; ; attempt++) {
        try { return await request('browse', { continuation: token }); } catch (/** @type {any} */ error) {
          if (!error.transient || attempt >= 2) throw error;
          await new Promise(resolve => setTimeout(resolve, 400 * 3 ** attempt));
        }
      }
    }

    if (command.type === 'account') {
      // Queueing links only needs the current identity. The destination read and
      // every subsequent edit still verify that identity against live playlists.
      assertSession();
      return { ok: true, fingerprint };
    }
    if (command.type === 'edit') {
      const actions = command.actions || [command.action];
      const data = await request('browse/edit_playlist', { playlistId: command.playlistId, actions }, true);
      if (data.status !== 'STATUS_SUCCEEDED') {
        throw new Error('YouTube did not confirm the action; outcome is unknown. Refresh before retrying.');
      }
      return { ok: true, acknowledged: true, verified: false, fingerprint };
    }
    if (command.type === 'create') {
      const data = await request('playlist/create', {
        title: command.title.trim(), videoIds: command.videoIds, privacyStatus: 'PRIVATE'
      }, true);
      if (!id(data.playlistId)) throw new Error('Playlist creation outcome is unknown. Check your playlists before retrying.');
      return { ok: true, playlistId: data.playlistId, fingerprint };
    }
    if (command.type === 'library') {
      // Saved playlists from Library > Playlists (browse FEplaylist_aggregation), following
      // continuation pages. Only {id, title, count} leave this function, never raw responses.
      const found = new Map();
      const countOf = node => {
        let best = '';
        (function walk(value, depth) {
          if (best || depth > 12 || !value || typeof value !== 'object') return;
          if (Array.isArray(value)) { value.forEach(child => walk(child, depth + 1)); return; }
          for (const child of Object.values(value)) {
            if (typeof child === 'string' && /^\s*[\d,.]+\s+videos?\s*$/i.test(child)) { best = child.trim(); return; }
            walk(child, depth + 1);
          }
        })(node, 0);
        return best;
      };
      function collectLibrary(node, depth = 0) {
        if (!node || typeof node !== 'object' || depth > 40) return;
        if (Array.isArray(node)) { node.forEach(child => collectLibrary(child, depth + 1)); return; }
        for (const key of ['gridPlaylistRenderer', 'playlistRenderer']) {
          const renderer = node[key];
          if (renderer && id(renderer.playlistId) && !found.has(renderer.playlistId)) {
            found.set(renderer.playlistId, { id: renderer.playlistId, title: text(renderer.title).trim(),
              count: text(renderer.videoCountShortText || renderer.videoCountText).trim() });
          }
        }
        const lockup = node.lockupViewModel;
        if (lockup && lockup.contentType === 'LOCKUP_CONTENT_TYPE_PLAYLIST' && id(lockup.contentId) && !found.has(lockup.contentId)) {
          const watch = containers(lockup.rendererContext, 'watchEndpoint').find(endpoint => videoId(endpoint?.videoId));
          found.set(lockup.contentId, { id: lockup.contentId,
            title: String(lockup.metadata?.lockupMetadataViewModel?.title?.content || '').trim(), count: countOf(lockup),
            ...(watch ? { watchVideoId: watch.videoId } : {}) });
        }
        for (const child of Object.values(node)) collectLibrary(child, depth + 1);
      }
      const nextToken = data => {
        const tokens = containers(data, 'continuationCommand').map(item => item?.token)
          .filter(token => typeof token === 'string' && token.length > 0 && token.length < 8192);
        return tokens[tokens.length - 1] || null;
      };
      let data = await request('browse', { browseId: 'FEplaylist_aggregation' });
      const seenTokens = new Set();
      let pages = 1, truncated = false;
      for (;;) {
        collectLibrary(data);
        const token = nextToken(data);
        if (!token || seenTokens.has(token)) break;
        if (pages >= (command.maxPages || 40)) { truncated = true; break; }
        seenTokens.add(token);
        data = await requestPage(token);
        pages++;
      }
      assertSession();
      const playlists = [...found.values()].filter(item => !['WL', 'LL'].includes(item.id))
        .map(item => ({ ...item, title: item.title || item.id }));
      return { ok: true, playlists, truncated, fingerprint };
    }
    if (command.type === 'peek') {
      // Quick preview for the rail flyout: the first page only, never continuations.
      // Only display fields leave this function.
      const data = await request('browse', { browseId: `VL${command.playlistId}` });
      const limit = command.limit || 30, items = [];
      for (const list of containers(data.contents, 'playlistVideoListRenderer')) {
        for (const row of Array.isArray(list?.contents) ? list.contents : []) {
          const video = row?.playlistVideoRenderer;
          if (!video || video.style === 'PLAYLIST_VIDEO_RENDERER_STYLE_RECOMMENDED_VIDEO' || !videoId(video.videoId)) continue;
          if (items.length >= limit) break;
          items.push({ videoId: video.videoId, title: text(video.title).trim() || 'Untitled video',
            channel: text(video.shortBylineText || video.longBylineText).trim(), duration: text(video.lengthText).trim() });
        }
      }
      assertSession();
      return { ok: true, playlistId: command.playlistId, items, fingerprint };
    }
    if (command.type === 'playlists') {
      const data = await request('playlist/get_add_to_playlist', { videoIds: command.videoId ? [command.videoId] : [] });
      const menus = containers(data.contents, 'addToPlaylistRenderer');
      if (menus.length !== 1 || !Array.isArray(menus[0]?.playlists)) {
        throw new Error('YouTube playlist picker format changed. Open the destination playlist directly.');
      }
      const playlists = [];
      for (const row of menus[0].playlists) {
        const option = row.playlistAddToOptionRenderer;
        if (!option || !id(option.playlistId)) continue;
        playlists.push({ id: option.playlistId, playlistId: option.playlistId,
          title: text(option.title), privacy: option.privacy || '',
          containsSelectedVideos: option.containsSelectedVideos || '' });
      }
      return { ok: true, playlists, fingerprint };
    }

    // YouTube leaves some videos out of a playlist until "Show unavailable videos" is on, and numbers
    // the rest without them. The read has to match what the page shows. The caller may say which view
    // it means; otherwise the page does: its menu then offers to hide them again (`wgYCCAE`).
    const allVideos = command.allVideos ?? [...document.querySelectorAll?.('ytd-browse[page-subtype="playlist"]') || []]
      .some((/** @type {any} */ page) => containers([page.data?.header, page.data?.sidebar], 'browseEndpoint')
        .some(endpoint => endpoint?.browseId === `VL${command.playlistId}` && String(endpoint.params).startsWith('wgYCCAE')));
    const data = await request('browse', { browseId: `VL${command.playlistId}`, ...(allVideos ? { params: 'wgYCCAA=' } : {}) });
    const lists = containers(data.contents, 'playlistVideoListRenderer');
    const header = data.header?.playlistHeaderRenderer;
    const modernActions = data.header?.pageHeaderRenderer?.content?.pageHeaderViewModel?.actions;
    const actionReferences = [];
    const headerSchemaPaths = [];
    // The modern header puts playlist identity inside its action commands rather
    // than on the header itself. Restrict references to that header's actions;
    // unrelated body/sidebar links must never identify this playlist.
    function inspectActions(node, path = 'actions', depth = 0) {
      if (!node || typeof node !== 'object' || depth > 30) return;
      if (Array.isArray(node)) {
        for (const child of node) inspectActions(child, `${path}[]`, depth + 1);
        return;
      }
      for (const [key, value] of Object.entries(node)) {
        // Diagnostics contain schema paths only, never IDs, labels, tokens or
        // credential values. Unknown dynamic keys are omitted as well.
        if (!/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(key)) continue;
        const childPath = `${path}.${key}`;
        if (/Renderer$|ViewModel$|Endpoint$|Command$/.test(key)
          && headerSchemaPaths.length < 100 && !headerSchemaPaths.includes(childPath)) headerSchemaPaths.push(childPath);
        if (key === 'playlistId' && id(value)) actionReferences.push({ path: childPath, id: value });
        if (key === 'browseId' && path.endsWith('.browseEndpoint') && typeof value === 'string'
          && value.startsWith('VL') && id(value.slice(2))) actionReferences.push({ path: childPath, id: value.slice(2) });
        inspectActions(value, childPath, depth + 1);
      }
    }
    inspectActions(modernActions);
    const tabs = data.contents?.twoColumnBrowseResultsRenderer?.tabs;
    const tabRenderers = Array.isArray(tabs) ? tabs.map(tab => tab.tabRenderer).filter(Boolean) : [];
    const selectedTabs = tabRenderers.filter(tab => tab.selected === true);
    const selectedTab = selectedTabs.length === 1 ? selectedTabs[0]
      : !selectedTabs.length && tabRenderers.length === 1 ? tabRenderers[0] : null;
    const selectedBody = selectedTab?.content;
    const sections = selectedBody?.sectionListRenderer?.contents;
    const bodyRows = Array.isArray(sections) ? sections.flatMap(section =>
      Array.isArray(section.itemSectionRenderer?.contents) ? section.itemSectionRenderer.contents : [section]) : [];
    let canonicalId = /** @type {string | null} */ (null);
    const canonical = data.microformat?.microformatDataRenderer?.urlCanonical;
    if (typeof canonical === 'string') {
      try {
        const url = new URL(canonical, origin);
        if (url.protocol === 'https:' && ['youtube.com', 'www.youtube.com'].includes(url.hostname)
          && url.pathname === '/playlist') canonicalId = url.searchParams.get('list');
      } catch { /* An unrecognized URL cannot establish identity. */ }
    }
    const identityIds = [...lists.map(list => list.playlistId), header?.playlistId, canonicalId,
      ...actionReferences.map(reference => reference.id)].filter(Boolean);
    if (identityIds.some(playlistId => playlistId !== command.playlistId)) {
      throw new Error('YouTube returned a different playlist. Refresh the page.');
    }
    const warnings = [];
    const result = { ok: true, playlistId: command.playlistId, fingerprint, items: /** @type {any[]} */ ([]),
      title: data.metadata?.playlistMetadataRenderer?.title || text(header?.title) || command.playlistId,
      complete: false, editable: false, canReorder: false, noVideos: false, allVideos, warnings,
      diagnostics: {
        listCount: lists.length,
        listKeys: lists.map(list => Object.keys(list || {})),
        headerRenderers: Object.keys(data.header || {}),
        microformatRenderers: Object.keys(data.microformat || {}),
        selectedBodyRenderers: Object.keys(selectedBody || {}),
        bodyRowRenderers: [...new Set(bodyRows.flatMap(row => Object.keys(row || {}).filter(key => key.endsWith('Renderer'))))],
        headerActionSchemaPaths: headerSchemaPaths,
        headerIdentityPaths: [...new Set(actionReferences.map(reference => reference.path))].slice(0, 100),
        identity: { list: lists.some(list => list.playlistId === command.playlistId),
          header: header?.playlistId === command.playlistId, canonical: canonicalId === command.playlistId,
          headerActions: actionReferences.some(reference => reference.id === command.playlistId), ownedPicker: false }
      } };
    // A playlist holding only Shorts comes back as a Shorts grid instead of a
    // video list. Each tile still carries its exact occurrence ID inside its own
    // "Remove from <this playlist>" command, so it is read with the same rules:
    // every tile must point at this playlist, IDs must be unique, and every page
    // must be accounted for. Anything else leaves the snapshot incomplete.
    const grids = bodyRows.filter(row => row?.richGridRenderer).map(row => row.richGridRenderer);
    if (!lists.length && grids.length === 1 && identityIds.length
      && Array.isArray(grids[0].contents) && grids[0].contents.length > 0
      && bodyRows.every(row => row?.richGridRenderer || row?.continuationItemRenderer)) {
      const seen = new Set();
      let recognized = true, editable = true, reorderable = true;
      const nextToken = rows => {
        const tokens = rows.filter(row => row?.continuationItemRenderer)
          .map(row => row.continuationItemRenderer.continuationEndpoint?.continuationCommand?.token);
        if (tokens.length > 1 || tokens.some(token => typeof token !== 'string' || !token)) { recognized = false; return null; }
        return tokens[0] || null;
      };
      const parseTiles = rows => {
        for (const row of rows) {
          if (row?.continuationItemRenderer) continue;
          const tile = row?.richItemRenderer?.content?.shortsLockupViewModel;
          const reel = tile?.onTap?.innertubeCommand?.reelWatchEndpoint;
          if (!tile || !videoId(reel?.videoId) || reel.playlistId !== command.playlistId) {
            recognized = false; warnings.push('A Shorts playlist row has an unsupported format.'); continue;
          }
          const edits = containers(tile.menuOnTap, 'playlistEditEndpoint');
          if (edits.some(edit => edit?.playlistId !== command.playlistId)) {
            recognized = false; warnings.push('A Shorts row refers to a different playlist.'); continue;
          }
          const actions = edits.flatMap(edit => Array.isArray(edit.actions) ? edit.actions : []);
          const removals = [...new Set(actions.filter(action => action?.action === 'ACTION_REMOVE_VIDEO').map(action => action.setVideoId))];
          const setVideoId = removals.length === 1 && occurrenceId(removals[0]) ? removals[0] : null;
          if (removals.length > 1 || (setVideoId && tile.entityId && tile.entityId !== setVideoId)) {
            recognized = false; warnings.push('A Shorts row has conflicting occurrence IDs.'); continue;
          }
          if (!setVideoId) editable = false;
          if (!actions.some(action => action?.action === 'ACTION_MOVE_VIDEO_AFTER' && action.setVideoId === setVideoId)) reorderable = false;
          if (setVideoId && seen.has(setVideoId)) { recognized = false; warnings.push('YouTube returned a repeated playlist occurrence.'); }
          if (setVideoId) seen.add(setVideoId);
          const position = result.items.length;
          result.items.push({
            key: `${command.playlistId}:${setVideoId || `unidentified-${position}`}`,
            setVideoId, videoId: reel.videoId, title: text(tile.overlayMetadata?.primaryText?.content).trim() || 'Short',
            channel: '', duration: '', durationSeconds: null,
            index: position, displayIndex: String(position + 1), playable: true
          });
        }
      };
      parseTiles(grids[0].contents);
      let token = nextToken([...grids[0].contents, ...bodyRows.filter(row => row?.continuationItemRenderer)]);
      const seenTokens = new Set();
      let pages = 1;
      while (token && recognized) {
        if (seenTokens.has(token) || pages >= 200) { warnings.push('Playlist pagination did not finish safely.'); recognized = false; break; }
        seenTokens.add(token);
        let next;
        try { next = await requestPage(token); } catch (/** @type {any} */ error) {
          warnings.push(error.message); recognized = false; break;
        }
        const batches = [next.onResponseReceivedActions, next.onResponseReceivedEndpoints, next.onResponseReceivedCommands]
          .flatMap(root => [...containers(root, 'appendContinuationItemsAction'), ...containers(root, 'reloadContinuationItemsCommand')]);
        pages++;
        // YouTube ends a Shorts grid with a continuation that returns nothing.
        if (!batches.length && !next.continuationContents) { token = null; break; }
        if (batches.length !== 1 || !Array.isArray(batches[0].continuationItems)) {
          recognized = false; warnings.push('YouTube continuation format is unrecognized.'); break;
        }
        parseTiles(batches[0].continuationItems);
        token = nextToken(batches[0].continuationItems);
      }
      result.editable = recognized && editable;
      result.canReorder = result.editable && reorderable;
      result.complete = recognized && !token;
      result.pages = pages;
      result.diagnostics.layout = 'shorts-grid';
      if (result.complete) assertSession();
      return result;
    }
    if (!lists.length) {
      // Empty playlists have a terminal message instead of a video list. Accept
      // only the observed exact marker in the selected tab's ordinary body.
      const emptyMessage = 'No videos in this playlist yet';
      const knownSections = Array.isArray(sections) && sections.length > 0
        && sections.every(section => section.itemSectionRenderer
          && Array.isArray(section.itemSectionRenderer.contents)
          && section.itemSectionRenderer.contents.length > 0
          && Object.keys(section).every(key => ['itemSectionRenderer', 'trackingParams'].includes(key))
          && Object.keys(section.itemSectionRenderer).every(key =>
            ['contents', 'trackingParams', 'sectionIdentifier', 'targetId', 'continuations'].includes(key)));
      const terminalEmpty = knownSections && bodyRows.length === 1 && bodyRows[0].messageRenderer
        && Object.keys(selectedBody).every(key => ['sectionListRenderer', 'trackingParams'].includes(key))
        && Object.keys(selectedBody.sectionListRenderer).every(key =>
          ['contents', 'trackingParams', 'targetId', 'continuations'].includes(key))
        && Object.keys(bodyRows[0]).every(key => ['messageRenderer', 'trackingParams'].includes(key))
        && text(bodyRows[0].messageRenderer.text).trim() === emptyMessage
        && !containers(selectedBody, 'continuationItemRenderer').length
        && sections.every(section => section.itemSectionRenderer.continuations === undefined
          || Array.isArray(section.itemSectionRenderer.continuations) && !section.itemSectionRenderer.continuations.length)
        && (selectedBody.sectionListRenderer.continuations === undefined
          || Array.isArray(selectedBody.sectionListRenderer.continuations) && !selectedBody.sectionListRenderer.continuations.length);
      const countText = text(header?.numVideosText).trim();
      const pageMetadata = data.header?.pageHeaderRenderer?.content?.pageHeaderViewModel
        ?.metadata?.contentMetadataViewModel?.metadataRows;
      const videoStats = [...(Array.isArray(header?.stats) ? header.stats.map(text) : []),
        ...(Array.isArray(pageMetadata) ? pageMetadata.flatMap(row =>
          Array.isArray(row.metadataParts) ? row.metadataParts.map(part => part.text?.content || '') : []) : [])]
        .filter(value => typeof value === 'string' && /^\s*[\d,.]+\s+videos?\s*$/i.test(value));
      const positiveCount = /\d/.test(countText) && Number(countText.replace(/[^\d]/g, '')) > 0
        || videoStats.some(value => Number(value.replace(/[^\d]/g, '')) > 0);
      if (!terminalEmpty || positiveCount) {
        warnings.push('YouTube playlist structure is unrecognized. No complete snapshot is available.');
        // The marker above is English and exact, so an empty playlist in another language, or
        // with other wording, is never `complete`. That stays so: the tools that edit a playlist
        // rely on it. `noVideos` is a separate, weaker answer for a caller that only asks what
        // the playlist holds (Watch Later sync): YouTube rendered a body for this signed-in
        // session, and it lists no video, continues nowhere and shows no count. A body this
        // reader cannot walk to the end, or anything that hints at videos, is not "empty".
        // (A page carrying an error notice never gets here: the request above rejects it.)
        const names = (node, keys, depth = 0) => {
          if (!node || typeof node !== 'object') return false;
          if (depth > 60) return true;
          if (Array.isArray(node)) return node.some(child => names(child, keys, depth + 1));
          return Object.keys(node).some(key => keys.includes(key) || names(node[key], keys, depth + 1));
        };
        const continues = node => {
          if (!node || typeof node !== 'object') return false;
          if (Array.isArray(node)) return node.some(continues);
          return Object.entries(node).some(([key, value]) => key === 'continuations' && (!Array.isArray(value) || value.length > 0) || continues(value));
        };
        const digits = value => { const shown = text(value).replace(/[^\d]/g, ''); return shown ? Number(shown) : 0; };
        // The legacy header and sidebar give the video count first, in any language.
        const shownCount = positiveCount || digits(header?.stats?.[0]) > 0
          || containers(data.sidebar, 'playlistSidebarPrimaryInfoRenderer').some(info => digits(info?.stats?.[0]) > 0);
        const body = data.contents;
        result.noVideos = !shownCount && !grids.length
          && Boolean(body) && typeof body === 'object' && Object.keys(body).length > 0
          && !names([body, data.header, data.sidebar], ['videoId'])
          && !names(body, ['continuationItemRenderer', 'continuationCommand', 'continuationEndpoint', 'nextContinuationData', 'reloadContinuationData'])
          && !continues(body)
          && data.responseContext?.mainAppWebResponseContext?.loggedOut !== true;
        if (result.noVideos) assertSession();
        return result;
      }
      let pickerOptions = /** @type {any[] | null} */ (null);
      async function emptyPickerOptions() {
        if (pickerOptions !== null) return pickerOptions;
        const picker = await request('playlist/get_add_to_playlist', {
          videoIds: command.pickerVideoId ? [command.pickerVideoId] : []
        });
        assertSession();
        const menus = containers(picker.contents, 'addToPlaylistRenderer');
        pickerOptions = menus.length === 1 && Array.isArray(menus[0]?.playlists)
          ? menus[0].playlists.map(row => row.playlistAddToOptionRenderer)
            .filter(option => option && id(option.playlistId)) : [];
        return /** @type {any[]} */ (pickerOptions);
      }
      if (!identityIds.length) {
        // Some authenticated empty playlist responses omit IDs even in the
        // modern header. Match the targeted browse's metadata against exactly
        // one owned picker option, including its requested ID and unique title.
        // An empty message or title alone can never establish identity.
        const metadataTitle = data.metadata?.playlistMetadataRenderer?.title;
        if (typeof metadataTitle !== 'string' || !metadataTitle.trim()) {
          warnings.push('YouTube did not identify the requested playlist.');
          return result;
        }
        try {
          const options = await emptyPickerOptions();
          const titleMatches = options.filter(option => text(option.title) === metadataTitle);
          const idMatches = options.filter(option => option.playlistId === command.playlistId);
          result.diagnostics.identity.ownedPicker = titleMatches.length === 1 && idMatches.length === 1
            && titleMatches[0] === idMatches[0];
        } catch {
          assertSession();
          warnings.push('Could not verify the empty playlist with your YouTube playlist picker.');
        }
        if (!result.diagnostics.identity.ownedPicker) {
          warnings.push('YouTube did not identify the requested playlist.');
          return result;
        }
      }
      result.complete = true;
      result.pages = 1;
      result.editable = header?.isEditable === true
        || containers(header || modernActions, 'playlistEditEndpoint').some(endpoint => endpoint.playlistId === command.playlistId);
      if (!result.editable) {
        try {
          const options = await emptyPickerOptions();
          result.editable = options.some(option => option.playlistId === command.playlistId);
        } catch (error) {
          warnings.push('Could not verify whether this empty playlist is editable.');
          // A changed session invalidates the entire read, including empty reads.
          try { assertSession(); } catch {
            result.complete = false;
            warnings.push('YouTube account changed. Review the operation again.');
          }
        }
      }
      assertSession();
      return result;
    }
    if (!identityIds.length) {
      warnings.push('YouTube did not identify the requested playlist.');
      return result;
    }
    if (lists.length !== 1 || !Array.isArray(lists[0]?.contents)) {
      warnings.push('YouTube playlist structure is unrecognized. No complete snapshot is available.');
      return result;
    }
    const list = lists[0];
    result.editable = list.isEditable === true;
    result.canReorder = list.canReorder === true;
    const seenOccurrences = new Set();
    const seenTokens = new Set();
    let recognized = true;
    function parseRows(rows) {
      let continuation = /** @type {string | null} */ (null);
      for (const row of rows) {
        const video = row?.playlistVideoRenderer;
        if (video) {
          // YouTube sometimes nests suggested videos in playlist results.
          if (video.style === 'PLAYLIST_VIDEO_RENDERER_STYLE_RECOMMENDED_VIDEO') continue;
          const position = result.items.length;
          const setVideoId = occurrenceId(video.setVideoId) ? video.setVideoId : null;
          if (setVideoId && seenOccurrences.has(setVideoId)) {
            recognized = false;
            warnings.push('YouTube returned a repeated playlist occurrence.');
          }
          if (setVideoId) seenOccurrences.add(setVideoId);
          const length = text(video.lengthText);
          const seconds = video.lengthSeconds == null || video.lengthSeconds === '' ? NaN : Number(video.lengthSeconds);
          result.items.push({
            key: `${command.playlistId}:${setVideoId || `unidentified-${position}`}`,
            setVideoId, videoId: videoId(video.videoId) ? video.videoId : null,
            title: text(video.title), channel: text(video.shortBylineText || video.longBylineText),
            duration: length || (Number.isFinite(seconds) ? String(seconds) : ''),
            durationSeconds: Number.isFinite(seconds) ? seconds : null,
            index: position, displayIndex: text(video.index), playable: video.isPlayable !== false
          });
        } else if (row?.continuationItemRenderer) {
          const token = row.continuationItemRenderer.continuationEndpoint?.continuationCommand?.token;
          if (typeof token !== 'string' || !token || continuation) recognized = false;
          else continuation = token;
        } else {
          recognized = false;
          warnings.push('A playlist row has an unsupported format.');
        }
      }
      return continuation;
    }
    let token = parseRows(list.contents);
    if (!token && Array.isArray(list.continuations) && list.continuations.length) {
      const legacyToken = list.continuations[0]?.nextContinuationData?.continuation;
      if (typeof legacyToken === 'string' && legacyToken) token = legacyToken;
      else recognized = false;
    }
    let pages = 1;
    while (token && recognized) {
      if (seenTokens.has(token) || pages >= 200) {
        warnings.push('Playlist pagination did not finish safely.');
        recognized = false;
        break;
      }
      seenTokens.add(token);
      let next;
      try { next = await requestPage(token); } catch (/** @type {any} */ error) {
        warnings.push(error.message);
        recognized = false;
        break;
      }
      const roots = [next.onResponseReceivedActions, next.onResponseReceivedEndpoints, next.onResponseReceivedCommands];
      const batches = roots.flatMap(root => [
        ...containers(root, 'appendContinuationItemsAction'),
        ...containers(root, 'reloadContinuationItemsCommand')
      ]).filter(batch => Array.isArray(batch.continuationItems)
        && (!list.targetId || !batch.targetId || batch.targetId === list.targetId));
      const legacy = next.continuationContents?.playlistVideoListContinuation;
      let rows;
      if (batches.length === 1) rows = batches[0].continuationItems;
      else if (!batches.length && Array.isArray(legacy?.contents)) rows = legacy.contents;
      else {
        recognized = false;
        warnings.push('YouTube continuation format is unrecognized.');
        break;
      }
      token = parseRows(rows);
      if (!token && Array.isArray(legacy?.continuations) && legacy.continuations.length) {
        const legacyToken = legacy.continuations[0]?.nextContinuationData?.continuation;
        if (typeof legacyToken === 'string' && legacyToken) token = legacyToken;
        else recognized = false;
      }
      pages++;
    }
    result.complete = recognized && !token;
    result.pages = pages;
    if (result.complete) assertSession();
    return result;
  }
}
