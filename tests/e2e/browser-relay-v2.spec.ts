/**
 * Relay contract 2 primitives against the real Standard build: the loopback relay accepts
 * `relay_contract` on attach, as a Gateway that speaks contract 2 does, and the loopback site
 * serves the pages in support/primitive-pages.ts. One test plays a Gateway from before contract 2,
 * which refuses the field.
 */
import type { Page } from '@playwright/test';
import { dumpStorage, expect, test } from './fixtures';
import { BrowserRelay, startPageServer } from './support/browser-relay';
import { connectedBrowser, refOf } from './support/connect-browser';

let relay: BrowserRelay;
let site: Awaited<ReturnType<typeof startPageServer>>;
let siteOrigin: string;
let connectBrowser: ReturnType<typeof connectedBrowser>['connectBrowser'];
let run: ReturnType<typeof connectedBrowser>['run'];
let openSite: ReturnType<typeof connectedBrowser>['openSite'];

async function start(relayContract: 1 | 2 = 2): Promise<void> {
  relay = new BrowserRelay({ relayContract });
  await relay.start();
  site = await startPageServer();
  siteOrigin = `http://127.0.0.1:${site.port}`;
  ({ connectBrowser, run, openSite } = connectedBrowser(relay, () => siteOrigin));
}

test.afterEach(async () => {
  await relay.stop();
  await site.stop();
});

const sitePage = (pages: Page[]) => pages.find((p) => p.url().startsWith(siteOrigin)) as Page;

async function snapshot(params: Record<string, unknown> = {}): Promise<{ text: string; generation: number }> {
  const snap = await run('snapshot', { tab: 't1', ...params });
  expect(snap.ok).toBe(true);
  return snap.result as { text: string; generation: number };
}

/** A command the schema refuses: answered `invalid_params` and never acknowledged. */
async function expectRefused(action: string, params: Record<string, unknown>): Promise<void> {
  const refused = relay.command(action, params);
  expect(await refused.outcome, action).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
  expect(relay.acks).not.toContain(refused.commandId);
}

test('negotiates contract 2 on attach and chooses options in native and ARIA dropdowns', async ({ serviceWorker, openPanel, context }) => {
  await start();
  await connectBrowser(serviceWorker, openPanel);
  expect(relay.attaches.length).toBeGreaterThan(0);
  for (const attach of relay.attaches) expect(attach.relay_contract).toBe(2);

  const { text, generation } = await openSite('/primitives', 'E2E Primitives');
  const page = sitePage(context.pages());

  expect(await run('select', { tab: 't1', ref: refOf(text, 'Country'), generation, label: 'Viet Nam' })).toMatchObject({ ok: true, result: { tab: 't1', value: 'Viet Nam' } });
  await expect(page.locator('#status')).toHaveText('Country vn');
  expect(await run('select', { tab: 't1', ref: refOf(text, 'Country'), generation, value: 'us' })).toMatchObject({ ok: true, result: { value: 'United States' } });
  await expect(page.locator('#country')).toHaveValue('us');
  // A label that is the start of another option's label chooses that option, not the longer one.
  expect(await run('select', { tab: 't1', ref: refOf(text, 'Country'), generation, label: 'United' })).toMatchObject({ ok: true, result: { value: 'United' } });
  await expect(page.locator('#country')).toHaveValue('un');
  expect(await run('select', { tab: 't1', ref: refOf(text, 'Country'), generation, label: 'Atlantis' })).toMatchObject({ ok: false, error: { code: 'element_not_found', details: { next_step: 'snapshot' } } });

  // The page script sets the option itself: the page hears the chosen option and no other.
  expect(await run('select', { tab: 't1', ref: refOf(text, 'Cleanup'), generation, label: 'Do nothing' })).toMatchObject({ ok: true, result: { value: 'Do nothing' } });
  expect(await page.evaluate(() => document.body.dataset.cleanup)).toBe('nothing ');

  // A closed ARIA combobox is opened, then its option is pressed.
  expect(await run('select', { tab: 't1', ref: refOf(text, 'Size'), generation, label: 'Large' })).toMatchObject({ ok: true, result: { value: 'Large' } });
  await expect(page.locator('#status')).toHaveText('Size l');

  // Exactly one of value and label.
  await expectRefused('select', { tab: 't1', ref: refOf(text, 'Country'), generation, value: 'vn', label: 'Viet Nam' });
});

test('scrolls a panel by ref, hovers, and extracts text, a table, links and an attribute', async ({ serviceWorker, openPanel, context }) => {
  await start();
  await connectBrowser(serviceWorker, openPanel);
  await openSite('/primitives', 'E2E Primitives');
  const page = sitePage(context.pages());
  // Regions get refs from a mode snapshot; `full` keeps a region that holds nothing to use.
  const { text, generation } = await snapshot({ mode: 'full' });
  const feed = refOf(text, 'Feed');

  // The panel scrolls, the window does not.
  expect(await run('scroll', { tab: 't1', ref: feed, generation, direction: 'down', amount: 'half' })).toMatchObject({ ok: true, result: { tab: 't1' } });
  await expect.poll(() => page.locator('#feed').evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expectRefused('scroll', { tab: 't1', direction: 'into_view' });

  expect(await run('hover', { tab: 't1', ref: refOf(text, 'Help'), generation })).toMatchObject({ ok: true, result: { tab: 't1' } });
  await expect(page.locator('#tip')).toBeVisible();

  const table = await run('extract', { tab: 't1', ref: refOf(text, 'Orders'), generation, kind: 'table' });
  expect(table).toMatchObject({ ok: true, result: { kind: 'table', truncated: false } });
  const rows = (table.result as { rows: string[][] }).rows;
  expect(rows.slice(0, 2)).toEqual([
    ['Order', 'Total'],
    ['1042', '$12.00'],
  ]);
  expect(JSON.stringify(rows)).not.toContain('cell-secret-e2e');

  const links = await run('extract', { tab: 't1', ref: refOf(text, 'Pages'), generation, kind: 'links' });
  expect(links).toMatchObject({
    ok: true,
    result: {
      kind: 'links',
      links: [
        { text: 'Next page', href: `${siteOrigin}/primitives/next` },
        { text: 'Account page', href: `${siteOrigin}/account` },
      ],
    },
  });

  expect(await run('extract', { tab: 't1', ref: refOf(text, 'Next page'), generation, kind: 'attr', attr: 'title' })).toMatchObject({ ok: true, result: { kind: 'attr', value: 'Second page' } });
  await expectRefused('extract', { tab: 't1', ref: refOf(text, 'Notes'), generation, kind: 'attr', attr: 'value' });

  const feedText = await run('extract', { tab: 't1', ref: feed, generation, kind: 'text', max_chars: 40 });
  expect(feedText).toMatchObject({ ok: true, result: { kind: 'text', truncated: true } });
  expect((feedText.result as { text: string }).text).toContain('Feed item 1');

  // Nothing read from the page is kept by the extension.
  const stored = await dumpStorage(serviceWorker);
  for (const pageData of ['Feed item', '1042', 'Second page', 'cell-secret-e2e']) expect(stored).not.toContain(pageData);
});

test('waits for a condition and presses a safe key combination', async ({ serviceWorker, openPanel, context }) => {
  await start();
  await connectBrowser(serviceWorker, openPanel);
  const { text, generation } = await openSite('/primitives', 'E2E Primitives');
  const page = sitePage(context.pages());

  expect(await run('click', { tab: 't1', ref: refOf(text, 'Start timer'), generation })).toMatchObject({ ok: true });
  expect(await run('wait', { tab: 't1', until: 'text', text: 'Timer finished' })).toMatchObject({ ok: true, result: { tab: 't1' } });
  await expect(page.locator('#status')).toHaveText('Timer finished');
  expect(await run('wait', { tab: 't1', until: 'text_gone', text: 'Ready' })).toMatchObject({ ok: true });
  expect(await run('wait', { tab: 't1', until: 'url_contains', url_substring: '/primitives' })).toMatchObject({ ok: true });
  expect(await run('wait', { tab: 't1', until: 'dom_idle' })).toMatchObject({ ok: true });
  await expectRefused('wait', { tab: 't1', until: 'network_idle' });
  expect(await run('wait', { tab: 't1', until: 'text', text: 'This text never appears' }, { deadlineMs: 3_000 })).toMatchObject({ ok: false });

  const after = await snapshot();
  expect(await run('click', { tab: 't1', ref: refOf(after.text, 'Notes'), generation: after.generation })).toMatchObject({ ok: true });
  expect(await run('press', { tab: 't1', key: 'Tab', modifiers: ['Shift'] })).toMatchObject({ ok: true, result: { tab: 't1' } });
  await expect.poll(() => page.evaluate(() => document.body.dataset.combo)).toBe('Shift+Tab');
  await expectRefused('press', { tab: 't1', key: 'Tab', modifiers: ['Alt'] });
  await expectRefused('press', { tab: 't1', key: 'c', modifiers: ['Control'] });
});

test('a dialog over the button is reported as element_obscured with what to do next', async ({ serviceWorker, openPanel, context }) => {
  await start();
  await connectBrowser(serviceWorker, openPanel);
  const { text, generation } = await openSite('/modal', 'E2E Modal');
  const page = sitePage(context.pages());

  const blocked = await run('click', { tab: 't1', ref: refOf(text, 'Continue'), generation });
  expect(blocked).toMatchObject({ ok: false, error: { code: 'element_obscured', details: { obscured_by_role: 'dialog', next_step: 'dismiss_overlay' } } });
  // The hint is fixed words only: nothing the page wrote travels in it.
  expect(JSON.stringify(blocked.error)).not.toContain('Notice text e2e');
  await expect(page.locator('#status')).toHaveText('Ready');

  expect(await run('click', { tab: 't1', ref: refOf(text, 'Close notice'), generation })).toMatchObject({ ok: true });
  const after = await snapshot();
  expect(await run('click', { tab: 't1', ref: refOf(after.text, 'Continue'), generation: after.generation })).toMatchObject({ ok: true });
  await expect(page.locator('#status')).toHaveText('Continued');
});

test('a sign-in wall or a CAPTCHA over the button is reported as human_step_required', async ({ serviceWorker, openPanel, context }) => {
  await start();
  const panel = await connectBrowser(serviceWorker, openPanel);
  const wall = await openSite('/wall', 'E2E Wall');
  expect(await run('click', { tab: 't1', ref: refOf(wall.text, 'Continue'), generation: wall.generation })).toMatchObject({
    ok: false,
    error: { code: 'human_step_required', details: { reason: 'login_required', next_step: 'ask_person' } },
  });
  // The person is told it is their turn, with the agent and the site and nothing from the page.
  const handoff = panel.getByTestId('browser-handoff').first();
  await expect(handoff).toContainText('Researcher needs you to finish a step on 127.0.0.1');
  await expect(handoff).not.toContainText('Password');

  expect(await run('navigate', { tab: 't1', url: `${siteOrigin}/captcha` })).toMatchObject({ ok: true });
  const captcha = await snapshot();
  expect(await run('click', { tab: 't1', ref: refOf(captcha.text, 'Continue'), generation: captcha.generation })).toMatchObject({
    ok: false,
    error: { code: 'human_step_required', details: { reason: 'captcha_detected', next_step: 'ask_person' } },
  });
  await expect(sitePage(context.pages()).locator('#status')).toHaveText('Ready');
});

test('moves back, forward and reloads within the grant', async ({ serviceWorker, openPanel, context }) => {
  await start();
  await connectBrowser(serviceWorker, openPanel);
  const { text, generation } = await openSite('/primitives', 'E2E Primitives');
  // Chrome treats a script's navigation before the load event has finished as a redirect and
  // replaces the history entry, so the link is clicked only once the page is done loading.
  await sitePage(context.pages()).evaluate(
    () =>
      new Promise<void>((resolve) => {
        const settled = () => setTimeout(resolve, 100);
        if (document.readyState === 'complete') settled();
        else window.addEventListener('load', settled, { once: true });
      }),
  );

  // A tab the agent just opened has no page behind it.
  expect(await run('history', { tab: 't1', op: 'back' })).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
  await expectRefused('history', { tab: 't1', op: 'back', url: `${siteOrigin}/account` });

  expect(await run('click', { tab: 't1', ref: refOf(text, 'Next page'), generation })).toMatchObject({ ok: true });
  expect(await run('wait', { tab: 't1', until: 'url_contains', url_substring: '/primitives/next' })).toMatchObject({ ok: true });

  expect(await run('history', { tab: 't1', op: 'back' })).toMatchObject({ ok: true, result: { tab: 't1', url: `${siteOrigin}/primitives`, title: 'E2E Primitives' } });
  expect(await run('history', { tab: 't1', op: 'forward' })).toMatchObject({ ok: true, result: { tab: 't1', url: `${siteOrigin}/primitives/next`, title: 'E2E Next' } });
  expect(await run('history', { tab: 't1', op: 'reload' })).toMatchObject({ ok: true, result: { url: `${siteOrigin}/primitives/next`, title: 'E2E Next' } });
  // Refs of the page before the move are stale.
  expect(await run('click', { tab: 't1', ref: refOf(text, 'Next page'), generation })).toMatchObject({ ok: false, error: { code: 'stale_ref', details: { next_step: 'snapshot' } } });
  expect((await snapshot()).text).toContain('Next page text e2e');
});

test('a Gateway from before contract 2 gets contract 1: attach is retried, new actions are refused, errors carry no details', async ({ serviceWorker, openPanel, context }) => {
  await start(1);
  await connectBrowser(serviceWorker, openPanel);
  // Asked once with the field, refused, then attached without it.
  expect(relay.attaches.map((attach) => attach.relay_contract)).toContain(2);
  expect(relay.attaches.at(-1)).not.toHaveProperty('relay_contract');

  const { text, generation } = await openSite('/modal', 'E2E Modal');
  const blocked = await run('click', { tab: 't1', ref: refOf(text, 'Continue'), generation });
  expect(blocked).toMatchObject({ ok: false, error: { code: 'element_not_interactable' } });
  expect(blocked.error).not.toHaveProperty('details');
  await expect(sitePage(context.pages()).locator('#status')).toHaveText('Ready');

  for (const [action, params] of [
    ['hover', { tab: 't1', ref: refOf(text, 'Continue'), generation }],
    ['history', { tab: 't1', op: 'reload' }],
    ['extract', { tab: 't1', ref: refOf(text, 'Continue'), generation, kind: 'text' }],
    ['wait', { tab: 't1', until: 'dom_idle' }],
    ['press', { tab: 't1', key: 'Tab', modifiers: ['Shift'] }],
  ] as const) {
    // Contract 2 actions and parameters on a contract 1 socket: refused cleanly, nothing runs.
    expect(await run(action, params), action).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  }
  // Contract 1 commands work as before.
  expect(await run('wait', { tab: 't1', text: 'Notice text e2e' })).toMatchObject({ ok: true });
});
