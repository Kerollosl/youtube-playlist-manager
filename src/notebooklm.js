// Sends selected video links to new NotebookLM notebooks, one per 50 links.
const HOME = 'https://notebook.google.com/';
export const SOURCES_PER_NOTEBOOK = 50;

/**
 * Runs inside a NotebookLM tab, so it must stay self-contained. NotebookLM's
 * markup is third-party and can change: every selector lives in this function.
 * @param {string[]} urls
 */
export async function fillNotebook(urls) {
  const until = async (find, what, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      const found = find();
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(`NotebookLM: could not find ${what}. Its page may have changed.`);
  };
  const buttons = (/** @type {ParentNode} */ root = document) => [.../** @type {NodeListOf<HTMLButtonElement>} */ (root.querySelectorAll('button'))];
  const labelled = pattern => buttons().find(node => pattern.test(node.getAttribute('aria-label') || ''));
  const dialogButton = pattern => [...document.querySelectorAll('mat-dialog-container')].flatMap(dialog => buttons(dialog)).find(node => pattern.test(node.textContent.trim()));
  const field = () => /** @type {HTMLTextAreaElement | null} */ (document.querySelector('mat-dialog-container textarea[formcontrolname="urls"], mat-dialog-container textarea[aria-label="Enter URLs"]'));
  try {
    // Home reopens the last view used, and only some views have the New notebook button.
    const newNotebook = () => labelled(/^(new|create( new)?) notebook$/i);
    const all = () => /** @type {HTMLElement | undefined} */ ([.../** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('button,a,[role=tab],[role=radio]'))].find(node => node.textContent.trim() === 'All'));
    const first = await until(() => newNotebook() || all(), 'the notebook list');
    if (first !== newNotebook()) first.click();
    (await until(newNotebook, 'the New notebook button')).click();
    await until(() => /^\/notebook\/[0-9a-f-]{36}/.test(location.pathname), 'the new notebook');
    (await until(() => dialogButton(/Websites$/) || labelled(/^add source$/i), 'the Add sources button')).click();
    (await until(() => dialogButton(/Websites$/), 'the Websites option')).click();
    const input = await until(field, 'the link box');
    input.value = urls.join('\n');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    (await until(() => { const insert = dialogButton(/^Insert$/); return insert && !insert.disabled ? insert : null; }, 'the Insert button')).click();
    await until(() => !field(), 'confirmation that the links were added');
    return { ok: true };
  } catch (/** @type {any} */ error) { return { ok: false, error: error.message }; }
}

async function loaded(tabId) {
  for (const end = Date.now() + 45000; Date.now() < end;) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return tab;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('NotebookLM took too long to load.');
}

/** @param {string[]} urls */
export async function sendToNotebookLM(urls) {
  if (!Array.isArray(urls) || !urls.length || urls.length > 500 || !urls.every(url => /^https:\/\/www\.youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}$/.test(url))) throw new Error('Select between 1 and 500 videos.');
  const unique = [...new Set(urls)];
  let added = 0, notebooks = 0;
  for (; added < unique.length; notebooks++) {
    const batch = unique.slice(added, added + SOURCES_PER_NOTEBOOK);
    const { id } = await chrome.tabs.create({ url: HOME, active: true });
    const tab = await loaded(/** @type {number} */ (id));
    // Signed-out visits redirect away, where this extension has no access.
    if (!tab.url?.startsWith(HOME)) throw new Error('Sign in to NotebookLM in the tab that opened, then try again.');
    const [injection] = await chrome.scripting.executeScript({ target: { tabId: /** @type {number} */ (id) }, func: fillNotebook, args: [batch] });
    const result = /** @type {{ ok: boolean, error?: string } | undefined} */ (injection?.result);
    if (!result?.ok) throw new Error(`${result?.error || 'NotebookLM did not respond.'}${added ? ` ${added} of ${unique.length} links were already added.` : ''}`);
    added += batch.length;
  }
  return { added, notebooks };
}
