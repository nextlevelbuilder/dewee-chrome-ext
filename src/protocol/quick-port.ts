/**
 * The port between the "Ask Dewee" page script and the service worker for one quick action.
 *
 * The page sends what the person chose (an action id or a typed prompt, parameter values and the
 * page context it collected) and the worker answers with events. The request is made in the worker,
 * so no credential, profile, workspace id or server address ever travels over this port. Event
 * names follow the Gateway's `quick/run` stream, so the worker can pass that stream through once
 * the server has it.
 */
import { z } from 'zod';
import { QUICK_ACTION_LIMITS as LIMITS } from './quick-action-limits';
import { RULE_WEIGHTS, VERDICT_ICONS, VERDICT_TONES } from './quick-actions';

export const QUICK_PORT = 'ask-quick-action';
/** Largest message the worker reads from the page, as JSON characters. */
export const QUICK_MESSAGE_MAX = 256 * 1024;
/** Runs one tab may start in `QUICK_RATE_WINDOW_MS`, and at the same time. */
export const QUICK_RATE_MAX = 12;
export const QUICK_RATE_WINDOW_MS = 60_000;
export const QUICK_CONCURRENT_MAX = 3;

const runId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const actionId = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);

/** What the page collected. The page title and address are not here: the worker reads them from the tab. */
const contextSchema = z.strictObject({
  selection: z.string().max(LIMITS.selection).optional(),
  surroundingText: z.string().max(LIMITS.surrounding).optional(),
  input: z.strictObject({ value: z.string().max(LIMITS.inputValue), label: z.string().max(LIMITS.inputLabel).optional(), placeholder: z.string().max(LIMITS.inputLabel).optional() }).optional(),
  elementSummary: z.string().max(LIMITS.elementSummary).optional(),
  mediaUrls: z.array(z.string().max(LIMITS.url)).max(LIMITS.mediaUrls).optional(),
});
export type QuickPortContext = z.infer<typeof contextSchema>;

const runSchema = z
  .strictObject({
    type: z.literal('run'),
    runId,
    /** A stored action, looked up again in the worker. */
    actionId: actionId.optional(),
    /** A prompt typed into the menu; runs as a one-off generate action. */
    customPrompt: z.string().trim().min(1).max(LIMITS.instruction).optional(),
    params: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), z.string().max(LIMITS.paramValue)).optional(),
    context: contextSchema,
    /** The person pressed "Continue anyway" on a prompt-injection warning for this content. */
    confirmedInjectionOverride: z.boolean().optional(),
    /**
     * A follow-up typed in the result card: the earlier answers and questions after the action's own
     * instruction, oldest first (answer, question, answer, …), then the new question.
     */
    followUp: z
      .strictObject({
        turns: z.array(z.string().trim().min(1).max(LIMITS.historyAnswer)).min(1).max(LIMITS.historyTurns - 1),
        question: z.string().trim().min(1).max(LIMITS.instruction),
      })
      .optional(),
  })
  .refine((run) => (run.actionId === undefined) !== (run.customPrompt === undefined), { message: 'one_of_action_or_prompt' })
  .refine((run) => Object.keys(run.params ?? {}).length <= LIMITS.params, { message: 'too_many_params' });
export type QuickRunMessage = z.infer<typeof runSchema>;

const stopSchema = z.strictObject({ type: z.literal('stop'), runId });

export const quickPortRequestSchema = z.union([runSchema, stopSchema]);
export type QuickPortRequest = z.infer<typeof quickPortRequestSchema>;

/** Parses one message from the page; null for anything oversized or not in the contract. */
export function parseQuickPortRequest(message: unknown): QuickPortRequest | null {
  let size: number;
  try {
    size = JSON.stringify(message)?.length ?? 0;
  } catch {
    return null;
  }
  if (size === 0 || size > QUICK_MESSAGE_MAX) return null;
  const parsed = quickPortRequestSchema.safeParse(message);
  return parsed.success ? parsed.data : null;
}

export const QUICK_MODES = ['quick_generate', 'decision', 'memorize'] as const;
export const GUARD_STATUSES = ['clean', 'suspicious', 'malicious', 'skipped'] as const;
export type GuardStatus = (typeof GUARD_STATUSES)[number];

/**
 * Why a run did not produce a result. `quick_run_unavailable`: the action needs the server's
 * `quick/run` endpoint, which this connection does not have; nothing is made up in its place.
 */
export const QUICK_ERROR_CODES = [
  'ask_disabled',
  'not_connected',
  'no_workspace',
  'no_agent',
  'action_unavailable',
  'unsupported_action',
  'quick_run_unavailable',
  'decision_unavailable',
  'rate_limited',
  'too_many_runs',
  'forbidden',
  'unauthenticated',
  'network_error',
  'run_failed',
] as const;
export type QuickErrorCode = (typeof QUICK_ERROR_CODES)[number];

const verdictRule = z.strictObject({
  id: z.string(),
  text: z.string(),
  weight: z.enum(RULE_WEIGHTS),
  probabilityPercent: z.number().min(0).max(100).nullable(),
  matched: z.boolean(),
});

export const quickVerdictSchema = z.strictObject({
  type: z.literal('quick.verdict'),
  runId,
  /** `null`: no question was answered, so there is no number to show. */
  ratioPercent: z.number().int().min(0).max(100).nullable(),
  verdict: z.strictObject({ label: z.string(), icon: z.enum(VERDICT_ICONS), tone: z.enum(VERDICT_TONES) }).nullable(),
  metricLabel: z.string(),
  confidence: z.number().min(0).max(1),
  answeredRules: z.number().int().min(0),
  totalRules: z.number().int().min(0),
  breakdown: z.array(verdictRule).max(LIMITS.policyRules),
});
export type QuickVerdict = z.infer<typeof quickVerdictSchema>;

export const quickGuardSchema = z.strictObject({
  type: z.literal('quick.guard'),
  runId,
  status: z.enum(GUARD_STATUSES),
  confidence: z.number().min(0).max(1).optional(),
  confirmationRequired: z.boolean(),
});
export type QuickGuard = z.infer<typeof quickGuardSchema>;

export const quickPortEventSchema = z.discriminatedUnion('type', [
  /** `transport` tells the page how the run is made: `chat_stream` leaves a conversation in the side panel. */
  z.strictObject({ type: z.literal('quick.started'), runId, mode: z.enum(QUICK_MODES), transport: z.enum(['quick_run', 'chat_stream']) }),
  quickGuardSchema,
  z.strictObject({ type: z.literal('message.delta'), runId, delta: z.string() }),
  z.strictObject({ type: z.literal('message.completed'), runId, text: z.string(), truncated: z.literal(true).optional() }),
  quickVerdictSchema,
  z.strictObject({ type: z.literal('quick.memorized'), runId }),
  z.strictObject({ type: z.literal('quick.stopped'), runId }),
  z.strictObject({ type: z.literal('quick.error'), runId, code: z.enum(QUICK_ERROR_CODES), retryAfterSeconds: z.number().int().positive().max(3600).optional() }),
]);
export type QuickPortEvent = z.infer<typeof quickPortEventSchema>;

export const isQuickTerminal = (event: QuickPortEvent): boolean =>
  event.type === 'message.completed' || event.type === 'quick.verdict' || event.type === 'quick.memorized' || event.type === 'quick.stopped' || event.type === 'quick.error';

/** Messages the page script sends with `runtime.sendMessage` while the click still counts as a gesture. */
export const askOpenOptionsSchema = z.strictObject({ type: z.literal('ask.openOptions') });
export const askOpenSidePanelSchema = z.strictObject({
  type: z.literal('ask.openSidePanelWithContext'),
  /** The selected text or the description of the chosen element, quoted in the composer. Absent: the panel just opens. */
  text: z.string().trim().min(1).max(LIMITS.selection * 2).optional(),
});
export type AskOpenSidePanel = z.infer<typeof askOpenSidePanelSchema>;

/** Messages the worker sends to the top frame of a tab when a context menu item is chosen. */
export const askMenuMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ask.openAtContextTarget') }),
  z.strictObject({ type: z.literal('ask.runAtContextTarget'), actionId }),
]);
export type AskMenuMessage = z.infer<typeof askMenuMessageSchema>;
