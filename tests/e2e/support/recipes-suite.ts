/**
 * Recipes against the real build, for both build profiles (docs/adr/adr-005): a `recipe_run`
 * command on a real page with the Recipe Receipt in the real side panel, and the fallback against a
 * Gateway that does not know the recipe contract. The Standard spec and the Advanced spec (debugger
 * on) run the same tests, so a locator resolves to the same control through either adapter.
 */
import type { Page, Worker } from '@playwright/test';
import { dumpStorage, expect, test } from '../fixtures';
import { BrowserRelay, startPageServer } from './browser-relay';
import { connectedBrowser } from './connect-browser';

export function recipesSuite(profile: 'standard' | 'advanced'): void {
  type Result = Record<string, unknown>;

  let relay: BrowserRelay;
  let site: Awaited<ReturnType<typeof startPageServer>>;
  let siteOrigin: string;
  let helpers: ReturnType<typeof connectedBrowser>;

  const start = async (recipeContract: boolean) => {
    relay = new BrowserRelay({ relayContract: 2, recipeContract });
    await relay.start();
    site = await startPageServer();
    siteOrigin = `http://127.0.0.1:${site.port}`;
    helpers = connectedBrowser(relay, () => siteOrigin);
  };

  test.afterEach(async () => {
    await relay?.stop();
    await site?.stop();
  });

  /** Registers the browser and, on the Advanced build, turns the debugger on so the debugger adapter runs the steps. */
  const connect = async (worker: Worker, openPanel: () => Promise<Page>) => {
    const panel = await helpers.connectBrowser(worker, openPanel);
    if (profile === 'advanced') {
      const enable = panel.getByRole('dialog', { name: 'Browser control' }).getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
      await enable.click();
      await expect(enable).toBeChecked();
      await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
    }
    return panel;
  };

  const recipe = (steps: unknown[], params: Record<string, string> = {}) => ({ tab: 't1', recipe_id: 'rcp_e2e', recipe_version: 1, origin: siteOrigin, name: 'Profile update', steps, params });

  /** Sends a recipe that writes, answers its receipt in the panel and returns the command's result. */
  async function runWithReceipt(panel: Page, params: Record<string, unknown>): Promise<Result> {
    const { outcome } = relay.command('recipe_run', params);
    const card = panel.getByRole('dialog', { name: 'Browser control' }).getByTestId('browser-approval');
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId('recipe-receipt')).toBeVisible();
    await card.getByRole('button', { name: 'Allow once' }).click();
    const done = await outcome;
    expect(done, JSON.stringify(done.error ?? {})).toMatchObject({ ok: true });
    return done.result as Result;
  }

  test('a recipe runs its steps in one command after one receipt, and reports drift and refusals as a report', async ({ context, serviceWorker, openPanel }) => {
    await start(true);
    const panel = await connect(serviceWorker, openPanel);
    expect(relay.attaches.at(-1)).toMatchObject({ relay_contract: 2, recipe_contract: 1 });
    expect(Object.keys(relay.attaches.at(-1) ?? {}).slice(-2)).toEqual(['relay_contract', 'recipe_contract']);

    expect(await helpers.run('open', { url: `${siteOrigin}/app` })).toMatchObject({ ok: true });
    const app = context.pages().find((page) => page.url() === `${siteOrigin}/app`) as Page;
    expect(app).toBeDefined();

    // ---- Four steps, one command, one card. ----
    const params = recipe(
      [
        { action: 'type', locator: { role: 'textbox', name: 'Name', exact: true }, param: 'name' },
        { action: 'click', locator: { role: 'button', name: 'More options', exact: true } },
        { action: 'wait', text: 'Ready' },
        { action: 'extract', locator: { role: 'button', name: 'More options' } },
      ],
      { name: 'Grace' },
    );
    const { outcome } = relay.command('recipe_run', params);
    const drawer = panel.getByRole('dialog', { name: 'Browser control' });
    const card = drawer.getByTestId('browser-approval');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText('Profile update');
    const receipt = card.getByTestId('recipe-receipt');
    await expect(receipt.getByRole('listitem')).toHaveCount(4);
    await expect(receipt).toContainText('Name');
    await expect(receipt).toContainText('Grace');
    await expect(receipt).toContainText('More options');
    // Nothing ran while the receipt waited.
    expect(await app.locator('#name').inputValue()).toBe('Ada');
    expect(await app.locator('#more').getAttribute('aria-expanded')).toBe('false');
    await card.getByRole('button', { name: 'Allow once' }).click();
    const done = await outcome;
    expect(done, JSON.stringify(done.error ?? {})).toMatchObject({ ok: true });
    expect(done.result).toMatchObject({
      tab: 't1',
      url: `${siteOrigin}/app`,
      recipe_id: 'rcp_e2e',
      recipe_version: 1,
      status: 'completed',
      completed_count: 4,
      steps: [
        { step_index: 0, action: 'type', status: 'ok', postcondition_verdict: 'skipped' },
        { step_index: 1, action: 'click', status: 'ok' },
        { step_index: 2, action: 'wait', status: 'ok' },
        { step_index: 3, action: 'extract', status: 'ok', extracted: { role: 'button', name: 'More options', state: 'expanded' } },
      ],
    });
    // The steps ran without a card each.
    await expect(card).toHaveCount(0);
    expect(await app.locator('#name').inputValue()).toContain('Grace');
    expect(await app.locator('#more').getAttribute('aria-expanded')).toBe('true');
    // A parameter value is in the command and on the page, and nowhere the extension keeps things.
    expect(await dumpStorage(serviceWorker)).not.toContain('Grace');

    // ---- A read-only recipe shows no receipt. ----
    const read = await helpers.run('recipe_run', recipe([{ action: 'extract', locator: { role: 'link', name: 'Partner site' } }]));
    expect(read).toMatchObject({ ok: true, result: { status: 'completed', completed_count: 1, steps: [{ extracted: { role: 'link', name: 'Partner site' } }] } });

    // ---- Drift: the control is gone. The step before it ran; the report says where it stopped. ----
    const drift = await runWithReceipt(
      panel,
      recipe([
        { action: 'click', locator: { role: 'button', name: 'More options', exact: true } },
        { action: 'click', locator: { role: 'button', name: 'Submit report' } },
        { action: 'click', locator: { role: 'button', name: 'Start feed' } },
      ]),
    );
    expect(drift).toMatchObject({ status: 'drift', stopped_reason: 'recipe_drift', completed_count: 1, drift: { step_index: 1, reason: 'not_found', role: 'button' } });
    expect(drift).not.toHaveProperty('effect_unknown');
    const candidates = (drift.drift as { candidates: Array<{ role: string; name: string }> }).candidates;
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.length).toBeLessThanOrEqual(15);
    expect(candidates.map((candidate) => candidate.name)).toContain('Start feed');
    for (const candidate of candidates) expect(candidate.role).toBe('button');
    expect(await app.locator('#more').getAttribute('aria-expanded')).toBe('false');
    expect(await app.locator('#status').textContent()).toBe('Ready');

    // ---- Look-alike controls are drift too, not a guess. ----
    const ambiguous = await runWithReceipt(panel, recipe([{ action: 'click', locator: { role: 'button', name: 'Edit', exact: true } }]));
    expect(ambiguous).toMatchObject({ status: 'drift', drift: { reason: 'ambiguous', candidates: [{ name: 'Edit', hint: 'in:Invoice #1041' }, { name: 'Edit', hint: 'in:Invoice #1042' }] } });

    // ---- A field named as a password is never typed into, and its value never leaves the page. ----
    const sensitive = await runWithReceipt(panel, recipe([{ action: 'type', locator: { role: 'textbox', name: 'Mật khẩu' }, param: 'value' }], { value: 'typed-by-recipe' }));
    expect(sensitive).toMatchObject({ status: 'failed', stopped_reason: 'sensitive_field', completed_count: 0 });
    expect(sensitive).not.toHaveProperty('effect_unknown');
    expect(await app.locator('#mk').inputValue()).toBe('bi-mat-e2e');
    for (const result of [done.result, read.result, drift, ambiguous, sensitive]) expect(JSON.stringify(result)).not.toContain('bi-mat-e2e');

    // ---- A denied receipt runs nothing. ----
    const denied = relay.command('recipe_run', recipe([{ action: 'click', locator: { role: 'button', name: 'Start feed', exact: true } }]));
    await expect(card).toHaveCount(1);
    await card.getByRole('button', { name: 'Deny' }).click();
    expect(await denied.outcome).toMatchObject({ ok: false, error: { code: 'approval_denied' } });
    expect(await app.locator('#status').textContent()).toBe('Ready');

    // ---- A recipe for another site than the grant's is refused before anything is shown. ----
    const foreign = await helpers.run('recipe_run', { ...recipe([{ action: 'click', locator: { role: 'button', name: 'Start feed' } }]), origin: 'https://elsewhere.example.test' });
    expect(foreign).toMatchObject({ ok: false, error: { code: 'origin_not_granted' } });
    await expect(card).toHaveCount(0);
  });

  test('a Gateway that knows relay contract 2 but not recipes keeps contract 2, and recipe_run is refused', async ({ serviceWorker, openPanel }) => {
    await start(false);
    await connect(serviceWorker, openPanel);
    // Offered once, refused by name, attached again without it.
    expect(relay.attaches.some((params) => 'recipe_contract' in params)).toBe(true);
    expect(relay.attaches.at(-1)).toMatchObject({ relay_contract: 2 });
    expect(relay.attaches.at(-1)).not.toHaveProperty('recipe_contract');

    expect(await helpers.run('open', { url: `${siteOrigin}/app` })).toMatchObject({ ok: true });
    expect(await helpers.run('snapshot', { tab: 't1', mode: 'interactive' })).toMatchObject({ ok: true, result: { mode: 'interactive' } });
    const refused = await helpers.run('recipe_run', { tab: 't1', recipe_id: 'rcp_e2e', recipe_version: 1, origin: siteOrigin, steps: [{ action: 'wait', ms: 1 }] });
    expect(refused).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });
}
