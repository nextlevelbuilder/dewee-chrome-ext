/**
 * "Attach the current page" against the real build and a real page layout: the bundled page script
 * (page-context-runtime.js) is loaded into a loopback page the way the side panel loads it, and what
 * it returns is checked against what a person can see there.
 *
 * The panel's own part (which tab may be read, and when) needs the real side panel next to a tab,
 * which Playwright cannot open; it is covered in tests/unit/sidepanel/use-page-context.test.ts.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Worker } from '@playwright/test';
import { dumpStorage, expect, test } from './fixtures';

const article = (port: number) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Blue mug — E2E Shop</title>
<meta name="description" content="Hand-made ceramic mug e2e">
<meta name="csrf-token" content="meta-secret-e2e">
<style>.sr { position: absolute; left: -9999px; top: 0; } .clip { position: absolute; width: 1px; height: 1px; overflow: hidden; }</style></head>
<body>
  <header><a href="/">Shop header e2e</a></header>
  <nav><a href="/all">Nav link e2e</a></nav>
  <main>
    <h1>Blue mug</h1>
    <p id="price">Price: <b>12 USD</b>. Ships in 3–5 days.</p>
    <ul><li>Ceramic</li><li>350 ml</li></ul>
    <p style="display:none">Display none e2e</p>
    <p style="visibility:hidden">Visibility hidden e2e</p>
    <p style="opacity:0">Opacity zero e2e</p>
    <p style="font-size:0">Font zero e2e</p>
    <p class="sr">Off screen e2e</p>
    <p class="clip">Clipped pixel e2e</p>
    <p hidden>Hidden attribute e2e</p>
    <p aria-hidden="true">Aria hidden e2e</p>
    <form>
      <label for="email">Email</label> <input id="email" type="email" value="ada-e2e@example.test">
      <label for="pw">Password</label> <input id="pw" type="password" value="hunter2-e2e-secret">
      <input id="card" autocomplete="cc-number" value="4111111111111111">
      <input type="hidden" name="csrf" value="hidden-token-e2e">
      <textarea id="note">Typed note e2e</textarea>
      <select><option selected>Chosen option e2e</option></select>
    </form>
    <div id="draft" contenteditable="true">Editable draft e2e</div>
    <iframe title="Same site" src="/inner" width="300" height="80"></iframe>
    <iframe title="Other site" src="http://localhost:${port}/inner" width="300" height="80"></iframe>
    <div id="open-host"></div>
    <div id="closed-host"></div>
    <p>API key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789 shown on the page.</p>
  </main>
  <footer>Shop footer e2e</footer>
  <script>
    window.pageSecret = 'page-js-secret-e2e';
    document.cookie = 'sid=cookie-secret-e2e';
    localStorage.setItem('k', 'storage-secret-e2e');
    document.getElementById('open-host').attachShadow({ mode: 'open' }).innerHTML = '<p>Open shadow e2e</p>';
    document.getElementById('closed-host').attachShadow({ mode: 'closed' }).innerHTML = '<p>Closed shadow e2e</p>';
  </script>
</body></html>`;

let server: Server;
let origin: string;

test.beforeEach(async () => {
  server = createServer((request, response) => {
    const port = (server.address() as AddressInfo).port;
    if (request.url === '/inner') {
      response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><html><body><p>Inner frame e2e</p></body></html>');
    } else if (request.url === '/doc.pdf') {
      response.writeHead(200, { 'Content-Type': 'application/pdf' }).end('%PDF-1.4\n%%EOF');
    } else {
      response.writeHead(200, { 'Content-Type': 'text/html' }).end(article(port));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterEach(async () => {
  // The browser keeps its connections open until the context closes, after this hook.
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

interface Captured {
  ok: boolean;
  code?: string;
  url?: string;
  title?: string;
  description?: string;
  selection?: string;
  text?: string;
  truncated?: boolean;
}

/** Loads the bundled runtime into the tab's top frame and calls it, as src/page-context/capture.ts does. */
async function capture(worker: Worker, url: string): Promise<{ result: Captured; frames: number }> {
  return worker.evaluate(async (pageUrl) => {
    const [tab] = await chrome.tabs.query({ url: `${new URL(pageUrl).origin}/*` });
    const target = { tabId: tab!.id!, frameIds: [0] };
    await chrome.scripting.executeScript({ target, files: ['page-context-runtime.js'] });
    const results = await chrome.scripting.executeScript({
      target,
      func: (request: unknown) => (globalThis as unknown as { __deweeRuntimes: { context(r: unknown): unknown } }).__deweeRuntimes.context(request),
      args: [{ maxChars: 13_000, maxSelectionChars: 2000, budgetMs: 300 }],
    });
    return { result: results[0]!.result as Captured, frames: results.length };
  }, url);
}

test('reads what a person can see of the main content, and nothing else', async ({ context, serviceWorker }) => {
  const page = await context.newPage();
  await page.goto(`${origin}/products/blue-mug`);
  const before = await page.evaluate(() => document.documentElement.outerHTML);

  const { result, frames } = await capture(serviceWorker, origin);
  expect(frames).toBe(1);
  expect(result.ok).toBe(true);
  expect(result.title).toBe('Blue mug — E2E Shop');
  expect(result.description).toBe('Hand-made ceramic mug e2e');
  expect(result.url).toBe(`${origin}/products/blue-mug`);
  expect(result.selection).toBe('');

  const text = result.text!;
  expect(text).toContain('# Blue mug');
  expect(text).toContain('Price: 12 USD. Ships in 3–5 days.');
  expect(text).toContain('- Ceramic\n- 350 ml');
  expect(text).toContain('Open shadow e2e');
  for (const unseen of [
    'Shop header e2e', 'Nav link e2e', 'Shop footer e2e',
    'Display none e2e', 'Visibility hidden e2e', 'Opacity zero e2e', 'Font zero e2e', 'Off screen e2e', 'Clipped pixel e2e', 'Hidden attribute e2e', 'Aria hidden e2e',
    'ada-e2e@example.test', 'hunter2-e2e-secret', '4111111111111111', 'hidden-token-e2e', 'Typed note e2e', 'Chosen option e2e', 'Editable draft e2e',
    'Inner frame e2e', 'Closed shadow e2e', 'meta-secret-e2e', 'page-js-secret-e2e', 'cookie-secret-e2e', 'storage-secret-e2e',
  ]) {
    expect(text, unseen).not.toContain(unseen);
  }
  // The page script hands text over as it is; credential-shaped text is removed in the panel before it can be sent.
  expect(JSON.stringify(result)).not.toContain('<');

  // Read only: the page is as it was, and nothing about it was stored.
  expect(await page.evaluate(() => document.documentElement.outerHTML)).toBe(before);
  const stored = await dumpStorage(serviceWorker);
  for (const pageData of ['Blue mug', 'E2E Shop', '12 USD', 'hunter2']) expect(stored).not.toContain(pageData);
});

test('takes the selection in the page, but never one inside a form control or editable content', async ({ context, serviceWorker }) => {
  const page = await context.newPage();
  await page.goto(`${origin}/products/blue-mug`);

  await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('price')!);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  expect((await capture(serviceWorker, origin)).result.selection).toBe('Price: 12 USD. Ships in 3–5 days.');

  // Select all: only text the page-text rules allow comes along, never drafts, form text or unseen text.
  await page.locator('h1').click();
  await page.keyboard.press('ControlOrMeta+A');
  const all = (await capture(serviceWorker, origin)).result.selection!;
  expect(all).toContain('Blue mug');
  expect(all).toContain('Price: 12 USD. Ships in 3–5 days.');
  for (const unseen of [
    'Nav link e2e', 'Display none e2e', 'Visibility hidden e2e', 'Opacity zero e2e', 'Font zero e2e', 'Off screen e2e', 'Clipped pixel e2e', 'Hidden attribute e2e', 'Aria hidden e2e',
    'ada-e2e@example.test', 'hunter2-e2e-secret', '4111111111111111', 'hidden-token-e2e', 'Typed note e2e', 'Chosen option e2e', 'Editable draft e2e', 'Inner frame e2e', 'Closed shadow e2e', 'pageSecret',
  ]) {
    expect(all, unseen).not.toContain(unseen);
  }

  await page.locator('#note').selectText();
  expect((await capture(serviceWorker, origin)).result.selection).toBe('');

  await page.locator('#pw').focus();
  await page.keyboard.press('ControlOrMeta+A');
  expect((await capture(serviceWorker, origin)).result.selection).toBe('');

  await page.locator('#draft').selectText();
  expect((await capture(serviceWorker, origin)).result.selection).toBe('');
});

test('the page script cannot reach extension storage', async ({ context, serviceWorker }) => {
  const page = await context.newPage();
  await page.goto(`${origin}/products/blue-mug`);
  const reachable = await serviceWorker.evaluate(async (pageOrigin) => {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    const [tab] = await chrome.tabs.query({ url: `${pageOrigin}/*` });
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab!.id!, frameIds: [0] },
      func: async () => {
        try {
          await chrome.storage.local.get(null);
          return true;
        } catch {
          return false;
        }
      },
    });
    return results[0]!.result;
  }, origin);
  expect(reachable).toBe(false);
});

test('the bundled page script is not web accessible', async ({ context, serviceWorker }) => {
  const id = await serviceWorker.evaluate(() => chrome.runtime.id);
  const manifest = await serviceWorker.evaluate(() => chrome.runtime.getManifest());
  expect(JSON.stringify(manifest.web_accessible_resources ?? [])).not.toContain('page-context-runtime');
  expect(JSON.stringify(manifest.content_scripts ?? [])).not.toContain('page-context-runtime');
  const page = await context.newPage();
  await page.goto(`${origin}/products/blue-mug`);
  const loaded = await page.evaluate(
    (src) =>
      new Promise<boolean>((resolve) => {
        const script = document.createElement('script');
        script.src = src;
        script.onload = () => resolve(true);
        script.onerror = () => resolve(false);
        document.head.appendChild(script);
      }),
    `chrome-extension://${id}/page-context-runtime.js`,
  );
  expect(loaded).toBe(false);
});
