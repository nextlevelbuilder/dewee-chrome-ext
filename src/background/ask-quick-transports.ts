/**
 * The two ways the worker runs a quick action: the server's stateless `quick/run`, and, for a
 * generate action on a server without it, one chat message. Both only turn server events into the
 * events the page is sent; neither makes a result up.
 */
import type { DeweeClient } from '@/api/dewee-client';
import { isApiError } from '@/api/errors';
import { evaluatePolicyVerdict } from '@/protocol/policy-compiler';
import type { RenderedPrompt } from '@/protocol/quick-action-prompt';
import type { ActionExecution } from '@/protocol/quick-actions';
import { chatFallbackMessage } from '@/protocol/quick-chat-fallback';
import type { QuickErrorCode, QuickPortEvent } from '@/protocol/quick-port';
import type { QuickRunEvent, QuickRunRequest } from '@/protocol/quick-run';
import { describeDecision, toPolicyAnswers } from '@/protocol/quick-run-request';

/** Longest answer passed to the page; the stream is cut there. */
export const QUICK_OUTPUT_MAX = 60_000;

export type QuickClient = Pick<DeweeClient, 'agents' | 'streamChat' | 'abort' | 'quickRun'>;

function errorCode(error: unknown): { code: QuickErrorCode; retryAfterSeconds?: number } {
  if (!isApiError(error)) return { code: 'run_failed' };
  if (error.code === 'not_connected' || error.code === 'profile_not_found') return { code: 'not_connected' };
  if (error.status === 401) return { code: 'unauthenticated' };
  if (error.status === 403) return { code: 'forbidden' };
  if (error.status === 429) return { code: 'rate_limited', ...(error.retryAfterSeconds ? { retryAfterSeconds: error.retryAfterSeconds } : {}) };
  if (error.status === 0 && !error.afterResponse) return { code: 'network_error' };
  return { code: 'run_failed' };
}

export interface Run {
  controller: AbortController;
  /** Set once the server named the conversation, so Stop can end the run there too. */
  stopOnServer?: () => void;
}

/** What one run needs once the action, the connection and the workspace are settled. */
export interface RunContext {
  run: Run;
  runId: string;
  client: QuickClient;
  workspaceId: string;
  /** The agent the person last used in this workspace, if any. */
  agentKey?: string;
  prompt: RenderedPrompt;
  emit(event: QuickPortEvent): void;
  fail(code: QuickErrorCode, retryAfterSeconds?: number): void;
}

/** A `quick.error` frame as a code the page can explain. Anything unnamed is a plain failure. */
function frameErrorCode(event: Extract<QuickRunEvent, { type: 'quick.error' }>): QuickErrorCode {
  if (event.code === 'decision_unavailable') return 'decision_unavailable';
  if (event.code === 'forbidden') return 'forbidden';
  if (event.code === 'rate_limited' || event.cause === 'provider_rate_limited') return 'rate_limited';
  return 'run_failed';
}

/**
 * One action over `quick/run`. Resolves false when the server has no such endpoint and nothing was
 * sent to the page yet, so the caller may fall back; true once the run ended one way or another.
 */
export async function runQuick(context: RunContext, execution: ActionExecution, body: QuickRunRequest): Promise<boolean> {
  const { run, runId, client, emit, fail } = context;
  const signal = run.controller.signal;
  let text = '';
  let started = false;
  try {
    for await (const event of client.quickRun(context.workspaceId, body, signal)) {
      switch (event.type) {
        case 'quick.started':
          if (!started) emit({ type: 'quick.started', runId, mode: body.mode, transport: 'quick_run' });
          started = true;
          break;
        case 'quick.guard':
          emit({ type: 'quick.guard', runId, status: event.status, ...(event.confidence !== undefined ? { confidence: event.confidence } : {}), confirmationRequired: event.confirmationRequired });
          break;
        case 'message.delta': {
          if (body.mode !== 'quick_generate') break;
          const delta = event.delta.slice(0, QUICK_OUTPUT_MAX - text.length);
          text += delta;
          if (delta) emit({ type: 'message.delta', runId, delta });
          if (text.length >= QUICK_OUTPUT_MAX) {
            run.controller.abort();
            emit({ type: 'message.completed', runId, text, truncated: true });
            return true;
          }
          break;
        }
        case 'message.completed':
          if (body.mode !== 'quick_generate') fail('run_failed');
          else emit({ type: 'message.completed', runId, text: (event.text || text).slice(0, QUICK_OUTPUT_MAX), ...(event.truncated ? { truncated: true as const } : {}) });
          return true;
        case 'quick.decision':
          if (execution.kind === 'policy_decision') {
            const { verdict, ...result } = evaluatePolicyVerdict(execution, toPolicyAnswers(event.answers));
            emit({ type: 'quick.verdict', runId, ...result, verdict: verdict ? { label: verdict.label, icon: verdict.icon, tone: verdict.tone } : null, metricLabel: execution.metricLabel });
          } else if (execution.kind === 'decision') {
            emit({ type: 'message.completed', runId, text: describeDecision(execution.questions, event.answers) });
          } else fail('run_failed');
          return true;
        case 'quick.memorized':
          if (body.mode === 'memorize') emit({ type: 'quick.memorized', runId });
          else fail('run_failed');
          return true;
        case 'quick.stopped':
          emit({ type: 'quick.stopped', runId });
          return true;
        case 'quick.error':
          fail(frameErrorCode(event), event.retryAfterSeconds);
          return true;
      }
    }
    // The stream closed without saying how the run ended.
    if (signal.aborted) emit({ type: 'quick.stopped', runId });
    else fail('run_failed');
    return true;
  } catch (error) {
    if (signal.aborted) emit({ type: 'quick.stopped', runId });
    else if (isApiError(error) && error.status === 404) return false;
    // A Gateway from before follow-ups refuses the unknown `history` field: say it cannot do that.
    else if (body.history && isApiError(error) && error.status === 400) fail('quick_run_unavailable');
    else {
      const { code, retryAfterSeconds } = errorCode(error);
      fail(code, retryAfterSeconds);
    }
    return true;
  }
}

/** A generate action as one chat message, for a server without `quick/run`. It leaves a conversation behind. */
export async function runOverChat(context: RunContext): Promise<void> {
  const { run, runId, client, workspaceId, emit, fail } = context;
  const signal = run.controller.signal;
  try {
    let agentKey = context.agentKey;
    if (!agentKey) {
      const directory = await client.agents(workspaceId);
      agentKey = directory.super_agent_key ?? directory.agents.find((agent) => agent.is_super)?.key ?? directory.agents[0]?.key;
    }
    if (signal.aborted) return emit({ type: 'quick.stopped', runId });
    if (!agentKey) return fail('no_agent');
    emit({ type: 'quick.started', runId, mode: 'quick_generate', transport: 'chat_stream' });
    let text = '';
    for await (const event of client.streamChat(workspaceId, { agent_key: agentKey, message: chatFallbackMessage(context.prompt) }, signal)) {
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
          return emit({ type: 'message.completed', runId, text, truncated: true });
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
