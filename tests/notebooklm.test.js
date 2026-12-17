import test from 'node:test';
import assert from 'node:assert/strict';
import { sendToNotebookLM } from '../src/notebooklm.js';

const url = index => `https://www.youtube.com/watch?v=${String(index).padStart(11, '0')}`;
function fakeChrome({ tabUrl = 'https://notebook.google.com/', result = { ok: true } } = {}) {
  const batches = [];
  globalThis.chrome = /** @type {any} */ ({
    tabs: { create: async () => ({ id: 1 }), get: async () => ({ status: 'complete', url: tabUrl }) },
    scripting: { executeScript: async ({ args }) => { batches.push(args[0]); return [{ result }]; } },
  });
  return batches;
}

test('splits unique links into notebooks of 50', async () => {
  const batches = fakeChrome();
  const urls = Array.from({ length: 51 }, (_, index) => url(index));
  assert.deepEqual(await sendToNotebookLM([...urls, url(0)]), { added: 51, notebooks: 2 });
  assert.deepEqual(batches.map(batch => batch.length), [50, 1]);
});

test('rejects anything that is not a video link', async () => {
  const batches = fakeChrome();
  await assert.rejects(sendToNotebookLM(['https://example.com/']), /Select between/);
  await assert.rejects(sendToNotebookLM([]), /Select between/);
  assert.equal(batches.length, 0);
});

test('reports sign-in redirects and page failures', async () => {
  fakeChrome({ tabUrl: 'https://accounts.google.com/' });
  await assert.rejects(sendToNotebookLM([url(1)]), /Sign in/);
  fakeChrome({ result: { ok: false, error: 'NotebookLM: could not find the link box.' } });
  await assert.rejects(sendToNotebookLM([url(1)]), /link box/);
});
