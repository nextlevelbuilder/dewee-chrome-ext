import { startQuickRun, type QuickPortLike } from '@/ask/quick-run-client';
import { QUICK_PORT, parseQuickPortRequest, type QuickPortEvent } from '@/protocol/quick-port';

function fakePort() {
  const messages: Array<(message: unknown) => void> = [];
  const disconnects: Array<() => void> = [];
  const sent: unknown[] = [];
  const disconnect = vi.fn<() => void>();
  const port: QuickPortLike & { disconnect: typeof disconnect } = {
    postMessage: (message) => void sent.push(message),
    disconnect,
    onMessage: { addListener: (listener) => void messages.push(listener) },
    onDisconnect: { addListener: (listener) => void disconnects.push(listener) },
  };
  return { port, sent, receive: (message: unknown) => messages.forEach((listener) => listener(message)), drop: () => disconnects.forEach((listener) => listener()) };
}

const request = { actionId: 'preset.translate', params: { lang: 'Vietnamese' }, context: { selection: 'Hello' } };

describe('startQuickRun', () => {
  afterEach(() => vi.useRealTimers());

  function start() {
    const wire = fakePort();
    const names: string[] = [];
    const events: QuickPortEvent[] = [];
    const run = startQuickRun(
      (name) => {
        names.push(name);
        return wire.port;
      },
      request,
      (event) => events.push(event),
    );
    return { ...wire, names, events, run };
  }

  it('opens the quick-action port and sends one request that fits the contract', () => {
    const { names, sent, run } = start();
    expect(names).toEqual([QUICK_PORT]);
    expect(sent).toEqual([{ type: 'run', runId: run.runId, ...request }]);
    expect(parseQuickPortRequest(sent[0])).not.toBeNull();
  });

  it('gives each run its own id', () => {
    expect(start().run.runId).not.toBe(start().run.runId);
  });

  it('passes on the events of its own run and ends on the last one', () => {
    const { receive, events, run, port } = start();
    const { runId } = run;
    receive({ type: 'quick.started', runId, mode: 'quick_generate', transport: 'chat_stream' });
    receive({ type: 'message.delta', runId, delta: 'Xin ' });
    receive({ type: 'message.completed', runId, text: 'Xin chào' });
    receive({ type: 'message.delta', runId, delta: 'late' });
    expect(events.map((event) => event.type)).toEqual(['quick.started', 'message.delta', 'message.completed']);
    expect(port.disconnect).toHaveBeenCalledTimes(1);
  });

  it('drops events of another run and anything outside the contract', () => {
    const { receive, events, run } = start();
    receive({ type: 'message.delta', runId: 'someone-else', delta: 'x' });
    receive({ type: 'message.delta', runId: run.runId, delta: 'x', html: '<b>x</b>' });
    receive({ type: 'quick.token', runId: run.runId, token: 'secret' });
    receive('message.completed');
    receive(null);
    expect(events).toEqual([]);
  });

  it('reports a failure when the worker goes away before the run ends', () => {
    const { drop, events, run } = start();
    drop();
    drop();
    expect(events).toEqual([{ type: 'quick.error', runId: run.runId, code: 'run_failed' }]);
  });

  it('asks the worker to stop and waits for its answer', () => {
    const { sent, receive, events, run } = start();
    run.stop();
    expect(sent.at(-1)).toEqual({ type: 'stop', runId: run.runId });
    expect(events).toEqual([]);
    receive({ type: 'quick.stopped', runId: run.runId });
    expect(events).toEqual([{ type: 'quick.stopped', runId: run.runId }]);
    run.stop();
    expect(sent.filter((message) => (message as { type: string }).type === 'stop')).toHaveLength(1);
  });

  it('ends a stop the worker never confirms', () => {
    vi.useFakeTimers();
    const { events, run, port } = start();
    run.stop();
    run.stop();
    vi.advanceTimersByTime(2999);
    expect(events).toEqual([]);
    vi.advanceTimersByTime(2);
    expect(events).toEqual([{ type: 'quick.stopped', runId: run.runId }]);
    expect(port.disconnect).toHaveBeenCalledTimes(1);
  });

  it('disposes without another event and closes the port, so the worker aborts', () => {
    const { receive, events, run, port } = start();
    run.dispose();
    run.dispose();
    receive({ type: 'message.completed', runId: run.runId, text: 'late' });
    expect(events).toEqual([]);
    expect(port.disconnect).toHaveBeenCalledTimes(1);
  });

  it('fails quietly when the extension was reloaded under the page', async () => {
    const events: QuickPortEvent[] = [];
    const run = startQuickRun(
      () => {
        throw new Error('Extension context invalidated.');
      },
      request,
      (event) => events.push(event),
    );
    expect(events).toEqual([]);
    await Promise.resolve();
    expect(events).toEqual([{ type: 'quick.error', runId: run.runId, code: 'run_failed' }]);
    expect(() => run.stop()).not.toThrow();
  });
});
