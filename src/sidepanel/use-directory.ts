/**
 * Workspaces, agents and sessions for the active profile. Super Agent is pinned first; a failed
 * load shows an error for that scope and never falls back to another workspace or profile.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DeweeClient } from '@/api/dewee-client';
import { isApiError, type DeweeApiError } from '@/api/errors';
import type { Agent, Session, Workspace } from '@/api/schemas';
import { SUPER_AGENT_KEY } from '@/shared/config';

export interface LoadState<T> {
  data: T | null;
  loading: boolean;
  error?: DeweeApiError | Error;
}

const idle = <T,>(): LoadState<T> => ({ data: null, loading: false });

export function sortAgents(agents: Agent[], superKey: string = SUPER_AGENT_KEY): Agent[] {
  const isSuper = (a: Agent) => a.is_super || a.key === superKey;
  return agents
    .filter((a) => a.status === 'active')
    .sort((a, b) => Number(isSuper(b)) - Number(isSuper(a)) || (a.name || a.key).localeCompare(b.name || b.key));
}

interface Settled<T> {
  /** Identifies the request this result belongs to; a result for an older request is ignored. */
  request: object;
  data: T | null;
  error?: DeweeApiError | Error;
}

/** `scope` names what is loaded (for example a workspace id); a new client or scope starts a new request. */
function useLoad<T>(client: DeweeClient | null, scope: string, load: (() => Promise<T>) | null, onAuthError: (error: DeweeApiError) => void): LoadState<T> & { reload(): void } {
  const [settled, setSettled] = useState<Settled<T> | null>(null);
  const [nonce, setNonce] = useState(0);
  // A fresh identity whenever the inputs change or a reload is asked for.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const request = useMemo(() => ({}), [client, scope, nonce]);
  useEffect(() => {
    if (!load) return;
    let live = true;
    load().then(
      (data) => {
        if (live) setSettled({ request, data });
      },
      (error: unknown) => {
        if (!live) return;
        if (isApiError(error) && error.status === 401) onAuthError(error);
        setSettled({ request, data: null, error: error instanceof Error ? error : new Error(String(error)) });
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  if (!load) return { ...idle<T>(), reload };
  if (settled?.request !== request) return { data: null, loading: true, reload };
  return { data: settled.data, loading: false, error: settled.error, reload };
}

export function useWorkspaces(client: DeweeClient | null, onAuthError: (e: DeweeApiError) => void) {
  return useLoad<Workspace[]>(client, '', client ? () => client.workspaces() : null, onAuthError);
}

export interface AgentDirectory {
  agents: Agent[];
  /** Page-context envelope versions this workspace accepts on `chat/stream`; empty when it accepts none. */
  pageContextVersions: number[];
  /** Recipe contract versions this workspace serves; empty when it serves none. */
  recipeVersions: number[];
}

export function useAgents(client: DeweeClient | null, workspaceId: string | undefined, onAuthError: (e: DeweeApiError) => void) {
  return useLoad<AgentDirectory>(
    client,
    workspaceId ?? '',
    client && workspaceId ? async () => {
      const result = await client.agents(workspaceId);
      return { agents: sortAgents(result.agents, result.super_agent_key ?? SUPER_AGENT_KEY), pageContextVersions: result.page_context_versions ?? [], recipeVersions: result.browser_recipe_versions ?? [] };
    } : null,
    onAuthError,
  );
}

/** Conversations fetched per request; the endpoint accepts at most 50. */
export const SESSION_PAGE = 50;

export interface SessionsState extends LoadState<{ sessions: Session[]; total: number }> {
  reload(): void;
  /** Fetches the next page and appends it. */
  more(): void;
  loadingMore: boolean;
  /** The server holds conversations that are not loaded yet. */
  hasMore: boolean;
}

/**
 * The caller's conversations with one agent, newest first, read a page at a time with `offset`, so
 * the list is not capped at one page. A page that fails keeps what is already shown.
 */
export function useSessions(client: DeweeClient | null, workspaceId: string | undefined, agentKey: string | undefined, onAuthError: (e: DeweeApiError) => void): SessionsState {
  const scope = JSON.stringify([workspaceId, agentKey]);
  const first = useLoad<{ sessions: Session[]; total: number }>(
    client,
    scope,
    client && workspaceId && agentKey ? () => client.sessions(workspaceId, { agentKey, limit: SESSION_PAGE, offset: 0 }) : null,
    onAuthError,
  );
  // Later pages belong to one first page: a reload or another agent starts over.
  const [extra, setExtra] = useState<{ base: object | null; sessions: Session[]; total?: number; done: boolean; loading: boolean; error?: DeweeApiError | Error }>({ base: null, sessions: [], done: false, loading: false });
  const base = first.data;
  const pages = extra.base === base ? extra : { base, sessions: [], done: false, loading: false, total: undefined, error: undefined };
  const sessions = useMemo(() => {
    const seen = new Set<string>();
    // A conversation that moved between two reads appears once.
    return [...(base?.sessions ?? []), ...pages.sessions].filter((s) => !seen.has(s.key) && seen.add(s.key));
  }, [base, pages.sessions]);
  const total = pages.total ?? base?.total ?? 0;
  const fetched = (base?.sessions.length ?? 0) + pages.sessions.length;
  const hasMore = Boolean(base) && !pages.done && total > fetched;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const more = useCallback(() => {
    if (!client || !workspaceId || !agentKey || !base || pages.loading || !hasMore) return;
    const before = pages.sessions;
    setExtra({ base, sessions: before, total: pages.total, done: false, loading: true });
    client.sessions(workspaceId, { agentKey, limit: SESSION_PAGE, offset: fetched }).then(
      (page) => {
        if (!live.current) return;
        // An empty page means the end, whatever the total says.
        setExtra((current) => (current.base === base ? { base, sessions: [...before, ...page.sessions], total: page.total, done: page.sessions.length === 0, loading: false } : current));
      },
      (error: unknown) => {
        if (!live.current) return;
        if (isApiError(error) && error.status === 401) onAuthError(error);
        setExtra((current) => (current.base === base ? { base, sessions: before, total: pages.total, done: false, loading: false, error: error instanceof Error ? error : new Error(String(error)) } : current));
      },
    );
  }, [client, workspaceId, agentKey, base, pages.loading, pages.sessions, pages.total, hasMore, fetched, onAuthError]);

  return {
    data: base ? { sessions, total } : null,
    loading: first.loading,
    error: first.error ?? pages.error,
    reload: first.reload,
    more,
    loadingMore: pages.loading,
    hasMore,
  };
}
