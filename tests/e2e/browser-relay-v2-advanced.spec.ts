/**
 * Relay contract 2 primitives on the Advanced build with the debugger on: the debugger adapter
 * chooses options, hovers, scrolls a region, extracts and names what covers a button, over the
 * same loopback pages as browser-relay-v2.spec.ts.
 */
import type { Page, Worker } from '@playwright/test';
import { expect, test } from './fixtures';
import { BrowserRelay, startPageServer } from './support/browser-relay';
import { connectedBrowser, refOf } from './support/connect-browser';

test.use({ buildProfile: 'advanced' });

let relay: BrowserRelay;
let site: Awaited<ReturnType<typeof startPageServer>>;
let siteOrigin: string;
let helpers: ReturnType<typeof connectedBrowser>;

test.beforeEach(async () => {
  relay = new BrowserRelay({ relayContract: 2 });
  await relay.start();
  site = await startPageServer();
  siteOrigin = `http://127.0.0.1:${site.port}`;
  helpers = connectedBrowser(relay, () => siteOrigin);
});

test.afterEach(async () => {
  await relay.stop();
  await site.stop();
});

async function connectAdvanced(worker: Worker, openPanel: () => Promise<Page>): Promise<void> {
  const panel = await helpers.connectBrowser(worker, openPanel);
  const enable = panel.getByRole('dialog', { name: 'Browser control' }).getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
  await enable.click();
  await expect(enable).toBeChecked();
  await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
}

async function snapshot(params: Record<string, unknown> = {}): Promise<{ text: string; generation: number }> {
  const snap = await helpers.run('snapshot', { tab: 't1', ...params });
  expect(snap.ok).toBe(true);
  return snap.result as { text: string; generation: number };
}

test('runs the contract 2 primitives through the debugger: select, hover, region scroll, extract and blocked clicks', async ({ serviceWorker, openPanel, context }) => {
  const { run } = helpers;
  await connectAdvanced(serviceWorker, openPanel);
  for (const attach of relay.attaches) expect(attach.relay_contract).toBe(2);
  const { text, generation } = await helpers.openSite('/primitives', 'E2E Primitives');
  const page = context.pages().find((p) => p.url().startsWith(siteOrigin)) as Page;

  expect(await run('select', { tab: 't1', ref: refOf(text, 'Country'), generation, label: 'Viet Nam' })).toMatchObject({ ok: true, result: { tab: 't1', value: 'Viet Nam' } });
  await expect(page.locator('#country')).toHaveValue('vn');
  await expect(page.locator('#status')).toHaveText('Country vn');
  expect(await run('select', { tab: 't1', ref: refOf(text, 'Size'), generation, label: 'Large' })).toMatchObject({ ok: true, result: { value: 'Large' } });
  await expect(page.locator('#status')).toHaveText('Size l');
  // By value, and a label that is the start of another option's label.
  expect(await run('select', { tab: 't1', ref: refOf(text, 'Country'), generation, value: 'us' })).toMatchObject({ ok: true, result: { value: 'United States' } });
  await expect(page.locator('#country')).toHaveValue('us');
  expect(await run('select', { tab: 't1', ref: refOf(text, 'Country'), generation, label: 'United' })).toMatchObject({ ok: true, result: { value: 'United' } });
  await expect(page.locator('#country')).toHaveValue('un');
  expect(await run('select', { tab: 't1', ref: refOf(text, 'Country'), generation, label: 'Atlantis' })).toMatchObject({ ok: false, error: { code: 'element_not_found' } });
  await expect(page.locator('#country')).toHaveValue('un');

  // The keyboard would stop on "Delete account" on the way, and the page would hear it: no key is sent.
  expect(await run('select', { tab: 't1', ref: refOf(text, 'Cleanup'), generation, label: 'Do nothing' })).toMatchObject({ ok: false, error: { code: 'element_not_interactable' } });
  expect(await page.evaluate(() => document.body.dataset.cleanup)).toBeUndefined();
  await expect(page.locator('#cleanup')).toHaveValue('keep');

  // Regions get refs from a mode snapshot; `full` keeps a region that holds nothing to use.
  const now = await snapshot({ mode: 'full' });
  expect(await run('hover', { tab: 't1', ref: refOf(now.text, 'Help'), generation: now.generation })).toMatchObject({ ok: true });
  await expect(page.locator('#tip')).toBeVisible();
  // A landmark names a region: it is read and scrolled, never pointed at.
  expect(await run('hover', { tab: 't1', ref: refOf(now.text, 'Feed'), generation: now.generation })).toMatchObject({ ok: false, error: { code: 'element_not_interactable' } });

  expect(await run('scroll', { tab: 't1', ref: refOf(now.text, 'Feed'), generation: now.generation, direction: 'down', amount: 'half' })).toMatchObject({ ok: true });
  await expect.poll(() => page.locator('#feed').evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

  const table = await run('extract', { tab: 't1', ref: refOf(now.text, 'Orders'), generation: now.generation, kind: 'table' });
  expect(table).toMatchObject({ ok: true, result: { kind: 'table' } });
  const rows = (table.result as { rows: string[][] }).rows;
  expect(rows.slice(0, 2)).toEqual([
    ['Order', 'Total'],
    ['1042', '$12.00'],
  ]);
  expect(JSON.stringify(rows)).not.toContain('cell-secret-e2e');
  expect(await run('extract', { tab: 't1', ref: refOf(now.text, 'Next page'), generation: now.generation, kind: 'attr', attr: 'title' })).toMatchObject({ ok: true, result: { value: 'Second page' } });

  expect(await run('navigate', { tab: 't1', url: `${siteOrigin}/modal` })).toMatchObject({ ok: true });
  const modal = await snapshot();
  expect(await run('click', { tab: 't1', ref: refOf(modal.text, 'Continue'), generation: modal.generation })).toMatchObject({
    ok: false,
    error: { code: 'element_obscured', details: { obscured_by_role: 'dialog', next_step: 'dismiss_overlay' } },
  });

  expect(await run('navigate', { tab: 't1', url: `${siteOrigin}/captcha` })).toMatchObject({ ok: true });
  const captcha = await snapshot();
  expect(await run('click', { tab: 't1', ref: refOf(captcha.text, 'Continue'), generation: captcha.generation })).toMatchObject({
    ok: false,
    error: { code: 'human_step_required', details: { reason: 'captcha_detected', next_step: 'ask_person' } },
  });
  await expect(page.locator('#status')).toHaveText('Ready');
});

test('a contract 1 Gateway gets element_not_interactable without details from the debugger too', async ({ serviceWorker, openPanel }) => {
  await relay.stop();
  relay = new BrowserRelay({ relayContract: 1 });
  await relay.start();
  helpers = connectedBrowser(relay, () => siteOrigin);
  await connectAdvanced(serviceWorker, openPanel);
  const { text, generation } = await helpers.openSite('/modal', 'E2E Modal');
  const blocked = await helpers.run('click', { tab: 't1', ref: refOf(text, 'Continue'), generation });
  expect(blocked).toMatchObject({ ok: false, error: { code: 'element_not_interactable' } });
  expect(blocked.error).not.toHaveProperty('details');
});
