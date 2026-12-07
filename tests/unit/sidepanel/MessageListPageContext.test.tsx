import { fireEvent, render, screen } from '@testing-library/react';
import { initialChatState, type ChatMessage, type ChatState } from '@/chat/chat-state';
import type { RespondFn } from '@/credentials/respond-types';
import { MessageList } from '@/sidepanel/components/MessageList';

const state = (messages: ChatMessage[]): ChatState => ({ ...initialChatState('s1'), phase: 'idle', messages });

function renderList(messages: ChatMessage[], onRetry = vi.fn()) {
  const props = { agentName: 'Super Agent', respond: vi.fn<RespondFn>(), onLoadOlder: vi.fn(), onShowSessions: vi.fn(), onRetry, onReload: vi.fn() };
  return render(<MessageList state={state(messages)} {...props} />);
}

describe('MessageList and page attachments', () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView ??= () => {};
  });

  it('says which site the attached page was from, and nothing for a plain message', () => {
    const { container } = renderList([
      { id: 'u1', role: 'user', content: 'What does it cost?', page: { host: 'shop.example', title: 'Blue mug' } },
      { id: 'u2', role: 'user', content: 'Thanks' },
    ]);
    const labels = container.querySelectorAll('.page-attached');
    expect(labels).toHaveLength(1);
    expect(labels[0]!.textContent).toBe('Page attached: shop.example');
    expect(labels[0]!.getAttribute('title')).toBe('Blue mug');
  });

  it.each(['page_context_invalid', 'page_context_unsupported'])('offers a send refused with %s again without the page', (code) => {
    const onRetry = vi.fn();
    renderList(
      [
        { id: 'u1', role: 'user', content: 'What does it cost?', page: { host: 'shop.example' } },
        { id: 'u1-reply', role: 'assistant', content: '', error: { code }, retryText: 'What does it cost?' },
      ],
      onRetry,
    );
    expect(screen.getByText(/You can send it without the page/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send without the page' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('keeps "Send again" for other failures', () => {
    renderList([
      { id: 'u1', role: 'user', content: 'Hello' },
      { id: 'u1-reply', role: 'assistant', content: '', error: { code: 'network_error' }, retryText: 'Hello' },
    ]);
    expect(screen.getByRole('button', { name: 'Send again' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send without the page' })).toBeNull();
  });
});
