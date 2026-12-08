/**
 * What the side panel keeps of a recording: the steps the page script reported, checked one by one,
 * in memory only. A step holds a locator and, for a field, the name of a parameter. There is no
 * value to keep: the page script never reads one.
 */
import { z } from 'zod';
import { locatorSchema, RECIPE_CONTRACT, RECIPE_MAX_STEPS, RECIPE_PARAM_PATTERN } from '@/browser/protocol';
import type { RecorderMessage } from '@/browser/recipes/recorder-port';
import { recipeDraftSchema, type RecipeDraft, type RecordedStep } from '@/protocol/browser-recipes';

const field = z.string().max(64);
/** A message from a page is data from a document: strict, so an unknown field is a refusal. */
const messageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }).strict(),
  z.object({ type: z.literal('refused') }).strict(),
  z.object({ type: z.literal('skipped'), reason: z.enum(['sensitive', 'unnamed']) }).strict(),
  z
    .object({
      type: z.literal('step'),
      step: z.discriminatedUnion('action', [
        z.object({ action: z.literal('click'), locator: locatorSchema }).strict(),
        z.object({ action: z.literal('type'), locator: locatorSchema, field, submit: z.boolean() }).strict(),
        z.object({ action: z.literal('select'), locator: locatorSchema, field }).strict(),
      ]),
    })
    .strict(),
]);

export function parseRecorderMessage(raw: unknown): RecorderMessage | null {
  const parsed = messageSchema.safeParse(raw);
  return parsed.success ? (parsed.data as RecorderMessage) : null;
}

/** A parameter name from a field's `name` or `id` attribute, unique among `taken`. */
export function paramName(suggestion: string, taken: ReadonlySet<string>): string {
  const cleaned = suggestion
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+/, '')
    .replace(/_+$/, '')
    .slice(0, 32);
  const base = RECIPE_PARAM_PATTERN.test(cleaned) ? cleaned : 'value';
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) if (!taken.has(`${base}_${n}`)) return `${base}_${n}`;
}

const sameLocator = (a: RecordedStep['locator'], b: RecordedStep['locator']) => a.role === b.role && a.name === b.name && a.landmark === b.landmark && a.nth === b.nth;

/** The recording with one more reported step; null when it is full. */
export function withStep(steps: readonly RecordedStep[], reported: Extract<RecorderMessage, { type: 'step' }>['step']): RecordedStep[] | null {
  if (reported.action === 'click') return steps.length >= RECIPE_MAX_STEPS ? null : [...steps, { action: 'click', locator: reported.locator }];
  const last = steps[steps.length - 1];
  // Filling the same field again right away is still one step: it keeps its parameter.
  if (last && last.action === reported.action && sameLocator(last.locator, reported.locator)) {
    if (reported.action !== 'type' || !reported.submit || last.action !== 'type') return [...steps];
    return [...steps.slice(0, -1), { ...last, submit: true }];
  }
  if (steps.length >= RECIPE_MAX_STEPS) return null;
  const taken = new Set(steps.flatMap((step) => (step.action === 'click' ? [] : [step.param])));
  const param = paramName(reported.field, taken);
  if (reported.action === 'select') return [...steps, { action: 'select', locator: reported.locator, param }];
  return [...steps, { action: 'type', locator: reported.locator, param, ...(reported.submit ? { submit: true as const } : {}) }];
}

export type DraftProblem = 'name' | 'shortcut' | 'steps' | 'param';

/** The draft "Save" sends, or what the person still has to fix. */
export function draftOf(input: { name: string; shortcut: string; origin: string; steps: readonly RecordedStep[] }): { ok: true; draft: RecipeDraft } | { ok: false; problem: DraftProblem } {
  const parsed = recipeDraftSchema.safeParse({ recipe_contract: RECIPE_CONTRACT, name: input.name.trim(), shortcut: input.shortcut.trim(), origin: input.origin, steps: input.steps });
  if (parsed.success) return { ok: true, draft: parsed.data };
  const at = parsed.error.issues[0]?.path ?? [];
  if (at[0] === 'name') return { ok: false, problem: 'name' };
  if (at[0] === 'shortcut') return { ok: false, problem: 'shortcut' };
  return { ok: false, problem: at.includes('param') ? 'param' : 'steps' };
}
