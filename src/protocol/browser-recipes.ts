/**
 * Browser recipes as the side panel sees them: the list behind the composer's `/` and the draft
 * the workflow recorder saves (docs/adr/adr-005).
 *
 * Proposed, not yet served: dewee#3765 names recipes and their draft/verified life cycle but fixes
 * no route. The two routes and the versions field below are this extension's proposal
 * (docs/api-contract.md). Nothing is requested, recorded or listed until a server lists a version
 * this client speaks.
 */
import { z } from 'zod';
import { isExactOrigin, locatorSchema, RECIPE_CONTRACT, RECIPE_MAX_STEPS, RECIPE_NAME_MAX, RECIPE_PARAM_PATTERN, RECIPE_SHORTCUT_PATTERN } from '@/browser/protocol';

/** Field of the agents response that lists the recipe contract versions the workspace serves. */
export const BROWSER_RECIPE_VERSIONS_FIELD = 'browser_recipe_versions';
/** Most recipes of one workspace the panel keeps; the rest of a longer list is ignored. */
export const BROWSER_RECIPES_MAX = 200;

/** True when the server listed the version this client builds. Anything else means: no recorder, no list, no request. */
export function supportsBrowserRecipes(versions: readonly number[] | undefined): boolean {
  return Boolean(versions?.includes(RECIPE_CONTRACT));
}

const exactOrigin = z.string().max(300).refine(isExactOrigin);

/** A recipe in the workspace's list. `status` is the Gateway's word (`draft`, `verified`, ...), shown as it is. */
export const recipeSummarySchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().max(RECIPE_NAME_MAX),
  shortcut: z.string().regex(RECIPE_SHORTCUT_PATTERN),
  origin: exactOrigin,
  status: z.string().max(40).default(''),
});
export type RecipeSummary = z.infer<typeof recipeSummarySchema>;

/** One entry that does not parse is dropped; it never takes the list down with it. */
export const recipesResponse = z.object({
  recipes: z
    .array(z.unknown())
    .transform((entries) => entries.flatMap((entry) => { const parsed = recipeSummarySchema.safeParse(entry); return parsed.success ? [parsed.data] : []; }).slice(0, BROWSER_RECIPES_MAX)),
});

const param = z.string().regex(RECIPE_PARAM_PATTERN);
/** The steps a recording can hold. A draft never carries a value: a field is a named parameter. */
export const recordedStepSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('click'), locator: locatorSchema }).strict(),
  z.object({ action: z.literal('type'), locator: locatorSchema, param, submit: z.literal(true).optional() }).strict(),
  z.object({ action: z.literal('select'), locator: locatorSchema, param }).strict(),
]);
export type RecordedStep = z.infer<typeof recordedStepSchema>;

/** What "Save draft" sends. Strict, so nothing the panel did not mean to send rides along. */
export const recipeDraftSchema = z
  .object({
    recipe_contract: z.literal(RECIPE_CONTRACT),
    name: z.string().trim().min(1).max(RECIPE_NAME_MAX),
    shortcut: z.string().regex(RECIPE_SHORTCUT_PATTERN),
    origin: exactOrigin,
    steps: z.array(recordedStepSchema).min(1).max(RECIPE_MAX_STEPS),
  })
  .strict();
export type RecipeDraft = z.infer<typeof recipeDraftSchema>;

export const recipeSavedResponse = z.object({ recipe: z.object({ id: z.string().min(1).max(200), status: z.string().max(40).default('draft') }) });
