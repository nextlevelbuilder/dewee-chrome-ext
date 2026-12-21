/**
 * Runs one "Ask Dewee" quick action for a web page. The page script connects a port and names an
 * action; the request to Dewee is made here, with the credential that never leaves the worker, and
 * only result events go back.
 *
 * Every action is sent to the server's stateless `quick/run` first. A server without it (an older
 * Gateway, or one with quick actions turned off) answers 404: a generate action is then sent as one
 * chat message instead (it leaves a conversation in the side panel, and the page is told so with
 * `transport: 'chat_stream'`), while decision and memorize actions answer `quick_run_unavailable`.
 * No result is ever made up.
 */
import { baseUrlFor } from '@/api/client-factory';
import { DeweeClient } from '@/api/dewee-client';
import { isApiError } from '@/api/errors';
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
import { buildQuickRunRequest } from '@/protocol/quick-run-request';
import { resolveLocale } from '@/shared/locale';
import { activeProfile, loadSettings, type Profile } from '@/shared/settings';
import { runOverChat, runQuick, type QuickClient, type Run, type RunContext } from './ask-quick-transports';
import { hostOf, isAskActive, isFromWebPage } from './ask-selection';
import { authorizationFor, renewFor } from './token-manager';

/**
 * How long a 404 from `quick/run` is remembered for a connection and workspace, so a server
 * without quick actions is not asked twice for every generate action. Short, and in memory only:
 * the server can turn quick actions on at any time.
 */
export const QUICK_RUN_RECHECK_MS = 60_000;

export { QUICK_OUTPUT_MAX } from './ask-quick-transports';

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

/** Connections and workspaces whose server answered 404 for `quick/run`, with the time to ask again. */
const withoutQuickRun = new Map<string, number>();

/** Forgets which servers had no `quick/run`. */
export function forgetQuickRunSupport(): void {
  withoutQuickRun.clear();
}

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

  const { context } = message;
  const prompt = renderActionPrompt(action, message.params ?? {}, {
    selection: context.selection,
    surroundingText: context.surroundingText,
    input: context.input,
    elementSummary: context.elementSummary,
    mediaUrls: context.mediaUrls,
    page: { title: tab.title, url: tab.url },
  });
  const agentKey = selection?.workspaces[workspaceId]?.agentKey;
  const body = buildQuickRunRequest(execution, prompt, { agentKey, confirmedInjectionOverride: message.confirmedInjectionOverride, followUp: message.followUp });
  if (!body) return fail('run_failed');

  const runContext: RunContext = { run, runId, client: deps.createClient(profile), workspaceId, agentKey, prompt, emit, fail };
  // Only a generate action has another way to run, so only it skips a server known to have no quick/run.
  const server = `${profile.id}\n${workspaceId}`;
  const canFallBack = execution.kind === 'quick_generate';
  if (!(canFallBack && (withoutQuickRun.get(server) ?? 0) > deps.now())) {
    if (await runQuick(runContext, execution, body)) return void withoutQuickRun.delete(server);
    // Remembered only from a generate run: a 404 for another mode may be about its agent, not the endpoint.
    if (canFallBack) withoutQuickRun.set(server, deps.now() + QUICK_RUN_RECHECK_MS);
  }
  // A chat message cannot carry the earlier turns, so a follow-up needs quick/run.
  if (!canFallBack || message.followUp) return fail('quick_run_unavailable');
  return runOverChat(runContext);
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
