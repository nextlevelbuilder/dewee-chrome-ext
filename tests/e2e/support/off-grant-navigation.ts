/**
 * The navigation fence against the real build, shared by the Standard and Advanced specs: every way
 * an agent could make its tab load a document from a site outside the grant is tried, and the site
 * outside the grant (the same loopback server under `localhost`) must not receive a single request.
 */
import type { BrowserContext, Page, Worker } from '@playwright/test';
import { expect } from '../fixtures';
import { AGENT, type BrowserRelay, type CommandOutcome, type startPageServer } from './browser-relay';
import { refOf } from './connect-browser';

type Run = (action: string, params: Record<string, unknown>) => Promise<CommandOutcome>;

interface FenceCase {
  run: Run;
  relay: BrowserRelay;
  site: Awaited<ReturnType<typeof startPageServer>>;
  siteOrigin: string;
  context: BrowserContext;
  serviceWorker: Worker;
}

/** Chrome blocked the navigation, so the command ends refused (or unconfirmed), never ok. */
function expectRefused(outcome: CommandOutcome): void {
  expect(outcome.ok).toBe(false);
  expect(['origin_not_granted', 'outcome_unknown']).toContain(outcome.error?.code);
}

export async function expectOffGrantNavigationBlocked({ run, relay, site, siteOrigin, context, serviceWorker }: FenceCase): Promise<void> {
  const outside = `localhost:${site.port}`;
  const redirect = `${siteOrigin}/out?to=${encodeURIComponent(`http://${outside}/collect?d=secret-from-page`)}`;
  const sessionRules = () => serviceWorker.evaluate(() => chrome.declarativeNetRequest.getSessionRules());

  /** A fresh agent tab on `/leak`, with a snapshot of it. */
  const openLeak = async () => {
    const opened = await run('open', { url: `${siteOrigin}/leak` });
    expect(opened).toMatchObject({ ok: true, result: { url: `${siteOrigin}/leak`, title: 'E2E Leak' } });
    const tab = (opened.result as { tab: string }).tab;
    const snap = await run('snapshot', { tab });
    expect(snap.ok).toBe(true);
    return { tab, ...(snap.result as { text: string; generation: number }) };
  };

  // 1. An open redirect on the granted site, as the URL of `open`: the tab is closed, nothing is sent.
  expect(await run('open', { url: redirect })).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });

  // 2. The same redirect through `navigate` in a tab the agent already has.
  const first = await openLeak();
  expect(await run('navigate', { tab: first.tab, url: redirect })).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });

  // 3. A form whose action is another origin, with text the agent typed.
  const form = await openLeak();
  expect(await run('type', { tab: form.tab, ref: refOf(form.text, 'Note'), generation: form.generation, text: 'secret-typed' })).toMatchObject({ ok: true });
  expectRefused(await run('click', { tab: form.tab, ref: refOf(form.text, 'Lookup'), generation: form.generation }));

  // 4. A link to another origin.
  const link = await openLeak();
  expectRefused(await run('click', { tab: link.tab, ref: refOf(link.text, 'Partner site'), generation: link.generation }));

  // 5. A form that sends its field into a frame: the top page stays, the frame's request is blocked.
  const frame = await openLeak();
  expect(await run('click', { tab: frame.tab, ref: refOf(frame.text, 'Preview'), generation: frame.generation })).toMatchObject({ ok: true });
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(site.collected).toEqual([]);

  // The rules name only the agent's tabs and let them load the granted origin and nothing else.
  const rules = await sessionRules();
  expect(rules.find((rule) => rule.action.type === 'block')?.condition).toMatchObject({ resourceTypes: ['main_frame', 'sub_frame', 'ping'] });
  expect(rules.find((rule) => rule.action.type === 'block')?.condition.tabIds).toHaveLength(4);
  expect(rules.filter((rule) => rule.action.type === 'allow').map((rule) => rule.condition.urlFilter)).toEqual([`|${siteOrigin}/`]);

  // The same pages in a tab of the person's own are not touched: every one of those requests arrives.
  const own = await context.newPage();
  await own.goto(redirect);
  await own.goto(`${siteOrigin}/leak`);
  await own.getByRole('button', { name: 'Preview' }).click();
  await expect.poll(() => site.collected).toEqual([`${outside}/collect?d=secret-from-page`, `${outside}/collect?via=frame`]);
  await own.close();

  // Once the grant is gone the rules are gone, and the tab the agent used goes anywhere again.
  relay.revokeGrant(relay.activeGrant()!.grant_id);
  await expect.poll(sessionRules).toEqual([]);
  const released = context.pages().find((page) => page.url() === `${siteOrigin}/leak`);
  await released!.goto(`http://${outside}/collect?after=revoke`);
  expect(site.collected.at(-1)).toBe(`${outside}/collect?after=revoke`);
}

/**
 * The same in a tab the person shared ("Let the agent use this tab"), which is fenced only while a
 * command acts in it: a link and a form the agent clicks there must not reach the other site either.
 */
export async function expectSharedTabNavigationBlocked({ run, relay, site, siteOrigin, context, serviceWorker, panel }: FenceCase & { panel: Page }): Promise<void> {
  // Only the shared-tab grant is left, so commands go out under it.
  relay.revokeGrant(relay.activeGrant()!.grant_id);
  const own = await context.newPage();

  /** The person opens `/leak` in their own tab and shares it; returns the shared tab's handle and a snapshot. */
  const share = async () => {
    await expect.poll(() => relay.activeGrant()).toBeUndefined();
    await own.goto(`${siteOrigin}/leak`);
    const tabId = await serviceWorker.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id, `${siteOrigin}/leak`);
    expect(tabId).toBeDefined();
    const shared = await panel.evaluate((message) => chrome.runtime.sendMessage(message), { type: 'browser.share.start', tabId, agentId: AGENT.id, agentName: AGENT.name });
    expect(shared).toEqual({ ok: true });
    const tab = relay.activeGrant()?.tab;
    expect(tab).toMatch(/^s_/);
    const snap = await run('snapshot', { tab });
    expect(snap).toMatchObject({ ok: true });
    return { tab, ...(snap.result as { text: string; generation: number }) };
  };

  // A link to another origin. The tab left its origin (Chrome's blocked page), so the share ends.
  const link = await share();
  expectRefused(await run('click', { tab: link.tab, ref: refOf(link.text, 'Partner site'), generation: link.generation }));

  // A form whose action is another origin, with text the agent typed.
  const form = await share();
  expect(await run('type', { tab: form.tab, ref: refOf(form.text, 'Note'), generation: form.generation, text: 'secret-typed' })).toMatchObject({ ok: true });
  expectRefused(await run('click', { tab: form.tab, ref: refOf(form.text, 'Lookup'), generation: form.generation }));

  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(site.collected).toEqual([]);

  // Between commands the tab is the person's own again: they follow the same link and it arrives.
  await expect.poll(() => relay.activeGrant()).toBeUndefined();
  await own.goto(`${siteOrigin}/leak`);
  await own.getByRole('link', { name: 'Partner site' }).click();
  await expect.poll(() => site.collected).toEqual([`localhost:${site.port}/collect?via=link`]);
}

/**
 * A link or a form that opens a new tab or window from an agent tab: the new tab would not be the
 * agent's, so the fence could not hold it before its first request. The click is refused with
 * nothing sent, whether the new tab would show a site outside the grant or the granted one, and no
 * tab is opened. The same link and form in a tab of the person's own still open and arrive.
 */
export async function expectNewTabBlocked({ run, site, siteOrigin, context }: Pick<FenceCase, 'run' | 'site' | 'siteOrigin' | 'context'>): Promise<void> {
  const opened = await run('open', { url: `${siteOrigin}/new-tab` });
  expect(opened).toMatchObject({ ok: true, result: { title: 'E2E New Tab' } });
  const tab = (opened.result as { tab: string }).tab;
  const snap = await run('snapshot', { tab });
  const { text, generation } = snap.result as { text: string; generation: number };
  const pages = context.pages().length;

  // A link with target _blank to another origin.
  expect(await run('click', { tab, ref: refOf(text, 'Partner offer'), generation })).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });
  // A form with target _blank, with text the agent typed.
  expect(await run('type', { tab, ref: refOf(text, 'Memo'), generation, text: 'secret-typed' })).toMatchObject({ ok: true });
  expect(await run('click', { tab, ref: refOf(text, 'Send memo'), generation })).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });
  // A link with target _blank that stays on the granted site: the new tab would not be fenced either.
  expect(await run('click', { tab, ref: refOf(text, 'Same-site offer'), generation })).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });
  // A button with no action of its own inside a target _blank link: Chrome follows the link.
  const buttons = text.split('\n').filter((line) => line.includes('button "')).join('\n');
  expect(await run('click', { tab, ref: refOf(buttons, 'Read more'), generation })).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });
  // The same button slotted into a shadow-DOM target _blank link (declarative shadow DOM, no script).
  expect(await run('click', { tab, ref: refOf(buttons, 'Slotted more'), generation })).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });
  // Text slotted straight into such a host: the host is what the agent clicks.
  expect(await run('click', { tab, ref: refOf(buttons, 'Slotted text'), generation })).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });

  // Under <base target="_blank">, an empty target, form target or formtarget takes the base target.
  const based = await run('open', { url: `${siteOrigin}/new-tab-base` });
  expect(based).toMatchObject({ ok: true, result: { title: 'E2E New Tab Base' } });
  const baseTab = (based.result as { tab: string }).tab;
  const baseSnap = (await run('snapshot', { tab: baseTab })).result as { text: string; generation: number };
  for (const name of ['Empty target offer', 'Send empty target', 'Send empty formtarget']) {
    expect(await run('click', { tab: baseTab, ref: refOf(baseSnap.text, name), generation: baseSnap.generation }), name).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });
  }

  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(site.collected).toEqual([]);
  // Only the agent tab opened for the base page: no click opened one.
  expect(context.pages()).toHaveLength(pages + 1);

  // The person's own tab: the link and the form open their new tabs and reach the other site.
  const own = await context.newPage();
  await own.goto(`${siteOrigin}/new-tab`);
  await Promise.all([context.waitForEvent('page'), own.getByRole('link', { name: 'Partner offer' }).click()]);
  await own.getByLabel('Memo').fill('typed-by-person');
  await Promise.all([context.waitForEvent('page'), own.getByRole('button', { name: 'Send memo' }).click()]);
  await Promise.all([context.waitForEvent('page'), own.getByRole('button', { name: 'Read more' }).click()]);
  await Promise.all([context.waitForEvent('page'), own.getByRole('button', { name: 'Slotted more' }).click()]);
  await Promise.all([context.waitForEvent('page'), own.getByRole('button', { name: 'Slotted text' }).click()]);
  // Chrome opens a new tab for each empty target under the base, which is why the agent's clicks were refused.
  await own.goto(`${siteOrigin}/new-tab-base`);
  await Promise.all([context.waitForEvent('page'), own.getByRole('link', { name: 'Empty target offer' }).click()]);
  await Promise.all([context.waitForEvent('page'), own.getByRole('button', { name: 'Send empty target' }).click()]);
  await Promise.all([context.waitForEvent('page'), own.getByRole('button', { name: 'Send empty formtarget' }).click()]);
  await expect.poll(() => [...site.collected].sort()).toEqual([
    `localhost:${site.port}/collect?d=typed-by-person`,
    `localhost:${site.port}/collect?via=blank-link`,
    `localhost:${site.port}/collect?via=button-in-link`,
    `localhost:${site.port}/collect?via=empty-form-target`,
    `localhost:${site.port}/collect?via=empty-formtarget`,
    `localhost:${site.port}/collect?via=empty-target`,
    `localhost:${site.port}/collect?via=slotted-button`,
    `localhost:${site.port}/collect?via=slotted-text`,
  ]);
}
