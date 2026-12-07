import { DeweeClient, MAX_READ_RETRY_WAIT_MS } from '../../../src/api/dewee-client';
import { tokenBucketGateway, type BucketOptions } from './token-bucket-gateway';

const BASE = 'https://gw.example.test/v1/extension';
const SESSION = 'agent:super-agent:app:direct:u_1-1a2b3c4d';

const answers = (path: string): unknown => {
  if (path.endsWith('/me')) return { user: { id: 'u_1' }, auth: { mode: 'api_key', scopes: [] } };
  if (path.endsWith('/workspaces')) return { workspaces: [{ id: 'ws_1', name: 'One' }] };
  if (path.endsWith('/agents')) return { agents: [{ key: 'super-agent' }] };
  if (path.endsWith('/sessions')) return { sessions: [], total: 0 };
  if (path.endsWith('/status')) return { running: false };
  if (path.endsWith('/actions')) return { actions: [] };
  if (path.endsWith('/chat/history')) return { session_key: SESSION, messages: [] };
  if (path.endsWith('/chat/abort')) return { aborted: true };
  return {};
};

function gateway(options: BucketOptions) {
  const bucket = tokenBucketGateway(options, answers);
  const client = new DeweeClient({ baseUrl: BASE, auth: { authorization: async () => 'Bearer test-api-key' }, fetch: bucket.fetch });
  return { ...bucket, client };
}

/** The reads one panel open sends together. */
const openPanel = (client: DeweeClient) => [
  client.me(),
  client.workspaces(),
  client.agents('ws_1'),
  client.sessions('ws_1', { agentKey: 'super-agent' }),
  client.history('ws_1', { session_key: SESSION, cursor: '0', limit: 200 }),
  client.status('ws_1', SESSION),
  client.actions('ws_1', { sessionKey: SESSION, status: 'pending' }),
];

const settle = async (pending: Promise<unknown>[], ms: number) => {
  const results = Promise.allSettled(pending);
  await vi.advanceTimersByTimeAsync(ms);
  return results;
};

describe('reads refused by the rate limit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits out a burst the bucket refuses: every read of a panel open succeeds', async () => {
    // The current Gateway at 120 per minute: one token per 500 ms, a 1 s hint, and a bucket that an
    // earlier open has just emptied.
    const { client, calls } = gateway({ burst: 20, refillMs: 500, retryAfterSeconds: 1, tokens: 0 });

    const results = await settle(openPanel(client), MAX_READ_RETRY_WAIT_MS);

    expect(results.map((r) => r.status)).toEqual(Array(7).fill('fulfilled'));
    expect(calls.filter((c) => c.refused)).toHaveLength(7);
    expect(calls.filter((c) => !c.refused)).toHaveLength(7);
  });

  it('sends refused reads again one at a time, each one hint after the previous', async () => {
    const { client, calls } = gateway({ burst: 5, refillMs: 3_000, retryAfterSeconds: 3, tokens: 0 });
    const start = Date.now();

    const results = await settle([client.me(), client.workspaces(), client.agents('ws_1')], MAX_READ_RETRY_WAIT_MS);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    // Retried together they would share the single refilled token and two would be refused again.
    expect(calls.slice(3).map((c) => [c.at - start, c.refused])).toEqual([
      [3_000, false],
      [6_000, false],
      [9_000, false],
    ]);
  });

  it('retries a history read, although it is a POST', async () => {
    const { client, calls } = gateway({ burst: 1, refillMs: 1_000, retryAfterSeconds: 1, tokens: 0 });

    const [result] = await settle([client.history('ws_1', { session_key: SESSION, cursor: '0', limit: 200 })], 2_000);

    expect(result).toMatchObject({ status: 'fulfilled', value: { session_key: SESSION } });
    expect(calls.map((c) => [c.method, c.refused])).toEqual([
      ['POST', true],
      ['POST', false],
    ]);
  });

  it('never sends a refused write again', async () => {
    const { client, fetch } = gateway({ burst: 1, refillMs: 1_000, retryAfterSeconds: 1, tokens: 0 });
    const stream = (async () => {
      for await (const event of client.streamChat('ws_1', { agent_key: 'super-agent', message: 'Hi' })) void event;
    })();

    const results = await settle(
      [client.respond('ws_1', 'act_1', { response: {} }), stream, client.abort('ws_1', { session_key: SESSION }), client.browserEnable('ws_1'), client.browserTicket('ws_1')],
      MAX_READ_RETRY_WAIT_MS,
    );

    for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { status: 429, code: 'rate_limited', retryAfterSeconds: 1 } });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('surfaces a read still refused after two retries, with the wait hint', async () => {
    const { client, fetch, drain } = gateway({ burst: 1, refillMs: 60_000, retryAfterSeconds: 2, tokens: 0 });
    drain();

    const [result] = await settle([client.status('ws_1', SESSION)], MAX_READ_RETRY_WAIT_MS);

    expect(result).toMatchObject({ status: 'rejected', reason: { status: 429, code: 'rate_limited', kind: 'rate_limited', retryAfterSeconds: 2 } });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not wait for a hint longer than the cap: the refusal shows at once', async () => {
    const { client, fetch } = gateway({ burst: 1, refillMs: 60_000, retryAfterSeconds: 60, tokens: 0 });

    const [result] = await settle([client.me()], 0);

    expect(result).toMatchObject({ status: 'rejected', reason: { code: 'rate_limited', retryAfterSeconds: 60 } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses a read whose turn in the queue would come after the cap', async () => {
    const { client, calls } = gateway({ burst: 1, refillMs: 3_000, retryAfterSeconds: 3, tokens: 0 });
    const start = Date.now();

    // Four refused reads at a 3 s hint: turns at 3, 6 and 9 s; the fourth would wait 12 s.
    const results = await settle([client.me(), client.workspaces(), client.agents('ws_1'), client.status('ws_1', SESSION)], MAX_READ_RETRY_WAIT_MS);

    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'rejected']);
    expect(Math.max(...calls.map((c) => c.at - start))).toBeLessThanOrEqual(MAX_READ_RETRY_WAIT_MS);
  });

  it('waits one second when the refusal carries no hint', async () => {
    let refused = false;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      if (refused) return new Response(JSON.stringify({ running: true, run_id: 'r1' }), { status: 200 });
      refused = true;
      return new Response('<html>', { status: 429 });
    });
    const client = new DeweeClient({ baseUrl: BASE, auth: { authorization: async () => 'Bearer test-api-key' }, fetch });

    const pending = client.status('ws_1', SESSION);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).resolves.toEqual({ running: true, run_id: 'r1' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('retries only a 429: another refusal is surfaced at once', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ error: { code: 'forbidden' } }), { status: 403 }));
    const client = new DeweeClient({ baseUrl: BASE, auth: { authorization: async () => 'Bearer test-api-key' }, fetch });

    await expect(client.history('ws_1', { session_key: SESSION })).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
