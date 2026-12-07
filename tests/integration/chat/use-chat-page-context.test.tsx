import { renderHook, waitFor } from '@testing-library/react';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { DeweeClient } from '../../../src/api/dewee-client';
import { DeweeApiError } from '../../../src/api/errors';
import type { ChatMessage } from '../../../src/chat/chat-state';
import { useChat, type ChatContext, type ChatHooks } from '../../../src/chat/use-chat';
import type { ChatEvent } from '../../../src/protocol/chat-events';
import type { PageContextEnvelope } from '../../../src/protocol/page-context';

const SESSION = 'agent:super-agent:app:direct:u_1-1a2b3c4d';
const MARKER = 'page-text-marker-7f3a';

const envelope = (text = `Blue mug costs 12 USD ${MARKER}`): PageContextEnvelope => ({
  version: 1,
  url: 'https://shop.example/products/blue-mug',
  title: 'Blue mug',
  captured_at: '2026-11-08T07:00:00.000Z',
  content: { format: 'markdown', text, truncated: false },
  source: 'browser_active_tab',
  trust_level: 'untrusted',
});

const history = () => ({ session_key: SESSION, cursor: undefined, next_cursor: undefined, reset: false, messages: [] });

function fakeClient(stream: (body: Record<string, unknown>) => AsyncGenerator<ChatEvent>) {
  const methods = {
    streamChat: vi.fn((_workspace: string, body: Record<string, unknown>, _signal?: AbortSignal) => stream(body)),
    history: vi.fn(async () => history()),
    status: vi.fn(async () => ({ running: false, run_id: undefined })),
    actions: vi.fn(async () => []),
    abort: vi.fn(async () => true),
  };
  return { client: methods as unknown as DeweeClient, methods };
}

const context = (client: DeweeClient): ChatContext => ({ client, profileId: 'p_1', workspaceId: 'ws_1', agentKey: 'super-agent', sessionKey: SESSION });

async function open(stream: (body: Record<string, unknown>) => AsyncGenerator<ChatEvent>, extra: Partial<ChatHooks> = {}) {
  const fake = fakeClient(stream);
  const hooks: ChatHooks = { onSessionKey: vi.fn(), onAuthError: vi.fn(), ...extra };
  const view = renderHook(() => useChat(context(fake.client), hooks));
  await waitFor(() => expect(view.result.current.state.phase).toBe('idle'));
  return { ...fake, ...view };
}

async function* completed(): AsyncGenerator<ChatEvent> {
  yield { type: 'chat.started', runId: 'r1', sessionKey: SESSION, agentKey: 'super-agent' };
  yield { type: 'message.completed', content: 'It costs 12 USD.', media: [] };
}

const bodies = (methods: { streamChat: { mock: { calls: unknown[][] } } }) => methods.streamChat.mock.calls.map((call) => call[1] as Record<string, unknown>);
const failedMessage = (messages: ChatMessage[]) => messages.find((m) => m.error);

describe('useChat with a page attached', () => {
  it('sends the envelope frozen at Send with that one message, once', async () => {
    const { result, methods } = await open(completed);
    const frozen = envelope();

    void result.current.send('What does it cost?', frozen);

    await waitFor(() => expect(methods.streamChat).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    expect(methods.streamChat).toHaveBeenCalledTimes(1);
    expect(bodies(methods)[0]).toEqual({ agent_key: 'super-agent', message: 'What does it cost?', session_key: SESSION, page_context: frozen });
  });

  it('sends the usual body when nothing is attached', async () => {
    const { result, methods } = await open(completed);
    void result.current.send('Hi');
    await waitFor(() => expect(methods.streamChat).toHaveBeenCalledTimes(1));
    expect(bodies(methods)[0]).toEqual({ agent_key: 'super-agent', message: 'Hi', session_key: SESSION });
  });

  it('shows where the page was from on the sent message, never its text', async () => {
    const { result } = await open(async function* () {
      yield { type: 'chat.started', runId: 'r1', sessionKey: SESSION, agentKey: 'super-agent' };
      await new Promise(() => {});
    });
    void result.current.send('What does it cost?', envelope());
    await waitFor(() => expect(result.current.state.messages.find((m) => m.role === 'user')?.page).toEqual({ host: 'shop.example', title: 'Blue mug' }));
    expect(JSON.stringify(result.current.state.messages)).not.toContain(MARKER);
  });

  it('does not carry the page into the next message', async () => {
    const { result, methods } = await open(completed);
    void result.current.send('First', envelope());
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await waitFor(() => expect(methods.streamChat).toHaveBeenCalledTimes(1));
    void result.current.send('Second');
    await waitFor(() => expect(methods.streamChat).toHaveBeenCalledTimes(2));
    expect(bodies(methods)[1]).not.toHaveProperty('page_context');
  });

  it('never sends a page with a card continuation', async () => {
    const { result, methods } = await open(completed);
    await result.current.continueWith({ session_key: SESSION, agent_key: 'super-agent', setup_action_id: 'act_1' });
    await waitFor(() => expect(methods.streamChat).toHaveBeenCalledTimes(1));
    expect(bodies(methods)[0]).toEqual({ agent_key: 'super-agent', session_key: SESSION, setup_action_id: 'act_1' });
  });

  it('offers a send refused because of the page again without it, and does not resend by itself', async () => {
    let attempt = 0;
    const { result, methods } = await open(async function* () {
      attempt += 1;
      if (attempt === 1) throw new DeweeApiError(400, 'page_context_unsupported', 'page context refused');
      yield* completed();
    }, { mayReattach: () => true });

    void result.current.send('What does it cost?', envelope());
    await waitFor(() => expect(failedMessage(result.current.state.messages)).toBeDefined());
    const failed = failedMessage(result.current.state.messages)!;
    expect(failed).toMatchObject({ error: { code: 'page_context_unsupported' }, retryText: 'What does it cost?' });
    expect(failed.retryPageContext).toBeUndefined();
    expect(result.current.state.phase).toBe('idle');
    // Nothing went out a second time on its own, with or without the page.
    expect(methods.streamChat).toHaveBeenCalledTimes(1);

    await result.current.retry(failed);
    await waitFor(() => expect(methods.streamChat).toHaveBeenCalledTimes(2));
    expect(bodies(methods)[1]).toEqual({ agent_key: 'super-agent', message: 'What does it cost?', session_key: SESSION });
    await waitFor(() => expect(result.current.state.messages.filter((m) => m.role === 'user')).toHaveLength(1));
    expect(result.current.state.messages.find((m) => m.role === 'user')?.page).toBeUndefined();
  });

  it('"Send again" re-sends the same frozen envelope while the person still allows that page', async () => {
    let attempt = 0;
    const mayReattach = vi.fn(() => true);
    const { result, methods } = await open(async function* () {
      attempt += 1;
      if (attempt === 1) throw new DeweeApiError(0, 'background_unavailable', 'Could not get credentials');
      yield* completed();
    }, { mayReattach });
    const frozen = envelope();

    void result.current.send('What does it cost?', frozen);
    await waitFor(() => expect(failedMessage(result.current.state.messages)?.retryText).toBe('What does it cost?'));
    const failed = failedMessage(result.current.state.messages)!;
    expect(failed.retryPageContext).toBe(frozen);

    await result.current.retry(failed);
    await waitFor(() => expect(methods.streamChat).toHaveBeenCalledTimes(2));
    expect(mayReattach).toHaveBeenCalledWith(frozen);
    expect(bodies(methods)[1]).toEqual({ agent_key: 'super-agent', message: 'What does it cost?', session_key: SESSION, page_context: frozen });
  });

  it.each([
    ['the person no longer allows that page', { mayReattach: () => false }],
    ['nobody can say whether the page is still allowed', {}],
  ])('"Send again" goes without the page when %s', async (_name, extra) => {
    let attempt = 0;
    const { result, methods } = await open(async function* () {
      attempt += 1;
      if (attempt === 1) throw new DeweeApiError(0, 'background_unavailable', 'Could not get credentials');
      yield* completed();
    }, extra);

    void result.current.send('What does it cost?', envelope());
    await waitFor(() => expect(failedMessage(result.current.state.messages)?.retryText).toBeDefined());
    await result.current.retry(failedMessage(result.current.state.messages)!);
    await waitFor(() => expect(methods.streamChat).toHaveBeenCalledTimes(2));
    expect(bodies(methods)[1]).not.toHaveProperty('page_context');
  });

  it('drops the frozen page when a turn that may have reached the server is reconciled', async () => {
    const { result, methods } = await open(async function* () {
      yield { type: 'chat.started', runId: 'r1', sessionKey: SESSION, agentKey: 'super-agent' };
      throw new DeweeApiError(0, 'network_error', 'Could not reach the server');
    }, { mayReattach: () => true });

    void result.current.send('What does it cost?', envelope());
    await waitFor(() => expect(result.current.state.phase).toBe('idle'));
    await waitFor(() => expect(methods.status).toHaveBeenCalled());
    expect(methods.streamChat).toHaveBeenCalledTimes(1);
    expect(result.current.state.messages.some((m) => m.retryPageContext)).toBe(false);
  });

  it('keeps the page text out of extension storage', async () => {
    const { result, methods } = await open(async function* () {
      throw new DeweeApiError(0, 'background_unavailable', 'Could not get credentials');
      yield* completed();
    }, { mayReattach: () => true });

    void result.current.send('What does it cost?', envelope());
    await waitFor(() => expect(failedMessage(result.current.state.messages)?.retryPageContext).toBeDefined());
    expect(methods.streamChat).toHaveBeenCalledTimes(1);
    const stored = JSON.stringify([await fakeBrowser.storage.local.get(null), await fakeBrowser.storage.session.get(null), await fakeBrowser.storage.sync.get(null)]);
    expect(stored).not.toContain(MARKER);
    expect(stored).not.toContain('shop.example');
  });
});
