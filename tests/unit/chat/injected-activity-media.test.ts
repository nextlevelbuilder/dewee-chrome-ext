import { historyResponse } from '../../../src/api/schemas';
import type { HistoryMessage } from '../../../src/api/schemas';
import { chatReducer, initialChatState, MEDIA_MAX_ITEMS, type ChatState } from '../../../src/chat/chat-state';
import { formatBytes, mediaLink, mediaName } from '../../../src/chat/media';
import type { ChatEvent } from '../../../src/protocol/chat-events';

const hist = (id: string, role: HistoryMessage['role'], content: string, extra: Partial<HistoryMessage> = {}): HistoryMessage => ({
  id,
  role,
  content,
  created_at: '2026-10-11T10:00:00Z',
  ...extra,
});

const history = (messages: HistoryMessage[]): ChatState => chatReducer(initialChatState('s1'), { type: 'history', messages });
const event = (e: ChatEvent) => ({ type: 'event' as const, event: e });
const streaming = (): ChatState => chatReducer(initialChatState('s1'), { type: 'send', text: 'Hello', localId: 'u1' });

describe('history: stopped-turn marker', () => {
  it('reads injected_kind from the history response, and tolerates its absence and null', () => {
    const parsed = historyResponse.parse({
      messages: [
        { id: 'm1', role: 'user', content: 'Hi' },
        { id: 'm2', role: 'assistant', content: '[Stopped before replying]', injected: true, injected_kind: 'stopped_turn' },
        { id: 'm3', role: 'assistant', content: 'Hello', injected_kind: null },
      ],
    });
    expect(parsed.messages.map((m) => m.injected_kind)).toEqual([undefined, 'stopped_turn', undefined]);
  });

  it('shows a stopped_turn message as a note, whatever its text says', () => {
    const state = history([hist('m1', 'user', 'Hi'), hist('m2', 'assistant', 'any marker text at all', { injected: true, injected_kind: 'stopped_turn' })]);
    expect(state.messages.at(-1)).toMatchObject({ id: 'm2', role: 'assistant', content: '', stopped: true, stoppedBeforeReply: true });
    expect(JSON.stringify(state.messages)).not.toContain('any marker text');
  });

  it('matches the kind, never the text: the same words without the field stay an ordinary reply', () => {
    const state = history([hist('m1', 'user', 'What did the log say?'), hist('m2', 'assistant', '[Stopped before replying]')]);
    expect(state.messages.at(-1)).toMatchObject({ id: 'm2', content: '[Stopped before replying]' });
    expect(state.messages.at(-1)?.stopped).toBeUndefined();
    expect(state.messages.at(-1)?.stoppedBeforeReply).toBeUndefined();
  });

  it('renders messages without the field exactly as before', () => {
    const state = history([hist('m1', 'user', 'Hi'), hist('m2', 'assistant', 'Hello')]);
    expect(state.messages.map((m) => [m.id, m.role, m.content, m.stopped])).toEqual([
      ['m1', 'user', 'Hi', undefined],
      ['m2', 'assistant', 'Hello', undefined],
    ]);
  });

  it('never renders an injected message of an unknown kind as text', () => {
    const state = history([hist('m1', 'user', 'Hi'), hist('m2', 'assistant', '[internal note]', { injected: true, injected_kind: 'future_kind' }), hist('m3', 'assistant', 'Hello')]);
    expect(state.messages.map((m) => m.id)).toEqual(['m1', 'm3']);
  });
});

describe('reasoning.activity', () => {
  it('shows a known phase until the reply moves on', () => {
    let state = chatReducer(streaming(), event({ type: 'reasoning.activity', phase: 'tool_slow' }));
    expect(state.messages.at(-1)?.activity).toBe('tool_slow');
    state = chatReducer(state, event({ type: 'message.delta', delta: 'Here' }));
    expect(state.messages.at(-1)?.activity).toBeUndefined();
  });

  it('maps an unknown or missing phase to a generic one and never shows server text', () => {
    const unknown = chatReducer(streaming(), event({ type: 'reasoning.activity', phase: '<b>anything</b>' }));
    expect(unknown.messages.at(-1)?.activity).toBe('working');
    const missing = chatReducer(streaming(), event({ type: 'reasoning.activity' }));
    expect(missing.messages.at(-1)?.activity).toBe('working');
  });

  it('is cleared when the reply completes or stops', () => {
    const active = chatReducer(streaming(), event({ type: 'reasoning.activity', phase: 'injected_message' }));
    const done = chatReducer(active, event({ type: 'message.completed', content: 'Done', media: [] }));
    expect(done.messages.at(-1)?.activity).toBeUndefined();
    const stopped = chatReducer(active, event({ type: 'chat.stopped' }));
    expect(stopped.messages.at(-1)?.activity).toBeUndefined();
  });
});

describe('message.completed media', () => {
  it('keeps the files of a reply, bounded', () => {
    const media = Array.from({ length: MEDIA_MAX_ITEMS + 5 }, (_, i) => ({ path: `/v1/files/report-${i}.pdf?ft=t`, contentType: 'application/pdf', size: 10 }));
    const state = chatReducer(streaming(), event({ type: 'message.completed', content: 'Done', media }));
    expect(state.messages.at(-1)?.media).toHaveLength(MEDIA_MAX_ITEMS);
    expect(state.messages.at(-1)?.media?.[0]).toEqual(media[0]);
  });

  it('adds nothing when the reply has no files', () => {
    const state = chatReducer(streaming(), event({ type: 'message.completed', content: 'Done', media: [] }));
    expect(state.messages.at(-1)?.media).toBeUndefined();
  });
});

describe('media helpers', () => {
  it('names a file by its last path segment, without the signed query', () => {
    expect(mediaName({ path: '/v1/files/ws/out/Q3%20report.pdf?ft=secret-token' })).toBe('Q3 report.pdf');
    expect(mediaName({ path: 'C:\\out\\chart.png' })).toBe('chart.png');
    expect(mediaName({ path: '/v1/files/' })).toBe('files');
    expect(mediaName({ path: '' })).toBe('');
  });

  it('removes control and direction-override characters from a name', () => {
    expect(mediaName({ path: '/v1/files/invoice\u202Efdp.exe' })).toBe('invoicefdp.exe');
    expect(mediaName({ path: '/v1/files/a%0Ab.txt' })).toBe('ab.txt');
  });

  it('formats sizes', () => {
    expect(formatBytes(undefined)).toBe('');
    expect(formatBytes(-1)).toBe('');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(12 * 1024)).toBe('12 KB');
    expect(formatBytes(3.4 * 1024 * 1024)).toBe('3.4 MB');
  });

  it('links only the signed file route on the Gateway origin', () => {
    const origin = 'https://gw.example.test';
    expect(mediaLink({ path: '/v1/files/ws/report.pdf?ft=t' }, origin)).toBe('https://gw.example.test/v1/files/ws/report.pdf?ft=t');
    expect(mediaLink({ path: '/v1/files/ws/report.pdf?ft=t' }, undefined)).toBeNull();
    expect(mediaLink({ path: 'https://evil.example.test/v1/files/x' }, origin)).toBeNull();
    expect(mediaLink({ path: '//evil.example.test/v1/files/x' }, origin)).toBeNull();
    expect(mediaLink({ path: 'javascript:alert(1)' }, origin)).toBeNull();
    expect(mediaLink({ path: '/v1/extension/me' }, origin)).toBeNull();
    expect(mediaLink({ path: '/v1/media/x.png' }, origin)).toBeNull();
    expect(mediaLink({ path: '/v1/files/../extension/me' }, origin)).toBeNull();
    expect(mediaLink({ path: '/app/workspace/report.pdf' }, origin)).toBeNull();
  });
});
