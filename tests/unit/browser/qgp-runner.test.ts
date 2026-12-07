/** The command runner with action checks (QGP): admission, at-most-once, and the report beside the result. */
import { CommandRunner, type RunnerDeps } from '@/browser/command-runner';
import { CommandError } from '@/browser/executor';
import type { QgpReport } from '@/browser/qgp/contract';
import { resolveQgpPolicy, type QgpPolicy } from '@/browser/qgp/policy';
import { RelayError } from '@/browser/transport';
import { AGENT_ID, DEVICE_ID, GRANT_ID, NOW, payload } from './fixtures';
import { flush } from './fake-socket';

const observe = resolveQgpPolicy({ connection: { mode: 'observe' } });
const enforce = resolveQgpPolicy({ connection: { mode: 'enforce', visual: 'on' } }, true);
const qgp = { contract: 1, settle_ms: 0, checks: [{ id: 'moved', kind: 'url', changed: true }] };

function setup(execute: RunnerDeps['execute'], options: { policy?: QgpPolicy | null; ack?: () => Promise<unknown> } = {}) {
  const log: string[] = [];
  const results: Array<Record<string, unknown>> = [];
  const finished: Array<{ ok: boolean; report?: QgpReport }> = [];
  const deps: RunnerDeps = {
    ack: async ({ command_id }) => {
      log.push(`ack:${command_id}`);
      return (options.ack ?? (async () => ({})))();
    },
    result: async (params) => {
      log.push(`result:${params.command_id}`);
      results.push(params as Record<string, unknown>);
    },
    execute: async (command, signal, context) => {
      log.push(`execute:${command.command_id}`);
      return execute(command, signal, context);
    },
    deviceId: () => DEVICE_ID,
    onFinished: (_command, outcome, report) => finished.push({ ok: outcome.ok, ...(report ? { report } : {}) }),
    qgp: () => (options.policy === undefined ? observe : options.policy),
    now: () => NOW,
  };
  return { runner: new CommandRunner(deps), log, results, finished };
}

const report = (commandId: string, overrides: Partial<QgpReport> = {}): QgpReport => ({
  contract: 1,
  subject: { command_id: commandId, device_id: DEVICE_ID, grant_id: GRANT_ID, agent_id: AGENT_ID, action: 'click', class: 'interact', tab: 't1', generation_after: 1 },
  execution: 'succeeded',
  verdict: 'fail',
  reason: 'required_failed',
  enforcement: 'observe',
  strategy: 'dom',
  evidence_level: 'none',
  checks: [{ id: 'moved', kind: 'url', status: 'fail', reason: 'not_matched', evidence: 'url' }],
  samples: 1,
  elapsed_ms: 0,
  visual: { status: 'not_requested' },
  next: 'human_review',
  observed_at: new Date(NOW).toISOString(),
  expires_at: new Date(NOW + 60_000).toISOString(),
  ...overrides,
});

const DONE = { tab: 't1', url: 'https://shop.example.test/', title: 'Shop' };
const click = (extra: Record<string, unknown> = {}) => ({ ...payload('click', { tab: 't1', ref: 'e1', generation: 1 }), ...extra });

describe('CommandRunner with action checks', () => {
  it('runs a command without `qgp` exactly as before, whatever the policy', async () => {
    const { runner, results } = setup(async () => (DONE), { policy: enforce });
    const raw = click();
    await runner.handle(raw);
    expect(results).toEqual([{ command_id: raw.command_id, ok: true, result: DONE }]);
  });

  it('refuses a command that carries `qgp` on a connection that did not negotiate it: no ack, nothing runs', async () => {
    const { runner, log, results } = setup(async () => (DONE), { policy: null });
    const raw = click({ qgp });
    await runner.handle(raw);
    expect(log).toEqual([`result:${raw.command_id}`]);
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    expect(results[0]).not.toHaveProperty('qgp');
  });

  it.each([
    ['an unknown check kind', { contract: 1, checks: [{ id: 'a', kind: 'script', code: 'x' }] }],
    ['another contract version', { ...qgp, contract: 2 }],
    ['a value that is not an object', 'pass'],
    ['null', null],
    ['an unknown field', { ...qgp, retry: 2 }],
  ])('refuses %s before the ack, in every mode', async (_name, bad) => {
    for (const policy of [observe, enforce]) {
      const { runner, log, results } = setup(async () => (DONE), { policy });
      const raw = click({ qgp: bad });
      await runner.handle(raw);
      expect(log).toEqual([`result:${raw.command_id}`]);
      expect(results[0]).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    }
  });

  it('refuses `qgp` on an action that has nothing to check', async () => {
    const { runner, log, results } = setup(async () => (DONE));
    const raw: Record<string, unknown> = { ...payload('scroll', { tab: 't1', direction: 'down' }), qgp };
    await runner.handle(raw);
    expect(log).toEqual([`result:${raw.command_id}`]);
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'invalid_params', message: expect.stringContaining('Action checks apply to click, type, press, navigate and webmcp_invoke') } });
  });

  it('says where a refused check did not fit, without repeating what it carried', async () => {
    const { runner, results } = setup(async () => (DONE));
    await runner.handle(click({ qgp: { contract: 1, checks: [{ id: 'a', kind: 'text', text: 'Order #4821 saved', present: true, selector: '#status-4821' }] } }));
    const message = (results[0]?.error as { message: string }).message;
    expect(message).toMatch(/^The action checks are not in the shape of QGP contract 1: checks\.0/);
    expect(message).not.toContain('4821');
  });

  it('hands the executor the request and the person’s policy, narrowed by what the command asked for', async () => {
    let seen: unknown;
    const { runner } = setup(
      async (_command, _signal, context) => {
        seen = context.qgp;
        return DONE;
      },
      { policy: enforce },
    );
    await runner.handle(click({ qgp: { ...qgp, enforcement: 'observe' } }));
    expect(seen).toMatchObject({ request: { use: 'verify' }, policy: { activation: 'on', enforcement: 'observe', strategy: 'dom' } });
  });

  it('never lets a command raise what the person allowed', async () => {
    let seen: unknown;
    const { runner } = setup(async (_command, _signal, context) => {
      seen = context.qgp;
      return DONE;
    });
    await runner.handle(click({ qgp: { ...qgp, enforcement: 'enforce', visual: 'if_inconclusive' } }));
    expect(seen).toMatchObject({ policy: { enforcement: 'observe', strategy: 'dom', notes: ['workflow_cannot_raise_enforcement', 'workflow_cannot_grant_visual'] } });
  });

  it('sends the report beside the result: the action ran, and the check failed', async () => {
    const { runner, results, finished } = setup(async (command, _signal, context) => {
      if (context.qgp) context.qgp.report = report(command.command_id);
      return DONE;
    });
    const raw = click({ qgp });
    await runner.handle(raw);
    // `ok: true` still only says the action ran.
    expect(results).toEqual([{ command_id: raw.command_id, ok: true, result: DONE, qgp: report(raw.command_id as string) }]);
    expect(finished).toEqual([{ ok: true, report: report(raw.command_id as string) }]);
  });

  it('runs the action once, however its checks end and however often the command arrives', async () => {
    const { runner, log, results } = setup(async (command, _signal, context) => {
      if (context.qgp) context.qgp.report = report(command.command_id, { verdict: 'inconclusive', reason: 'coverage_missing', next: 'reconcile_read_only', checks: [] });
      return DONE;
    });
    const raw = click({ qgp });
    await runner.handle(raw);
    await runner.handle(raw);
    await runner.handle({ ...raw, qgp: { ...qgp, settle_ms: 10 } });
    expect(log.filter((entry) => entry.startsWith('execute'))).toHaveLength(1);
    expect(results).toHaveLength(1);
  });

  it('does not run again after a result the Gateway never received', async () => {
    const { runner, log } = setup(async () => (DONE));
    const raw = click({ qgp });
    await runner.handle(raw);
    // The Gateway did not get the result and sends the command again: it is not run a second time.
    await runner.handle(raw);
    expect(log.filter((entry) => entry.startsWith('execute'))).toHaveLength(1);
  });

  it('does not run a command whose ack the Gateway refused', async () => {
    const { runner, log } = setup(async () => (DONE), { ack: async () => Promise.reject(new RelayError('NOT_FOUND', 'gone')) });
    await runner.handle(click({ qgp }));
    expect(log.some((entry) => entry.startsWith('execute'))).toBe(false);
  });

  it('reports an interrupted action as outcome unknown, asks for a read-only look and never for a retry', async () => {
    const { runner, results, log } = setup(async (_command, signal, context) => {
      context.sideEffect = true;
      return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const raw = click({ qgp });
    const done = runner.handle(raw);
    await flush();
    runner.cancel(raw.command_id as string, 'device_paused');
    await done;
    expect(results[0]).toMatchObject({
      ok: false,
      error: { code: 'outcome_unknown' },
      qgp: { execution: 'outcome_unknown', verdict: 'inconclusive', reason: 'execution_outcome_unknown', next: 'reconcile_read_only', checks: [], samples: 0 },
    });
    expect(log.filter((entry) => entry.startsWith('execute'))).toHaveLength(1);
  });

  it('reports an interruption while checking like one during the action: the result is not claimed', async () => {
    const { runner, results } = setup(async (command, signal, context) => {
      context.sideEffect = true;
      // The action is over; the person takes the tab back while its effect is being checked.
      runner.cancel(command.command_id, 'cancelled');
      if (context.qgp) context.qgp.report = report(command.command_id, { verdict: 'skipped', reason: 'cancelled', next: 'reconcile_read_only', checks: [] });
      expect(signal.aborted).toBe(true);
      return DONE;
    });
    await runner.handle(click({ qgp }));
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'outcome_unknown' }, qgp: { execution: 'outcome_unknown', verdict: 'inconclusive', next: 'reconcile_read_only' } });
  });

  it('says a refused action was not checked', async () => {
    const { runner, results } = setup(async () => {
      throw new CommandError('stale_ref', 'The page changed since that snapshot');
    });
    await runner.handle(click({ qgp }));
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'stale_ref' }, qgp: { execution: 'failed', verdict: 'skipped', reason: 'execution_failed', next: 'none' } });
  });

  it('reports a timeout after a side effect as outcome unknown', async () => {
    vi.useFakeTimers();
    try {
      const { runner, results } = setup(async (_command, signal, context) => {
        context.sideEffect = true;
        return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      });
      const done = runner.handle(click({ qgp, deadline: new Date(NOW + 2_000).toISOString() }));
      await vi.advanceTimersByTimeAsync(2_100);
      await done;
      expect(results[0]).toMatchObject({ ok: false, error: { code: 'outcome_unknown' }, qgp: { execution: 'outcome_unknown', next: 'reconcile_read_only' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a report that is not in the contract’s shape instead of sending it', async () => {
    const { runner, results } = setup(async (command, _signal, context) => {
      if (context.qgp) context.qgp.report = { ...report(command.command_id), text: 'Order #4821 saved' } as unknown as QgpReport;
      return DONE;
    });
    await runner.handle(click({ qgp }));
    expect(results[0]).toMatchObject({ ok: true });
    expect(JSON.stringify(results[0])).not.toContain('4821');
    expect(results[0]).not.toHaveProperty('qgp');
  });
});
