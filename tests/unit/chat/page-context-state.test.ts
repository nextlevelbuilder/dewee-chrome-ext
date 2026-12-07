import { attachedPage, chatReducer, initialChatState, type ChatState } from '@/chat/chat-state';
import type { PageContextEnvelope } from '@/protocol/page-context';

const envelope: PageContextEnvelope = {
  version: 1,
  url: 'https://shop.example:8443/products/blue-mug?ref=home',
  title: 'Blue mug',
  content: { format: 'markdown', text: 'Price: 12 USD', truncated: false },
};

const sent = (page = attachedPage(envelope)): ChatState => chatReducer(initialChatState('s1'), { type: 'send', text: 'What does it cost?', localId: 'u1', page });

describe('attachedPage', () => {
  it('keeps only where the page was from', () => {
    expect(attachedPage(envelope)).toEqual({ host: 'shop.example:8443', title: 'Blue mug' });
    const { title: _title, ...untitled } = envelope;
    expect(attachedPage(untitled)).toEqual({ host: 'shop.example:8443' });
  });
});

describe('chat state with a page attached', () => {
  it('marks the user message, and only that one', () => {
    const state = sent();
    expect(state.messages.find((m) => m.role === 'user')?.page).toEqual({ host: 'shop.example:8443', title: 'Blue mug' });
    expect(state.messages.find((m) => m.role === 'assistant')?.page).toBeUndefined();
    const plain = chatReducer(initialChatState('s1'), { type: 'send', text: 'Hi', localId: 'u1' });
    expect(plain.messages.find((m) => m.role === 'user')).not.toHaveProperty('page');
  });

  it('keeps the frozen page with a turn that offers "Send again"', () => {
    const state = chatReducer(sent(), { type: 'streamFailed', code: 'provider_overloaded', message: 'x', reconcile: false, retryText: 'What does it cost?', retryPageContext: envelope });
    expect(state.messages.at(-1)).toMatchObject({ retryText: 'What does it cost?', retryPageContext: envelope });
  });

  it('does not keep it when the turn may have reached the server', () => {
    const state = chatReducer(sent(), { type: 'streamFailed', code: 'network_error', message: 'x', reconcile: true, retryText: 'What does it cost?', retryPageContext: envelope });
    expect(state.messages.at(-1)?.retryPageContext).toBeUndefined();
  });

  it('does not keep it without a retry offer', () => {
    const state = chatReducer(sent(), { type: 'streamFailed', code: 'x', message: 'x', reconcile: false, retryPageContext: envelope });
    expect(state.messages.at(-1)?.retryPageContext).toBeUndefined();
  });

  it('drops an old frozen page when a new send starts', () => {
    const failed = chatReducer(sent(), { type: 'streamFailed', code: 'x', message: 'x', reconcile: false, retryText: 'What does it cost?', retryPageContext: envelope });
    const next = chatReducer(failed, { type: 'send', text: 'Again', localId: 'u2' });
    expect(next.messages.some((m) => m.retryPageContext)).toBe(false);
    expect(JSON.stringify(next)).not.toContain('Price: 12 USD');
  });
});
