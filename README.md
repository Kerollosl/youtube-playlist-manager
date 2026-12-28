# Multiselect Tools for Playlists

A Chrome extension that works inside YouTube. Select many videos at once, then save, move, sort or delete them, and sync new uploads from chosen playlists to Watch Later.

Unofficial: not affiliated with YouTube or Google. Version history is in [CHANGELOG.md](CHANGELOG.md).

## Install

1. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `youtube-playlist-manager` folder containing `manifest.json`.
3. Disable the original Multiselect for YouTube extension, if you have it, to avoid duplicate controls.
4. Refresh YouTube.

No build step, API key or separate application is required. After updating the files, reload the extension in `chrome://extensions` and refresh YouTube.

## Where everything is

| Place | What it holds |
|---|---|
| YouTube’s header | **Sync** and its settings, **Quick Sort** (on playlist pages), and the **Select** button |
| Selection bar, bottom center | Close, select all, count and total length, **Save**, **Delete**, **Copy links**, **More** |
| **More** menu | Move, sort, undo, YT Summary, NotebookLM, select duplicates or unavailable videos, invert |
| Left rail | Labelled **History**, **Playlists** and **Watch later** shortcuts, the last two with hover previews |
| Toolbar popup | **Select videos** (or **Open YouTube** when you are elsewhere) and **Sync to Watch Later** |

Everything follows YouTube’s light or dark theme. In narrow windows the bar, menu and panels use the full width, and Copy links moves into the More menu.

## Select videos

1. Click **Select** in YouTube’s header, or **Select videos** in the toolbar popup. Below 1400px the header button shows only its icon.
2. Click anywhere on a video card. Selected videos get a blue tint and a tick. Shift-click selects every video in between.
3. Use the checkbox in the bar to select or deselect all.

The bar shows its action buttons once something is selected. A completed action clears the selection; a failed or canceled one keeps it. Closing selection mode clears it too.

| Shortcut | Action |
|---|---|
| Ctrl/Cmd+A | Select all |
| Ctrl/Cmd+C | Copy the selected links, unless text is highlighted on the page |
| Ctrl/Cmd+X | Set the selection aside to move it later |
| Ctrl/Cmd+Shift+C | Set the selection aside to copy it later |
| Ctrl/Cmd+V | Choose where the videos you set aside go |
| Tab, Space | Reach a video and select it |
| Escape | Close the open menu, panel or dialog |

**More** can also select for you: **Select duplicates** (every repeat; the first copy stays unselected), **Select unavailable videos**, and **Invert selection**. The first two appear only when a playlist has any. A delete made straight from either pick is checked again first, and refused if it would remove a video’s last copy or a video that is available again.

To include deleted and private videos in your actions, switch on **Show unavailable videos** in YouTube’s own playlist menu.

## Save, move and delete

- **Save** copies the selection to another playlist. Choose one from the list, paste a playlist link, or use **New playlist…**, which creates a private playlist. If you can edit the current playlist, it then asks whether to remove the videos from it.
- **More → Move to another playlist…** copies the videos first and offers to remove the originals once the copies are verified. Nothing is removed until you confirm.
- **Delete** asks first and saves a backup of the playlist.
- **Undo last delete**, in the notice or the More menu, adds the videos back and restores their places. It cannot restore unavailable videos, extra copies of a video, or the original date added.

Unavailable videos are left out of a new playlist. If YouTube does not confirm a new playlist, the extension asks you to look for it and does not create it again.

Set videos aside with Ctrl/Cmd+X or Ctrl/Cmd+Shift+C to pick the destination later. They are stored in this Chrome profile, so they survive navigation and reloads, and **Save** uses them when nothing else is selected.

## Sort and reorder

- **Quick Sort** in the header sorts the whole playlist by duration, longest first, in one click.
- **More → Sort playlist…** sorts by duration, title or channel, reverses the current order, or shuffles.
- **More → Sort selected videos…** sorts only the selection. Neighboring videos are sorted where they are; scattered ones move to the top.
- **More → Move in this playlist…** moves the selection to the top, to the bottom, or before a video number. You can also drag any selected video; the blue line shows where the group will land.
- **Undo last sort**, in the notice or the More menu, restores the earlier order if no videos were added or removed since.

These need a complete playlist that you can edit and that YouTube allows to be reordered. With selection mode off, YouTube’s own drag and drop works as usual.

## Sync to Watch Later

Adds new uploads from playlists you choose to Watch Later. It runs only when you press **Sync**.

1. Open the settings beside **Sync** in YouTube’s header, or **Playlists** in the toolbar popup.
2. Press **Load my playlists** while signed in to YouTube, or paste a playlist link. Tick the playlists to sync; chosen ones are listed first.
3. Press **Sync** in the header, or **Sync now** in the panel or popup.

A sync reads each playlist’s public feed, skips videos already in Watch Later or added before, adds the rest oldest first, and checks Watch Later afterwards. If a playlist cannot be read, the others continue and it is picked up from the same point next time. **Activity** shows what happened.

**Advanced** holds the date to sync from, **Export list** and **Import list** to back up your choices, and **Forget added history** if a sync gets out of step with Watch Later.

## Summaries and links

- **Copy links** copies one plain YouTube link per line.
- **More → NotebookLM** opens NotebookLM, creates a notebook and adds the links, 50 per notebook. Stay on that tab until the links appear; you need to be signed in. NotebookLM only imports public videos with a transcript.
- **More → YT Summary** copies `/YT` followed by the selected links. Press **Option+Space** (your configured Gemini shortcut), paste, and send. If pasting does not activate the skill, choose **YT** from Gemini’s `/` menu first. On a playlist you can edit, a panel also offers to delete those videos or keep them.

YT Summary uses your existing Gemini skill; it does not create one. Chrome provides no public extension API to open its built-in Gemini chat and submit a custom skill. Opening Gemini and sending remain manual. If clipboard access fails, the extension displays a selectable prompt for manual copying. No Gemini permissions or API key are needed.

## Left rail

**History**, **Playlists** and **Watch later** sit in the compact left rail, even with selection mode off. Hover **Watch later** to preview its first 20 videos, or **Playlists** to see your library with video counts. Ctrl/Cmd-click opens an entry in a new tab. With the keyboard, focus the entry and press Right Arrow; Escape or Left Arrow closes the preview.

## Safety, recovery and limits

Each batch is journaled before the request, sent once, and checked with read-only retries. An unknown result is never replayed. If a batch cannot be verified, an account changes, storage fails, or YouTube returns incomplete data, the operation stops. Pending operations never replay automatically. The recovery dialog provides the saved links, downloadable snapshots, operation time, and verification details. **Keep originals and close operation** archives a stopped job so a new operation can start; it does not remove playlist videos. A partial copy can leave some extra videos in the destination; it must not trigger source deletion.

**Stop** appears while a batch runs and takes effect once the current batch is verified. When an operation needs attention, press **Review** in its notice or in the selection bar, where it takes Save’s place.

Checkpoints and the last 10 operation backups stay in local extension storage. Backups together are kept under about 4 MB, so very long playlists may keep fewer; the oldest go first. **Clear history** in the review dialog removes them all. Download important backups to keep them outside Chrome, because uninstalling the extension or clearing its storage removes them.

Backups preserve video links and the original playlist contents. Restoring videos from links does not restore unavailable videos or the original occurrence IDs, and may require reordering. There is no automatic undo that claims to recover everything. **Undo last sort** restores order only, for the most recent sort, and only while the playlist still holds the same videos. **Undo last delete** works only for the most recent operation, and only while the playlist is exactly as the delete left it. A delete you stopped between batches can be undone after you close it in the review; one that ended without YouTube’s last answer being confirmed cannot, because what is gone is not certain. If an undo stops midway, the review says whether it was still adding videos or already restoring their places. An undo that you stop before YouTube has added anything leaves the delete undoable. Clearing the history also deletes the backup an undo needs.

YouTube's web playlist interfaces are undocumented and can change. Watch Later is unavailable through the supported YouTube Data API. This extension deliberately disables changes if it cannot identify exact playlist occurrences or complete a scan. Link copying works from loaded rows even when playlist editing is unavailable.

If a playlist cannot be read, open the error’s **Details → Check playlist reader** and choose the source or destination. This read-only check shows completeness, video count, and a small structural report without cookies, authorization headers, or raw video data.

## Privacy

The extension runs on `https://www.youtube.com/`, and on `https://notebook.google.com/` only when you choose NotebookLM. It stores selections, backups and sync choices locally and sends playlist operations directly to YouTube. It does not request cookie access through Chrome, send telemetry, or send anything to NotebookLM unless you choose that action. Authorization stays inside the YouTube page.

## Development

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

### Performance notes

Inactive selection no longer enumerates video cards or renders the hidden toolbar. Sidebar/header changes schedule an immediate coalesced scan; feed rerenders are ignored while selection is off. Active scans reuse their row list for toolbar/menu updates, and unrelated pointer events skip drag eligibility scans. Saving an unindexed selection avoids a redundant playlist-picker request for account identity. Direct saves with a selected-video probe load fresh source and destination snapshots concurrently, while retaining account checks, exact occurrences, journaling, and verification. YouTube response time and verification retries can still dominate large playlist operations.
