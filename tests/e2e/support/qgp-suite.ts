/**
 * Action checks (QGP contract 1) against the real build, for both build profiles: the person
 * turns them on in the side panel, the relay stand-in asks for postconditions on real pages, and
 * the report comes back beside the action's result. The Standard spec and the Advanced spec
 * (debugger on) run the same tests, so both adapters answer checks the same way; the screenshot
 * escalation is Advanced only.
 */
import type { Locator, Page, Worker } from '@playwright/test';
import { dumpStorage, expect, test } from '../fixtures';
import { AGENT, BrowserRelay, startPageServer, type CommandOutcome } from './browser-relay';
import { connectedBrowser, refOf } from './connect-browser';

interface Report {
  contract: number;
  subject: { command_id: string; reconciles?: string; action: string; tab?: string; origin?: string };
  execution: string;
  verdict: string;
  reason: string;
  enforcement: string;
  strategy: string;
  evidence_level: string;
  checks: Array<{ id: string; kind: string; status: string; reason: string; evidence?: string }>;
  samples: number;
  visual: { status: string; reason?: string; ref?: { generation: number; layout: string; expires_at: string } };
  next: string;
}

/** Nothing the page showed may be in a report: these are on `/checks`. */
const PAGE_DATA = ['Saved', '4821', 'pin-e2e-secret', 'Memo', 'Order', '/checks', 'hello'];

export function qgpSuite(profile: 'standard' | 'advanced'): void {
  let relay: BrowserRelay;
  let site: Awaited<ReturnType<typeof startPageServer>>;
  let siteOrigin: string;
  let helpers: ReturnType<typeof connectedBrowser>;

  const start = async (options: { qgp: boolean }) => {
    relay = new BrowserRelay({ relayContract: 2, ...(options.qgp ? { qgpContract: 1 as const } : {}) });
    await relay.start();
    site = await startPageServer();
    siteOrigin = `http://127.0.0.1:${site.port}`;
    helpers = connectedBrowser(relay, () => siteOrigin);
  };

  test.afterEach(async () => {
    await relay.stop();
    await site.stop();
  });

  const drawerOf = (panel: Page): Locator => panel.getByRole('dialog', { name: 'Browser control' });

  /** Registers the browser and, on the Advanced build, turns the debugger on so the debugger adapter reads the page. */
  const connect = async (worker: Worker, openPanel: () => Promise<Page>) => {
    const panel = await helpers.connectBrowser(worker, openPanel);
    if (profile === 'advanced') {
      const enable = drawerOf(panel).getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
      await enable.click();
      await expect(enable).toBeChecked();
      await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
    }
    return panel;
  };

  /** The person turns action checks on for this connection, in the drawer, and the Gateway agrees. */
  const turnOn = async (panel: Page, mode: 'observe' | 'enforce', visual = false) => {
    const drawer = drawerOf(panel);
    if (visual) {
      await drawer.getByTestId('browser-qgp-connection-visual').selectOption('on');
      await expect(drawer.getByTestId('browser-qgp-connection-visual')).toHaveValue('on');
    }
    await drawer.getByTestId('browser-qgp-connection-mode').selectOption(mode);
    const now = drawer.getByTestId('browser-qgp-now');
    await expect(now).toHaveAttribute('data-activation', 'on');
    await expect(now).toHaveAttribute('data-enforcement', mode);
    await expect(now).toHaveAttribute('data-negotiated', 'true');
    expect(relay.attaches.at(-1)).toMatchObject({ qgp_contract: 1 });
  };

  const send = async (action: string, params: Record<string, unknown>, qgp?: unknown): Promise<CommandOutcome & { report: Report }> => {
    const { outcome } = relay.command(action, params, qgp === undefined ? {} : { qgp });
    const result = await outcome;
    return { ...result, report: result.qgp as unknown as Report };
  };

  const openChecks = async () => {
    expect(await send('open', { url: `${siteOrigin}/checks` })).toMatchObject({ ok: true, result: { tab: 't1', title: 'E2E Checks' } });
    return look();
  };
  const look = async () => {
    const snap = await send('snapshot', { tab: 't1' });
    expect(snap.ok).toBe(true);
    const { text, generation } = snap.result as { text: string; generation: number };
    return { text, generation, ref: (name: string) => refOf(text, name) };
  };
  const status = (context: { pages(): Page[] }) => {
    const page = context.pages().find((candidate) => candidate.url().startsWith(`${siteOrigin}/checks`));
    if (!page) throw new Error('the agent tab is not open');
    return page.locator('#status');
  };

  test('off by default: attach, commands and results are those of today, and a command with checks is refused', async ({ serviceWorker, openPanel }) => {
    await start({ qgp: true });
    const panel = await connect(serviceWorker, openPanel);
    for (const attach of relay.attaches) expect(attach).not.toHaveProperty('qgp_contract');
    await expect(drawerOf(panel).getByTestId('browser-qgp-now')).toHaveAttribute('data-activation', 'off');
    await expect(drawerOf(panel).getByTestId('browser-qgp-connection-mode')).toHaveValue('off');

    const page = await openChecks();
    const plain = await send('click', { tab: 't1', ref: page.ref('Save order'), generation: page.generation });
    expect(plain).toMatchObject({ ok: true });
    expect(plain).not.toHaveProperty('qgp');

    // Checks were not negotiated: the command is refused before the ack, and nothing is clicked.
    const acks = relay.acks.length;
    const refused = await send('click', { tab: 't1', ref: page.ref('Pretend to save'), generation: page.generation }, { contract: 1, checks: [{ id: 'said', kind: 'text', text: 'Saved', present: true }] });
    expect(refused).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    expect(refused).not.toHaveProperty('qgp');
    expect(relay.acks).toHaveLength(acks);
  });

  test('reports what each action did to the page, separately from whether it ran', async ({ context, serviceWorker, openPanel }) => {
    await start({ qgp: true });
    const panel = await connect(serviceWorker, openPanel);
    await turnOn(panel, 'observe');
    let page = await openChecks();
    const reports: Report[] = [];
    const click = async (name: string, qgp: Record<string, unknown>) => {
      const outcome = await send('click', { tab: 't1', ref: page.ref(name), generation: page.generation }, { contract: 1, generation: page.generation, settle_ms: 0, ...qgp });
      // `ok` only ever says the click ran.
      expect(outcome, JSON.stringify(outcome.error ?? {})).toMatchObject({ ok: true, report: { contract: 1, execution: 'succeeded', enforcement: 'observe', strategy: 'dom' } });
      reports.push(outcome.report);
      return outcome.report;
    };

    // A click that does nothing: it ran, and its effect is not there.
    const nothing = await click('Do nothing', { checks: [{ id: 'page-changed', kind: 'changed' }] });
    expect(nothing).toMatchObject({ verdict: 'fail', reason: 'required_failed', next: 'human_review', checks: [{ id: 'page-changed', status: 'fail', reason: 'not_matched' }] });

    // A save the application refused: the click ran, the button was not used up and "Saved" never appeared.
    const saveChecks = (button: string) => [
      { id: 'button-used', kind: 'target', ref: page.ref(button), state: 'disabled' },
      { id: 'said-saved', kind: 'text', text: 'Saved', present: true, required: false },
    ];
    const notSaved = await click('Save draft', { checks: saveChecks('Save draft') });
    expect(notSaved).toMatchObject({ verdict: 'fail', reason: 'required_failed', evidence_level: 'none', next: 'human_review', checks: [{ status: 'fail', evidence: 'dom_state' }, { status: 'fail', evidence: 'page_text' }] });

    // A page that only prints "Saved": text alone does not certify a change.
    const pretend = await click('Pretend to save', { checks: [{ id: 'said-saved', kind: 'text', text: 'Saved', present: true }], visual: 'if_inconclusive' });
    expect(pretend).toMatchObject({ verdict: 'inconclusive', reason: 'text_only_evidence', evidence_level: 'text', next: 'reconcile_read_only', checks: [{ status: 'pass', evidence: 'page_text' }] });
    // No screenshot was allowed: the report says so and nothing is taken.
    expect(pretend.visual).toEqual({ status: 'unavailable', reason: 'consent_missing' });
    await status(context).evaluate((element) => (element.textContent = 'Ready'));

    // A secret field is never compared: no check can be used to guess it.
    const secret = await click('Do nothing', { checks: [{ id: 'pin', kind: 'value', ref: page.ref('Password'), equals: 'pin-e2e-secret' }] });
    expect(secret).toMatchObject({ verdict: 'inconclusive', reason: 'coverage_missing', checks: [{ id: 'pin', status: 'skipped', reason: 'sensitive_field' }] });

    // A ref the page never handed out proves nothing, in either direction.
    const unknown = await click('Do nothing', { checks: [{ id: 'ghost', kind: 'target', ref: 'e9999', state: 'absent' }] });
    expect(unknown).toMatchObject({ verdict: 'inconclusive', checks: [{ id: 'ghost', status: 'inconclusive' }] });

    // An element the action removed is gone, because it was there before the action.
    const removed = await click('Hide notice', { checks: [{ id: 'notice-gone', kind: 'target', ref: page.ref('Dismissable notice'), state: 'absent' }] });
    expect(removed).toMatchObject({ verdict: 'pass', reason: 'all_required_passed', evidence_level: 'state', next: 'none' });

    // Typing is checked against the field itself.
    const typed = await send('type', { tab: 't1', ref: page.ref('Memo'), generation: page.generation, text: 'hello', submit: false }, { contract: 1, generation: page.generation, settle_ms: 0, checks: [{ id: 'memo', kind: 'value', ref: page.ref('Memo'), equals: 'hello' }] });
    expect(typed).toMatchObject({ ok: true, report: { execution: 'succeeded', verdict: 'pass', evidence_level: 'state' } });
    reports.push(typed.report);

    // A real save: the button is used up and the page says so.
    const saved = await click('Save order', { checks: saveChecks('Save order') });
    expect(saved).toMatchObject({ verdict: 'pass', evidence_level: 'state', samples: 1, checks: [{ status: 'pass', evidence: 'dom_state' }, { status: 'pass', evidence: 'page_text' }] });
    await status(context).evaluate((element) => (element.textContent = 'Ready'));

    // A page that saves a moment later: the check waits for it, within its limit, and reads again.
    const late = await click('Save order slowly', { settle_ms: 4_000, checks: saveChecks('Save order slowly') });
    expect(late).toMatchObject({ verdict: 'pass', evidence_level: 'state' });
    expect(late.samples).toBeGreaterThan(1);
    expect(late.samples).toBeLessThanOrEqual(12);

    // Looking again, read-only, after a command whose effect was unclear.
    const again = await send('snapshot', { tab: 't1' }, { contract: 1, generation: page.generation, settle_ms: 0, subject: { command_id: pretend.subject.command_id }, checks: [{ id: 'button-used', kind: 'target', ref: page.ref('Save order'), state: 'disabled' }] });
    expect(again).toMatchObject({ ok: true, result: { text: expect.stringContaining('Save order') }, report: { execution: 'not_run', verdict: 'pass', subject: { action: 'snapshot', reconciles: pretend.subject.command_id }, visual: { status: 'not_requested' } } });
    reports.push(again.report);

    // A link: the address is the evidence.
    page = await look();
    const moved = await click('Finish order', { settle_ms: 4_000, checks: [{ id: 'arrived', kind: 'url', path: '/checks/done', changed: true }] });
    expect(moved).toMatchObject({ verdict: 'pass', evidence_level: 'state', checks: [{ id: 'arrived', status: 'pass', evidence: 'url' }] });

    // Reports are metadata: no text, value, name or path of the page is in one, and none is stored.
    for (const report of reports) {
      // Random ids (command, device, grant) are hex UUIDs and can contain a short token such as 4821 by chance.
      const sent = JSON.stringify(report).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>');
      for (const data of PAGE_DATA) expect(sent, data).not.toContain(data);
      expect(report.subject).toMatchObject({ tab: 't1', origin: siteOrigin });
    }
    const stored = await dumpStorage(serviceWorker);
    for (const data of ['Saved', 'pin-e2e-secret', 'required_failed', 'text_only_evidence', 'said-saved']) expect(stored, data).not.toContain(data);

    // The person sees both facts for each action.
    const timeline = drawerOf(panel).getByTestId('browser-timeline');
    await expect(timeline.getByTestId('browser-timeline-verified')).toHaveCount(reports.length);
    await expect(timeline.locator('[data-testid="browser-timeline-verified"][data-verdict="fail"]')).toHaveCount(2);
    await expect(timeline.locator('[data-testid="browser-timeline-verified"][data-verdict="fail"]').first()).toHaveText('effect not confirmed');
    await expect(timeline.locator('[data-testid="browser-timeline-verified"][data-verdict="pass"]').first()).toHaveText('effect confirmed');
    await expect(timeline.locator('[data-testid="browser-timeline-verified"][data-verdict="inconclusive"]').first()).toHaveText('effect unclear');
    for (const executed of await timeline.getByTestId('browser-timeline-executed').all()) await expect(executed).toHaveText('ran');
  });

  test('refuses checks it does not know before anything runs, and never runs an action twice', async ({ context, serviceWorker, openPanel }) => {
    await start({ qgp: true });
    const panel = await connect(serviceWorker, openPanel);
    await turnOn(panel, 'enforce');
    const page = await openChecks();
    const click = { tab: 't1', ref: page.ref('Pretend to save'), generation: page.generation };

    const acks = relay.acks.length;
    for (const bad of [
      { contract: 1, checks: [{ id: 'run', kind: 'script', code: 'document.title' }] },
      { contract: 2, checks: [{ id: 'said', kind: 'text', text: 'Saved', present: true }] },
      { contract: 1, checks: [{ id: 'said', kind: 'text', text: 'Saved', present: true }], retry: 3 },
      { contract: 1, checks: [{ id: 'said', kind: 'text', text: 'Saved', present: true, selector: '#status' }] },
    ]) {
      expect(await send('click', click, bad)).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    }
    // A scroll has no effect to check.
    expect(await send('scroll', { tab: 't1', direction: 'down' }, { contract: 1, checks: [{ id: 'moved', kind: 'changed' }] })).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    expect(relay.acks).toHaveLength(acks);
    await expect(status(context)).toHaveText('Ready');

    // The same command delivered twice runs once.
    const qgp = { contract: 1, settle_ms: 0, checks: [{ id: 'page-changed', kind: 'changed' }] };
    await status(context).evaluate((element) => {
      (window as unknown as { clicks: number }).clicks = 0;
      document.addEventListener('click', () => ((window as unknown as { clicks: number }).clicks += 1), true);
      void element;
    });
    const { commandId, outcome } = relay.command('click', click, { qgp });
    expect(await outcome).toMatchObject({ ok: true, qgp: { execution: 'succeeded', verdict: 'pass' } });
    const connection = relay.attached;
    const grant = relay.activeGrant();
    connection?.send({
      type: 'event',
      event: 'browser.command',
      payload: { command_id: commandId, device_id: connection.deviceId, grant_id: grant?.grant_id, agent_id: AGENT.id, agent_name: AGENT.name, channel: 'telegram', action: 'click', params: click, class: 'interact', deadline: new Date(Date.now() + 30_000).toISOString(), qgp },
    });
    await expect.poll(() => status(context).evaluate(() => (window as unknown as { clicks: number }).clicks), { timeout: 3_000 }).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await status(context).evaluate(() => (window as unknown as { clicks: number }).clicks)).toBe(1);
  });

  test('enforce makes the agent read the page again after a check that did not pass; observe does not', async ({ serviceWorker, openPanel }) => {
    await start({ qgp: true });
    const panel = await connect(serviceWorker, openPanel);
    await turnOn(panel, 'observe');
    let page = await openChecks();
    const failing = { contract: 1, settle_ms: 0, checks: [{ id: 'page-changed', kind: 'changed' }] };
    const nothing = () => send('click', { tab: 't1', ref: page.ref('Do nothing'), generation: page.generation }, failing);
    const next = () => send('click', { tab: 't1', ref: page.ref('Pretend to save'), generation: page.generation });

    expect(await nothing()).toMatchObject({ ok: true, report: { verdict: 'fail', enforcement: 'observe' } });
    // Observe: the agent goes on with what it holds.
    expect(await next()).toMatchObject({ ok: true });

    await turnOn(panel, 'enforce');
    page = await look();
    expect(await nothing()).toMatchObject({ ok: true, report: { execution: 'succeeded', verdict: 'fail', enforcement: 'enforce', next: 'human_review' } });
    // Enforce: every ref it holds is stale. Nothing was run again and nothing is blocked for good.
    expect(await next()).toMatchObject({ ok: false, error: { code: 'stale_ref' } });
    page = await look();
    expect(await next()).toMatchObject({ ok: true });

    // A workflow may ask for less than the person allowed, never for more.
    page = await look();
    const narrowed = await send('click', { tab: 't1', ref: page.ref('Do nothing'), generation: page.generation }, { ...failing, enforcement: 'observe' });
    expect(narrowed).toMatchObject({ ok: true, report: { verdict: 'fail', enforcement: 'observe' } });
    expect(await next()).toMatchObject({ ok: true });
  });

  test('a Gateway without action checks: the field is dropped, agents work as before, and the person is told', async ({ serviceWorker, openPanel }) => {
    await start({ qgp: false });
    const panel = await connect(serviceWorker, openPanel);
    const drawer = drawerOf(panel);
    await drawer.getByTestId('browser-qgp-connection-mode').selectOption('observe');
    await expect(drawer.getByTestId('browser-qgp-unsupported')).toBeVisible();
    await expect(drawer.getByTestId('browser-qgp-now')).toHaveAttribute('data-negotiated', 'false');
    // Offered once, refused in the Gateway's words, then attached without it. Relay contract 2 is kept.
    await expect.poll(() => relay.attaches.slice(-2).map((attach) => [attach.qgp_contract, attach.relay_contract])).toEqual([[1, 2], [undefined, 2]]);
    await expect(drawer.getByTestId('browser-status')).toHaveText('Connected');

    const page = await openChecks();
    expect(await send('click', { tab: 't1', ref: page.ref('Save order'), generation: page.generation })).toMatchObject({ ok: true });
    const refused = await send('click', { tab: 't1', ref: page.ref('Do nothing'), generation: page.generation }, { contract: 1, checks: [{ id: 'page-changed', kind: 'changed' }] });
    expect(refused).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });

  test('turning action checks off stops them at once', async ({ serviceWorker, openPanel }) => {
    await start({ qgp: true });
    const panel = await connect(serviceWorker, openPanel);
    await turnOn(panel, 'enforce');
    const page = await openChecks();
    const qgp = { contract: 1, settle_ms: 0, checks: [{ id: 'page-changed', kind: 'changed' }] };
    expect(await send('click', { tab: 't1', ref: page.ref('Pretend to save'), generation: page.generation }, qgp)).toMatchObject({ ok: true, report: { verdict: 'pass' } });

    const drawer = drawerOf(panel);
    await drawer.getByTestId('browser-qgp-connection-mode').selectOption('off');
    await expect(drawer.getByTestId('browser-qgp-now')).toHaveAttribute('data-activation', 'off');
    await expect.poll(() => relay.attaches.at(-1)?.qgp_contract).toBeUndefined();
    await expect(drawer.getByTestId('browser-status')).toHaveText('Connected');

    // Commands without checks go on exactly as before; one with checks is refused and does not run.
    const plain = await send('click', { tab: 't1', ref: page.ref('Do nothing'), generation: page.generation });
    expect(plain).toMatchObject({ ok: true });
    expect(plain).not.toHaveProperty('qgp');
    expect(await send('click', { tab: 't1', ref: page.ref('Do nothing'), generation: page.generation }, qgp)).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });

  if (profile === 'standard') {
    test('never takes a screenshot on the Standard build, whatever the person allowed', async ({ serviceWorker, openPanel }) => {
      await start({ qgp: true });
      const panel = await connect(serviceWorker, openPanel);
      await turnOn(panel, 'observe', true);
      // The person's permission is recorded, and the drawer says no screenshot can be taken here.
      await expect(drawerOf(panel).getByTestId('browser-qgp')).toContainText('Advanced mode is off, so none will be taken');
      const page = await openChecks();
      const pretend = await send('click', { tab: 't1', ref: page.ref('Pretend to save'), generation: page.generation }, { contract: 1, settle_ms: 0, visual: 'if_inconclusive', checks: [{ id: 'said-saved', kind: 'text', text: 'Saved', present: true }] });
      expect(pretend).toMatchObject({ ok: true, report: { verdict: 'inconclusive' } });
      expect(pretend.report.visual).toEqual({ status: 'unavailable', reason: 'advanced_unavailable' });
      const shot = await send('screenshot', { tab: 't1' }, { contract: 1, subject: { command_id: pretend.report.subject.command_id }, visual_ref: { generation: page.generation, layout: '00000000' } });
      expect(shot).toMatchObject({ ok: false });
      expect(shot.result).toBeUndefined();
    });
  } else {
    test('offers one screenshot when the page cannot tell and the person allowed it, and serves it once', async ({ serviceWorker, openPanel }) => {
      await start({ qgp: true });
      const panel = await connect(serviceWorker, openPanel);
      await turnOn(panel, 'observe', true);
      await expect(drawerOf(panel).getByTestId('browser-qgp-now')).toHaveAttribute('data-strategy', 'dom_then_visual');
      const page = await openChecks();
      const checks = [{ id: 'said-saved', kind: 'text', text: 'Saved', present: true }];
      const click = { tab: 't1', ref: page.ref('Pretend to save'), generation: page.generation };

      // A verdict the page settled needs no screenshot, and a workflow that did not ask gets none.
      const quiet = await send('click', click, { contract: 1, settle_ms: 0, checks });
      expect(quiet.report).toMatchObject({ verdict: 'inconclusive', strategy: 'dom', visual: { status: 'not_requested' } });

      const pretend = await send('click', click, { contract: 1, settle_ms: 0, visual: 'if_inconclusive', checks });
      expect(pretend).toMatchObject({ ok: true, report: { verdict: 'inconclusive', reason: 'text_only_evidence', visual: { status: 'available', ref: { generation: page.generation, layout: expect.stringMatching(/^[0-9a-f]{8}$/) } } } });
      const { generation, layout } = pretend.report.visual.ref!;
      const visual = { contract: 1, subject: { command_id: pretend.report.subject.command_id }, visual_ref: { generation, layout } };

      // A ref for another command is not served.
      expect(await send('screenshot', { tab: 't1' }, { ...visual, subject: { command_id: quiet.report.subject.command_id } })).toMatchObject({ ok: false, error: { code: 'stale_ref' } });
      // That attempt used the ref up: evidence is asked for again, not replayed.
      expect(await send('screenshot', { tab: 't1' }, visual)).toMatchObject({ ok: false, error: { code: 'stale_ref' } });

      const second = await send('click', click, { contract: 1, settle_ms: 0, visual: 'if_inconclusive', checks });
      const ref = second.report.visual.ref!;
      const shot = await send('screenshot', { tab: 't1' }, { contract: 1, subject: { command_id: second.report.subject.command_id }, visual_ref: { generation: ref.generation, layout: ref.layout } });
      expect(shot).toMatchObject({ ok: true, result: { mime: 'image/jpeg' } });
      // Once.
      expect(await send('screenshot', { tab: 't1' }, { contract: 1, subject: { command_id: second.report.subject.command_id }, visual_ref: { generation: ref.generation, layout: ref.layout } })).toMatchObject({ ok: false, error: { code: 'stale_ref' } });
      // The image is not kept, and neither is the ref.
      const stored = await dumpStorage(serviceWorker);
      expect(stored).not.toContain(String((shot.result as { data: string }).data).slice(0, 64));
      expect(stored).not.toContain(ref.layout);

      // Taking the permission back ends it: the next report offers nothing.
      const drawer = drawerOf(panel);
      await drawer.getByTestId('browser-qgp-connection-visual').selectOption('off');
      await expect(drawer.getByTestId('browser-qgp-now')).toHaveAttribute('data-strategy', 'dom');
      const after = await send('click', click, { contract: 1, settle_ms: 0, visual: 'if_inconclusive', checks });
      expect(after.report.visual).toEqual({ status: 'unavailable', reason: 'consent_missing' });
    });
  }
}
