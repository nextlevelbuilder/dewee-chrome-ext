/**
 * A batch cannot do what a single command is refused. Each case below is run twice from the same
 * state: once as the single command, once as the second step of a batch whose first step only
 * waits (the refusal arrives while that wait runs). Both must end with the same code, and neither
 * may send any input to the page.
 */
import type { DriverRequest, DriverResponse } from '@/browser/adapters/page-driver';
import { CommandError } from '@/browser/executor';
import { actionResultSchemas, type BatchStep, type BrowserCommand } from '@/browser/protocol';
import { setup as baseSetup, type SetupOptions } from './executor-harness';
import { AGENT_ID, command, grant, GRANT_ID, NOW, ORIGIN } from './fixtures';

const WAIT_MS = 4321;
const INPUT_OPS = new Set(['click', 'clickOrDescribe', 'type', 'press', 'select', 'hover']);

type T = ReturnType<typeof baseSetup>;
type StepSpec = { action: BatchStep['action']; params: Record<string, unknown> };

/** e1 an ordinary button, e2 a text field, e3 a button that asks first, e4 a password field, e9 a landmark. */
function page(request: DriverRequest): DriverResponse {
  if (request.op === 'describe' || request.op === 'clickOrDescribe') {
    if (request.ref === 'e9') return { ok: false, code: 'element_not_interactable', message: 'A landmark cannot be clicked' };
  }
  if (request.op === 'describe') {
    if (request.ref === 'e2') return { ok: true, op: 'describe', role: 'textbox', name: 'Search', sensitive: false, editable: true };
    if (request.ref === 'e3') return { ok: true, op: 'describe', role: 'button', name: 'Delete account', sensitive: false, editable: false };
    if (request.ref === 'e4') return { ok: true, op: 'describe', role: 'textbox', name: 'Password', sensitive: true, editable: true };
    return { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false };
  }
  if (request.op === 'focused') return { ok: true, op: 'describe', role: 'textbox', name: 'Password', sensitive: true, editable: true };
  if (request.op === 'type') return { ok: true, op: 'type', value: request.text, submitted: false };
  return { ok: true, op: request.op } as DriverResponse;
}

interface Case {
  name: string;
  step: StepSpec;
  code: string;
  /** The state that refuses the step. */
  change?: (t: T) => void;
  /** Set up before the command starts (what a batch holds for its whole run) instead of during the wait. */
  before?: boolean;
  options?: SetupOptions;
}

const click = (ref = 'e1', generation = 1): StepSpec => ({ action: 'click', params: { ref, generation } });

const CASES: Case[] = [
  { name: 'no grant', step: click(), change: (t) => t.setGrant(undefined), code: 'no_grant' },
  { name: 'an expired grant', step: click(), change: (t) => t.setGrant(grant({ expires_at: new Date(NOW - 1).toISOString() })), code: 'grant_expired' },
  { name: 'a revoked grant', step: click(), change: (t) => t.setGrant(grant({ revoked_at: new Date(NOW).toISOString() })), code: 'grant_revoked' },
  { name: 'a grant for another agent', step: click(), change: (t) => t.setGrant(grant({ agent_ids: ['44444444-4444-4444-8444-444444444444'] })), code: 'no_grant' },
  { name: 'a click under a read-only grant', step: click(), change: (t) => t.setGrant(grant({ capabilities: ['browser.read'] })), code: 'capability_not_granted' },
  { name: 'Pause', step: click(), change: (t) => t.setControl('paused'), code: 'device_paused' },
  { name: 'Stop', step: click(), change: (t) => t.setControl('stopped'), code: 'device_paused' },
  { name: 'a page outside the grant', step: click(), change: (t) => void (t.browserTabs.get(7)!.url = 'https://evil.example.test/'), code: 'origin_not_granted' },
  { name: 'a closed tab', step: click(), change: (t) => void t.browserTabs.delete(7), code: 'tab_closed' },
  { name: 'the person using the tab', step: click(), change: (t) => t.tabs.noteUserInput(7, NOW), code: 'busy' },
  { name: 'a tab the fence cannot hold', step: click(), before: true, options: { fence: async () => Promise.reject(new Error('rules not installed')) }, code: 'internal' },
  { name: 'typing into a sensitive field', step: { action: 'type', params: { ref: 'e4', generation: 1, text: 'hunter2' } }, code: 'sensitive_field' },
  { name: 'a key sent to a sensitive field', step: { action: 'press', params: { key: 'a' } }, code: 'sensitive_field' },
  { name: 'a risky click with no panel open', step: click('e3'), code: 'approval_denied' },
  { name: 'a stale generation', step: click('e1', 9), code: 'stale_ref' },
  { name: 'a landmark ref', step: click('e9'), code: 'element_not_interactable' },
  { name: 'a contract 2 parameter on a contract 1 connection', step: { action: 'press', params: { key: 'a', modifiers: ['Control'] } }, options: { relayContract: 1 }, code: 'unsupported_capability' },
];

function prepare(c: Case) {
  const hook: { fire?: () => void } = {};
  const t = baseSetup({ batch: true, observation: true, relayContract: 2, page, ...c.options, sleep: async (ms) => void (ms === WAIT_MS && hook.fire?.()) });
  t.ownTab();
  if (c.before) c.change?.(t);
  else hook.fire = () => c.change?.(t);
  return { t, hook };
}

const codeOf = (error: unknown) => (error instanceof CommandError ? error.code : 'thrown');
const inputs = (t: T) => t.pageCalls.filter((call) => INPUT_OPS.has(call.op)).map((call) => call.op);

async function alone(c: Case): Promise<{ code: string; inputs: string[] }> {
  const { t } = prepare(c);
  if (!c.before) c.change?.(t);
  const single = command(c.step.action, { tab: 't1', ...c.step.params } as never) as BrowserCommand;
  const code = await t.run(single).promise.then(
    () => 'ok',
    (error: unknown) => codeOf(error),
  );
  // What reached the page before the refusal: a lookup never presses anything.
  return { code, inputs: inputs(t).filter((op) => op !== 'clickOrDescribe') };
}

async function asSecondStep(c: Case): Promise<{ code: string; inputs: string[]; ranFirst: boolean }> {
  const { t } = prepare(c);
  const steps = [
    { id: 'w', action: 'wait', params: { tab: 't1', ms: WAIT_MS } },
    { id: 'x', action: c.step.action, params: { tab: 't1', ...c.step.params } },
  ] as BatchStep[];
  const outcome = await t.run(command('batch', { tab: 't1', steps })).promise.then(
    (result) => {
      const report = actionResultSchemas.batch.parse(result);
      const last = report.steps.at(-1);
      return { code: last && !last.ok ? last.error.code : 'ok', ranFirst: report.steps[0]?.ok === true };
    },
    (error: unknown) => ({ code: codeOf(error), ranFirst: !c.before }),
  );
  return { ...outcome, inputs: inputs(t).filter((op) => op !== 'clickOrDescribe') };
}

describe('a batch step is refused exactly where the single command is', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const single = await alone(c);
    expect(single.code).toBe(c.code);
    expect(single.inputs).toEqual([]);
    const batched = await asSecondStep(c);
    expect(batched.code).toBe(c.code);
    expect(batched.inputs).toEqual([]);
  });

  it('runs every step against the grant as it is when that step starts, not as it was when the batch did', async () => {
    const other = 'https://cdn.example.test';
    const hook: { fire?: () => void } = {};
    const t = baseSetup({ batch: true, observation: true, grant: grant({ origins: [ORIGIN, other] }), sleep: async (ms) => void (ms === WAIT_MS && hook.fire?.()) });
    t.ownTab();
    // The Gateway narrows the grant while the first step waits.
    hook.fire = () => t.setGrant(grant({ origins: [ORIGIN] }));
    const steps = [
      { id: 'w', action: 'wait', params: { tab: 't1', ms: WAIT_MS } },
      { id: 'look', action: 'snapshot', params: { tab: 't1' } },
      { id: 'go', action: 'click', params: { tab: 't1', ref: 'e1', generation: 1 } },
    ] as BatchStep[];
    const report = actionResultSchemas.batch.parse(await t.run(command('batch', { tab: 't1', steps })).promise);
    expect(report.steps.map((step) => (step.ok ? 'ok' : step.error.code))).toEqual(['ok', 'ok', 'ok']);
    const reads = t.pageCalls.filter((call) => call.op === 'snapshot' || call.op === 'clickOrDescribe');
    expect(reads.length).toBeGreaterThan(0);
    for (const call of reads) expect((call as { origins: string[] }).origins).toEqual([ORIGIN]);
    // The click step ran with the tab fenced to the narrowed grant.
    expect(t.events.at(-1 - t.events.slice().reverse().findIndex((event) => event.startsWith('hold:')))).toBe(`hold:7:${ORIGIN}`);
  });

  it('refuses a step once its shared tab shows another site, as it refuses the single command', async () => {
    const handle = 's_0123456789abcdefghijkl';
    const run = async (asBatch: boolean) => {
      const hook: { fire?: () => void } = {};
      const t = baseSetup({ batch: true, page, grant: grant({ tab: handle }), sleep: async (ms) => void (ms === WAIT_MS && hook.fire?.()) });
      t.browserTabs.set(7, { id: 7, url: `${ORIGIN}/cart`, title: 'Cart', status: 'complete', active: true });
      t.tabs.add(7, GRANT_ID, AGENT_ID, { handle, shared: true });
      const moved = () => void (t.browserTabs.get(7)!.url = 'https://evil.example.test/');
      const envelope = { grant_tab: handle, grant_origin: ORIGIN };
      if (!asBatch) {
        moved();
        return t.run(command('click', { tab: handle, ref: 'e1', generation: 1 }, envelope)).promise.then(() => 'ok', codeOf);
      }
      hook.fire = moved;
      const steps = [
        { id: 'w', action: 'wait', params: { tab: handle, ms: WAIT_MS } },
        { id: 'c', action: 'click', params: { tab: handle, ref: 'e1', generation: 1 } },
      ] as BatchStep[];
      const report = actionResultSchemas.batch.parse(await t.run(command('batch', { tab: handle, steps }, envelope)).promise);
      expect(t.clicks()).toBe(0);
      const last = report.steps.at(-1);
      return last && !last.ok ? last.error.code : 'ok';
    };
    expect(await run(false)).toBe('origin_not_allowed');
    expect(await run(true)).toBe('origin_not_allowed');
  });
});
