# YouTube Multiselect

A custom Chrome extension that works directly inside YouTube. Selection controls float at the bottom center, using YouTube’s colors and typography. Save and Copy links are one click away.

## Features

### Version 1.10.0

- **NotebookLM**: **More → NotebookLM** opens NotebookLM, creates a notebook and adds the selected links, 50 per notebook. It runs on `https://notebook.google.com/` only when you choose it.
- The History, Playlists and Watch later rail shortcuts match YouTube’s compact rail and keep their labels; the search box no longer overlaps the Sync and settings buttons in narrow windows.

Since that release, in the same version:

- **Simpler interface**: the popup and the Watch Later panel show one row for selecting and one for syncing, with playlists, advanced settings and activity folded away. Off YouTube, the popup’s button opens it. **Delete** sits in the selection bar beside Save, and the bar shows its buttons once something is selected. The More menu lists only what can be done now; **Move to another playlist…** opens the picker directly and replaces the two-step Copy and Cut entries (their shortcuts, Ctrl/Cmd+Shift+C and Ctrl/Cmd+X, still work). A stopped operation turns Save into **Review**. The settings button sits beside Sync, which it configures. In the sync panel, chosen playlists come first. Selected videos carry a tick. Sort orders read **Longest first** or **A to Z**, and names start from A.
- **Narrow windows**: the selection bar, menu and panels use the full width, Save keeps its label down to 341px, and Copy links moves into the More menu.
- **Undo last sort**: after a sort, **Undo** in the notice or **More → Undo last sort…** puts the videos back in the order they had before. It restores order only, runs as an ordinary verified operation, and refuses if videos were added or removed since. Any later operation on any playlist withdraws the offer.
- **Undo last delete**: after a delete, **Undo** in the notice or **More → Undo last delete…** adds the videos back and then restores their places. The dialog first says how many can come back. Not restorable: videos that are unavailable, extra copies (each video comes back once, and not at all if the playlist still has it) and the original date added. Where YouTube forbids reordering, the videos stay where YouTube puts newly added ones. It refuses if the playlist changed since the delete, never removes anything, and cannot itself be undone. It covers deletes only, not the removal at the end of a move.
- **New playlist…** in the Save dialog asks for a name, creates a private playlist and saves the videos into it with the usual checks, including the one before originals are removed. Unavailable videos are left out and stay where they are. If YouTube does not confirm the new playlist, the extension stops, asks you to look for it, and does not create it again.
- **Sort playlist** adds **Current order, reversed** and **Random (shuffle)**. Both need the usual confirmation. Quick Sort stays longest first.
- **Select** in the menu: **Select duplicates** (every repeat of a video; the first copy stays unselected), **Select unavailable videos**, and **Invert selection**. Each only selects; nothing changes until you choose an action. A delete made straight from the duplicates or unavailable pick is checked again against the playlist as it is at that moment: it is refused if it would remove a video’s last copy, or a video that is available again. These picks, and Invert, ask for a refresh when the page is older than the playlist.
- **Show unavailable videos**: switch it on in YouTube’s playlist menu and every action, Sort, Move, Delete and Save included, covers those videos too. Switch it off and they are left alone. YouTube may still refuse to add one of them to another playlist, which stops a copy or move for review.
- **Quick Sort and the first read show progress**: “Reading playlist…”, then moves counted as they are verified, with **Stop**. Stop takes effect between batches; changes already made are kept and reported.
- **History** keeps the last 10 operations and at most about 4 MB of backups, dropping the oldest first. **Clear history** in the history dialog removes them all after a confirmation; an operation that is running or waiting for review keeps its backups.
- Closing the save-then-remove prompt any way (Escape, a click elsewhere, navigating) keeps the videos and frees the next operation, as **Keep here** does.
- Ctrl/Cmd+C leaves highlighted page text to the browser instead of copying the selected links. Select all works on playlists that contain an entry without a usable video ID. Counts read correctly for one item.
- A failed playlist page is retried in place rather than discarding the whole read, and each rate-limited attempt gets its own time limit.
- Long playlists: one press walks the rows once instead of up to four times.
- **Watch Later sync** reads all of Watch Later, not only its first 100 videos, so videos further down are neither added again nor reported as missing. An empty Watch Later is recognised whatever language YouTube is in. A playlist whose feed cannot be read (deleted or private, for example) no longer holds back the others: it keeps its own place and is picked up from there when it answers again. When the sync has to open YouTube in a background tab and that tab does not finish loading within 25 seconds, the sync ends with a message instead of staying “in progress”. A feed address that answers with something other than a feed counts as unread. Each add waits at most 25 seconds; one that gets no answer is not sent again in that sync, and the read of Watch Later that follows decides whether it counts as added.
- Flyout rows are announced as links, **Cancel** in the sort, move and delete panels returns focus to the menu button, and notices use the available width on narrow screens.

### Version 1.9.0

- **Rail flyouts**: hover **Watch later** or **Playlists** in the left rail (YouTube's entry or ours) to preview the list in a panel styled like YouTube's own menus. Watch later shows its first 20 videos with thumbnails and duration badges; click one to play it inside Watch later. Playlists lists your library with video counts; click one to open its playlist page. **Show all** and the panel title open the full page. Cmd/Ctrl-click opens a new tab. Keyboard: focus the rail entry and press Right Arrow; Escape or Left Arrow closes.
- Works alongside YouTube's own **You** hover menu: hovering another rail entry closes ours at once, and YouTube's menu is hidden while ours is open.
- Nothing loads until a hover lasts 200ms. Listeners sit on the rail only. Each preview is one first-page request, cached for 60 seconds (Watch later's cache clears after a sync), and its rows are reused on re-hover.
- Every left-rail icon and label turns YouTube blue on hover.
- **Save then remove**: saving selected videos from a playlist you can edit asks, once the copies are verified, whether to also remove them from the current playlist. **Keep here** (or closing the prompt) leaves them; **Remove from …** runs the same verified removal as Move.

### Version 1.7.0

- A refreshed checklist icon replaces the old artwork. In YouTube’s header, **Sync** and an adjacent **settings** button share a control immediately to the left of Multiselect. Both work with selection mode off. On narrow screens, Sync keeps its icon and accessible label.
- **Sync** immediately uses the saved playlists. **Settings** opens a small panel inside the current YouTube tab; it does not open a separate browser window. The extension popup also offers **Sync now**, with configuration behind **Playlists** after the first setup.
- The toolbar icon now opens a popup with **Toggle multiselect on this tab** (the old one-click toolbar toggle; the header select button on YouTube still works) and **Sync to Watch Later**, merged in from the former standalone youtube-watch-later-sync extension (now retired).
- **Sync to Watch Later** lists the playlists you saved to your YouTube library (Library > Playlists, all continuation pages) plus your own. Press **Load my playlists** (needs a signed-in YouTube; a background tab opens if none is open), tick playlists, filter, All/None act on the filtered rows. **Add by URL or ID** remains as a fallback. The ticked list is stored in `chrome.storage.local` under `watchLaterSources`.
- **Sync now** is manual only: it reads each playlist's public RSS feed, skips videos already in Watch Later or already recorded, adds new ones oldest first, verifies Watch Later afterwards, and leaves the last-sync time unchanged when anything fails so it retries. A different signed-in account resets the added-videos record. HTTP 429 is retried with backoff by the shared InnerTube helper.
- **Export list / Import list** save and merge the playlists as a JSON file so reinstalling never loses them. Sync state uses separate `wl*` storage keys.
- No new permissions. Only the embedded panel’s HTML entry point is web-accessible, restricted to YouTube. `npm test` covers the picker, sync decisions, popup state, embedded message authorization, account changes, and failed verification. `python tests/browser_fixture.py` includes Chromium rendering checks; these and live YouTube still need verification when browser access is available.


- **History, Playlists, and Watch Later shortcuts** above You in the compact left sidebar, available even with selection mode off. Shortcuts reuse mounted native navigation entries for in-page transitions; ordinary links remain available as a fallback.
- Toggle selection mode, then click anywhere on a video card to select or deselect it. Selected cards use a subtle blue tint and a tick in the corner. The tick lets clicks through, so YouTube’s buttons stay usable; keyboard and screen-reader selection remain available.
- Use the toolbar’s checkbox to select all, show a partial selection, or deselect all.
- Closing selection mode clears the selected videos and Shift-click anchor. Reopening starts with nothing selected.
- Successful actions clear the selection, including Copy links, YT Summary, Save, Move, Sort, and Delete. Canceling a dialog or a failed action keeps the selection available for retry.
- **Copy selected links** as plain text: one clean YouTube URL per line, ready to paste into NotebookLM.
- Copy selections into a durable local queue; Cut stages a move without removing originals.
- Paste to another playlist using YouTube's signed-in session.
- Verify destination copies before offering a separate confirmation to remove originals.
- A compact upward-opening menu provides Move to another playlist, Move in this playlist, Sort, YT Summary, NotebookLM, and Invert selection. With nothing selected it lists only what applies to the whole playlist. Select all/deselect all, Save, Delete, and Copy links stay in the main toolbar. Saved operations and Performance are hidden from the menu.
- Save, move, delete, and sort with up to 50 actions per verified mutation batch.
- Move selections to the top or bottom of their current playlist, drag them between videos, or choose a video number to place them before. Selected videos keep their existing playlist order.
- Sort selected videos by duration, title, or channel. The default is duration descending (longest first). Consecutive selections sort within their current positions; scattered selections sort to the top while other videos keep their order. With no selection, Sort orders the whole playlist.
- Use YouTube's light/dark colors. All controls and dialogs stay on the YouTube page.

## Install

1. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked**.
3. Select the `youtube-playlist-manager` folder containing `manifest.json`.
4. Disable the original Multiselect for YouTube extension to avoid duplicate controls.
5. Refresh YouTube. Click the multiselect icon beside YouTube's header buttons, or click this extension's toolbar icon.

No build step, API key, or separate application is required.

## Copy links for NotebookLM

Turn multiselect on, click the video cards, and click **Copy links** in the action bar. Paste the result into NotebookLM's website source input.

```text
https://www.youtube.com/watch?v=abcdefghijk
https://www.youtube.com/watch?v=lmnopqrstuv
```

## YT Summary in Gemini

Select one or more videos, then choose **More → YT Summary**. This copies `/YT` followed by the selected video links, one per line. On a playlist you can edit, a panel then offers to delete those videos (**Delete**, with the usual backup and verification) or **Keep** them. Press **Option+Space** (your configured Gemini shortcut), paste into Gemini, and send. If pasting does not activate the skill, choose **YT** from Gemini’s `/` skill menu before sending. The extension uses your existing skill; it does not create one.

Chrome provides no public extension API to open its built-in Gemini chat and submit a custom skill. Opening Gemini and sending remain manual. If clipboard access fails, the extension displays a selectable prompt for manual copying. No Gemini permissions or API key are needed.

## NotebookLM

Select videos, then choose **More → NotebookLM**. The extension opens NotebookLM, creates a notebook and adds the links, 50 per notebook. Stay on that tab until the links appear; you need to be signed in to NotebookLM. For Watch later, open it, select all and choose NotebookLM. NotebookLM only imports public videos with a transcript.

## Move videos

1. Select source videos and choose **More → Move to another playlist…**, then pick the destination. The originals stay in place.
2. To pick the destination later instead, press Ctrl/Cmd+X. The selection is stored in this Chrome profile, and **Save** uses it, including after navigation or a reload.
3. The extension adds copies and checks YouTube's returned playlist contents.
4. Only after the copies are verified does it offer to remove the exact original playlist entries. Review that list and confirm.

Each batch is journaled before the request, sent once, and checked with read-only retries. An unknown result is never replayed. If a batch cannot be verified, an account changes, storage fails, or YouTube returns incomplete data, the operation stops. Pending operations never replay automatically. The recovery dialog provides the saved links, downloadable snapshots, operation time, and verification details. **Keep originals and close operation** archives a stopped job so a new operation can start; it does not remove playlist videos. A partial copy can leave some extra videos in the destination; it must not trigger source deletion.

## Recovery and limits

Operation checkpoints and the last 10 operation backups stay in local extension storage. Backups together are kept under about 4 MB, so on very long playlists fewer than 10 may remain; the oldest go first. **Clear history** removes them all. Download important backups to keep them outside Chrome. Uninstalling the extension or clearing its storage removes those local records.

When an operation needs attention, use **Review** in its notice or click the toolbar’s **Review** button, which takes Save’s place. Routine recovery/history and performance entries are hidden from the action menu.

Backups preserve video links and the original playlist contents. Restoring videos from links does not restore unavailable videos or the original occurrence IDs, and may require reordering. There is no automatic undo that claims to recover everything. **Undo last sort** restores order only, for the most recent sort, and only while the playlist still holds the same videos. **Undo last delete** works only for the most recent operation, and only while the playlist is exactly as the delete left it. A delete you stopped between batches can be undone after you close it in the review; one that ended without YouTube’s last answer being confirmed cannot, because what is gone is not certain. If an undo stops midway, the review says whether it was still adding videos or already restoring their places. An undo that you stop before YouTube has added anything leaves the delete undoable. Clearing the history also deletes the backup an undo needs.

YouTube's web playlist interfaces are undocumented and can change. Watch Later is unavailable through the supported YouTube Data API. This extension deliberately disables changes if it cannot identify exact playlist occurrences or complete a scan. Link copying works from loaded rows even when playlist editing is unavailable.

If a playlist cannot be read, open the error’s **Details → Check playlist reader** and choose the source or destination. This read-only check shows completeness, video count, and a small structural report without cookies, authorization headers, or raw video data. After updating the source files, reload the custom extension in `chrome://extensions` and refresh YouTube.

## Privacy

The extension runs on `https://www.youtube.com/`, and on `https://notebook.google.com/` only when you choose NotebookLM. It stores selections and backups locally and sends playlist operations directly to YouTube. It does not request cookie access through Chrome, send telemetry, or send anything to NotebookLM unless you choose that action. Authorization stays inside the YouTube page.

## Reorder the current playlist

Enable selection and choose videos, then open **More → Move in this playlist…** for **Move to top**, **Move to bottom**, and a numbered placement option. You can also drag any selected video above or below an unselected video; the blue insertion line shows where the entire group will land. Drag near the viewport edges to scroll. These controls require a complete, editable playlist that YouTube allows to be reordered.

Reordering uses exact playlist occurrences, journals each batch, and verifies the complete resulting order. It never removes videos or retries an uncertain move request. Switching selection off removes injected row controls and restores native draggable attributes, so YouTube's ordinary single-video moves remain available.

## Development and validation

Inactive selection no longer enumerates video cards or renders the hidden toolbar. Sidebar/header changes schedule an immediate coalesced scan; feed rerenders are ignored while selection is off. Active scans reuse their row list for toolbar/menu updates, and unrelated pointer events skip drag eligibility scans. Saving an unindexed selection avoids a redundant playlist-picker request for account identity. Direct saves with a selected-video probe load fresh source and destination snapshots concurrently, while retaining account checks, exact occurrences, journaling, and verification. YouTube response time and verification retries can still dominate large playlist operations.

Node.js 22 or later. No third-party runtime dependencies.

```sh
npm test
npm run validate
npm run benchmark
npm ci && npm run typecheck          # TypeScript checks the JSDoc types; development only
python tests/browser_fixture.py      # needs Python with Playwright and its Chromium
```

`npm run validate` also checks that `scripts/package.sh` packages exactly the files in `src/`. CI runs all of the above except the benchmark.

Tests cover exact duplicate occurrences, scoped pagination, modern empty playlist identity and ownership, account changes, lost responses, durable Cut/Save behavior, failed copies, storage failure before writes, and top/bottom/custom ordering across multiple batches. Browser fixtures verify full-card selection, the compact action menu, saved Cut selections, themes, narrow layouts, link format, group dragging, and native moves after deactivation; `tools/sidebar-fixture.html` covers the rail shortcuts and their flyouts. Live playlist mutations still require smoke testing after loading the extension, using a disposable playlist.

Sources: [Original interface](https://chromewebstore.google.com/detail/multiselect-for-youtube/gpgbiinpmelaihndlegbgfkmnpofgfei), [Chrome content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts), [Watch Later API limitation](https://developers.google.com/youtube/v3/docs/playlistItems/list), [YouTube.js playlist action reference](https://github.com/LuanRT/YouTube.js/blob/main/src/core/managers/PlaylistManager.ts).

### Version 1.6.1

- Restored a compact bottom-center toolbar. Menus and destination pickers open above it and stay inside narrow screens; notices appear above the toolbar.
- Click video cards to toggle a subtle blue selection tint. Removed visible row checkboxes and restored native playlist indices. Tab and Space still provide keyboard selection with a visible focus outline.
- Fixed selections made before an unindexed playlist finishes loading, including Shift-click range anchors. A successful current-playlist reader check now restores editing controls, while playlists requiring a page refresh remain protected.
- Keep menu buttons stable through unrelated page rerenders so clicks are not lost. Empty selections show guidance, and unavailable editing actions explain their prerequisites.

### Version 1.6.0

- Immutable playlist backups, selected entries, and planned orders are stored once. Checkpoints and the last ten history records hold references and progress; obsolete referenced payloads are removed after history commits. Older inline backups remain readable and migrate on the next checkpoint.
- **Stop** appears while a batch operation is running. The current batch is verified before another starts; completed changes remain saved. A failed verification remains interrupted, with its pending intent intact. Stopped operations require review and never resume automatically.
- Supported native playlist models update after sorting, group placement, or removal without reloading the page. Scroll and surviving selections are preserved. This requires a fully loaded, recognized renderer model and matching account, occurrence IDs, and navigation indices. Count changes additionally require a recognized native header. Unsupported models, newly added rows, and partial lists offer a **Refresh** action and disable stale playlist editing.
- **More → Performance** shows the last twenty local timing records, with loading, edits, verification, verification waiting, checkpoint storage, request spacing, and page-update stages. JSON export includes timing metadata, not video titles, URLs, account identities, or credentials. Overlapping reads can make stage totals exceed wall time.

In the synthetic 1,000-entry checkpoint benchmark, the first payload write is **212,854 bytes** and the following checkpoint is **351 bytes** (99.84% smaller). These are serialized storage payload sizes, not promised live speedups. In-place reconciliation adds a fresh playlist read before touching YouTube’s model; it never sends playlist edits.

Validation includes legacy migration, worker restart, missing payloads, quota failures, history cleanup, stopping before and during batches, interrupted verification, native model rollback, duplicate occurrences, and browser checks for scroll/selection preservation, deletion, refresh fallback, Stop, and the timings panel. Live signed-in playlist changes were not exercised.

### Version 1.5.0

- Replaced the floating bottom toolbar and saturated card highlights with a 52px masthead selection bar, native surfaces, leading checkboxes, and direct Save access.
- Added stable natural sorting by title or channel, plus duration sorting in either direction. Equal values keep their original order; duplicate video occurrences stay distinct.
- Sorting and group reordering keep a longest ordered subsequence and move only the remaining entries. Each batch is journaled and its full order and membership are verified, with no uncertain writes replayed.
- Indexed playlist entries once per snapshot instead of searching the full playlist for every visible row. Progress updates use storage notifications directly; routine status replies exclude immutable backups and history contents. Full recovery downloads remain available.
- Read the source and destination concurrently when finishing a verified move, retaining both account and destination checks before deletion.
- Split page and shadow UI styles into separate files, exposed only the UI stylesheet to YouTube, and retained zero runtime dependencies.

`npm run benchmark` reports a deterministic request budget, not live YouTube timings. For a reverse sort of 100 entries, the normal path now needs **2 mutation batches and 3 logical playlist reads**, versus **99 mutations and 200 logical reads** before. Each logical read can require multiple pagination requests. An unchanged playlist needs one initial read and no writes. Verification retries and YouTube latency can increase actual work.

Browser tests exercise both themes at 1280, 390, 320, and 280px, rerendered selection, keyboard navigation and focus, direct Save, range selection, plain links, navigation cleanup, sorting, late-copy recovery, and progress notifications. A signed-in live playlist was not changed during validation; reload the extension and refresh YouTube to try the release.

### Version 1.4.0

- Added top, bottom, and numbered placement controls for the selected group within its current playlist.
- Added group dragging with insertion markers and edge scrolling, preserving the selection's playlist order.
- Added journaled reorder batches with exact occurrence and order verification.
- Removed inactive row positioning and controls that could interfere with YouTube's native dragging.

### Version 1.3.0

- Replaced per-video full-playlist scans with journaled batches of up to 50 adds or removals.
- Preserved exact occurrence checks, account binding, read-only verification, and no-replay recovery.
- Made queued and stopped operations visible in the selection count and More menu.
- Clarified Copy selection versus Copy video links; `Cmd/Ctrl+C` now copies links.
- Added richer delete and move reviews, first-use guidance, operation progress, and a compact grouped menu.
- Replaced the extension artwork with a clean, legible playlist-selection logo.

### Version 1.2.0

- Compact searchable destination picker; Cut stores the selection immediately.
- Delete selected uses a small count confirmation and saves a source backup.
- A reviewed delete archives an interrupted copy without discarding its saved links; unfinished moves remain protected.
- Incomplete browse results and unchanged post-delete results receive bounded read-only retries. Writes are never replayed automatically.
- Late copy results are reconciled against the exact failed job and exact destination counts.
- Verified deletion refreshes YouTube to show the current playlist.

Validation: 75 automated tests and manifest/syntax validation passed. The browser fixture verified compact delete confirmation and late-copy success reporting. Real playlist deletion was not executed during this validation. Reload the extension and then YouTube to activate this release.
