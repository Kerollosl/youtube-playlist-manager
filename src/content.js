(() => {
  'use strict';
  if (document.getElementById('yt-multiselect-tools')) return;
  // Every YouTube DOM selector lives here. They are third-party markup that
  // can change without notice: verify them on the live page before editing a
  // value. Each use site fails soft (does nothing) when a selector matches nothing.
  const SELECTORS = {
    app: 'ytd-app',
    rows: 'ytd-playlist-video-renderer,ytd-playlist-panel-video-renderer,ytd-video-renderer,ytd-rich-item-renderer,ytd-grid-video-renderer',
    playlistRow: 'ytd-playlist-video-renderer',
    // Playlists holding only Shorts render as a grid of Shorts tiles instead of list rows.
    playlistShortsTile: 'ytd-rich-grid-renderer ytd-rich-item-renderer',
    browsePage: 'ytd-browse',
    pageChildren: 'ytd-page-manager > *',
    pageManager: 'ytd-page-manager',
    masthead: 'ytd-masthead',
    mastheadEnd: 'ytd-masthead #end',
    mastheadButtons: '#buttons',
    miniGuide: 'ytd-mini-guide-renderer',
    miniGuideItems: 'ytd-mini-guide-renderer #items',
    chrome: 'ytd-mini-guide-renderer,ytd-masthead,tp-yt-app-drawer#guide',
    guideLinks: 'ytd-guide-renderer a[href]:not(.yt-multiselect-drawer-link),ytd-mini-guide-renderer a[href]:not(.yt-multiselect-sidebar-link)',
    guideDrawer: 'tp-yt-app-drawer#guide',
    drawerHomeItems: 'tp-yt-app-drawer#guide ytd-guide-renderer #sections > ytd-guide-section-renderer:first-of-type #items',
    guideEntry: 'ytd-guide-entry-renderer',
    miniGuideEntry: 'ytd-mini-guide-entry-renderer',
    duration: 'ytd-thumbnail-overlay-time-status-renderer #text, ytd-thumbnail-overlay-time-status-renderer span',
    titleLink: 'a#video-title,a#video-title-link',
    videoLink: 'a[href*="/watch?v="],a[href*="/shorts/"]',
    index: '#index',
    channel: '#channel-name,#byline-container'
  };
  const ROWS = SELECTORS.rows;
  const SHORTCUT = /mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';
  const host = document.createElement('div');
  host.id = 'yt-multiselect-tools';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<div class="bar" role="toolbar" aria-label="Selected videos" aria-busy="false" hidden>
    <button class="icon" data-action="close" title="Close selection" aria-label="Close selection">${svg('close')}</button>
    <button class="icon" data-action="all" role="checkbox" aria-checked="false" title="Select all" aria-label="Select all">${svg('clear')}</button>
    <span class="selection-info" aria-live="polite"><span class="count">0 selected</span><span class="duration" hidden></span><span class="hint">Click videos to select</span></span>
    <div class="toolbar-actions">
      <button class="text stop" data-action="stop" title="Stop after the current batch is verified" aria-label="Stop after current batch" hidden>Stop</button>
      <button class="text save primary" data-action="save" title="Save to playlist" aria-label="Save to playlist">${svg('save')}<span>Save</span></button>
      <button class="text delete" data-action="delete" aria-label="Delete from playlist">${svg('trash')}<span>Delete</span></button>
      <button class="text copy" data-action="links" title="Copy selected video links as plain text (${SHORTCUT}C)" aria-label="Copy links">${svg('link')}<span>Copy links</span></button>
      <button class="icon" data-action="menu" title="More actions" aria-label="More actions" aria-haspopup="menu" aria-expanded="false">${svg('more')}</button>
    </div>
    <div class="progress" hidden aria-hidden="true"><span></span></div>
    <div class="menu" role="menu" aria-label="Selection actions" hidden></div>
    <div class="panel" hidden></div>
  </div><div class="toast" role="status" hidden></div><div class="backdrop" hidden></div>`;
  (document.querySelector(SELECTORS.app) || document.documentElement).append(host);
  // Styles are applied from the extension's own stylesheet text, so no
  // extension file has to be web-accessible to youtube.com pages.
  (async () => {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'STYLES' });
      if (!response?.css) return;
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(response.css);
      root.adoptedStyleSheets = [sheet];
    } catch {}
  })();
  function syncTheme() {
    host.dataset.theme = document.documentElement.hasAttribute('dark') ? 'dark' : 'light';
    const frame = /** @type {HTMLIFrameElement | null} */ (root.querySelector('.wl-frame'));
    frame?.contentWindow?.postMessage({ type: 'WL_THEME', theme: host.dataset.theme }, panelOrigin());
  }
  function panelOrigin() { const url = new URL(chrome.runtime.getURL(''), location.href); return `${url.protocol}//${url.host}`; }
  syncTheme();
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['dark'] });
  const bar = /** @type {HTMLElement} */ (root.querySelector('.bar')), menu = /** @type {HTMLElement} */ (root.querySelector('.menu')), backdrop = /** @type {HTMLElement} */ (root.querySelector('.backdrop')), panel = /** @type {HTMLElement} */ (root.querySelector('.panel'));
  /** @type {any} */
  let noRowsTimer = null; const noRowsNotified = new Set();
  const selected = new Map(), rowBoxes = new WeakMap(), wiredRows = new WeakSet(), dragAttributes = new WeakMap();
  let groupDrag = /** @type {any} */ (null), dropRow = /** @type {Element | null} */ (null), scrollFrame = /** @type {number | null} */ (null), scrollSpeed = 0;
  let enabled = false, scope = navigationScope(), snapshot = /** @type {any} */ (null), toggleButton, timer, toastTimer, lastAnchor = null, working = false, readPending = false, needsReload = false, dialogFocus, noticeRevision = 0, introduced = false;
  /** @type {{ activeJob: any, queue: any, history: any[], busy: boolean, historyCount?: number }} */
  let operationStatus = { activeJob: null, queue: null, history: [], busy: false };
  let watchLaterControls, headerSyncButton, headerConfigButton, watchLaterBusy = false;
  // A panel can register what closing it means. Every close route then runs it once.
  let panelDismiss = /** @type {(() => any) | null} */ (null), dismissing = /** @type {Promise<any>} */ (Promise.resolve());
  // An order change started with the toolbar hidden reports in the notice it owns.
  let headless = /** @type {{ revision: number, text: string } | null} */ (null);

  function svg(name) {
    if (name === 'settings') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m19.4 13 .1-1-.1-1 2-1.6-2-3.4-2.4 1a8 8 0 0 0-1.7-1L15 3h-4l-.4 3a8 8 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6-.1 1 .1 1-2 1.6 2 3.4 2.4-1a8 8 0 0 0 1.7 1l.4 3h4l.4-3a8 8 0 0 0 1.7-1l2.4 1 2-3.4-2-1.6ZM13 15.5a3.5 3.5 0 1 1 0-7 3.5 3.5 0 0 1 0 7Z"/></svg>';
    if (name === 'playlists') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h14v2H3V4Zm0 5h14v2H3V9Zm0 5h8v2H3v-2Zm0 5h8v2H3v-2Zm12-6 7 4-7 4v-8Z"></path></svg>';
    if (name === 'watchLater') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16Zm-1 3v6l5 3 1-1.7-4-2.3V7h-2Z"></path></svg>';
    if (name === 'history') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 1 1-9.8 12h2.1A8 8 0 1 0 6.3 6.3L9 9H2V2l2.9 2.9A10 10 0 0 1 12 2Zm-1 5h2v5.4l4 2.3-1 1.7-5-2.9V7Z"></path></svg>';
    if (name === 'subscriptions') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2h12v2H6V2Zm-2 4h16v2H4V6Zm-2 4h20v12H2V10Zm2 2v8h16v-8H4Zm6 1 5 3-5 3v-6Z"></path></svg>';
    if (name === 'you') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 2a8 8 0 0 1 6.32 12.9C16.9 15.7 14.6 15 12 15s-4.9.7-6.32 1.9A8 8 0 0 1 12 4Zm0 2a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Zm0 2a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Zm0 9c2.1 0 3.9.6 5 1.5A7.96 7.96 0 0 1 12 20a7.96 7.96 0 0 1-5-1.5c1.1-.9 2.9-1.5 5-1.5Z"></path></svg>';
    if (name === 'quickSort') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h12v2H3V5Zm0 6h9v2H3v-2Zm0 6h5v2H3v-2Zm15-12h2v10.2l2.6-2.6 1.4 1.4-5 5-5-5 1.4-1.4 2.6 2.6V5Z"></path></svg>';
    if (name === 'chevron') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9.4 18.4-1.4-1.4 5-5-5-5 1.4-1.4 6.4 6.4-6.4 6.4Z"></path></svg>';
    if (name === 'more') return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="2"></circle><circle cx="12" cy="12" r="2"></circle><circle cx="12" cy="19" r="2"></circle></svg>';
    const paths = { moveTo: 'M3 5h11v2H3V5Zm0 6h8v2H3v-2Zm0 6h8v2H3v-2Zm13.6-6L18 9.6l5 5-5 5-1.4-1.4 2.6-2.6H13v-2h6.2L16.6 11Z', move: 'M11 5.8 8.4 8.4 7 7l5-5 5 5-1.4 1.4L13 5.8V11h-2V5.8ZM4 11h16v2H4v-2Zm7 4h2v3.2l2.6-2.6L17 17l-5 5-5-5 1.4-1.4 2.6 2.6V15Z', notebook: 'M5 2h14v20H5v-2H3v-2h2v-3H3v-2h2v-3H3V8h2V2Zm2 2v16h10V4H7Zm2 3h6v2H9V7Zm0 4h6v2H9v-2Z', plus: 'M11 4h2v7h7v2h-7v7h-2v-7H4v-2h7V4Z', undo: 'M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62A7.96 7.96 0 0 1 12.5 10.5c3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8Z', history: 'M13 3a9 9 0 0 0-9 9H1l3.89 3.89.07.14L9 12H6c0-3.87 3.13-7 7-7s7 3.13 7 7-3.13 7-7 7c-1.93 0-3.68-.79-4.94-2.06l-1.42 1.42A8.954 8.954 0 0 0 13 21a9 9 0 0 0 0-18zm-1 5v5l4.28 2.54.72-1.21-3.5-2.08V8H12z', sync: 'M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8zm0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74C4.46 8.97 4 10.43 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4v3z', summary: "M12 2 15 9l7 3-7 3-3 7-3-7-7-3 7-3 3-7Z", mixed: 'M3 3h18v18H3V3Zm2 2v14h14V5H5Zm2 6h10v2H7v-2Z', close: 'M6.4 5 12 10.6 17.6 5 19 6.4 13.4 12 19 17.6 17.6 19 12 13.4 6.4 19 5 17.6 10.6 12 5 6.4Z', all: 'M3 3h18v18H3V3Zm2 2v14h14V5H5Zm2 6 3 3 7-7 1.4 1.4L10 16.8 5.6 12.4 7 11Z', clear: 'M3 3h18v18H3V3Zm2 2v14h14V5H5Z', link: 'M10 7H7a5 5 0 0 0 0 10h3v-2H7a3 3 0 0 1 0-6h3V7Zm4 0v2h3a3 3 0 0 1 0 6h-3v2h3a5 5 0 0 0 0-10h-3Zm-6 4h8v2H8v-2Z', copy: 'M8 7V3h13v13h-4v5H3V7h5Zm2 0h7v7h2V5h-9v2Zm5 2H5v10h10V9Z', cut: 'M9.64 7.64a3.5 3.5 0 1 0-1.41 1.41L11.17 12l-2.94 2.95a3.5 3.5 0 1 0 1.41 1.41L12.59 13.4 18 18.81V16l-4-4 4-4V5.19l-5.41 5.41-2.95-2.96ZM6.5 8A1.5 1.5 0 1 1 6.5 5a1.5 1.5 0 0 1 0 3Zm0 11a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3Z', save: 'M3 5h12v2H3V5Zm0 6h12v2H3v-2Zm0 6h8v2H3v-2Zm16-4v4h4v2h-4v4h-2v-4h-4v-2h4v-4h2Z', recovery: 'M12 4a8 8 0 1 1-7.75 10H6.4A6 6 0 1 0 8 8l2 2H3V3l2.1 2.1A8 8 0 0 1 12 2v2Zm-1 3h2v5.2l3.2 1.9-1 1.7-4.2-2.5V7Z', trash: 'M8 3h8l1 2h4v2H3V5h4l1-2Zm-2 6h12l-1 12H7L6 9Zm3 2 .5 8h2L11 11H9Zm4 0-.5 8h2l.5-8h-2Z', toggle: 'M3 4h4v4H3V4Zm7 0h11v2H10V4ZM3 10h4v4H3v-4Zm7 0h11v2H10v-2ZM3 16h4v4H3v-4Zm7 0h11v2H10v-2Z' };
    return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"></path></svg>`;
  }
  function element(tag, text, className) { const node = document.createElement(tag); if (text) node.textContent = text; if (className) node.className = className; return node; }
  function button(text, action, className = 'text') { const node = element('button', text, className); node.type = 'button'; node.addEventListener('click', () => Promise.resolve().then(action).catch(report)); return node; }
  function playlistId() { return new URL(location.href).searchParams.get('list'); }
  function navigationScope() { const url = new URL(location.href); return url.searchParams.get('list') ? `playlist:${url.searchParams.get('list')}` : `${url.pathname}?${url.searchParams.toString()}`; }
  function validVideo(item) { return /^[A-Za-z0-9_-]{11}$/.test(item?.videoId || ''); }
  function plural(count, noun) { return `${count} ${count === 1 ? noun : `${noun}s`}`; }
  function rowDuration(row) {
    const text = row.querySelector(SELECTORS.duration)?.textContent.trim();
    if (!/^\d+(?::[0-5]\d){1,2}$/.test(text || '')) return null;
    return text.split(':').reduce((total, part) => total * 60 + Number(part), 0);
  }
  function formatDuration(seconds) {
    const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60), remainder = seconds % 60;
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}` : `${minutes}:${String(remainder).padStart(2, '0')}`;
  }
  function links(items = [...selected.values()]) { return items.filter(validVideo).map(item => `https://www.youtube.com/watch?v=${item.videoId}`).join('\n'); }
  function notice(text, actionText, action, persistent = false, tone = 'status', secondary = /** @type {{ text: string, action: () => any } | null} */ (null)) {
    noticeRevision++;
    const toast = /** @type {HTMLElement} */ (root.querySelector('.toast')); toast.replaceChildren(element('span', text, 'toast-message'));
    if (actionText) toast.append(typeof action === 'string' ? flyoutLink(action, 'toast-link') : button(actionText, action));
    if (actionText && typeof action === 'string') /** @type {HTMLElement} */ (toast.lastElementChild).textContent = actionText;
    if (secondary) toast.append(button(secondary.text, secondary.action));
    if (text) { const close = button('', () => notice(''), 'icon'); close.innerHTML = svg('close'); close.setAttribute('aria-label', 'Dismiss notice'); toast.append(close); }
    toast.hidden = !text; toast.dataset.tone = tone; toast.setAttribute('role', tone === 'error' ? 'alert' : 'status'); clearTimeout(toastTimer);
    if (!persistent) toastTimer = setTimeout(() => { toast.hidden = true; }, 6500);
  }
  function messageDialog(title, text) { const body = dialog(title); body.append(element('p', text, 'error-copy')); if (/saved operation before starting another/i.test(text)) body.append(button('Review saved operation', recoveryDialog)); else if (playlistId()) body.append(button('Check playlist reader', readerDialog)); footer(body); }
  function announce(text) { const full = String(text || ''); notice(full.length > 140 ? `${full.slice(0, 110).trim()}…` : full, full.length > 140 ? 'Details' : null, () => messageDialog('Operation details', full)); }
  function refreshNotice(text) { notice(text, 'Refresh', () => location.reload(), true); }
  function report(error) { closePanel(); if (/saved operation before starting another/i.test(error?.message || '')) { notice('A stopped operation needs review.', 'Review', recoveryDialog, true, 'error'); return; } if (/^Storage is full/.test(error?.message || '')) { notice('Storage is full.', 'Review history', recoveryDialog, true, 'error'); return; } if (error?.refreshPage) { refreshNotice(error.message); return; } if (/^Nothing was put back:/.test(error?.message || '')) { notice(error.message, /storage is full/.test(error.message) ? 'Review history' : null, recoveryDialog, true, 'error'); return; } if (/^No playlist was created:/.test(error?.message || '')) { notice(error.message, null, null, true, 'error'); return; } if (/^Nothing deleted:/.test(error?.message || '')) { notice(error.message, 'Refresh', () => location.reload(), true, 'error'); return; } const full = error?.message || String(error); notice('Couldn’t complete this step.', 'Details', () => messageDialog('Couldn’t complete this step', full), true, 'error'); }
  async function send(type, values = {}) {
    const disconnected = () => Object.assign(new Error('Extension updated. Refresh YouTube to reconnect.'), { refreshPage: true });
    if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') throw disconnected();
    let result;
    try { result = await chrome.runtime.sendMessage({ type, ...values }); }
    catch (/** @type {any} */ error) { if (/extension context invalidated/i.test(error.message || '')) throw disconnected(); throw error; }
    if (!result?.ok) throw Object.assign(new Error(result?.error || 'Could not reach playlist tools. Reload YouTube and try again.'), { jobId: result?.jobId });
    return result;
  }
  let byIndex = new Map(), byVideo = new Map(), byOccurrence = new Map(), selectable = 0;
  // Repeats of a video after its first copy (as duplicateOccurrences in selection.js) and videos YouTube marks unplayable.
  let duplicates = /** @type {any[]} */ ([]), unavailable = /** @type {any[]} */ ([]), identified = false;
  function setSnapshot(value) {
    snapshot = value; byIndex.clear(); byVideo.clear(); byOccurrence.clear(); selectable = 0; duplicates = []; unavailable = []; identified = Boolean(value?.items?.length);
    for (const item of value?.items || []) {
      // An entry without a usable video ID cannot be selected, so "all" must not count it.
      if (validVideo(item)) { selectable++; if (byVideo.has(item.videoId)) duplicates.push(item); if (item.playable === false) unavailable.push(item); if (!item.setVideoId) identified = false; }
      byIndex.set(item.index, item); byOccurrence.set(item.setVideoId, item);
      byVideo.set(item.videoId, byVideo.has(item.videoId) ? null : item);
    }
  }
  function wholePlaylist() { return Boolean(snapshot?.complete && snapshot.playlistId === playlistId()); }
  // A row or a selected item that is exactly one entry of the complete read.
  function matched(item) { return Boolean(item?.setVideoId) && item.key === `entry:${item.setVideoId}` && byOccurrence.get(item.setVideoId)?.videoId === item.videoId; }
  // The read and the page describe the same playlist: every row shown and every selected video is an
  // entry of the read. They differ when the playlist changed after the page was drawn (a sort from the
  // header, an edit elsewhere). Rows then keep their own keys, a pick made from the read could not
  // be shown on them, and comparing the two kinds of key selects the wrong videos.
  function inStep(entries = loadedRows()) { return wholePlaylist() && !needsReload && entries.every(entry => matched(entry.item)) && [...selected.values()].every(matched); }
  function outOfStep() { refreshNotice('This page no longer matches the playlist. Refresh, then select again.'); }
  // Replaces the selection. Whole-playlist picks come from the complete read, never from the rows on
  // screen, and only while the two are in step: no video is selected that its row shows unchecked.
  function pick(items, text, fromRead = true, kind = '') {
    if (fromRead && !inStep()) { outOfStep(); return; }
    pickBasis = null; selected.clear(); lastAnchor = null;
    for (const item of items.map(canonical)) selected.set(item.key, item);
    if (kind) pickBasis = { kind, keys: new Set(selected.keys()), notice: -1 };
    syncRows(); if (text) announce(text);
    if (pickBasis) pickBasis.notice = noticeRevision;
  }
  // What "Select duplicates" or "Select unavailable videos" stood for, sent along with a delete so the
  // worker can check it again on its own read. Taking videos out of the pick keeps it true. Adding
  // one by hand ends it for good: the selection is then the user's own, nothing more is promised,
  // and a notice that still says otherwise is taken down.
  let pickBasis = /** @type {{ kind: string, keys: Set<string>, notice: number } | null} */ (null);
  function pickKind() {
    const basis = pickBasis;
    if (basis && (!selected.size || [...selected.keys()].some(key => !basis.keys.has(key)))) {
      pickBasis = null;
      if (basis.notice === noticeRevision) notice('');
    }
    return pickBasis?.kind || null;
  }
  function invertSelection() {
    // A read that cannot name its entries is never in step: there the rows on screen are all there is to invert.
    if (!wholePlaylist() || !identified) { pick(loadedRows().map(entry => entry.item).filter(item => !selected.has(item.key)), '', false); return; }
    if (!inStep()) { outOfStep(); return; }
    pick(snapshot.items.filter(validVideo).map(canonical).filter(item => !selected.has(item.key)));
  }
  function canonical(item) { return { ...item, key: item.setVideoId ? `entry:${item.setVideoId}` : item.key }; }
  // Every scan re-reads every loaded row, so on a long playlist each link is parsed once per href.
  const parsedLinks = new Map();
  function parseLink(href) {
    let link = parsedLinks.get(href);
    if (link !== undefined) return link;
    link = null;
    try {
      const url = new URL(href, location.origin), videoId = url.searchParams.get('v') || url.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})/)?.[1];
      if (/^[A-Za-z0-9_-]{11}$/.test(videoId || '')) link = { videoId, index: url.searchParams.get('index') };
    } catch {}
    if (parsedLinks.size >= 20000) parsedLinks.clear();
    parsedLinks.set(href, link);
    return link;
  }
  function info(row, list = playlistId()) {
    const anchor = row.querySelector(SELECTORS.titleLink) || row.querySelector(SELECTORS.videoLink);
    if (!anchor) return null;
    const link = parseLink(anchor.href);
    if (!link) return null;
    const videoId = link.videoId, indexText = link.index || row.querySelector(SELECTORS.index)?.textContent.trim();
    const index = /^[0-9]+$/.test(indexText || '') ? Number(indexText) - 1 : null;
    let exact = /** @type {any} */ (null);
    if (snapshot?.complete && snapshot.playlistId === list) {
      if (index !== null) { const atIndex = byIndex.get(index); if (atIndex?.videoId === videoId) exact = atIndex; }
      else { exact = byVideo.get(videoId); }
    }
    if (exact?.setVideoId) return canonical({ ...exact, durationSeconds: exact.durationSeconds ?? rowDuration(row) });
    return { key: list && index !== null ? `row:${list}:${videoId}:${index}` : `row:${scope}:${videoId}`, videoId, index, title: anchor.getAttribute('title') || anchor.textContent.trim() || videoId, channel: row.querySelector(SELECTORS.channel)?.textContent.trim() || '', durationSeconds: rowDuration(row), playlistId: list };
  }
  function loadedRows() {
    const visible = node => node.getClientRects().length > 0 && !node.closest('[hidden],[aria-hidden="true"]');
    const playlistPage = location.pathname === '/playlist';
    const pages = [...document.querySelectorAll(playlistPage ? SELECTORS.browsePage : SELECTORS.pageChildren)].filter(visible);
    const page = pages[pages.length - 1] || document;
    const selector = playlistPage ? `${SELECTORS.playlistRow},${SELECTORS.playlistShortsTile}` : ROWS, list = playlistId();
    return [...page.querySelectorAll(selector)].filter(row => visible(row) && !row.parentElement?.closest(ROWS)).map(row => ({ row, item: info(row, list) })).filter(entry => entry.item);
  }
  function reconcileSnapshot() {
    if (!snapshot?.complete) return;
    const migrated = new Map();
    for (const item of selected.values()) {
      const match = item.setVideoId ? byOccurrence.get(item.setVideoId) : item.index != null ? byIndex.get(item.index) : byVideo.get(item.videoId);
      const next = match?.videoId === item.videoId ? canonical(match) : item;
      if (lastAnchor === item.key) lastAnchor = next.key;
      migrated.set(next.key, next);
    }
    selected.clear(); for (const [key, item] of migrated) selected.set(key, item);
  }
  function exactSelection() {
    if (needsReload || !selected.size || !snapshot?.complete) return false;
    return [...selected.values()].every(item => item.setVideoId && byOccurrence.get(item.setVideoId)?.videoId === item.videoId);
  }
  // Why the selection cannot be changed in its playlist right now, or null when it can.
  function editReason(exact = exactSelection()) { return !selected.size ? 'Select videos first' : needsReload ? 'Refresh YouTube before editing again' : !exact ? (wholePlaylist() && identified ? 'Refresh YouTube: this page no longer matches the playlist' : 'Wait for the complete playlist to load') : !snapshot?.editable ? 'This playlist is not editable' : null; }
  function canReorder(entries) { return exactSelection() && snapshot.editable && snapshot.canReorder && (entries || loadedRows()).some(entry => entry.row.matches(SELECTORS.playlistRow)); }
  function selectionArgs() {
    if (!exactSelection()) throw new Error('Wait for the playlist to load, then select its videos again. Copy links works now.');
    return { playlistId: snapshot.playlistId, keys: [...selected.values()].map(item => item.setVideoId), expectedFingerprint: snapshot.fingerprint };
  }
  function update(entries) {
    toggleButton?.setAttribute('aria-pressed', String(enabled));
    if (toggleButton) { toggleButton.title = enabled ? 'Exit video selection' : 'Select videos'; toggleButton.setAttribute('aria-label', toggleButton.title); }
    // Hidden selection UI needs no video enumeration or toolbar rendering.
    if (!enabled) return;
    if (pickBasis) pickKind();
    const count = snapshot?.complete && snapshot.playlistId === playlistId() ? selectable : (entries || loadedRows()).length;
    const label = /** @type {HTMLElement} */ (root.querySelector('.count'));
    const queued = operationStatus.queue?.items?.length || 0, active = operationStatus.activeJob;
    if (!selected.size && active) label.replaceChildren(document.createTextNode(active.phase === 'ready_to_remove' ? 'Move ready' : 'Operation saved'));
    else if (!selected.size && readPending) label.replaceChildren(document.createTextNode('Reading playlist…'));
    else if (!selected.size && queued) label.replaceChildren(document.createTextNode(`${queued}`), element('small', ` ready to ${operationStatus.queue.kind === 'move' ? 'move' : 'copy'}`));
    else label.replaceChildren(document.createTextNode(`${selected.size}`), element('small', ` / ${count}`), document.createTextNode(' selected'));
    label.title = active ? 'A saved operation needs attention' : queued && !selected.size ? `${plural(queued, 'video')} ready to ${operationStatus.queue.kind}` : `${selected.size} of ${count} ${snapshot?.complete ? 'playlist' : 'loaded'} videos selected`;
    const duration = /** @type {HTMLElement} */ (root.querySelector('.duration')), durations = [...selected.values()].map(item => item.durationSeconds);
    const known = durations.filter(value => Number.isFinite(value) && value >= 0);
    const missing = durations.length - known.length;
    duration.hidden = !selected.size;
    // An empty selection says what to do next, and offers no button that needs one.
    /** @type {HTMLElement} */ (root.querySelector('.hint')).hidden = Boolean(selected.size || active || queued || readPending || !count);
    duration.textContent = known.length ? `${formatDuration(known.reduce((sum, value) => sum + value, 0))}${missing ? ' + unknown' : ''}` : 'Duration unknown';
    duration.title = missing ? `${missing} selected ${missing === 1 ? 'video has' : 'videos have'} no available duration` : 'Total duration of selected videos';
    const running = working || Boolean(headless);
    bar.setAttribute('aria-busy', String(running || operationStatus.busy || readPending));
    /** @type {HTMLElement} */ (root.querySelector('[data-action="menu"]')).classList.toggle('has-status', Boolean(active || queued));
    /** @type {HTMLButtonElement} */ (root.querySelector('[data-action="links"]')).disabled = !selected.size || working;
    /** @type {HTMLButtonElement} */ (root.querySelector('[data-action="all"]')).disabled = working || !count;
    /** @type {HTMLElement} */ (root.querySelector('[data-action="links"]')).hidden = !selected.size;
    const remove = /** @type {HTMLButtonElement} */ (root.querySelector('[data-action="delete"]')), blocked = selected.size ? editReason() : null;
    remove.hidden = !selected.size || !playlistId() || Boolean(snapshot?.complete && !snapshot.editable);
    remove.disabled = working || !selected.size || Boolean(blocked); remove.title = blocked || 'Delete from this playlist. You confirm first'; remove.setAttribute('aria-label', `Delete from playlist${blocked ? `. ${blocked}` : ''}`);
    const all = /** @type {HTMLElement} */ (root.querySelector('[data-action="all"]'));
    const checked = selected.size > 0 && selected.size === count;
    all.setAttribute('aria-checked', checked ? 'true' : selected.size ? 'mixed' : 'false');
    all.setAttribute('aria-label', checked ? 'Deselect all' : 'Select all'); all.title = `${all.getAttribute('aria-label')}${checked ? '' : ` (${SHORTCUT}A)`}`;
    all.innerHTML = svg(checked ? 'all' : selected.size ? 'mixed' : 'clear');
    const save = /** @type {HTMLButtonElement} */ (root.querySelector('[data-action="save"]')), review = Boolean(active && !working && !operationStatus.busy);
    save.hidden = !selected.size && !queued && !active; save.disabled = working || save.hidden;
    // A stopped operation has to be reviewed before anything else, so the button says so.
    save.title = review ? 'Review the stopped operation' : 'Save to playlist'; save.setAttribute('aria-label', save.title);
    /** @type {HTMLElement} */ (save.querySelector('span')).textContent = review ? 'Review' : 'Save';
    const progress = /** @type {HTMLElement} */ (root.querySelector('.progress')); progress.hidden = !(running || operationStatus.busy || readPending);
    const removing = active?.phase === 'removing', reordering = ['sorting', 'reordering'].includes(active?.phase);
    const done = removing ? active.removed?.length || 0 : reordering ? active.reordered?.length || 0 : active?.copied?.length || 0;
    const total = reordering ? active.plannedMoves : active?.itemCount ?? active?.items?.length;
    progress.dataset.indeterminate = String(!total);
    progress.style.setProperty('--progress', String(total ? Math.min(1, done / total) : 0));
    if (running && active) label.textContent = `${removing ? 'Removing' : reordering ? 'Ordering' : active.kind === 'restore' ? 'Restoring' : 'Saving'} ${done}${total ? ` / ${total}` : '…'}`;
    const stop = /** @type {HTMLButtonElement} */ (root.querySelector('[data-action=stop]'));
    stop.hidden = !running || !active?.id || !['copying', 'removing', 'sorting', 'reordering'].includes(active.phase);
    stop.disabled = Boolean(active?.stopRequested); stop.textContent = active?.stopRequested ? 'Stopping…' : 'Stop';
    if (!stop.hidden && active?.stopRequested) label.textContent = 'Finishing current batch…';
    if (!menu.hidden) buildMenu(entries);
  }
  let statusRequest = /** @type {Promise<void> | null} */ (null), statusRevision = 0;
  async function refreshStatus() {
    if (statusRequest) return statusRequest;
    const revision = statusRevision;
    statusRequest = (async () => { try { const status = await send('STATUS'); if (revision === statusRevision) { operationStatus = status; update(); } } catch {} finally { statusRequest = null; } })();
    return statusRequest;
  }
  async function maybeIntroduce() {
    if (introduced) return;
    introduced = true;
    try {
      if (chrome.storage?.local?.get) {
        const stored = await chrome.storage.local.get('selectionHintSeen');
        if (stored.selectionHintSeen) return;
        await chrome.storage.local.set({ selectionHintSeen: true });
      }
    } catch {}
    notice('Tip: Shift-click selects every video in between.');
  }
  function mountToggle() {
    const end = document.querySelector(SELECTORS.mastheadEnd);
    if (!end) return;
    if (!toggleButton?.isConnected) {
      toggleButton = element('button'); toggleButton.id = 'yt-multiselect-toggle'; toggleButton.type = 'button';
      toggleButton.title = 'Select videos'; toggleButton.setAttribute('aria-label', 'Select videos'); toggleButton.innerHTML = `${svg('toggle')}<span>Select</span>`;
      toggleButton.setAttribute('aria-pressed', String(enabled)); toggleButton.addEventListener('click', () => toggle(!enabled));
      end.insertBefore(toggleButton, end.querySelector(SELECTORS.mastheadButtons) || end.firstChild);
    }
    if (!watchLaterControls) {
      watchLaterControls = element('div'); watchLaterControls.id = 'yt-watch-later-controls';
      watchLaterControls.setAttribute('role', 'group'); watchLaterControls.setAttribute('aria-label', 'Playlist and Watch Later tools');
      headerSyncButton = button('', quickWatchLaterSync, 'yt-watch-later-sync');
      headerSyncButton.id = 'yt-watch-later-sync';
      headerSyncButton.innerHTML = `${svg('sync')}<span>Sync</span>`;
      headerSyncButton.title = 'Sync chosen playlists to Watch Later';
      headerSyncButton.setAttribute('aria-label', 'Sync Watch Later now');
      headerSortButton = button('', quickSort, 'yt-quick-sort');
      headerSortButton.id = 'yt-quick-sort';
      headerSortButton.innerHTML = `${svg('quickSort')}<span>Quick Sort</span>`;
      headerSortButton.title = 'Sort this playlist by duration, longest first';
      headerSortButton.setAttribute('aria-label', 'Quick Sort: longest videos first');
      headerConfigButton = button('', watchLaterDialog, 'yt-watch-later-config');
      headerConfigButton.id = 'yt-watch-later-config'; headerConfigButton.innerHTML = svg('settings');
      headerConfigButton.title = 'Configure Watch Later sync'; headerConfigButton.setAttribute('aria-label', 'Configure Watch Later sync');
      headerConfigButton.setAttribute('aria-haspopup', 'dialog'); headerConfigButton.setAttribute('aria-expanded', 'false');
      // These are independent actions, not a shared click target in YouTube's header.
      for (const control of [headerSyncButton, headerConfigButton, headerSortButton]) control.addEventListener('click', event => event.stopPropagation());
      // The settings belong to Sync, so they sit beside it; Quick Sort follows on playlists.
      watchLaterControls.append(headerSyncButton, headerConfigButton, headerSortButton);
    }
    if (watchLaterControls.nextElementSibling !== toggleButton) end.insertBefore(watchLaterControls, toggleButton);
    updateWatchLaterControls();
  }
  function updateWatchLaterControls() {
    if (!headerSyncButton) return;
    const busy = quickSyncPending || watchLaterBusy;
    headerSyncButton.disabled = busy;
    headerSyncButton.setAttribute('aria-label', busy ? 'Syncing Watch Later' : 'Sync Watch Later now');
    watchLaterControls.setAttribute('aria-busy', String(busy));
    const label = headerSyncButton.querySelector('span'), text = busy ? 'Syncing…' : 'Sync';
    if (label.textContent !== text) label.textContent = text;
    headerSortButton.hidden = !quickSortAvailable();
    headerSortButton.disabled = quickSortPending || working;
    const sortLabel = headerSortButton.querySelector('span'), sortText = quickSortPending ? 'Sorting…' : 'Quick Sort';
    if (sortLabel.textContent !== sortText) sortLabel.textContent = sortText;
  }
  const sidebarShortcuts = [
    { key: 'history', label: 'History', href: '/feed/history' },
    { key: 'playlists', label: 'Playlists', href: '/feed/playlists' },
    { key: 'watchLater', label: 'Watch later', href: '/playlist?list=WL' }
  ];
  function matchesSidebarTarget(href, shortcut) {
    try {
      const url = new URL(href, location.origin);
      return url.origin === location.origin && (shortcut.key === 'watchLater' ? url.pathname === '/playlist' && url.searchParams.get('list') === 'WL' : url.pathname === shortcut.href);
    } catch { return false; }
  }
  const drawerShortcuts = [
    { key: 'subscriptions', label: 'Subscriptions', href: '/feed/subscriptions' },
    ...sidebarShortcuts,
    { key: 'you', label: 'You', href: '/feed/you' }
  ];
  /** @returns {HTMLAnchorElement} */
  function createShortcutLink(shortcut, className) {
    const link = element('a', '', className);
    link.dataset.ytMultiselectShortcut = shortcut.key;
    link.href = shortcut.href;
    link.setAttribute('aria-label', shortcut.label);
    link.innerHTML = svg(shortcut.key);
    link.append(element('span', shortcut.label));
    link.addEventListener('click', event => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const native = [.../** @type {NodeListOf<HTMLAnchorElement>} */ (document.querySelectorAll(SELECTORS.guideLinks))].find(anchor => matchesSidebarTarget(anchor.href, shortcut));
      // Reuse YouTube's router when its native entry is mounted. Normal links
      // remain the fallback, including open-in-new-tab and modified clicks.
      if (native) { event.preventDefault(); native.click(); }
    });
    return link;
  }
  function mountDrawerShortcuts() {
    // The overlay drawer (narrow windows) shows only Home. Native copies of these
    // entries exist in collapsed sections, so CSS hides ours when the full guide is pinned.
    for (const items of document.querySelectorAll(SELECTORS.drawerHomeItems)) {
      const home = [...items.children].find(child => child.matches(SELECTORS.guideEntry) && child.querySelector('a[href="/"]'));
      if (!home) continue;
      let after = home;
      for (const shortcut of drawerShortcuts) {
        const link = items.querySelector(`.yt-multiselect-drawer-link[data-yt-multiselect-shortcut="${shortcut.key}"]`) || createShortcutLink(shortcut, 'yt-multiselect-drawer-link');
        if (after.nextElementSibling !== link) after.after(link);
        after = link;
        if (matchesSidebarTarget(location.href, shortcut)) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
    }
  }
  function mountSidebarShortcuts() {
    // The expanded guide already supplies these links. Only extend the compact rail.
    for (const items of document.querySelectorAll(SELECTORS.miniGuideItems)) {
      const nativeLinks = [.../** @type {NodeListOf<HTMLAnchorElement>} */ (items.querySelectorAll('a[href]:not(.yt-multiselect-sidebar-link)'))];
      const you = nativeLinks.find(anchor => new URL(anchor.href, location.origin).pathname === '/feed/you')?.closest(SELECTORS.miniGuideEntry);
      let before = /** @type {Element | null} */ (you);
      // Insert in reverse so existing shortcuts stay in place during ordinary scans.
      for (const shortcut of you ? [...sidebarShortcuts].reverse() : sidebarShortcuts) {
        let link = items.querySelector(`[data-yt-multiselect-shortcut="${shortcut.key}"]`);
        const native = nativeLinks.some(anchor => matchesSidebarTarget(anchor.href, shortcut));
        if (native) { link?.remove(); continue; }
        if (!link) link = createShortcutLink(shortcut, 'yt-multiselect-sidebar-link');
        if (you) {
          if (link.nextElementSibling !== before) items.insertBefore(link, before);
          before = link;
        } else if (!link.isConnected) items.append(link);
        if (matchesSidebarTarget(location.href, shortcut)) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
    }
  }
  // Rail flyouts: hovering Watch Later or Playlists in the left rail (ours or
  // YouTube's own entry) previews the list. Listeners live on the rails only.
  // Nothing is fetched until a hover lasts FLYOUT_OPEN_MS; each preview is one
  // first-page request, cached briefly, and its rendered rows are reused.
  const FLYOUT_OPEN_MS = 200, FLYOUT_CLOSE_MS = 250, FLYOUT_TTL_MS = 60000;
  const flyoutKinds = {
    watchLater: { title: 'Watch later', message: 'PEEK', href: '/playlist?list=WL', empty: 'No videos in Watch later.' },
    playlists: { title: 'Playlists', message: 'PLAYLIST_PEEK', href: '/feed/playlists', empty: 'No playlists yet.' }
  };
  const flyout = element('div', '', 'flyout');
  flyout.hidden = true;
  flyout.setAttribute('role', 'region');
  root.append(flyout);
  const flyoutCache = new Map(), flyoutLists = new WeakMap(), boundRails = new WeakSet();
  let flyoutKey = /** @type {string | null} */ (null), flyoutAnchor = /** @type {HTMLAnchorElement | null} */ (null), flyoutOpenTimer = 0, flyoutCloseTimer = 0, flyoutRender = 0;
  function railTarget(node) {
    const anchor = /** @type {HTMLAnchorElement | null} */ (node?.closest?.('a[href]'));
    if (!anchor) return null;
    const shortcut = sidebarShortcuts.find(item => item.key in flyoutKinds && matchesSidebarTarget(anchor.href, item));
    return shortcut ? { anchor, key: shortcut.key } : null;
  }
  function scheduleFlyoutClose(delay = FLYOUT_CLOSE_MS) {
    clearTimeout(flyoutOpenTimer); clearTimeout(flyoutCloseTimer);
    if (!flyout.hidden) flyoutCloseTimer = setTimeout(() => closeFlyout(false), delay);
  }
  function bindRail(rail) {
    if (boundRails.has(rail)) return;
    boundRails.add(rail);
    rail.addEventListener('pointerover', event => {
      if (event.pointerType === 'touch') return;
      const target = railTarget(event.target);
      if (target) {
        clearTimeout(flyoutCloseTimer);
        if (target.anchor === flyoutAnchor && !flyout.hidden) return;
        clearTimeout(flyoutOpenTimer);
        flyoutOpenTimer = setTimeout(() => openFlyout(target.anchor, target.key), flyout.hidden ? FLYOUT_OPEN_MS : 60);
        return;
      }
      // Another rail entry (YouTube's You menu, for one) takes over at once.
      scheduleFlyoutClose(event.target?.closest?.('a[href]') ? 0 : FLYOUT_CLOSE_MS);
    }, { passive: true });
    rail.addEventListener('pointerleave', () => scheduleFlyoutClose(), { passive: true });
    rail.addEventListener('keydown', event => {
      if (event.key !== 'ArrowRight' || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = railTarget(event.target);
      if (target) { event.preventDefault(); openFlyout(target.anchor, target.key, true); }
    });
  }
  function loadFlyout(key) {
    const cached = flyoutCache.get(key);
    if (cached && Date.now() - cached.at < FLYOUT_TTL_MS) return cached.promise;
    const promise = send(flyoutKinds[key].message);
    flyoutCache.set(key, { at: Date.now(), promise });
    promise.catch(() => flyoutCache.delete(key));
    return promise;
  }
  function navigateTo(href, event) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    closeFlyout(false);
    const target = new URL(href, location.origin).href, before = location.href;
    // YouTube's router (via the MAIN-world helper) keeps the player and page state;
    // a normal load is the fallback when it ignores the request.
    document.dispatchEvent(new CustomEvent('yt-multiselect-navigate', { detail: target }));
    setTimeout(() => { if (location.href === before && before !== target) location.href = target; }, 1500);
  }
  function flyoutLink(href, className) {
    const link = /** @type {HTMLAnchorElement} */ (element('a', '', className));
    link.href = href;
    link.addEventListener('click', event => navigateTo(href, event));
    return link;
  }
  // The list item wraps the anchor. A role on the anchor itself would stop it being announced as a link.
  function flyoutEntry(link) { const entry = element('div'); entry.setAttribute('role', 'listitem'); entry.append(link); return entry; }
  function onFlyoutResize() { placeFlyout(); }
  function placeFlyout() {
    if (!flyoutAnchor?.isConnected) { closeFlyout(false); return; }
    const rect = flyoutAnchor.getBoundingClientRect(), height = flyout.offsetHeight;
    flyout.style.left = `${Math.round(rect.right + 8)}px`;
    flyout.style.top = `${Math.round(Math.max(8, Math.min(rect.top, innerHeight - height - 8)))}px`;
  }
  function flyoutRows(key, data) {
    const kind = flyoutKinds[key], list = element('div', '', 'flyout-list');
    list.setAttribute('role', 'list');
    const rows = key === 'watchLater' ? data.items || [] : data.playlists || [];
    if (!rows.length) list.append(element('p', kind.empty, 'flyout-note'));
    for (const item of rows) {
      let link;
      if (key === 'watchLater') {
        link = flyoutLink(`/watch?v=${item.videoId}&list=WL`, 'flyout-item flyout-video');
        const thumb = element('span', '', 'flyout-thumb'), image = /** @type {HTMLImageElement} */ (element('img'));
        image.src = `https://i.ytimg.com/vi/${item.videoId}/mqdefault.jpg`; image.alt = ''; image.loading = 'lazy'; image.decoding = 'async';
        thumb.append(image);
        if (item.duration) thumb.append(element('span', item.duration, 'flyout-badge'));
        const copy = element('span', '', 'flyout-copy');
        copy.append(element('span', item.title, 'flyout-name'));
        if (item.channel) copy.append(element('span', item.channel, 'flyout-meta'));
        link.append(thumb, copy);
      } else {
        link = flyoutLink(`/playlist?list=${item.id}`, 'flyout-item flyout-row');
        const icon = element('span', '', 'flyout-icon'); icon.innerHTML = svg('playlists');
        link.append(icon, element('span', item.title, 'flyout-label'));
        if (item.count) link.append(element('span', item.count.replace(/\s*videos?$/i, ''), 'flyout-trailing'));
      }
      list.append(flyoutEntry(link));
    }
    const all = flyoutLink(kind.href, 'flyout-item flyout-row flyout-all');
    const chevron = element('span', '', 'flyout-icon'); chevron.innerHTML = svg('chevron');
    all.append(chevron, element('span', 'Show all', 'flyout-label'));
    list.append(flyoutEntry(all));
    return list;
  }
  function renderFlyout(key, state, data) {
    const kind = flyoutKinds[key];
    const heading = element('h2', '', 'flyout-title'), titleLink = flyoutLink(kind.href, 'flyout-title-link');
    titleLink.textContent = kind.title; heading.append(titleLink);
    let list;
    if (state === 'loading') {
      list = element('div', '', 'flyout-list'); list.setAttribute('aria-busy', 'true');
      for (let index = 0; index < 3; index++) list.append(element('div', '', `flyout-skeleton flyout-skeleton-${key}`));
    } else if (state === 'error') {
      list = element('div', '', 'flyout-list'); list.append(element('p', `Couldn’t load ${kind.title}.`, 'flyout-note'));
    } else {
      list = flyoutLists.get(data);
      if (!list) { list = flyoutRows(key, data); flyoutLists.set(data, list); }
    }
    flyout.setAttribute('aria-label', kind.title);
    flyout.replaceChildren(heading, list);
    placeFlyout();
  }
  async function openFlyout(anchor, key, focusFirst = false) {
    clearTimeout(flyoutOpenTimer); clearTimeout(flyoutCloseTimer);
    if (!backdrop.hidden || !anchor.isConnected) return;
    if (flyoutKey === key && flyoutAnchor === anchor && !flyout.hidden) return;
    flyoutKey = key; flyoutAnchor = anchor;
    const render = ++flyoutRender;
    if (flyout.hidden) { flyout.hidden = false; document.documentElement.setAttribute('data-yt-multiselect-flyout', ''); addEventListener('resize', onFlyoutResize, { passive: true }); }
    renderFlyout(key, 'loading');
    let state = 'ready', data = null;
    try { data = await loadFlyout(key); } catch { state = 'error'; }
    if (render !== flyoutRender || flyout.hidden) return;
    renderFlyout(key, state, data);
    if (focusFirst) /** @type {HTMLElement | null} */ (flyout.querySelector('.flyout-item,.flyout-title-link'))?.focus();
  }
  function closeFlyout(restoreFocus) {
    clearTimeout(flyoutOpenTimer); clearTimeout(flyoutCloseTimer);
    if (flyout.hidden) return;
    flyoutRender++;
    flyout.hidden = true; flyout.replaceChildren();
    document.documentElement.removeAttribute('data-yt-multiselect-flyout');
    removeEventListener('resize', onFlyoutResize);
    if (restoreFocus) flyoutAnchor?.focus();
    flyoutKey = null; flyoutAnchor = null;
  }
  flyout.addEventListener('pointerenter', () => clearTimeout(flyoutCloseTimer));
  flyout.addEventListener('pointerleave', () => scheduleFlyoutClose());
  flyout.addEventListener('keydown', event => {
    if (event.key === 'Escape' || event.key === 'ArrowLeft') { event.preventDefault(); event.stopPropagation(); closeFlyout(true); return; }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const items = [.../** @type {NodeListOf<HTMLElement>} */ (flyout.querySelectorAll('a'))], at = items.indexOf(/** @type {HTMLElement} */ (root.activeElement));
    event.preventDefault();
    items[(at + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]?.focus();
  });
  flyout.addEventListener('focusout', event => { if (!flyout.contains(/** @type {Node | null} */ (event.relatedTarget))) scheduleFlyoutClose(); });
  flyout.addEventListener('focusin', () => clearTimeout(flyoutCloseTimer));
  // `known` is a row list enumerated earlier in the same event. Walking every row of a
  // long playlist is the costly part of a scan, so one event does it once.
  function scan(known = /** @type {{ row: Element, item: any }[] | null} */ (null)) {
    if (!observing?.length) observeTargets();
    if (!host.isConnected) (document.querySelector(SELECTORS.app) || document.documentElement).append(host);
    mountToggle();
    mountSidebarShortcuts();
    mountDrawerShortcuts();
    for (const rail of document.querySelectorAll(`${SELECTORS.miniGuide},${SELECTORS.guideDrawer}`)) bindRail(rail);
    if (scope !== navigationScope()) { known = null; clearDrag(); scope = navigationScope(); closePanel(); showMenu(false); notice(''); selected.clear(); setSnapshot(null); lastAnchor = null; needsReload = false; if (enabled) readPlaylist(); }
    if (!enabled) {
      for (const row of document.querySelectorAll('.yt-multiselect-row')) releaseRow(row);
      update(); return;
    }
    const entries = known || loadedRows(), currentRows = new Set(entries.map(entry => entry.row)), reorderable = canReorder(entries);
    // Fail soft if YouTube's markup changed: say so once instead of silently doing nothing.
    clearTimeout(noRowsTimer);
    if (!entries.length) noRowsTimer = setTimeout(() => { if (enabled && !loadedRows().length && !noRowsNotified.has(scope)) { noRowsNotified.add(scope); notice('No videos found on this page. If YouTube recently changed its layout, selection may not work here yet.'); } }, 5000);
    for (const row of document.querySelectorAll('.yt-multiselect-row')) if (!currentRows.has(row)) releaseRow(row);
    for (const { row, item } of entries) {
      let checkbox = rowBoxes.get(row);
      if (!checkbox?.isConnected) {
        checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.className = 'yt-multiselect-checkbox'; row.classList.add('yt-multiselect-row'); row.append(checkbox); rowBoxes.set(row, checkbox);
        checkbox.addEventListener('keydown', event => { if (enabled && event.key === ' ') event.stopPropagation(); });
      }
      if (!wiredRows.has(row)) {
        wiredRows.add(row);
        row.addEventListener('click', event => {
          if (!enabled) return;
          if (event.target !== rowBoxes.get(row)) event.preventDefault();
          event.stopImmediatePropagation();
          const current = info(row); if (!current || working) return; closePanel(); showMenu(false);
          // In selection mode a click picks videos. Drop any text range the click itself made
          // (Shift-click, double-click) so it cannot take over the copy shortcut afterwards.
          getSelection()?.removeAllRanges();
          const choose = !selected.has(current.key);
          let range = [{ item: current }], entries = /** @type {{ row: Element, item: any }[] | null} */ (null);
          // Only a Shift range needs the row order; a plain click knows its one row.
          if (/** @type {MouseEvent} */ (event).shiftKey && lastAnchor) {
            const rows = entries = loadedRows();
            const from = rows.findIndex(entry => entry.item.key === lastAnchor), to = rows.findIndex(entry => entry.row === row);
            if (from >= 0 && to >= 0) range = rows.slice(Math.min(from, to), Math.max(from, to) + 1);
          }
          for (const entry of range) { if (choose) selected.set(entry.item.key, entry.item); else selected.delete(entry.item.key); }
          lastAnchor = current.key; scan(entries);
        }, true);
        row.addEventListener('contextmenu', event => {
          if (!enabled || !selected.size || !selected.has(info(row)?.key)) return;
          event.preventDefault(); showMenu(true);
        });
      }
      checkbox.setAttribute('aria-label', `Select ${item.title}`); checkbox.hidden = !enabled; checkbox.disabled = working;
      checkbox.checked = selected.has(item.key); row.classList.toggle('yt-multiselect-enabled', enabled); row.classList.toggle('yt-multiselect-chosen', enabled && checkbox.checked);
      if (!working && reorderable && checkbox.checked) {
        if (!dragAttributes.has(row)) dragAttributes.set(row, row.getAttribute('draggable'));
        row.setAttribute('draggable', 'true');
      } else restoreDraggable(row);
      if (checkbox.checked) selected.set(item.key, item);
    }
    update(entries);
  }
  function restoreDraggable(row) {
    if (!dragAttributes.has(row)) return;
    const original = dragAttributes.get(row);
    if (original === null) row.removeAttribute('draggable'); else row.setAttribute('draggable', original);
    dragAttributes.delete(row);
  }
  function releaseRow(row) {
    restoreDraggable(row);
    row.classList.remove('yt-multiselect-row', 'yt-multiselect-enabled', 'yt-multiselect-chosen', 'yt-multiselect-drop-before', 'yt-multiselect-drop-after');
    rowBoxes.get(row)?.remove(); rowBoxes.delete(row);
  }
  function syncRows() { scan(); }
  // `redrawn`: the page redrew this playlist, so videos it no longer lists drop out of the selection.
  let readStale = false;
  async function readPlaylist(redrawn = false) {
    const id = playlistId(), capturedScope = scope, revision = noticeRevision;
    if (needsReload) { refreshNotice('Refresh YouTube to update this playlist before another change.'); return; }
    if (!id || readPending) { readStale ||= redrawn && Boolean(id); return; }
    readPending = true; update();
    try { const result = await send('READ', { playlistId: id, pickerVideoId: loadedRows().map(entry => entry.item).find(validVideo)?.videoId }); if (!enabled || navigationScope() !== capturedScope) return; setSnapshot(result); if (redrawn && result.complete) for (const [key, item] of selected) { if (item.setVideoId && !byOccurrence.has(item.setVideoId)) selected.delete(key); } reconcileSnapshot(); scan(); if (!result.complete && revision === noticeRevision && !working) notice('Playlist editing is unavailable.', 'Details', () => messageDialog('Playlist editing is unavailable', (result.warnings || []).join('\n') || 'The complete playlist could not be verified. Copy links remains available.'), true); }
    catch (error) { if (enabled && navigationScope() === capturedScope && revision === noticeRevision && !working) report(error); }
    finally { readPending = false; update(); const again = readStale; readStale = false; if (enabled && playlistId() && (again || scope !== capturedScope)) readPlaylist(again); }
  }
  function toggle(value) { enabled = value; bar.hidden = !value; observeTargets(); if (!value) { selected.clear(); lastAnchor = null; clearDrag(); showMenu(false); closeDialog(); closePanel(); notice(''); setSnapshot(null); } scan(); if (value) { maybeIntroduce(); refreshStatus(); if (!snapshot) readPlaylist(); } }
  // The whole playlist when the page is in step with the read; otherwise the rows shown, so every selected video is visibly checked.
  function selectAll() { const entries = loadedRows(), items = inStep(entries) ? snapshot.items.filter(validVideo).map(canonical) : entries.map(entry => entry.item); for (const item of items) selected.set(item.key, item); scan(entries); }
  function deselect() { selected.clear(); lastAnchor = null; syncRows(); }
  function menuButtons() { return [.../** @type {NodeListOf<HTMLButtonElement>} */ (menu.querySelectorAll('button:not(:disabled)'))].filter(node => node.getClientRects().length); }
  function showMenu(value, focus = true) {
    const trigger = /** @type {HTMLElement} */ (root.querySelector('[data-action="menu"]')); host.toggleAttribute('data-menu-open', value); menu.hidden = !value; trigger.setAttribute('aria-expanded', String(value));
    if (value) { closePanel(); buildMenu(); refreshStatus(); if (focus) menuButtons()[0]?.focus(); }
  }
  let menuSignature = '';
  function buildMenu(entries = loadedRows()) {
    const exact = exactSelection(), reorderable = canReorder(entries);
    const queued = operationStatus.queue?.items?.length || 0, active = operationStatus.activeJob;
    const signature = JSON.stringify([selected.size, exact, reorderable, entries.length, needsReload, working, snapshot?.complete, snapshot?.editable, snapshot?.canReorder, snapshot?.items.length, queued, active?.id, active?.phase, operationStatus.historyCount ?? operationStatus.history?.length ?? 0, undoTarget()?.jobId, wholePlaylist() && duplicates.length, wholePlaylist() && unavailable.length]);
    // YouTube rerenders often. Keep menu buttons stable while a click is in progress.
    if (signature === menuSignature && menu.children.length) return;
    menuSignature = signature;
    const focusedText = menu.contains(root.activeElement) ? root.activeElement?.textContent : null;
    menu.replaceChildren();
    if (!selected.size) menu.append(element('p', queued ? `${plural(queued, 'saved video')} ready. Select videos to use selection actions.` : 'Click videos to select them. More actions appear here.', 'menu-hint'));
    // A divider only ever separates two groups, whichever of them have something to offer.
    const divide = () => { if (menu.querySelector('button') && menu.lastElementChild?.tagName !== 'HR') menu.append(element('hr')); };
    const add = (icon, text, description, handler, disabled = false, hint = '') => {
      const node = button('', () => { showMenu(false); return handler(); }); node.setAttribute('role', 'menuitem'); node.disabled = disabled || working;
      node.title = description; node.setAttribute('aria-label', `${text}. ${description}`);
      const copy = element('span', '', 'menu-copy'); copy.append(element('strong', text)); if (hint) copy.append(element('small', hint)); node.append(document.createRange().createContextualFragment(svg(icon)), copy);
      menu.append(node);
    };
    const blocked = editReason(exact);
    // With nothing selected, the selection's own actions are left out rather than listed greyed out.
    if (selected.size) add('moveTo', 'Move to another playlist…', blocked || 'Choose a playlist. Originals are removed only after you confirm', () => transferDialog('move'), Boolean(blocked));
    if (selected.size) add('move', 'Move in this playlist…', blocked || (!reorderable ? 'Open a playlist that supports reordering' : 'Move the selection to the top, bottom, or a custom position'), reorderDialog, !reorderable);
    add('quickSort', selected.size ? 'Sort selected videos…' : 'Sort playlist…', selected.size ? `Order only the ${plural(selected.size, 'selected video')}` : 'Order the entire playlist by title, channel, or duration', sortDialog, needsReload || !snapshot?.complete || !snapshot?.editable || !snapshot?.canReorder || !snapshot?.items.length || Boolean(selected.size && !exact));
    // Offered only while the last thing done here was a sort of, or a delete from, this playlist.
    const undo = undoTarget();
    if (undo?.kind === 'remove') add('undo', 'Undo last delete…', 'Put the deleted videos back in this playlist', () => undoDeleteDialog(), needsReload || !snapshot?.complete || !snapshot.editable);
    else if (undo) add('undo', 'Undo last sort…', 'Put the videos back in the order they had before the sort', () => undoSortDialog(), needsReload || !snapshot?.complete || !snapshot.editable || !snapshot.canReorder);
    if (selected.size) {
      divide();
      // The bar has no room for this one in a narrow window.
      add('link', 'Copy links', `Copy selected video links as plain text`, () => copyLinks()); menu.lastElementChild?.classList.add('compact-only');
      add('summary', 'YT Summary', 'Copy /YT and selected links for Gemini · ⌥Space, then paste', ytSummary, false, 'with Gemini');
      add('notebook', 'NotebookLM', 'Add the selected videos to a new notebook', notebookSummary, false, 'new notebook');
    }
    // Shown only when there is something to pick, so an ordinary playlist's menu stays short.
    const repeats = wholePlaylist() && identified ? duplicates.length : 0, gone = wholePlaylist() && identified ? unavailable.length : 0;
    if (repeats || gone || selected.size) divide();
    if (repeats) add('all', `Select ${plural(repeats, 'duplicate')}`, 'Pick every repeat of a video. The first copy of each video stays unselected', () => pick(duplicates, `${plural(repeats, 'duplicate')} selected. The first copy of each video stays.`, true, 'duplicates'));
    if (gone) add('all', `Select ${plural(gone, 'unavailable video')}`, 'Pick deleted, private and otherwise unplayable videos', () => pick(unavailable, `${plural(gone, 'unavailable video')} selected.`, true, 'unavailable'));
    if (selected.size) add('mixed', 'Invert selection', 'Select the other videos instead', invertSelection);
    if (focusedText) menuButtons().find(node => node.textContent === focusedText)?.focus();
  }
  // One click: run a Watch Later sync with the saved playlists and report the result in the status toast.
  let headerSortButton, quickSortPending = false;
  // Playlists found not to be sortable (not owned, incomplete read) lose the button for this page session.
  const quickSortUnavailable = new Set();
  function quickSortAvailable() {
    const id = playlistId();
    if (location.pathname !== '/playlist' || !id || quickSortUnavailable.has(id)) return false;
    return !(snapshot?.playlistId === id && (!snapshot.complete || !snapshot.editable || !snapshot.canReorder));
  }
  // One click: read the whole playlist and sort it by duration, longest first.
  async function quickSort() {
    if (quickSortPending || working) { announce('Wait for the current step to finish.'); return; }
    if (needsReload) { refreshNotice('Refresh YouTube to update this playlist before another change.'); return; }
    const id = playlistId(), capturedScope = navigationScope();
    if (!id) return;
    quickSortPending = true; updateWatchLaterControls();
    try {
      const current = enabled && snapshot?.playlistId === id && snapshot.complete ? snapshot : (notice('Reading playlist…', null, null, true), await send('READ', { playlistId: id, pickerVideoId: loadedRows().map(entry => entry.item).find(validVideo)?.videoId }));
      if (navigationScope() !== capturedScope) return;
      if (!current?.complete || !current.editable || !current.canReorder || !current.items?.length) {
        quickSortUnavailable.add(id);
        announce('Quick Sort isn’t available here. Only playlists you can edit can be sorted.');
        return;
      }
      const keys = current.items.map(item => item.setVideoId);
      const args = { playlistId: current.playlistId, expectedFingerprint: current.fingerprint, keys, expectedOrder: keys, sortBy: 'duration', descending: true };
      // With selection mode on, the shared flow updates rows in place and shows progress.
      if (enabled) { quickSortPending = false; await operation('SORT', args); return; }
      const result = await headlessOrder('SORT', args, `Sorting ${plural(keys.length, 'video')}, longest first…`, 'Sorting…');
      if (navigationScope() !== capturedScope) return;
      if (result.stopped) notice('Sort stopped before finishing.', 'Review', recoveryDialog, true);
      else notice('Playlist sorted, longest first. Refresh to see the new order.', 'Refresh', () => location.reload(), true, 'status', result.job?.plannedMoves ? { text: 'Undo', action: () => undoSortDialog({ jobId: result.job.id, playlistId: id }, current.fingerprint) } : null);
    } catch (error) { report(error); }
    finally { quickSortPending = false; updateWatchLaterControls(); }
  }
  function undoTarget() { const target = /** @type {any} */ (operationStatus).undoSort; return target?.playlistId && target.playlistId === playlistId() ? target : null; }
  // Undo covers order only. The worker re-reads the playlist and refuses if its videos changed.
  function undoSortDialog(target = undoTarget(), fingerprint = snapshot?.fingerprint) {
    if (!target || target.kind || target.playlistId !== playlistId()) throw new Error('There is no sort to undo on this playlist.');
    const capturedScope = navigationScope(), body = dialog('Undo last sort?');
    body.append(element('p', 'Videos go back to the order they had before the sort. Nothing is added or removed.'));
    footer(body, 'Undo sort', async () => {
      if (navigationScope() !== capturedScope) throw new Error('The playlist changed. Open it again to undo the sort.');
      const args = { playlistId: target.playlistId, jobId: target.jobId, expectedFingerprint: fingerprint };
      try {
        if (enabled) return await operation('UNDO_SORT', args);
        closeDialog();
        const result = await headlessOrder('UNDO_SORT', args, 'Restoring the earlier order…', 'Restoring…');
        if (navigationScope() !== capturedScope) return;
        if (result.stopped) notice('Undo stopped before finishing.', 'Review', recoveryDialog, true);
        else if (result.unchanged) announce('The playlist is already in that order.');
        else refreshNotice('Earlier order restored. Refresh to see it.');
      } catch (/** @type {any} */ error) {
        // Why an undo is refused is the answer itself, so it is shown as it is, not behind Details.
        if (!/after the sort|can be undone|undo its sort/.test(error?.message || '')) throw error;
        closeDialog(); notice(error.message, null, null, true, 'error');
      }
    });
  }
  // Says before anything is sent how many videos come back, where, and what cannot be restored.
  // The numbers come from the delete's backup; the worker plans from the same backup.
  function undoDeleteDialog(target = undoTarget(), fingerprint = snapshot?.fingerprint) {
    if (target?.kind !== 'remove' || target.playlistId !== playlistId()) throw new Error('There is no delete to undo on this playlist.');
    const capturedScope = navigationScope(), body = dialog('Undo last delete?'), { removed, back, unavailable, repeats } = target, one = back === 1;
    const where = target.canReorder ? `${one ? 'its' : 'their'} earlier ${one ? 'place' : 'places'}` : 'where YouTube puts newly added ones, because it does not allow this playlist to be reordered';
    body.append(element('p', `${back === removed ? one ? 'The deleted video goes' : `${back === 2 ? 'Both' : `All ${back}`} deleted videos go` : `${back} of the ${removed} deleted videos ${one ? 'goes' : 'go'}`} back to ${where}.`));
    if (unavailable) body.append(element('p', `${unavailable} cannot come back: ${unavailable === 1 ? 'the video was' : 'those videos were'} already unavailable when deleted.`));
    if (repeats) body.append(element('p', `${repeats} ${repeats === 1 ? 'was an extra copy' : 'were extra copies'}. Each video comes back once at most, and not at all if the playlist still has it.`));
    body.append(element('p', `YouTube counts ${one ? 'it' : 'them'} as added today; the original date is lost. A video that has become private or deleted since then stays out. If the playlist changed after the delete, nothing is done.`, 'note'));
    footer(body, 'Undo delete', () => {
      if (navigationScope() !== capturedScope) throw new Error('The playlist changed. Open it again to undo the delete.');
      return operation('UNDO_DELETE', { playlistId: target.playlistId, jobId: target.jobId, expectedFingerprint: fingerprint });
    });
  }
  // What an undone delete verifiably brought back. Also describes one that ended midway: it
  // only ever adds and reorders, so there is never a removal to report or to finish.
  function restoredText(job) {
    const total = job.itemCount ?? job.items?.length ?? 0, done = job.copied?.length || 0, missing = job.missing?.length || 0;
    const count = !done ? total === 1 ? 'The video is not' : `None of the ${total} videos are` : done === total ? done === 1 ? 'The video is' : `${done === 2 ? 'Both' : `All ${done}`} videos are` : `${done} of ${total} videos ${done === 1 ? 'is' : 'are'}`;
    if (job.phase !== 'completed') return job.step === 'order' ? `${count} back in the playlist. Restoring ${done === 1 ? 'its place' : 'their places'} stopped before it finished.`
      : job.intent && !done ? `YouTube did not confirm the last request, so it is not known whether ${total === 1 ? 'the video is' : 'any of the videos are'} back. Nothing was removed.`
      : `${count} back${done ? ', but not in place yet' : ''}. ${job.intent ? 'YouTube did not confirm the last request, so more may have arrived. ' : ''}Nothing was removed.`;
    return `${count} back${done && !job.inPlace ? ', where YouTube puts newly added ones' : ''}.${missing ? ` YouTube did not add ${done ? missing === 1 ? 'the other one' : `the other ${missing}` : total === 1 ? 'it' : 'them'}; ${missing === 1 ? 'it' : 'they'} may be private or deleted now.` : ''}`;
  }
  // Runs an order change while the toolbar is hidden. The notice stays up for the whole
  // run and, once the job is saved, shows how many moves are verified and offers Stop.
  async function headlessOrder(type, args, startText, text) {
    notice(startText, null, null, true); headless = { revision: noticeRevision, text };
    try { return await send(type, args); } finally { headless = null; update(); }
  }
  function headlessProgress() {
    const active = operationStatus.activeJob;
    // Another notice, or the user closing this one, ends the reporting; the run itself goes on.
    if (!headless || headless.revision !== noticeRevision || !active?.id || !['sorting', 'reordering'].includes(active.phase)) return;
    const toast = /** @type {HTMLElement} */ (root.querySelector('.toast')), message = /** @type {HTMLElement} */ (toast.querySelector('.toast-message'));
    const stop = /** @type {HTMLElement} */ (toast.querySelector('.stop') || button('Stop', stopOperation, 'text stop'));
    if (!stop.isConnected) { stop.title = 'Stop after the current batch is verified'; stop.setAttribute('aria-label', 'Stop after current batch'); message.after(stop); }
    // Not the disabled attribute: that would drop keyboard focus while the batch finishes.
    stop.setAttribute('aria-disabled', String(Boolean(active.stopRequested)));
    const label = active.stopRequested ? 'Stopping…' : 'Stop', text = active.stopRequested ? 'Finishing current batch…' : active.plannedMoves ? `${headless.text} ${active.reordered?.length || 0} / ${active.plannedMoves} moved` : message.textContent;
    if (stop.textContent !== label) stop.textContent = label;
    if (message.textContent !== text) message.textContent = text;
  }
  let quickSyncPending = false;
  async function quickWatchLaterSync() {
    if (quickSyncPending) { announce('A Watch Later sync is already running.'); return; }
    quickSyncPending = true;
    updateWatchLaterControls();
    try {
      announce('Syncing Watch Later…');
      const result = await chrome.runtime.sendMessage({ type: 'WL_QUICK_SYNC' });
      if (!result?.ok) throw new Error(result?.error || 'Watch Later sync failed.');
      if (result.needsSources) announce('No playlists selected. Use the settings side to choose playlists, then press Sync.');
      else if (result.started === false) announce('A Watch Later sync is already running.');
      else if (result.error) announce(`Watch Later sync stopped: ${result.error}`);
      else if (result.aborted) announce('Watch Later sync stopped early. Open sync settings for details.');
      else {
        const added = result.added || 0, failed = Array.isArray(result.errors) ? result.errors.length : Number(result.errors) || 0;
        announce(added ? `Added ${added} new ${added === 1 ? 'video' : 'videos'} to Watch Later${failed ? ` (${failed} failed)` : ''}.` : failed ? `Nothing added; ${failed} failed. See the sync log.` : 'Watch Later is up to date. Nothing new to add.');
      }
    } finally { quickSyncPending = false; updateWatchLaterControls(); }
  }
  // The sync panel (the extension's popup page) as a mini window inside YouTube, not a separate browser window.
  function watchLaterDialog() {
    const body = dialog('Watch Later Sync'); body.classList.add('wl-dialog');
    headerConfigButton?.setAttribute('aria-expanded', 'true');
    const frame = document.createElement('iframe');
    frame.className = 'wl-frame'; frame.title = 'Watch Later Sync';
    frame.src = `${chrome.runtime.getURL('src/popup.html?embed=1&configure=1')}&theme=${host.dataset.theme}`;
    body.append(frame);
  }
  window.addEventListener('message', event => {
    const frame = /** @type {HTMLIFrameElement | null} */ (backdrop.querySelector('.wl-frame'));
    if (!frame || event.source !== frame.contentWindow || event.origin !== panelOrigin()) return;
    if (event.data?.type === 'WL_CLOSE_PANEL') closeDialog();
    if (event.data?.type === 'WL_PANEL_FOCUS_CLOSE') /** @type {HTMLElement | null} */ (backdrop.querySelector('.dialog-header button'))?.focus();
  });
  async function copyLinks(items = [...selected.values()]) {
    const text = links(items); if (!text) return;
    try { await navigator.clipboard.writeText(text); deselect(); announce(`${plural(text.split('\n').length, 'link')} copied. Paste into NotebookLM.`); }
    catch { const body = dialog('Selected video links'); body.append(element('p', 'Copy these links, one per line.')); const area = element('textarea'); area.value = text; area.readOnly = true; area.setAttribute('aria-label', 'Selected video links'); body.append(area); footer(body); area.focus(); area.select(); }
  }
  async function ytSummary() {
    const urls = links(); if (!urls) return;
    const text = `/YT\n${urls}`;
    const instructions = 'Press ⌥Space to open Gemini, then paste. If YT is not activated, choose it from Gemini’s / skill menu before sending.';
    try {
      await navigator.clipboard.writeText(text);
      // Where the originals can be removed, offer that before clearing the selection.
      if (exactSelection() && snapshot.editable) { deleteSelected(true); return; }
      deselect();
      notice('YT prompt copied. Press ⌥Space to open Gemini, then paste.', 'Help', () => {
        const body = dialog('YT Summary'); body.append(element('p', instructions)); footer(body);
      }, true);
    } catch {
      const body = dialog('YT Summary');
      body.append(element('p', `Copy this prompt. ${instructions}`));
      const area = element('textarea'); area.value = text; area.readOnly = true; area.setAttribute('aria-label', 'YT Summary prompt');
      body.append(area); footer(body); area.focus(); area.select();
    }
  }
  async function notebookSummary() {
    const urls = links(); if (!urls) return;
    announce('Adding links to NotebookLM. Stay on the new tab until they appear.');
    const { added, notebooks } = await send('NOTEBOOKLM', { urls: urls.split('\n') });
    deselect();
    announce(`${added} ${added === 1 ? 'link' : 'links'} added to ${notebooks === 1 ? 'a new notebook' : `${notebooks} new notebooks`}.`);
  }
  function download(name, content, type = 'application/json') { const url = URL.createObjectURL(new Blob([content], { type })); const anchor = element('a'); anchor.href = url; anchor.download = name; root.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
  async function readerDialog() {
    const probe = [...selected.values()].find(validVideo)?.videoId || loadedRows().map(entry => entry.item).find(validVideo)?.videoId;
    const body = dialog('Playlist reader details');
    body.append(element('p', 'Checks playlist contents without changing any videos.'));
    const label = element('label', 'Playlist'); label.htmlFor = 'yt-reader-playlist';
    const select = element('select'); select.id = label.htmlFor;
    const current = element('option', snapshot?.title || 'Current playlist'); current.value = playlistId(); select.append(current);
    const output = element('div'); body.append(label, select, output);
    const check = async () => {
      const id = select.value; if (!id) return;
      select.disabled = true;
      output.replaceChildren(element('p', 'Reading playlist…'));
      try {
        const result = await send('READ', { playlistId: id, pickerVideoId: probe }); if (!body.isConnected) return;
        if (enabled && id === playlistId() && !needsReload) { setSnapshot(result); reconcileSnapshot(); scan(); }
        output.replaceChildren(element('p', `${result.title}: ${result.complete ? `Complete · ${plural(result.items.length, 'video')}` : 'Incomplete'}. ${result.editable ? 'Editable.' : 'Editing unavailable.'}`));
        for (const warning of result.warnings || []) output.append(element('p', warning, 'error'));
        const details = element('textarea'); details.readOnly = true; details.setAttribute('aria-label', 'Reader diagnostics');
        details.value = JSON.stringify({ version: chrome.runtime.getManifest().version, complete: result.complete, editable: result.editable, items: result.items.length, pages: result.pages, warnings: result.warnings, structure: result.diagnostics }, null, 2); const disclosure = element('details', '', 'diagnostics'); disclosure.append(element('summary', 'Technical details'), details); output.append(disclosure);
      } catch (/** @type {any} */ error) { output.replaceChildren(element('p', error.message, 'error')); }
      finally { select.disabled = false; }
    };
    select.addEventListener('change', check);
    const foot = footer(body); foot.prepend(button('Check again', check));
    await check();
    try {
      const picker = await send('PLAYLISTS', { videoId: probe }); if (!body.isConnected) return;
      for (const item of picker.playlists || []) {
        const id = item.id || item.playlistId; if (id === current.value) continue;
        const option = element('option', item.title); option.value = id; select.append(option);
      }
    } catch { /* Current playlist remains available if the picker is unavailable. */ }
  }
  function closeDialog() { if (backdrop.hidden) return; backdrop.hidden = true; backdrop.replaceChildren(); headerConfigButton?.setAttribute('aria-expanded', 'false'); (dialogFocus?.getClientRects?.().length ? dialogFocus : /** @type {HTMLElement} */ (root.querySelector('[data-action="menu"]'))).focus?.(); }
  function dialog(title) {
    // A dialog opened from another dialog keeps the first opener, so closing returns focus there.
    const opener = root.activeElement || document.activeElement;
    // Its focused button may be disabled by now, which drops focus, so ask whether a dialog is open.
    if (backdrop.hidden) dialogFocus = menu.contains(opener) ? root.querySelector('[data-action="menu"]') : opener;
    headerConfigButton?.setAttribute('aria-expanded', 'false'); showMenu(false); backdrop.replaceChildren(); backdrop.hidden = false;
    const body = element('section', '', 'dialog'); body.setAttribute('role', 'dialog'); body.setAttribute('aria-modal', 'true'); body.setAttribute('aria-label', title); body.tabIndex = -1; const header = element('div', '', 'dialog-header'), close = button('', closeDialog, 'icon'); close.innerHTML = svg('close'); close.setAttribute('aria-label', 'Close dialog'); header.append(element('h2', title), close); body.append(header); backdrop.append(body); body.focus(); return body;
  }
  function footer(body, text, handler, danger = false) {
    const foot = element('div', '', 'footer'); foot.append(button('Cancel', closeDialog));
    if (text) foot.append(button(text, async () => { const controls = [...body.querySelectorAll('button,input,select')]; controls.forEach(node => { node.disabled = true; }); try { await handler(); } catch (/** @type {any} */ error) { if (!body.isConnected || backdrop.hidden) { report(error); return; } let message = body.querySelector('.error'); if (!message) { message = element('p', '', 'error'); body.insertBefore(message, foot); } message.textContent = error.message; } finally { controls.forEach(node => { node.disabled = false; }); } }, `text ${danger ? 'danger' : 'primary'}`));
    else foot.firstChild.textContent = 'Close'; body.append(foot); return foot;
  }
  function listVideos(body, items, limit = 6) { const list = element('ol', '', 'videos'); for (const item of items.slice(0, limit)) list.append(element('li', item.title || item.videoId)); body.append(list); if (items.length > limit) body.append(element('p', `And ${items.length - limit} more…`, 'note')); }
  async function queueSelection(kind) {
    if (!selected.size) throw new Error('Select videos first.');
    const result = exactSelection() ? await send('QUEUE', { ...selectionArgs(), kind }) : kind === 'copy' ? await send('QUEUE_LINKS', { items: [...selected.values()], kind }) : (() => { throw new Error('Open an editable playlist before cutting.'); })();
    operationStatus.queue = result.queue; deselect(); notice(`${plural(result.queue.items.length, 'video')} ready to ${kind === 'move' ? 'move' : 'copy to another playlist'}.`, 'Choose playlist', saveDialog, true); return result;
  }
  function cutDialog() { return queueSelection('move'); }
  function reorderArgs(entries) {
    if (!canReorder(entries)) throw new Error('Select videos in an editable playlist to change their order.');
    return { ...selectionArgs(), expectedOrder: snapshot.items.map(item => item.setVideoId) };
  }
  function reorderDialog() {
    const args = reorderArgs(), items = [...snapshot.items], capturedScope = scope;
    const body = compact('Move in this playlist');
    body.append(element('p', selected.size === 1 ? '1 selected video will move.' : `${selected.size} selected videos will keep their playlist order.`));
    const place = values => {
      if (navigationScope() !== capturedScope) throw new Error('The playlist changed. Select videos again.');
      return operation('REORDER', { ...args, ...values });
    };
    const choices = element('div', '', 'choices');
    choices.append(button('Move to top', () => place({ position: 'top' })), button('Move to bottom', () => place({ position: 'bottom' })), button('Drag to position', () => { closePanel(); notice('Drag any selected video between videos to move the group.', null, null, true); }));
    body.append(choices);
    const label = element('label', 'Or place before video number'), input = element('input');
    input.id = 'reorder-position'; input.type = 'number'; input.min = '1'; input.max = String(items.length + 1); input.placeholder = `1–${items.length + 1}`;
    label.htmlFor = input.id; body.append(label, input);
    compactActions(body, 'Move here', () => {
      const number = Number(input.value);
      if (!Number.isInteger(number) || number < 1 || number > items.length + 1) throw new Error(`Enter a video number from 1 to ${items.length + 1}.`);
      if (number === items.length + 1) return place({ position: 'bottom' });
      if (args.keys.includes(items[number - 1].setVideoId)) throw new Error('Choose an unselected video as the placement target.');
      return place({ position: 'before', beforeId: items[number - 1].setVideoId });
    });
  }
  function sortDialog() {
    if (needsReload || !snapshot?.complete || !snapshot.editable || !snapshot.canReorder) throw new Error('Wait for an editable playlist to load.');
    const capturedScope = scope, args = selected.size ? selectionArgs() : { playlistId: snapshot.playlistId, expectedFingerprint: snapshot.fingerprint, keys: snapshot.items.map(item => item.setVideoId) };
    args.expectedOrder = snapshot.items.map(item => item.setVideoId);
    const chosen = new Set(args.keys), first = snapshot.items.findIndex(item => chosen.has(item.setVideoId));
    const consecutive = snapshot.items.slice(first, first + chosen.size).every(item => chosen.has(item.setVideoId));
    const body = compact(selected.size ? `Sort ${chosen.size} selected ${chosen.size === 1 ? 'video' : 'videos'}` : 'Sort playlist');
    body.append(element('p', selected.size ? consecutive ? 'Only selected videos are sorted, within their current positions.' : 'Selected videos are sorted and moved to the top. Other videos keep their order.' : `Order all ${plural(snapshot.items.length, 'video')}. Duplicate entries are kept.`));
    const field = (id, text, values) => {
      const label = element('label', text), select = element('select'); label.htmlFor = id; select.id = id;
      for (const [value, title] of values) { const option = element('option', title); option.value = value; select.append(option); }
      body.append(label, select); return select;
    };
    const by = field('sort-by', 'Sort by', [['duration', 'Duration'], ['title', 'Title'], ['channel', 'Channel'], ['reverse', 'Current order, reversed'], ['shuffle', 'Random (shuffle)']]);
    const direction = field('sort-direction', 'Order', [['descending', 'Descending'], ['ascending', 'Ascending']]);
    const foot = compactActions(body, 'Sort', () => { if (navigationScope() !== capturedScope) throw new Error('The playlist changed. Review sorting again.'); return operation('SORT', { ...args, sortBy: by.value, descending: direction.value === 'descending' }); });
    const wording = { duration: ['Longest first', 'Shortest first'], title: ['Z to A', 'A to Z'], channel: ['Z to A', 'A to Z'] };
    const nameOrders = () => (wording[by.value] || []).forEach((text, index) => { direction.options[index].textContent = text; });
    nameOrders();
    // Reverse and shuffle have no direction. Nothing is sent until the button, which names the action.
    by.addEventListener('change', () => {
      const arrange = ['reverse', 'shuffle'].includes(by.value);
      nameOrders();
      // Names read naturally from A, durations from the longest.
      if (!arrange) direction.value = by.value === 'duration' ? 'descending' : 'ascending';
      direction.hidden = /** @type {HTMLElement} */ (direction.previousElementSibling).hidden = arrange;
      /** @type {HTMLElement} */ (foot.lastChild).textContent = by.value === 'reverse' ? 'Reverse' : by.value === 'shuffle' ? 'Shuffle' : 'Sort';
    });
  }
  function clearDrop() {
    dropRow?.classList.remove('yt-multiselect-drop-before', 'yt-multiselect-drop-after');
    dropRow = null;
  }
  function clearDrag() {
    clearDrop(); groupDrag = null; scrollSpeed = 0;
    if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
    scrollFrame = null;
  }
  function dragScroll() {
    if (!groupDrag || !scrollSpeed) { scrollFrame = null; return; }
    window.scrollBy(0, scrollSpeed);
    scrollFrame = requestAnimationFrame(dragScroll);
  }
  function dragRow(event) { return event.target instanceof Element ? event.target.closest(SELECTORS.playlistRow) : null; }
  function dragTarget(event) {
    const row = dragRow(event), item = row && info(row);
    if (!item?.setVideoId || groupDrag.selectedIds.has(item.setVideoId)) return null;
    const rect = row.getBoundingClientRect(), after = event.clientY > rect.top + rect.height / 2;
    let target = item;
    if (after) target = snapshot.items.slice(snapshot.items.findIndex(entry => entry.setVideoId === item.setVideoId) + 1).find(entry => !groupDrag.selectedIds.has(entry.setVideoId));
    return { row, after, placement: target ? { position: 'before', beforeId: target.setVideoId } : { position: 'bottom' } };
  }
  function closePanel() {
    const dismiss = panelDismiss, focused = panel.contains(root.activeElement); panelDismiss = null;
    panel.hidden = true; panel.replaceChildren(); host.removeAttribute('data-panel-open');
    // The focused control is gone. Without this the keyboard would fall back to YouTube's page.
    if (focused) /** @type {HTMLElement} */ (root.querySelector('[data-action="menu"]')).focus();
    if (dismiss) dismissing = Promise.resolve().then(dismiss).catch(report);
  }
  function compact(title) {
    closeDialog(); closePanel(); showMenu(false); notice(''); panel.hidden = false; host.setAttribute('data-panel-open', '');
    panel.setAttribute('role', 'region'); panel.setAttribute('aria-label', title); panel.tabIndex = -1;
    const header = element('div', '', 'dialog-header'), close = button('', () => { closePanel(); /** @type {HTMLElement} */ (root.querySelector('[data-action="menu"]')).focus(); }, 'icon');
    close.innerHTML = svg('close'); close.setAttribute('aria-label', 'Close panel'); header.append(element('h2', title), close); panel.append(header); panel.focus(); return panel;
  }
  function compactActions(body, label, handler, danger = false) {
    // Cancel leaves by the same door as the close button and Escape: focus goes back to the menu button.
    const foot = element('div', '', 'footer'); foot.append(button('Cancel', () => { closePanel(); /** @type {HTMLElement} */ (root.querySelector('[data-action="menu"]')).focus(); }), button(label, handler, `text ${danger ? 'danger' : 'primary'}`)); body.append(foot); return foot;
  }
  function deleteSelected(summarized = false) {
    const basis = pickKind(), args = { ...selectionArgs(), ...(basis ? { basis } : {}) }, capturedScope = scope, count = selected.size;
    const body = compact(summarized ? 'YT prompt copied' : `Delete ${count} ${count === 1 ? "video" : "videos"}?`);
    if (summarized) body.append(element('p', 'Press ⌥Space to open Gemini, then paste.'));
    body.append(element('p', `${summarized ? `Also delete ${count === 1 ? 'this video' : `these ${count} videos`}? ` : ''}Permanently remove from ${snapshot.title || 'this playlist'}. A playlist backup is saved first.`));
    // Says exactly what is checked again just before the delete, and only while that still applies.
    if (basis) body.append(element('p', basis === 'duplicates' ? 'Only repeats are selected. If a video’s other copy has gone by now, nothing is deleted.' : 'If any of these is available again by now, nothing is deleted.'));
    listVideos(body, [...selected.values()]);
    const foot = compactActions(body, `Delete ${count}`, () => { if (navigationScope() !== capturedScope) throw new Error('The playlist changed. Select videos again.'); return operation('REMOVE', args); }, true);
    if (!summarized) return;
    // The summary already succeeded, so keeping the videos also finishes the selection.
    const keepAll = () => { closePanel(); deselect(); };
    foot.firstChild.replaceWith(button('Keep', keepAll));
    const close = button('', keepAll, 'icon'); close.innerHTML = svg('close'); close.setAttribute('aria-label', 'Close and keep videos');
    body.querySelector('.dialog-header button')?.replaceWith(close);
  }
  async function stopOperation() {
    const id = operationStatus.activeJob?.id;
    if (!(working || headless) || !id || operationStatus.activeJob.stopRequested) return;
    await send('STOP', { jobId: id });
    if (operationStatus.activeJob?.id === id) operationStatus.activeJob.stopRequested = true;
    update(); headlessProgress();
  }
  async function syncView(job, staleNotice = /** @type {(() => void) | null} */ (null)) {
    const capturedScope = scope, capturedUrl = location.href;
    const left = scrollX, top = scrollY;
    try {
      const result = await send('SYNC_VIEW', { jobId: job.id, playlistId: playlistId(), expectedFingerprint: job.fingerprint });
      if (!enabled || scope !== capturedScope || location.href !== capturedUrl) return false;
      if (!result.updated || !result.snapshot?.complete) throw new Error('Refresh needed');
      setSnapshot(result.snapshot); needsReload = false;
      for (const [key, item] of selected) if (!byOccurrence.has(item.setVideoId)) selected.delete(key);
      reconcileSnapshot(); scan();
      window.scrollTo({ left, top, behavior: 'instant' });
      return true;
    } catch {
      if (enabled && scope === capturedScope && location.href === capturedUrl) {
        needsReload = true; scan();
        if (staleNotice) staleNotice(); else refreshNotice('Changes are saved. Refresh to update this playlist’s display.');
      }
      return false;
    }
  }
  async function operation(type, args, savedFromCopy = false) {
    if (working) throw new Error('Wait for the current step to finish.');
    const operationScope = scope; working = true; closeDialog(); closePanel(); showMenu(false); syncRows(); announce('Working…');
    try {
      let result;
      // A prompt closed just now may still be archiving its saved operation.
      await dismissing;
      try { result = await send(type, args); }
      catch (/** @type {any} */ error) {
        if (!['TRANSFER', 'PASTE', 'UNDO_DELETE'].includes(type)) throw error;
        const { activeJob } = await send('STATUS');
        if (type === 'UNDO_DELETE') {
          if (!error.jobId || activeJob?.id !== error.jobId) throw error;
          // Videos may have been added that this page does not show.
          if (enabled && navigationScope() === operationScope) { needsReload = true; notice(''); pendingReview(activeJob); }
          return;
        }
        // An unconfirmed new playlist has nothing to check yet: the review says to look for it.
        const unconfirmed = activeJob?.created && !activeJob.targetId;
        if (!error.jobId || activeJob?.id !== error.jobId || (args.newTitle === undefined ? activeJob.targetId !== args.targetId : !activeJob.created) || (args.playlistId && activeJob.sourceId !== args.playlistId)) throw error;
        try { if (unconfirmed) throw error; result = await send('CHECK_OPERATION', { jobId: activeJob.id }); }
        catch { if (enabled && navigationScope() === operationScope) pendingReview(activeJob); return; }
      }
      if (!enabled || navigationScope() !== operationScope) return result;
      const job = result.job;
      if (!result.stopped) deselect();
      const affectsCurrent = (['REMOVE', 'FINISH_MOVE', 'REORDER', 'SORT', 'UNDO_SORT', 'UNDO_DELETE'].includes(type) && job?.sourceId === playlistId()) || (['TRANSFER', 'PASTE'].includes(type) && args.targetId === playlistId());
      const destination = ['TRANSFER', 'PASTE', 'FINISH_MOVE'].includes(type) && job?.targetId && job.targetId !== playlistId() && !result.stopped && job.phase !== 'ready_to_remove';
      const doneText = `${type === 'FINISH_MOVE' ? 'Moved' : 'Saved'} to ${job?.targetBefore?.title || 'playlist'}.${leftOutText(job)}`;
      const refresh = () => location.reload(), undoDelete = result.undo ? { text: 'Undo', action: () => undoDeleteDialog(result.undo, job.fingerprint) } : null;
      // When this page can't update in place (Shorts grids), one notice offers both the destination and a refresh.
      // Returned videos are new rows, which YouTube has to draw itself, so an undone delete usually ends here.
      const stale = destination ? () => savedNotice(job, `${doneText} Refresh to see this playlist’s changes.`, { text: 'Refresh', action: refresh })
        : type === 'UNDO_DELETE' ? () => notice(`${result.stopped ? 'Undo stopped. ' : ''}${restoredText(job)} Refresh to see ${job.copied?.length === 1 ? 'it' : 'them'}.`, 'Refresh', refresh, true, 'status', result.stopped ? { text: 'Review', action: recoveryDialog } : null)
          : undoDelete && !result.stopped ? () => notice('Videos deleted from playlist. Refresh to see the change.', 'Refresh', refresh, true, 'status', undoDelete) : null;
      const updated = !affectsCurrent || await syncView(job, stale);
      if (type === 'UNDO_DELETE') {
        if (updated) notice(`${result.stopped ? 'Undo stopped. ' : ''}${restoredText(job)}`, result.stopped ? 'Review' : null, recoveryDialog, true);
      } else if (result.stopped) {
        if (updated) notice(`Stopped. ${job.created ? `“${job.created.title}” was created. ` : ''}${plural(job.removed?.length || job.reordered?.length || job.copied?.length || 0, 'change')} verified.`, 'Review', recoveryDialog, true);
      } else if (job?.phase === 'ready_to_remove') moveReview(job, savedFromCopy);
      else if (updated && destination) savedNotice(job, doneText);
      else if (updated && result.unchanged) announce('The playlist is already in that order.');
      else if (updated && type === 'SORT' && job?.plannedMoves) notice('Playlist order updated.', 'Undo', () => undoSortDialog({ jobId: job.id, playlistId: job.sourceId }, job.fingerprint));
      else if (updated && undoDelete) notice('Videos deleted from playlist.', undoDelete.text, undoDelete.action);
      else if (updated) announce(type === 'REMOVE' ? 'Videos deleted from playlist.' : type === 'FINISH_MOVE' ? 'Videos moved.' : type === 'UNDO_SORT' ? 'Earlier order restored.' : ['REORDER', 'SORT'].includes(type) ? 'Playlist order updated.' : 'Videos saved.');
      return result;
    } finally { working = false; refreshStatus(); syncRows(); }
  }
  async function performanceDialog() {
    const { entries } = await send('PERFORMANCE'), body = dialog('Performance');
    body.append(element('p', 'Recent timings on this device. Stage totals may overlap when reads run together.', 'note'));
    if (!entries?.length) body.append(element('p', 'Run a playlist action to see its timings here.'));
    const names = { load: 'Playlist loading', edit: 'YouTube edits', verification: 'Verification', verification_wait: 'Verification waiting', storage: 'Checkpoint storage', throttle: 'Request spacing', view: 'Page update' };
    for (const entry of entries || []) {
      const card = element('div', '', 'saved');
      card.append(element('strong', `${entry.kind} · ${(entry.elapsedMs / 1000).toFixed(2)} s`));
      card.append(element('small', `${new Date(entry.startedAt).toLocaleString()} · ${entry.phase}`));
      for (const [stage, metric] of Object.entries(entry.stages || {})) card.append(element('small', `${names[stage] || stage}: ${(metric.ms / 1000).toFixed(2)} s · ${metric.calls} ${metric.calls === 1 ? 'call' : 'calls'}`));
      body.append(card);
    }
    body.append(button('Download timings', () => download('youtube-operation-timings.json', JSON.stringify(entries || [], null, 2))));
    footer(body);
  }
  let refusedTitle = '';
  /** @param {any} kind @param {any} [savedQueue] */
  async function transferDialog(kind, savedQueue = null) {
    const selection = savedQueue ? [...savedQueue.items] : [...selected.values()]; if (!selection.length) return;
    const capturedScope = scope, sourceId = savedQueue ? savedQueue.sourceId : playlistId(), args = !savedQueue && exactSelection() ? selectionArgs() : null;
    const body = compact(`${kind === 'move' ? 'Move' : 'Save'} ${plural(selection.length, 'video')} to…`), token = element('div'); body.append(token);
    const search = element('input'); search.placeholder = 'Find a playlist'; search.setAttribute('aria-label', 'Find a playlist');
    const choices = element('div', '', 'choices'); choices.append(element('p', 'Loading playlists…')); token.append(search, choices);
    // `target` names the destination: an existing playlist's ID, or the name of a new one.
    const saveTo = async target => {
      if (savedQueue) return operation('PASTE', { ...target, expectedQueueId: savedQueue.id });
      // Saving from a playlist you can edit runs as a verified move, so the
      // result offers to remove the originals (or keep them) once copies check out.
      if (args) return operation('TRANSFER', { ...args, kind: kind === 'copy' && snapshot?.editable ? 'move' : kind, ...target, pickerVideoId: selection[0].videoId }, kind === 'copy' && snapshot?.editable);
      const saved = await send('QUEUE_LINKS', { items: selection, kind: 'copy' });
      return operation('PASTE', { ...target, expectedQueueId: saved.queue.id });
    };
    const save = async value => {
      if (navigationScope() !== capturedScope || !token.isConnected) return;
      const targetId = targetPlaylist(value); if (!targetId || targetId === sourceId) throw new Error('Choose a different destination playlist.');
      return saveTo({ targetId });
    };
    const create = button('New playlist…', () => { token.hidden = true; form.hidden = false; name.value ||= search.value.trim() || refusedTitle; name.focus(); }, 'text new-choice');
    create.prepend(document.createRange().createContextualFragment(svg('plus')));
    search.after(create);
    // A new playlist only needs a name. Nothing is sent before Create, and Create works once.
    const form = element('form', '', 'new-playlist'), label = element('label', 'Name of the new playlist'), name = element('input'), problem = element('p', '', 'error');
    form.hidden = true; form.noValidate = true; name.id = 'new-playlist-name'; name.type = 'text'; name.autocomplete = 'off'; label.htmlFor = name.id; problem.id = 'new-playlist-problem'; problem.setAttribute('role', 'alert'); problem.hidden = true;
    form.append(label, name, problem, element('p', 'The playlist is private: only you can see it.', 'note'));
    const unavailableCount = selection.filter(item => item.playable === false).length;
    if (unavailableCount) form.append(element('p', `${plural(unavailableCount, 'unavailable video')} cannot be saved to it${sourceId ? ` and ${unavailableCount === 1 ? 'stays' : 'stay'} where ${unavailableCount === 1 ? 'it is' : 'they are'}` : ''}.`, 'note'));
    const complain = text => { problem.textContent = text; problem.hidden = !text; name.setAttribute('aria-invalid', String(Boolean(text))); if (text) name.setAttribute('aria-describedby', problem.id); else name.removeAttribute('aria-describedby'); };
    name.addEventListener('input', () => complain(''));
    const back = button('Back', () => { form.hidden = true; token.hidden = false; create.focus(); }), submit = element('button', 'Create and save', 'text primary'), foot = element('div', '', 'footer');
    submit.type = 'submit'; foot.append(back, submit); form.append(foot); body.append(form);
    let submitted = false;
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (submitted) return;
      const title = name.value.trim(), text = !title ? 'Enter a name.' : title.length > 150 ? `Use 150 characters or fewer. This name has ${title.length}.` : unavailableCount === selection.length ? 'None of the selected videos is available, so there is nothing to start a playlist with.' : '';
      if (text) { complain(text); name.focus(); return; }
      if (navigationScope() !== capturedScope) { closePanel(); return; }
      submitted = true;
      // A refused save closes this form; the name is offered again when it is opened next.
      refusedTitle = title;
      saveTo({ newTitle: title }).then(() => { refusedTitle = ''; }).catch(report);
    });
    const details = element('details'), input = element('input'); input.placeholder = 'Playlist URL'; input.setAttribute('aria-label', 'Playlist URL'); details.append(element('summary', 'Use a playlist link'), input, button('Save', () => save(input.value.trim()))); token.append(details); search.focus();
    try {
      const result = await send('PLAYLISTS', { videoId: selection[0].videoId }); if (!token.isConnected) return;
      const playlists = (result.playlists || []).filter(item => (item.id || item.playlistId) !== sourceId && (item.id || item.playlistId) !== 'WL').sort((a,b) => a.title.localeCompare(b.title));
      // Watch later is always the first choice, except when saving from Watch later itself.
      if (sourceId !== 'WL') playlists.unshift({ id: 'WL', title: 'Watch later' });
      const render = () => { choices.replaceChildren(); for (const item of playlists.filter(item => item.title.toLowerCase().includes(search.value.toLowerCase()))) { const choice = button(item.title, () => save(item.id || item.playlistId)); choice.prepend(document.createRange().createContextualFragment(svg(item.id === 'WL' ? 'watchLater' : 'playlists'))); choices.append(choice); } if (!choices.children.length) choices.append(element('p', 'No matching playlists.')); };
      search.addEventListener('input', render); render();
    } catch { if (token.isConnected) { choices.replaceChildren(element('p', 'Use a playlist link below.')); details.open = true; } }
  }
  async function saveDialog() {
    // The save prompt is already the review of its own pending move.
    if (panelDismiss) { panel.focus(); return; }
    const capturedScope = scope, status = await send('STATUS'); if (navigationScope() !== capturedScope) return;
    if (status.activeJob) return pendingReview(status.activeJob);
    if (selected.size) return transferDialog('copy');
    if (!status.queue?.items.length) throw new Error('Select videos first.');
    return transferDialog(status.queue.kind, status.queue);
  }
  function targetPlaylist(value) { try { return new URL(value).searchParams.get('list'); } catch { return /^(WL|LL|PL[A-Za-z0-9_-]+|UU[A-Za-z0-9_-]+|OLAK5uy_[A-Za-z0-9_-]+)$/.test(value) ? value : null; } }
  function pasteDialog() { return saveDialog(); }
  // After a save or move, offer the destination as a link that stays until dismissed.
  function leftOutText(job) { return job?.leftOut ? ` ${plural(job.leftOut, 'unavailable video')} ${job.leftOut === 1 ? 'was' : 'were'} left out.` : ''; }
  function savedNotice(job, text, secondary = /** @type {{ text: string, action: () => any } | null} */ (null)) {
    if (job?.targetId) notice(text, `Go to ${job.targetBefore?.title || 'playlist'}`, `/playlist?list=${encodeURIComponent(job.targetId)}`, true, 'status', secondary);
    else announce(text);
  }
  function moveReview(job, saved = false) {
    const count = job.items.length, noun = count === 1 ? 'video' : 'videos', source = job.sourceBefore?.title || 'this playlist';
    const body = compact(saved ? `Saved to ${job.targetBefore?.title || 'playlist'}` : 'Finish moving?');
    body.append(element('p', saved ? `Also remove ${count === 1 ? 'this video' : `these ${count} videos`} from ${source}?${job.leftOut ? `${leftOutText(job)} ${job.leftOut === 1 ? 'It stays' : 'They stay'} in ${source}.` : ''}` : `${count === 1 ? 'The destination copy is' : `${count} destination copies are`} verified. Remove the ${count === 1 ? 'original' : 'originals'} from ${source}?`));
    listVideos(body, job.items);
    const foot = compactActions(body, saved ? `Remove from ${source}` : 'Remove originals', () => { panelDismiss = null; return operation('FINISH_MOVE', { jobId: job.id }); }, true);
    const capturedScope = scope, kept = saved ? `Saved to ${job.targetBefore?.title || 'playlist'}. ${count} ${noun} kept here.` : 'Copies saved. Originals kept.';
    if (!saved) { foot.firstChild.replaceWith(button('Keep copies', async () => { await send('DISMISS', { jobId: job.id }); closePanel(); savedNotice(job, kept); })); return; }
    // After a save, closing the prompt means "keep them here", so no move is left pending.
    // That holds for every way out: Keep here, the close button, Escape, a click elsewhere,
    // picking another video, the menu, leaving the page or leaving selection mode.
    panelDismiss = async () => { await send('DISMISS', { jobId: job.id }); if (enabled && navigationScope() === capturedScope) savedNotice(job, kept); };
    foot.firstChild.replaceWith(button('Keep here', closePanel));
    const close = /** @type {HTMLElement} */ (body.querySelector('.dialog-header button')), dismiss = button('', closePanel, 'icon');
    dismiss.innerHTML = svg('close'); dismiss.setAttribute('aria-label', 'Close and keep videos here'); close.replaceWith(dismiss);
  }
  // Where a save into a new playlist ended. Without an ID YouTube never confirmed the playlist, and
  // nothing here can make it again: only the user can tell whether it exists.
  function createdText(job) {
    return job.targetId ? `“${job.created.title}” was created, but not every video in it could be checked. Originals are kept.`
      : `YouTube did not confirm the new playlist “${job.created.title}”, so it may exist. Look for it before you save again. Originals are kept.`;
  }
  function pendingReview(job) {
    if (job.phase === 'ready_to_remove') return moveReview(job);
    if (job.kind === 'restore') {
      const body = compact('Undo stopped'); body.append(element('p', restoredText(job)));
      body.append(button('Close saved operation', async () => { await send('DISMISS', { jobId: job.id }); closePanel(); notice(''); }), button('Details', () => { closePanel(); return recoveryDialog(); }));
      return;
    }
    const removing = job.removed?.length || ['remove', 'remove_batch'].includes(job.intent?.kind), unconfirmed = job.created && !job.targetId;
    const body = compact(unconfirmed ? 'Check your playlists' : removing ? 'Review removal' : 'Check saved videos'); body.append(element('p', removing ? 'Removal stopped before it could be fully verified. Review the saved links and backup.' : job.created ? createdText(job) : 'The last save needs checking. Originals are kept.'));
    if (job.created && !removing) {
      const link = flyoutLink(unconfirmed ? '/feed/playlists' : `/playlist?list=${encodeURIComponent(job.targetId)}`, 'toast-link panel-link');
      link.textContent = unconfirmed ? 'Open my playlists' : `Open ${job.created.title}`; body.append(link);
    }
    if (!removing && !unconfirmed && ['copy', 'move'].includes(job.kind)) body.append(button('Check again', () => operation('CHECK_OPERATION', { jobId: job.id }), 'text primary'));
    body.append(button(removing ? 'Close saved operation' : 'Keep originals and close', async () => { await send('DISMISS', { jobId: job.id }); closePanel(); notice(''); }), button('Details', () => { closePanel(); return recoveryDialog(); }));
  }
  async function recoveryDialog() {
    const status = await send('STATUS', { detailed: true }), body = dialog('Saved selections & recovery');
    body.append(element('p', 'Your saved videos and playlist backups stay available when you close or reload YouTube.', 'note'));
    const render = (job, current = false) => {
      const card = element('div', '', 'saved'), items = job.items || [], actions = element('div', '', 'saved-actions');
      card.append(element('strong', `${job.kind === 'restore' ? 'Undo delete' : job.kind === 'move' ? 'Move' : job.kind === 'remove' ? 'Removal' : job.kind === 'sort' ? 'Sort' : job.restores ? 'Undo sort' : job.kind === 'reorder' ? 'Reorder' : 'Copy'} · ${plural(items.length, 'video')}`));
      card.append(element('small', `Started ${new Date(job.createdAt || job.savedAt || Date.now()).toLocaleString()}`));
      if (job.created && !job.targetId) card.append(element('small', `New playlist: ${job.created.title} (not confirmed; it may exist)`));
      else if (job.targetId && job.kind !== 'restore') card.append(element('small', `Destination: ${job.targetBefore?.title || job.targetId}`));
      card.append(element('small', current ? job.phase === 'ready_to_remove' ? 'Copies verified. Originals kept.' : status.busy ? 'A step is running.' : job.kind === 'restore' ? restoredText(job) : job.created && !job.removed?.length ? createdText(job) : 'Stopped before completion. Review the saved videos.' : `Saved ${new Date(job.createdAt || job.savedAt || Date.now()).toLocaleString()}`));
      // An unconfirmed new playlist has said all of this already.
      if (job.error && !(current && job.created && !job.targetId)) card.append(element('p', job.error, 'error note'));
      actions.append(button('Copy links', () => copyLinks(items)), button('Save links', () => download('saved-video-links.txt', links(items), 'text/plain')));
      // An undo's own starting point is the playlist as it was before anything was put back.
      const backup = job.kind === 'restore' ? job.targetBefore : job.sourceBefore;
      if (backup) actions.append(button('Download backup', () => download(`playlist-${job.sourceId || backup.playlistId}.json`, JSON.stringify(backup, null, 2))));
      if (job.removalBefore) actions.append(button('Download removal backup', () => download(`playlist-${job.sourceId}-before-removal.json`, JSON.stringify(job.removalBefore, null, 2))));
      if (current && job.phase === 'ready_to_remove') actions.append(button('Review removal', () => moveReview(job)));
      if (current) { const stop = button(job.kind === 'restore' || job.removed?.length || ['remove', 'remove_batch'].includes(job.intent?.kind) ? 'Close saved operation' : 'Keep originals and close operation', async () => { await send('DISMISS'); await recoveryDialog(); }); stop.disabled = status.busy; actions.append(stop); }
      card.append(actions);
      if (current) {
        const details = element('details', '', 'diagnostics'), output = element('textarea');
        output.readOnly = true; output.setAttribute('aria-label', 'Operation diagnostics');
        output.value = JSON.stringify({ version: chrome.runtime.getManifest().version, kind: job.kind, phase: job.phase,
          startedAt: job.createdAt, selectedVideos: items.length, verifiedCopies: job.copied?.length || 0,
          removedOriginals: job.removed?.length || 0, error: job.error,
          pendingBatch: ['add_batch', 'remove_batch', 'reorder_batch'].includes(job.intent?.kind) ? { kind: job.intent.kind, size: job.intent.batchSize } : null,
          reorderedVideos: job.reordered?.length || 0,
          timings: job.timings, stopRequested: job.stopRequested,
          lastCopyCheck: job.verification, finalCopyCheck: job.finalVerification }, null, 2);
        details.append(element('summary', 'Technical details'), output); card.append(details);
      }
      body.append(card);
    };
    if (status.activeJob) render(status.activeJob, true);
    if (status.queue) render(status.queue);
    for (const job of status.history || []) render(job);
    if (!status.activeJob && !status.queue && !status.history?.length) body.append(element('p', 'No saved operations yet.'));
    const foot = footer(body), past = status.history?.length || 0;
    // Backups are the only copy of what an operation changed, so deleting them asks first.
    if (past) foot.prepend(button('Clear history', () => {
      const confirm = dialog('Clear history?');
      confirm.append(element('p', `${past} past ${past === 1 ? 'operation and its backup' : 'operations and their backups'} will be deleted from this browser. Playlists are not changed.`));
      if (status.undoSort) confirm.append(element('p', `The last ${status.undoSort.kind === 'remove' ? 'delete' : 'sort'} can then no longer be undone.`));
      footer(confirm, 'Clear', async () => { await send('CLEAR_HISTORY'); await recoveryDialog(); }, true);
    }));
  }

  const actions = { stop: stopOperation, close: () => toggle(false), all: () => /** @type {Element} */ (root.querySelector('[data-action=all]')).getAttribute('aria-checked') === 'true' ? deselect() : selectAll(), save: saveDialog, delete: () => deleteSelected(), clear: deselect, links: () => copyLinks(), menu: () => showMenu(menu.hidden) };
  root.addEventListener('click', event => { const action = /** @type {HTMLElement | null | undefined} */ (/** @type {Element} */ (event.target).closest?.('[data-action]'))?.dataset.action; if (action) Promise.resolve().then(actions[action]).catch(report); });
  backdrop.addEventListener('click', event => { if (event.target === backdrop) closeDialog(); });
  document.addEventListener('click', event => { if (!event.composedPath().includes(host)) { showMenu(false); closePanel(); } });
  for (const type of ['pointerdown', 'mousedown']) document.addEventListener(type, event => {
    if (!enabled || working) return;
    const row = dragRow(event);
    // The pressed row is the loaded playlist row canReorder asks for; no need to walk them all.
    if (row && selected.has(info(row)?.key) && canReorder([{ row }])) event.stopImmediatePropagation();
  }, true);
  document.addEventListener('dragstart', event => {
    if (!enabled || working || !event.dataTransfer) return;
    const row = dragRow(event);
    if (!row || !selected.has(info(row)?.key) || !canReorder([{ row }])) return;
    const args = reorderArgs([{ row }]); groupDrag = { args, selectedIds: new Set(args.keys), scope }; event.stopImmediatePropagation();
    event.dataTransfer.clearData(); event.dataTransfer.setData('text/plain', `${selected.size} selected playlist videos`); event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setDragImage(row, 24, 24); closePanel(); showMenu(false); notice('');
  }, true);
  for (const type of ['dragenter', 'dragover']) document.addEventListener(type, event => {
    if (!enabled || !groupDrag || working) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (/** @type {DragEvent} */ (event).dataTransfer) /** @type {DataTransfer} */ (/** @type {DragEvent} */ (event).dataTransfer).dropEffect = 'move';
    const target = dragTarget(event); clearDrop();
    if (target) { dropRow = /** @type {Element} */ (target.row); dropRow.classList.add(target.after ? 'yt-multiselect-drop-after' : 'yt-multiselect-drop-before'); }
    scrollSpeed = /** @type {DragEvent} */ (event).clientY < 72 ? -14 : /** @type {DragEvent} */ (event).clientY > innerHeight - 100 ? 14 : 0;
    if (scrollSpeed && scrollFrame === null) scrollFrame = requestAnimationFrame(dragScroll);
  }, true);
  document.addEventListener('drop', event => {
    if (!groupDrag) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const target = dragTarget(event), drag = groupDrag; clearDrag();
    if (!enabled || working || !target || navigationScope() !== drag.scope) return;
    Promise.resolve().then(() => operation('REORDER', { ...drag.args, ...target.placement })).catch(report);
  }, true);
  document.addEventListener('dragend', () => { if (groupDrag) clearDrag(); }, true);
  // From outside this toolbar YouTube cannot tell that a key was typed into a field here, and would
  // take it for a shortcut. Escape and Tab go on: the listener below handles them.
  for (const type of ['keydown', 'keypress', 'keyup']) root.addEventListener(type, event => {
    if (event.target instanceof Element && event.target.matches('input:not([type=checkbox]),textarea,select') && !['Escape', 'Tab'].includes(/** @type {KeyboardEvent} */ (event).key)) event.stopPropagation();
  });
  document.addEventListener('keydown', event => {
    if (groupDrag && event.key === 'Escape') { clearDrag(); return; }
    if (!panel.hidden && event.key === 'Escape') { event.preventDefault(); closePanel(); /** @type {HTMLElement} */ (root.querySelector('[data-action="menu"]')).focus(); return; }
    if (!backdrop.hidden) {
      if (event.key === 'Escape') { event.preventDefault(); closeDialog(); return; }
      if (event.key === 'Tab') { const nodes = [.../** @type {NodeListOf<HTMLElement>} */ (backdrop.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea,summary,iframe'))].filter(node => node.getClientRects().length); if (!nodes.length) return; const first = nodes[0], last = nodes[nodes.length - 1], active = /** @type {HTMLElement} */ (root.activeElement); if (event.shiftKey && (active === first || !nodes.includes(active))) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && (active === last || !nodes.includes(active))) { event.preventDefault(); first.focus(); } }
      return;
    }
    if (!menu.hidden && ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Escape'].includes(event.key)) {
      event.preventDefault();
      if (event.key === 'Escape') { showMenu(false); /** @type {HTMLElement} */ (root.querySelector('[data-action="menu"]')).focus(); return; }
      const nodes = menuButtons(), at = nodes.indexOf(/** @type {HTMLButtonElement} */ (root.activeElement));
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length - 1 : (at + (event.key === 'ArrowUp' ? -1 : 1) + nodes.length) % nodes.length;
      nodes[next]?.focus(); return;
    }
    // Typing fields keep their own shortcuts. A row's own checkbox is not one of them.
    if (!enabled || working || event.composedPath().some(node => node instanceof Element && (node.matches('input:not(.yt-multiselect-checkbox),textarea,select') || /** @type {HTMLElement} */ (node).isContentEditable))) return;
    if (event.key === 'Escape') { showMenu(false); return; }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    // Text highlighted on the page is the user's to copy; the browser handles it.
    if (event.key.toLowerCase() === 'c' && !event.shiftKey && String(getSelection() || '').trim()) return;
    const key = event.key.toLowerCase(), handler = key === 'c' && event.shiftKey && selected.size ? () => queueSelection('copy') : key === 'c' && selected.size ? () => copyLinks() : key === 'x' && exactSelection() && snapshot.editable ? cutDialog : key === 'v' && playlistId() ? pasteDialog : key === 'a' ? selectAll : null;
    // An open menu would cover the notice that reports what the shortcut did.
    if (handler) { event.preventDefault(); if (!menu.hidden) { showMenu(false); /** @type {HTMLElement} */ (root.querySelector('[data-action="menu"]')).focus(); } Promise.resolve().then(handler).catch(report); }
  });
  const pageObserver = new MutationObserver(mutations => {
    if (mutations.every(mutation => mutation.target === host || mutation.target === toggleButton || /** @type {Element} */ (mutation.target).closest?.('#yt-multiselect-toggle,#yt-watch-later-controls') || [...mutation.addedNodes, ...mutation.removedNodes].every(node => node.nodeType !== 1 || /** @type {Element} */ (node).classList?.contains('yt-multiselect-checkbox')))) return;
    if (!enabled && !mutations.some(mutation => /** @type {Element} */ (mutation.target).closest?.(SELECTORS.chrome) || [...mutation.addedNodes, ...mutation.removedNodes].some(node => node.nodeType === 1 && (node === host || /** @type {Element} */ (node).matches(SELECTORS.chrome) || /** @type {Element} */ (node).querySelector(SELECTORS.chrome))))) return;
    // Coalesce into one pending scan without postponing it through continuous renders.
    if (!timer) timer = setTimeout(() => { timer = null; scan(); }, enabled ? 120 : 0);
  });
  // Watch YouTube's page area and header/guide rails instead of the whole body.
  // Falls back to the body until those containers exist, then re-targets.
  let observing = /** @type {Element[] | null} */ (null);
  function observeTargets() {
    let found = [...new Set([...document.querySelectorAll(`${SELECTORS.pageManager},${SELECTORS.masthead},${SELECTORS.miniGuide},${SELECTORS.guideDrawer}`)])];
    // Without the page container (unknown layout) watch the whole body rather than miss rows.
    if (!found.some(node => node.matches(SELECTORS.pageManager))) found = [];
    // While multiselect is off only the header/guide rails matter (toggle and shortcuts), so skip
    // the busy page area. Keep it if no rail exists yet; yt-navigate-finish re-targets later.
    else if (!enabled) { const rails = found.filter(node => !node.matches(SELECTORS.pageManager)); if (rails.length) found = rails; }
    if (observing && found.length === observing.length && found.every((node, index) => node === /** @type {Element[]} */ (observing)[index])) return;
    pageObserver.disconnect();
    observing = found;
    for (const node of found.length ? found : [document.body || document.documentElement]) pageObserver.observe(node, { childList: true, subtree: true });
  }
  observeTargets();
  // Finishing on the same playlist means YouTube redrew it, as "Show unavailable videos" does.
  document.addEventListener('yt-navigate-finish', () => { const same = scope === navigationScope(); closeFlyout(false); observeTargets(); closeDialog(); scan(); if (same && enabled && snapshot && !working) readPlaylist(true); });
  chrome.runtime.onMessage?.addListener(message => { if (message.type === 'TOGGLE') toggle(!enabled); });
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.wlSyncInProgress) { flyoutCache.delete('watchLater'); watchLaterBusy = Boolean(changes.wlSyncInProgress.newValue); updateWatchLaterControls(); }
    if (!changes.activeJob && !changes.queue && !changes.history && !changes.historyCount && !changes.undoSort) return;
    statusRevision++;
    for (const key of ['activeJob', 'queue', 'undoSort']) if (changes[key]) operationStatus[key] = changes[key].newValue || null;
    if (changes.historyCount) operationStatus.historyCount = /** @type {number | undefined} */ (changes.historyCount.newValue);
    else if (changes.history) operationStatus.historyCount = /** @type {any[] | undefined} */ (changes.history.newValue)?.length || 0;
    update(); headlessProgress();
  });
  scan();
  send('WL_SYNC_STATUS').then(status => { watchLaterBusy = Boolean(status.running); updateWatchLaterControls(); }).catch(() => {});
  // First run: say where the toolbar icon is, once.
  (async () => {
    try {
      if (!chrome.storage?.local?.get) return;
      const stored = await chrome.storage.local.get('toolbarHintSeen');
      if (stored.toolbarHintSeen) return;
      await chrome.storage.local.set({ toolbarHintSeen: true });
      notice('To select videos, click this extension\'s toolbar icon (puzzle-piece menu, then pin it) or the select button in YouTube\'s header.', 'Got it', () => notice(''));
    } catch {}
  })();
})();
