import { act, renderHook } from '@testing-library/react';
import { DeweeClient } from '../../../src/api/dewee-client';
import type { DeweeApiError } from '../../../src/api/errors';
import { useChat, type ChatContext } from '../../../src/chat/use-chat';
import { tokenBucketGateway, type BucketOptions } from '../../unit/api/token-bucket-gateway';

const BASE = 'https://gw.example.test/v1/extension';
const SESSION = 'agent:super-agent:app:direct:u_1-1a2b3c4d';
const WORKSPACE = 'ws_1';

const LOG = [
  { id: 'm0', role: 'user', content: 'Hello' },
  { id: 'm1', role: 'assistant', content: 'Hi there' },
];

/** The real client over a Gateway that limits reads; `run.running` is the server-side run. */
function panel(options: BucketOptions) {
  const run = { running: false, reply: undefined as string | undefined };
  const bucket = tokenBucketGateway(options, (path) => {
    if (path.endsWith('/status')) return { running: run.running, run_id: run.running ? 'r1' : null };
    if (path.endsWith('/actions')) return { actions: [] };
    const messages = run.reply ? [...LOG, { id: 'm2', role: 'assistant', content: run.reply }] : LOG;
    return { session_key: SESSION, cursor: '0', next_cursor: String(messages.length), reset: false, messages };
  });
  // The real history probe asks for a cursor past the end; this fake answers every history read
  // with the whole log and no `reset`, which the reader takes as a server without a length.
  const client = new DeweeClient({ baseUrl: BASE, auth: { authorization: async () => 'Bearer test-api-key' }, fetch: bucket.fetch });
  const ctx: ChatContext = { client, profileId: 'p_1', workspaceId: WORKSPACE, agentKey: 'super-agent', sessionKey: SESSION };
  const hooks = { onSessionKey: vi.fn<(key: string) => void>(), onAuthError: vi.fn<(error: DeweeApiError) => void>() };
  return { ...bucket, run, hooks, open: () => renderHook(() => useChat(ctx, hooks)) };
}

async function advance(ms: number, step = 500) {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(step);
    });
  }
}

describe('useChat reopen under the Gateway read limit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads the conversation when the open burst is refused, instead of a load failure', async () => {
    const gateway = panel({ burst: 20, refillMs: 500, retryAfterSeconds: 1, tokens: 0 });
    const { result } = gateway.open();

    await advance(8_000);

    expect(result.current.state.loadError).toBeUndefined();
    expect(result.current.state.phase).toBe('idle');
    expect(result.current.state.messages.map((m) => m.content)).toEqual(['Hello', 'Hi there']);
    expect(gateway.calls.some((c) => c.refused && c.path.endsWith('/chat/history'))).toBe(true);
  });

  it('still follows a running reply when its status read was refused on open', async () => {
    const gateway = panel({ burst: 20, refillMs: 500, retryAfterSeconds: 1, tokens: 0 });
    gateway.run.running = true;
    const { result } = gateway.open();

    await advance(8_000);
    // A refused status read must not be taken for "no run": the panel is following the reply.
    expect(gateway.calls.some((c) => c.refused && c.path.endsWith('/status'))).toBe(true);
    expect(result.current.state.phase).toBe('reconciling');
    expect(result.current.state.loadError).toBeUndefined();

    gateway.run.running = false;
    gateway.run.reply = 'Done';
    await advance(6_000);

    expect(result.current.state.phase).toBe('idle');
    expect(result.current.state.messages.map((m) => m.content)).toEqual(['Hello', 'Hi there', 'Done']);
    expect(gateway.calls.every((c) => !c.path.endsWith('/chat/stream'))).toBe(true);
  });

  it('keeps following a run when a status poll is refused past the retries, and never ends it early', async () => {
    const gateway = panel({ burst: 20, refillMs: 500, retryAfterSeconds: 1 });
    gateway.run.running = true;
    const { result } = gateway.open();
    await advance(1_000);
    expect(result.current.state.phase).toBe('reconciling');

    // Another panel on the same key keeps the bucket empty for a while: every poll is refused.
    const historyReads = () => gateway.calls.filter((c) => c.path.endsWith('/chat/history')).length;
    const before = historyReads();
    gateway.drain(8_000);
    await advance(8_000);
    expect(gateway.calls.filter((c) => c.refused && c.path.endsWith('/status')).length).toBeGreaterThanOrEqual(3);
    expect(result.current.state.phase).toBe('reconciling');
    expect(historyReads()).toBe(before);

    gateway.run.running = false;
    gateway.run.reply = 'Done';
    await advance(10_000);

    expect(result.current.state.phase).toBe('idle');
    expect(result.current.state.loadError).toBeUndefined();
    expect(result.current.state.messages.at(-1)?.content).toBe('Done');
  });

  it('shows the load failure when the limit outlasts the retries', async () => {
    const gateway = panel({ burst: 1, refillMs: 600_000, retryAfterSeconds: 2, tokens: 0 });
    const { result } = gateway.open();

    await advance(12_000);

    expect(result.current.state.loadError).toBe('rate_limited');
    expect(result.current.state.phase).toBe('idle');
  });
});
