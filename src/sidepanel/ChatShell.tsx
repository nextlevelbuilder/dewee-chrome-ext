/**
 * Connected side panel: header (connection, workspace, agent, settings, online state), the
 * conversation list and the chat. Every request is scoped to the selected profile + workspace;
 * a failure is shown for that scope and never retried against another workspace or profile.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import { createClient, pageAuthAdapter } from '@/api/client-factory';
import { isApiError, type DeweeApiError } from '@/api/errors';
import { draftKey } from '@/chat/composer-drafts';
import { useChat } from '@/chat/use-chat';
import type { RespondFn } from '@/credentials/respond-types';
import { callBackground } from '@/protocol/messages';
import { supportsBrowserRecipes, type RecipeDraft } from '@/protocol/browser-recipes';
import { supportsPageContext } from '@/protocol/page-context';
import { errorText, useI18n } from '@/shared/i18n';
import { BrandMark, IconBrowser, IconCompose, IconSettings, IconSidebar } from '@/shared/icons';
import { withSelectedWorkspace, withWorkspaceSelection, workspaceSelectionOf, type Profile, type Settings } from '@/shared/settings';
import { BrowserActivity } from './browser/BrowserActivity';
import { BrowserControlDrawer } from './browser/BrowserControlDrawer';
import { ShareTabChip } from './browser/CloudBrowser';
import { shareableOrigin, useActiveTab } from './browser/use-active-tab';
import { useBrowserControl } from './browser/use-browser-control';
import { AgentPicker } from './components/AgentPicker';
import { Composer } from './components/Composer';
import { MessageList } from './components/MessageList';
import { PageContextChip } from './components/PageContextChip';
import { SessionList } from './components/SessionList';
import { RecorderBar } from './recipes/RecorderBar';
import { useRecorder } from './recipes/use-recorder';
import { shortcutsFor, useRecipes } from './recipes/use-recipes';
import { useAskDraft } from './use-ask-draft';
import { usePageContext } from './use-page-context';
import { useAgents, useSessions, useWorkspaces } from './use-directory';

function useOnline(): boolean {
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);
  return online;
}

export function ChatShell({
  profile,
  settings,
  update,
  onAuthError,
}: {
  profile: Profile;
  settings: Settings;
  update(change: (s: Settings) => Settings): Promise<Settings>;
  onAuthError(error: DeweeApiError): void;
}) {
  const { t } = useI18n();
  const online = useOnline();
  // Settings are re-read as new objects on every write (session key, theme, selection). Keying the
  // client on the connection itself keeps those writes from resetting lists and running chats.
  const { id: profileId, kind, origin } = profile;
  const client = useMemo(() => createClient({ kind, origin }, pageAuthAdapter(profileId)), [profileId, kind, origin]);
  const [showSessions, setShowSessions] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const drawerToggleRef = useRef<HTMLButtonElement>(null);
  /** Where focus goes once the drawer has closed and the rest of the panel is no longer inert. */
  const drawerReturn = useRef<'toggle' | 'composer'>('toggle');
  const drawerWasOpen = useRef(false);
  const browserToggleRef = useRef<HTMLButtonElement>(null);
  const browserWasOpen = useRef(false);
  const browserEnabled = settings.prefs.connectedBrowser;
  const browserControl = useBrowserControl(browserEnabled);
  const [showBrowser, setShowBrowser] = useState(false);
  // Both kinds of profile reach browser control from the header and turn it on in the drawer itself.
  const browserOpen = showBrowser;
  const setBrowserPref = useCallback((on: boolean) => void update((s) => ({ ...s, prefs: { ...s.prefs, connectedBrowser: on } })), [update]);
  const closeBrowser = useCallback(() => setShowBrowser(false), []);

  const workspaces = useWorkspaces(client, onAuthError);
  const askDraft = useAskDraft();
  // After "I'm done" on a hand-off: a ready-to-send line for the agent, never sent by itself.
  const [handoffDraft, setHandoffDraft] = useState<{ id: string; text: string } | null>(null);
  const handoffSeq = useRef(0);
  const onHandoffDone = useCallback(() => {
    handoffSeq.current += 1;
    setHandoffDraft({ id: `handoff-${handoffSeq.current}`, text: `${t('browser.handoff.draft')} ` });
    setShowBrowser(false);
  }, [t]);
  const composerDraft = askDraft.draft ?? handoffDraft;
  const onDraftTaken = useCallback(
    (id: string) => {
      askDraft.taken(id);
      setHandoffDraft((current) => (current?.id === id ? null : current));
    },
    [askDraft],
  );
  /** The session key the engine gave to the new chat on screen: its unsent text stays in the box. */
  const [adoptedSession, setAdoptedSession] = useState<string | undefined>(undefined);
  const { showReasoning, showToolDetails } = settings.prefs;
  const display = useMemo(() => ({ reasoning: showReasoning, toolDetails: showToolDetails }), [showReasoning, showToolDetails]);
  const remembered = settings.selections[profile.id]?.workspaceId;
  const workspaceList = workspaces.data ?? [];
  const workspace = workspaceList.find((w) => w.id === remembered) ?? (remembered ? undefined : workspaceList.find((w) => w.status === 'active') ?? workspaceList[0]);
  const workspaceId = workspace?.id;
  // A remembered workspace that is no longer listed is reported, not silently swapped.
  const workspaceMissing = Boolean(remembered && workspaces.data && !workspace);

  useEffect(() => {
    if (workspaceId && workspaceId !== remembered) void update((s) => withSelectedWorkspace(s, profile.id, workspaceId));
  }, [workspaceId, remembered, profile.id, update]);

  const agents = useAgents(client, workspace?.status === 'active' ? workspaceId : undefined, onAuthError);
  const selection = workspaceId ? workspaceSelectionOf(settings, profile.id, workspaceId) : { sessions: {} as Record<string, string> };
  const agentList = agents.data?.agents ?? [];
  // Never assumed: a workspace that does not list the envelope version gets no page attached, and no tab is read for it.
  const pageContextSupported = supportsPageContext(agents.data?.pageContextVersions);
  const pageContext = usePageContext({
    enabled: settings.prefs.pageContext,
    supported: pageContextSupported,
    sites: settings.prefs.pageContextSites,
    setSites: useCallback((change) => void update((s) => ({ ...s, prefs: { ...s.prefs, pageContextSites: change(s.prefs.pageContextSites) } })), [update]),
  });
  // Never assumed either: a server that does not list the recipe contract gets no request, and no page is listened to.
  const recipesSupported = supportsBrowserRecipes(agents.data?.recipeVersions);
  const frontTab = useActiveTab();
  const recipes = useRecipes(client, workspaceId, recipesSupported);
  const shortcuts = useMemo(() => shortcutsFor(recipes.recipes, shareableOrigin(frontTab)), [recipes.recipes, frontTab]);
  const reloadRecipes = recipes.reload;
  const saveRecipe = useCallback(
    async (draft: RecipeDraft) => {
      if (!workspaceId) throw new Error('no workspace');
      await client.saveRecipeDraft(workspaceId, draft);
      reloadRecipes();
    },
    [client, workspaceId, reloadRecipes],
  );
  const turnOnPageContext = useCallback(() => void update((s) => ({ ...s, prefs: { ...s.prefs, pageContext: true } })), [update]);
  const agent = agentList.find((a) => a.key === selection.agentKey) ?? agentList[0];
  const agentKey = agent?.key;
  const sessionKey = agentKey ? selection.sessions[agentKey] : undefined;
  const agentName = agent ? agent.name || agent.key : '';
  // One condition for the recorder and for the bar that holds its Stop button: a recording ends with either.
  const recorderEnabled = Boolean(agentKey && workspaceId && recipesSupported && settings.prefs.workflowRecorder);
  const recorder = useRecorder(frontTab, { enabled: recorderEnabled, scope: workspaceId });

  const sessions = useSessions(client, workspaceId, showSessions ? agentKey : undefined, onAuthError);

  const setSession = useCallback(
    (key: string | undefined, adopted = false) => {
      if (!workspaceId || !agentKey) return;
      setAdoptedSession(adopted ? key : undefined);
      void update((s) =>
        withWorkspaceSelection(s, profile.id, workspaceId, (cur) => {
          const next = { ...cur.sessions };
          if (key) next[agentKey] = key;
          else delete next[agentKey];
          return { ...cur, agentKey, sessions: next };
        }),
      );
    },
    [workspaceId, agentKey, profile.id, update],
  );

  const chat = useChat(workspaceId && agentKey ? { client, profileId, workspaceId, agentKey, sessionKey } : null, {
    // A new chat that received its key is the same conversation; any other change is a switch.
    onSessionKey: (key) => setSession(key, !sessionKey),
    onAuthError,
    mayReattach: pageContext.mayReattach,
  });

  const respond: RespondFn = useCallback(
    async (card, body) => {
      if (!workspaceId) return { ok: false, code: 'not_found' };
      // Captured when the call starts: a profile or workspace switch during it must not re-tag the continuation.
      const scope = { profileId, workspaceId };
      // The conversation the card was answered in: a lost response rebuilds its continuation from
      // these, since the actions API does not return the continuation's target.
      const sessionKeyAtStart = chat.state.sessionKey;
      const agentKeyAtStart = agentKey;
      try {
        const result = await client.respond(workspaceId, card.id, body);
        chat.updateCard(result.action);
        void callBackground({ type: 'badge.refresh' });
        if (result.continuation) void chat.continueWith(result.continuation, scope);
        return { ok: true, result };
      } catch (error) {
        const apiError = isApiError(error) ? error : null;
        if (apiError?.status === 401) onAuthError(apiError);
        // Lost response or conflict: the server state decides. Reload the card instead of re-sending.
        if (apiError && (apiError.status === 0 || apiError.status === 409)) {
          try {
            const fresh = (await client.actions(workspaceId, { sessionKey: sessionKeyAtStart })).find((c) => c.id === card.id);
            if (fresh) {
              chat.updateCard(fresh);
              if (apiError.status === 0 && fresh.status === 'resolved') {
                if (sessionKeyAtStart && agentKeyAtStart) void chat.continueWith({ session_key: sessionKeyAtStart, agent_key: agentKeyAtStart, setup_action_id: card.id }, scope);
                return { ok: true, result: { action: fresh, replayed: true } };
              }
            }
          } catch {
            // Keep the original error below.
          }
        }
        return { ok: false, code: apiError?.code ?? 'runtime_request_failed', retryAfterSeconds: apiError?.retryAfterSeconds };
      }
    },
    [client, profileId, workspaceId, agentKey, chat, onAuthError],
  );


  const busy = chat.state.phase === 'streaming';
  // Without an agent there is no list to show; forget the request so the drawer does not reopen by itself later.
  if (showSessions && !agentKey) setShowSessions(false);
  const drawerOpen = showSessions && !!agentKey;
  const openDrawer = useCallback(() => setShowSessions(true), []);
  const closeDrawer = useCallback(() => {
    drawerReturn.current = 'toggle';
    setShowSessions(false);
  }, []);
  const newChat = useCallback(() => {
    setSession(undefined);
    drawerReturn.current = 'composer';
    setShowSessions(false);
    composerRef.current?.focus();
  }, [setSession]);

  // Focus can only move back once the panel has rendered without inert; focusing from the
  // click handler would land on an inert element and drop focus to the page body.
  useLayoutEffect(() => {
    if (drawerWasOpen.current && !drawerOpen) (drawerReturn.current === 'composer' ? composerRef : drawerToggleRef).current?.focus();
    drawerWasOpen.current = drawerOpen;
  }, [drawerOpen]);

  useLayoutEffect(() => {
    if (browserWasOpen.current && !browserOpen) browserToggleRef.current?.focus();
    browserWasOpen.current = browserOpen;
  }, [browserOpen]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && browserOpen) {
        event.preventDefault();
        closeBrowser();
      } else if (event.key === 'Escape' && drawerOpen) {
        // Handled at the window so it still works after focus falls out of a re-rendered list.
        event.preventDefault();
        closeDrawer();
      } else if (event.altKey && (event.key === 'n' || event.key === 'N')) {
        event.preventDefault();
        // Same rule as the button: a running reply is stopped first, never abandoned.
        if (!busy) newChat();
      } else if (event.key === '/' && document.activeElement === document.body) {
        event.preventDefault();
        composerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [newChat, busy, drawerOpen, closeDrawer, browserOpen, closeBrowser]);

  const deweeUrl = workspaceId && profile.kind === 'cloud' ? `${profile.origin}/workspaces/${encodeURIComponent(workspaceId)}` : profile.origin;
  const profileOptions = settings.profiles;

  return (
    <div className="shell">
      {/* While the drawer is open the rest of the panel is inert, so focus and screen readers stay in it. */}
      <div className="shell-content" inert={drawerOpen || browserOpen || undefined}>
      <header className="shell-header">
        <div className="header-row">
          {agentKey ? (
            <button
              ref={drawerToggleRef}
              type="button"
              className="btn btn-ghost icon"
              aria-label={t('sessions.toggle')}
              title={t('sessions.toggle')}
              aria-expanded={drawerOpen}
              aria-controls="session-drawer"
              onClick={openDrawer}
            >
              <IconSidebar />
            </button>
          ) : null}
          <BrandMark size={26} />
          {profileOptions.length > 1 ? (
            <select
              className="input compact profile-select"
              aria-label={t('header.profile')}
              value={profile.id}
              onChange={(e) => {
                const id = e.target.value;
                void update((s) => ({ ...s, activeProfileId: id }));
              }}
            >
              {profileOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="profile-name truncate">{profile.name}</span>
          )}
          <span className={online ? 'status-dot online' : 'status-dot offline'} role="status" aria-label={online ? t('app.online') : t('app.offline')} title={online ? t('app.online') : t('app.offline')}>
            {/* Live regions announce content changes, not label changes. */}
            <span className="sr-only">{online ? t('app.online') : t('app.offline')}</span>
          </span>
          <span className="grow" />
          {agentKey ? (
            <button type="button" className="btn btn-ghost icon" aria-label={t('sessions.new')} title={`${t('sessions.new')} (Alt+N)`} onClick={newChat} disabled={busy}>
              <IconCompose />
            </button>
          ) : null}
          <button
            ref={browserToggleRef}
            type="button"
            className="btn btn-ghost icon"
            aria-label={t('browser.title')}
            title={t('browser.title')}
            aria-expanded={browserOpen}
            aria-controls="browser-drawer"
            data-testid="browser-toggle"
            onClick={() => setShowBrowser(true)}
          >
            <IconBrowser />
          </button>
          <button type="button" className="btn btn-ghost icon" aria-label={t('app.settings')} title={t('app.settings')} onClick={() => void browser.runtime.openOptionsPage()}>
            <IconSettings />
          </button>
        </div>
        <div className="header-row header-controls">
          {workspaces.loading ? <div className="skeleton grow" style={{ height: 32 }} /> : null}
          {workspaceList.length ? (
            <select
              className="input compact grow"
              aria-label={t('header.workspace')}
              value={workspaceId ?? ''}
              onChange={(e) => {
                const id = e.target.value;
                void update((s) => withSelectedWorkspace(s, profile.id, id));
              }}
              data-testid="workspace-select"
            >
              {workspaceMissing ? <option value="">—</option> : null}
              {workspaceList.map((w) => (
                <option key={w.id} value={w.id} disabled={w.status !== 'active'}>
                  {w.name || w.id}
                  {w.status === 'suspended' ? ` (${t('header.workspaceSuspended')})` : w.status === 'not_ready' ? ` (${t('header.workspaceNotReady')})` : ''}
                </option>
              ))}
            </select>
          ) : null}
          {agentList.length ? (
            <AgentPicker
              agents={agentList}
              value={agentKey}
              disabled={busy}
              onChange={(key) => {
                if (!workspaceId) return;
                void update((s) => withWorkspaceSelection(s, profile.id, workspaceId, (cur) => ({ ...cur, agentKey: key })));
              }}
            />
          ) : null}
        </div>
        {workspaces.error ? (
          <p className="notice notice-error" role="alert">
            {errorText(t, isApiError(workspaces.error) ? workspaces.error.code : 'runtime_request_failed')}{' '}
            <button type="button" className="link" onClick={workspaces.reload}>
              {t('app.retry')}
            </button>
          </p>
        ) : null}
        {workspaces.data && workspaceList.length === 0 ? <p className="notice">{t('header.noWorkspaces')}</p> : null}
        {workspaceMissing ? <p className="notice notice-warn">{t('error.not_found')}</p> : null}
        {agents.error ? (
          <p className="notice notice-error" role="alert">
            {errorText(t, isApiError(agents.error) ? agents.error.code : 'runtime_request_failed')}{' '}
            <button type="button" className="link" onClick={agents.reload}>
              {t('app.retry')}
            </button>
          </p>
        ) : null}
        {agents.data && agentList.length === 0 ? <p className="notice">{t('header.noAgents')}</p> : null}
      </header>

      {browserControl.state ? <BrowserActivity state={browserControl.state} call={browserControl.call} onHandoffDone={onHandoffDone} /> : null}

      <main className="chat-main">
        {agentKey && workspaceId ? (
          <MessageList state={chat.state} agentName={agentName} respond={respond} deweeUrl={deweeUrl} display={display} filesOrigin={profile.kind === 'gateway' ? profile.origin : undefined} onRetry={(message) => void chat.retry(message)} onLoadOlder={() => void chat.loadOlder()} onReload={() => void chat.reload()} onShowSessions={() => {
            sessions.reload();
            setShowSessions(true);
          }} />
        ) : agents.loading || workspaces.loading ? (
          <div className="stack pad">
            <div className="skeleton" style={{ height: 40 }} />
            <div className="skeleton" style={{ height: 64 }} />
          </div>
        ) : null}
      </main>

      {agentKey && workspaceId && (settings.prefs.pageContext || pageContextSupported) ? <PageContextChip controls={pageContext} onTurnOn={turnOnPageContext} /> : null}
      {recorderEnabled ? <RecorderBar key={workspaceId} recorder={recorder} onSave={saveRecipe} /> : null}
      {agentKey && workspaceId ? (
        <Composer
          ref={composerRef}
          agentName={agentName}
          busy={busy}
          draft={composerDraft}
          onDraftTaken={onDraftTaken}
          draftKey={draftKey({ profileId, workspaceId, agentKey, sessionKey })}
          // Text typed in a new chat while its first reply streams stays in the box when the session key arrives.
          draftContinuesFrom={sessionKey !== undefined && adoptedSession === sessionKey ? draftKey({ profileId, workspaceId, agentKey }) : undefined}
          tools={
            // One click to share the front tab, once the relay is connected and nothing is paused.
            browserControl.state?.mode === 'ready' && browserControl.state.connection === 'connected' && browserControl.state.control === 'active' ? (
              <ShareTabChip state={browserControl.state} agent={agent} call={browserControl.call} />
            ) : null
          }
          disabled={chat.state.phase === 'reconciling' || chat.state.phase === 'loading'}
          onFocus={pageContext.refresh}
          shortcuts={shortcuts}
          // Frozen here, at Send: what the chip showed is what goes, and only with this message.
          onSend={(text) => chat.send(text, pageContext.take())}
          onStop={() => void chat.stop()}
        />
      ) : null}
      </div>

      {drawerOpen ? (
        <div className="drawer" id="session-drawer" role="dialog" aria-modal="true" aria-label={t('sessions.title')}>
          <div className="drawer-scrim" aria-hidden="true" onClick={closeDrawer} />
          <SessionList
            state={sessions}
            current={sessionKey}
            busy={busy}
            onSelect={(key) => {
              setSession(key);
              drawerReturn.current = 'composer';
              setShowSessions(false);
            }}
            onNew={newChat}
            onClose={closeDrawer}
            onMore={sessions.more}
            canLoadMore={sessions.hasMore}
            loadingMore={sessions.loadingMore}
            onRetry={sessions.reload}
          />
        </div>
      ) : null}

      {browserOpen ? (
        <div className="drawer" id="browser-drawer" role="dialog" aria-modal="true" aria-label={t('browser.title')}>
          <div className="drawer-scrim" aria-hidden="true" onClick={closeBrowser} />
          {browserControl.state || !browserEnabled ? (
            <BrowserControlDrawer
              state={browserControl.state}
              agents={agentList}
              agent={agent}
              profileId={profile.id}
              cloudProfile={profile.kind === 'cloud'}
              call={browserControl.call}
              onClose={closeBrowser}
              onTurnOn={() => setBrowserPref(true)}
              onTurnOff={() => setBrowserPref(false)}
              onHandoffDone={onHandoffDone}
            />
          ) : (
            <section className="browser-panel" aria-busy="true">
              <div className="skeleton" style={{ height: 36 }} />
              <div className="skeleton" style={{ height: 64 }} />
            </section>
          )}
        </div>
      ) : null}
    </div>
  );
}
