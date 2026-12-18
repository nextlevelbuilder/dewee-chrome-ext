/**
 * A batch runs each step through the checks and the action code of a single command. These tests
 * change the live state between steps (grant, Pause, the tab's page, the person's input) and check
 * that the next step is refused, nothing after it runs, and nothing runs twice. Pause, Stop, a
 * revoke, a closed tab or a cancel end the command itself, as they end a recipe.
 */
import type { DriverRequest, DriverResponse } from '@/browser/adapters/page-driver';
import { CommandError } from '@/browser/executor';
import { actionResultSchemas, type ActionResult, type BatchStep, type BrowserCommand } from '@/browser/protocol';
import { opsOf, pendingId, setup as baseSetup, type SetupOptions } from './executor-harness';
import { AGENT_ID, command, grant, GRANT_ID, NOW, ORIGIN } from './fixtures';
import { flush } from './fake-socket';

type BatchCommand = Extract<BrowserCommand, { action: 'batch' }>;
type BatchResult = ActionResult['batch'];
/** Batches and observations negotiated and turned on, unless the test says otherwise. */
const setup = (options: SetupOptions = {}) => baseSetup({ batch: true, observation: true, ...options });
/** Steps go by their place in the batch; the tests name them so receipts read as `name:outcome`. */
const labels = new WeakMap<BatchStep, string>();
let lastLabels: string[] = [];
const step = <A extends BatchStep['action']>(label: string, action: A, params: Record<string, unknown> = {}): BatchStep => {
  const made = { action, params: { tab: 't1', ...params } } as BatchStep;
  labels.set(made, label);
  return made;
};
const batch = (steps: BatchStep[], overrides: Partial<BatchCommand> = {}) => {
  lastLabels = steps.map((made, index) => labels.get(made) ?? String(index));
  return command('batch', { tab: 't1', steps }, overrides);
};
const click = (id: string, ref = 'e1') => step(id, 'click', { ref, generation: 1 });
const typeInto = (id: string, text = 'hello') => step(id, 'type', { ref: 'e2', generation: 1, text });

async function report(run: { promise: Promise<unknown> }): Promise<BatchResult> {
  // Every report must be one the contract accepts.
  return actionResultSchemas.batch.parse(await run.promise);
}

/** Lets the batch run until the person is asked something. */
async function asked(t: ReturnType<typeof setup>): Promise<void> {
  for (let i = 0; i < 50 && t.approvals.pending.length === 0; i += 1) await flush();
  expect(t.approvals.pending).toHaveLength(1);
}

/** The delay the tests use for a `wait` step; the executor's own short waits are not confused with it. */
const WAIT_MS = 4321;

const receipts = (result: BatchResult) => result.steps.map((s) => `${lastLabels[s.index]}:${s.ok ? 'ok' : s.error_code}`);

/** A page with an ordinary button (e1), a text field (e2) and a button that needs confirmation (e3). */
function page(extra: (request: DriverRequest) => DriverResponse | undefined = () => undefined) {
  return (request: DriverRequest): DriverResponse => {
    const special = extra(request);
    if (special) return special;
    if (request.op === 'describe') {
      if (request.ref === 'e2') return { ok: true, op: 'describe', role: 'textbox', name: 'Search', sensitive: false, editable: true };
      if (request.ref === 'e3') return { ok: true, op: 'describe', role: 'button', name: 'Delete account', sensitive: false, editable: false };
      if (request.ref === 'e4') return { ok: true, op: 'describe', role: 'textbox', name: 'Password', sensitive: true, editable: true };
      return { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false };
    }
    if (request.op === 'focused') return { ok: true, op: 'describe', role: 'textbox', name: 'Search', sensitive: false, editable: true };
    if (request.op === 'snapshot') return { ok: true, op: 'snapshot', text: '[e1] button "Next"', url: `${ORIGIN}/cart`, title: 'Cart' };
    if (request.op === 'observe') return { ok: true, op: 'observe', elements: [{ ref: 'e1', role: 'button', name: 'Next', visible: true, enabled: true, editable: false, sensitive: false }], truncated: false, frames: 0, url: `${ORIGIN}/cart`, title: 'Cart' };
    if (request.op === 'type') return { ok: true, op: 'type', value: request.text, submitted: false };
    if (request.op === 'select') return { ok: true, op: 'select', value: 'vn' };
    if (request.op === 'extract') return { ok: true, op: 'extract', kind: request.kind, url: `${ORIGIN}/cart`, title: 'Cart', text: 'Order 1042', truncated: false };
    return { ok: true, op: request.op } as DriverResponse;
  };
}

describe('batch: a run to the end', () => {
  it('runs the steps in order and reports one receipt per step', async () => {
    const t = setup({ page: page(), relayContract: 2 });
    t.ownTab();
    const result = await report(t.run(batch([step('a', 'snapshot'), typeInto('b'), click('c'), step('d', 'scroll', { direction: 'down' }), step('e', 'extract', { ref: 'e1', generation: 1, kind: 'text' })])));
    expect(receipts(result)).toEqual(['a:ok', 'b:ok', 'c:ok', 'd:ok', 'e:ok']);
    expect(result).toMatchObject({ tab: 't1', completed_count: 5, effect_unknown: false });
    expect(result.stopped_reason).toBeUndefined();
    expect(result.steps[1]).toMatchObject({ action: 'type', result: { tab: 't1', value: 'hello' } });
    expect(result.steps[4]).toMatchObject({ action: 'extract', result: { tab: 't1', kind: 'text', text: 'Order 1042' } });
    expect(t.clicks()).toBe(1);
  });

  it('holds the tab once for the whole batch and lets go of it once', async () => {
    const t = setup({ page: page() });
    t.ownTab();
    let leasedMeanwhile: boolean | undefined;
    vi.mocked(t.api.run).mockImplementationOnce(async () => {
      // Single writer: nothing else may take the tab while a batch is between two steps.
      leasedMeanwhile = t.tabs.lease('t1', true);
      return { ok: true, op: 'scroll' };
    });
    await report(t.run(batch([step('a', 'scroll', { direction: 'down' }), click('b')])));
    expect(leasedMeanwhile).toBe(false);
    expect(t.api.release).toHaveBeenCalledTimes(1);
    expect(t.tabs.lease('t1', true)).toBe(true);
  });

  it('lets go of the tab after a batch that stopped early too', async () => {
    const t = setup({ page: page((request) => (request.op === 'describe' ? { ok: false, code: 'element_not_found' } : undefined)) });
    t.ownTab();
    await report(t.run(batch([click('a'), click('b')])));
    expect(t.api.release).toHaveBeenCalledTimes(1);
    expect(t.tabs.lease('t1', true)).toBe(true);
  });
});

describe('batch: the first failure ends it', () => {
  it('stops at a stale ref and runs nothing after it', async () => {
    const t = setup({ page: page() });
    t.ownTab();
    const result = await report(t.run(batch([click('a'), step('b', 'click', { ref: 'e1', generation: 9 }), typeInto('c')])));
    expect(receipts(result)).toEqual(['a:ok', 'b:stale_ref']);
    expect(result).toMatchObject({ completed_count: 1, stopped_reason: 'stale_ref', effect_unknown: false });
    expect(opsOf(t.pageCalls)).not.toContain('type');
    expect(t.clicks()).toBe(1);
  });

  it('refuses to type into a sensitive field in a batch, as it does alone', async () => {
    const t = setup({ page: page() });
    t.ownTab();
    const result = await report(t.run(batch([step('a', 'type', { ref: 'e4', generation: 1, text: 'hunter2' }), click('b')])));
    expect(receipts(result)).toEqual(['a:sensitive_field']);
    expect(opsOf(t.pageCalls)).not.toContain('type');
    expect(t.clicks()).toBe(0);
    // The typed text is in no receipt.
    expect(JSON.stringify(result)).not.toContain('hunter2');
  });

  it('reports a step that failed after input went out as unknown and does not retry it', async () => {
    const t = setup({ page: page((request) => (request.op === 'click' ? { ok: false, code: 'internal', effect: 'maybe' } : undefined)) });
    t.ownTab();
    const running = t.run(batch([click('a'), click('b')]));
    const result = await report(running);
    expect(receipts(result)).toEqual(['a:outcome_unknown']);
    expect(result).toMatchObject({ completed_count: 0, stopped_reason: 'outcome_unknown', effect_unknown: true });
    expect(running.context.sideEffect).toBe(true);
    expect(opsOf(t.pageCalls).filter((op) => op === 'clickOrDescribe')).toHaveLength(1);
  });

  it('marks the effect unknown when a click worked but the tab left the grant', async () => {
    const t = setup({
      page: page((request) => {
        if (request.op === 'click') t.browserTabs.get(7)!.url = 'https://evil.example.test/';
        return undefined;
      }),
    });
    t.ownTab();
    const result = await report(t.run(batch([click('a'), step('b', 'snapshot')])));
    expect(receipts(result)).toEqual(['a:origin_not_granted']);
    expect(result).toMatchObject({ stopped_reason: 'origin_not_granted', effect_unknown: true });
    // The report never names the page the tab ended on.
    expect(result).not.toHaveProperty('url');
    expect(opsOf(t.pageCalls)).not.toContain('snapshot');
  });
});

describe('batch: every step is checked against the live state', () => {
  /** Runs `[click a, wait, click b]` and calls `between` while the wait step sleeps. */
  async function interrupted(between: (t: ReturnType<typeof setup>) => void, options: Parameters<typeof setup>[0] = {}) {
    const hook: { fire?: () => void } = {};
    const t = setup({
      page: page(),
      ...options,
      sleep: async (ms) => {
        if (ms === WAIT_MS) hook.fire?.();
      },
    });
    t.ownTab();
    hook.fire = () => between(t);
    const result = await report(t.run(batch([click('a'), step('w', 'wait', { ms: WAIT_MS }), click('b')])));
    return { t, result };
  }

  it.each([
    ['the tab went to a site outside the grant', (t: ReturnType<typeof setup>) => (t.browserTabs.get(7)!.url = 'https://evil.example.test/'), 'origin_not_granted'],
    ['the tab went to a browser page', (t: ReturnType<typeof setup>) => (t.browserTabs.get(7)!.url = 'chrome://settings/'), 'restricted_page'],
    ['Chrome site access was removed', (t: ReturnType<typeof setup>) => vi.mocked(t.api.hasHostPermission).mockResolvedValue(false), 'origin_not_granted'],
    ['the person used the tab', (t: ReturnType<typeof setup>) => t.tabs.noteUserInput(7, NOW), 'busy'],
    ['the page changed', (t: ReturnType<typeof setup>) => t.tabs.bump(7), 'stale_ref'],
  ])('refuses the next step when %s', async (_name, between, code) => {
    const { t, result } = await interrupted(between);
    expect(receipts(result)).toEqual(['a:ok', 'w:ok', `b:${code}`]);
    expect(result).toMatchObject({ completed_count: 2, stopped_reason: code, effect_unknown: false });
    // The second click never reached the page.
    expect(t.clicks()).toBe(1);
  });

  it.each([
    ['the grant was revoked', (t: ReturnType<typeof setup>) => t.setGrant(grant({ revoked_at: new Date(NOW).toISOString() }))],
    ['the grant expired', (t: ReturnType<typeof setup>) => t.setGrant(grant({ expires_at: new Date(NOW - 1).toISOString() }))],
    ['the grant is gone', (t: ReturnType<typeof setup>) => t.setGrant(undefined)],
    ['control was taken away', (t: ReturnType<typeof setup>) => t.setGrant(grant({ capabilities: ['browser.read'] }))],
    ['the agent left the grant', (t: ReturnType<typeof setup>) => t.setGrant(grant({ agent_ids: ['44444444-4444-4444-8444-444444444444'] }))],
    ['the person pressed Pause', (t: ReturnType<typeof setup>) => t.setControl('paused')],
    ['the person pressed Stop', (t: ReturnType<typeof setup>) => t.setControl('stopped')],
    ['the tab was closed', (t: ReturnType<typeof setup>) => t.browserTabs.delete(7)],
    ['the tab was given to another grant', (t: ReturnType<typeof setup>) => t.tabs.moveGrant(GRANT_ID, '99999999-9999-4999-8999-999999999999')],
  ])('ends the command when %s, after an earlier step changed the page', async (_name, between) => {
    const hook: { fire?: () => void } = {};
    const t = setup({ page: page(), sleep: async (ms) => void (ms === WAIT_MS && hook.fire?.()) });
    t.ownTab();
    hook.fire = () => between(t);
    const running = t.run(batch([click('a'), step('w', 'wait', { ms: WAIT_MS }), click('b')]));
    // No report of the steps: the agent only knows the page may have changed, and must look.
    await expect(running.promise).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(running.context.sideEffect).toBe(true);
    expect(t.clicks()).toBe(1);
  });

  it('checks before a read step too', async () => {
    const hook: { fire?: () => void } = {};
    const t = setup({ page: page(), sleep: async () => hook.fire?.() });
    t.ownTab();
    hook.fire = () => t.setControl('paused');
    const running = t.run(batch([step('w', 'wait', { ms: WAIT_MS }), step('s', 'snapshot'), step('x', 'extract', { ref: 'e1', generation: 1, kind: 'text' })]));
    // Nothing had changed the page yet: the command ends with the refusal itself.
    await expect(running.promise).rejects.toMatchObject({ code: 'device_paused' });
    expect(running.context.sideEffect).toBe(false);
    expect(opsOf(t.pageCalls)).toEqual([]);
  });

  it('refuses a step of a read-only grant before anything runs', async () => {
    const t = setup({ page: page(), grant: grant({ capabilities: ['browser.read'] }) });
    t.ownTab();
    await expect(t.run(batch([step('a', 'snapshot'), click('b')])).promise).rejects.toMatchObject({ code: 'capability_not_granted' });
    expect(opsOf(t.pageCalls)).toEqual([]);
  });

  it('runs a read-only batch under a read-only grant', async () => {
    const t = setup({ page: page(), grant: grant({ capabilities: ['browser.read'] }) });
    t.ownTab();
    const result = await report(t.run(batch([step('a', 'snapshot'), step('b', 'scroll', { direction: 'down' })])));
    expect(receipts(result)).toEqual(['a:ok', 'b:ok']);
  });

  it('refuses a batch on a tab of another grant, a tab in use, and a tab off the grant, before any step', async () => {
    const t = setup({ page: page() });
    t.ownTab();
    await expect(t.run(batch([click('a')], { grant_tab: 't9' })).promise).rejects.toMatchObject({ code: 'tab_not_owned' });
    t.tabs.lease('t1', true);
    await expect(t.run(batch([click('a')])).promise).rejects.toMatchObject({ code: 'busy' });
    t.tabs.release('t1');
    t.browserTabs.get(7)!.url = 'https://evil.example.test/';
    await expect(t.run(batch([click('a')])).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    expect(opsOf(t.pageCalls)).toEqual([]);
  });

  it('stops when the shared tab no longer shows its granted origin', async () => {
    const handle = 's_0123456789abcdefghijkl';
    const hook: { fire?: () => void } = {};
    const t = setup({ page: page(), grant: grant({ tab: handle }), sleep: async () => hook.fire?.() });
    t.browserTabs.set(7, { id: 7, url: `${ORIGIN}/cart`, title: 'Cart', status: 'complete', active: true });
    t.tabs.add(7, GRANT_ID, AGENT_ID, { handle, shared: true });
    hook.fire = () => (t.browserTabs.get(7)!.url = 'https://evil.example.test/');
    const steps = [step('w', 'wait', { tab: handle, ms: WAIT_MS }), step('c', 'click', { tab: handle, ref: 'e1', generation: 1 })];
    const result = await report(t.run(batch(steps, { params: { tab: handle, steps }, grant_tab: handle, grant_origin: ORIGIN })));
    expect(receipts(result)).toEqual(['w:ok', 'c:origin_not_allowed']);
    expect(t.clicks()).toBe(0);
  });
});

describe('batch: cancellation', () => {
  it('ends the command between steps when it is cancelled, and runs nothing after', async () => {
    const controller = new AbortController();
    const t = setup({
      page: page(),
      sleep: async (ms) => {
        if (ms === WAIT_MS) controller.abort(new CommandError('cancelled'));
      },
    });
    t.ownTab();
    const running = t.run(batch([click('a'), step('w', 'wait', { ms: WAIT_MS }), click('b')]), controller.signal);
    await expect(running.promise).rejects.toBeDefined();
    expect(t.clicks()).toBe(1);
    // An earlier step did change the page: the runner reports `outcome_unknown` for the command.
    expect(running.context.sideEffect).toBe(true);
  });

  it('marks the command as having had an effect when input had gone out', async () => {
    const controller = new AbortController();
    const t = setup({
      page: page((request) => {
        // The click went out, then the deadline passed while the page was still answering.
        if (request.op === 'click') controller.abort(new CommandError('timeout'));
        return undefined;
      }),
    });
    t.ownTab();
    const running = t.run(batch([click('a'), click('b')]), controller.signal);
    await expect(running.promise).rejects.toBeDefined();
    expect(running.context.sideEffect).toBe(true);
    expect(opsOf(t.pageCalls).filter((op) => op === 'clickOrDescribe')).toHaveLength(1);
  });

  it('runs nothing when it was cancelled before the first step', async () => {
    const controller = new AbortController();
    controller.abort(new CommandError('cancelled'));
    const t = setup({ page: page() });
    t.ownTab();
    await expect(t.run(batch([click('a')]), controller.signal).promise).rejects.toMatchObject({ code: 'cancelled' });
    expect(opsOf(t.pageCalls)).toEqual([]);
  });
});

describe('batch: negotiation', () => {
  it('runs only when the connection negotiated batches and the person has them on', async () => {
    const t = setup({ page: page(), batch: false });
    t.ownTab();
    await expect(t.run(batch([click('a')])).promise).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(opsOf(t.pageCalls)).toEqual([]);
  });

  it('runs the relay contract 2 steps the Gateway may batch: select, hover and extract', async () => {
    const t = setup({ page: page(), relayContract: 2 });
    t.ownTab();
    const result = await report(
      t.run(batch([step('s', 'select', { ref: 'e1', generation: 1, value: 'vn' }), step('h', 'hover', { ref: 'e1', generation: 1 }), step('x', 'extract', { ref: 'e1', generation: 1, kind: 'text' })])),
    );
    expect(receipts(result)).toEqual(['s:ok', 'h:ok', 'x:ok']);
    expect(opsOf(t.pageCalls)).toEqual(expect.arrayContaining(['select', 'hover', 'extract']));
  });

  it('refuses a relay contract 2 select, hover or extract step on a contract 1 connection, as it would alone', async () => {
    for (const made of [step('s', 'select', { ref: 'e1', generation: 1, value: 'vn' }), step('h', 'hover', { ref: 'e1', generation: 1 }), step('x', 'extract', { ref: 'e1', generation: 1, kind: 'text' })]) {
      const t = setup({ page: page(), relayContract: 1 });
      t.ownTab();
      const result = await report(t.run(batch([made])));
      expect(result.steps[0]).toMatchObject({ ok: false, error_code: 'unsupported_capability' });
    }
  });

  it('refuses a relay contract 2 step on a contract 1 connection, as it would alone', async () => {
    const t = setup({ page: page(), relayContract: 1 });
    t.ownTab();
    const result = await report(t.run(batch([click('a'), step('m', 'press', { key: 'a', modifiers: ['Control'] })])));
    expect(receipts(result)).toEqual(['a:ok', 'm:unsupported_capability']);
    expect(opsOf(t.pageCalls)).not.toContain('press');
  });
});

describe('batch: confirmations', () => {
  it('asks the person for a risky step even after ordinary steps ran, and stops when they refuse', async () => {
    const t = setup({ page: page() });
    t.ownTab();
    t.approvals.panelOpened();
    const running = t.run(batch([click('a'), click('b', 'e3'), click('c')]));
    await asked(t);
    expect(t.approvals.pending[0]).toMatchObject({ action: 'click', target: 'Delete account' });
    t.approvals.answer(pendingId(t.approvals), false);
    const result = await report(running);
    expect(receipts(result)).toEqual(['a:ok', 'b:approval_denied']);
    expect(result).toMatchObject({ completed_count: 1, stopped_reason: 'approval_denied', effect_unknown: false });
    expect(t.clicks()).toBe(1);
  });

  it('asks once per risky step: an approval is never carried to the next one', async () => {
    const t = setup({ page: page() });
    t.ownTab();
    t.approvals.panelOpened();
    const running = t.run(batch([click('a', 'e3'), click('b', 'e3')]));
    await asked(t);
    t.approvals.answer(pendingId(t.approvals), true);
    await asked(t);
    t.approvals.answer(pendingId(t.approvals), false);
    const result = await report(running);
    expect(receipts(result)).toEqual(['a:ok', 'b:approval_denied']);
    expect(t.clicks()).toBe(1);
  });

  it('asks before Enter and before a submit inside a batch', async () => {
    const t = setup({ page: page() });
    t.ownTab();
    t.approvals.panelOpened();
    const running = t.run(batch([step('a', 'type', { ref: 'e2', generation: 1, text: 'hi', submit: true }), step('b', 'press', { key: 'Enter' })]));
    await asked(t);
    expect(t.approvals.pending[0]).toMatchObject({ action: 'type', submit: true });
    t.approvals.answer(pendingId(t.approvals), true);
    await asked(t);
    expect(t.approvals.pending[0]).toMatchObject({ action: 'press', submit: true });
    t.approvals.answer(pendingId(t.approvals), false);
    const result = await report(running);
    expect(receipts(result)).toEqual(['a:ok', 'b:approval_denied']);
    expect(opsOf(t.pageCalls)).not.toContain('press');
  });
});

describe('batch: confirmations without a panel', () => {
  it('denies a risky step when no side panel is open, as for a single command', async () => {
    const t = setup({ page: page() });
    t.ownTab();
    const result = await report(t.run(batch([click('a'), click('b', 'e3')])));
    expect(receipts(result)).toEqual(['a:ok', 'b:approval_denied']);
    expect(t.clicks()).toBe(1);
  });
});

describe('batch: result size', () => {
  it('does not report a read that would pass the result limit, and stops', async () => {
    const big = 'x'.repeat(59_000);
    const t = setup({ page: page((request) => (request.op === 'snapshot' ? { ok: true, op: 'snapshot', text: 'é'.repeat(59_000) + big, url: `${ORIGIN}/cart`, title: 'Cart' } : undefined)) });
    t.ownTab();
    // One snapshot is cut to the snapshot limit by its own schema and fails as it would alone.
    const result = await report(t.run(batch([step('a', 'snapshot', { max_chars: 60_000 }), click('b')])));
    expect(receipts(result)).toEqual(['a:internal']);
    expect(t.clicks()).toBe(0);
  });
});
