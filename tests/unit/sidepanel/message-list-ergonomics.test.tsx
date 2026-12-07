import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { initialChatState, type ChatMessage, type ChatState } from '../../../src/chat/chat-state';
import type { RespondFn } from '../../../src/credentials/respond-types';
import { MessageList } from '../../../src/sidepanel/components/MessageList';
import { STREAM_RENDER_MS } from '../../../src/sidepanel/components/use-throttled-text';
import { I18nContext, translator } from '../../../src/shared/i18n';

const respond = vi.fn<RespondFn>();
const handlers = { agentName: 'Super Agent', respond, onLoadOlder: vi.fn(), onShowSessions: vi.fn(), onRetry: vi.fn(), onReload: vi.fn() };

const chat = (messages: ChatMessage[], phase: ChatState['phase'] = 'idle'): ChatState => ({ ...initialChatState('s1'), phase, messages });
const user = (id: string, content = 'Hello'): ChatMessage => ({ id, role: 'user', content });
const reply = (id: string, patch: Partial<ChatMessage> = {}): ChatMessage => ({ id, role: 'assistant', content: 'Hi', ...patch });

let scrollIntoView: ReturnType<typeof vi.fn>;

/** Renders the list inside a scroll container the test can position, as `.chat-main` does in the panel. */
function renderList(state: ChatState, filesOrigin?: string) {
  const ui = (next: ChatState) => (
    <main data-testid="scroller">
      <MessageList state={next} {...handlers} filesOrigin={filesOrigin} />
    </main>
  );
  const view = render(ui(state));
  const scroller = screen.getByTestId('scroller');
  /** jsdom has no layout: say where the scrollbar is, then tell the list. */
  const scrollTo = (fromBottom: number) => {
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 500 });
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, value: 1500 - fromBottom });
    fireEvent.scroll(scroller);
  };
  return { ...view, scrollTo, update: (next: ChatState) => view.rerender(ui(next)) };
}

beforeEach(() => {
  scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView as unknown as Element['scrollIntoView'];
});

describe('MessageList smart scroll', () => {
  it('follows a streaming reply while the person is at the end', async () => {
    const view = renderList(chat([user('u1'), reply('r1', { content: 'a', streaming: true })], 'streaming'));
    view.scrollTo(40);
    scrollIntoView.mockClear();
    view.update(chat([user('u1'), reply('r1', { content: 'a longer reply', streaming: true })], 'streaming'));
    // The transcript moves with the text on screen, which a streaming reply updates in intervals.
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(screen.queryByTestId('new-messages')).toBeNull();
  });

  it('stays put once the person scrolled up, and offers the way back', async () => {
    const view = renderList(chat([user('u1'), reply('r1', { content: 'a', streaming: true })], 'streaming'));
    view.scrollTo(300);
    scrollIntoView.mockClear();
    view.update(chat([user('u1'), reply('r1', { content: 'a longer reply', streaming: true })], 'streaming'));
    const button = await screen.findByTestId('new-messages');
    expect(scrollIntoView).not.toHaveBeenCalled();

    expect(button.textContent).toContain('New messages');
    fireEvent.click(button);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('new-messages')).toBeNull();
  });

  it('treats less than 80px from the end as the end', () => {
    const view = renderList(chat([user('u1'), reply('r1')]));
    view.scrollTo(79);
    scrollIntoView.mockClear();
    view.update(chat([user('u1'), reply('r1'), reply('r2')]));
    expect(scrollIntoView).toHaveBeenCalled();

    view.scrollTo(80);
    scrollIntoView.mockClear();
    view.update(chat([user('u1'), reply('r1'), reply('r2'), reply('r3')]));
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(screen.getByTestId('new-messages')).toBeTruthy();
  });

  it('hides the button when the person scrolls back to the end themselves', () => {
    const view = renderList(chat([user('u1'), reply('r1')]));
    view.scrollTo(400);
    view.update(chat([user('u1'), reply('r1'), reply('r2')]));
    expect(screen.getByTestId('new-messages')).toBeTruthy();
    view.scrollTo(0);
    expect(screen.queryByTestId('new-messages')).toBeNull();
  });

  it('always shows the message the person just sent', () => {
    const view = renderList(chat([user('u1'), reply('r1')]));
    view.scrollTo(400);
    scrollIntoView.mockClear();
    view.update(chat([user('u1'), reply('r1'), user('local-abc', 'Next'), reply('local-abc-reply', { content: '', streaming: true })], 'streaming'));
    expect(scrollIntoView).toHaveBeenCalled();
    expect(screen.queryByTestId('new-messages')).toBeNull();
  });

  it('shows the end of a conversation that just loaded', () => {
    const view = renderList(chat([], 'loading'));
    view.scrollTo(400);
    scrollIntoView.mockClear();
    view.update(chat([user('u1'), reply('r1')]));
    expect(scrollIntoView).toHaveBeenCalled();
  });
});

describe('MessageList streaming render', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders a streaming reply at most once per interval and the final text at once', () => {
    vi.useFakeTimers();
    const view = renderList(chat([user('u1'), reply('r1', { content: 'one', streaming: true })], 'streaming'));
    const text = () => document.querySelector('.message-assistant .markdown')?.textContent?.trim();
    expect(text()).toBe('one');

    view.update(chat([user('u1'), reply('r1', { content: 'one two', streaming: true })], 'streaming'));
    view.update(chat([user('u1'), reply('r1', { content: 'one two three', streaming: true })], 'streaming'));
    expect(text()).toBe('one');
    act(() => {
      vi.advanceTimersByTime(STREAM_RENDER_MS);
    });
    expect(text()).toBe('one two three');

    view.update(chat([user('u1'), reply('r1', { content: 'one two three four', streaming: true })], 'streaming'));
    view.update(chat([user('u1'), reply('r1', { content: 'one two three four five' })]));
    expect(text()).toBe('one two three four five');
  });
});

describe('MessageList streaming render: a new reply', () => {
  it('never shows the previous reply’s text in the next reply', () => {
    const first = [user('u1'), reply('r1', { content: 'the whole first answer', streaming: true })];
    const view = renderList(chat(first, 'streaming'));
    view.update(chat([user('u1'), reply('r1', { content: 'the whole first answer' })]));
    view.update(chat([user('u1'), reply('r1', { content: 'the whole first answer' }), user('local-2', 'Next'), reply('local-2-reply', { content: '', streaming: true })], 'streaming'));

    const bubbles = document.querySelectorAll('.message-assistant');
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]?.textContent).toContain('the whole first answer');
    expect(bubbles[1]?.textContent).not.toContain('the whole first answer');
  });
});

describe('MessageList notes for a reply', () => {
  it('shows a stopped turn as a translated note and never its marker text', () => {
    renderList(chat([user('u1'), reply('m2', { content: '', stopped: true, stoppedBeforeReply: true })]));
    expect(screen.getByTestId('message-stopped-turn').textContent).toBe('Stopped before replying');
    expect(document.body.textContent).not.toContain('[Stopped');
  });

  it('translates the stopped-turn note', () => {
    render(
      <I18nContext.Provider value={{ t: translator('vi'), locale: 'vi' }}>
        <MessageList state={chat([user('u1'), reply('m2', { content: '', stopped: true, stoppedBeforeReply: true })])} {...handlers} />
      </I18nContext.Provider>,
    );
    expect(screen.getByTestId('message-stopped-turn').textContent).toBe('Đã dừng trước khi trả lời');
  });

  it('keeps the plain "Stopped" note for a reply the person stopped', () => {
    renderList(chat([user('u1'), reply('r1', { content: 'Partial', stopped: true })]));
    expect(screen.queryByTestId('message-stopped-turn')).toBeNull();
    expect(screen.getByText('Stopped')).toBeTruthy();
  });

  it('shows what the agent is busy with while the reply streams', () => {
    renderList(chat([user('u1'), reply('r1', { content: '', streaming: true, activity: 'tool_slow' })], 'streaming'));
    expect(screen.getByTestId('message-activity').textContent).toContain('A tool is taking longer than usual');
  });

  it('lists the files of a reply as text, with a download link only on the Gateway file route', () => {
    const media = [
      { path: '/v1/files/ws/report.pdf?ft=signed', contentType: 'application/pdf', size: 2048 },
      { path: 'https://elsewhere.example.test/x.png', contentType: 'image/png' },
    ];
    renderList(chat([user('u1'), reply('r1', { media })]), 'https://gw.example.test');
    const list = screen.getByTestId('message-media');
    expect(list.textContent).toContain('report.pdf');
    expect(list.textContent).toContain('2 KB');
    expect(list.querySelectorAll('img, video, audio, iframe, object, embed')).toHaveLength(0);
    const links = list.querySelectorAll('a');
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute('href')).toBe('https://gw.example.test/v1/files/ws/report.pdf?ft=signed');
    expect(links[0]?.getAttribute('rel')).toContain('noopener');
    // The signed query is part of the address only, never of the visible text.
    expect(list.textContent).not.toContain('signed');
  });

  it('offers no link at all without a Gateway origin (Dewee Cloud)', () => {
    renderList(chat([user('u1'), reply('r1', { media: [{ path: '/v1/files/ws/report.pdf?ft=signed' }] })]));
    expect(screen.getByTestId('message-media').querySelectorAll('a')).toHaveLength(0);
  });
});
