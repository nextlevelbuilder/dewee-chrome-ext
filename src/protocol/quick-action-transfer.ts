/**
 * Import and export of quick actions as JSON. A file is checked for size before it is parsed and
 * then against the strict action schema, so it can only hold what an action may hold: no code, no
 * extra fields and no credential.
 */
import { z } from 'zod';
import { QUICK_ACTION_LIMITS as LIMITS } from './quick-action-limits';
import { quickActionListSchema, type CustomAction } from './quick-actions';

export const QUICK_ACTIONS_FORMAT = 'dewee.quick-actions';
export const QUICK_ACTIONS_FORMAT_VERSION = 1;

const fileSchema = z.strictObject({
  format: z.literal(QUICK_ACTIONS_FORMAT),
  version: z.literal(QUICK_ACTIONS_FORMAT_VERSION),
  actions: z.array(z.unknown()),
});

export type ImportError = 'too_large' | 'invalid_json' | 'invalid_format' | 'too_many' | 'invalid_action';
export type ImportResult = { ok: true; actions: CustomAction[] } | { ok: false; code: ImportError; detail?: string };

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** The file text for a list of actions. Built only from schema-checked actions; refuses a list too large to import again. */
export function exportQuickActions(actions: readonly CustomAction[]): string {
  const checked = quickActionListSchema.parse(actions);
  const json = JSON.stringify({ format: QUICK_ACTIONS_FORMAT, version: QUICK_ACTIONS_FORMAT_VERSION, actions: checked }, null, 2);
  if (byteLength(json) > LIMITS.transferBytes) throw new RangeError('too_large');
  return json;
}

export function importQuickActions(json: string): ImportResult {
  // Refuse a huge file by its length alone, before any work is spent on it.
  if (json.length > LIMITS.transferBytes || byteLength(json) > LIMITS.transferBytes) return { ok: false, code: 'too_large' };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, code: 'invalid_json' };
  }
  const file = fileSchema.safeParse(raw);
  if (!file.success) return { ok: false, code: 'invalid_format' };
  if (file.data.actions.length > LIMITS.actions) return { ok: false, code: 'too_many' };
  const actions = quickActionListSchema.safeParse(file.data.actions);
  if (!actions.success) {
    const issue = actions.error.issues[0];
    return { ok: false, code: 'invalid_action', detail: issue ? ['actions', ...issue.path].join('.') : undefined };
  }
  return { ok: true, actions: actions.data };
}

/**
 * Adds imported actions to the current list: one with a known id replaces that action and keeps its
 * place, a new one goes to the end. Returns `null` when the result would not fit the registry.
 */
export function mergeImportedActions(current: readonly CustomAction[], imported: readonly CustomAction[]): { actions: CustomAction[]; added: number; replaced: number } | null {
  const incoming = new Map(imported.map((action) => [action.id, action]));
  const merged = current.map((action) => {
    const replacement = incoming.get(action.id);
    return replacement ? { ...replacement, order: action.order } : action;
  });
  const known = new Set(current.map((action) => action.id));
  const fresh = imported.filter((action) => !known.has(action.id));
  let next = current.reduce((max, action) => Math.max(max, action.order), -1);
  for (const action of fresh) merged.push({ ...action, order: (next += 1) });
  if (merged.length > LIMITS.actions) return null;
  return { actions: merged, added: fresh.length, replaced: imported.length - fresh.length };
}
