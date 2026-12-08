/**
 * Connected browser against the real build: a loopback test relay plays the Gateway (connect,
 * enroll, attach, grant.create, browser.command) and a loopback page server plays the site.
 * The person's side (enroll, allow, approve, Stop, revoke) goes through the real side panel.
 */
import { dumpStorage, expect, test } from './fixtures';
import { BrowserRelay, startPageServer } from './support/browser-relay';
import { connectedBrowser, refOf } from './support/connect-browser';
import { expectNewTabBlocked, expectOffGrantNavigationBlocked, expectSharedTabNavigationBlocked } from './support/off-grant-navigation';

/** How long new commands are refused in a tab after the person used it (`USER_INPUT_HOLD_MS` in src/browser/tabs.ts). */
const USER_INPUT_HOLD_MS = 5_000;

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

test('the Standard build has no debugger permission and announces only standard', async ({ serviceWorker, openPanel }) => {
  const manifest = await serviceWorker.evaluate(() => chrome.runtime.getManifest());
  expect(manifest.permissions ?? []).not.toContain('debugger');
  expect(manifest.optional_permissions ?? []).not.toContain('debugger');
  // The navigation fence blocks with session rules; it needs no wider request or tab permission.
  expect(manifest.permissions).toContain('declarativeNetRequest');
  for (const permission of ['declarativeNetRequestWithHostAccess', 'webRequest', 'webNavigation', 'tabs']) expect(manifest.permissions ?? []).not.toContain(permission);
  const panel = await connectBrowser(serviceWorker, openPanel);
  expect(relay.capabilities.length).toBeGreaterThan(0);
  for (const announced of relay.capabilities) expect(announced).toEqual(['standard']);
  await expect(panel.getByTestId('browser-advanced')).toHaveCount(0);
});

test('an allowed agent opens, reads, types and clicks on the granted site', async ({ serviceWorker, openPanel }) => {
  await connectBrowser(serviceWorker, openPanel);
  const { text, generation } = await openSite();

  expect(text).toContain('heading "Account" level=1');
  expect(text).toMatch(/\[e\d+\] textbox "Email"/);
  expect(text).toMatch(/textbox "Password" type=password value=\[redacted\]/);
  expect(text).not.toContain('hunter2-e2e-secret');
  expect(text).not.toContain('hidden-token-e2e');
  expect(text).not.toContain('Hidden text e2e');

  expect(await run('type', { tab: 't1', ref: refOf(text, 'Email'), generation, text: 'ada@example.test' })).toMatchObject({ ok: true, result: { value: 'ada@example.test', submitted: false } });
  expect(await run('type', { tab: 't1', ref: refOf(text, 'Password'), generation, text: 'guess' })).toMatchObject({ ok: false, error: { code: 'sensitive_field' } });
  expect(await run('click', { tab: 't1', ref: refOf(text, 'Next'), generation })).toMatchObject({ ok: true, result: { tab: 't1' } });

  const after = await run('snapshot', { tab: 't1' });
  expect((after.result as { text: string }).text).toContain('Clicked next');
  expect((after.result as { text: string }).text).toContain('value="ada@example.test"');
  expect(await run('click', { tab: 't1', ref: refOf(text, 'Next'), generation: generation + 5 })).toMatchObject({ ok: false, error: { code: 'stale_ref' } });

  // Nothing from the page or the typed text is kept by the extension.
  const stored = await dumpStorage(serviceWorker);
  for (const pageData of ['ada@example.test', 'Clicked next', 'hunter2', 'E2E Shop', 'textbox']) expect(stored).not.toContain(pageData);
});

test('sites outside the grant and restricted pages are refused', async ({ serviceWorker, openPanel }) => {
  await connectBrowser(serviceWorker, openPanel);
  expect(await run('open', { url: `http://localhost:${site.port}/account` })).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });
  expect(await run('open', { url: 'chrome://settings/' })).toMatchObject({ ok: false, error: { code: 'restricted_page' } });
  expect(await run('snapshot', { tab: 't9' })).toMatchObject({ ok: false, error: { code: 'tab_not_owned' } });
  expect(await run('tabs', {}, { agentId: '0f6b6d55-1b36-4e2e-9a39-5a1f6a0c0aff' })).toMatchObject({ ok: false, error: { code: 'no_grant' } });
  expect(await run('screenshot', { tab: 't1' })).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
});

test('a redirect, a form, a link or a frame never takes an agent tab to a site outside the grant', async ({ serviceWorker, openPanel, context }) => {
  await connectBrowser(serviceWorker, openPanel);
  await expectOffGrantNavigationBlocked({ run, relay, site, siteOrigin, context, serviceWorker });
});

test('a link or a form that opens a new tab from an agent tab is refused before anything is sent', async ({ serviceWorker, openPanel, context }) => {
  await connectBrowser(serviceWorker, openPanel);
  await expectNewTabBlocked({ run, site, siteOrigin, context });
});

test('a link or a form the agent clicks in a shared tab never reaches a site outside the grant', async ({ serviceWorker, openPanel, context }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  await expectSharedTabNavigationBlocked({ run, relay, site, siteOrigin, context, serviceWorker, panel });
});

test('the person can leave the grant in an agent tab once they paused the agent', async ({ serviceWorker, openPanel, context }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  await openSite();
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  const rules = () => serviceWorker.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).length);
  expect(await rules()).toBe(2);

  await drawer.getByRole('button', { name: 'Pause' }).click();
  await expect.poll(rules).toBe(0);
  const page = context.pages().find((p) => p.url().startsWith(siteOrigin))!;
  await page.goto(`http://localhost:${site.port}/collect?by=person`);
  expect(site.collected).toEqual([`localhost:${site.port}/collect?by=person`]);
  await page.goto(`${siteOrigin}/account`);

  await drawer.getByRole('button', { name: 'Resume' }).click();
  await expect.poll(rules).toBe(2);
  expect(await run('snapshot', { tab: 't1' })).toMatchObject({ ok: true });
});

test('a read-only grant cannot act on the page', async ({ serviceWorker, openPanel }) => {
  await connectBrowser(serviceWorker, openPanel, 'read');
  expect(await run('open', { url: `${siteOrigin}/account` })).toMatchObject({ ok: false, error: { code: 'capability_not_granted' } });
});

test('a risky click waits for the person, and a denial stops it', async ({ serviceWorker, openPanel, context }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  const { text, generation } = await openSite();
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  const ref = refOf(text, 'Delete account');

  const denied = relay.command('click', { tab: 't1', ref, generation });
  const card = drawer.getByTestId('browser-approval');
  await expect(card).toContainText('Researcher wants to click “Delete account” on 127.0.0.1');
  await card.getByRole('button', { name: 'Deny' }).click();
  expect(await denied.outcome).toMatchObject({ ok: false, error: { code: 'approval_denied' } });

  const approved = relay.command('click', { tab: 't1', ref, generation });
  await card.getByRole('button', { name: 'Allow once' }).click();
  expect(await approved.outcome).toMatchObject({ ok: true });
  const page = context.pages().find((p) => p.url().startsWith(siteOrigin));
  await expect(page!.locator('#status')).toHaveText('Account deleted');

  // With no side panel open, nobody can approve: the action is denied, never auto-approved.
  await panel.close();
  await expect.poll(() => relay.command('click', { tab: 't1', ref, generation }).outcome).toMatchObject({ ok: false, error: { code: 'approval_denied' } });
});

test('typing with submit and pressing Enter wait for the person, showing what would be sent', async ({ serviceWorker, openPanel }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  const { text, generation } = await openSite();
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  const card = drawer.getByTestId('browser-approval');

  const typed = relay.command('type', { tab: 't1', ref: refOf(text, 'Email'), generation, text: 'ada@example.test\nplease send', submit: true });
  await expect(card).toContainText(`Researcher wants to type into “Email” on 127.0.0.1:${site.port} and submit it.`);
  await expect(card.getByTestId('browser-approval-preview')).toHaveText('Text to send: ada@example.test please send');
  await card.getByRole('button', { name: 'Deny' }).click();
  expect(await typed.outcome).toMatchObject({ ok: false, error: { code: 'approval_denied' } });

  const pressed = relay.command('press', { tab: 't1', key: 'Enter' });
  await expect(card).toContainText('Researcher wants to press Enter');
  await card.getByRole('button', { name: 'Deny' }).click();
  expect(await pressed.outcome).toMatchObject({ ok: false, error: { code: 'approval_denied' } });

  // The preview lived only in the card.
  expect(await dumpStorage(serviceWorker)).not.toContain('please send');
});

test('Stop preempts a running command and refuses new ones until Resume', async ({ serviceWorker, openPanel }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  await openSite();
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });

  const waiting = relay.command('wait', { tab: 't1', text: 'This text never appears' });
  await expect.poll(() => relay.acks.includes(waiting.commandId)).toBe(true);
  await drawer.getByRole('button', { name: 'Stop' }).click();
  expect(await waiting.outcome).toMatchObject({ ok: false, error: { code: 'cancelled' } });
  expect(relay.controlStates).toContain('stopped');

  expect(await run('snapshot', { tab: 't1' })).toMatchObject({ ok: false, error: { code: 'device_paused' } });
  await drawer.getByRole('button', { name: 'Resume' }).click();
  await expect.poll(() => relay.controlStates.at(-1)).toBe('active');
  // Stop released the agent's tabs; it has to open a new one.
  expect(await run('snapshot', { tab: 't1' })).toMatchObject({ ok: false, error: { code: 'tab_not_owned' } });
});

test('the person typing or clicking inside a frame of the agent tab pauses control', async ({ serviceWorker, openPanel, context }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  const { text, generation } = await openSite('/frames', 'E2E Frames');
  const page = context.pages().find((p) => p.url().startsWith(siteOrigin))!;
  const takeover = drawer.getByText('Paused because you used a tab an agent was controlling');
  const resume = async () => {
    await drawer.getByRole('button', { name: 'Resume' }).click();
    await expect.poll(() => relay.controlStates.at(-1)).toBe('active');
    // The device is active again once the relay confirmed it; the panel shows that.
    await expect(takeover).toBeHidden();
    await page.bringToFront();
  };
  await page.bringToFront();

  // The agent typing into the same-site frame moves focus there itself: that is not a takeover.
  expect(await run('type', { tab: 't1', ref: refOf(text, 'Inner note'), generation, text: 'from the agent' })).toMatchObject({ ok: true, result: { value: 'from the agent' } });
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('title') ?? '')).toBe('Same site');
  await page.waitForTimeout(700);
  expect(relay.controlStates).not.toContain('paused');

  // The person types in that frame, where focus already is: only a watcher inside the frame sees the key.
  await page.keyboard.press('x');
  await expect.poll(() => relay.controlStates.at(-1)).toBe('paused');
  await expect(takeover).toBeVisible();
  expect(await run('snapshot', { tab: 't1' })).toMatchObject({ ok: false, error: { code: 'device_paused' } });

  // They click inside another site's frame, which the grant does not cover and no script runs in.
  // Such a frame does not load while the agent may act (the navigation fence); it can still be
  // there, loaded while control was paused, as it is now.
  await expect.poll(() => serviceWorker.evaluate(() => chrome.declarativeNetRequest.getSessionRules())).toEqual([]);
  await page.reload();
  await expect.poll(() => page.frames().some((f) => f.url().includes('/foreign'))).toBe(true);
  await resume();
  // The tab stays theirs for a few seconds after they used it; the agent's next input then puts the watcher into the new document.
  await page.waitForTimeout(USER_INPUT_HOLD_MS + 200);
  expect(await run('press', { tab: 't1', key: 'Escape' })).toMatchObject({ ok: true });
  await page.frameLocator('iframe[title="Other site"]').getByRole('button', { name: 'Foreign button' }).click();
  await expect.poll(() => relay.controlStates.at(-1)).toBe('paused');
  await expect(takeover).toBeVisible();

  // Back in the same-site frame with the mouse.
  await resume();
  await page.frameLocator('iframe[title="Same site"]').getByRole('button').click();
  await expect.poll(() => relay.controlStates.at(-1)).toBe('paused');

  // Only the fact that they used the tab was reported: nothing typed or shown in a frame is kept.
  const stored = await dumpStorage(serviceWorker);
  for (const pageData of ['from the agent', 'Foreign', 'Inner']) expect(stored).not.toContain(pageData);
});

test('the agent typing into a frame nested in a frame is not a takeover, and the person typing there is', async ({ serviceWorker, openPanel, context }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  const { text, generation } = await openSite('/nested-frames', 'E2E Nested Frames');
  const page = context.pages().find((p) => p.url().startsWith(siteOrigin))!;
  const middle = page.frames().find((f) => f.url().endsWith('/middle'))!;
  await page.bringToFront();

  // The page script runs in the top frame; the watcher of the frame in between sees focus go past it.
  expect(await run('type', { tab: 't1', ref: refOf(text, 'Inner note'), generation, text: 'from the agent' })).toMatchObject({ ok: true, result: { value: 'from the agent' } });
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('title') ?? '')).toBe('Outer frame');
  await expect.poll(() => middle.evaluate(() => document.activeElement?.getAttribute('title') ?? '')).toBe('Same site');
  await page.waitForTimeout(700);
  expect(relay.controlStates).not.toContain('paused');
  // A second step, with focus already there, stays the agent's too.
  expect(await run('click', { tab: 't1', ref: refOf(text, 'Inner button'), generation })).toMatchObject({ ok: true });
  await page.waitForTimeout(700);
  expect(relay.controlStates).not.toContain('paused');

  // The person's key in the innermost frame is seen by the watcher there.
  await page.keyboard.press('x');
  await expect.poll(() => relay.controlStates.at(-1)).toBe('paused');
  await expect(drawer.getByText('Paused because you used a tab an agent was controlling')).toBeVisible();
});

test('revoking the grant stops the running command and every later one', async ({ serviceWorker, openPanel }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  await openSite();
  const grantId = relay.activeGrant()!.grant_id;

  const waiting = relay.command('wait', { tab: 't1', text: 'This text never appears' });
  await expect.poll(() => relay.acks.includes(waiting.commandId)).toBe(true);
  relay.revokeGrant(grantId);
  expect(await waiting.outcome).toMatchObject({ ok: false, error: { code: 'grant_revoked' } });
  expect(await run('tabs', {}, { grantId })).toMatchObject({ ok: false, error: { code: 'no_grant' } });

  // Revoke from the panel as well: the grant disappears from the list and from the relay.
  await panel.reload();
  await panel.getByTestId('browser-toggle').click();
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  await expect(drawer.getByText('No agent can use this browser.')).toBeVisible();
});

test('revoking a grant from the side panel', async ({ serviceWorker, openPanel }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  const grantId = relay.activeGrant()!.grant_id;
  await drawer.getByTestId('browser-grants').getByRole('button', { name: 'Revoke' }).click();
  await expect(drawer.getByText('No agent can use this browser.')).toBeVisible();
  expect(relay.grants.get(grantId)?.revoked_at).toBeTruthy();
  expect(await run('tabs', {}, { grantId })).toMatchObject({ ok: false, error: { code: 'no_grant' } });
});
