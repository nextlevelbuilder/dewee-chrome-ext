import { cloudBaseUrl, DeweeClient, gatewayBaseUrl, type AuthAdapter } from '../../../src/api/dewee-client';
import { DeweeApiError } from '../../../src/api/errors';
import type { QuickRunEvent, QuickRunRequest } from '../../../src/protocol/quick-run';
import { requestFixture, STREAM_NAMES, streamEvents, streamText } from '../protocol/quick-run-fixtures';

const BASE = gatewayBaseUrl('https://gw.example.test');
const generate = requestFixture('quick-generate') as QuickRunRequest;

const auth = (overrides: Partial<AuthAdapter> = {}): AuthAdapter => ({ authorization: vi.fn(async () => 'Bearer test-api-key'), ...overrides });
const client = (fetch: typeof globalThis.fetch, options: { auth?: AuthAdapter; streamIdleMs?: number; baseUrl?: string } = {}) =>
  new DeweeClient({ baseUrl: options.baseUrl ?? BASE, auth: options.auth ?? auth(), fetch, streamIdleMs: options.streamIdleMs });

const streamResponse = (text: string) => new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
const jsonResponse = (body: unknown, status: number, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

/** A body that stays open after `text` and errors when the request is aborted, as a real fetch body does. */
function openBody(signal: AbortSignal | null | undefined, text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  });
}

async function collect(stream: AsyncGenerator<QuickRunEvent>): Promise<QuickRunEvent[]> {
  const events: QuickRunEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('quickRun', () => {
  it('posts the body to quick/run of the workspace, with the credential in the header and nothing cached or carried', async () => {
    const fetch = vi.fn(async () => streamResponse(streamText('generate')));
    await collect(client(fetch).quickRun('ws 1', generate));
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://gw.example.test/v1/extension/workspaces/ws%201/quick/run');
    expect(init).toMatchObject({ method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error' });
    expect(init.headers).toEqual({ Accept: 'text/event-stream', Authorization: 'Bearer test-api-key', 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body as string)).toEqual(generate);
    expect(url).not.toContain('test-api-key');
  });

  it('uses the same route under the Cloud base', async () => {
    const fetch = vi.fn(async () => streamResponse(streamText('memorize')));
    await collect(client(fetch, { baseUrl: cloudBaseUrl('https://app.dewee.test') }).quickRun('ws_1', requestFixture('memorize') as QuickRunRequest));
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe('https://app.dewee.test/api/extension/v1/workspaces/ws_1/quick/run');
  });

  it.each(STREAM_NAMES)('yields the frames of the golden %s stream, split across reads however the network cuts them', async (name) => {
    const text = streamText(name);
    const bytes = new TextEncoder().encode(text);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        // 7 bytes at a time: frames, lines and multi-byte characters all straddle chunks.
        for (let at = 0; at < bytes.length; at += 7) controller.enqueue(bytes.slice(at, at + 7));
        controller.close();
      },
    });
    const fetch = vi.fn(async () => new Response(body, { status: 200 }));
    expect(await collect(client(fetch).quickRun('ws_1', generate))).toEqual(streamEvents(name));
  });

  it('drops frames outside the contract and keeps the rest of the run', async () => {
    const text = [
      'event: quick.started\ndata: {"mode":"quick_generate","request_id":"r"}\n\n',
      'event: quick.guard\ndata: {"status":"unheard-of","confirmation_required":false}\n\n',
      'event: thinking.delta\ndata: {"delta":"hidden"}\n\n',
      'event: message.delta\ndata: {not json\n\n',
      ': keep-alive\n\n',
      'event: message.delta\ndata: {"delta":"ok"}\n\n',
      'event: message.completed\ndata: {"message":{"content":"ok"}}\n\n',
    ].join('');
    const fetch = vi.fn(async () => streamResponse(text));
    expect((await collect(client(fetch).quickRun('ws_1', generate))).map((event) => event.type)).toEqual(['quick.started', 'message.delta', 'message.completed']);
  });

  it('reads that the server cut the answer at its output budget', async () => {
    const cut = 'event: message.completed\ndata: {"message":{"content":"Lưu ý: Đây là"},"truncated":true}\n\n';
    const whole = 'event: message.completed\ndata: {"message":{"content":"ok"},"truncated":"yes"}\n\n';
    expect((await collect(client(vi.fn(async () => streamResponse(cut))).quickRun('ws_1', generate))).at(-1)).toEqual({ type: 'message.completed', text: 'Lưu ý: Đây là', truncated: true });
    expect((await collect(client(vi.fn(async () => streamResponse(whole))).quickRun('ws_1', generate))).at(-1)).toEqual({ type: 'message.completed', text: 'ok' });
  });

  it('ends at the terminal frame even when the server keeps the connection open, and releases it', async () => {
    let signal: AbortSignal | null | undefined;
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal;
      return new Response(openBody(signal, `${streamText('memorize')}event: message.delta\ndata: {"delta":"late"}\n\n`), { status: 200 });
    });
    const events = await collect(client(fetch, { streamIdleMs: 5_000 }).quickRun('ws_1', generate));
    expect(events.at(-1)?.type).toBe('quick.memorized');
    expect(signal?.aborted).toBe(true);
  });

  it('ends without a terminal frame when the server closes early: the caller decides what that means', async () => {
    const fetch = vi.fn(async () => streamResponse('event: quick.started\ndata: {"mode":"decision"}\n\n'));
    expect(await collect(client(fetch).quickRun('ws_1', generate))).toEqual([{ type: 'quick.started', mode: 'decision' }]);
  });

  it('reports a server without quick actions as quick_run_unavailable: a bare 404 and an enveloped one alike', async () => {
    const bare = vi.fn(async () => new Response('404 page not found\n', { status: 404, headers: { 'Content-Type': 'text/plain' } }));
    await expect(collect(client(bare).quickRun('ws_1', generate))).rejects.toMatchObject({ status: 404, code: 'quick_run_unavailable', afterResponse: false });
    const enveloped = vi.fn(async () => jsonResponse({ error: { code: 'not_found', message: 'Not found, or you do not have access.' } }, 404));
    await expect(collect(client(enveloped).quickRun('ws_1', generate))).rejects.toMatchObject({ status: 404, code: 'quick_run_unavailable' });
    expect(bare).toHaveBeenCalledTimes(1);
  });

  it('surfaces a refusal with its code and never sends the action again', async () => {
    const cases: Array<[number, string, Record<string, string>, Record<string, unknown>]> = [
      [403, 'forbidden', {}, { status: 403, code: 'forbidden', kind: 'forbidden' }],
      [429, 'rate_limited', { 'Retry-After': '12' }, { status: 429, code: 'rate_limited', retryAfterSeconds: 12 }],
      [400, 'invalid_request', {}, { status: 400, code: 'invalid_request' }],
      [503, 'runtime_unavailable', {}, { status: 503, code: 'runtime_unavailable' }],
    ];
    for (const [status, code, headers, expected] of cases) {
      const fetch = vi.fn(async () => jsonResponse({ error: { code, message: code } }, status, headers));
      await expect(collect(client(fetch).quickRun('ws_1', generate))).rejects.toMatchObject(expected);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it('renews an expired credential once and sends the action again with the new one', async () => {
    let token = 'Bearer old';
    const adapter = auth({
      authorization: vi.fn(async () => token),
      renew: vi.fn(async () => {
        token = 'Bearer new';
        return true;
      }),
    });
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      (init?.headers as Record<string, string>).Authorization === 'Bearer new' ? streamResponse(streamText('generate')) : jsonResponse({ error: { code: 'unauthenticated', message: 'expired' } }, 401),
    );
    expect((await collect(client(fetch, { auth: adapter }).quickRun('ws_1', generate))).at(-1)).toEqual({ type: 'message.completed', text: 'Xin chào' });
    expect(adapter.renew).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);

    const refused = vi.fn(async () => jsonResponse({ error: { code: 'unauthenticated', message: 'expired' } }, 401));
    await expect(collect(client(refused, { auth: auth({ renew: vi.fn(async () => true) }) }).quickRun('ws_1', generate))).rejects.toMatchObject({ status: 401 });
    expect(refused).toHaveBeenCalledTimes(2);
  });

  it('aborts the request when the caller stops, so the server can cancel the action', async () => {
    let signal: AbortSignal | null | undefined;
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal;
      return new Response(openBody(signal, 'event: quick.started\ndata: {"mode":"quick_generate"}\n\nevent: message.delta\ndata: {"delta":"Xin"}\n\n'), { status: 200 });
    });
    const caller = new AbortController();
    const received: QuickRunEvent[] = [];
    await expect(
      (async () => {
        for await (const event of client(fetch, { streamIdleMs: 5_000 }).quickRun('ws_1', generate, caller.signal)) {
          received.push(event);
          if (event.type === 'message.delta') caller.abort();
        }
      })(),
    ).rejects.toBeDefined();
    expect(received.map((event) => event.type)).toEqual(['quick.started', 'message.delta']);
    expect(signal?.aborted).toBe(true);
  });

  it('gives up on a stream that goes silent, marked as accepted so it is not sent again', async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => new Response(openBody(init?.signal, 'event: quick.started\ndata: {"mode":"quick_generate"}\n\n'), { status: 200 }));
    const error = await collect(client(fetch, { streamIdleMs: 20 }).quickRun('ws_1', generate)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeweeApiError);
    expect(error).toMatchObject({ code: 'stream_stalled', afterResponse: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports an unreachable server as a network error', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(collect(client(fetch).quickRun('ws_1', generate))).rejects.toMatchObject({ status: 0, code: 'network_error', afterResponse: false });
  });
});
