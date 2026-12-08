/**
 * Recipes on the Standard build: the shared suite (the bundled page script resolves locators), and
 * the bundled recorder page script on real input events.
 *
 * The recorder's own bar needs the real side panel next to a tab, which Playwright cannot open; the
 * panel's part is covered in tests/unit/sidepanel/recipes-ui.test.tsx and recorder-session.test.ts.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from './fixtures';
import { recipesSuite } from './support/recipes-suite';

recipesSuite('standard');

const form = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Form</title></head>
<body><main>
  <form aria-label="Profile" onsubmit="return false">
    <label for="name">Name</label> <input id="name" name="name" value="Ada" autocomplete="off">
    <label for="mk">Mật khẩu</label> <input id="mk" name="mat_khau" type="text" value="bi-mat-e2e" autocomplete="off">
    <button type="button" id="more" aria-expanded="false">More options</button>
    <button type="button">Start feed</button>
  </form>
</main></body></html>`;

let server: Server;
let siteOrigin: string;

test.beforeEach(async () => {
  server = createServer((_request, response) => void response.writeHead(200, { 'Content-Type': 'text/html' }).end(form));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  siteOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test('the recorder page script reports which controls were used, never what was typed, and nothing in a password field', async ({ context, openPanel }) => {
  const page = await context.newPage();
  await page.goto(`${siteOrigin}/app`);
  // An extension page stands in for the side panel: it loads the script and holds the port, as recorder-session.ts does.
  const holder = await openPanel();
  await holder.evaluate(async (origin) => {
    const [tab] = await chrome.tabs.query({ url: `${origin}/*` });
    const tabId = tab!.id!;
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['recorder-runtime.js'] });
    const port = chrome.tabs.connect(tabId, { name: 'dewee-recorder', frameId: 0 });
    const messages: unknown[] = [];
    port.onMessage.addListener((message) => void messages.push(message));
    port.postMessage({ type: 'start', origin });
    Object.assign(window, { __recorder: { port, messages } });
  }, siteOrigin);
  const messages = () => holder.evaluate(() => (window as unknown as { __recorder: { messages: Array<{ type: string; reason?: string; step?: { action: string; locator: { role: string; name: string }; field?: string; submit?: boolean } }> } }).__recorder.messages);
  await expect.poll(async () => (await messages()).map((message) => message.type)).toContain('ready');
  await page.bringToFront();

  await page.getByRole('button', { name: 'More options' }).click();
  await page.locator('#name').click();
  await page.keyboard.type(' Lovelace-typed');
  await page.locator('#mk').click();
  await page.keyboard.type('zz-secret-typed');
  await page.getByRole('button', { name: 'Start feed' }).click();

  await expect.poll(async () => (await messages()).filter((message) => message.type === 'step' && message.step?.action === 'click').length).toBeGreaterThanOrEqual(2);
  const seen = await messages();
  const steps = seen.flatMap((message) => (message.type === 'step' && message.step ? [message.step] : []));
  expect(steps).toContainEqual(expect.objectContaining({ action: 'click', locator: expect.objectContaining({ role: 'button', name: 'More options' }) }));
  expect(steps).toContainEqual(expect.objectContaining({ action: 'click', locator: expect.objectContaining({ role: 'button', name: 'Start feed' }) }));
  expect(steps).toContainEqual(expect.objectContaining({ action: 'type', locator: expect.objectContaining({ role: 'textbox', name: 'Name' }), field: 'name', submit: false }));
  // The password field: said to be skipped, never described.
  expect(seen).toContainEqual({ type: 'skipped', reason: 'sensitive' });
  expect(steps.some((step) => step.locator.name.includes('khẩu'))).toBe(false);
  const wire = JSON.stringify(seen);
  for (const secret of ['Lovelace-typed', 'zz-secret-typed', 'bi-mat-e2e', 'Ada']) expect(wire, secret).not.toContain(secret);
  // A step is the action, a locator and the field's name: nothing else rides along.
  for (const step of steps) expect(Object.keys(step).sort()).toEqual(step.action === 'type' ? ['action', 'field', 'locator', 'submit'] : ['action', 'locator']);

  // Closing the port ends it: later use is reported to no one, and the page carries no mark of the recorder.
  const count = seen.length;
  await holder.evaluate(() => (window as unknown as { __recorder: { port: chrome.runtime.Port } }).__recorder.port.disconnect());
  await page.getByRole('button', { name: 'More options' }).click();
  await page.waitForTimeout(300);
  expect(await messages()).toHaveLength(count);
  const attributes = await page.evaluate(() => [...document.querySelectorAll('*')].flatMap((element) => element.getAttributeNames()).filter((name) => name.includes('dewee')));
  expect(attributes).toEqual([]);
});
