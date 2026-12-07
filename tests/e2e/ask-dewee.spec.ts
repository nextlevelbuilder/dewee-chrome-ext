/**
 * The in-page Ask Dewee UI against the real build: the bundled page script, the real service worker
 * and its quick-action port, and a loopback server that plays the Gateway's chat stream.
 *
 * Two things Playwright cannot do are stood in for, and nothing else:
 * - It cannot answer Chrome's prompt for the `https://*` site access the feature asks for, so the
 *   worker is told the access was granted, and the page script is loaded into a loopback page with
 *   `scripting.executeScript` (the build grants loopback hosts), as Chrome would load it on an
 *   https page.
 * - It cannot press an entry of Chrome's own right-click menu, so the message the worker sends for
 *   that entry is sent from the worker directly, after a real right-click on the page. The entry's
 *   click handler is covered in tests/unit/background/ask-context-menu.test.ts.
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page, Worker } from '@playwright/test';
import { expect, test } from './fixtures';
import { ClosedShadow } from './support/closed-shadow';

const API_KEY = 'dwk_e2e_ask_dewee_secret_key';
const ANSWER = 'Dewee chạy các **agent**.';
/** What a hostile model might answer: every piece must come out inert. */
const HOSTILE = `${ANSWER}\n\n<img src="http://127.0.0.1:1/beacon.png" onerror="window.pwnedByModel = 1">\n\n<script>window.pwnedByModel = 1</script>\n\n[link](javascript:window.pwnedByModel=1)`;

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Feed — E2E</title>
<style>body { font: 16px/1.5 sans-serif; margin: 40px; } article { border: 1px solid #ccc; padding: 16px; margin-bottom: 24px; width: 520px; } #blank { height: 120px; } #keep { height: 60px; background: #eee; }</style></head>
<body>
  <article id="post" role="article"><h2>Launch day</h2><p id="text">Dewee runs agents.</p><img alt="" width="40" height="40" src="/pic.gif"></article>
  <div id="blank"></div>
  <div id="keep" onmousedown="event.preventDefault()">A part of the page that keeps the selection when clicked</div>
  <p><label for="reply">Reply</label><br><textarea id="reply" rows="3" cols="50">i has a apple</textarea></p>
  <form><label for="pw">Password</label> <input id="pw" type="password" value="hunter2-e2e-secret"></form>
</body></html>`;

interface StreamCall {
  authorization: string | undefined;
  workspace: string;
  body: { agent_key?: string; message?: string };
}

let gateway: Server;
let site: Server;
let gatewayOrigin: string;
let siteOrigin: string;
let calls: StreamCall[];
let answer: string;

const readBody = (request: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let data = '';
    request.on('data', (chunk: Buffer) => (data += chunk.toString()));
    request.on('end', () => resolve(data));
  });
const listen = async (server: Server) => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const close = async (server: Server) => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
};

test.beforeEach(async () => {
  calls = [];
  answer = ANSWER;
  gateway = createServer((request, response) => {
    void (async () => {
      const stream = /^\/v1\/extension\/workspaces\/([^/]+)\/chat\/stream$/.exec(request.url ?? '');
      if (request.method === 'POST' && stream) {
        calls.push({ authorization: request.headers.authorization, workspace: stream[1]!, body: JSON.parse(await readBody(request)) as StreamCall['body'] });
        if (request.headers.authorization !== `Bearer ${API_KEY}`) return void response.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":{"code":"unauthorized"}}');
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        const frame = (event: string, data: unknown) => response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        frame('chat.started', { run_id: 'run_e2e', session_key: 'sess_e2e', agent_key: 'writer' });
        const half = Math.ceil(answer.length / 2);
        frame('message.delta', { delta: answer.slice(0, half) });
        frame('message.delta', { delta: answer.slice(half) });
        frame('message.completed', { content: answer });
        return void response.end();
      }
      response.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":{"code":"not_found"}}');
    })();
  });
  site = createServer((request, response) => {
    if (request.url === '/pic.gif') return void response.writeHead(200, { 'Content-Type': 'image/gif' }).end(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64'));
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE);
  });
  gatewayOrigin = await listen(gateway);
  siteOrigin = await listen(site);
});

test.afterEach(async () => {
  await close(gateway);
  await close(site);
});

/** Turns the feature on for a self-hosted profile with a workspace and an agent already chosen. */
async function turnOn(worker: Worker, options: { askInEditable?: boolean } = {}): Promise<void> {
  await worker.evaluate(
    async ({ origin, key, askInEditable }) => {
      // Stands in for the person answering Chrome's site-access prompt (see the note at the top).
      chrome.permissions.contains = (async () => true) as typeof chrome.permissions.contains;
      await chrome.storage.session.set({ 'credential:p_e2e': { kind: 'api_key', apiKey: key } });
      await chrome.storage.local.set({
        settings: {
          version: 1,
          profiles: [{ id: 'p_e2e', name: 'Local gateway', kind: 'gateway', origin, remember: false }],
          activeProfileId: 'p_e2e',
          selections: { p_e2e: { workspaceId: 'ws_e2e', workspaces: { ws_e2e: { agentKey: 'writer', sessions: {} } } } },
          prefs: { theme: 'system', locale: 'en', showReasoning: false, showToolDetails: false, askOnSelection: true, askInEditable, connectedBrowser: false },
        },
      });
    },
    { origin: gatewayOrigin, key: API_KEY, askInEditable: options.askInEditable ?? false },
  );
  // The worker registers the page script and builds the right-click entry once it sees the setting.
  await expect.poll(() => worker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts({ ids: ['ask-dewee'] })).length)).toBe(1);
  await expect.poll(() => menuExists(worker)).toBe(true);
}

/** Whether the "Ask Dewee" right-click entry exists (updating an entry that is not there fails). */
const menuExists = (worker: Worker) =>
  worker.evaluate(() =>
    chrome.contextMenus.update('ask-dewee', {}).then(
      () => true,
      () => false,
    ),
  );

async function openPage(page: Page, worker: Worker): Promise<ClosedShadow> {
  await page.goto(`${siteOrigin}/feed`);
  await worker.evaluate(async (origin) => {
    const [tab] = await chrome.tabs.query({ url: `${origin}/*` });
    await chrome.scripting.executeScript({ target: { tabId: tab!.id!, frameIds: [0] }, files: ['content-scripts/ask-dewee.js'] });
  }, siteOrigin);
  // The script asks the worker for the placement and the actions when it starts.
  await page.waitForTimeout(300);
  return ClosedShadow.attach(page);
}

const toPageTab = (worker: Worker, message: unknown) =>
  worker.evaluate(
    async ({ origin, payload }) => {
      const [tab] = await chrome.tabs.query({ url: `${origin}/*` });
      await chrome.tabs.sendMessage(tab!.id!, payload, { frameId: 0 });
    },
    { origin: siteOrigin, payload: message },
  );

/** Selects the paragraph the way a person does: a triple click. */
const selectParagraph = (page: Page) => page.locator('#text').click({ clickCount: 3 });
const pillShown = async (shadow: ClosedShadow) => (await shadow.view('dewee-ask')).shows('pill');
const selectionText = (page: Page) => page.evaluate(() => document.getSelection()?.toString() ?? '');

test('selected text gets a split pill; an action streams into an in-page popover, with the credential kept in the worker', async ({ context, serviceWorker }) => {
  await turnOn(serviceWorker);
  const page = await context.newPage();
  const shadow = await openPage(page, serviceWorker);
  answer = HOSTILE;

  await selectParagraph(page);
  await expect.poll(() => pillShown(shadow)).toBe(true);
  const pill = await shadow.view('dewee-ask');
  expect(pill.mode).toBe('closed');
  expect(pill.text).toContain('Ask Dewee');
  // Nothing was sent anywhere for showing the pill or opening the menu.
  await shadow.press('dewee-ask', 'More actions');
  await expect.poll(async () => (await shadow.view('dewee-ask-menu')).text).toContain('Memorize');
  const menu = await shadow.view('dewee-ask-menu');
  expect(menu.mode).toBe('closed');
  for (const name of ['Slop Detect', 'Translate', 'Explain', 'Memorize']) expect(menu.text).toContain(name);
  expect(calls).toEqual([]);

  // The filter has the focus: type and press Enter.
  await page.keyboard.type('transl');
  await page.keyboard.press('Enter');
  await expect.poll(() => shadow.count('dewee-ask-result')).toBe(1);
  await expect.poll(async () => (await shadow.view('dewee-ask-result')).text).toContain('Dewee chạy các agent.');
  const result = await shadow.view('dewee-ask-result');
  expect(result.mode).toBe('closed');
  expect(result.html).toContain('<strong>agent</strong>');
  expect(result.text).toContain('kept as a conversation in the side panel');

  // The request was made by the worker, with the key, for the remembered workspace and agent.
  expect(calls).toHaveLength(1);
  expect(calls[0]!.authorization).toBe(`Bearer ${API_KEY}`);
  expect(calls[0]!.workspace).toBe('ws_e2e');
  expect(calls[0]!.body.agent_key).toBe('writer');
  const message = calls[0]!.body.message!;
  expect(message.indexOf('Dewee runs agents.')).toBeGreaterThan(message.indexOf('<untrusted_page_context>'));

  // What the model wrote is inert: no image request, no script, no script link.
  expect(result.html).not.toMatch(/<img|<script|onerror|javascript:|beacon/i);
  expect(await page.evaluate(() => (window as unknown as { pwnedByModel?: number }).pwnedByModel)).toBeUndefined();

  // The page cannot look inside, its own content is as it was, and the key never reached it.
  const seenByPage = await page.evaluate(() => ({
    roots: [...document.querySelectorAll('dewee-ask, dewee-ask-menu, dewee-ask-result')].map((el) => el.shadowRoot),
    text: document.getElementById('post')!.textContent,
    html: document.documentElement.outerHTML,
  }));
  expect(seenByPage.roots.every((root) => root === null)).toBe(true);
  expect(seenByPage.text).toContain('Dewee runs agents.');
  expect(seenByPage.html).not.toContain('Dewee chạy');
  for (const view of [pill, menu, result]) expect(view.html).not.toContain(API_KEY);
  expect(seenByPage.html).not.toContain(API_KEY);
  // No side panel or other extension page was opened for any of this.
  expect(context.pages().filter((open) => open.url().startsWith('chrome-extension://'))).toEqual([]);

  // The last action is now the pill's one-click half.
  await shadow.press('dewee-ask-result', 'Close');
  await selectParagraph(page);
  await expect.poll(async () => (await shadow.view('dewee-ask')).text).toContain('Translate');
  await shadow.press('dewee-ask', 'Translate');
  await expect.poll(() => calls.length).toBe(2);
});

test('a click outside hides the pill, and it stays hidden', async ({ context, serviceWorker }) => {
  await turnOn(serviceWorker);
  const page = await context.newPage();
  const shadow = await openPage(page, serviceWorker);

  // A click that clears the selection.
  await selectParagraph(page);
  await expect.poll(() => pillShown(shadow)).toBe(true);
  await page.locator('#blank').click();
  expect(await pillShown(shadow)).toBe(false);
  await page.waitForTimeout(400);
  expect(await pillShown(shadow)).toBe(false);

  // A click on a part of the page that leaves the selection in place.
  await selectParagraph(page);
  await expect.poll(() => pillShown(shadow)).toBe(true);
  await page.locator('#keep').click();
  expect(await selectionText(page)).toContain('Dewee runs agents.');
  expect(await pillShown(shadow)).toBe(false);
  await page.waitForTimeout(400);
  expect(await pillShown(shadow)).toBe(false);

  // Clicking around quickly does not bring it back either.
  for (let i = 0; i < 4; i += 1) await page.locator('#keep').click({ delay: 5 });
  await page.waitForTimeout(200);
  expect(await pillShown(shadow)).toBe(false);

  // A new selection shows it again, and Escape puts it away.
  await page.locator('h2').click({ clickCount: 3 });
  await expect.poll(() => pillShown(shadow)).toBe(true);
  await page.keyboard.press('Escape');
  expect(await pillShown(shadow)).toBe(false);
  expect(calls).toEqual([]);
});

test('right-clicking a post opens the menu on it; Slop Detect pins a badge that makes no verdict up', async ({ context, serviceWorker }) => {
  await turnOn(serviceWorker);
  const page = await context.newPage();
  const shadow = await openPage(page, serviceWorker);
  const before = await page.evaluate(() => document.getElementById('post')!.outerHTML);

  // Without a right-click from the person there is nothing to act on.
  await toPageTab(serviceWorker, { type: 'ask.openAtContextTarget' });
  await page.waitForTimeout(150);
  expect(await shadow.count('dewee-ask-menu')).toBe(0);

  await page.locator('#blank').click();
  await page.locator('#post h2').click({ button: 'right' });
  await page.keyboard.press('Escape');
  await toPageTab(serviceWorker, { type: 'ask.openAtContextTarget' });
  await expect.poll(async () => (await shadow.view('dewee-ask-menu')).text).toContain('Media (1)');
  const menu = await shadow.view('dewee-ask-menu');
  // The whole post is the target, shown in words and framed on the page, with a way to widen or narrow it.
  expect(menu.text).toMatch(/article · \d+ characters/);
  expect(menu.html).toMatch(/aria-label="Widen"/);
  expect(menu.html).toMatch(/aria-label="Narrow"/);
  expect(menu.text).toContain('Media (1)');
  expect(await shadow.count('dewee-ask-target')).toBe(1);
  await page.keyboard.press('Escape');
  await expect.poll(() => shadow.count('dewee-ask-menu')).toBe(0);
  expect(await shadow.count('dewee-ask-target')).toBe(0);

  // The pinned entry runs in one click.
  await page.locator('#post h2').click({ button: 'right' });
  await page.keyboard.press('Escape');
  await toPageTab(serviceWorker, { type: 'ask.runAtContextTarget', actionId: 'preset.slop-detect' });
  await expect.poll(() => shadow.count('dewee-ask-badge')).toBe(1);
  await expect.poll(async () => (await shadow.view('dewee-ask-badge')).text).toContain('needs Quick Actions on your Dewee server');
  const badge = await shadow.view('dewee-ask-badge');
  expect(badge.mode).toBe('closed');
  expect(badge.text).toContain('No result');
  // No percentage is invented, and nothing was sent as a chat message in its place.
  expect(badge.text).not.toMatch(/\d+\s*%/);
  expect(calls).toEqual([]);
  expect(await page.evaluate(() => document.getElementById('post')!.outerHTML)).toBe(before);

  // The badge follows its post when the page scrolls, and leaves when asked.
  const gap = async () => {
    const chip = await shadow.box('dewee-ask-badge', 'chip');
    const postBox = (await page.locator('#post').boundingBox())!;
    return { chipY: Math.round(chip.y), dx: Math.round(chip.x - postBox.x), dy: Math.round(chip.y - postBox.y) };
  };
  await page.evaluate(() => (document.body.style.minHeight = '3000px'));
  const at = await gap();
  await page.mouse.wheel(0, 30);
  await expect.poll(async () => (await gap()).chipY).toBe(at.chipY - 30);
  const moved = await gap();
  expect({ dx: moved.dx, dy: moved.dy }).toEqual({ dx: at.dx, dy: at.dy });
  expect(await page.evaluate(() => document.getElementById('post')!.outerHTML)).toBe(before);
  await shadow.press('dewee-ask-badge', 'Remove');
  await expect.poll(() => shadow.count('dewee-ask-badge')).toBe(0);
});

test('in a text field the result is previewed, replaces on request and can be undone; a password field gets nothing', async ({ context, serviceWorker }) => {
  await turnOn(serviceWorker, { askInEditable: true });
  const page = await context.newPage();
  const shadow = await openPage(page, serviceWorker);
  answer = 'I have an apple.';
  const reply = page.locator('#reply');

  await reply.click();
  await expect.poll(() => pillShown(shadow)).toBe(true);
  await shadow.press('dewee-ask', 'More actions');
  await expect.poll(() => shadow.count('dewee-ask-menu')).toBe(1);
  expect(calls).toEqual([]);
  await page.keyboard.type('grammar');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await shadow.view('dewee-ask-result')).text).toContain('I have an apple.');

  // The field's text went out only now, marked as page content; nothing was written yet.
  expect(calls).toHaveLength(1);
  expect(calls[0]!.body.message).toContain('i has a apple');
  await expect(reply).toHaveValue('i has a apple');

  await shadow.press('dewee-ask-result', 'Replace all');
  await expect(reply).toHaveValue('I have an apple.');
  await shadow.press('dewee-ask-result', 'Undo');
  await expect(reply).toHaveValue('i has a apple');
  await shadow.press('dewee-ask-result', 'Close');

  // A password field: no pill, no menu from the right-click entry, and its value goes nowhere.
  await page.locator('#pw').click();
  await page.waitForTimeout(300);
  expect(await pillShown(shadow)).toBe(false);
  await page.locator('#pw').click({ button: 'right' });
  await page.keyboard.press('Escape');
  await toPageTab(serviceWorker, { type: 'ask.openAtContextTarget' });
  await page.waitForTimeout(200);
  expect(await shadow.count('dewee-ask-menu')).toBe(0);
  expect(JSON.stringify(calls)).not.toContain('hunter2-e2e-secret');
});

test('turning the feature off removes the right-click entry and silences a page that still has the script', async ({ context, serviceWorker }) => {
  await turnOn(serviceWorker);
  const page = await context.newPage();
  const shadow = await openPage(page, serviceWorker);

  await serviceWorker.evaluate(async () => {
    const { settings } = (await chrome.storage.local.get('settings')) as { settings: { prefs: Record<string, unknown> } };
    await chrome.storage.local.set({ settings: { ...settings, prefs: { ...settings.prefs, askOnSelection: false } } });
  });
  await expect.poll(() => menuExists(serviceWorker)).toBe(false);
  await expect.poll(() => serviceWorker.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts({ ids: ['ask-dewee'] })).length)).toBe(0);

  // The page loaded earlier still shows its pill, but an action gets a refusal, not a request to Dewee.
  await selectParagraph(page);
  await expect.poll(() => pillShown(shadow)).toBe(true);
  await shadow.press('dewee-ask', 'More actions');
  await page.keyboard.type('transl');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await shadow.view('dewee-ask-result')).text).toContain('Ask Dewee is turned off');
  expect(calls).toEqual([]);
});

test('the manifest asks for the right-click menu and nothing broader', async ({ serviceWorker }) => {
  const manifest = await serviceWorker.evaluate(() => chrome.runtime.getManifest());
  expect(manifest.permissions).toContain('contextMenus');
  expect(manifest.permissions).not.toContain('debugger');
  const hosts = [...(manifest.host_permissions ?? []), ...((manifest.optional_host_permissions as string[] | undefined) ?? [])];
  expect(hosts).not.toContain('<all_urls>');
  // The page script is registered at runtime, only while the feature is on.
  expect(manifest.content_scripts ?? []).toEqual([]);
  expect(await serviceWorker.evaluate(() => chrome.contextMenus.update('ask-dewee', {}).then(() => true, () => false))).toBe(false);
});
