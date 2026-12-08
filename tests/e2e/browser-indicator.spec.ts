/**
 * The in-page indicator of a controlled tab, against the real builds: what the person sees for
 * Active, Paused, a takeover and Stop, its own Pause and Stop (real clicks), Watch mode, and that
 * the agent never reads or captures any of it.
 *
 * The indicator sits in a closed shadow root, so nothing in the page (Playwright included) can
 * look into it: what it shows is asked from its own script through the extension's service
 * worker, and its buttons are pressed by coordinates with the real mouse.
 *
 * Set INDICATOR_SHOTS_DIR to keep a picture of every state there.
 */
import type { Page, TestInfo, Worker } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { dumpStorage, expect, test } from './fixtures';
import { AGENT, BrowserRelay, startPageServer } from './support/browser-relay';
import { connectedBrowser, refOf } from './support/connect-browser';

interface Inspection {
  mounted: boolean;
  concealed: boolean;
  state: 'active' | 'paused' | 'takeover' | null;
  mode: 'minimal' | 'watch' | null;
  theme: string | null;
  text: string;
  action: string;
  buttons: string[];
  dock: 'top' | 'bottom';
  cursor: { shown: boolean; x: number; y: number };
}

let relay: BrowserRelay;
let site: Awaited<ReturnType<typeof startPageServer>>;
let siteOrigin: string;
let connectBrowser: ReturnType<typeof connectedBrowser>['connectBrowser'];
let run: ReturnType<typeof connectedBrowser>['run'];
let openSite: ReturnType<typeof connectedBrowser>['openSite'];

test.beforeEach(async () => {
  relay = new BrowserRelay();
  await relay.start();
  site = await startPageServer();
  siteOrigin = `http://127.0.0.1:${site.port}`;
  ({ connectBrowser, run, openSite } = connectedBrowser(relay, () => siteOrigin));
});

test.afterEach(async () => {
  await relay.stop();
  await site.stop();
});

/** Runs a function in the isolated world of the agent's tab (where the indicator's script lives). */
async function inTab<T>(worker: Worker, what: 'inspect' | 'pause' | 'stop'): Promise<T | null> {
  return worker.evaluate(
    async ({ origin, what }) => {
      const tabs = await chrome.tabs.query({});
      // The agent's tab is the newest one on the site.
      const tab = tabs.filter((t) => t.url?.startsWith(origin)).sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0];
      if (tab?.id === undefined) return null;
      const [answer] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        args: [what],
        func: (what: string) => {
          const scope = globalThis as unknown as { __deweeRuntimes?: { overlay?: (request: { op: 'inspect' }) => unknown }; __deweeOverlay?: Record<string, HTMLElement> };
          if (what === 'inspect') return scope.__deweeRuntimes?.overlay?.({ op: 'inspect' }) ?? null;
          const rect = scope.__deweeOverlay?.[what]?.getBoundingClientRect();
          return rect && rect.width > 0 ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null;
        },
      });
      return (answer?.result ?? null) as never;
    },
    { origin: siteOrigin, what },
  );
}

const inspect = (worker: Worker) => inTab<Inspection>(worker, 'inspect');

/** Presses Pause or Stop on the indicator with the real mouse. */
async function press(worker: Worker, page: Page, button: 'pause' | 'stop'): Promise<void> {
  const at = await inTab<{ x: number; y: number }>(worker, button);
  if (!at) throw new Error(`the indicator shows no ${button} button`);
  await page.bringToFront();
  await page.mouse.click(at.x, at.y);
}

async function setPrefs(worker: Worker, prefs: Record<string, unknown>): Promise<void> {
  await worker.evaluate(async (patch) => {
    const { settings } = (await chrome.storage.local.get('settings')) as { settings: { prefs: Record<string, unknown> } };
    await chrome.storage.local.set({ settings: { ...settings, prefs: { ...settings.prefs, ...patch } } });
  }, prefs);
}

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const dir = process.env.INDICATOR_SHOTS_DIR;
  if (dir) mkdirSync(dir, { recursive: true });
  const body = await page.screenshot(dir ? { path: path.join(dir, `${name}.png`) } : {});
  await testInfo.attach(name, { body, contentType: 'image/png' });
}

function sitePage(pages: Page[]): Page {
  const page = pages.filter((p) => p.url().startsWith(siteOrigin)).at(-1);
  if (!page) throw new Error('the agent opened no tab on the site');
  return page;
}

/** The colour of one pixel of an image, read on a blank page. */
async function pixel(blank: Page, dataUrl: string, at: (width: number, height: number) => [number, number]): Promise<number[]> {
  const size = await blank.evaluate(async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext('2d')?.drawImage(image, 0, 0);
    (window as unknown as { shot: HTMLCanvasElement }).shot = canvas;
    return [canvas.width, canvas.height];
  }, dataUrl);
  const [x, y] = at(size[0] ?? 0, size[1] ?? 0);
  return blank.evaluate(([x, y]) => Array.from((window as unknown as { shot: HTMLCanvasElement }).shot.getContext('2d')?.getImageData(x ?? 0, y ?? 0, 1, 1).data ?? []), [x, y]);
}

test('a controlled tab says who controls it; another tab says nothing; the page and the agent cannot read it', async ({ serviceWorker, openPanel, context }, testInfo) => {
  await connectBrowser(serviceWorker, openPanel);
  const { text } = await openSite();
  await expect.poll(async () => (await inspect(serviceWorker))?.state).toBe('active');
  const drawn = await inspect(serviceWorker);
  expect(drawn).toMatchObject({ mounted: true, mode: 'minimal', buttons: ['Pause', 'Stop'], concealed: false });
  expect(drawn?.text).toBe(`Dewee · AI is controlling this tab | ${AGENT.name} · Active`);

  const page = sitePage(context.pages());
  await page.bringToFront();
  // What the page itself can learn: one empty element that takes no clicks and no room.
  const seen = await page.evaluate(() => {
    const host = document.getElementById('dewee-agent-presence');
    if (!host) return null;
    return { root: host.shadowRoot, text: host.innerText, children: host.childNodes.length, inBody: document.body.contains(host), pointer: getComputedStyle(host).pointerEvents, scroll: document.documentElement.scrollHeight <= window.innerHeight };
  });
  expect(seen).toEqual({ root: null, text: '', children: 0, inBody: false, pointer: 'none', scroll: true });
  await shot(page, testInfo, 'active');

  // The agent's own reading of the page has none of it.
  for (const own of ['AI is controlling', 'Pause', 'Stop', 'Dewee ·']) expect(text).not.toContain(own);
  const again = await run('snapshot', { tab: 't1' });
  expect((again.result as { text: string }).text).not.toContain('AI is controlling');

  // The same site in a tab the person opened: nothing is drawn there.
  const own = await context.newPage();
  await own.goto(`${siteOrigin}/account`);
  await expect(page.locator('#dewee-agent-presence')).toHaveCount(1);
  await expect(own.locator('#dewee-agent-presence')).toHaveCount(0);
  await own.close();

  // A new page in the agent's tab gets it again; nothing of it is kept anywhere.
  expect(await run('navigate', { tab: 't1', url: `${siteOrigin}/frames` })).toMatchObject({ ok: true });
  await expect.poll(async () => (await inspect(serviceWorker))?.state).toBe('active');
  expect(await dumpStorage(serviceWorker)).not.toContain('AI is controlling');
});

test('Pause and Stop on the indicator are the person’s own, and only ever reduce control', async ({ serviceWorker, openPanel, context }, testInfo) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  await openSite();
  const page = sitePage(context.pages());
  await expect.poll(async () => (await inspect(serviceWorker))?.state).toBe('active');

  // A click the page makes up reaches nothing.
  await page.evaluate(() => {
    const host = document.getElementById('dewee-agent-presence');
    host?.click();
    host?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, clientX: innerWidth / 2 + 150, clientY: 20 }));
  });
  expect(relay.controlStates).not.toContain('paused');

  await press(serviceWorker, page, 'pause');
  await expect.poll(() => relay.controlStates.at(-1)).toBe('paused');
  // The person's choice: "Paused", not "You took over", and no way to resume from the page.
  await expect.poll(async () => (await inspect(serviceWorker))?.state).toBe('paused');
  expect(await inspect(serviceWorker)).toMatchObject({ buttons: ['Stop'], text: `Dewee · AI is controlling this tab | ${AGENT.name} · Paused | Resume in the Dewee side panel` });
  expect(await run('snapshot', { tab: 't1' })).toMatchObject({ ok: false, error: { code: 'device_paused' } });
  await shot(page, testInfo, 'paused');

  await panel.bringToFront();
  await drawer.getByRole('button', { name: 'Resume' }).click();
  await expect.poll(async () => (await inspect(serviceWorker))?.state).toBe('active');

  // Using the page is a takeover, and the indicator says so.
  await page.bringToFront();
  await page.mouse.click(40, 300);
  await expect.poll(async () => (await inspect(serviceWorker))?.state).toBe('takeover');
  expect((await inspect(serviceWorker))?.text).toContain(`${AGENT.name} · You took over`);
  await shot(page, testInfo, 'takeover');
  await panel.bringToFront();
  await drawer.getByRole('button', { name: 'Resume' }).click();
  await expect.poll(async () => (await inspect(serviceWorker))?.state).toBe('active');

  await press(serviceWorker, page, 'stop');
  await expect.poll(() => relay.controlStates.at(-1)).toBe('stopped');
  await expect.poll(async () => (await inspect(serviceWorker))?.text ?? '').toContain('Stopped');
  expect(await inspect(serviceWorker)).toMatchObject({ state: null, buttons: [] });
  await shot(page, testInfo, 'stopped');
  // Then nothing is left in the page.
  await expect(page.locator('#dewee-agent-presence')).toHaveCount(0);
  expect(await run('snapshot', { tab: 't1' })).toMatchObject({ ok: false, error: { code: 'device_paused' } });
});

test('Watch mode names the target, holds the highlight and shows the agent pointer; Minimal adds nothing', async ({ serviceWorker, openPanel, context }, testInfo) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  const { text, generation } = await openSite();
  const page = sitePage(context.pages());
  await page.bringToFront();

  // Minimal (the default): the click is not held back and nothing points at the target.
  const before = Date.now();
  expect(await run('click', { tab: 't1', ref: refOf(text, 'Next'), generation })).toMatchObject({ ok: true });
  const minimal = Date.now() - before;
  expect((await inspect(serviceWorker))?.cursor.shown).toBe(false);

  await setPrefs(serviceWorker, { browserIndicator: 'watch', browserHighlightMs: 1200 });
  await expect.poll(async () => (await inspect(serviceWorker))?.mode).toBe('watch');

  const started = Date.now();
  const click = relay.command('click', { tab: 't1', ref: refOf(text, 'Delete account'), generation });
  await expect.poll(async () => (await inspect(serviceWorker))?.action, { intervals: [50] }).toBe('Clicking “Delete account”');
  await expect.poll(async () => (await inspect(serviceWorker))?.cursor.shown, { intervals: [50] }).toBe(true);
  await shot(page, testInfo, 'watch-click');
  // The click is still the risky one it was: it waits for the person as before.
  await expect.poll(() => relay.acks.includes(click.commandId)).toBe(true);
  const card = panel.getByRole('dialog', { name: 'Browser control' }).getByTestId('browser-approval');
  await expect(card).toContainText('wants to click “Delete account”');
  await card.getByRole('button', { name: 'Deny' }).click();
  expect(await click.outcome).toMatchObject({ ok: false, error: { code: 'approval_denied' } });
  await page.bringToFront();
  expect(Date.now() - started).toBeGreaterThanOrEqual(1200);
  await expect(page.locator('#status')).not.toHaveText('Account deleted');

  // Typing names the field, never the text.
  const typing = relay.command('type', { tab: 't1', ref: refOf(text, 'Email'), generation, text: 'ada-watch@example.test' });
  await expect.poll(async () => (await inspect(serviceWorker))?.action, { intervals: [50] }).toBe('Typing into “Email”');
  await shot(page, testInfo, 'watch-type');
  expect(await typing.outcome).toMatchObject({ ok: true });
  expect(JSON.stringify(await inspect(serviceWorker))).not.toContain('ada-watch');

  const scrolling = relay.command('scroll', { tab: 't1', direction: 'down' });
  await expect.poll(async () => (await inspect(serviceWorker))?.action, { intervals: [25] }).toBe('Scrolling the page');
  await shot(page, testInfo, 'watch-scroll');
  expect(await scrolling.outcome).toMatchObject({ ok: true });

  // Vietnamese and the dark theme follow the extension's settings.
  await setPrefs(serviceWorker, { locale: 'vi', theme: 'dark' });
  await expect.poll(async () => (await inspect(serviceWorker))?.theme).toBe('dark');
  expect(await inspect(serviceWorker)).toMatchObject({ text: `Dewee · AI đang điều khiển tab này | ${AGENT.name} · Đang hoạt động`, buttons: ['Tạm dừng', 'Dừng'] });
  await shot(page, testInfo, 'watch-vi-dark');
  testInfo.annotations.push({ type: 'timing', description: `Minimal click: ${minimal} ms` });
});

test.describe('Advanced build', () => {
  test.use({ buildProfile: 'advanced' });

  test('the debugger reads and captures the page without the indicator', async ({ serviceWorker, openPanel, context }, testInfo) => {
    const panel = await connectBrowser(serviceWorker, openPanel);
    const drawer = panel.getByRole('dialog', { name: 'Browser control' });
    const enable = drawer.getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
    await enable.click();
    await expect(enable).toBeChecked();
    await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);

    const { text, generation } = await openSite();
    await expect.poll(async () => (await inspect(serviceWorker))?.state).toBe('active');
    expect(text).toMatch(/\[e\d+\] button "Next"/);
    for (const own of ['AI is controlling', 'Pause', 'Stop', 'Dewee ·', AGENT.name]) expect(text).not.toContain(own);

    const page = sitePage(context.pages());
    await page.bringToFront();
    const blank = await context.newPage();
    await page.bringToFront();
    const edge = (width: number, height: number): [number, number] => [1, Math.floor(height / 2)];

    // The person sees the frame at the edge of the page…
    const seen = await page.screenshot();
    await testInfo.attach('advanced-active', { body: seen, contentType: 'image/png' });
    const framed = await pixel(blank, `data:image/png;base64,${seen.toString('base64')}`, edge);
    expect(framed.slice(0, 3).some((channel) => channel < 200)).toBe(true);

    // …and the agent's screenshot has the page only.
    const captured = await run('screenshot', { tab: 't1' });
    expect(captured).toMatchObject({ ok: true, result: { mime: 'image/jpeg' } });
    const data = (captured.result as { data_base64: string }).data_base64;
    await testInfo.attach('advanced-agent-screenshot', { body: Buffer.from(data, 'base64'), contentType: 'image/jpeg' });
    const clean = await pixel(blank, `data:image/jpeg;base64,${data}`, edge);
    for (const channel of clean.slice(0, 3)) expect(channel).toBeGreaterThan(235);
    // It is back for the person right after.
    await expect.poll(async () => (await inspect(serviceWorker))?.concealed).toBe(false);
    expect((await inspect(serviceWorker))?.mounted).toBe(true);

    // Watch mode works the same through the debugger: the target is named and pointed at.
    await setPrefs(serviceWorker, { browserIndicator: 'watch', browserHighlightMs: 1200 });
    await expect.poll(async () => (await inspect(serviceWorker))?.mode).toBe('watch');
    const click = relay.command('click', { tab: 't1', ref: refOf(text, 'Next'), generation });
    await expect.poll(async () => (await inspect(serviceWorker))?.action, { intervals: [50] }).toBe('Clicking “Next”');
    await expect.poll(async () => (await inspect(serviceWorker))?.cursor.shown, { intervals: [50] }).toBe(true);
    await shot(page, testInfo, 'advanced-watch-click');
    expect(await click.outcome).toMatchObject({ ok: true });
    await expect(page.locator('#status')).toHaveText('Clicked next');
  });

  test('relay contract 2 snapshots and recipe locators never reach the indicator either', async ({ serviceWorker, openPanel }) => {
    // This test needs a Gateway that negotiates relay contract 2 and recipes.
    await relay.stop();
    relay = new BrowserRelay({ relayContract: 2, recipeContract: true });
    await relay.start();
    ({ connectBrowser, run, openSite } = connectedBrowser(relay, () => siteOrigin));

    const panel = await connectBrowser(serviceWorker, openPanel);
    const enable = panel.getByRole('dialog', { name: 'Browser control' }).getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
    await enable.click();
    await expect(enable).toBeChecked();
    await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
    expect(relay.attaches.at(-1)).toMatchObject({ relay_contract: 2, recipe_contract: 1 });

    await openSite();
    await expect.poll(async () => (await inspect(serviceWorker))?.state).toBe('active');
    const own = ['AI is controlling', 'Pause', 'Stop', 'Dewee ·', AGENT.name];
    for (const mode of ['interactive', 'full']) {
      const snap = await run('snapshot', { tab: 't1', mode, max_chars: 60_000 });
      expect(snap, mode).toMatchObject({ ok: true, result: { mode } });
      const { text } = snap.result as { text: string };
      expect(text).toMatch(/\[e\d+\] button "Next"/);
      for (const word of own) expect(text, mode).not.toContain(word);
    }

    // A read-only recipe that names the indicator's Stop finds nothing to press, and control stays on.
    const located = await run('recipe_run', { tab: 't1', recipe_id: 'rcp_e2e', recipe_version: 1, origin: siteOrigin, name: 'Press Stop', steps: [{ action: 'extract', locator: { role: 'button', name: 'Stop', exact: true } }], params: {} });
    expect(located).toMatchObject({ ok: true, result: { status: 'drift', completed_count: 0, drift: { step_index: 0, reason: 'not_found', role: 'button' } } });
    // The report may repeat the locator it was given ("Stop"), but nothing the indicator itself shows.
    for (const word of own.filter((word) => word !== 'Stop')) expect(JSON.stringify(located)).not.toContain(word);
    expect((await inspect(serviceWorker))?.state).toBe('active');
  });

  test('no relay contract 2 snapshot mode lists the indicator or hands out a ref for its buttons', async ({ serviceWorker, openPanel }) => {
    // A Gateway that speaks relay contract 2, so the snapshot modes are on offer.
    await relay.stop();
    relay = new BrowserRelay({ relayContract: 2 });
    await relay.start();
    ({ connectBrowser, run } = connectedBrowser(relay, () => siteOrigin));
    const panel = await connectBrowser(serviceWorker, openPanel);
    const enable = panel.getByRole('dialog', { name: 'Browser control' }).getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
    await enable.click();
    await expect(enable).toBeChecked();
    await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
    expect(relay.attaches.at(-1)).toMatchObject({ relay_contract: 2 });

    expect(await run('open', { url: `${siteOrigin}/app` })).toMatchObject({ ok: true });
    await expect.poll(async () => (await inspect(serviceWorker))?.state).toBe('active');
    expect((await inspect(serviceWorker))?.buttons).toEqual(['Pause', 'Stop']);

    const modes: Array<Record<string, unknown>> = [{ mode: 'interactive' }, { mode: 'full' }, { mode: 'read' }, { mode: 'outline' }, { mode: 'delta' }, { mode: 'interactive', viewport_only: true }];
    for (const params of modes) {
      const snap = await run('snapshot', { tab: 't1', max_chars: 60_000, ...params });
      expect(snap, JSON.stringify(params)).toMatchObject({ ok: true });
      const text = (snap.result as { text: string }).text;
      for (const own of ['AI is controlling', 'Pause', 'Stop', 'Dewee ·', AGENT.name]) expect(text, JSON.stringify(params)).not.toContain(own);
    }
    // The indicator is still there for the person.
    expect(await inspect(serviceWorker)).toMatchObject({ mounted: true, state: 'active', buttons: ['Pause', 'Stop'] });
  });
});
