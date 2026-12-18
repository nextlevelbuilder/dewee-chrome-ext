import { CommandRunner, MAX_COMMAND_MS, MAX_IN_FLIGHT, type RunnerDeps } from '@/browser/command-runner';
import { CommandError } from '@/browser/executor';
import { RelayError } from '@/browser/transport';
import { DEVICE_ID, NOW, payload } from './fixtures';
import { flush } from './fake-socket';

function setup(execute: RunnerDeps['execute'], ack: () => Promise<unknown> = async () => ({}), relayContract?: 1 | 2) {
  const finished: Array<{ ok: boolean; code?: string }> = [];
  const log: string[] = [];
  const results: Array<Record<string, unknown>> = [];
  const deps: RunnerDeps = {
    ack: async ({ command_id }) => {
      log.push(`ack:${command_id}`);
      return ack();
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
    onFinished: (_command, outcome) => finished.push(outcome),
    ...(relayContract ? { relayContract: () => relayContract } : {}),
    now: () => NOW,
  };
  const runner = new CommandRunner(deps);
  return { runner, log, results, finished };
}

/** Resolves when the signal aborts, rejecting with its reason (like a real step would). */
const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

/** An ack the test answers by hand. */
function pendingAck() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { ack: () => promise, resolve, reject };
}

describe('CommandRunner', () => {
  it('acks after validation, then executes, then sends exactly one result', async () => {
    const { runner, log, results } = setup(async () => ({ tab: 't1' }));
    const raw = payload('scroll', { tab: 't1', direction: 'down' });
    await runner.handle(raw);
    const id = raw.command_id as string;
    expect(log).toEqual([`ack:${id}`, `execute:${id}`, `result:${id}`]);
    expect(results).toEqual([{ command_id: id, ok: true, result: { tab: 't1' } }]);
  });

  it('refuses invalid params without an ack or execution', async () => {
    const { runner, log, results } = setup(async () => ({}));
    const raw = payload('click', { tab: 't1', ref: 'e1', generation: 1, selector: 'x' });
    await runner.handle(raw);
    expect(log).toEqual([`result:${raw.command_id}`]);
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
  });

  it('never runs the same command twice', async () => {
    const { runner, log } = setup(async () => ({ tab: 't1' }));
    const raw = payload('scroll', { tab: 't1', direction: 'down' });
    await runner.handle(raw);
    await runner.handle(raw);
    expect(log.filter((l) => l.startsWith('execute'))).toHaveLength(1);
  });

  it('refuses a command for another device or past its deadline', async () => {
    const { runner, results, log } = setup(async () => ({}));
    await runner.handle(payload('tabs', {}, { device_id: '99999999-9999-4999-8999-999999999999' }));
    await runner.handle(payload('tabs', {}, { deadline: new Date(NOW - 1).toISOString() }));
    expect(results.map((r) => (r.error as { code: string }).code)).toEqual(['permission_denied', 'timeout']);
    expect(log.some((l) => l.startsWith('execute'))).toBe(false);
  });

  it('reports the executor refusal code with a fixed message', async () => {
    const { runner, results } = setup(async () => {
      throw new CommandError('origin_not_granted', 'This site is not in the grant');
    });
    await runner.handle(payload('snapshot', { tab: 't1' }));
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'origin_not_granted', message: 'This site is not in the grant' } });
  });

  describe('error hints', () => {
    const obscured = async () => {
      throw new CommandError('element_obscured', undefined, { obscured_by_role: 'dialog' });
    };

    it('adds what covers the element and the next step under contract 2', async () => {
      const { runner, results, finished } = setup(obscured, undefined, 2);
      const raw = payload('click', { tab: 't1', ref: 'e1', generation: 1 });
      await runner.handle(raw);
      expect(results).toEqual([
        {
          command_id: raw.command_id,
          ok: false,
          error: { code: 'element_obscured', message: 'Another element covers this one; close or dismiss it, then take a new snapshot', details: { obscured_by_role: 'dialog', next_step: 'dismiss_overlay' } },
        },
      ]);
      expect(finished).toEqual([{ ok: false, code: 'element_obscured' }]);
    });

    it('sends the code contract 1 knows and no details to a Gateway on contract 1', async () => {
      const { runner, results, finished } = setup(obscured, undefined, 1);
      const raw = payload('click', { tab: 't1', ref: 'e1', generation: 1 });
      await runner.handle(raw);
      expect(results).toEqual([{ command_id: raw.command_id, ok: false, error: { code: 'element_not_interactable', message: 'Another element covers this one; close or dismiss it, then take a new snapshot' } }]);
      // The side panel still shows what really happened.
      expect(finished).toEqual([{ ok: false, code: 'element_obscured' }]);
    });

    it.each([
      ['stale_ref', 'snapshot'],
      ['element_not_found', 'snapshot'],
      ['element_not_visible', 'scroll_into_view'],
      ['element_disabled', 'wait_and_retry'],
      ['sensitive_field', 'ask_person'],
    ] as const)('names the next step after %s', async (code, next_step) => {
      const failing = async () => {
        throw new CommandError(code);
      };
      const v2 = setup(failing, undefined, 2);
      await v2.runner.handle(payload('click', { tab: 't1', ref: 'e1', generation: 1 }));
      expect(v2.results[0]).toMatchObject({ ok: false, error: { code, details: { next_step } } });
      const v1 = setup(failing, undefined, 1);
      await v1.runner.handle(payload('click', { tab: 't1', ref: 'e1', generation: 1 }));
      expect((v1.results[0]?.error as Record<string, unknown>).details).toBeUndefined();
    });

    it('says why the person has to step in', async () => {
      const { runner, results } = setup(
        async () => {
          throw new CommandError('human_step_required', undefined, { reason: 'captcha_detected' });
        },
        undefined,
        2,
      );
      await runner.handle(payload('click', { tab: 't1', ref: 'e1', generation: 1 }));
      expect(results[0]).toMatchObject({ error: { code: 'human_step_required', message: 'The person has to finish a step on this page before the agent can continue', details: { reason: 'captcha_detected', next_step: 'ask_person' } } });
    });

    describe('a Gateway that does not know next_step', () => {
      const refusedNextStep = () => new RelayError('INVALID_REQUEST', 'params must be an object with only the documented fields: json: unknown field "next_step"');
      /** A result sender that refuses the first `n` results with `error`, then accepts. */
      function refusing(n: number, error: () => Error) {
        const sent: Array<Record<string, unknown>> = [];
        let refused = 0;
        const deps: RunnerDeps = {
          ack: async () => ({}),
          result: async (params) => {
            sent.push(structuredClone(params) as Record<string, unknown>);
            if (refused < n) {
              refused += 1;
              throw error();
            }
            return {};
          },
          execute: async () => {
            throw new CommandError('element_obscured', undefined, { obscured_by_role: 'dialog' });
          },
          deviceId: () => DEVICE_ID,
          relayContract: () => 2,
          now: () => NOW,
        };
        return { runner: new CommandRunner(deps), sent };
      }

      it('sends the result once more without next_step after INVALID_REQUEST, keeping the other details', async () => {
        const { runner, sent } = refusing(1, refusedNextStep);
        const raw = payload('click', { tab: 't1', ref: 'e1', generation: 1 });
        await runner.handle(raw);
        expect(sent).toHaveLength(2);
        expect((sent[0]?.error as { details: unknown }).details).toEqual({ obscured_by_role: 'dialog', next_step: 'dismiss_overlay' });
        expect(sent[1]).toEqual({ command_id: raw.command_id, ok: false, error: { code: 'element_obscured', message: expect.any(String), details: { obscured_by_role: 'dialog' } } });
      });

      it.each([
        ['stale_ref', 'snapshot'],
        ['element_not_found', 'snapshot'],
        ['outcome_unknown', 'snapshot'],
        ['element_not_visible', 'scroll_into_view'],
        ['element_disabled', 'wait_and_retry'],
        ['sensitive_field', 'ask_person'],
      ] as const)('drops details entirely when next_step was all it carried (%s)', async (code, _nextStep) => {
        const sent: Array<Record<string, unknown>> = [];
        const runner = new CommandRunner({
          ack: async () => ({}),
          result: async (params) => {
            sent.push(structuredClone(params) as Record<string, unknown>);
            if (sent.length === 1) throw refusedNextStep();
            return {};
          },
          execute: async () => {
            throw new CommandError(code);
          },
          deviceId: () => DEVICE_ID,
          relayContract: () => 2,
          now: () => NOW,
        });
        await runner.handle(payload('click', { tab: 't1', ref: 'e1', generation: 1 }));
        expect(sent).toHaveLength(2);
        expect(sent[1]?.error).toEqual({ code, message: expect.any(String) });
      });

      it('retries only once and logs a second refusal by code, never with page content', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          const { runner, sent } = refusing(5, refusedNextStep);
          await runner.handle(payload('click', { tab: 't1', ref: 'e1', generation: 1 }));
          expect(sent).toHaveLength(2);
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn.mock.calls[0]?.[1]).toEqual({ code: 'INVALID_REQUEST', error_code: 'element_obscured' });
        } finally {
          warn.mockRestore();
        }
      });

      it('does not retry after another refusal, or when the result had no next_step', async () => {
        const offline = refusing(1, () => new RelayError('device_offline', 'offline'));
        await offline.runner.handle(payload('click', { tab: 't1', ref: 'e1', generation: 1 }));
        expect(offline.sent).toHaveLength(1);

        const sent: Array<Record<string, unknown>> = [];
        const plain = new CommandRunner({
          ack: async () => ({}),
          result: async (params) => {
            sent.push(params as Record<string, unknown>);
            throw new RelayError('INVALID_REQUEST', 'refused');
          },
          execute: async () => {
            throw new CommandError('origin_not_granted');
          },
          deviceId: () => DEVICE_ID,
          relayContract: () => 2,
          now: () => NOW,
        });
        await plain.handle(payload('snapshot', { tab: 't1' }));
        expect(sent).toHaveLength(1);
      });
    });

    it('adds no details to an error that has no hint', async () => {
      const { runner, results } = setup(
        async () => {
          throw new CommandError('origin_not_granted');
        },
        undefined,
        2,
      );
      await runner.handle(payload('snapshot', { tab: 't1' }));
      expect(results[0]?.error).toEqual({ code: 'origin_not_granted', message: 'origin_not_granted' });
    });
  });

  it('turns an unexpected error into internal and never leaks its message', async () => {
    const { runner, results } = setup(async () => {
      throw new Error('secret page text');
    });
    await runner.handle(payload('snapshot', { tab: 't1' }));
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'internal' } });
    expect(JSON.stringify(results[0])).not.toContain('secret page text');
  });

  it('refuses a result that does not match the contract', async () => {
    const { runner, results } = setup(async () => ({ tab: 't1', html: '<p>' }));
    await runner.handle(payload('scroll', { tab: 't1', direction: 'down' }));
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'internal' } });
  });

  it('reports an unreportable result after an interaction as outcome_unknown, after a read as internal', async () => {
    const longUrl = `https://shop.example.test/?q=${'a'.repeat(5000)}`;
    const { runner, results } = setup(async () => ({ tab: 't1', url: longUrl, title: 'Shop' }));
    await runner.handle(payload('click', { tab: 't1', ref: 'e3', generation: 2 }));
    await runner.handle(payload('snapshot', { tab: 't1' }));
    expect(results.map((r) => (r.error as { code: string }).code)).toEqual(['outcome_unknown', 'internal']);
  });

  it('cancels a running command before any side effect as cancelled', async () => {
    const { runner, results, log } = setup((_command, signal) => untilAborted(signal));
    const raw = payload('wait', { tab: 't1', ms: 5_000 });
    const done = runner.handle(raw);
    await flush();
    expect(runner.cancel(raw.command_id as string)).toBe(true);
    await done;
    expect(log[0]).toBe(`ack:${raw.command_id}`);
    expect(results).toEqual([{ command_id: raw.command_id, ok: false, error: { code: 'cancelled', message: expect.any(String) } }]);
  });

  it('reports outcome_unknown when stopped after a side effect may have happened', async () => {
    const { runner, results } = setup((_command, signal, context) => {
      context.sideEffect = true;
      return untilAborted(signal);
    });
    const done = runner.handle(payload('click', { tab: 't1', ref: 'e1', generation: 1 }));
    await flush();
    runner.cancelAll();
    await done;
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'outcome_unknown' } });
  });

  it('aborts at the deadline', async () => {
    vi.useFakeTimers();
    try {
      const { runner, results } = setup((_command, signal) => untilAborted(signal));
      const done = runner.handle(payload('wait', { tab: 't1', text: 'Done' }, { deadline: new Date(NOW + 2_000).toISOString() }));
      await flush();
      vi.advanceTimersByTime(2_000);
      await done;
      expect(results[0]).toMatchObject({ ok: false, error: { code: 'timeout' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps a far-off deadline at the local limit', async () => {
    vi.useFakeTimers();
    try {
      const { runner, results } = setup((_command, signal) => untilAborted(signal));
      const done = runner.handle(payload('wait', { tab: 't1', text: 'Done' }, { deadline: new Date(NOW + 365 * 86_400_000).toISOString() }));
      await flush();
      vi.advanceTimersByTime(MAX_COMMAND_MS - 1);
      await flush();
      expect(results).toEqual([]);
      vi.advanceTimersByTime(1);
      await done;
      expect(results[0]).toMatchObject({ ok: false, error: { code: 'timeout' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels only the commands that match', async () => {
    const { runner, results } = setup((_command, signal) => untilAborted(signal));
    const a = payload('wait', { tab: 't1', ms: 5_000 });
    const b = payload('wait', { tab: 't2', ms: 5_000 });
    const runs = [runner.handle(a), runner.handle(b)];
    await flush();
    expect(runner.cancelWhere((command) => 'tab' in command.params && command.params.tab === 't1', 'tab_closed')).toBe(1);
    await runs[0];
    expect(results).toEqual([{ command_id: a.command_id, ok: false, error: { code: 'tab_closed', message: expect.any(String) } }]);
    runner.cancelAll();
    await runs[1];
  });

  it('answers busy beyond the in-flight limit', async () => {
    const { runner, results } = setup((_command, signal) => untilAborted(signal));
    const runs = Array.from({ length: MAX_IN_FLIGHT }, (_, i) => runner.handle(payload('wait', { tab: `t${i + 1}`, ms: 5_000 })));
    await flush();
    await runner.handle(payload('tabs', {}));
    expect(results[0]).toMatchObject({ ok: false, error: { code: 'busy' } });
    runner.cancelAll();
    await Promise.all(runs);
  });

  describe('waits for the Gateway to answer the ack', () => {
    it('starts work only after the ack resolved, and runs it exactly once', async () => {
      const gate = pendingAck();
      const execute = vi.fn(async () => ({ tab: 't1' }));
      const { runner, log, results } = setup(execute, gate.ack);
      const raw = payload('scroll', { tab: 't1', direction: 'down' });
      const done = runner.handle(raw);
      await flush();
      expect(log).toEqual([`ack:${raw.command_id}`]);
      expect(execute).not.toHaveBeenCalled();
      gate.resolve();
      await done;
      expect(execute).toHaveBeenCalledTimes(1);
      expect(results).toEqual([{ command_id: raw.command_id, ok: true, result: { tab: 't1' } }]);
    });

    function rejectingRunner(error: Error) {
      const execute = vi.fn(async () => ({ tab: 't1' }));
      const onFinished = vi.fn();
      const log: string[] = [];
      const results: Array<Record<string, unknown>> = [];
      const runner = new CommandRunner({
        ack: async () => {
          log.push('ack');
          throw error;
        },
        result: async (params) => {
          log.push('result');
          results.push(params as Record<string, unknown>);
        },
        execute,
        deviceId: () => DEVICE_ID,
        onFinished,
        now: () => NOW,
      });
      return { runner, execute, onFinished, log, results };
    }

    it('never runs a command the Gateway no longer knows (NOT_FOUND) and sends no result', async () => {
      const t = rejectingRunner(new RelayError('NOT_FOUND', 'unknown command'));
      await t.runner.handle(payload('click', { tab: 't1', ref: 'e1', generation: 1 }));
      expect(t.execute).not.toHaveBeenCalled();
      expect(t.onFinished).not.toHaveBeenCalled();
      expect(t.log).toEqual(['ack']);
      expect(t.runner.size).toBe(0);
    });

    it.each([new RelayError('timeout', 'browser.command.ack timed out'), new RelayError('device_offline', 'Connection closed'), new Error('unexpected')])(
      'never runs a command whose ack failed otherwise (%s) and reports it as cancelled',
      async (error) => {
        const t = rejectingRunner(error);
        const raw = payload('click', { tab: 't1', ref: 'e1', generation: 1 });
        await t.runner.handle(raw);
        expect(t.execute).not.toHaveBeenCalled();
        expect(t.onFinished).not.toHaveBeenCalled();
        expect(t.log).toEqual(['ack', 'result']);
        expect(t.results).toEqual([{ command_id: raw.command_id, ok: false, error: { code: 'cancelled', message: expect.any(String) } }]);
        expect(t.runner.size).toBe(0);
      },
    );

    it('ignores a failed result after a failed ack', async () => {
      const execute = vi.fn(async () => ({ tab: 't1' }));
      const runner = new CommandRunner({
        ack: () => Promise.reject(new RelayError('device_offline', 'Connection closed')),
        result: () => Promise.reject(new RelayError('device_offline', 'Not connected')),
        execute,
        deviceId: () => DEVICE_ID,
        now: () => NOW,
      });
      await expect(runner.handle(payload('click', { tab: 't1', ref: 'e1', generation: 1 }))).resolves.toBeUndefined();
      expect(execute).not.toHaveBeenCalled();
    });

    it('never runs a command cancelled in the same tick its ack resolved', async () => {
      const gate = pendingAck();
      const execute = vi.fn(async () => ({ tab: 't1' }));
      const { runner, results } = setup(execute, gate.ack);
      const raw = payload('click', { tab: 't1', ref: 'e1', generation: 1 });
      const done = runner.handle(raw);
      await flush();
      gate.resolve();
      expect(runner.cancel(raw.command_id as string)).toBe(true);
      await done;
      expect(execute).not.toHaveBeenCalled();
      expect(results).toEqual([{ command_id: raw.command_id, ok: false, error: { code: 'cancelled', message: expect.any(String) } }]);
    });

    it('never runs a command cancelled while its ack is pending, even if the ack then resolves', async () => {
      const gate = pendingAck();
      const execute = vi.fn(async () => ({ tab: 't1' }));
      const { runner, results } = setup(execute, gate.ack);
      const raw = payload('click', { tab: 't1', ref: 'e1', generation: 1 });
      const done = runner.handle(raw);
      await flush();
      expect(runner.cancel(raw.command_id as string)).toBe(true);
      await done;
      gate.resolve();
      await flush();
      expect(execute).not.toHaveBeenCalled();
      expect(results).toEqual([{ command_id: raw.command_id, ok: false, error: { code: 'cancelled', message: expect.any(String) } }]);
      expect(runner.size).toBe(0);
    });

    it('never runs a command revoked while its ack is pending and reports the local reason', async () => {
      const gate = pendingAck();
      const execute = vi.fn(async () => ({ tab: 't1' }));
      const { runner, results } = setup(execute, gate.ack);
      const raw = payload('click', { tab: 't1', ref: 'e1', generation: 1 });
      const done = runner.handle(raw);
      await flush();
      expect(runner.cancelAll('grant_revoked')).toBe(1);
      await done;
      expect(execute).not.toHaveBeenCalled();
      expect(results[0]).toMatchObject({ ok: false, error: { code: 'grant_revoked' } });
    });

    it('never runs a command whose deadline passes while its ack is pending', async () => {
      vi.useFakeTimers();
      try {
        const gate = pendingAck();
        const execute = vi.fn(async () => ({ tab: 't1' }));
        const { runner, results } = setup(execute, gate.ack);
        const done = runner.handle(payload('click', { tab: 't1', ref: 'e1', generation: 1 }, { deadline: new Date(NOW + 2_000).toISOString() }));
        await flush();
        vi.advanceTimersByTime(2_000);
        await done;
        gate.resolve();
        await flush();
        expect(execute).not.toHaveBeenCalled();
        expect(results[0]).toMatchObject({ ok: false, error: { code: 'timeout' } });
      } finally {
        vi.useRealTimers();
      }
    });

    it('ignores a duplicate command event while the first ack is pending', async () => {
      const gate = pendingAck();
      const execute = vi.fn(async () => ({ tab: 't1' }));
      const { runner, log, results } = setup(execute, gate.ack);
      const raw = payload('click', { tab: 't1', ref: 'e1', generation: 1 });
      const first = runner.handle(raw);
      await flush();
      await runner.handle(raw);
      gate.resolve();
      await first;
      expect(log.filter((l) => l.startsWith('ack'))).toHaveLength(1);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(results).toHaveLength(1);
    });
  });
});
