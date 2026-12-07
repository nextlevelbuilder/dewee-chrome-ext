import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { DeweeClient } from '../../../src/api/dewee-client';
import { DeweeApiError } from '../../../src/api/errors';
import { SessionList } from '../../../src/sidepanel/components/SessionList';
import { SESSION_PAGE, useSessions } from '../../../src/sidepanel/use-directory';

const session = (n: number) => ({ key: `s${n}`, title: `Conversation ${n}`, updated_at: undefined, created_at: undefined });
const TOTAL = 120;

/** A client whose sessions endpoint pages like the Gateway: `limit` up to 50, `offset`, and a total. */
function pagedClient(total = TOTAL) {
  const sessions = vi.fn(async (_workspaceId: string, query: { agentKey: string; limit: number; offset: number }) => ({
    sessions: Array.from({ length: Math.max(0, Math.min(query.limit, total - query.offset)) }, (_, i) => session(query.offset + i)),
    total,
  }));
  return { client: { sessions } as unknown as DeweeClient, sessions };
}

describe('useSessions', () => {
  it('loads the first page and then further pages by offset, beyond 50', async () => {
    const { client, sessions } = pagedClient();
    const onAuthError = vi.fn();
    const { result } = renderHook(() => useSessions(client, 'ws_1', 'super-agent', onAuthError));
    await waitFor(() => expect(result.current.data?.sessions).toHaveLength(SESSION_PAGE));
    expect(sessions).toHaveBeenLastCalledWith('ws_1', { agentKey: 'super-agent', limit: SESSION_PAGE, offset: 0 });
    expect(result.current.hasMore).toBe(true);

    act(() => result.current.more());
    await waitFor(() => expect(result.current.data?.sessions).toHaveLength(100));
    expect(sessions).toHaveBeenLastCalledWith('ws_1', { agentKey: 'super-agent', limit: SESSION_PAGE, offset: 50 });

    act(() => result.current.more());
    await waitFor(() => expect(result.current.data?.sessions).toHaveLength(TOTAL));
    expect(result.current.hasMore).toBe(false);
    expect(new Set(result.current.data?.sessions.map((s) => s.key)).size).toBe(TOTAL);

    act(() => result.current.more());
    expect(sessions).toHaveBeenCalledTimes(3);
  });

  it('asks for one page at a time', async () => {
    const { client, sessions } = pagedClient();
    const onAuthError = vi.fn();
    const { result } = renderHook(() => useSessions(client, 'ws_1', 'super-agent', onAuthError));
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    act(() => {
      result.current.more();
    });
    act(() => {
      result.current.more();
    });
    await waitFor(() => expect(result.current.loadingMore).toBe(false));
    expect(sessions).toHaveBeenCalledTimes(2);
  });

  it('lists a conversation once when it moved between two reads', async () => {
    const sessions = vi
      .fn()
      .mockResolvedValueOnce({ sessions: Array.from({ length: SESSION_PAGE }, (_, i) => session(i)), total: 60 })
      .mockResolvedValueOnce({ sessions: [session(49), ...Array.from({ length: 9 }, (_, i) => session(50 + i))], total: 60 });
    const client = { sessions } as unknown as DeweeClient;
    const onAuthError = vi.fn();
    const { result } = renderHook(() => useSessions(client, 'ws_1', 'super-agent', onAuthError));
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    act(() => result.current.more());
    await waitFor(() => expect(result.current.data?.sessions).toHaveLength(59));
  });

  it('stops at an empty page whatever the total says', async () => {
    const sessions = vi
      .fn()
      .mockResolvedValueOnce({ sessions: Array.from({ length: SESSION_PAGE }, (_, i) => session(i)), total: 500 })
      .mockResolvedValueOnce({ sessions: [], total: 500 });
    const client = { sessions } as unknown as DeweeClient;
    const onAuthError = vi.fn();
    const { result } = renderHook(() => useSessions(client, 'ws_1', 'super-agent', onAuthError));
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    act(() => result.current.more());
    await waitFor(() => expect(result.current.hasMore).toBe(false));
    expect(result.current.data?.sessions).toHaveLength(SESSION_PAGE);
  });

  it('keeps what is loaded and reports a 401 when a later page fails', async () => {
    const refused = new DeweeApiError(401, 'token_expired', 'expired');
    const sessions = vi
      .fn()
      .mockResolvedValueOnce({ sessions: Array.from({ length: SESSION_PAGE }, (_, i) => session(i)), total: 80 })
      .mockRejectedValueOnce(refused);
    const client = { sessions } as unknown as DeweeClient;
    const onAuthError = vi.fn();
    const { result } = renderHook(() => useSessions(client, 'ws_1', 'super-agent', onAuthError));
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    act(() => result.current.more());
    await waitFor(() => expect(result.current.error).toBe(refused));
    expect(onAuthError).toHaveBeenCalledWith(refused);
    expect(result.current.data?.sessions).toHaveLength(SESSION_PAGE);
  });

  it('asks nothing while the list is closed (no agent)', () => {
    const { client, sessions } = pagedClient();
    const onAuthError = vi.fn();
    const { result } = renderHook(() => useSessions(client, 'ws_1', undefined, onAuthError));
    expect(result.current.data).toBeNull();
    expect(sessions).not.toHaveBeenCalled();
  });
});

describe('SessionList filter', () => {
  const state = {
    loading: false,
    error: null,
    data: { sessions: [{ key: 's1', title: 'Quarterly report' }, { key: 's2', title: 'Deploy checklist' }, { key: 's3', title: '' }], total: 3 },
  };

  function renderList(extra: { canLoadMore?: boolean; loadingMore?: boolean; onMore?: () => void } = {}) {
    render(
      <SessionList
        state={state as never}
        busy={false}
        onSelect={vi.fn()}
        onNew={vi.fn()}
        onClose={vi.fn()}
        onMore={extra.onMore ?? vi.fn()}
        canLoadMore={extra.canLoadMore ?? false}
        loadingMore={extra.loadingMore}
        onRetry={vi.fn()}
      />,
    );
    return screen.getByTestId('session-filter') as HTMLInputElement;
  }

  it('narrows the loaded conversations by title, ignoring case', () => {
    const filter = renderList();
    expect(screen.getAllByRole('button', { name: /report|checklist|Untitled/ })).toHaveLength(3);
    fireEvent.change(filter, { target: { value: 'DEPLOY' } });
    expect(screen.getByRole('button', { name: /Deploy checklist/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Quarterly report/ })).toBeNull();
  });

  it('finds an untitled conversation by the name it is shown with', () => {
    const filter = renderList();
    fireEvent.change(filter, { target: { value: 'untitled' } });
    expect(screen.getByRole('button', { name: /Untitled conversation/ })).toBeTruthy();
  });

  it('says when nothing matches and still offers older conversations', () => {
    const onMore = vi.fn();
    const filter = renderList({ canLoadMore: true, onMore });
    fireEvent.change(filter, { target: { value: 'zzz' } });
    expect(screen.getByRole('status').textContent).toContain('No conversation matches');
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(onMore).toHaveBeenCalledTimes(1);
  });

  it('has a label and disables "Show more" while a page loads', () => {
    renderList({ canLoadMore: true, loadingMore: true });
    expect(screen.getByLabelText('Filter conversations')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Show more' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
