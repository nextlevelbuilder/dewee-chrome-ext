/**
 * Custom quick actions for "Ask Dewee". An action is data only: what starts it, which page context
 * it may use, what it asks Dewee and where the answer goes. It never holds code or a credential,
 * and every object is strict, so an imported file cannot carry extra fields.
 */
import { z } from 'zod';
import { parsePlainLanguageRules } from './policy-text';
import { QUICK_ACTION_LIMITS as LIMITS } from './quick-action-limits';

export const ACTION_ICONS = ['sparkle', 'translate', 'lightbulb', 'pen', 'megaphone', 'bookmark', 'panel', 'shield', 'search', 'check', 'list', 'code'] as const;
export const VERDICT_ICONS = ['check', 'warning', 'alert', 'robot', 'person', 'info', 'flag', 'thumbs-up', 'thumbs-down'] as const;
export const VERDICT_TONES = ['success', 'warning', 'danger', 'neutral'] as const;
export const ACTION_TRIGGERS = ['selection', 'editable', 'element', 'media', 'page'] as const;
export const ACTION_CONTEXTS = ['selection', 'surroundingText', 'inputField', 'elementSummary', 'mediaUrls', 'pageMeta'] as const;
export const ACTION_OUTPUTS = ['popover', 'badge', 'replace_selection', 'replace_input', 'insert_after', 'toast', 'sidepanel'] as const;
export const EXECUTION_KINDS = ['quick_generate', 'policy_decision', 'decision', 'memorize', 'agent'] as const;
export const MODEL_TIERS = ['fast', 'balanced'] as const;
export const RULE_WEIGHTS = ['low', 'medium', 'high'] as const;
export const SITE_MODES = ['all', 'only', 'exclude'] as const;
export const QUESTION_TYPES = ['noul', 'choice', 'score'] as const;

export type ActionIconId = (typeof ACTION_ICONS)[number];
export type VerdictIconId = (typeof VERDICT_ICONS)[number];
export type VerdictTone = (typeof VERDICT_TONES)[number];
export type ActionTrigger = (typeof ACTION_TRIGGERS)[number];
export type ActionContextKey = (typeof ACTION_CONTEXTS)[number];
export type ActionOutput = (typeof ACTION_OUTPUTS)[number];
export type ExecutionKind = (typeof EXECUTION_KINDS)[number];
export type RuleWeight = (typeof RULE_WEIGHTS)[number];

export const DEFAULT_SCORE_RUBRIC = ['Clean / Human', 'Mildly AI-assisted', 'Likely AI Slop', 'Pure AI Slop'];
export const REPLACING_OUTPUTS: readonly ActionOutput[] = ['replace_selection', 'replace_input'];

/** Names that would shadow an object's prototype if used as a key. */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const identifier = z
  .string()
  .regex(/^[A-Za-z0-9_.-]{1,64}$/)
  .refine((value) => !RESERVED_KEYS.has(value));

function isHostLabel(label: string): boolean {
  if (label.length < 1 || label.length > 63 || label.startsWith('-') || label.endsWith('-')) return false;
  for (const char of label) if (!((char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char === '-')) return false;
  return true;
}

/**
 * A lower-case host name (`example.com`), optionally with one leading wildcard (`*.example.com`).
 * Checked label by label; a pattern is never turned into a regular expression.
 */
export function isHostPattern(value: string): boolean {
  const host = value.startsWith('*.') ? value.slice(2) : value;
  return host.length >= 1 && host.length <= 253 && host.split('.').every(isHostLabel);
}

export function hostMatches(patterns: readonly string[], host: string): boolean {
  const name = host.toLowerCase();
  return patterns.some((pattern) => (pattern.startsWith('*.') ? name === pattern.slice(2) || name.endsWith(pattern.slice(1)) : name === pattern));
}

/** What a person typed for a site, as a host pattern: lower case, without scheme, port or path. */
export function normalizeHostPattern(value: string): string {
  const typed = value.trim().toLowerCase();
  const wildcard = typed.startsWith('*.');
  const bare = wildcard ? typed.slice(2) : typed;
  if (!bare) return typed;
  try {
    return `${wildcard ? '*.' : ''}${new URL(bare.includes('://') ? bare : `https://${bare}`).hostname}`;
  } catch {
    return typed;
  }
}

const siteFilterSchema = z.strictObject({
  mode: z.enum(SITE_MODES),
  hosts: z.array(z.string().max(255).refine(isHostPattern)).max(LIMITS.hosts),
});
export type SiteFilter = z.infer<typeof siteFilterSchema>;

/** Whether an action may be offered on a page of this host. An unknown host passes only "all" and "exclude". */
export function siteAllows(filter: SiteFilter, host: string | undefined): boolean {
  if (filter.mode === 'all') return true;
  const listed = host !== undefined && hostMatches(filter.hosts, host);
  return filter.mode === 'only' ? listed : !listed;
}

const contextSchema = z.strictObject({
  selection: z.boolean().optional(),
  surroundingText: z.boolean().optional(),
  inputField: z.boolean().optional(),
  elementSummary: z.boolean().optional(),
  mediaUrls: z.boolean().optional(),
  pageMeta: z.boolean().optional(),
});

/** A value the person picks when running the action; a list of options makes it a choice, otherwise it is short free text. */
const paramSchema = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  label: text(1, LIMITS.name),
  options: z.array(text(1, LIMITS.name)).min(1).max(LIMITS.paramOptions).optional(),
  default: z.string().trim().max(LIMITS.paramValue).default(''),
});
export type ActionParam = z.infer<typeof paramSchema>;

const promptTemplate = text(1, LIMITS.instruction);
const agentKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/);

const policyRuleSchema = z.strictObject({
  id: identifier,
  text: text(1, LIMITS.policyRuleText),
  weight: z.enum(RULE_WEIGHTS).default('medium'),
});
export type PolicyRule = z.infer<typeof policyRuleSchema>;

const verdictSchema = z.strictObject({
  /** The verdict covers results up to and including this percentage. */
  maxPercent: z.number().int().min(0).max(100),
  label: text(1, LIMITS.label),
  icon: z.enum(VERDICT_ICONS),
  tone: z.enum(VERDICT_TONES),
});
export type Verdict = z.infer<typeof verdictSchema>;

export const DEFAULT_VERDICTS: Verdict[] = [
  { maxPercent: 30, label: 'Clean', icon: 'check', tone: 'success' },
  { maxPercent: 65, label: 'Mixed', icon: 'warning', tone: 'warning' },
  { maxPercent: 100, label: 'AI Slop', icon: 'robot', tone: 'danger' },
];

const questionId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,64}$/)
  .refine((value) => !RESERVED_KEYS.has(value));
const instructions = text(1, LIMITS.questionInstructions);
const criterion = text(1, LIMITS.questionCriteria);
const options = z
  .array(criterion)
  .min(2)
  .max(LIMITS.questionOptions)
  .refine((values) => new Set(values).size === values.length);

/** One System One question, in the shape the Gateway accepts: nothing but `type`, `instructions` and `criteria`. */
export const decisionQuestionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('noul'), instructions, criteria: z.strictObject({ true: criterion, false: criterion }) }),
  z.strictObject({ type: z.literal('choice'), instructions, criteria: options }),
  z.strictObject({ type: z.literal('score'), instructions, criteria: options }),
]);
export type DecisionQuestion = z.infer<typeof decisionQuestionSchema>;

export const decisionQuestionsSchema = z.record(questionId, decisionQuestionSchema).refine((questions) => {
  const count = Object.keys(questions).length;
  return count >= 1 && count <= LIMITS.questions;
});
export type DecisionQuestions = z.infer<typeof decisionQuestionsSchema>;

const executionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('quick_generate'),
    promptTemplate,
    systemHint: text(1, LIMITS.systemHint).optional(),
    modelTier: z.enum(MODEL_TIERS).default('fast'),
    params: z.array(paramSchema).max(LIMITS.params).default([]),
  }),
  z.strictObject({
    kind: z.literal('policy_decision'),
    /** The policy as the person wrote it, one condition per line. Used when `rules` is absent. */
    policyText: z.string().max(LIMITS.policyText).optional(),
    rules: z.array(policyRuleSchema).min(1).max(LIMITS.policyRules).optional(),
    /** Levels of the overall score question, from "does not match" to "matches fully". */
    scoreRubric: z
      .array(text(1, LIMITS.rubricLevelText))
      .min(2)
      .max(LIMITS.rubricLevels)
      .default(() => [...DEFAULT_SCORE_RUBRIC]),
    verdicts: z
      .array(verdictSchema)
      .min(1)
      .max(LIMITS.verdicts)
      .default(() => DEFAULT_VERDICTS.map((verdict) => ({ ...verdict }))),
    /** What the percentage measures, shown after it: "84% AI Slop". */
    metricLabel: text(1, LIMITS.label),
  }),
  z.strictObject({ kind: z.literal('decision'), questions: decisionQuestionsSchema }),
  z.strictObject({ kind: z.literal('memorize'), agentKey: agentKey.optional(), promptTemplate: promptTemplate.optional() }),
  z.strictObject({
    kind: z.literal('agent'),
    agentKey: agentKey.optional(),
    /** Empty: the side panel opens with the quoted context and waits for the person's question. */
    promptTemplate: z.string().trim().max(LIMITS.instruction),
    openSidePanel: z.boolean().default(true),
  }),
]);
export type ActionExecution = z.infer<typeof executionSchema>;
export type PolicyExecution = Extract<ActionExecution, { kind: 'policy_decision' }>;

const PARAM_REFERENCE = /\{\{\s*param\.([A-Za-z0-9_]{1,32})\s*\}\}/g;

/** The parameter names a template refers to, as `{{param.name}}`. */
export function templateParamKeys(template: string): string[] {
  return [...new Set(Array.from(template.matchAll(PARAM_REFERENCE), (match) => match[1]!))];
}

/** A policy's rules: the stored list, or the lines of its text. */
export function policyRules(policy: Pick<PolicyExecution, 'rules' | 'policyText'>): PolicyRule[] {
  return policy.rules ?? parsePlainLanguageRules(policy.policyText ?? '');
}

type Issue = (code: string, path: (string | number)[]) => void;

function checkTemplate(template: string | undefined, declared: readonly string[], path: (string | number)[], issue: Issue): void {
  if (template && templateParamKeys(template).some((key) => !declared.includes(key))) issue('unknown_param', path);
}

function checkExecution(execution: ActionExecution, issue: Issue): void {
  switch (execution.kind) {
    case 'quick_generate': {
      const keys = execution.params.map((param) => param.key);
      if (new Set(keys).size !== keys.length) issue('duplicate_param', ['execution', 'params']);
      execution.params.forEach((param, index) => {
        if (param.options && !param.options.includes(param.default)) issue('default_not_an_option', ['execution', 'params', index, 'default']);
      });
      checkTemplate(execution.promptTemplate, keys, ['execution', 'promptTemplate'], issue);
      return;
    }
    case 'policy_decision': {
      const rules = policyRules(execution);
      if (rules.length === 0) issue('no_rules', ['execution', 'rules']);
      if (new Set(rules.map((rule) => rule.id)).size !== rules.length) issue('duplicate_rule', ['execution', 'rules']);
      const limits = execution.verdicts.map((verdict) => verdict.maxPercent);
      // Ascending and ending at 100, so every percentage maps to exactly one verdict.
      if (limits.some((limit, index) => index > 0 && limit <= limits[index - 1]!) || limits.at(-1) !== 100) issue('verdict_thresholds', ['execution', 'verdicts']);
      return;
    }
    case 'memorize':
    case 'agent':
      checkTemplate(execution.promptTemplate, [], ['execution', 'promptTemplate'], issue);
      return;
    case 'decision':
      return;
  }
}

export const customActionSchema = z
  .strictObject({
    id: identifier,
    name: text(1, LIMITS.name),
    icon: z.enum(ACTION_ICONS).default('sparkle'),
    pinned: z.boolean().default(false),
    enabled: z.boolean().default(true),
    order: z.number().int().min(0).max(100_000).default(0),
    triggers: z.array(z.enum(ACTION_TRIGGERS)).min(1).max(ACTION_TRIGGERS.length),
    siteFilter: siteFilterSchema.default(() => ({ mode: 'all' as const, hosts: [] })),
    context: contextSchema.default(() => ({})),
    execution: executionSchema,
    output: z.enum(ACTION_OUTPUTS),
    /** Write the result straight into the page, with Undo. Only for the two replacing outputs. */
    autoReplace: z.boolean().default(false),
  })
  .superRefine((action, ctx) => {
    const issue: Issue = (code, path) => ctx.addIssue({ code: 'custom', message: code, path });
    if (new Set(action.triggers).size !== action.triggers.length) issue('duplicate_trigger', ['triggers']);
    if (action.siteFilter.mode !== 'all' && action.siteFilter.hosts.length === 0) issue('no_hosts', ['siteFilter', 'hosts']);
    if (action.autoReplace && !REPLACING_OUTPUTS.includes(action.output)) issue('auto_replace_output', ['autoReplace']);
    checkExecution(action.execution, issue);
  });
export type CustomAction = z.infer<typeof customActionSchema>;
export type CustomActionInput = z.input<typeof customActionSchema>;

export const quickActionListSchema = z
  .array(customActionSchema)
  .max(LIMITS.actions)
  .refine((actions) => new Set(actions.map((action) => action.id)).size === actions.length, { message: 'duplicate_id' });
