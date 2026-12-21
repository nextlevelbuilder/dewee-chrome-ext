/**
 * The wire contract of `POST /workspaces/{id}/quick/run` (docs/api-contract.md): the request body
 * and the Server-Sent Events it answers with. One stateless action over content the person chose
 * on a web page; nothing is written to chat history.
 *
 * Frames are parsed strictly on the fields the extension acts on and leniently on extra keys, so a
 * server that adds a field does not break a run. A frame that does not fit is dropped, never
 * guessed at.
 */
import { z } from 'zod';
import type { RawSseFrame } from './chat-events';
import { QUICK_ACTION_LIMITS as LIMITS } from './quick-action-limits';
import { MODEL_TIERS, QUESTION_TYPES } from './quick-actions';
import { GUARD_STATUSES, QUICK_MODES, type GuardStatus } from './quick-port';

export type QuickRunMode = (typeof QUICK_MODES)[number];

const questionText = z.string().min(1).max(LIMITS.questionInstructions);
const criterion = z.string().min(1).max(LIMITS.questionCriteria);

/** A System One question as the server takes it. `choice` maps an option key to its description. */
const wireQuestionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('noul'), instructions: questionText, criteria: z.strictObject({ true: criterion, false: criterion }) }),
  z.strictObject({ type: z.literal('choice'), instructions: questionText, criteria: z.record(z.string().min(1).max(64), criterion.nullable()) }),
  z.strictObject({ type: z.literal('score'), instructions: questionText, criteria: z.array(criterion).min(2).max(LIMITS.questionOptions) }),
]);
export type WireQuestion = z.infer<typeof wireQuestionSchema>;
export type WireQuestions = Record<string, WireQuestion>;

const contextSchema = z.strictObject({
  selection: z.string().max(LIMITS.selection).optional(),
  surrounding: z.string().max(LIMITS.surrounding).optional(),
  input: z.strictObject({ value: z.string().max(LIMITS.inputValue), label: z.string().max(LIMITS.inputLabel).optional(), placeholder: z.string().max(LIMITS.inputLabel).optional() }).optional(),
  element_summary: z.string().max(LIMITS.elementSummary).optional(),
  media_urls: z.array(z.string().max(LIMITS.url)).max(LIMITS.mediaUrls).optional(),
  page: z.strictObject({ title: z.string().max(LIMITS.pageTitle).optional(), url: z.string().max(LIMITS.url).optional() }).optional(),
});

/**
 * The request body. Each mode may carry only its own fields, because the server refuses the rest:
 * questions belong to `decision`, the model tier and the agent to the other two, and the
 * confirmation of flagged content to `memorize`.
 */
export const quickRunRequestSchema = z
  .strictObject({
    mode: z.enum(QUICK_MODES),
    instruction: z.string().min(1).max(LIMITS.instruction).optional(),
    system_hint: z.string().min(1).max(LIMITS.systemHint).optional(),
    model_tier: z.enum(MODEL_TIERS).optional(),
    agent_key: z.string().min(1).max(100).optional(),
    context: contextSchema,
    decision_questions: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), wireQuestionSchema).optional(),
    confirmed_injection_override: z.literal(true).optional(),
    /** Earlier turns of a follow-up, oldest first, alternating user and assistant and ending with assistant. */
    history: z
      .array(z.strictObject({ role: z.enum(['user', 'assistant']), content: z.string().min(1).max(LIMITS.historyAnswer) }))
      .min(2)
      .max(LIMITS.historyTurns)
      .optional(),
  })
  .superRefine((body, ctx) => {
    const refuse = (field: string) => ctx.addIssue({ code: 'custom', message: `${field}_not_allowed_for_${body.mode}`, path: [field] });
    const questions = Object.keys(body.decision_questions ?? {}).length;
    if (body.mode === 'decision') {
      if (questions < 1 || questions > LIMITS.questions) ctx.addIssue({ code: 'custom', message: 'question_count', path: ['decision_questions'] });
      if (body.model_tier !== undefined) refuse('model_tier');
      if (body.agent_key !== undefined) refuse('agent_key');
    } else if (body.decision_questions !== undefined) refuse('decision_questions');
    if (body.history !== undefined) {
      if (body.mode !== 'quick_generate') refuse('history');
      const ordered = body.history.length % 2 === 0 && body.history.every((turn, i) => turn.role === (i % 2 === 0 ? 'user' : 'assistant') && (turn.role === 'assistant' || turn.content.length <= LIMITS.instruction));
      const total = body.history.reduce((sum, turn) => sum + turn.content.length, 0);
      if (!ordered || total > LIMITS.historyTotal) ctx.addIssue({ code: 'custom', message: 'history_shape', path: ['history'] });
    }
    if (body.mode === 'quick_generate' && body.instruction === undefined) ctx.addIssue({ code: 'custom', message: 'instruction_required', path: ['instruction'] });
    if (body.mode !== 'memorize' && body.confirmed_injection_override !== undefined) refuse('confirmed_injection_override');
  });
export type QuickRunRequest = z.infer<typeof quickRunRequestSchema>;

/** One answer of a decision. `probability` is P(yes); `score` is the position on the rubric, from 0. */
export type QuickDecisionAnswer =
  | { type: 'noul'; probability: number }
  | { type: 'choice'; option: string; confidence?: number; probabilities?: Record<string, number> }
  | { type: 'score'; score: number; confidence?: number; probabilities?: Record<string, number>; legend?: Record<string, string> };

export type QuickRunEvent =
  | { type: 'quick.started'; mode: QuickRunMode; requestId?: string; agentKey?: string; model?: string }
  | { type: 'quick.guard'; status: GuardStatus; confidence?: number; enforced?: boolean; reason?: string; confirmationRequired: boolean }
  | { type: 'message.delta'; delta: string }
  /** `truncated`: the model stopped at its output budget, so the answer ends mid-way. */
  | { type: 'message.completed'; text: string; truncated?: true }
  | { type: 'quick.decision'; model?: string; answers: Record<string, QuickDecisionAnswer>; unanswered: string[] }
  | { type: 'quick.memorized'; id?: string; agentKey?: string; path?: string }
  | { type: 'quick.stopped'; reason?: string }
  | { type: 'quick.error'; code: string; reason?: string; cause?: string; retryAfterSeconds?: number };

export const QUICK_RUN_EVENTS = ['quick.started', 'quick.guard', 'message.delta', 'message.completed', 'quick.decision', 'quick.memorized', 'quick.stopped', 'quick.error'] as const;

const str = z.string().max(200).optional().catch(undefined);
const unit = z.number().min(0).max(1);
const optionalUnit = unit.optional().catch(undefined);

const started = z.object({ mode: z.enum(QUICK_MODES), request_id: str, run_id: str, agent_key: str, model: str });
const guard = z.object({ status: z.enum(GUARD_STATUSES), confidence: optionalUnit, enforced: z.boolean().optional().catch(undefined), reason: str, confirmation_required: z.boolean() });
const delta = z.object({ delta: z.string() });
/** The Gateway sends the chat stream's `message` object; a bare `text` is read too. */
const completed = z.object({ message: z.object({ content: z.string() }).optional().catch(undefined), text: z.string().optional().catch(undefined), truncated: z.boolean().optional().catch(undefined) });
const decision = z.object({ model: str, answers: z.record(z.string(), z.unknown()), unanswered: z.array(z.string().max(64)).max(LIMITS.questions).optional().catch(undefined) });
const memorized = z.object({ id: str, agent_key: str, path: z.string().max(500).optional().catch(undefined) });
const stopped = z.object({ reason: str });
const failed = z.object({ code: z.string().min(1).max(80), reason: str, cause: str, retry_after_seconds: z.number().int().positive().max(3600).optional().catch(undefined) });

/** `value` is the Gateway's field; the per-type names (`probability`, `option`, `score`) are read too. */
const answer = z.object({
  type: z.enum(QUESTION_TYPES),
  value: z.union([z.number(), z.string()]).optional(),
  probability: z.number().optional(),
  option: z.string().optional(),
  score: z.number().optional(),
  confidence: optionalUnit,
  probabilities: z.record(z.string().max(64), unit).optional().catch(undefined),
  legend: z.record(z.string().max(64), z.string().max(LIMITS.questionCriteria)).optional().catch(undefined),
});

function parseAnswer(raw: unknown): QuickDecisionAnswer | null {
  const parsed = answer.safeParse(raw);
  if (!parsed.success) return null;
  const { type, value, confidence, probabilities, legend } = parsed.data;
  const extras = { ...(confidence !== undefined ? { confidence } : {}), ...(probabilities ? { probabilities } : {}) };
  if (type === 'noul') {
    const probability = typeof value === 'number' ? value : parsed.data.probability;
    return probability !== undefined && unit.safeParse(probability).success ? { type, probability } : null;
  }
  if (type === 'choice') {
    const option = typeof value === 'string' ? value : parsed.data.option;
    return option && option.length <= 64 ? { type, option, ...extras } : null;
  }
  const score = typeof value === 'number' ? value : parsed.data.score;
  return score !== undefined && Number.isFinite(score) && score >= 0 && score <= LIMITS.questionOptions ? { type, score, ...extras, ...(legend ? { legend } : {}) } : null;
}

const isQuickEvent = (event: string): event is (typeof QUICK_RUN_EVENTS)[number] => (QUICK_RUN_EVENTS as readonly string[]).includes(event);

/** Maps one SSE frame to an event; null for an unknown event name or a payload outside the contract. */
export function mapQuickFrame(frame: RawSseFrame): QuickRunEvent | null {
  if (!isQuickEvent(frame.event)) return null;
  let payload: unknown;
  try {
    payload = frame.data ? JSON.parse(frame.data) : {};
  } catch {
    return null;
  }
  switch (frame.event) {
    case 'quick.started': {
      const p = started.safeParse(payload);
      if (!p.success) return null;
      const requestId = p.data.request_id ?? p.data.run_id;
      return { type: 'quick.started', mode: p.data.mode, ...(requestId ? { requestId } : {}), ...(p.data.agent_key ? { agentKey: p.data.agent_key } : {}), ...(p.data.model ? { model: p.data.model } : {}) };
    }
    case 'quick.guard': {
      const p = guard.safeParse(payload);
      if (!p.success) return null;
      const { status, confidence, enforced, reason, confirmation_required } = p.data;
      return { type: 'quick.guard', status, ...(confidence !== undefined ? { confidence } : {}), ...(enforced !== undefined ? { enforced } : {}), ...(reason ? { reason } : {}), confirmationRequired: confirmation_required };
    }
    case 'message.delta': {
      const p = delta.safeParse(payload);
      return p.success ? { type: 'message.delta', delta: p.data.delta } : null;
    }
    case 'message.completed': {
      const p = completed.safeParse(payload);
      return p.success ? { type: 'message.completed', text: p.data.message?.content ?? p.data.text ?? '', ...(p.data.truncated ? { truncated: true as const } : {}) } : null;
    }
    case 'quick.decision': {
      const p = decision.safeParse(payload);
      if (!p.success || Object.keys(p.data.answers).length > LIMITS.questions) return null;
      const answers: Record<string, QuickDecisionAnswer> = {};
      const unanswered = new Set(p.data.unanswered ?? []);
      for (const [id, raw] of Object.entries(p.data.answers)) {
        const parsed = parseAnswer(raw);
        if (parsed) answers[id] = parsed;
        else unanswered.add(id);
      }
      return { type: 'quick.decision', ...(p.data.model ? { model: p.data.model } : {}), answers, unanswered: [...unanswered].filter((id) => !Object.hasOwn(answers, id)) };
    }
    case 'quick.memorized': {
      const p = memorized.safeParse(payload);
      if (!p.success) return null;
      return { type: 'quick.memorized', ...(p.data.id ? { id: p.data.id } : {}), ...(p.data.agent_key ? { agentKey: p.data.agent_key } : {}), ...(p.data.path ? { path: p.data.path } : {}) };
    }
    case 'quick.stopped': {
      const p = stopped.safeParse(payload);
      return p.success ? { type: 'quick.stopped', ...(p.data.reason ? { reason: p.data.reason } : {}) } : null;
    }
    case 'quick.error': {
      const p = failed.safeParse(payload);
      if (!p.success) return null;
      const { code, reason, cause, retry_after_seconds } = p.data;
      return { type: 'quick.error', code, ...(reason ? { reason } : {}), ...(cause ? { cause } : {}), ...(retry_after_seconds ? { retryAfterSeconds: retry_after_seconds } : {}) };
    }
  }
}

/** The frame after which the server sends nothing more. */
export function isQuickRunTerminal(event: QuickRunEvent): boolean {
  return event.type === 'message.completed' || event.type === 'quick.decision' || event.type === 'quick.memorized' || event.type === 'quick.stopped' || event.type === 'quick.error';
}
