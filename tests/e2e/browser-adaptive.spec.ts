/**
 * Structured observations and micro-batches against the real build. The loopback relay plays the
 * Gateway of today (it refuses attach fields it does not know) or, once told, one that negotiated
 * the two relay extensions. The wire shapes are this extension's proposal (see
 * docs/structured-observation-and-batching.md); no Gateway implements them yet.
 */
import type { Page, Worker } from '@playwright/test';
import { dumpStorage, expect, test } from './fixtures';
import { BrowserRelay, startPageServer } from './support/browser-relay';
import { connectedBrowser, debuggerHoldsTab } from './support/connect-browser';

const EXTENSION_FIELDS = ['observation_contract', 'batch_contract'];
/** A Gateway with relay contract 2 that also negotiated both extensions. */
const NEGOTIATED = { relayContract: 2, recipeContract: true, observationContract: true, batchContract: true } as const;
const offersExtensions = (attach: Record<string, unknown>) => EXTENSION_FIELDS.some((field) => field in attach);
const SECRETS = ['hunter2-e2e-secret', 'hidden-token-e2e', 'Hidden text e2e'];

interface Observed {
  ref: string;
  role: string;
  name: string;
  sensitive: boolean;
  editable: boolean;
  enabled: boolean;
  value?: string;
  hints?: string[];
}
interface Observation {
  schema: string;
  generation: number;
  engine: string;
  state_hash: string;
  elements: Observed[];
  binding: Record<string, string>;
}
interface BatchReport {
  steps: Array<{ id: string; ok: boolean; result?: Record<string, unknown>; error?: { code: string } }>;
  completed_count: number;
  stopped_reason?: string;
  effect_unknown: boolean;
}

let relay: BrowserRelay;
let site: Awaited<ReturnType<typeof startPageServer>>;
let siteOrigin: string;

/** Replaces the relay of today started for every test with one that plays another Gateway. */
async function useRelay(options: ConstructorParameters<typeof BrowserRelay>[0]): Promise<void> {
  await relay.stop();
  relay = new BrowserRelay(options);
  await relay.start();
}

test.beforeEach(async () => {
  relay = new BrowserRelay();
  await relay.start();
  site = await startPageServer();
  siteOrigin = `http://127.0.0.1:${site.port}`;
});

test.afterEach(async () => {
  await relay.stop();
  await site.stop();
});

const named = (observation: Observation, name: string): Observed => {
  const found = observation.elements.find((element) => element.name === name);
  if (!found) throw new Error(`no element named ${name}`);
  return found;
};
const receipts = (report: BatchReport) => report.steps.map((step) => (step.ok ? `${step.id}:ok` : `${step.id}:${step.error?.code}`));

/** The shared walk-through: observe, a batch that runs, and batches that are stopped by policy. */
async function observeAndBatch(run: ReturnType<typeof connectedBrowser>['run'], panel: Page, sitePage: () => Page, engine: 'standard' | 'advanced', released: () => Promise<void> = async () => undefined) {
  expect(await run('open', { url: `${siteOrigin}/account` })).toMatchObject({ ok: true });
  const first = await run('observe', { tab: 't1' });
  expect(first).toMatchObject({ ok: true, result: { schema: 'structured_observation_v2', tab: 't1', origin: siteOrigin, engine, truncated: false } });
  const observation = first.result as unknown as Observation;
  expect(observation.binding).toMatchObject({ grant_id: relay.activeGrant()?.grant_id, tab: 't1' });
  expect(named(observation, 'Email')).toMatchObject({ role: 'textbox', editable: true, sensitive: false });
  expect(named(observation, 'Password')).toMatchObject({ role: 'textbox', sensitive: true });
  expect(named(observation, 'Password')).not.toHaveProperty('value');
  expect(named(observation, 'Delete account').hints).toContain('high_risk');
  for (const secret of SECRETS) expect(JSON.stringify(first)).not.toContain(secret);

  // The same refs a snapshot of the same generation shows.
  const snap = await run('snapshot', { tab: 't1' });
  const { text, generation } = snap.result as { text: string; generation: number };
  expect(generation).toBe(observation.generation);
  for (const element of observation.elements) expect(text).toContain(`[${element.ref}] ${element.role} ${JSON.stringify(element.name)}`);

  // One relay command: type, click, then look again.
  const email = named(observation, 'Email').ref;
  const next = named(observation, 'Next').ref;
  const done = await run('batch', {
    tab: 't1',
    steps: [
      { id: 'fill', action: 'type', params: { tab: 't1', ref: email, generation, text: 'ada@example.test' } },
      { id: 'go', action: 'click', params: { tab: 't1', ref: next, generation } },
      { id: 'look', action: 'observe', params: { tab: 't1' } },
    ],
  });
  expect(done.ok).toBe(true);
  const report = done.result as unknown as BatchReport;
  expect(receipts(report)).toEqual(['fill:ok', 'go:ok', 'look:ok']);
  expect(report).toMatchObject({ completed_count: 3, effect_unknown: false });
  expect(report).not.toHaveProperty('stopped_reason');
  await expect(sitePage().locator('#status')).toHaveText('Clicked next');
  await expect(sitePage().locator('#email')).toHaveValue('ada@example.test');
  const after = report.steps[2]?.result as unknown as Observation;
  expect(named(after, 'Email').value).toBe('ada@example.test');
  expect(after.state_hash).not.toBe(observation.state_hash);
  for (const secret of SECRETS) expect(JSON.stringify(done)).not.toContain(secret);
  await released();

  // A sensitive field stops the batch there: the step after it never runs.
  const password = named(observation, 'Password').ref;
  const blocked = await run('batch', {
    tab: 't1',
    steps: [
      { id: 'secret', action: 'type', params: { tab: 't1', ref: password, generation, text: 'guess' } },
      { id: 'never', action: 'type', params: { tab: 't1', ref: email, generation, text: 'changed@example.test' } },
    ],
  });
  expect(receipts(blocked.result as unknown as BatchReport)).toEqual(['secret:sensitive_field']);
  expect(blocked.result).toMatchObject({ completed_count: 0, stopped_reason: 'sensitive_field' });
  await expect(sitePage().locator('#pw')).toHaveValue('hunter2-e2e-secret');
  await expect(sitePage().locator('#email')).toHaveValue('ada@example.test');

  // A risky step still asks the person, in the middle of a batch; refusing it ends the batch.
  const risky = relay.command('batch', {
    tab: 't1',
    steps: [
      { id: 'wait', action: 'wait', params: { tab: 't1', ms: 10 } },
      { id: 'delete', action: 'click', params: { tab: 't1', ref: named(observation, 'Delete account').ref, generation } },
      { id: 'never', action: 'click', params: { tab: 't1', ref: next, generation } },
    ],
  });
  const drawer = panel.getByRole('dialog', { name: 'Browser control' });
  await drawer.getByRole('button', { name: 'Deny' }).click();
  const refused = await risky.outcome;
  expect(receipts(refused.result as unknown as BatchReport)).toEqual(['wait:ok', 'delete:approval_denied']);
  await expect(sitePage().locator('#status')).toHaveText('Clicked next');
  await released();

  // Stale refs are refused, not guessed, and a batch may not leave its tab or carry other actions.
  const stale = await run('batch', { tab: 't1', steps: [{ id: 'old', action: 'click', params: { tab: 't1', ref: next, generation: generation + 5 } }] });
  expect(stale.result).toMatchObject({ completed_count: 0, stopped_reason: 'stale_ref', effect_unknown: false });
  await released();
  for (const steps of [
    [{ id: 'a', action: 'navigate', params: { tab: 't1', url: `${siteOrigin}/frames` } }],
    [{ id: 'a', action: 'click', params: { tab: 't2', ref: next, generation } }],
    [{ id: 'a', action: 'batch', params: { tab: 't1', steps: [] } }],
  ]) {
    expect(await relayRefusal(relay.command('batch', { tab: 't1', steps }))).toBe('invalid_params');
  }
}

/** The error code of a command the extension refuses before acknowledging it. */
async function relayRefusal(sent: ReturnType<BrowserRelay['command']>): Promise<string | undefined> {
  const outcome = await sent.outcome;
  expect(relay.acks).not.toContain(sent.commandId);
  return outcome.error?.code;
}

test.describe('turned off (the default)', () => {
  test('offers nothing new at attach and refuses observe and batch', async ({ serviceWorker, openPanel }) => {
    const { connectBrowser, run } = connectedBrowser(relay, () => siteOrigin);
    await connectBrowser(serviceWorker, openPanel);
    expect(relay.attaches.length).toBeGreaterThan(0);
    for (const attach of relay.attaches) expect(offersExtensions(attach)).toBe(false);
    expect(await run('open', { url: `${siteOrigin}/account` })).toMatchObject({ ok: true });
    expect(await relayRefusal(relay.command('observe', { tab: 't1' }))).toBe('unsupported_capability');
    expect(await relayRefusal(relay.command('batch', { tab: 't1', steps: [{ id: 'a', action: 'wait', params: { tab: 't1', ms: 1 } }] }))).toBe('unsupported_capability');
  });
});

test.describe('turned on', () => {
  test("against today's Gateway it falls back to the attach it knows, and the browser works as before", async ({ serviceWorker, openPanel }) => {
    const { connectBrowser, run, openSite } = connectedBrowser(relay, () => siteOrigin, { adaptiveBrowser: true });
    await connectBrowser(serviceWorker, openPanel);
    // Offered first, then dropped with the fields today's Gateway refuses; the last attach is today's.
    expect(relay.attaches[0]).toMatchObject({ observation_contract: 2, batch_contract: 1 });
    expect(offersExtensions(relay.attaches.at(-1) ?? {})).toBe(false);
    expect(relay.attaches.at(-1)).not.toHaveProperty('relay_contract');
    const { text } = await openSite();
    expect(text).toMatch(/\[e\d+\] textbox "Email"/);
    expect(await relayRefusal(relay.command('observe', { tab: 't1' }))).toBe('unsupported_capability');
    expect(await run('scroll', { tab: 't1', direction: 'down' })).toMatchObject({ ok: true });
  });

  test('with a relay that negotiated them: observes, batches, and stops a batch by the rules of a single step', async ({ serviceWorker, openPanel, context }) => {
    await useRelay(NEGOTIATED);
    const { connectBrowser, run } = connectedBrowser(relay, () => siteOrigin, { adaptiveBrowser: true });
    const panel = await connectBrowser(serviceWorker, openPanel);
    expect(relay.attaches.at(-1)).toMatchObject({ observation_contract: 2, batch_contract: 1 });
    const sitePage = () => context.pages().find((p) => p.url().startsWith(siteOrigin)) as Page;
    await observeAndBatch(run, panel, sitePage, 'standard');

    // Nothing from the page, the observation or the typed text is kept by the extension.
    const stored = await dumpStorage(serviceWorker);
    for (const pageData of ['ada@example.test', 'Clicked next', 'hunter2', 'E2E Shop', 'structured_observation', 'state_hash']) expect(stored).not.toContain(pageData);
  });

  test('a batch is refused whole once the grant is revoked, and stops when it is revoked on the way', async ({ serviceWorker, openPanel, context }) => {
    await useRelay(NEGOTIATED);
    const { connectBrowser, run } = connectedBrowser(relay, () => siteOrigin, { adaptiveBrowser: true });
    await connectBrowser(serviceWorker, openPanel);
    expect(await run('open', { url: `${siteOrigin}/account` })).toMatchObject({ ok: true });
    const observation = (await run('observe', { tab: 't1' })).result as unknown as Observation;
    const next = named(observation, 'Next').ref;
    const sitePage = context.pages().find((p) => p.url().startsWith(siteOrigin)) as Page;

    const grantId = relay.activeGrant()?.grant_id as string;
    const running = relay.command('batch', {
      tab: 't1',
      steps: [
        { id: 'wait', action: 'wait', params: { tab: 't1', ms: 3_000 } },
        { id: 'go', action: 'click', params: { tab: 't1', ref: next, generation: observation.generation } },
      ],
    });
    await expect.poll(() => relay.acks).toContain(running.commandId);
    relay.revokeGrant(grantId);
    const outcome = await running.outcome;
    // Whether it is reported as a stopped batch or as a failed command, the click never ran.
    const code = outcome.ok ? (outcome.result as unknown as BatchReport).stopped_reason : outcome.error?.code;
    expect(code).toBe('grant_revoked');
    await expect(sitePage.locator('#status')).toHaveText('Ready');

    const after = await relay.command('batch', { tab: 't1', steps: [{ id: 'go', action: 'click', params: { tab: 't1', ref: next, generation: observation.generation } }] }, { grantId }).outcome;
    // The grant is gone from this browser by now: the command is refused whole, before any step.
    expect(after.ok).toBe(false);
    expect(['grant_revoked', 'no_grant']).toContain(after.error?.code);
    await expect(sitePage.locator('#status')).toHaveText('Ready');
  });
});

test.describe('turned on, Advanced build with the debugger', () => {
  test.use({ buildProfile: 'advanced' });

  test('observes through the accessibility tree and batches with the same rules', async ({ serviceWorker, openPanel, context }) => {
    await useRelay(NEGOTIATED);
    const { connectBrowser, run } = connectedBrowser(relay, () => siteOrigin, { adaptiveBrowser: true });
    const panel = await connectBrowser(serviceWorker as Worker, openPanel);
    const drawer = panel.getByRole('dialog', { name: 'Browser control' });
    const enable = drawer.getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
    await enable.click();
    await expect(enable).toBeChecked();
    await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
    // The capability change attaches again and offers the extensions again.
    expect(relay.attaches.at(-1)).toMatchObject({ observation_contract: 2, batch_contract: 1 });
    const sitePage = () => context.pages().find((p) => p.url().startsWith(siteOrigin)) as Page;
    // The debugger is let go when a batch ends, however it ends: nothing stays attached between commands.
    await observeAndBatch(run, panel, sitePage, 'advanced', async () => {
      await expect.poll(() => debuggerHoldsTab(serviceWorker as Worker, siteOrigin)).toBe(false);
    });

    // Revoking the grant in the middle of a batch detaches at once and the click after it never runs.
    const look = (await run('observe', { tab: 't1' })).result as unknown as Observation;
    const running = relay.command('batch', {
      tab: 't1',
      steps: [
        { id: 'slow', action: 'snapshot', params: { tab: 't1' } },
        { id: 'wait', action: 'wait', params: { tab: 't1', text: 'Never shown e2e' } },
        { id: 'go', action: 'click', params: { tab: 't1', ref: named(look, 'Next').ref, generation: look.generation } },
      ],
    });
    await expect.poll(() => relay.acks).toContain(running.commandId);
    relay.revokeGrant(relay.activeGrant()?.grant_id as string);
    const outcome = await running.outcome;
    expect(outcome.ok ? (outcome.result as unknown as BatchReport).stopped_reason : outcome.error?.code).toBe('grant_revoked');
    await expect.poll(() => debuggerHoldsTab(serviceWorker as Worker, siteOrigin)).toBe(false);
  });
});
