import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DeweeClient, type AuthAdapter } from '@/api/dewee-client';
import { errorFromResponse } from '@/api/errors';
import { pageContextSchema, type PageContextEnvelope } from '@/protocol/page-context';

const BASE = 'https://gw.example.test/v1/extension';
const contract = JSON.parse(readFileSync(join(__dirname, '../../contract-fixtures/page-context-v1/contract.json'), 'utf8')) as { example: unknown; reasons: string[] };
const envelope: PageContextEnvelope = pageContextSchema.parse(contract.example);

const auth: AuthAdapter = { authorization: async () => 'Bearer test-api-key' };
const client = (fetch: typeof globalThis.fetch) => new DeweeClient({ baseUrl: `${BASE}/`, auth, fetch });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const done = () =>
  new Response(`event: message.completed\ndata: ${JSON.stringify({ message: { role: 'assistant', content: 'ok', created_at: '2026-11-08T07:00:01Z' } })}\n\n`, { status: 200 });

async function drain(stream: AsyncIterable<unknown>) {
  for await (const _event of stream) void _event;
}

describe('page context on the Extension API (proposed contract)', () => {
  it('carries the envelope as `page_context` in the chat/stream body, and nowhere else', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => done());
    await drain(client(fetch).streamChat('ws_1', { agent_key: 'super-agent', message: 'What does this cost?', page_context: envelope }));
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`${BASE}/workspaces/ws_1/chat/stream`);
    expect(JSON.parse(String(init?.body))).toEqual({ agent_key: 'super-agent', message: 'What does this cost?', page_context: contract.example });
    // The page never rides in the address or a header.
    expect(String(url)).not.toContain('shop.example');
    expect(JSON.stringify([...new Headers(init?.headers).entries()])).not.toContain('shop.example');
  });

  it('sends today\'s exact four-key body when no page is attached', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => done());
    await drain(client(fetch).streamChat('ws_1', { agent_key: 'super-agent', message: 'Hi', session_key: 's1' }));
    const body = JSON.parse(String(fetch.mock.calls[0]![1]?.body)) as Record<string, unknown>;
    expect(body).toEqual({ agent_key: 'super-agent', message: 'Hi', session_key: 's1' });
    expect(body).not.toHaveProperty('page_context');
  });

  it('reads the versions a workspace lists on the agents response', async () => {
    const agents = [{ key: 'super-agent', name: 'Super Agent', status: 'active', is_super: true }];
    const listed = await client(vi.fn<typeof globalThis.fetch>(async () => json({ agents, page_context_versions: [1] }))).agents('ws_1');
    expect(listed.page_context_versions).toEqual([1]);
  });

  it('reads an agents response from a server that knows nothing about page context', async () => {
    const agents = [{ key: 'super-agent', name: 'Super Agent', status: 'active', is_super: true }];
    const legacy = await client(vi.fn<typeof globalThis.fetch>(async () => json({ agents }))).agents('ws_1');
    expect(legacy.agents).toHaveLength(1);
    expect(legacy.page_context_versions).toEqual([]);
  });

  it.each(contract.reasons)('surfaces the refusal reason %s as the error code', async (reason) => {
    const body = { error: { code: 'invalid_request', message: 'page context refused', details: { reason } } };
    expect(await errorFromResponse(json(body, 400))).toMatchObject({ status: 400, code: reason });
  });

  it('throws the refusal from the stream request so the turn is not treated as sent', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json({ error: { code: 'invalid_request', details: { reason: 'page_context_unsupported' } } }, 400));
    await expect(drain(client(fetch).streamChat('ws_1', { agent_key: 'a', message: 'Hi', page_context: envelope }))).rejects.toMatchObject({ code: 'page_context_unsupported', status: 400 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
