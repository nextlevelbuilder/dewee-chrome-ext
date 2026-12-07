/**
 * Side panel ergonomics against the real build: a self-hosted profile turns browser control on
 * from the header, unsent text survives the panel closing, and a grant gets one more hour. A
 * loopback test relay plays the Gateway.
 */
import type { Worker } from '@playwright/test';
import { expect, test } from './fixtures';
import { BrowserRelay, RELAY_API_KEY, startPageServer } from './support/browser-relay';
import { connectedBrowser } from './support/connect-browser';

let relay: BrowserRelay;
let site: Awaited<ReturnType<typeof startPageServer>>;
let siteOrigin: string;
let connectBrowser: ReturnType<typeof connectedBrowser>['connectBrowser'];
let run: ReturnType<typeof connectedBrowser>['run'];

test.beforeEach(async () => {
  relay = new BrowserRelay();
  await relay.start();
  site = await startPageServer();
  siteOrigin = `http://127.0.0.1:${site.port}`;
  ({ connectBrowser, run } = connectedBrowser(relay, () => siteOrigin));
});

test.afterEach(async () => {
  await relay.stop();
  await site.stop();
});

/** A self-hosted profile with its test API key; "Connected browser" as given. */
async function seedProfile(worker: Worker, connectedBrowserPref: boolean): Promise<void> {
  await worker.evaluate(
    async ({ origin, key, connected }) => {
      await chrome.storage.session.set({ 'credential:p_e2e': { kind: 'api_key', apiKey: key } });
      await chrome.storage.local.set({
        settings: {
          version: 1,
          profiles: [{ id: 'p_e2e', name: 'Local gateway', kind: 'gateway', origin, remember: false }],
          activeProfileId: 'p_e2e',
          selections: {},
          prefs: { theme: 'system', locale: 'en', showReasoning: false, showToolDetails: false, askOnSelection: false, connectedBrowser: connected },
        },
      });
    },
    { origin: relay.origin, key: RELAY_API_KEY, connected: connectedBrowserPref },
  );
}

const storage = (worker: Worker) =>
  worker.evaluate(async () => {
    const [local, session] = await Promise.all([chrome.storage.local.get(null), chrome.storage.session.get(null)]);
    return { local: JSON.stringify(local), session: JSON.stringify(session), sessionKeys: Object.keys(session) };
  });

test('a self-hosted profile turns browser control on from the header in one click', async ({ serviceWorker, openPanel }) => {
  await seedProfile(serviceWorker, false);
  const panel = await openPanel();
  // The icon is there before anything is switched on in Settings.
  await panel.getByTestId('browser-toggle').click();
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  await expect(drawer.getByTestId('browser-off')).toBeVisible();
  expect(relay.methods).not.toContain('connect');

  await drawer.getByRole('button', { name: 'Turn on browser use' }).click();
  await expect(drawer.getByTestId('browser-status')).toHaveText('Connected');
  await expect(drawer.getByRole('button', { name: 'Register this browser' })).toBeVisible();

  // And off again from the same place.
  await drawer.getByTestId('browser-turn-off').click();
  await expect(drawer.getByTestId('browser-off')).toBeVisible();
});

test('unsent text survives closing the panel, per conversation, in session storage only', async ({ serviceWorker, openPanel }) => {
  await seedProfile(serviceWorker, false);
  const text = 'a half-written question for the agent';
  const panel = await openPanel();
  const composer = panel.locator('textarea.composer-input');
  await expect(composer).toBeEnabled();
  await composer.fill(text);
  await panel.close();

  const kept = await storage(serviceWorker);
  expect(kept.sessionKeys.filter((key) => key.startsWith('composerDraft:p_e2e:'))).toHaveLength(1);
  expect(kept.local).not.toContain(text);

  const reopened = await openPanel();
  const restored = reopened.locator('textarea.composer-input');
  await expect(restored).toHaveValue(text);

  // Emptying the box removes the stored draft.
  await restored.fill('');
  await expect.poll(async () => (await storage(serviceWorker)).session).not.toContain('composerDraft:');
});

test('a grant gets one more hour without the agent losing its tab', async ({ serviceWorker, openPanel }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  const before = relay.activeGrant()!;
  expect(await run('open', { url: `${siteOrigin}/account` })).toMatchObject({ ok: true, result: { tab: 't1' } });

  await drawer.getByTestId('grant-extend').click();
  await expect.poll(() => relay.grants.get(before.grant_id)?.revoked_at ?? null).not.toBeNull();
  const after = relay.activeGrant()!;
  expect(after.grant_id).not.toBe(before.grant_id);
  expect(after).toMatchObject({ origins: before.origins, agent_ids: before.agent_ids, capabilities: before.capabilities });
  expect(Date.parse(after.expires_at)).toBeGreaterThan(Date.parse(before.expires_at) + 50 * 60_000);
  await expect(drawer.getByTestId('browser-grants').getByRole('listitem')).toHaveCount(1);

  // The tab opened under the old grant still answers under the new one; the old grant does not.
  expect(await run('snapshot', { tab: 't1' })).toMatchObject({ ok: true });
  expect(await run('tabs', {}, { grantId: before.grant_id })).toMatchObject({ ok: false, error: { code: 'no_grant' } });
});

test('the line of a tab an agent controls brings that tab to the front', async ({ serviceWorker, openPanel, context }) => {
  const panel = await connectBrowser(serviceWorker, openPanel);
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  expect(await run('open', { url: `${siteOrigin}/account` })).toMatchObject({ ok: true });
  await panel.bringToFront();

  await drawer.getByTestId('browser-tab-link').first().click();
  const agentTab = context.pages().find((page) => page.url().startsWith(siteOrigin));
  expect(agentTab).toBeDefined();
  await expect.poll(() => agentTab!.evaluate(() => document.visibilityState)).toBe('visible');
});
