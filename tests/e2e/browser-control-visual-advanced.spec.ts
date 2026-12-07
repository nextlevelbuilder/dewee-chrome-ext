/**
 * The visual contract on the Advanced build with the debugger on, against a loopback relay that
 * accepts `visual_contract` (as a Gateway with dewee#1364 will) and one that refuses it (as every
 * Gateway in service does): a screenshot reports the geometry of its capture, and a box drawn on
 * it resolves to a ref the snapshot already gave out. Real Chrome measures everything here.
 */
import { createHash } from 'node:crypto';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import { dumpStorage, expect, test } from './fixtures';
import { BrowserRelay, startPageServer } from './support/browser-relay';
import { connectedBrowser, refOf } from './support/connect-browser';

test.use({ buildProfile: 'advanced' });

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
interface Capture {
  id: string;
  digest: string;
  grant_id: string;
  generation: number;
  origin: string;
  source: { width: number; height: number };
  image: { width: number; height: number };
  scale: { x: number; y: number };
  viewport: { width: number; height: number };
  scroll: { x: number; y: number };
  pixel_ratio: { x: number; y: number };
  masks: Array<{ x: number; y: number; width: number; height: number }>;
  refs?: Array<{ ref: string; box: Box }>;
}

let relay: BrowserRelay;
let site: Awaited<ReturnType<typeof startPageServer>>;
let siteOrigin: string;
let connectBrowser: ReturnType<typeof connectedBrowser>['connectBrowser'];
let run: ReturnType<typeof connectedBrowser>['run'];
let openSite: ReturnType<typeof connectedBrowser>['openSite'];

async function start(options: ConstructorParameters<typeof BrowserRelay>[0]): Promise<void> {
  relay = new BrowserRelay(options);
  await relay.start();
  site = await startPageServer();
  siteOrigin = `http://127.0.0.1:${site.port}`;
  ({ connectBrowser, run, openSite } = connectedBrowser(relay, () => siteOrigin));
}

test.afterEach(async () => {
  await relay.stop();
  await site.stop();
});

/** Connects, then turns on the debugger opt-in in the drawer and waits for the relay to hear it. */
async function connectAdvanced(worker: Worker, openPanel: () => Promise<Page>): Promise<Page> {
  const panel = await connectBrowser(worker, openPanel);
  const enable = panel.getByRole('dialog', { name: 'Browser control' }).getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
  await enable.click();
  await expect(enable).toBeChecked();
  await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
  return panel;
}

const sitePage = (context: BrowserContext): Page => {
  const page = context.pages().find((p) => p.url().startsWith(siteOrigin));
  if (!page) throw new Error('no site page');
  return page;
};

/** Where an element is in the viewport, as fractions of it. */
const fractionsOf = (page: Page, selector: string): Promise<Box> =>
  page.evaluate((query) => {
    const rect = document.querySelector(query)!.getBoundingClientRect();
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    return { left: rect.left / width, top: rect.top / height, right: rect.right / width, bottom: rect.bottom / height };
  }, selector);

/** Decodes the JPEG in a page and reads its size and the pixels asked for (as `[r, g, b]`). */
async function readImage(context: BrowserContext, base64: string, points: Array<{ x: number; y: number }>): Promise<{ width: number; height: number; pixels: number[][] }> {
  const page = await context.newPage();
  try {
    return await page.evaluate(
      async ({ data, at }) => {
        const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context2d = canvas.getContext('2d')!;
        context2d.drawImage(bitmap, 0, 0);
        return { width: bitmap.width, height: bitmap.height, pixels: at.map(({ x, y }) => [...context2d.getImageData(x, y, 1, 1).data.slice(0, 3)]) };
      },
      { data: base64, at: points },
    );
  } finally {
    await page.close();
  }
}

async function capture(): Promise<{ data: string; capture: Capture }> {
  const shot = await run('screenshot', { tab: 't1' });
  expect(shot).toMatchObject({ ok: true, result: { tab: 't1', mime: 'image/jpeg' } });
  const result = shot.result as { data_base64: string; capture?: Capture };
  if (!result.capture) throw new Error('the screenshot carried no capture');
  return { data: result.data_base64, capture: result.capture };
}

const near = (actual: Box, expected: Box, tolerance: number): void => {
  for (const edge of ['left', 'top', 'right', 'bottom'] as const) expect(Math.abs(actual[edge] - expected[edge]), `${edge}: ${actual[edge]} vs ${expected[edge]}`).toBeLessThanOrEqual(tolerance);
};

test('a screenshot reports the measured geometry of its capture, and the masks are where the picture is black', async ({ serviceWorker, openPanel, context }) => {
  await start({ relayContract: 2, visualContract: true });
  await connectAdvanced(serviceWorker, openPanel);
  expect(Object.keys(relay.attaches.at(-1) ?? {}).at(-1)).toBe('visual_contract');
  const { text, generation } = await openSite();
  const page = sitePage(context);
  const { data, capture: shot } = await capture();

  // It names the exact bytes that were sent, and what it was taken under.
  const bytes = Buffer.from(data, 'base64');
  expect(shot.digest).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(shot).toMatchObject({ grant_id: relay.activeGrant()?.grant_id, generation, origin: siteOrigin });

  // The sizes are the real ones: of the JPEG, of the viewport, and the ratio between them.
  const viewport = await page.evaluate(() => ({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight, dpr: window.devicePixelRatio, scrollX: window.scrollX, scrollY: window.scrollY }));
  const password = await fractionsOf(page, '#pw');
  const inside = { x: Math.round(((password.left + password.right) / 2) * shot.image.width), y: Math.round(((password.top + password.bottom) / 2) * shot.image.height) };
  const heading = await fractionsOf(page, 'h1');
  const outside = { x: Math.round(shot.image.width * 0.9), y: Math.round(((heading.top + heading.bottom) / 2) * shot.image.height) };
  const image = await readImage(context, data, [inside, outside]);
  expect(shot.image).toEqual({ width: image.width, height: image.height });
  expect(shot.scale.x).toBeCloseTo(shot.image.width / shot.source.width, 6);
  expect(shot.scale.y).toBeCloseTo(shot.image.height / shot.source.height, 6);
  expect(shot.pixel_ratio.x).toBeCloseTo(viewport.dpr, 2);
  expect(shot.pixel_ratio.y).toBeCloseTo(viewport.dpr, 2);
  expect(Math.abs(shot.viewport.width - viewport.width)).toBeLessThanOrEqual(1);
  expect(Math.abs(shot.viewport.height - viewport.height)).toBeLessThanOrEqual(1);
  expect(shot.scroll).toEqual({ x: viewport.scrollX, y: viewport.scrollY });

  // One mask, over the password field: the rectangle covers the field, and the picture is black there and not elsewhere.
  expect(shot.masks).toHaveLength(1);
  const mask = shot.masks[0]!;
  const field = { left: password.left * shot.image.width, top: password.top * shot.image.height, right: password.right * shot.image.width, bottom: password.bottom * shot.image.height };
  expect(mask.x).toBeLessThanOrEqual(field.left + 1);
  expect(mask.y).toBeLessThanOrEqual(field.top + 1);
  expect(mask.x + mask.width).toBeGreaterThanOrEqual(field.right - 1);
  expect(mask.y + mask.height).toBeGreaterThanOrEqual(field.bottom - 1);
  for (const channel of image.pixels[0]!) expect(channel).toBeLessThan(40);
  expect(Math.max(...image.pixels[1]!)).toBeGreaterThan(200);

  // The ref boxes are where the page put the elements; the password field has none.
  const refs = new Map((shot.refs ?? []).map((entry) => [entry.ref, entry.box]));
  near(refs.get(refOf(text, 'Next'))!, await fractionsOf(page, '#next'), 0.01);
  near(refs.get(refOf(text, 'Email'))!, await fractionsOf(page, '#email'), 0.01);
  near(refs.get(refOf(text, 'Delete account'))!, await fractionsOf(page, '#delete'), 0.01);
  expect(refs.has(refOf(text, 'Password'))).toBe(false);

  // Positions only: nothing of the page's text, and nothing is stored.
  const described = JSON.stringify(shot);
  for (const pageData of ['Next', 'Delete', 'Email', 'hunter2', 'E2E Shop']) expect(described).not.toContain(pageData);
  const stored = await dumpStorage(serviceWorker);
  expect(stored).not.toContain(data.slice(0, 64));
  expect(stored).not.toContain(shot.id);
  expect(stored).not.toContain(shot.digest);
});

test('a box on the capture resolves to the ref of the element under it, and only an ordinary click presses it', async ({ serviceWorker, openPanel, context }) => {
  await start({ relayContract: 2, visualContract: true });
  await connectAdvanced(serviceWorker, openPanel);
  const { text, generation } = await openSite();
  const page = sitePage(context);
  const { capture: shot } = await capture();

  // What a vision model would hand back: the Next button as it sees it in the picture, a little off.
  const next = await fractionsOf(page, '#next');
  const hint = { left: next.left + 0.002, top: next.top + 0.001, right: next.right - 0.002, bottom: next.bottom };
  const resolved = await run('resolve_visual', { tab: 't1', capture_id: shot.id, box: hint });
  expect(resolved).toMatchObject({ ok: true, result: { tab: 't1', url: `${siteOrigin}/account`, generation, capture_id: shot.id, resolved: true, ref: refOf(text, 'Next'), role: 'button', name: 'Next' } });
  // Resolving touched nothing.
  await expect(page.locator('#status')).toHaveText('Ready');

  // A destructive button resolves the same way, and its click still waits for the person.
  const risky = await run('resolve_visual', { tab: 't1', capture_id: shot.id, box: await fractionsOf(page, '#delete') });
  expect(risky).toMatchObject({ ok: true, result: { resolved: true, ref: refOf(text, 'Delete account'), name: 'Delete account' } });
  await expect(page.locator('#status')).toHaveText('Ready');

  // Refusals: a secret field, empty space, and a box outside the image.
  expect(await run('resolve_visual', { tab: 't1', capture_id: shot.id, box: await fractionsOf(page, '#pw') })).toMatchObject({ ok: true, result: { resolved: false, refusal: 'masked', resnapshot: false } });
  expect(await run('resolve_visual', { tab: 't1', capture_id: shot.id, box: { left: 0.6, top: 0.7, right: 0.8, bottom: 0.9 } })).toMatchObject({ ok: true, result: { resolved: false, refusal: 'no_target', resnapshot: true } });
  // Refused when it is validated, before it is acknowledged.
  expect(await relay.command('resolve_visual', { tab: 't1', capture_id: shot.id, box: { left: 0.1, top: 0.1, right: 1.5, bottom: 0.2 } }).outcome).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
  await expect(page.locator('#status')).toHaveText('Ready');

  // Something the page put in front of the button since the picture was taken: the button is not what a pointer would reach.
  await page.evaluate(() => {
    const rect = document.querySelector('#next')!.getBoundingClientRect();
    const cover = document.createElement('div');
    cover.id = 'cover';
    cover.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;background:rgba(0,0,0,0.1)`;
    document.body.appendChild(cover);
  });
  expect(await run('resolve_visual', { tab: 't1', capture_id: shot.id, box: next })).toMatchObject({ ok: true, result: { resolved: false, refusal: 'covered', resnapshot: false } });
  await page.evaluate(() => document.querySelector('#cover')!.remove());
  expect(await run('resolve_visual', { tab: 't1', capture_id: shot.id, box: next })).toMatchObject({ ok: true, result: { resolved: true, ref: refOf(text, 'Next') } });

  // The ordinary click with the resolved ref is what acts.
  const ref = (resolved.result as { ref: string }).ref;
  expect(await run('click', { tab: 't1', ref, generation })).toMatchObject({ ok: true });
  await expect(page.locator('#status')).toHaveText('Clicked next');

  // The debugger is let go after each command.
  const tabId = await serviceWorker.evaluate(async (origin) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(origin))?.id ?? -1, siteOrigin);
  await expect
    .poll(() =>
      serviceWorker.evaluate(async (id) => {
        try {
          await chrome.debugger.attach({ tabId: id }, '1.3');
        } catch {
          return true;
        }
        await chrome.debugger.detach({ tabId: id });
        return false;
      }, tabId),
    )
    .toBe(false);
});

test('a capture goes stale when the page scrolls, is captured again or navigates', async ({ serviceWorker, openPanel, context }) => {
  await start({ relayContract: 2, visualContract: true });
  await connectAdvanced(serviceWorker, openPanel);
  const { text } = await openSite('/app', 'E2E App');
  const page = sitePage(context);
  const first = await capture();
  const button = await fractionsOf(page, '#more');
  expect(await run('resolve_visual', { tab: 't1', capture_id: first.capture.id, box: button })).toMatchObject({ ok: true, result: { resolved: true, ref: refOf(text, 'More options') } });

  // The page scrolled: the box no longer says where anything is.
  await page.evaluate(() => window.scrollBy(0, 30));
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect(await run('resolve_visual', { tab: 't1', capture_id: first.capture.id, box: button })).toMatchObject({ ok: true, result: { resolved: false, refusal: 'stale_capture', resnapshot: true } });

  // A new capture replaces the old one, and reports the scroll position it was taken at.
  const second = await capture();
  expect(second.capture.id).not.toBe(first.capture.id);
  expect(second.capture.scroll.y).toBeGreaterThan(0);
  expect(await run('resolve_visual', { tab: 't1', capture_id: first.capture.id, box: button })).toMatchObject({ ok: true, result: { resolved: false, refusal: 'stale_capture' } });
  expect(await run('resolve_visual', { tab: 't1', capture_id: second.capture.id, box: await fractionsOf(page, '#more') })).toMatchObject({ ok: true, result: { resolved: true, ref: refOf(text, 'More options') } });
  // The click by that ref lands on the button of the scrolled page.
  expect(await run('click', { tab: 't1', ref: refOf(text, 'More options'), generation: second.capture.generation })).toMatchObject({ ok: true });
  await expect(page.locator('#more')).toHaveAttribute('aria-expanded', 'true');

  // Another page: nothing captured before applies.
  expect(await run('navigate', { tab: 't1', url: `${siteOrigin}/account` })).toMatchObject({ ok: true });
  expect(await run('resolve_visual', { tab: 't1', capture_id: second.capture.id, box: button })).toMatchObject({ ok: true, result: { resolved: false, refusal: 'stale_capture' } });
});

test('with a Gateway that does not know the visual contract, screenshots are exactly as before', async ({ serviceWorker, openPanel }) => {
  // Relay contract 2, no visual contract: only the newest field is refused and dropped.
  await start({ relayContract: 2 });
  await connectAdvanced(serviceWorker, openPanel);
  const offered = relay.attaches.filter((params) => 'visual_contract' in params);
  expect(offered.length).toBeGreaterThan(0);
  expect(relay.attaches.at(-1)).toMatchObject({ capabilities: ['standard', 'advanced'], relay_contract: 2 });
  expect(relay.attaches.at(-1)).not.toHaveProperty('visual_contract');

  await openSite();
  const shot = await run('screenshot', { tab: 't1' });
  expect(shot.ok).toBe(true);
  expect(Object.keys(shot.result as object).sort()).toEqual(['data_base64', 'mime', 'tab', 'url']);
  expect(await run('resolve_visual', { tab: 't1', capture_id: '66666666-6666-4666-8666-666666666666', box: { left: 0.1, top: 0.1, right: 0.2, bottom: 0.2 } })).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
});

test('with a contract 1 Gateway the visual field goes together with relay contract 2', async ({ serviceWorker, openPanel }) => {
  await start({});
  await connectAdvanced(serviceWorker, openPanel);
  expect(relay.attaches.at(-1)).toMatchObject({ capabilities: ['standard', 'advanced'] });
  expect(relay.attaches.at(-1)).not.toHaveProperty('visual_contract');
  expect(relay.attaches.at(-1)).not.toHaveProperty('relay_contract');
  await openSite();
  const shot = await run('screenshot', { tab: 't1' });
  expect(Object.keys(shot.result as object).sort()).toEqual(['data_base64', 'mime', 'tab', 'url']);
});
