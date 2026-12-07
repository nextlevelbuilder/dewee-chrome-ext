/**
 * Quality Gate Protocol (QGP) for connected-browser actions, contract 1, as Zod schemas: the
 * postconditions a `browser.command` may ask the extension to check, and the report it sends back
 * next to the action's result. See docs/qgp-browser-postconditions.md.
 *
 * It is negotiated at attach (`qgp_contract: 1`), off unless the person turned it on, and lives
 * beside the relay contract: no action, error code or result field of relay contract 1 or 2
 * changes. The Gateway side (nextlevelbuilder/dewee#1553) has no wire definition yet, so these
 * shapes are this extension's proposal (tests/contract-fixtures/qgp-browser-v1-proposed).
 *
 * Checks are a fixed list of kinds with bounded arguments. A check never carries a selector, a
 * script or an instruction, and nothing a page says can add a check or change what one means.
 */
import { z } from 'zod';
import { isExactOrigin, type BrowserAction } from '../protocol';

export const QGP_CONTRACT = 1;

export const QGP_LIMITS = {
  /** Checks one command may carry. */
  checks: 8,
  /** How long checks are given to come true after the action, at most and by default. */
  settleMsMax: 5_000,
  settleMsDefault: 1_500,
  /** The page is looked at again this often while waiting, and at most this many times per command. */
  sampleEveryMs: 250,
  samplesMax: 12,
  /** Verification ends this long before the command's deadline, so the action's result is still reported. */
  deadlineHeadroomMs: 1_500,
  textMax: 200,
  valueMax: 500,
  pathMax: 512,
  /** How long a report, and a visual evidence ref, may be relied on. */
  evidenceTtlMs: 60_000,
} as const;

/** Actions whose effect can be checked right after they ran. */
export const QGP_VERIFY_ACTIONS = ['click', 'type', 'press', 'navigate', 'webmcp_invoke'] as const satisfies readonly BrowserAction[];
/** The read that looks again after a command whose outcome is unknown. It runs no input. */
export const QGP_RECONCILE_ACTION = 'snapshot' satisfies BrowserAction;
/** The existing screenshot, when it is taken as evidence for a verification that the page alone could not settle. */
export const QGP_VISUAL_ACTION = 'screenshot' satisfies BrowserAction;

export const QGP_VERDICTS = ['pass', 'fail', 'inconclusive', 'skipped'] as const;
export type QgpVerdict = (typeof QGP_VERDICTS)[number];
/** How the action itself ended. Never derived from the verdict, and the verdict never from it. */
export const QGP_EXECUTIONS = ['succeeded', 'failed', 'outcome_unknown', 'not_run'] as const;
export type QgpExecution = (typeof QGP_EXECUTIONS)[number];
export const QGP_ENFORCEMENTS = ['observe', 'enforce'] as const;
export type QgpEnforcement = (typeof QGP_ENFORCEMENTS)[number];
export const QGP_STRATEGIES = ['dom', 'dom_then_visual'] as const;
export type QgpStrategy = (typeof QGP_STRATEGIES)[number];
/** What kind of fact a check rested on. Page text alone never certifies a side effect. */
export const QGP_EVIDENCE = ['url', 'dom_state', 'page_text', 'app_receipt'] as const;
export type QgpEvidence = (typeof QGP_EVIDENCE)[number];
export const QGP_EVIDENCE_LEVELS = ['receipt', 'state', 'text', 'none'] as const;
export type QgpEvidenceLevel = (typeof QGP_EVIDENCE_LEVELS)[number];
export const QGP_NEXT = ['none', 'reconcile_read_only', 'human_review'] as const;

/** Fixed reason codes: the only words a report uses. Nothing read from a page appears in one. */
export const QGP_REASONS = [
  // a check
  'matched',
  'not_matched',
  'target_gone',
  'unknown_ref',
  'stale_generation',
  'sensitive_field',
  'no_baseline',
  'receipt_unavailable',
  'receipt_error',
  'unreadable',
  // a verdict
  'all_required_passed',
  'required_failed',
  'coverage_missing',
  'text_only_evidence',
  'execution_failed',
  'execution_outcome_unknown',
  // verification stopped
  'device_paused',
  'no_grant',
  'grant_revoked',
  'grant_expired',
  'capability_not_granted',
  'origin_not_granted',
  'restricted_page',
  'tab_closed',
  'tab_not_owned',
  'human_activity',
  'cancelled',
  'deadline',
] as const;
export type QgpReason = (typeof QGP_REASONS)[number];

/** Why no screenshot can back a verification. Reported, never worked around. */
export const QGP_VISUAL_REASONS = ['consent_missing', 'advanced_unavailable', 'page_unreadable'] as const;

export const TARGET_STATES = ['present', 'absent', 'visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked', 'expanded', 'collapsed'] as const;
export type TargetState = (typeof TARGET_STATES)[number];

const ref = z.string().regex(/^e[1-9]\d{0,8}$/);
const generation = z.number().int().nonnegative();
const id = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,39}$/);
const path = z.string().min(1).max(QGP_LIMITS.pathMax).startsWith('/');
/** A check that is not required is reported and never decides the verdict. */
const common = { id, required: z.boolean().optional() };

const urlCheck = z
  .object({
    ...common,
    kind: z.literal('url'),
    origin: z.string().refine(isExactOrigin, 'exact origin').optional(),
    path: path.optional(),
    path_prefix: path.optional(),
    /** The address differs from (true) or equals (false) the one before the action. */
    changed: z.boolean().optional(),
  })
  .strict()
  .refine((check) => check.origin !== undefined || check.path !== undefined || check.path_prefix !== undefined || check.changed !== undefined, 'a url check names what to compare');
const targetCheck = z.object({ ...common, kind: z.literal('target'), ref, state: z.enum(TARGET_STATES) }).strict();
const textCheck = z.object({ ...common, kind: z.literal('text'), text: z.string().min(1).max(QGP_LIMITS.textMax), present: z.boolean(), scope: ref.optional() }).strict();
const valueCheck = z
  .object({ ...common, kind: z.literal('value'), ref, equals: z.string().max(QGP_LIMITS.valueMax).optional(), contains: z.string().min(1).max(QGP_LIMITS.textMax).optional() })
  .strict()
  .refine((check) => (check.equals === undefined) !== (check.contains === undefined), 'a value check has exactly one of equals and contains');
const changedCheck = z.object({ ...common, kind: z.literal('changed'), scope: ref.optional() }).strict();
/** A receipt the application itself returned (today: a WebMCP tool result). */
const receiptCheck = z.object({ ...common, kind: z.literal('receipt') }).strict();

export const qgpCheckSchema = z.union([urlCheck, targetCheck, textCheck, valueCheck, changedCheck, receiptCheck]);
export type QgpCheck = z.infer<typeof qgpCheckSchema>;
export const QGP_CHECK_KINDS = ['url', 'target', 'text', 'value', 'changed', 'receipt'] as const;

const usesRef = (check: QgpCheck): boolean => check.kind === 'target' || check.kind === 'value' || ((check.kind === 'text' || check.kind === 'changed') && check.scope !== undefined);

/** `qgp` on a command that acts, or on the snapshot that looks again after one. */
export const qgpVerifySchema = z
  .object({
    contract: z.literal(QGP_CONTRACT),
    checks: z.array(qgpCheckSchema).min(1).max(QGP_LIMITS.checks),
    /** The generation the refs in `checks` came from. */
    generation: generation.optional(),
    settle_ms: z.number().int().min(0).max(QGP_LIMITS.settleMsMax).optional(),
    /** The workflow asks for less than the person allowed. It can never ask for more. */
    enforcement: z.enum(QGP_ENFORCEMENTS).optional(),
    /** `if_inconclusive`: say whether a screenshot could settle what the page alone could not. */
    visual: z.enum(['never', 'if_inconclusive']).optional(),
    /** Only on the snapshot that reconciles: the earlier command whose effect is looked at again. */
    subject: z.object({ command_id: z.uuid() }).strict().optional(),
  })
  .strict()
  .refine((request) => new Set(request.checks.map((check) => check.id)).size === request.checks.length, 'check ids are unique')
  .refine((request) => request.generation !== undefined || !request.checks.some(usesRef), 'checks that name a ref need the generation');
export type QgpVerifyRequest = z.infer<typeof qgpVerifySchema>;

/** `qgp` on a screenshot taken as evidence: the ref a report handed out, used once. */
export const qgpVisualSchema = z
  .object({
    contract: z.literal(QGP_CONTRACT),
    subject: z.object({ command_id: z.uuid() }).strict(),
    visual_ref: z.object({ generation, layout: z.string().regex(/^[0-9a-f]{8}$/) }).strict(),
  })
  .strict();
export type QgpVisualRequest = z.infer<typeof qgpVisualSchema>;

export type QgpRequest = { use: 'verify'; verify: QgpVerifyRequest } | { use: 'reconcile'; verify: QgpVerifyRequest } | { use: 'visual'; visual: QgpVisualRequest };

/** Why a `qgp` field is refused, for `explainQgp`. */
export type QgpRejection = 'action_not_verifiable' | 'invalid_shape' | 'subject_not_allowed' | 'subject_required';

/**
 * Validates the `qgp` field of a command for its action. Strict: an unknown check kind, field or
 * value refuses the whole command before anything runs, in every mode.
 */
export function parseQgp(action: BrowserAction, raw: unknown): { ok: true; request: QgpRequest } | { ok: false; rejection: QgpRejection; issues: string[] } {
  const issuesOf = (error: z.ZodError) => error.issues.slice(0, 8).map((issue) => `${issue.path.join('.') || 'qgp'}: ${issue.code}`);
  if (action === QGP_VISUAL_ACTION) {
    const visual = qgpVisualSchema.safeParse(raw);
    return visual.success ? { ok: true, request: { use: 'visual', visual: visual.data } } : { ok: false, rejection: 'invalid_shape', issues: issuesOf(visual.error) };
  }
  const reconcile = action === QGP_RECONCILE_ACTION;
  if (!reconcile && !(QGP_VERIFY_ACTIONS as readonly string[]).includes(action)) return { ok: false, rejection: 'action_not_verifiable', issues: [] };
  const verify = qgpVerifySchema.safeParse(raw);
  if (!verify.success) return { ok: false, rejection: 'invalid_shape', issues: issuesOf(verify.error) };
  if (reconcile && verify.data.subject === undefined) return { ok: false, rejection: 'subject_required', issues: [] };
  if (!reconcile && verify.data.subject !== undefined) return { ok: false, rejection: 'subject_not_allowed', issues: [] };
  return { ok: true, request: { use: reconcile ? 'reconcile' : 'verify', verify: verify.data } };
}

const REJECTIONS: Record<QgpRejection, string> = {
  action_not_verifiable: 'Action checks apply to click, type, press, navigate and webmcp_invoke, to the snapshot that looks again and to the screenshot a report offered',
  invalid_shape: 'The action checks are not in the shape of QGP contract 1',
  subject_not_allowed: 'Only the snapshot that looks again at an earlier command names a subject',
  subject_required: 'A snapshot with action checks names the earlier command it looks at again (subject.command_id)',
};

/**
 * Why a `qgp` field was refused, for the command's error message: fixed words, plus where the
 * field did not fit (schema field names and positions). Nothing the command carried is repeated.
 */
export function explainQgp(rejection: QgpRejection, issues: readonly string[]): string {
  return issues.length ? `${REJECTIONS[rejection]}: ${issues.join('; ')}` : REJECTIONS[rejection];
}

/** Takes the `qgp` field off a `browser.command` payload, so the relay envelope is validated exactly as before. */
export function splitQgp(payload: unknown): { payload: unknown; qgp: unknown } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !('qgp' in payload)) return { payload, qgp: undefined };
  const { qgp, ...rest } = payload as Record<string, unknown>;
  return { payload: rest, qgp };
}

const checkResult = z
  .object({
    id,
    kind: z.enum(QGP_CHECK_KINDS),
    status: z.enum(QGP_VERDICTS),
    reason: z.enum(QGP_REASONS),
    evidence: z.enum(QGP_EVIDENCE).optional(),
  })
  .strict();
export type QgpCheckResult = z.infer<typeof checkResult>;

const tabHandle = z.string().regex(/^(t[1-9]\d{0,8}|s_[A-Za-z0-9_-]{22})$/);

/**
 * What the extension reports about one command: metadata only. No page text, value, element name,
 * address path or image is in it. `execution` says what happened to the action; `verdict` says
 * what the checks found. Neither is ever derived from the other.
 */
export const qgpReportSchema = z
  .object({
    contract: z.literal(QGP_CONTRACT),
    subject: z
      .object({
        command_id: z.uuid(),
        /** With a reconciling read: the earlier command it looked at again. */
        reconciles: z.uuid().optional(),
        device_id: z.uuid(),
        grant_id: z.uuid(),
        agent_id: z.uuid(),
        action: z.string(),
        class: z.enum(['read', 'interact']),
        tab: tabHandle.optional(),
        /** The granted origin the page showed when it was looked at. */
        origin: z.string().max(300).optional(),
        generation_before: generation.optional(),
        generation_after: generation.optional(),
      })
      .strict(),
    execution: z.enum(QGP_EXECUTIONS),
    verdict: z.enum(QGP_VERDICTS),
    reason: z.enum(QGP_REASONS),
    enforcement: z.enum(QGP_ENFORCEMENTS),
    strategy: z.enum(QGP_STRATEGIES),
    evidence_level: z.enum(QGP_EVIDENCE_LEVELS),
    checks: z.array(checkResult).max(QGP_LIMITS.checks),
    samples: z.number().int().min(0).max(QGP_LIMITS.samplesMax),
    elapsed_ms: z.number().int().nonnegative(),
    visual: z
      .object({
        status: z.enum(['not_requested', 'available', 'unavailable']),
        reason: z.enum(QGP_VISUAL_REASONS).optional(),
        /** With `available`: send it back on one `screenshot` command before it expires. */
        ref: z.object({ generation, layout: z.string().regex(/^[0-9a-f]{8}$/), expires_at: z.iso.datetime() }).strict().optional(),
      })
      .strict(),
    next: z.enum(QGP_NEXT),
    observed_at: z.iso.datetime(),
    /** After this the report says nothing about the page any more. */
    expires_at: z.iso.datetime(),
  })
  .strict();
export type QgpReport = z.infer<typeof qgpReportSchema>;
