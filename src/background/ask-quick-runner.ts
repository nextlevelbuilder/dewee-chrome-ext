/**
 * Runs one "Ask Dewee" quick action for a web page. The page script connects a port and names an
 * action; the request to Dewee is made here, with the credential that never leaves the worker, and
 * only result events go back.
 *
 * Until the server has `quick/run`, a generate action is sent as one chat message (it leaves a
 * conversation in the side panel, and the page is told so with `transport: 'chat_stream'`).
 * Decision and memorize actions need `quick/run`: they answer `quick_run_unavailable`, and no
 * result is made up.
 */
import { baseUrlFor } from '@/api/client-factory';
import { DeweeClient } from '@/api/dewee-client';
import { isApiError } from '@/api/errors';
import { chatFallbackMessage } from '@/protocol/quick-chat-fallback';
import { renderActionPrompt } from '@/protocol/quick-action-prompt';
import { resolveQuickActions } from '@/protocol/quick-action-registry';
import { siteAllows, type CustomAction } from '@/protocol/quick-actions';
import {
  parseQuickPortRequest,
  QUICK_CONCURRENT_MAX,
  QUICK_PORT,
  QUICK_RATE_MAX,
  QUICK_RATE_WINDOW_MS,
  type QuickErrorCode,
  type QuickPortEvent,
  type QuickRunMessage,
} from '@/protocol/quick-port';
import { resolveLocale } from '@/shared/locale';
import { activeProfile, loadSettings, type Profile } from '@/shared/settings';
import { hostOf, isAskActive, isFromWebPage } from './ask-selection';
import { authorizationFor, renewFor } from './token-manager';

/** Longest answer passed to the page; the stream is cut there. */
export const QUICK_OUTPUT_MAX = 60_000;

type QuickClient = Pick<DeweeClient, 'agents' | 'streamChat' | 'abort'>;

export interface QuickRunnerDeps {
  createClient(profile: Profile): QuickClient;
  now(): number;
}

/** The worker's own client: credentials are read here, and a Cloud token is renewed here, single flight. */
function workerClient(profile: Profile): QuickClient {
  return new DeweeClient({
    baseUrl: baseUrlFor(profile),
    auth: {
      authorization: () => authorizationFor(profile.id),
      async renew() {
        try {
          await renewFor(profile.id);
          return true;
        } catch (error) {
          if (isApiError(error) && error.status === 401) return false;
          throw error;
        }
      },
    },
  });
}

const defaults: QuickRunnerDeps = { createClient: workerClient, now: Date.now };

/** Start times of each tab's recent runs, and how many are running now. */
const recent = new Map<number, number[]>();
const running = new Map<number, number>();

/** Forgets a closed tab's counters. */
export function forgetQuickTab(tabId: number): void {
  recent.delete(tabId);
  running.delete(tabId);
}

function admit(tabId: number, now: number): QuickErrorCode | null {
  if ((running.get(tabId) ?? 0) >= QUICK_CONCURRENT_MAX) return 'too_many_runs';
  const kept = (recent.get(tabId) ?? []).filter((at) => now - at < QUICK_RATE_WINDOW_MS);
  if (kept.length >= QUICK_RATE_MAX) {
    recent.set(tabId, kept);
    return 'rate_limited';
  }
  recent.set(tabId, [...kept, now]);
  return null;
}

function errorCode(error: unknown): { code: QuickErrorCode; retryAfterSeconds?: number } {
  if (!isApiError(error)) return { code: 'run_failed' };
  if (error.code === 'not_connected' || error.code === 'profile_not_found') return { code: 'not_connected' };
  if (error.status === 401) return { code: 'unauthenticated' };
  if (error.status === 403) return { code: 'forbidden' };
  if (error.status === 429) return { code: 'rate_limited', ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}) };
  if (error.status === 0 && !error.afterResponse) return { code: 'network_error' };
  return { code: 'run_failed' };
}

/** A prompt typed into the menu, as an action that may use whatever the page script collected. */
function adHocAction(prompt: string): CustomAction {
  return {
    id: 'adhoc',
    name: 'adhoc',
    icon: 'sparkle',
    pinned: false,
    enabled: true,
    order: 0,
    triggers: ['page'],
    siteFilter: { mode: 'all', hosts: [] },
    context: { selection: true, surroundingText: true, inputField: true, elementSummary: true, mediaUrls: true, pageMeta: true },
    execution: { kind: 'quick_generate', promptTemplate: prompt, modelTier: 'fast', params: [] },
    output: 'popover',
    autoReplace: false,
  };
}

interface Run {
  controller: AbortController;
  /** Set once the server named the conversation, so Stop can end the run there too. */
  stopOnServer?: () => void;
}

async function execute(run: Run, message: QuickRunMessage, tab: chrome.tabs.Tab, emit: (event: QuickPortEvent) => void, deps: QuickRunnerDeps): Promise<void> {
  const { runId } = message;
  const fail = (code: QuickErrorCode, retryAfterSeconds?: number) => emit({ type: 'quick.error', runId, code, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) });
  const settings = await loadSettings();
  if (!isAskActive() || !settings.prefs.askOnSelection) return fail('ask_disabled');
  const profile = activeProfile(settings);
  if (!profile) return fail('not_connected');
  const selection = settings.selections[profile.id];
  const workspaceId = selection?.workspaceId;
  if (!workspaceId) return fail('no_workspace');

  // The action is looked up again here, by id, and judged against the tab's own address.
  let action: CustomAction | undefined;
  if (message.customPrompt !== undefined) action = adHocAction(message.customPrompt);
  else action = resolveQuickActions(settings.quickActions, resolveLocale(settings.prefs.locale)).find((candidate) => candidate.id === message.actionId);
  if (!action || !action.enabled || !siteAllows(action.siteFilter, hostOf(tab.url))) return fail('action_unavailable');
  const { execution } = action;
  if (execution.kind === 'agent') return fail('unsupported_action');
  if (execution.kind !== 'quick_generate') return fail('quick_run_unavailable');

  const { context } = message;
  const prompt = renderActionPrompt(action, message.params ?? {}, {
    selection: context.selection,
    surroundingText: context.surroundingText,
    input: context.input,
    elementSummary: context.elementSummary,
    mediaUrls: context.mediaUrls,
    page: { title: tab.title, url: tab.url },
  });

  const client = deps.createClient(profile);
  const signal = run.controller.signal;
  try {
    let agentKey = selection?.workspaces[workspaceId]?.agentKey;
    if (!agentKey) {
      const directory = await client.agents(workspaceId);
      agentKey = directory.super_agent_key ?? directory.agents.find((agent) => agent.is_super)?.key ?? directory.agents[0]?.key;
    }
    if (signal.aborted) return emit({ type: 'quick.stopped', runId });
    if (!agentKey) return fail('no_agent');
    emit({ type: 'quick.started', runId, mode: 'quick_generate', transport: 'chat_stream' });
    let text = '';
    for await (const event of client.streamChat(workspaceId, { agent_key: agentKey, message: chatFallbackMessage(prompt) }, signal)) {
      if (event.type === 'chat.started') {
        const sessionKey = event.sessionKey;
        const chatRunId = event.runId;
        const key = agentKey;
        if (sessionKey) run.stopOnServer = () => void client.abort(workspaceId, { session_key: sessionKey, ...(chatRunId ? { run_id: chatRunId } : {}), agent_key: key }).catch(() => undefined);
        if (signal.aborted) run.stopOnServer?.();
      } else if (event.type === 'message.delta') {
        const delta = event.delta.slice(0, QUICK_OUTPUT_MAX - text.length);
        text += delta;
        if (delta) emit({ type: 'message.delta', runId, delta });
        if (text.length >= QUICK_OUTPUT_MAX) {
          run.controller.abort();
          run.stopOnServer?.();
          return emit({ type: 'message.completed', runId, text });
        }
      } else if (event.type === 'message.completed') {
        return emit({ type: 'message.completed', runId, text: (event.content || text).slice(0, QUICK_OUTPUT_MAX) });
      } else if (event.type === 'chat.error') {
        return event.code === 'provider_rate_limited' ? fail('rate_limited', event.retryAfterSeconds) : fail('run_failed');
      } else if (event.type === 'chat.stopped') {
        return emit({ type: 'quick.stopped', runId });
      }
    }
    return signal.aborted ? emit({ type: 'quick.stopped', runId }) : fail('run_failed');
  } catch (error) {
    if (signal.aborted) return emit({ type: 'quick.stopped', runId });
    const { code, retryAfterSeconds } = errorCode(error);
    return fail(code, retryAfterSeconds);
  }
}

/**
 * Takes a port a page script opened. Anything but the quick-action port from the content script of
 * a top-level web page is disconnected. Returns whether the port was accepted.
 */
export function connectQuickPort(port: chrome.runtime.Port, deps: QuickRunnerDeps = defaults): boolean {
  const sender = port.sender;
  if (port.name !== QUICK_PORT || !sender || !isFromWebPage(sender) || sender.tab.id === undefined) {
    port.disconnect();
    return false;
  }
  const tab = sender.tab;
  const tabId = sender.tab.id;
  const runs = new Map<string, Run>();
  let open = true;
  const emit = (event: QuickPortEvent) => {
    if (!open) return;
    try {
      port.postMessage(event);
    } catch {
      open = false;
    }
  };
  const stop = (run: Run) => {
    run.controller.abort();
    run.stopOnServer?.();
  };

  port.onMessage.addListener((raw: unknown) => {
    const message = parseQuickPortRequest(raw);
    // Not in the contract: the port is closed rather than answered, so nothing can be probed through it.
    if (!message) return port.disconnect();
    if (message.type === 'stop') {
      const run = runs.get(message.runId);
      if (run) stop(run);
      return;
    }
    if (runs.has(message.runId)) return;
    const refused = admit(tabId, deps.now());
    if (refused) return emit({ type: 'quick.error', runId: message.runId, code: refused });
    const run: Run = { controller: new AbortController() };
    runs.set(message.runId, run);
    running.set(tabId, (running.get(tabId) ?? 0) + 1);
    void execute(run, message, tab, emit, deps)
      .catch(() => emit({ type: 'quick.error', runId: message.runId, code: 'run_failed' }))
      .finally(() => {
        runs.delete(message.runId);
        const left = (running.get(tabId) ?? 1) - 1;
        if (left > 0) running.set(tabId, left);
        else running.delete(tabId);
      });
  });
  // The tab closed, navigated or the person dismissed the result: nothing keeps running for it.
  port.onDisconnect.addListener(() => {
    open = false;
    for (const run of runs.values()) stop(run);
  });
  return true;
}
