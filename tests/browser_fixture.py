"""Browser integration with synthetic playlists; never connects to a YouTube account.
Run: python tests/browser_fixture.py (requires playwright + chromium).
"""
import functools, http.server, threading, unittest, tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args): pass

class BrowserFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        handler = functools.partial(QuietHandler, directory=str(Path(__file__).resolve().parents[1]))
        cls.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch()
    @classmethod
    def tearDownClass(cls):
        cls.browser.close(); cls.playwright.stop(); cls.server.shutdown(); cls.server.server_close()
    def open_page(self, width=1280, theme='dark', scenario=''):
        page = self.browser.new_page(viewport={'width': width, 'height': 850})
        self.addCleanup(page.close)
        page.goto(f'http://127.0.0.1:{self.server.server_port}/tools/content-fixture.html?theme={theme}&scenario={scenario}')
        page.wait_for_function('document.querySelector("#yt-multiselect-tools")?.shadowRoot.adoptedStyleSheets.length > 0')
        page.locator('#yt-multiselect-toggle').click()
        page.wait_for_function('document.querySelector("#yt-multiselect-tools").shadowRoot.querySelector(".count").textContent.includes("5")')
        return page
    def test_selection_rerender_and_bottom_toolbar_in_both_themes(self):
        for width in (1280, 390, 320, 280):
            for theme in ('light', 'dark'):
                with self.subTest(width=width, theme=theme):
                    page = self.open_page(width, theme)
                    errors = []; page.on('pageerror', lambda e: errors.append(str(e)))
                    checks = page.locator('.yt-multiselect-checkbox')
                    checks.first.press('Space')
                    self.assertEqual(page.locator('[data-action=all]').get_attribute('aria-checked'), 'mixed')
                    page.locator('#rerender').click()
                    page.wait_for_function('document.querySelector(".yt-multiselect-checkbox")?.checked === true')
                    self.assertTrue(checks.first.is_checked())
                    bar = page.locator('.bar').bounding_box()
                    self.assertLessEqual(bar['width'], width - 16)
                    self.assertAlmostEqual(bar['x'] + bar['width'] / 2, width / 2, delta=1)
                    self.assertAlmostEqual(bar['y'] + bar['height'], 830 if width > 600 else 842, delta=1)
                    if width <= 600: self.assertAlmostEqual(bar['width'], width - 16, delta=1)
                    self.assertEqual(page.locator('#yt-multiselect-spacer').count(), 0)
                    self.assertEqual(checks.first.evaluate('node => getComputedStyle(node).clipPath'), 'inset(50%)')
                    self.assertNotEqual(page.locator('#index').first.evaluate('node => getComputedStyle(node).visibility'), 'hidden')
                    for button in page.locator('.bar > button,.toolbar-actions button').all():
                        if button.is_visible():
                            bounds = button.bounding_box()
                            self.assertGreaterEqual(bounds['x'], 0)
                            self.assertLessEqual(bounds['x'] + bounds['width'], width)
                    page.locator('[data-action=save]').click()
                    self.assertTrue(page.get_by_placeholder('Find a playlist').is_visible())
                    panel = page.locator('.panel').bounding_box()
                    self.assertLessEqual(panel['y'] + panel['height'], bar['y'])
                    self.assertGreaterEqual(panel['y'], 0)
                    self.assertGreaterEqual(panel['x'], 0)
                    self.assertLessEqual(panel['x'] + panel['width'], width)
                    page.keyboard.press('Escape')
                    page.locator('[data-action=menu]').click()
                    menu = page.locator('.menu').bounding_box()
                    self.assertLessEqual(menu['y'] + menu['height'], bar['y'])
                    self.assertGreaterEqual(menu['y'], 0)
                    self.assertGreaterEqual(menu['x'], 0)
                    self.assertLessEqual(menu['x'] + menu['width'], width)
                    self.assertTrue(page.get_by_role('menuitem', name='Move to another playlist', exact=False).is_visible())
                    self.assertEqual(page.get_by_role('menuitem', name='Copy links', exact=False).count(), 1 if width <= 600 else 0)
                    self.assertEqual(page.locator('.bar [data-action=links]').is_visible(), width > 600)
                    self.assertTrue(page.locator('[data-action=delete]').is_visible())
                    for removed in ('Select all', 'Deselect all', 'Copy video links', 'Save to playlist', 'Saved operations', 'Performance'):
                        self.assertEqual(page.get_by_role('menuitem', name=removed, exact=False).count(), 0)
                    self.assertFalse(errors, errors)
                    page.close()
    def test_selected_duration_updates(self):
        page = self.open_page()
        checks = page.locator('.yt-multiselect-checkbox')
        self.assertTrue(page.locator('.duration').is_hidden())
        checks.nth(0).press('Space')
        expect(page.locator('.duration')).to_have_text('1:30')
        checks.nth(1).press('Space')
        expect(page.locator('.duration')).to_have_text('3:30')
        checks.nth(0).press('Space')
        expect(page.locator('.duration')).to_have_text('2:00')
        page.locator('[data-action=all]').click()
        expect(page.locator('.duration')).to_have_text('12:30')
        page.locator('[data-action=all]').click()
        self.assertTrue(page.locator('.duration').is_hidden())
        page.locator('[data-action=close]').click()
        page.evaluate('fixtureItems[0].durationSeconds = null')
        page.locator('#yt-multiselect-toggle').click()
        page.wait_for_function('document.querySelector("#yt-multiselect-tools").shadowRoot.querySelector(".count").textContent.includes("5")')
        checks.nth(0).press('Space')
        expect(page.locator('.duration')).to_have_text('Duration unknown')
        checks.nth(1).press('Space')
        expect(page.locator('.duration')).to_have_text('2:00 + unknown')
    def test_yt_summary_copies_single_or_multiple_selected_links(self):
        page = self.open_page()
        page.locator('[data-action=menu]').click()
        # Actions that need a selection are left out until there is one.
        page.get_by_role('menuitem', name='Sort playlist', exact=False).wait_for()
        for absent in ('YT Summary', 'NotebookLM', 'Move to another playlist', 'Move in this playlist'):
            self.assertEqual(page.get_by_role('menuitem', name=absent, exact=False).count(), 0)
        for action in ('save', 'delete', 'links'):
            self.assertTrue(page.locator(f'[data-action={action}]').is_hidden())
        expect(page.locator('.hint')).to_be_visible()
        page.keyboard.press('Escape')
        for count in (1, 3):
            for index in range(count):
                page.locator('.yt-multiselect-checkbox').nth(index).press('Space')
            page.locator('[data-action=menu]').click()
            page.get_by_role('menuitem', name='YT Summary', exact=False).click()
            ids = ['abcdefghijk', 'lmnopqrstuv', '12345678901'][:count]
            expect(page.locator('#results')).to_have_text('/YT\n' + '\n'.join(f'https://www.youtube.com/watch?v={id}' for id in ids))
            expect(page.locator('.panel')).to_contain_text('⌥Space')
            expect(page.locator('.panel').get_by_role('button', name=f'Delete {count}', exact=True)).to_be_visible()
            self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), count)
            page.locator('.panel').get_by_role('button', name='Keep', exact=True).click()
            expect(page.locator('.yt-multiselect-checkbox:checked')).to_have_count(0)
        self.assertEqual(page.locator('ytd-playlist-video-renderer').count(), 5)
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='YT Summary', exact=False).click()
        page.get_by_role('button', name='Delete 1', exact=True).click()
        page.wait_for_function('document.querySelectorAll("ytd-playlist-video-renderer").length === 4')
    def test_master_selection_shift_range_and_plain_links(self):
        page = self.open_page()
        checks = page.locator('.yt-multiselect-checkbox')
        checks.first.press('Space')
        page.locator('ytd-playlist-video-renderer').nth(2).click(modifiers=['Shift'])
        self.assertEqual(checks.evaluate_all('(nodes) => nodes.filter(node => node.checked).length'), 3)
        page.locator('[data-action=links]').click()
        self.assertEqual(page.locator('#results').text_content(), '\n'.join(f'https://www.youtube.com/watch?v={id}' for id in ['abcdefghijk', 'lmnopqrstuv', '12345678901']))
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 0)
        page.locator('[data-action=all]').click()
        self.assertEqual(page.locator('[data-action=all]').get_attribute('aria-checked'), 'true')
        page.locator('[data-action=all]').click()
        self.assertEqual(checks.evaluate_all('(nodes) => nodes.filter(node => node.checked).length'), 0)
        self.assertTrue(page.locator('[data-action=save]').is_disabled())
    def test_copy_shortcut_leaves_highlighted_page_text_to_the_browser(self):
        page = self.open_page()
        page.locator('ytd-playlist-video-renderer').first.click()
        page.evaluate('''() => {
            window.nativeCopies = 0; document.addEventListener('copy', () => window.nativeCopies++);
            const range = document.createRange(); range.selectNodeContents(document.querySelector('.summary h1'));
            getSelection().removeAllRanges(); getSelection().addRange(range);
        }''')
        self.assertEqual(page.evaluate('getSelection().toString()'), 'Watch later')
        page.keyboard.press('Control+c')
        page.wait_for_function('window.nativeCopies === 1', timeout=3000)
        # The highlighted text was copied by the browser: no links replaced it and the videos stay selected.
        self.assertEqual(page.locator('#results').text_content(), 'No links copied yet.')
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 1)
        # A range click is a video selection, never a leftover text selection that takes the shortcut over.
        page.locator('ytd-playlist-video-renderer').nth(2).click(modifiers=['Shift'])
        self.assertEqual(page.evaluate('getSelection().toString()'), '')
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 3)
        page.keyboard.press('Control+c')
        expect(page.locator('#results')).to_have_text('\n'.join(f'https://www.youtube.com/watch?v={id}' for id in ['abcdefghijk', 'lmnopqrstuv', '12345678901']))
        expect(page.locator('.toast')).to_contain_text('3 links copied.')
        self.assertEqual(page.evaluate('window.nativeCopies'), 1)
        # Selecting with the keyboard leaves focus on the row's own checkbox; the shortcuts still apply there.
        page.locator('.yt-multiselect-checkbox').nth(3).press('Space')
        page.keyboard.press('Control+c')
        expect(page.locator('#results')).to_have_text('https://www.youtube.com/watch?v=23456789012')
        expect(page.locator('.toast')).to_contain_text('1 link copied.')
        page.locator('.yt-multiselect-checkbox').first.focus()
        page.keyboard.press('Control+a')
        expect(page.locator('.yt-multiselect-checkbox:checked')).to_have_count(5)
    def test_counts_use_singular_and_plural_words(self):
        page = self.open_page()
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=links]').click()
        expect(page.locator('.toast')).to_contain_text('1 link copied.')
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=menu]').click()
        self.assertIn('Order only the 1 selected video.', page.get_by_role('menuitem', name='Sort selected videos', exact=False).get_attribute('aria-label') + '.')
        page.get_by_role('menuitem', name='Move in this playlist', exact=False).click()
        expect(page.locator('.panel')).to_contain_text('1 selected video will move.')
        page.keyboard.press('Escape')
        page.locator('[data-action=menu]').click()
        page.keyboard.press('Control+Shift+c')
        expect(page.locator('.toast')).to_contain_text('1 video ready to copy to another playlist.')
        self.assertEqual(page.locator('.count').get_attribute('title'), '1 video ready to copy')
        page.locator('[data-action=menu]').click()
        expect(page.locator('.menu-hint')).to_have_text('1 saved video ready. Select videos to use selection actions.')
        page.keyboard.press('Escape')
        page.locator('.yt-multiselect-checkbox').nth(0).press('Space')
        page.locator('.yt-multiselect-checkbox').nth(1).press('Space')
        page.locator('[data-action=menu]').click()
        page.keyboard.press('Control+Shift+c')
        expect(page.locator('.toast')).to_contain_text('2 videos ready to copy to another playlist.')
        page.evaluate('fixtureStorage.history = [{id: "past", kind: "remove", createdAt: Date.now(), items: [fixtureItems[0]]}]; fixtureStorage.queue = null')
        page.evaluate('''() => { const original = chrome.runtime.sendMessage; chrome.runtime.sendMessage = message => message.type === 'SORT' ? Promise.resolve({ok: false, error: 'Storage is full. Clear the operation history, then try again.'}) : original(message); }''')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).click()
        page.get_by_role('button', name='Sort', exact=True).click()
        page.get_by_role('button', name='Review history', exact=True).click()
        expect(page.get_by_role('dialog').locator('.saved strong')).to_have_text('Removal · 1 video')
    def test_select_all_reaches_checked_when_an_entry_has_no_video_id(self):
        page = self.open_page()
        page.locator('[data-action=close]').click()
        # One playlist entry YouTube returns without a usable video ID cannot be selected at all.
        page.evaluate('fixtureItems[4].videoId = null; document.querySelector("#rerender").click()')
        page.locator('#yt-multiselect-toggle').click()
        expect(page.locator('.count')).to_contain_text('0 / 4 selected')
        master = page.locator('[data-action=all]')
        master.click()
        expect(page.locator('.yt-multiselect-checkbox:checked')).to_have_count(4)
        expect(page.locator('.count')).to_contain_text('4 / 4 selected')
        self.assertEqual(master.get_attribute('aria-checked'), 'true')
        self.assertEqual(master.get_attribute('aria-label'), 'Deselect all')
        master.click()
        expect(page.locator('.yt-multiselect-checkbox:checked')).to_have_count(0)
        self.assertEqual(master.get_attribute('aria-checked'), 'false')
    def test_a_press_walks_a_5000_row_playlist_once(self):
        page = self.browser.new_page(viewport={'width': 1280, 'height': 850})
        self.addCleanup(page.close)
        # Count full row enumerations: each one starts by finding the visible page container.
        page.add_init_script('''
            window.rowPasses = 0;
            const queryAll = Document.prototype.querySelectorAll;
            Document.prototype.querySelectorAll = function (selector) {
                if (selector === 'ytd-page-manager > *' || selector === 'ytd-browse') window.rowPasses++;
                return queryAll.call(this, selector);
            };
        ''')
        page.goto(f'http://127.0.0.1:{self.server.server_port}/tools/content-fixture.html?rows=5000')
        page.locator('#yt-multiselect-toggle').click()
        expect(page.locator('.count')).to_contain_text('0 / 5000 selected', timeout=60000)
        self.assertEqual(page.locator('ytd-playlist-video-renderer').count(), 5000)
        page.wait_for_timeout(400)  # let the observer's own coalesced scan finish
        press = '''([index, shiftKey]) => {
            const row = document.querySelectorAll('ytd-playlist-video-renderer')[index], before = window.rowPasses;
            for (const [type, Kind] of [['pointerdown', PointerEvent], ['mousedown', MouseEvent], ['click', MouseEvent]]) row.dispatchEvent(new Kind(type, {bubbles: true, cancelable: true, shiftKey}));
            return window.rowPasses - before;
        }'''
        self.assertEqual(page.evaluate(press, [10, False]), 1)
        expect(page.locator('.count')).to_contain_text('1 / 5000 selected')
        self.assertEqual(page.evaluate(press, [60, True]), 1)
        expect(page.locator('.count')).to_contain_text('51 / 5000 selected')
        # A press on an already selected row also checks whether it can start a group drag.
        self.assertEqual(page.evaluate(press, [30, False]), 1)
        expect(page.locator('.count')).to_contain_text('50 / 5000 selected')
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 50)
        # Starting a group drag from a selected row needs no walk at all: the pressed row is the evidence.
        drag = page.evaluate('''() => {
            const row = document.querySelectorAll('ytd-playlist-video-renderer')[20], before = window.rowPasses, transfer = new DataTransfer();
            row.dispatchEvent(new DragEvent('dragstart', {bubbles: true, cancelable: true, dataTransfer: transfer}));
            const carried = transfer.getData('text/plain'), passes = window.rowPasses - before;
            document.dispatchEvent(new DragEvent('dragend', {bubbles: true}));
            return [carried, passes];
        }''')
        self.assertEqual(drag, ['50 selected playlist videos', 0])
    def test_first_playlist_read_shows_that_it_is_reading(self):
        page = self.browser.new_page(viewport={'width': 1280, 'height': 850})
        self.addCleanup(page.close)
        page.goto(f'http://127.0.0.1:{self.server.server_port}/tools/content-fixture.html?scenario=delayed-unindexed')
        page.locator('#yt-multiselect-toggle').click()
        expect(page.locator('.count')).to_have_text('Reading playlist…')
        self.assertEqual(page.locator('.bar').get_attribute('aria-busy'), 'true')
        expect(page.locator('.progress')).to_be_visible()
        self.assertEqual(page.locator('.progress').get_attribute('data-indeterminate'), 'true')
        self.assertTrue(page.locator('[data-action=stop]').is_hidden())
        # Loaded videos can be picked meanwhile, and the count takes the label back.
        page.locator('ytd-playlist-video-renderer').first.click()
        expect(page.locator('.count')).to_contain_text('1 / 5 selected')
        expect(page.locator('.progress')).to_be_visible()
        page.evaluate('window.fixtureReadReady = true')
        expect(page.locator('.progress')).to_be_hidden()
        self.assertEqual(page.locator('.bar').get_attribute('aria-busy'), 'false')
        page.locator('ytd-playlist-video-renderer').first.click()
        expect(page.locator('.count')).to_contain_text('0 / 5 selected')
    def open_playlist_route(self, scenario=''):
        page = self.browser.new_page(viewport={'width': 1280, 'height': 850})
        self.addCleanup(page.close)
        page.goto(f'http://127.0.0.1:{self.server.server_port}/tools/content-fixture.html?route=playlist&scenario={scenario}')
        page.wait_for_function('document.querySelector("#yt-multiselect-tools")?.shadowRoot.adoptedStyleSheets.length > 0')
        self.assertEqual(page.evaluate('location.pathname'), '/playlist')
        return page
    def test_quick_sort_without_selection_mode_reports_progress_and_can_stop(self):
        page = self.open_playlist_route('stop')
        quick = page.locator('#yt-quick-sort')
        expect(quick).to_be_visible()
        quick.click()
        toast = page.locator('.toast')
        stop = toast.get_by_role('button', name='Stop after current batch', exact=True)
        stop.wait_for()
        expect(quick).to_be_disabled()
        expect(quick).to_have_text('Sorting…')
        self.assertTrue(page.locator('.bar').is_hidden())
        expect(toast.locator('.toast-message')).to_have_text('Sorting 5 videos, longest first…')
        # Each verified batch is a checkpoint, and the notice follows it without another request.
        page.evaluate('setActiveJob({...fixtureStorage.activeJob, plannedMoves: 4, reordered: []})')
        expect(toast.locator('.toast-message')).to_have_text('Sorting… 0 / 4 moved')
        stop.focus()
        page.evaluate('setActiveJob({...fixtureStorage.activeJob, reordered: ["five", "four"]})')
        expect(toast.locator('.toast-message')).to_have_text('Sorting… 2 / 4 moved')
        self.assertTrue(stop.evaluate('node => node.getRootNode().activeElement === node'))
        # The worker accepts a stop at once but acts on it only after the batch in flight is verified.
        page.evaluate('''() => { const original = chrome.runtime.sendMessage; chrome.runtime.sendMessage = message => message.type === 'STOP' ? (window.fixtureStopJob = message.jobId, Promise.resolve({ok: true, stopping: true})) : original(message); }''')
        stop.press('Enter')
        page.wait_for_function('window.fixtureStopJob === "fixture-job"')
        expect(toast.locator('.toast-message')).to_have_text('Finishing current batch…')
        expect(stop).to_have_text('Stopping…')
        self.assertEqual(stop.get_attribute('aria-disabled'), 'true')
        # Focus stays on the button while the batch finishes, and a second press asks nothing more.
        self.assertTrue(stop.evaluate('node => node.getRootNode().activeElement === node'))
        page.evaluate('window.fixtureStopJob = null')
        stop.press('Enter')
        page.wait_for_timeout(100)
        self.assertIsNone(page.evaluate('window.fixtureStopJob'))
        page.evaluate('window.fixtureStop = true')
        expect(toast.locator('.toast-message')).to_have_text('Sort stopped before finishing.')
        expect(toast.get_by_role('button', name='Review', exact=True)).to_be_visible()
        self.assertEqual(toast.get_by_role('button', name='Stop after current batch', exact=True).count(), 0)
        expect(quick).to_be_enabled()
        expect(quick).to_have_text('Quick Sort')
        # Nothing moved in the fixture: a stop is not reported as a finished sort.
        self.assertEqual(page.locator('ytd-playlist-video-renderer').evaluate_all('(rows) => rows.map(row => row.dataset.occurrence)'), ['one', 'two', 'three', 'four', 'five'])
    def test_quick_sort_without_selection_mode_finishes_with_a_refresh_notice(self):
        page = self.open_playlist_route('stop')
        page.locator('#yt-quick-sort').click()
        toast = page.locator('.toast')
        toast.get_by_role('button', name='Stop after current batch', exact=True).wait_for()
        page.evaluate('window.fixtureFinish = true')
        expect(toast.locator('.toast-message')).to_have_text('Playlist sorted, longest first. Refresh to see the new order.')
        self.assertEqual(toast.get_by_role('button', name='Stop after current batch', exact=True).count(), 0)
        expect(page.locator('#yt-quick-sort')).to_be_enabled()
    def test_quick_sort_started_without_the_toolbar_can_be_stopped_from_it(self):
        page = self.open_playlist_route('stop')
        page.locator('#yt-quick-sort').click()
        page.locator('.toast').get_by_role('button', name='Stop after current batch', exact=True).wait_for()
        page.evaluate('setActiveJob({...fixtureStorage.activeJob, plannedMoves: 4, reordered: ["five"]})')
        page.locator('#yt-multiselect-toggle').click()
        bar_stop = page.locator('[data-action=stop]')
        expect(bar_stop).to_be_visible()
        expect(page.locator('.count')).to_have_text('Ordering 1 / 4')
        bar_stop.click()
        page.wait_for_function('window.fixtureStopJob === "fixture-job"')
    def sort_by_title(self, page):
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).click()
        page.locator('#sort-by').select_option('title')
        page.locator('#sort-direction').select_option('ascending')
        page.get_by_role('button', name='Sort', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Playlist order updated.')
        self.assertEqual(self.row_order(page), ['four', 'one', 'two', 'three', 'five'])
    def row_order(self, page):
        return page.locator('ytd-playlist-video-renderer').evaluate_all('(rows) => rows.map(row => row.dataset.occurrence)')
    def test_undo_last_sort_from_the_menu_restores_the_earlier_order(self):
        page = self.open_page()
        undo = page.get_by_role('menuitem', name='Undo last sort', exact=False)
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).wait_for()
        self.assertEqual(undo.count(), 0)
        page.keyboard.press('Escape')
        self.sort_by_title(page)
        page.locator('[data-action=menu]').click()
        expect(undo).to_be_enabled()
        undo.press('Enter')
        dialog = page.get_by_role('dialog')
        expect(dialog).to_have_attribute('aria-label', 'Undo last sort?')
        expect(dialog).to_contain_text('Videos go back to the order they had before the sort. Nothing is added or removed.')
        # Backing out changes nothing and returns to the menu button.
        dialog.get_by_role('button', name='Cancel', exact=True).click()
        expect(dialog).to_have_count(0)
        self.assertEqual(page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement.dataset.action'), 'menu')
        self.assertEqual(self.row_order(page), ['four', 'one', 'two', 'three', 'five'])
        self.assertIsNone(page.evaluate('window.fixtureUndoRequest ?? null'))
        page.evaluate('window.keptPage = true')
        page.locator('[data-action=menu]').click()
        undo.click()
        dialog.get_by_role('button', name='Undo sort', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Earlier order restored.')
        self.assertEqual(self.row_order(page), ['one', 'two', 'three', 'four', 'five'])
        self.assertTrue(page.evaluate('window.keptPage'))
        # The request names the sort and carries the account the page read.
        self.assertEqual(page.evaluate('window.fixtureUndoRequest'), {'type': 'UNDO_SORT', 'playlistId': 'WL', 'jobId': 'fixture-job', 'expectedFingerprint': 'demo'})
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).wait_for()
        self.assertEqual(undo.count(), 0)
    def test_undo_is_offered_in_the_sort_notice_and_only_for_the_sorted_playlist(self):
        page = self.open_page()
        self.sort_by_title(page)
        page.locator('.toast').get_by_role('button', name='Undo', exact=True).click()
        dialog = page.get_by_role('dialog')
        expect(dialog).to_have_attribute('aria-label', 'Undo last sort?')
        # A refusal from the worker is shown as it is, and nothing moves.
        page.evaluate('''() => { const original = chrome.runtime.sendMessage; chrome.runtime.sendMessage = message => message.type === 'UNDO_SORT' ? Promise.resolve({ok: false, error: 'Videos were added to or removed from this playlist after the sort. The earlier order cannot be restored.'}) : original(message); }''')
        dialog.get_by_role('button', name='Undo sort', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Videos were added to or removed from this playlist after the sort. The earlier order cannot be restored.')
        self.assertEqual(page.locator('.toast').get_attribute('role'), 'alert')
        self.assertEqual(self.row_order(page), ['four', 'one', 'two', 'three', 'five'])
        # A sort of some other playlist is not this page's to undo.
        page.evaluate('setUndo({jobId: "elsewhere", playlistId: "PLother"})')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).wait_for()
        self.assertEqual(page.get_by_role('menuitem', name='Undo last sort', exact=False).count(), 0)
    def test_undo_with_nothing_to_move_says_so_and_history_names_an_undo(self):
        page = self.open_page()
        self.sort_by_title(page)
        page.evaluate('''() => { const original = chrome.runtime.sendMessage; chrome.runtime.sendMessage = message => message.type === 'UNDO_SORT' ? Promise.resolve({ok: true, unchanged: true}) : original(message); }''')
        page.locator('.toast').get_by_role('button', name='Undo', exact=True).click()
        page.get_by_role('dialog').get_by_role('button', name='Undo sort', exact=True).click()
        expect(page.locator('.toast')).to_have_text('The playlist is already in that order.')
        self.assertEqual(self.row_order(page), ['four', 'one', 'two', 'three', 'five'])
        # In history an undo reads as an undo, not as a manual reorder.
        page.evaluate('fixtureStorage.history = [{id: "u", kind: "reorder", restores: "s", createdAt: Date.now(), items: [fixtureItems[0], fixtureItems[1]]}, {id: "r", kind: "reorder", createdAt: Date.now(), items: [fixtureItems[0]]}]')
        page.evaluate('''() => { const original = chrome.runtime.sendMessage; chrome.runtime.sendMessage = message => message.type === 'SORT' ? Promise.resolve({ok: false, error: 'Storage is full. Clear the operation history, then try again.'}) : original(message); }''')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).click()
        page.get_by_role('button', name='Sort', exact=True).click()
        page.get_by_role('button', name='Review history', exact=True).click()
        expect(page.get_by_role('dialog').locator('.saved strong')).to_have_text(['Undo sort · 2 videos', 'Reorder · 1 video'])
    def test_sort_that_moves_nothing_offers_no_undo(self):
        page = self.open_page()
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).click()
        page.locator('#sort-by').select_option('duration')
        page.locator('#sort-direction').select_option('ascending')
        page.get_by_role('button', name='Sort', exact=True).click()
        expect(page.locator('.toast')).to_have_text('Playlist order updated.')
        self.assertEqual(page.locator('.toast').get_by_role('button', name='Undo', exact=True).count(), 0)
    def test_quick_sort_without_selection_mode_can_be_undone_from_its_notice(self):
        page = self.open_playlist_route('stop')
        page.evaluate('window.fixtureFinish = true')
        page.locator('#yt-quick-sort').click()
        toast = page.locator('.toast')
        expect(toast.locator('.toast-message')).to_have_text('Playlist sorted, longest first. Refresh to see the new order.')
        # With the toolbar hidden the rows wait for a refresh; the playlist itself is sorted.
        self.assertEqual(page.evaluate('fixtureItems.map(item => item.setVideoId)'), ['five', 'four', 'three', 'two', 'one'])
        expect(toast.get_by_role('button', name='Refresh', exact=True)).to_be_visible()
        page.evaluate('window.fixtureFinish = false')
        toast.get_by_role('button', name='Undo', exact=True).click()
        dialog = page.get_by_role('dialog')
        expect(dialog).to_have_attribute('aria-label', 'Undo last sort?')
        dialog.get_by_role('button', name='Undo sort', exact=True).click()
        expect(dialog).to_have_count(0)
        # The same notice-borne progress and Stop as the sort itself.
        expect(toast.locator('.toast-message')).to_have_text('Restoring… 0 / 4 moved')
        expect(toast.get_by_role('button', name='Stop after current batch', exact=True)).to_be_visible()
        self.assertEqual(page.evaluate('window.fixtureUndoRequest'), {'type': 'UNDO_SORT', 'playlistId': 'WL', 'jobId': 'fixture-job', 'expectedFingerprint': 'demo'})
        page.evaluate('window.fixtureFinish = true')
        expect(toast.locator('.toast-message')).to_have_text('Earlier order restored. Refresh to see it.')
        expect(toast.get_by_role('button', name='Refresh', exact=True)).to_be_visible()
        self.assertEqual(toast.get_by_role('button', name='Undo', exact=True).count(), 0)
        self.assertEqual(page.evaluate('fixtureItems.map(item => item.setVideoId)'), ['one', 'two', 'three', 'four', 'five'])
        self.assertTrue(page.locator('.bar').is_hidden())
    def reopen_with(self, page, script):
        # Change the synthetic playlist, then read it afresh like a newly opened page.
        page.locator('[data-action=close]').click()
        page.evaluate(f'{script}; document.querySelector("#rerender").click()')
        page.locator('#yt-multiselect-toggle').click()
        expect(page.locator('.count')).to_contain_text('0 / 5 selected')
    def checked_rows(self, page):
        return page.locator('ytd-playlist-video-renderer').evaluate_all('(rows) => rows.filter(row => row.querySelector(".yt-multiselect-checkbox")?.checked).map(row => row.dataset.occurrence)')
    def test_select_duplicates_unavailable_and_invert(self):
        page = self.open_page()
        menu = page.locator('[data-action=menu]')
        # An ordinary playlist gets no extra menu rows.
        menu.click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).wait_for()
        for absent in ('duplicate', 'unavailable', 'Invert selection'):
            self.assertEqual(page.get_by_role('menuitem', name=absent, exact=False).count(), 0)
        self.assertEqual(page.locator('.menu hr').count(), 0)
        page.keyboard.press('Escape')
        # Videos one, three and five are the same video; four is unavailable.
        self.reopen_with(page, 'fixtureItems[2].videoId = fixtureItems[4].videoId = fixtureItems[0].videoId; fixtureItems[3].playable = false')
        menu.click()
        self.assertEqual(page.locator('.menu hr').count(), 1)
        self.assertEqual(page.get_by_role('menuitem', name='Invert selection', exact=False).count(), 0)
        duplicates = page.get_by_role('menuitem', name='Select 2 duplicates', exact=False)
        self.assertIn('The first copy of each video stays unselected', duplicates.get_attribute('aria-label'))
        duplicates.press('Enter')
        self.assertEqual(self.checked_rows(page), ['three', 'five'])
        expect(page.locator('.count')).to_contain_text('2 / 5 selected')
        expect(page.locator('.toast')).to_have_text('2 duplicates selected. The first copy of each video stays.')
        # Exactly what the shipped helper calls a duplicate.
        self.assertEqual(page.evaluate('import("/src/selection.js").then(module => module.duplicateOccurrences(fixtureItems).map(item => item.setVideoId))'), ['three', 'five'])
        menu.click()
        page.get_by_role('menuitem', name='Invert selection', exact=False).click()
        self.assertEqual(self.checked_rows(page), ['one', 'two', 'four'])
        menu.click()
        # Picking replaces what was selected rather than adding to it.
        page.get_by_role('menuitem', name='Select 1 unavailable video', exact=False).click()
        self.assertEqual(self.checked_rows(page), ['four'])
        expect(page.locator('.toast')).to_have_text('1 unavailable video selected.')
        menu.click()
        self.assertTrue(page.locator('[data-action=delete]').is_enabled())
        page.get_by_role('menuitem', name='Invert selection', exact=False).click()
        self.assertEqual(self.checked_rows(page), ['one', 'two', 'three', 'five'])
        page.locator('[data-action=all]').click()
        self.assertEqual(self.checked_rows(page), ['one', 'two', 'three', 'four', 'five'])
        menu.click()
        page.get_by_role('menuitem', name='Invert selection', exact=False).click()
        self.assertEqual(self.checked_rows(page), [])
        expect(page.locator('.count')).to_contain_text('0 / 5 selected')
    def selection_matches_rows(self, page):
        # What the count says is selected is exactly what the rows show as checked.
        count = int(page.locator('.count').inner_text().split('/')[0])
        self.assertEqual(count, len(self.checked_rows(page)))
        return self.checked_rows(page)
    def test_invert_refuses_when_the_page_is_older_than_the_playlist(self):
        # Quick Sort from the header reorders the playlist; the rows on the page keep the old order.
        page = self.open_playlist_route()
        page.locator('#yt-quick-sort').click()
        expect(page.locator('.toast')).to_contain_text('Playlist sorted, longest first.')
        self.assertEqual(page.evaluate('fixtureItems.map(item => item.setVideoId)'), ['five', 'four', 'three', 'two', 'one'])
        self.assertEqual(self.row_order(page), ['one', 'two', 'three', 'four', 'five'])
        page.locator('#yt-multiselect-toggle').click()
        expect(page.locator('.count')).to_contain_text('0 / 5 selected')
        expect(page.locator('.progress')).to_be_hidden()
        rows = page.locator('ytd-playlist-video-renderer')
        rows.nth(0).click(); rows.nth(1).click()
        self.assertEqual(self.selection_matches_rows(page), ['one', 'two'])
        menu = page.locator('[data-action=menu]')
        menu.click()
        page.get_by_role('menuitem', name='Invert selection', exact=False).click()
        # Nothing is inverted: the two picked videos stay the only ones selected.
        expect(page.locator('.toast')).to_contain_text('This page no longer matches the playlist. Refresh, then select again.')
        expect(page.locator('.toast').get_by_role('button', name='Refresh', exact=True)).to_be_visible()
        self.assertEqual(self.selection_matches_rows(page), ['one', 'two'])
        # Nothing can be deleted or moved from rows that are not the playlist's entries.
        menu.click()
        for item in ('Delete from playlist', 'Move to another playlist', 'Move in this playlist'):
            entry = page.locator('[data-action=delete]') if item.startswith('Delete') else page.get_by_role('menuitem', name=item, exact=False)
            expect(entry).to_be_disabled()
            self.assertIn('Refresh YouTube: this page no longer matches the playlist', entry.get_attribute('aria-label'))
        page.keyboard.press('Escape')
        self.assertIsNone(page.evaluate('window.fixtureRemoveRequest ?? null'))
        # Select all and a Shift range also stay with the rows that can show them.
        page.locator('[data-action=all]').click()
        self.assertEqual(self.selection_matches_rows(page), ['one', 'two', 'three', 'four', 'five'])
        page.locator('[data-action=all]').click()
        self.assertEqual(self.selection_matches_rows(page), [])
        rows.nth(0).click(); rows.nth(3).click(modifiers=['Shift'])
        self.assertEqual(self.selection_matches_rows(page), ['one', 'two', 'three', 'four'])
        menu.click()
        expect(page.locator('[data-action=delete]')).to_be_disabled()
        page.keyboard.press('Escape')
        # Rows that are not the playlist's entries cannot be dragged to a new place as a group either.
        started = page.evaluate("""() => {
                const rows = document.querySelectorAll('ytd-playlist-video-renderer'), transfer = new DataTransfer();
                rows[0].dispatchEvent(new DragEvent('dragstart', {bubbles:true,cancelable:true,dataTransfer:transfer}));
                return transfer.getData('text/plain');
            }""")
        # The extension's group drag names the selection; here the page's own drag is all that ran.
        self.assertNotIn('selected playlist videos', started)
    def test_whole_playlist_picks_refuse_when_the_playlist_changed_elsewhere(self):
        # The page was drawn, then the playlist changed somewhere else: reversed, one video now
        # unavailable and one a repeat. The read knows; the rows do not.
        page = self.open_page()
        page.locator('[data-action=close]').click()
        page.evaluate('fixtureItems.reverse(); fixtureItems[0].playable = false; fixtureItems[4].videoId = fixtureItems[3].videoId')
        page.locator('#yt-multiselect-toggle').click()
        expect(page.locator('.count')).to_contain_text('0 / 5 selected')
        expect(page.locator('.progress')).to_be_hidden()
        menu = page.locator('[data-action=menu]')
        for pick in ('Select 1 duplicate', 'Select 1 unavailable video'):
            with self.subTest(pick=pick):
                menu.click()
                page.get_by_role('menuitem', name=pick, exact=False).click()
                expect(page.locator('.toast')).to_contain_text('This page no longer matches the playlist. Refresh, then select again.')
                self.assertEqual(self.selection_matches_rows(page), [])
                page.locator('.toast').get_by_role('button', name='Dismiss notice').click()
        # After a refresh the page and the read agree, and the same picks work.
        page.evaluate('document.querySelector("#rerender").click()')
        page.locator('[data-action=close]').click(); page.locator('#yt-multiselect-toggle').click()
        expect(page.locator('.progress')).to_be_hidden()
        menu.click()
        page.get_by_role('menuitem', name='Select 1 duplicate', exact=False).click()
        self.assertEqual(self.selection_matches_rows(page), ['one'])
    def test_playlist_without_entry_ids_selects_only_what_its_rows_show(self):
        # Someone else's playlist: the read is complete but names no entries, so rows keep their own keys.
        page = self.browser.new_page(viewport={'width': 1280, 'height': 850})
        self.addCleanup(page.close)
        page.goto(f'http://127.0.0.1:{self.server.server_port}/tools/content-fixture.html')
        page.wait_for_function('document.querySelector("#yt-multiselect-tools")?.shadowRoot.adoptedStyleSheets.length > 0')
        page.evaluate("""() => {
            fixtureItems[2].videoId = fixtureItems[0].videoId; document.querySelector('#rerender').click();
            const original = chrome.runtime.sendMessage;
            chrome.runtime.sendMessage = async message => {
                const reply = await original(message);
                if (message.type === 'READ') { reply.editable = reply.canReorder = false; reply.items.forEach((item, index) => { item.key = `WL:unidentified-${index}`; item.setVideoId = null; }); }
                return reply;
            };
        }""")
        page.locator('#yt-multiselect-toggle').click()
        expect(page.locator('.count')).to_contain_text('0 / 5 selected')
        expect(page.locator('.progress')).to_be_hidden()
        page.locator('[data-action=all]').click()
        self.assertEqual(self.selection_matches_rows(page), ['one', 'two', 'three', 'four', 'five'])
        page.locator('[data-action=all]').click()
        rows = page.locator('ytd-playlist-video-renderer')
        rows.nth(0).click(); rows.nth(1).click()
        menu = page.locator('[data-action=menu]')
        menu.click()
        # Duplicates cannot be shown on rows here, so the pick is not offered.
        self.assertEqual(page.get_by_role('menuitem', name='duplicate', exact=False).count(), 0)
        page.get_by_role('menuitem', name='Invert selection', exact=False).click()
        self.assertEqual(self.selection_matches_rows(page), ['three', 'four', 'five'])
    def test_delete_after_a_pick_carries_what_the_pick_promised(self):
        page = self.open_page()
        menu = page.locator('[data-action=menu]')
        delete = lambda: (menu.click(), page.locator('[data-action=delete]').click())
        # Videos one, three and five are the same video; four is unavailable.
        self.reopen_with(page, 'fixtureItems[2].videoId = fixtureItems[4].videoId = fixtureItems[0].videoId; fixtureItems[3].playable = false')
        menu.click()
        page.get_by_role('menuitem', name='Select 2 duplicates', exact=False).click()
        # Taking one repeat out of the pick keeps the promise; the panel says what is checked.
        page.locator('ytd-playlist-video-renderer').nth(4).click()
        expect(page.locator('.toast')).to_contain_text('The first copy of each video stays.')
        delete()
        expect(page.locator('.panel')).to_contain_text('Only repeats are selected. If a video’s other copy has gone by now, nothing is deleted.')
        # Meanwhile, somewhere else, the first copy is removed: deleting the repeat would remove the video for good.
        page.evaluate('fixtureItems.splice(0, 1); fixtureItems.splice(3, 1)')
        page.locator('.panel').get_by_role('button', name='Delete 1', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Nothing deleted: a video’s other copy is gone, so this would remove its last one.')
        expect(page.locator('.toast').get_by_role('button', name='Refresh', exact=True)).to_be_visible()
        self.assertEqual(page.evaluate('[window.fixtureRemoveRequest.basis, window.fixtureRemoveRequest.keys, fixtureItems.map(item => item.setVideoId)]'), ['duplicates', ['three'], ['two', 'three', 'four']])
    def test_adding_to_a_pick_by_hand_ends_its_promise(self):
        page = self.open_page()
        menu = page.locator('[data-action=menu]')
        self.reopen_with(page, 'fixtureItems[2].videoId = fixtureItems[4].videoId = fixtureItems[0].videoId; fixtureItems[3].playable = false')
        menu.click()
        page.get_by_role('menuitem', name='Select 2 duplicates', exact=False).click()
        expect(page.locator('.toast')).to_contain_text('The first copy of each video stays.')
        # The user also picks the first copy: every copy is now selected on purpose.
        page.locator('ytd-playlist-video-renderer').nth(0).click()
        expect(page.locator('.toast')).to_be_hidden()
        menu.click()
        page.locator('[data-action=delete]').click()
        panel = page.locator('.panel')
        expect(panel).to_contain_text('Permanently remove from')
        self.assertNotIn('nothing is deleted', panel.inner_text())
        panel.get_by_role('button', name='Delete 3', exact=True).click()
        expect(page.locator('ytd-playlist-video-renderer')).to_have_count(2)
        self.assertEqual(page.evaluate('[window.fixtureRemoveRequest.basis ?? null, fixtureItems.map(item => item.setVideoId)]'), [None, ['two', 'four']])
        # Taking it back out does not bring the promise back: nothing more is claimed than is checked.
        self.reopen_with(page, 'fixtureItems.push({ setVideoId: "six", videoId: fixtureItems[0].videoId, title: "Again", channel: "Build Notes", index: 2, durationSeconds: 90 }, { setVideoId: "seven", videoId: fixtureItems[0].videoId, title: "And again", channel: "Build Notes", index: 3, durationSeconds: 90 }, { setVideoId: "eight", videoId: "45678901234", title: "Other", channel: "Build Notes", index: 4, durationSeconds: 90 })')
        menu.click()
        page.get_by_role('menuitem', name='Select 2 duplicates', exact=False).click()
        rows = page.locator('ytd-playlist-video-renderer')
        rows.nth(4).click(); rows.nth(4).click()
        menu.click()
        page.locator('[data-action=delete]').click()
        self.assertNotIn('nothing is deleted', panel.inner_text())
        panel.get_by_role('button', name='Delete 2', exact=True).click()
        expect(rows).to_have_count(3)
        self.assertIsNone(page.evaluate('window.fixtureRemoveRequest.basis ?? null'))
    def test_unavailable_pick_is_checked_again_before_deleting(self):
        page = self.open_page()
        menu = page.locator('[data-action=menu]')
        self.reopen_with(page, 'fixtureItems[3].playable = false')
        menu.click()
        page.get_by_role('menuitem', name='Select 1 unavailable video', exact=False).click()
        menu.click()
        page.locator('[data-action=delete]').click()
        expect(page.locator('.panel')).to_contain_text('If any of these is available again by now, nothing is deleted.')
        # The video comes back (a private video made public again) before the delete is confirmed.
        page.evaluate('fixtureItems[3].playable = true')
        page.locator('.panel').get_by_role('button', name='Delete 1', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Nothing deleted: a selected video is available again.')
        self.assertEqual(page.evaluate('[window.fixtureRemoveRequest.basis, fixtureItems.length]'), ['unavailable', 5])
    def test_whole_playlist_picks_wait_for_the_complete_read(self):
        page = self.browser.new_page(viewport={'width': 1280, 'height': 850})
        self.addCleanup(page.close)
        page.goto(f'http://127.0.0.1:{self.server.server_port}/tools/content-fixture.html?scenario=delayed-unindexed')
        page.evaluate('fixtureItems[2].videoId = fixtureItems[0].videoId; document.querySelector("#rerender").click()')
        page.locator('#yt-multiselect-toggle').click()
        page.locator('ytd-playlist-video-renderer').nth(1).click()
        page.locator('[data-action=menu]').click()
        # Rows on screen are only part of a playlist, so duplicates are not judged from them.
        page.get_by_role('menuitem', name='Invert selection', exact=False).wait_for()
        self.assertEqual(page.get_by_role('menuitem', name='duplicate', exact=False).count(), 0)
        page.get_by_role('menuitem', name='Invert selection', exact=False).click()
        self.assertEqual(self.checked_rows(page), ['one', 'three', 'four', 'five'])
        page.evaluate('window.fixtureReadReady = true')
        expect(page.locator('.progress')).to_be_hidden()
        page.locator('[data-action=menu]').click()
        expect(page.get_by_role('menuitem', name='Select 1 duplicate', exact=False)).to_be_enabled()
    def test_sort_dialog_reverses_and_shuffles_behind_its_confirm_button(self):
        page = self.open_page()
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).click()
        self.assertEqual(page.locator('#sort-by option').evaluate_all('(options) => options.map(option => option.value)'), ['duration', 'title', 'channel', 'reverse', 'shuffle'])
        expect(page.locator('#sort-direction')).to_be_visible()
        page.locator('#sort-by').select_option('reverse')
        # Direction means nothing for these two, so it goes away and the button says what will happen.
        expect(page.locator('#sort-direction')).to_be_hidden()
        expect(page.locator('label[for=sort-direction]')).to_be_hidden()
        page.locator('#sort-by').select_option('title')
        expect(page.locator('#sort-direction')).to_be_visible()
        # The order is worded for the chosen field, and names start from A.
        self.assertEqual(page.locator('#sort-direction option').all_text_contents(), ['Z to A', 'A to Z'])
        self.assertEqual(page.locator('#sort-direction').input_value(), 'ascending')
        expect(page.get_by_role('button', name='Sort', exact=True)).to_be_visible()
        page.locator('#sort-by').select_option('reverse')
        self.assertIsNone(page.evaluate('window.fixtureSortRequest ?? null'))
        page.get_by_role('button', name='Reverse', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Playlist order updated.')
        self.assertEqual(self.row_order(page), ['five', 'four', 'three', 'two', 'one'])
        self.assertEqual(page.evaluate('window.fixtureSortRequest.sortBy'), 'reverse')
        # Shuffle: nothing is sent until the confirm button, and the result can be undone.
        page.evaluate('window.fixtureSortRequest = null; Math.random = () => 0')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).click()
        page.locator('#sort-by').select_option('shuffle')
        expect(page.locator('#sort-direction')).to_be_hidden()
        expect(page.locator('.panel')).to_contain_text('Order all 5 videos. Duplicate entries are kept.')
        self.assertIsNone(page.evaluate('window.fixtureSortRequest'))
        page.get_by_role('button', name='Shuffle', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Playlist order updated.')
        self.assertEqual(page.evaluate('[window.fixtureSortRequest.sortBy, window.fixtureSortRequest.keys.length]'), ['shuffle', 5])
        self.assertEqual(self.row_order(page), ['four', 'three', 'two', 'one', 'five'])
        page.locator('.toast').get_by_role('button', name='Undo', exact=True).click()
        page.get_by_role('dialog').get_by_role('button', name='Undo sort', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Earlier order restored.')
        self.assertEqual(self.row_order(page), ['five', 'four', 'three', 'two', 'one'])
    def test_quick_sort_stays_a_duration_sort(self):
        page = self.open_playlist_route()
        page.locator('#yt-quick-sort').click()
        expect(page.locator('.toast .toast-message')).to_have_text('Playlist sorted, longest first. Refresh to see the new order.')
        self.assertEqual(page.evaluate('[window.fixtureSortRequest.sortBy, window.fixtureSortRequest.descending]'), ['duration', True])
    def open_sidebar(self, width=1280):
        page = self.browser.new_page(viewport={'width': width, 'height': 850})
        self.addCleanup(page.close)
        page.goto(f'http://127.0.0.1:{self.server.server_port}/tools/sidebar-fixture.html')
        page.locator('.yt-multiselect-sidebar-link').first.wait_for()
        page.wait_for_function('document.querySelector("#yt-multiselect-tools")?.shadowRoot.adoptedStyleSheets.length > 0')
        return page
    def test_flyout_rows_are_links_inside_list_items(self):
        page = self.open_sidebar()
        page.locator('.yt-multiselect-sidebar-link[data-yt-multiselect-shortcut=watchLater]').focus()
        page.keyboard.press('ArrowRight')
        flyout = page.locator('.flyout')
        expect(flyout).to_be_visible()
        # A screen reader must hear "link", so the list item is a wrapper, never the anchor itself.
        video = flyout.get_by_role('link', name='Building useful tools', exact=False)
        expect(video).to_be_visible()
        self.assertEqual(video.get_attribute('href'), '/watch?v=abcdefghijk&list=WL')
        self.assertIsNone(video.get_attribute('role'))
        expect(flyout.get_by_role('list')).to_have_count(1)
        expect(flyout.get_by_role('listitem')).to_have_count(3)
        self.assertEqual(flyout.get_by_role('listitem').evaluate_all('(items) => items.map(item => [item.tagName, item.querySelectorAll("a").length, item.parentElement.getAttribute("role")])'), [['DIV', 1, 'list']] * 3)
        expect(flyout.get_by_role('listitem').last.get_by_role('link', name='Show all', exact=True)).to_be_visible()
        self.assertEqual(flyout.get_by_role('link').count(), 4)
        # Rows still fill the flyout's width and keep their order for the arrow keys.
        widths = flyout.locator('.flyout-item').evaluate_all('(rows) => rows.map(row => Math.round(row.getBoundingClientRect().width))')
        self.assertEqual(len(set(widths)), 1)
        self.assertEqual(widths[0], round(flyout.locator('.flyout-list').evaluate('node => node.clientWidth')))
        # Focus starts on the heading link; the arrows walk every link in order and wrap.
        focused = 'document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement.textContent'
        self.assertEqual(page.evaluate(focused), 'Watch later')
        seen = []
        for _ in range(4):
            page.keyboard.press('ArrowDown'); seen.append(page.evaluate(focused))
        self.assertEqual(seen, ['1:30Building useful toolsBuild Notes', '2:00Learning every dayOpen Classroom', 'Show all', 'Watch later'])
    def rail(self, page):
        return page.locator('ytd-mini-guide-renderer #items > *').evaluate_all('(entries) => entries.map(entry => (entry.matches("a") ? entry : entry.querySelector("a")).textContent.replace(/^[^A-Za-z]+/, ""))')
    def test_sidebar_shortcuts_sit_above_you_and_follow_youtube_rerenders(self):
        page = self.open_sidebar()
        order = ['Home', 'Shorts', 'Subscriptions', 'History', 'Playlists', 'Watch later', 'You']
        self.assertEqual(self.rail(page), order)
        ours = page.locator('.yt-multiselect-sidebar-link')
        self.assertEqual(ours.evaluate_all('(links) => links.map(link => [link.getAttribute("href"), link.getAttribute("aria-label"), link.querySelector("svg") !== null])'),
            [['/feed/history', 'History', True], ['/feed/playlists', 'Playlists', True], ['/playlist?list=WL', 'Watch later', True]])
        # YouTube rebuilds the rail and leaves ours at the end: they go back above You, once each.
        page.locator('#rerender').click()
        page.wait_for_function('document.querySelector("ytd-mini-guide-renderer #items").lastElementChild.textContent.includes("You")')
        self.assertEqual(self.rail(page), order)
        # When YouTube shows its own entries, ours step aside instead of doubling them.
        page.locator('#native').click()
        expect(ours).to_have_count(0)
        self.assertEqual(self.rail(page), ['Home', 'Shorts', 'Subscriptions', 'History', 'Playlists', 'Watch Later', 'You'])
        page.locator('#native').click()
        expect(ours).to_have_count(3)
        self.assertEqual(self.rail(page), order)
    def test_sidebar_shortcut_uses_youtube_navigation_and_marks_the_current_page(self):
        page = self.open_sidebar()
        page.evaluate('window.stillTheSamePage = true')
        playlists = page.locator('.yt-multiselect-sidebar-link[data-yt-multiselect-shortcut=playlists]')
        playlists.click()
        page.wait_for_url('**/feed/playlists')
        # The mounted native entry did the navigation: no reload, one router call.
        self.assertTrue(page.evaluate('window.stillTheSamePage'))
        self.assertEqual(page.evaluate('document.documentElement.dataset.nativeNavigations'), '1')
        expect(playlists).to_have_attribute('aria-current', 'page')
        self.assertEqual(page.locator('.yt-multiselect-sidebar-link[aria-current]').count(), 1)
        page.locator('#home').click()
        expect(playlists).not_to_have_attribute('aria-current', 'page')
        # A modified click stays an ordinary link for the browser to open elsewhere.
        page.evaluate('document.querySelector(".yt-multiselect-sidebar-link").addEventListener("click", event => { window.modifiedClickLeftAlone = !event.defaultPrevented; event.preventDefault(); })')
        page.locator('.yt-multiselect-sidebar-link').first.click(modifiers=['Control'])
        self.assertTrue(page.evaluate('window.modifiedClickLeftAlone'))
        self.assertEqual(page.evaluate('document.documentElement.dataset.nativeNavigations'), '1')
    def test_flyout_opens_after_a_hover_delay_loads_once_and_closes_when_the_pointer_leaves(self):
        page = self.open_sidebar()
        link = page.locator('.yt-multiselect-sidebar-link[data-yt-multiselect-shortcut=watchLater]')
        flyout = page.locator('.flyout')
        peeks = 'window.fixtureMessages.filter(type => type === "PEEK").length'
        # Passing over the rail fetches nothing. Positions are measured first so the two
        # moves are back to back, well inside the 200 ms the hover has to last.
        centre = lambda box: (box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        on_link, away = centre(link.bounding_box()), centre(page.locator('h1').bounding_box())
        page.mouse.move(*on_link); page.mouse.move(*away)
        page.wait_for_timeout(350)
        expect(flyout).to_be_hidden()
        self.assertEqual(page.evaluate(peeks), 0)
        link.hover()
        expect(flyout).to_be_visible()
        expect(page.get_by_role('region', name='Watch later')).to_be_visible()
        expect(flyout.locator('.flyout-video')).to_have_count(2)
        self.assertEqual(page.evaluate('document.documentElement.hasAttribute("data-yt-multiselect-flyout")'), True)
        # It opens beside the entry it belongs to and stays inside the window.
        anchor, panel = link.bounding_box(), flyout.bounding_box()
        self.assertAlmostEqual(panel['x'], anchor['x'] + anchor['width'] + 8, delta=1)
        self.assertGreaterEqual(panel['y'], 8)
        self.assertLessEqual(panel['y'] + panel['height'], 850 - 8 + 1)
        # Moving from the entry into the flyout keeps it open.
        page.mouse.move(*centre(flyout.locator('.flyout-video').first.bounding_box()))
        page.wait_for_timeout(400)
        expect(flyout).to_be_visible()
        page.mouse.move(*away)
        expect(flyout).to_be_hidden()
        self.assertEqual(page.evaluate('document.documentElement.hasAttribute("data-yt-multiselect-flyout")'), False)
        # A second look within a minute reuses the answer.
        link.hover()
        expect(flyout.locator('.flyout-video')).to_have_count(2)
        self.assertEqual(page.evaluate(peeks), 1)
        # Another rail entry takes over at once; Playlists then shows its own list.
        page.locator('.yt-multiselect-sidebar-link[data-yt-multiselect-shortcut=playlists]').hover()
        expect(page.get_by_role('region', name='Playlists')).to_be_visible()
        self.assertEqual(flyout.locator('.flyout-row').evaluate_all('(rows) => rows.map(row => [row.getAttribute("href"), row.querySelector(".flyout-label").textContent, row.querySelector(".flyout-trailing")?.textContent ?? null])'),
            [['/playlist?list=PLdemo', 'Research notes', '12'], ['/playlist?list=PLother', 'Cooking', '1'], ['/feed/playlists', 'Show all', None]])
        page.locator('ytd-mini-guide-renderer a.native-link').first.hover()
        expect(flyout).to_be_hidden()
    def test_flyout_keyboard_closes_back_to_the_rail_and_rows_use_youtube_navigation(self):
        page = self.open_sidebar()
        link = page.locator('.yt-multiselect-sidebar-link[data-yt-multiselect-shortcut=playlists]')
        flyout = page.locator('.flyout')
        for key in ('Escape', 'ArrowLeft'):
            with self.subTest(key=key):
                link.focus()
                page.keyboard.press('ArrowRight')
                expect(flyout.locator('.flyout-row')).to_have_count(3)
                page.keyboard.press('ArrowUp')
                self.assertEqual(page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement.textContent'), 'Show all')
                page.keyboard.press(key)
                expect(flyout).to_be_hidden()
                self.assertEqual(page.evaluate('document.activeElement.dataset.ytMultiselectShortcut'), 'playlists')
        # Other keys on the rail are left to YouTube.
        page.keyboard.press('ArrowDown')
        expect(flyout).to_be_hidden()
        page.keyboard.press('ArrowRight')
        page.evaluate('document.addEventListener("yt-multiselect-navigate", event => { window.navigated = event.detail; history.pushState(null, "", event.detail); })')
        flyout.get_by_role('link', name='Research notes', exact=False).click()
        expect(flyout).to_be_hidden()
        self.assertEqual(page.evaluate('window.navigated'), f'http://127.0.0.1:{self.server.server_port}/playlist?list=PLdemo')
    def test_flyout_empty_and_failed_states_and_a_failure_is_not_cached(self):
        page = self.open_sidebar()
        flyout = page.locator('.flyout')
        page.evaluate('window.fixturePeek.PEEK = { ok: true, items: [] }')
        page.locator('.yt-multiselect-sidebar-link[data-yt-multiselect-shortcut=watchLater]').focus()
        page.keyboard.press('ArrowRight')
        expect(flyout.locator('.flyout-note')).to_have_text('No videos in Watch later.')
        expect(flyout.get_by_role('link', name='Show all', exact=True)).to_be_visible()
        page.keyboard.press('Escape')
        page.evaluate('window.fixturePeek.PLAYLIST_PEEK = () => ({ ok: false, error: "Sign in to YouTube before managing playlists." })')
        playlists = page.locator('.yt-multiselect-sidebar-link[data-yt-multiselect-shortcut=playlists]')
        playlists.focus()
        page.keyboard.press('ArrowRight')
        expect(flyout.locator('.flyout-note')).to_have_text('Couldn’t load Playlists.')
        expect(flyout.get_by_role('link', name='Playlists', exact=True)).to_be_focused()
        page.keyboard.press('Escape')
        # The next try asks again and shows the list.
        page.evaluate('window.fixturePeek.PLAYLIST_PEEK = { ok: true, playlists: [{ id: "PLdemo", title: "Research notes", count: "12 videos" }] }')
        page.keyboard.press('ArrowRight')
        expect(flyout.locator('.flyout-row')).to_have_count(2)
        self.assertEqual(page.evaluate('window.fixtureMessages.filter(type => type === "PLAYLIST_PEEK").length'), 2)
    def test_flyout_follows_the_page_theme(self):
        page = self.open_sidebar()
        link = page.locator('.yt-multiselect-sidebar-link[data-yt-multiselect-shortcut=watchLater]')
        colors = []
        for _ in range(2):
            link.focus()
            page.keyboard.press('ArrowRight')
            expect(page.locator('.flyout .flyout-video')).to_have_count(2)
            colors.append(page.locator('.flyout').evaluate('node => getComputedStyle(node).backgroundColor'))
            page.keyboard.press('Escape')
            page.locator('#theme').click()
            page.wait_for_function('document.querySelector("#yt-multiselect-tools").dataset.theme === (document.documentElement.hasAttribute("dark") ? "dark" : "light")')
        self.assertNotEqual(colors[0], colors[1])
    def test_feed_rerenders_wire_rows_promptly_without_rescanning_the_page(self):
        page = self.open_sidebar()
        page.locator('#yt-multiselect-toggle').click()
        scans = lambda: int(page.evaluate('document.documentElement.dataset.rowScans'))
        before = scans()
        # A hundred feed tiles arriving at once cost one pass, not one per tile.
        page.locator('#feed-render').click()
        page.wait_for_timeout(400)
        self.assertLessEqual(scans() - before, 2)
        # A row that keeps re-rendering is still wired while the renders go on,
        # and its twenty renders are batched into a few passes.
        settled = scans()
        page.locator('#burst').click()
        page.wait_for_function('document.documentElement.dataset.burstDone === "true"')
        self.assertLess(scans() - settled, 15)
        wired = page.evaluate('document.documentElement.dataset.firstWiredMs')
        self.assertTrue(wired and int(wired) < 600, wired)
        self.assertEqual(page.locator('#feed ytd-video-renderer .yt-multiselect-checkbox').count(), 1)
    def test_panel_cancel_returns_focus_to_the_menu_button(self):
        page = self.open_page()
        for item, heading in (('Sort playlist', 'Sort playlist'), ('Move in this playlist', None), ('Delete from playlist', None)):
            with self.subTest(item=item):
                if heading is None: page.locator('.yt-multiselect-checkbox').first.press('Space')
                if item.startswith('Delete'): page.locator('[data-action=delete]').press('Enter')
                else:
                    page.locator('[data-action=menu]').click()
                    page.get_by_role('menuitem', name=item, exact=False).press('Enter')
                cancel = page.locator('.panel').get_by_role('button', name='Cancel', exact=True)
                cancel.focus()
                page.keyboard.press('Enter')
                expect(page.locator('.panel')).to_be_hidden()
                self.assertEqual(page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement?.dataset.action ?? null'), 'menu')
                if heading is None: page.locator('.yt-multiselect-checkbox').first.press('Space')
    def test_notice_uses_the_available_width_on_a_narrow_screen(self):
        for width in (360, 320):
            with self.subTest(width=width):
                page = self.open_page(width)
                page.locator('.yt-multiselect-checkbox').first.press('Space')
                page.locator('[data-action=menu]').click()
                page.keyboard.press('Control+Shift+c')
                toast = page.locator('.toast')
                expect(toast).to_contain_text('1 video ready to copy to another playlist.')
                box = toast.bounding_box()
                # Centred, inside the screen, and as wide as its 12px margins allow before it wraps.
                self.assertAlmostEqual(box['x'] + box['width'] / 2, width / 2, delta=1)
                self.assertGreaterEqual(box['x'], 12 - 1)
                self.assertGreaterEqual(box['width'], width - 24 - 1)
                # The text keeps a readable measure beside its buttons instead of one word per line.
                self.assertGreaterEqual(toast.locator('.toast-message').bounding_box()['width'], 80)
    def test_short_notice_stays_as_narrow_as_its_text(self):
        page = self.open_page()
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=links]').click()
        box = page.locator('.toast').bounding_box()
        self.assertLess(box['width'], 460)
        self.assertAlmostEqual(box['x'] + box['width'] / 2, 640, delta=1)
    def test_card_click_tint_keyboard_focus_and_stable_menu(self):
        page = self.open_page()
        row = page.locator('ytd-playlist-video-renderer').first
        row.click()
        self.assertTrue(page.locator('.yt-multiselect-checkbox').first.is_checked())
        self.assertEqual(row.evaluate('node => getComputedStyle(node).backgroundColor'), 'rgba(62, 166, 255, 0.14)')
        page.locator('[data-action=menu]').click()
        page.evaluate('window.menuNode = document.querySelector("#yt-multiselect-tools").shadowRoot.querySelector(".menu button")')
        # An unrelated YouTube render must not replace a menu button mid-click.
        page.evaluate('document.querySelector(".summary").append(document.createElement("div"))')
        page.wait_for_timeout(250)
        self.assertTrue(page.evaluate('window.menuNode.isConnected'))
        page.keyboard.press('Control+Shift+c')
        expect(page.locator('.toast')).to_contain_text('ready to copy')
        self.assertFalse(page.locator('.yt-multiselect-checkbox').first.is_checked())
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        self.assertEqual(row.evaluate('node => getComputedStyle(node).outlineStyle'), 'solid')
    def test_selection_before_unindexed_playlist_read_stays_selected(self):
        page = self.browser.new_page(viewport={'width': 1280, 'height': 850})
        self.addCleanup(page.close)
        page.goto(f'http://127.0.0.1:{self.server.server_port}/tools/content-fixture.html?scenario=delayed-unindexed')
        page.locator('#yt-multiselect-toggle').click()
        page.locator('ytd-playlist-video-renderer').first.click()
        page.evaluate('window.fixtureReadReady = true')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Move to another playlist', exact=False).wait_for()
        expect(page.get_by_role('menuitem', name='Move to another playlist', exact=False)).to_be_enabled()
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 1)
        page.keyboard.press('Escape')
        page.locator('ytd-playlist-video-renderer').nth(2).click(modifiers=['Shift'])
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 3)
    def test_reader_recovery_reenables_current_playlist_actions(self):
        page = self.open_page(scenario='reader-recovery')
        page.locator('ytd-playlist-video-renderer').first.click()
        page.locator('[data-action=menu]').click()
        self.assertTrue(page.get_by_role('menuitem', name='Move to another playlist', exact=False).is_disabled())
        page.keyboard.press('Escape')
        page.get_by_role('button', name='Details', exact=True).click()
        page.get_by_role('button', name='Check playlist reader', exact=True).click()
        page.get_by_text('Watch later: Complete', exact=False).wait_for()
        page.keyboard.press('Escape')
        page.locator('[data-action=menu]').click()
        for action in ('Move to another playlist', 'Move in this playlist'):
            self.assertTrue(page.get_by_role('menuitem', name=action, exact=False).is_enabled())
        self.assertTrue(page.locator('[data-action=delete]').is_enabled())
    def test_keyboard_menu_dialog_and_focus_restore(self):
        page = self.open_page(390)
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=menu]').click()
        page.keyboard.press('End')
        self.assertIn('Invert selection', page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement.textContent'))
        page.keyboard.press('Home')
        self.assertIn('Move to another playlist', page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement.textContent'))
        page.keyboard.press('Escape')
        self.assertEqual(page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement.dataset.action'), 'menu')
        page.locator('[data-action=menu]').click()
        page.evaluate('() => { navigator.clipboard.writeText = async () => { throw new Error("Clipboard blocked"); }; }')
        page.get_by_role('menuitem', name='YT Summary', exact=False).click()
        expect(page.get_by_role('dialog')).to_be_visible()
        expect(page.get_by_role('textbox', name='YT Summary prompt')).to_have_value('/YT\nhttps://www.youtube.com/watch?v=abcdefghijk')
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 1)
        for _ in range(8):
            page.keyboard.press('Tab')
            self.assertTrue(page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement.closest(".dialog") !== null'))
        page.keyboard.press('Escape')
        self.assertEqual(page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement.dataset.action'), 'menu')
    def test_move_to_another_playlist_picks_directly_and_confirms_removal(self):
        page = self.open_page()
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Move to another playlist', exact=False).click()
        expect(page.locator('.panel h2')).to_have_text('Move 1 video to…')
        page.locator('.panel').get_by_role('button', name='Research notes', exact=True).click()
        expect(page.locator('.panel h2')).to_have_text('Finish moving?')
        self.assertEqual(page.locator('ytd-playlist-video-renderer').count(), 5)
        # Until it is finished, the bar offers the review instead of another save.
        page.keyboard.press('Escape')
        expect(page.locator('[data-action=save]')).to_have_text('Review')
        page.locator('[data-action=save]').click()
        page.get_by_role('button', name='Remove originals', exact=True).click()
        expect(page.locator('ytd-playlist-video-renderer')).to_have_count(4)
        expect(page.locator('[data-action=save]')).to_be_hidden()
    def test_reopening_selection_starts_empty_and_resets_shift_anchor(self):
        for exit_control in ('[data-action=close]', '#yt-multiselect-toggle'):
            with self.subTest(exit_control=exit_control):
                page = self.open_page()
                page.locator('ytd-playlist-video-renderer').first.click()
                page.locator(exit_control).click()
                page.locator('#yt-multiselect-toggle').click()
                expect(page.locator('.count')).to_contain_text('0 / 5 selected')
                self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 0)
                self.assertEqual(page.locator('.yt-multiselect-chosen').count(), 0)
                self.assertTrue(page.locator('[data-action=save]').is_disabled())
                self.assertTrue(page.locator('[data-action=links]').is_disabled())
                page.locator('ytd-playlist-video-renderer').nth(2).click(modifiers=['Shift'])
                self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 1)
                page.locator('[data-action=menu]').click()
                page.locator('[data-action=delete]').click()
                expect(page.get_by_role('button', name='Delete 1', exact=True)).to_be_visible()
                page.close()
    def test_navigation_clears_occurrences_and_deactivation_restores_native_rows(self):
        page = self.open_page()
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.evaluate('history.pushState(null, "", "?list=PLdemo"); document.dispatchEvent(new Event("yt-navigate-finish"))')
        self.assertEqual(page.locator('.yt-multiselect-checkbox').evaluate_all('(nodes) => nodes.filter(node => node.checked).length'), 0)
        page.locator('[data-action=close]').click()
        self.assertEqual(page.locator('.yt-multiselect-checkbox').count(), 0)
        self.assertEqual(page.locator('#yt-multiselect-spacer').count(), 0)
        self.assertEqual(page.locator('ytd-playlist-video-renderer[draggable=true]').count(), 5)
    def test_page_redraw_rereads_and_drops_videos_it_no_longer_lists(self):
        page = self.open_page()
        for row in (0, 1): page.locator('.yt-multiselect-checkbox').nth(row).press('Space')
        # As "Hide unavailable videos" does: same address, one video fewer, navigation finishes.
        page.evaluate('fixtureItems.splice(0, 1); document.querySelector("ytd-playlist-video-renderer").remove(); document.dispatchEvent(new Event("yt-navigate-finish"))')
        expect(page.locator('.count')).to_have_text('1 / 4 selected')
    def test_canceled_and_failed_actions_keep_selection_for_retry(self):
        page = self.open_page()
        page.locator('ytd-playlist-video-renderer').first.click()
        page.locator('[data-action=menu]').click()
        page.locator('[data-action=delete]').click()
        page.keyboard.press('Escape')
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 1)
        page.evaluate('''() => {
            const original = chrome.runtime.sendMessage;
            chrome.runtime.sendMessage = message => message.type === 'SORT'
                ? Promise.resolve({ok: false, error: 'Synthetic sort failure'}) : original(message);
        }''')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort selected videos', exact=False).click()
        page.get_by_role('button', name='Sort', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Couldn’t complete this step')
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 1)
    def test_closing_the_save_prompt_keeps_videos_and_leaves_no_pending_move(self):
        closers = {
            'keep': lambda page: page.locator('.panel').get_by_role('button', name='Keep here', exact=True).click(),
            'close': lambda page: page.get_by_role('button', name='Close and keep videos here', exact=True).click(),
            'escape': lambda page: page.keyboard.press('Escape'),
            'outside': lambda page: page.locator('.summary h1').click(),
            'row': lambda page: page.locator('ytd-playlist-video-renderer').nth(3).click(),
            'menu': lambda page: page.locator('[data-action=menu]').click(),
            'exit': lambda page: page.locator('[data-action=close]').click(),
        }
        for name, close in closers.items():
            with self.subTest(close=name):
                page = self.open_page()
                page.locator('.yt-multiselect-checkbox').first.press('Space')
                page.locator('[data-action=save]').click()
                page.get_by_role('button', name='Research notes', exact=True).click()
                expect(page.locator('.panel')).to_contain_text('Also remove this video from Watch later?')
                self.assertEqual(page.evaluate('fixtureStorage.activeJob.phase'), 'ready_to_remove')
                close(page)
                expect(page.locator('.panel')).to_be_hidden()
                # Every way of closing the prompt means "keep them here": no move stays pending.
                page.wait_for_function('fixtureStorage.activeJob === null', timeout=3000)
                self.assertEqual(page.evaluate('window.fixtureDismissed'), 1)
                self.assertEqual(page.locator('ytd-playlist-video-renderer').count(), 5)
                if name != 'exit': expect(page.locator('.toast')).to_contain_text('1 video kept here')
                page.close()
    def test_operation_after_escaping_the_save_prompt_is_not_blocked(self):
        page = self.open_page()
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=save]').click()
        page.get_by_role('button', name='Research notes', exact=True).click()
        expect(page.locator('.panel')).to_contain_text('Also remove this video')
        page.keyboard.press('Escape')
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=menu]').click()
        page.locator('[data-action=delete]').click()
        page.get_by_role('button', name='Delete 1', exact=True).click()
        page.wait_for_function('document.querySelectorAll("ytd-playlist-video-renderer").length === 4', timeout=3000)
    def test_save_prompt_remove_runs_the_verified_removal_without_dismissing(self):
        page = self.open_page()
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=save]').click()
        page.get_by_role('button', name='Research notes', exact=True).click()
        # Save reviews the pending move, and this prompt already is that review.
        page.locator('[data-action=save]').click()
        expect(page.locator('.panel')).to_contain_text('Also remove this video')
        self.assertEqual(page.evaluate('fixtureStorage.activeJob.phase'), 'ready_to_remove')
        page.get_by_role('button', name='Remove from Watch later', exact=True).click()
        page.wait_for_function('document.querySelectorAll("ytd-playlist-video-renderer").length === 4')
        expect(page.locator('.toast')).to_contain_text('Moved to Research notes')
        self.assertIsNone(page.evaluate('window.fixtureDismissed ?? null'))
        self.assertIsNone(page.evaluate('fixtureStorage.activeJob'))
    def test_full_storage_leads_to_history_that_can_be_cleared_after_confirming(self):
        page = self.open_page()
        page.evaluate('''() => {
            const past = id => ({id, kind: 'remove', phase: 'completed', sourceId: 'WL', createdAt: Date.now(), items: [fixtureItems[0]], sourceBefore: {playlistId: 'WL', title: 'Watch later', items: fixtureItems}});
            fixtureStorage.history = [past('past-1'), past('past-2')];
            const original = chrome.runtime.sendMessage;
            chrome.runtime.sendMessage = message => message.type === 'SORT'
                ? Promise.resolve({ok: false, error: 'Storage is full. Clear the operation history, then try again.'}) : original(message);
        }''')
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort selected videos', exact=False).click()
        page.get_by_role('button', name='Sort', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Storage is full.')
        review = page.get_by_role('button', name='Review history', exact=True)
        review.focus()
        page.keyboard.press('Enter')
        dialog = page.get_by_role('dialog')
        expect(dialog.locator('.saved')).to_have_count(2)
        # Cancelling the confirmation deletes nothing.
        dialog.get_by_role('button', name='Clear history', exact=True).click()
        expect(dialog).to_contain_text('2 past operations and their backups will be deleted from this browser. Playlists are not changed.')
        dialog.get_by_role('button', name='Cancel', exact=True).click()
        expect(dialog).to_be_hidden()
        self.assertEqual(page.evaluate('fixtureStorage.history.length'), 2)
        self.assertEqual(page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement.textContent'), 'Review history')
        # Keyboard only: open, confirm, and land back on the control that opened the dialog.
        page.keyboard.press('Enter')
        page.get_by_role('button', name='Clear history', exact=True).focus()
        page.keyboard.press('Enter')
        expect(dialog).to_have_attribute('aria-label', 'Clear history?')
        # A real reply takes long enough for the browser to drop focus from the disabled button.
        page.evaluate('''() => {
            const original = chrome.runtime.sendMessage;
            chrome.runtime.sendMessage = async message => {
                if (message.type === 'CLEAR_HISTORY') await new Promise(resolve => setTimeout(resolve, 150));
                return original(message);
            };
        }''')
        page.get_by_role('button', name='Clear', exact=True).focus()
        page.keyboard.press('Enter')
        expect(dialog).to_contain_text('No saved operations yet.')
        self.assertEqual(page.evaluate('[fixtureStorage.history.length, window.fixtureCleared]'), [0, 1])
        self.assertEqual(dialog.get_by_role('button', name='Clear history', exact=True).count(), 0)
        page.keyboard.press('Escape')
        expect(dialog).to_be_hidden()
        self.assertEqual(page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement.textContent'), 'Review history')
        # The failed sort left the selection in place for a retry.
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 1)
    def test_watch_later_header_has_quick_sync_and_an_in_page_panel(self):
        page = self.open_page()
        page.locator('#yt-multiselect-toggle').click()  # Both actions work with selection off.
        page.evaluate('''() => {
            window.wlMessages = [];
            const original = chrome.runtime.sendMessage;
            chrome.runtime.sendMessage = message => {
                if (message.type === 'WL_QUICK_SYNC') { window.wlMessages.push(message.type); return Promise.resolve(window.wlReply || {ok: true, started: true, added: 3, errors: []}); }
                return original(message);
            };
            chrome.runtime.getURL = path => 'about:blank#' + path;  // the fixture has no extension origin
        }''')
        quick = page.get_by_role('button', name='Sync Watch Later now', exact=True)
        self.assertTrue(quick.is_enabled())  # available with nothing selected
        self.assertTrue(page.locator('#yt-watch-later-controls').evaluate('node => node.nextElementSibling.id === "yt-multiselect-toggle"'))
        quick.click()
        self.assertEqual(page.evaluate('window.wlMessages'), ['WL_QUICK_SYNC'])
        expect(page.locator('.toast')).to_contain_text('Added 3 new videos to Watch Later')
        expect(page.get_by_role('dialog')).to_have_count(0)
        page.evaluate('window.wlReply = {ok:true, started:true, needsSources:true}')
        quick.click()
        expect(page.locator('.toast')).to_contain_text('Use the settings side')
        expect(page.get_by_role('dialog')).to_have_count(0)
        sync_requests = page.evaluate('window.wlMessages.length')
        # The sync panel opens inside the page (a dialog with an embedded frame), never a new browser window.
        pages_before = len(page.context.pages)
        page.get_by_role('button', name='Configure Watch Later sync', exact=True).click()
        expect(page.get_by_role('dialog')).to_be_visible()
        self.assertEqual(page.evaluate('window.wlMessages.length'), sync_requests)
        self.assertEqual(page.locator('iframe.wl-frame').count(), 1)
        self.assertIn('popup.html?embed=1', page.locator('iframe.wl-frame').get_attribute('src'))
        self.assertEqual(len(page.context.pages), pages_before)
        page.keyboard.press('Escape')
        self.assertEqual(page.evaluate('document.activeElement.id'), 'yt-watch-later-config')
        # Rebuilding the masthead moves the existing control without duplicating it.
        page.evaluate('document.querySelector("ytd-masthead #end").replaceChildren(document.createElement("div"))')
        expect(page.locator('#yt-watch-later-controls')).to_have_count(1)
        expect(page.locator('#yt-multiselect-toggle')).to_have_count(1)
    def test_watch_later_split_control_fits_half_screen_without_overlapping_microphone(self):
        for width in (960, 840, 720):
            for theme in ('light', 'dark'):
                with self.subTest(width=width, theme=theme):
                    page = self.open_page(width, theme)
                    # Model a constrained native masthead end and its adjacent microphone.
                    page.add_style_tag(content='''
                        ytd-masthead{display:flex;align-items:center;box-sizing:border-box}
                        ytd-masthead #end{width:225px;flex-shrink:1;float:none}
                        #fixture-center{display:flex;justify-content:flex-end;flex:1 1 auto;min-width:0}
                        #fixture-mic{width:44px;height:44px;flex:none}
                    ''')
                    page.evaluate('''() => {
                        const center = document.createElement('div'); center.id = 'fixture-center';
                        const mic = document.createElement('button'); mic.id = 'fixture-mic'; mic.textContent = 'Mic';
                        center.append(mic); document.querySelector('ytd-masthead').insertBefore(center, document.querySelector('ytd-masthead #end'));
                    }''')
                    mic = page.locator('#fixture-mic').bounding_box()
                    sync = page.locator('#yt-watch-later-sync').bounding_box()
                    config = page.locator('#yt-watch-later-config').bounding_box()
                    toggle = page.locator('#yt-multiselect-toggle').bounding_box()
                    self.assertLessEqual(mic['x'] + mic['width'], sync['x'])
                    self.assertLessEqual(sync['x'] + sync['width'], config['x'])
                    self.assertLessEqual(config['x'] + config['width'], toggle['x'])
                    self.assertEqual(page.locator('#yt-watch-later-sync span').evaluate('node => getComputedStyle(node).display'), 'none')
                    self.assertEqual(sync['width'], 44)
                    self.assertEqual(config['width'], 44)
                    self.assertLessEqual(toggle['x'] + toggle['width'], width)
                    page.close()
    def test_sort_updates_in_place_and_clears_selection(self):
        page = self.open_page()
        # A non-consecutive selection exercises the new selected-only sort path.
        page.locator('.yt-multiselect-checkbox').nth(1).press('Space')
        page.locator('.yt-multiselect-checkbox').nth(3).press('Space')
        page.evaluate('scrollTo(0, 100)')
        scroll = page.evaluate('scrollY')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort selected videos', exact=False).click()
        page.locator('#sort-by').select_option('title')
        page.locator('#sort-direction').select_option('ascending')
        page.evaluate('window.keptPage = true')
        page.get_by_role('button', name='Sort', exact=True).click()
        page.wait_for_function('document.querySelector("#video-title").textContent === "A calmer workflow"')
        self.assertTrue(page.evaluate('window.keptPage'))
        self.assertEqual(page.locator('#video-title').first.text_content(), 'A calmer workflow')
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 0)
        self.assertEqual(page.locator('ytd-playlist-video-renderer').evaluate_all('(rows) => rows.map(row => row.querySelector("#video-title").textContent)'), ['A calmer workflow', 'Learning every day', 'Building useful tools', 'Making room for ideas', 'Small changes that help'])
        self.assertAlmostEqual(page.evaluate('scrollY'), scroll, delta=1)
    def test_late_copy_is_checked_without_replaying_adds(self):
        page = self.open_page(scenario='late-copy')
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=save]').click()
        page.get_by_role('button', name='Research notes', exact=True).click()
        page.wait_for_function('document.querySelector("#results").textContent.includes("No adds replayed")')
        self.assertIn('No adds replayed', page.locator('#results').text_content())
    def test_real_extension_loads_worker_and_styles_on_youtube_origin(self):
        root = str(Path(__file__).resolve().parents[1])
        with tempfile.TemporaryDirectory() as profile:
            context = self.playwright.chromium.launch_persistent_context(
                profile, channel='chromium', headless=True,
                args=[f'--disable-extensions-except={root}', f'--load-extension={root}'],
                ignore_default_args=['--disable-extensions'])
            try:
                if not context.service_workers: context.wait_for_event('serviceworker')
                self.assertTrue(context.service_workers[0].url.endswith('/src/background.js'))
                page = context.new_page()
                html = """<html dark><head><style>
                    body{margin:0;background:#0f0f0f;color:#fff}ytd-masthead{display:block;height:56px}
                    #end{display:flex}main{padding:20px}ytd-playlist-video-renderer{display:block;min-height:80px}
                    </style></head><body><ytd-masthead><div id="end"><div id="buttons"></div></div></ytd-masthead>
                    <main><ytd-playlist-video-renderer><a id="video-title" href="/watch?v=abcdefghijk&list=WL&index=1">Video</a></ytd-playlist-video-renderer></main></body></html>"""
                page.route('https://www.youtube.com/**', lambda route: route.fulfill(body=html, content_type='text/html'))
                page.goto('https://www.youtube.com/playlist?list=WL')
                open_pages = len(context.pages)  # persistent contexts also start with about:blank
                page.locator('#yt-multiselect-toggle').click()
                page.wait_for_function('document.querySelector("#yt-multiselect-tools").shadowRoot.adoptedStyleSheets.length > 0')
                self.assertEqual(page.locator('.bar').bounding_box()['height'], 56)
                checkbox = page.locator('.yt-multiselect-checkbox').first
                self.assertEqual(checkbox.bounding_box()['width'], 1)
                checkbox.press('Space')
                self.assertTrue(page.locator('[data-action=links]').is_enabled())
                self.assertTrue(page.locator('[data-action=save]').is_enabled())
                # There is no signed-in context in this synthetic page; edits fail closed.
                page.locator('[data-action=menu]').click()
                self.assertTrue(page.locator('[data-action=delete]').is_disabled())
                # The Watch Later panel is the extension's own page, embedded in YouTube through web_accessible_resources.
                page.keyboard.press('Escape')
                page.get_by_role('button', name='Configure Watch Later sync', exact=True).click()
                popup = page.wait_for_selector('iframe.wl-frame').content_frame()
                popup.get_by_role('heading', name='Sync to Watch Later').wait_for()
                self.assertFalse(popup.locator('#toggle').is_visible())
                self.assertTrue(popup.get_by_label('Add a playlist by URL or ID').is_visible())
                popup.get_by_role('button', name='Load my playlists', exact=True).click()
                expect(popup.locator('#load-note')).to_contain_text('signed in')
                # Escape removes this iframe on keydown. A real key press then sends keyup to the
                # removed frame and, on Linux CI, never returns (Keyboard.press has no timeout).
                # Dispatch only the keydown the panel listens for; this call is bounded.
                field = popup.get_by_label('Add a playlist by URL or ID')
                field.focus()
                field.dispatch_event('keydown', {'key': 'Escape'})
                expect(page.get_by_role('dialog')).to_be_hidden()
                self.assertEqual(page.evaluate('document.activeElement.id'), 'yt-watch-later-config')
                self.assertEqual(len(context.pages), open_pages)
            finally: context.close()
    def test_real_extension_popup_renders_adds_source_and_toggle_hint(self):
        root = str(Path(__file__).resolve().parents[1])
        with tempfile.TemporaryDirectory() as profile:
            context = self.playwright.chromium.launch_persistent_context(
                profile, channel='chromium', headless=True,
                args=[f'--disable-extensions-except={root}', f'--load-extension={root}'],
                ignore_default_args=['--disable-extensions'])
            try:
                if not context.service_workers: context.wait_for_event('serviceworker')
                extension_id = context.service_workers[0].url.split('/')[2]
                page = context.new_page()
                errors = []; page.on('pageerror', lambda e: errors.append(str(e)))
                page.set_viewport_size({'width': 380, 'height': 700})
                page.goto(f'chrome-extension://{extension_id}/src/popup.html')
                self.assertTrue(page.get_by_role('button', name='Open YouTube').is_visible())
                expect(page.locator('#picker')).to_be_hidden()
                page.get_by_label('Add a playlist by URL or ID').fill('https://www.youtube.com/playlist?list=PLabcdefghij1')
                page.get_by_role('button', name='Add', exact=True).click()
                page.wait_for_function('document.querySelectorAll("#list input:checked").length === 1')
                page.get_by_label('Add a playlist by URL or ID').fill('https://example.com/playlist?list=PLabcdefghij2')
                page.get_by_role('button', name='Add', exact=True).click()
                self.assertTrue(page.locator('#add-error').is_visible())
                stored = page.evaluate('chrome.storage.local.get("watchLaterSources")')
                self.assertEqual([s['id'] for s in stored['watchLaterSources']], ['PLabcdefghij1'])
                page.reload()
                expect(page.locator('#settings')).to_be_hidden()
                expect(page.get_by_role('button', name='Sync now', exact=True)).to_be_enabled()
                page.get_by_role('button', name='Playlists', exact=True).click()
                expect(page.get_by_label('Add a playlist by URL or ID')).to_be_visible()
                self.assertEqual(page.evaluate('document.documentElement.scrollWidth'), 380)
                self.assertEqual(errors, [])
            finally: context.close()
    def test_group_drag_and_native_drag_after_deactivation(self):
        page = self.open_page()
        page.locator('.yt-multiselect-checkbox').nth(0).press('Space')
        page.locator('.yt-multiselect-checkbox').nth(2).press('Space')
        page.evaluate('window.keptPage = true')
        page.evaluate("""() => {
                const rows = document.querySelectorAll('ytd-playlist-video-renderer'), transfer = new DataTransfer();
                rows[0].dispatchEvent(new DragEvent('dragstart', {bubbles:true,cancelable:true,dataTransfer:transfer}));
                const bounds = rows[4].getBoundingClientRect();
                rows[4].dispatchEvent(new DragEvent('dragover', {bubbles:true,cancelable:true,dataTransfer:transfer,clientY:bounds.bottom-2}));
                rows[4].dispatchEvent(new DragEvent('drop', {bubbles:true,cancelable:true,dataTransfer:transfer,clientY:bounds.bottom-2}));
            }""")
        page.wait_for_function('document.querySelector("ytd-playlist-video-renderer").dataset.occurrence === "two"')
        self.assertTrue(page.evaluate('window.keptPage'))
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 0)
        self.assertEqual(page.locator('ytd-playlist-video-renderer').evaluate_all('(rows) => rows.map(row => row.dataset.occurrence)'), ['two', 'four', 'five', 'one', 'three'])
        page.locator('[data-action=close]').click()
        page.evaluate("""() => {
            const rows = document.querySelectorAll('ytd-playlist-video-renderer'), transfer = new DataTransfer();
            rows[0].dispatchEvent(new DragEvent('dragstart', {bubbles:true,cancelable:true,dataTransfer:transfer}));
            rows[4].dispatchEvent(new DragEvent('drop', {bubbles:true,cancelable:true,dataTransfer:transfer}));
        }""")
        self.assertEqual(page.locator('#results').text_content(), 'Native single-video move completed.')
    def test_refresh_fallback_keeps_page_and_disables_stale_editing(self):
        page = self.open_page(scenario='view-fallback')
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.evaluate('window.keptPage = true')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort selected videos', exact=False).click()
        page.get_by_role('button', name='Sort', exact=True).click()
        page.get_by_role('button', name='Refresh', exact=True).wait_for()
        self.assertTrue(page.evaluate('window.keptPage'))
        self.assertEqual(page.locator('#video-title').first.text_content(), 'Building useful tools')
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=menu]').click()
        self.assertTrue(page.locator('[data-action=delete]').is_disabled())
    def test_delete_updates_rows_without_reload(self):
        page = self.open_page()
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.evaluate('window.keptPage = true')
        page.locator('[data-action=menu]').click()
        page.locator('[data-action=delete]').click()
        page.get_by_role('button', name='Delete 1', exact=True).click()
        page.wait_for_function('document.querySelectorAll("ytd-playlist-video-renderer").length === 4')
        self.assertTrue(page.evaluate('window.keptPage'))
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 0)
    def delete_rows(self, page, indexes):
        for index in indexes: page.locator('.yt-multiselect-checkbox').nth(index).press('Space')
        page.locator('[data-action=menu]').click()
        page.locator('[data-action=delete]').click()
        page.get_by_role('button', name=f'Delete {len(indexes)}', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Videos deleted from playlist.')
    def focused(self, page, expression):
        return page.evaluate(f'(() => {{ const node = document.querySelector("#yt-multiselect-tools").shadowRoot.activeElement; return node && node.{expression}; }})()')
    def test_undo_delete_from_the_notice_states_the_numbers_first(self):
        page = self.open_page()
        # Of the four deleted: one was unavailable, one repeats a video that stays.
        self.reopen_with(page, 'fixtureItems[1].videoId = fixtureItems[0].videoId; fixtureItems[2].playable = false')
        self.delete_rows(page, [1, 2, 3, 4])
        page.locator('.toast').get_by_role('button', name='Undo', exact=True).press('Enter')
        dialog = page.get_by_role('dialog')
        expect(dialog).to_have_attribute('aria-label', 'Undo last delete?')
        expect(dialog).to_contain_text('2 of the 4 deleted videos go back to their earlier places.')
        expect(dialog).to_contain_text('1 cannot come back: the video was already unavailable when deleted.')
        expect(dialog).to_contain_text('1 was an extra copy. Each video comes back once at most, and not at all if the playlist still has it.')
        expect(dialog).to_contain_text('the original date is lost')
        self.assertIsNone(page.evaluate('window.fixtureUndoRequest ?? null'))
        dialog.get_by_role('button', name='Undo delete', exact=True).press('Enter')
        toast = page.locator('.toast')
        expect(toast).to_contain_text('Both videos are back. Refresh to see them.')
        expect(toast.get_by_role('button', name='Refresh', exact=True)).to_be_visible()
        # There is no undo of an undo.
        self.assertEqual(toast.get_by_role('button', name='Undo', exact=True).count(), 0)
        self.assertEqual(page.evaluate('window.fixtureUndoRequest'), {'type': 'UNDO_DELETE', 'playlistId': 'WL', 'jobId': 'fixture-job', 'expectedFingerprint': 'demo'})
        self.assertEqual(page.evaluate('fixtureItems.map(item => item.setVideoId)'), ['one', 'back-four', 'back-five'])
    def test_undo_delete_from_the_menu_by_keyboard_returns_focus_when_cancelled(self):
        page = self.open_page(390)
        self.delete_rows(page, [1])
        undo = page.get_by_role('menuitem', name='Undo last delete', exact=False)
        page.locator('[data-action=menu]').click()
        expect(undo).to_be_enabled()
        undo.press('Enter')
        dialog = page.get_by_role('dialog')
        expect(dialog).to_contain_text('The deleted video goes back to its earlier place.')
        page.keyboard.press('Escape')
        expect(dialog).to_have_count(0)
        self.assertEqual(self.focused(page, 'dataset.action'), 'menu')
        page.locator('[data-action=menu]').click()
        undo.press('Enter')
        page.keyboard.press('Shift+Tab')
        self.assertEqual(self.focused(page, 'textContent'), 'Undo delete')
        page.keyboard.press('Enter')
        expect(page.locator('.toast')).to_contain_text('The video is back. Refresh to see it.')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).wait_for()
        self.assertEqual(undo.count(), 0)
    def test_undo_dialog_opened_from_a_notice_that_has_gone_returns_focus_to_the_toolbar(self):
        page = self.open_page()
        self.delete_rows(page, [1])
        page.locator('.toast').get_by_role('button', name='Undo', exact=True).press('Enter')
        page.evaluate('document.querySelector("#yt-multiselect-tools").shadowRoot.querySelector(".toast").hidden = true')
        page.keyboard.press('Escape')
        self.assertEqual(self.focused(page, 'dataset.action'), 'menu')
    def test_undo_delete_where_the_playlist_cannot_be_reordered_says_where_the_videos_go(self):
        page = self.open_page(scenario='no-reorder')
        self.delete_rows(page, [0, 1])
        page.locator('.toast').get_by_role('button', name='Undo', exact=True).click()
        expect(page.get_by_role('dialog')).to_contain_text('Both deleted videos go back to where YouTube puts newly added ones, because it does not allow this playlist to be reordered.')
        page.get_by_role('button', name='Undo delete', exact=True).click()
        expect(page.locator('.toast')).to_contain_text('Both videos are back, where YouTube puts newly added ones.')
    def test_deleting_only_extra_copies_or_unavailable_videos_offers_no_undo(self):
        page = self.open_page()
        self.reopen_with(page, 'fixtureItems[1].videoId = fixtureItems[0].videoId; fixtureItems[2].playable = false')
        self.delete_rows(page, [1, 2])
        self.assertEqual(page.locator('.toast').get_by_role('button', name='Undo', exact=True).count(), 0)
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Sort playlist', exact=False).wait_for()
        self.assertEqual(page.get_by_role('menuitem', name='Undo last delete', exact=False).count(), 0)
    def test_undo_delete_refusal_is_shown_as_it_is(self):
        page = self.open_page()
        self.delete_rows(page, [1])
        page.locator('.toast').get_by_role('button', name='Undo', exact=True).click()
        page.evaluate('window.fixtureUndoAnswer = {ok: false, error: "Nothing was put back: this playlist changed after the delete. The videos and the backup stay in the history."}')
        page.get_by_role('button', name='Undo delete', exact=True).click()
        expect(page.locator('.toast .toast-message')).to_have_text('Nothing was put back: this playlist changed after the delete. The videos and the backup stay in the history.')
        self.assertEqual(page.locator('.toast').get_attribute('role'), 'alert')
        expect(page.get_by_role('dialog')).to_have_count(0)
        page.evaluate('window.fixtureUndoAnswer = {ok: false, error: "Nothing was put back: the extension’s storage is full."}; fixtureStorage.history = [{id: "fixture-job", kind: "remove", createdAt: Date.now(), items: [fixtureItems[0]]}]')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Undo last delete', exact=False).click()
        page.get_by_role('button', name='Undo delete', exact=True).click()
        page.locator('.toast').get_by_role('button', name='Review history', exact=True).click()
        # Clearing the history is what would make the undo impossible, so it says so.
        page.get_by_role('button', name='Clear history', exact=True).click()
        expect(page.get_by_role('dialog')).to_contain_text('The last delete can then no longer be undone.')
    def test_stopping_an_undo_delete_reports_what_is_back_and_offers_no_removal(self):
        page = self.open_page(320, scenario='stop')
        self.delete_rows(page, [0, 1, 2])
        page.locator('.toast').get_by_role('button', name='Undo', exact=True).click()
        page.get_by_role('button', name='Undo delete', exact=True).click()
        stop = page.get_by_role('button', name='Stop after current batch', exact=True)
        stop.wait_for()
        page.evaluate('setActiveJob({...fixtureStorage.activeJob, copied: ["one", "two"]})')
        expect(page.locator('.count')).to_have_text('Restoring 2 / 3')
        stop.click()
        expect(page.locator('.toast')).to_contain_text('Undo stopped. 2 of 3 videos are back, but not in place yet. Nothing was removed.')
        page.locator('.toast').get_by_role('button', name='Review', exact=True).click()
        card = page.get_by_role('dialog').locator('.saved').first
        expect(card.locator('strong')).to_have_text('Undo delete · 3 videos')
        expect(card).to_contain_text('2 of 3 videos are back, but not in place yet. Nothing was removed.')
        expect(card.get_by_role('button', name='Close saved operation', exact=True)).to_be_visible()
        self.assertEqual(card.get_by_role('button', name='Review removal', exact=True).count(), 0)
        self.assertNotIn('riginal', card.inner_text())
    def test_an_undo_delete_that_fails_midway_opens_its_own_review(self):
        page = self.open_page()
        self.delete_rows(page, [0, 1, 2])
        page.locator('.toast').get_by_role('button', name='Undo', exact=True).click()
        page.evaluate('''() => {
            setActiveJob({id: 'fixture-undo', kind: 'restore', step: 'order', phase: 'interrupted', sourceId: 'WL', targetId: 'WL', items: [1, 2, 3], itemCount: 3, copied: ['one', 'two', 'three'], missing: [], error: 'Playlist order could not be verified.'});
            window.fixtureUndoAnswer = {ok: false, error: 'Playlist order could not be verified.', jobId: 'fixture-undo'};
        }''')
        page.get_by_role('button', name='Undo delete', exact=True).click()
        panel = page.locator('.panel')
        expect(panel).to_contain_text('Undo stopped')
        expect(panel).to_contain_text('All 3 videos are back in the playlist. Restoring their places stopped before it finished.')
        self.assertEqual(panel.get_by_role('button', name='Check again', exact=True).count(), 0)
        # Save leads to the same review, never to a removal or a new save.
        page.locator('.summary h1').click()
        page.locator('[data-action=save]').click()
        expect(panel).to_contain_text('Undo stopped')
        panel.get_by_role('button', name='Close saved operation', exact=True).click()
        page.wait_for_function('fixtureStorage.activeJob === null')
        # The page still shows the playlist without them, so editing waits for a refresh.
        page.locator('[data-action=menu]').click()
        expect(page.get_by_role('menuitem', name='Sort playlist', exact=False)).to_be_disabled()
    def test_an_undo_delete_without_an_answer_does_not_say_the_videos_are_missing(self):
        page = self.open_page()
        self.delete_rows(page, [0, 1])
        page.locator('.toast').get_by_role('button', name='Undo', exact=True).click()
        page.evaluate('''() => {
            setActiveJob({id: 'fixture-undo', kind: 'restore', step: 'add', phase: 'interrupted', intent: {kind: 'add_batch'}, sourceId: 'WL', targetId: 'WL', items: [1, 2], itemCount: 2, copied: [], missing: [], error: 'Outcome unknown.'});
            window.fixtureUndoAnswer = {ok: false, error: 'Outcome unknown.', jobId: 'fixture-undo'};
        }''')
        page.get_by_role('button', name='Undo delete', exact=True).click()
        expect(page.locator('.panel')).to_contain_text('YouTube did not confirm the last request, so it is not known whether any of the videos are back. Nothing was removed.')
    def test_a_long_name_without_spaces_stays_inside_the_panel_and_the_notice(self):
        name = 'W' * 150
        for answer in ('yes', 'lost', 'unverified'):
            page = self.open_page(320)
            if answer == 'unverified':
                page.evaluate('''title => { fixtureStorage.activeJob = {id: 'long', kind: 'move', phase: 'interrupted', sourceId: 'WL', targetId: 'PLnew', targetBefore: {title}, created: {title}, items: [fixtureItems[0]], copied: [], removed: []}; }''', name)
                page.locator('.yt-multiselect-checkbox').first.press('Space')
                page.locator('[data-action=save]').click()
            else:
                page.evaluate('answer => { window.fixtureCreate = answer; }', answer)
                field = self.open_new_playlist(page, (0,)); field.fill(name); field.press('Enter')
            panel = page.locator('.panel')
            expect(panel).to_contain_text(name)
            self.assertLessEqual(panel.evaluate('node => node.scrollWidth - node.clientWidth'), 0, answer)
            for control in panel.locator('button,a').all():
                box = control.bounding_box()
                self.assertGreaterEqual(box['x'], 0); self.assertLessEqual(box['x'] + box['width'], 320, answer)
            if answer != 'yes':
                panel.get_by_role('button', name='Details', exact=True).click()
                dialog = page.get_by_role('dialog'); expect(dialog).to_contain_text(name)
                self.assertLessEqual(dialog.evaluate('node => node.scrollWidth - node.clientWidth'), 0, answer)
                continue
            panel.get_by_role('button', name='Close and keep videos here', exact=True).click()
            toast = page.locator('.toast'); expect(toast).to_contain_text(name)
            self.assertLessEqual(toast.evaluate('node => node.scrollWidth - node.clientWidth'), 0)
            for control in toast.locator('button,a').all():
                box = control.bounding_box()
                self.assertGreaterEqual(box['x'], 0); self.assertLessEqual(box['x'] + box['width'], 320)
    def open_new_playlist(self, page, rows=(0, 1)):
        for index in rows: page.locator('.yt-multiselect-checkbox').nth(index).press('Space')
        page.locator('[data-action=save]').click()
        page.get_by_role('button', name='Research notes', exact=True).wait_for()
        page.get_by_role('button', name='New playlist…', exact=True).press('Enter')
        return page.get_by_role('textbox', name='Name of the new playlist', exact=True)
    def test_new_playlist_by_move_asks_a_name_then_offers_to_remove_the_originals(self):
        page = self.open_page()
        name = self.open_new_playlist(page)
        expect(name).to_be_focused()
        panel = page.locator('.panel')
        expect(panel).to_contain_text('The playlist is private: only you can see it.')
        # A missing or overlong name is explained beside the field, and nothing is sent.
        name.press('Enter')
        expect(panel.get_by_role('alert')).to_have_text('Enter a name.')
        self.assertEqual(name.get_attribute('aria-invalid'), 'true')
        name.fill('x' * 151)
        expect(panel.locator('#new-playlist-problem')).to_be_hidden()
        page.get_by_role('button', name='Create and save', exact=True).click()
        expect(panel.get_by_role('alert')).to_have_text('Use 150 characters or fewer. This name has 151.')
        expect(name).to_be_focused()
        self.assertIsNone(page.evaluate('window.fixtureCreates ?? null'))
        # A second Enter while the first is under way sends nothing more.
        name.fill('  Road trip ')
        name.evaluate('node => { node.form.requestSubmit(); node.form.requestSubmit(); }')
        expect(panel).to_contain_text('Also remove these 2 videos from Watch later?')
        expect(panel).to_contain_text('Saved to Road trip')
        self.assertEqual(page.evaluate('window.fixtureCreates'), [{'type': 'TRANSFER', 'playlistId': 'WL', 'keys': ['one', 'two'], 'expectedFingerprint': 'demo', 'kind': 'move', 'newTitle': 'Road trip', 'pickerVideoId': 'abcdefghijk'}])
        page.get_by_role('button', name='Remove from Watch later', exact=True).click()
        page.wait_for_function('document.querySelectorAll("ytd-playlist-video-renderer").length === 3')
        expect(page.locator('.toast')).to_contain_text('Moved to Road trip.')
        expect(page.locator('.toast').get_by_role('link', name='Go to Road trip', exact=True)).to_have_attribute('href', '/playlist?list=PLnew')
    def test_new_playlist_by_copy_from_a_saved_selection_shows_its_name_and_link(self):
        page = self.open_page()
        self.reopen_with(page, 'fixtureItems[1].playable = false')
        for index in (0, 1, 2): page.locator('.yt-multiselect-checkbox').nth(index).press('Space')
        page.locator('[data-action=menu]').click()
        page.keyboard.press('Control+Shift+c')
        page.get_by_role('button', name='Choose playlist', exact=True).click()
        page.get_by_role('button', name='New playlist…', exact=True).click()
        expect(page.locator('.panel')).to_contain_text('1 unavailable video cannot be saved to it and stays where it is.')
        name = page.get_by_role('textbox', name='Name of the new playlist', exact=True)
        name.fill('Road trip'); name.press('Enter')
        toast = page.locator('.toast')
        expect(toast).to_contain_text('Saved to Road trip. 1 unavailable video was left out.')
        expect(toast.get_by_role('link', name='Go to Road trip', exact=True)).to_have_attribute('href', '/playlist?list=PLnew')
        self.assertEqual(page.evaluate('[window.fixtureCreates.length, window.fixtureCreates[0].type, window.fixtureCreates[0].targetId ?? null]'), [1, 'PASTE', None])
    def test_new_playlist_from_links_saves_them_first(self):
        page = self.open_page()
        # A selection that cannot be matched to the playlist is saved as links.
        page.locator('[data-action=close]').click()
        page.evaluate('''() => { const original = chrome.runtime.sendMessage; chrome.runtime.sendMessage = async message => { const result = await original(message); return message.type === 'READ' ? {...result, editable: false, items: result.items.map(item => ({...item, setVideoId: null}))} : result; }; }''')
        page.locator('#yt-multiselect-toggle').click()
        expect(page.locator('.count')).to_contain_text('0 / 5 selected')
        name = self.open_new_playlist(page, (0,))
        name.fill('Links'); name.press('Enter')
        expect(page.locator('.toast')).to_contain_text('Saved to Links.')
        self.assertEqual(page.evaluate('[window.fixtureCreates.length, window.fixtureCreates[0].type, fixtureStorage.queue.kind]'), [1, 'PASTE', 'copy'])
    def test_lost_answer_to_create_says_to_check_and_offers_no_second_try(self):
        page = self.open_page()
        page.evaluate('window.fixtureCreate = "lost"')
        name = self.open_new_playlist(page)
        name.fill('Road trip'); name.press('Enter')
        panel = page.locator('.panel')
        expect(panel).to_contain_text('YouTube did not confirm the new playlist “Road trip”, so it may exist. Look for it before you save again. Originals are kept.')
        expect(panel.get_by_role('link', name='Open my playlists', exact=True)).to_have_attribute('href', '/feed/playlists')
        self.assertEqual(panel.get_by_role('button', name='Check again', exact=True).count(), 0)
        # Pressing Save again leads back to this review instead of creating another one.
        page.locator('.summary h1').click()
        page.locator('[data-action=save]').click()
        expect(panel).to_contain_text('Check your playlists')
        self.assertEqual(page.evaluate('window.fixtureCreates.length'), 1)
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 2)
        panel.get_by_role('button', name='Details', exact=True).click()
        dialog = page.get_by_role('dialog')
        expect(dialog.locator('.saved').first).to_contain_text('New playlist: Road trip (not confirmed; it may exist)')
        dialog.get_by_role('button', name='Keep originals and close operation', exact=True).click()
        page.wait_for_function('fixtureStorage.activeJob === null')
        self.assertEqual(page.evaluate('window.fixtureCreates.length'), 1)
    def test_refused_create_is_reported_as_refused_and_keeps_the_selection(self):
        page = self.open_page()
        page.evaluate('window.fixtureCreate = "refused"')
        name = self.open_new_playlist(page)
        name.fill('Road trip'); name.press('Enter')
        expect(page.locator('.toast .toast-message')).to_have_text('No playlist was created: YouTube rejected the request (400). Refresh before retrying.')
        self.assertEqual(page.locator('.toast').get_attribute('role'), 'alert')
        self.assertEqual(page.locator('.yt-multiselect-checkbox:checked').count(), 2)
        self.assertIsNone(page.evaluate('fixtureStorage.activeJob ?? null'))
        # The keyboard stays in the toolbar, and the name need not be typed again.
        self.assertEqual(self.focused(page, 'dataset.action'), 'menu')
        page.locator('[data-action=save]').click()
        page.get_by_role('button', name='New playlist…', exact=True).press('Enter')
        expect(name).to_have_value('Road trip')
        page.evaluate('window.fixtureCreate = null'); name.press('Enter')
        page.get_by_role('button', name='Keep here', exact=True).press('Enter')
        page.wait_for_function('fixtureStorage.activeJob === null')
        self.assertEqual(self.focused(page, 'dataset.action'), 'menu')
        # Once it was used, it is not suggested again.
        self.open_new_playlist(page, (0,))
        expect(name).to_have_value('')
    def test_focus_returns_to_the_toolbar_after_a_delete_and_after_closing_a_review(self):
        page = self.open_page()
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=menu]').click()
        page.locator('[data-action=delete]').click()
        page.get_by_role('button', name='Delete 1', exact=True).press('Enter')
        expect(page.locator('.toast')).to_contain_text('Videos deleted from playlist.')
        self.assertEqual(self.focused(page, 'dataset.action'), 'menu')
        page.evaluate('window.fixtureCreate = "lost"')
        name = self.open_new_playlist(page, (0,)); name.fill('Road trip'); name.press('Enter')
        page.get_by_role('button', name='Keep originals and close', exact=True).press('Enter')
        expect(page.locator('.panel')).to_be_hidden()
        self.assertEqual(self.focused(page, 'dataset.action'), 'menu')
    def test_typing_in_a_field_does_not_reach_the_shortcuts_of_the_page(self):
        page = self.open_page()
        page.evaluate('''() => { window.pageKeys = []; for (const type of ['keydown', 'keypress', 'keyup']) document.addEventListener(type, event => window.pageKeys.push(`${type} ${event.key}`)); }''')
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Move in this playlist', exact=False).click()
        number = page.get_by_role('spinbutton'); number.focus()
        page.evaluate('window.pageKeys = []')
        page.keyboard.type('3'); expect(number).to_have_value('3')
        self.assertEqual(page.evaluate('window.pageKeys'), [])
        page.keyboard.press('Escape'); expect(page.locator('.panel')).to_be_hidden()
        page.locator('[data-action=save]').click()
        search = page.get_by_role('textbox', name='Find a playlist', exact=True)
        page.get_by_text('Use a playlist link').click()
        link = page.get_by_role('textbox', name='Playlist URL', exact=True)
        for field in (search, link):
            field.focus(); page.evaluate('window.pageKeys = []')
            page.keyboard.type('kf ?'); expect(field).to_have_value('kf ?')
            page.keyboard.press('ArrowLeft'); page.keyboard.press('Control+a'); page.keyboard.press('Backspace')
            expect(field).to_have_value('')
            self.assertEqual(page.evaluate('window.pageKeys'), [])
        page.get_by_role('button', name='New playlist…', exact=True).press('Enter')
        name = page.get_by_role('textbox', name='Name of the new playlist', exact=True)
        page.evaluate('window.pageKeys = []')
        page.keyboard.type('Mix'); self.assertEqual(page.evaluate('window.pageKeys'), [])
        # The keys that leave or send a field still do.
        page.keyboard.press('Tab'); self.assertEqual(self.focused(page, 'textContent'), 'Back')
        page.keyboard.press('Shift+Tab'); expect(name).to_be_focused()
        page.keyboard.press('Enter'); expect(page.locator('.panel')).to_contain_text('Saved to Mix')
        page.keyboard.press('Escape'); expect(page.locator('.panel')).to_be_hidden()
        # Outside a field nothing is held back from the page.
        page.evaluate('window.pageKeys = []'); page.keyboard.press('x'); self.assertIn('keydown x', page.evaluate('window.pageKeys'))
    def test_new_playlist_field_by_keyboard_back_and_escape_return_focus(self):
        page = self.open_page(320, theme='light')
        name = self.open_new_playlist(page)
        box = page.locator('.panel').bounding_box()
        self.assertGreaterEqual(box['x'], 0); self.assertLessEqual(box['x'] + box['width'], 320)
        page.keyboard.press('Tab')
        self.assertEqual(self.focused(page, 'textContent'), 'Back')
        page.keyboard.press('Enter')
        self.assertEqual(self.focused(page, 'textContent'), 'New playlist…')
        expect(name).to_be_hidden()
        # What was searched for becomes the suggested name.
        page.get_by_role('textbox', name='Find a playlist', exact=True).fill('Trip')
        page.get_by_role('button', name='New playlist…', exact=True).press('Enter')
        expect(name).to_have_value('Trip')
        page.keyboard.press('Escape')
        expect(page.locator('.panel')).to_be_hidden()
        self.assertEqual(self.focused(page, 'dataset.action'), 'menu')
        self.assertIsNone(page.evaluate('window.fixtureCreates ?? null'))
    def test_stop_waits_for_batch_and_recovery_is_accessible_from_notice(self):
        page = self.open_page(320, scenario='stop')
        page.locator('.yt-multiselect-checkbox').first.press('Space')
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Move in this playlist', exact=False).click()
        page.get_by_role('button', name='Move to bottom', exact=True).click()
        page.get_by_role('button', name='Stop after current batch', exact=True).click()
        page.wait_for_function('document.querySelector("#yt-multiselect-tools").shadowRoot.querySelector(".toast").textContent.includes("Stopped")')
        self.assertTrue(page.locator('[data-action=stop]').is_hidden())
        page.get_by_role('button', name='Review', exact=True).click()
        self.assertTrue(page.get_by_role('dialog').is_visible())
        self.assertTrue(page.get_by_role('button', name='Keep originals and close operation', exact=True).is_visible())
    def test_checkpoints_update_inline_progress_without_status_round_trip(self):
        page = self.open_page(scenario='stop')
        page.emulate_media(reduced_motion='reduce')
        page.locator('ytd-playlist-video-renderer').first.click()
        page.locator('[data-action=menu]').click()
        page.get_by_role('menuitem', name='Move in this playlist', exact=False).click()
        page.get_by_role('button', name='Move to bottom', exact=True).click()
        page.get_by_role('button', name='Stop after current batch', exact=True).wait_for()
        page.evaluate('''() => {
          const original = chrome.runtime.sendMessage;
          window.statusReads = 0;
          chrome.runtime.sendMessage = message => { if (message.type === 'STATUS') window.statusReads++; return original(message); };
          storageListeners.forEach(listener => listener({activeJob: {newValue: {...fixtureStorage.activeJob, phase: 'copying', itemCount: fixtureItems.length, items: fixtureItems, copied: ['one', 'two']}}}, 'local'));
        }''')
        self.assertEqual(page.evaluate('window.statusReads'), 0)
        self.assertAlmostEqual(page.locator('.progress span').evaluate('node => node.getBoundingClientRect().width / node.parentElement.getBoundingClientRect().width'), 0.4, delta=0.001)
        page.get_by_role('button', name='Stop after current batch', exact=True).click()

if __name__ == '__main__': unittest.main()
