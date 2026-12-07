/**
 * The local quick-action registry: the stored actions plus the built-in presets.
 *
 * Only what the person changed is stored. A preset that still equals its built-in form is left out,
 * so it follows the interface language and picks up later releases; an edited preset is stored and
 * stays as edited. Presets cannot be deleted, only turned off or reset, so a preset added by a
 * later release appears for everyone without overwriting anything.
 */
import { QUICK_ACTION_LIMITS } from './quick-action-limits';
import { builtInQuickActions, isPresetId, type PresetLocale } from './quick-action-presets';
import type { CustomAction, ExecutionKind } from './quick-actions';

const LOCALES: readonly PresetLocale[] = ['en', 'vi'];
const builtIns = new Map<PresetLocale, readonly CustomAction[]>();

function presetsFor(locale: PresetLocale): readonly CustomAction[] {
  let list = builtIns.get(locale);
  if (!list) builtIns.set(locale, (list = builtInQuickActions(locale)));
  return list;
}

const byOrder = (a: CustomAction, b: CustomAction): number => a.order - b.order;
/** Both sides come out of the same schema, so their keys are in the same order. */
const same = (a: CustomAction, b: CustomAction): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Every action the person has: the stored ones, then the presets they have not changed, sorted by `order`. */
export function resolveQuickActions(stored: readonly CustomAction[] | undefined, locale: PresetLocale): CustomAction[] {
  const kept = stored ?? [];
  const ids = new Set(kept.map((action) => action.id));
  const untouched = presetsFor(locale).filter((preset) => !ids.has(preset.id));
  // The stable sort keeps stored actions ahead of an untouched preset with the same order.
  return [...kept, ...untouched].sort(byOrder).slice(0, QUICK_ACTION_LIMITS.actions);
}

/** What to store for a list: everything except presets that still equal a built-in form. */
export function compactQuickActions(actions: readonly CustomAction[]): CustomAction[] {
  return actions.filter((action) => !isPresetId(action.id) || !LOCALES.some((locale) => presetsFor(locale).some((preset) => same(preset, action))));
}

/** Gives the list consecutive `order` values in its current sequence. */
function renumber(actions: readonly CustomAction[]): CustomAction[] {
  return actions.map((action, order) => (action.order === order ? action : { ...action, order }));
}

/** Replaces the action with the same id, or adds it at the end. */
export function upsertQuickAction(actions: readonly CustomAction[], action: CustomAction): CustomAction[] {
  const index = actions.findIndex((existing) => existing.id === action.id);
  if (index >= 0) return actions.map((existing, at) => (at === index ? { ...action, order: existing.order } : existing));
  const last = actions.reduce((max, existing) => Math.max(max, existing.order), -1);
  return [...actions, { ...action, order: last + 1 }];
}

/** Removes a custom action. A preset stays; turn it off or reset it instead. */
export function removeQuickAction(actions: readonly CustomAction[], id: string): CustomAction[] {
  return isPresetId(id) ? [...actions] : actions.filter((action) => action.id !== id);
}

/** Moves an action one place up (-1) or down (+1). */
export function moveQuickAction(actions: readonly CustomAction[], id: string, step: -1 | 1): CustomAction[] {
  const list = [...actions].sort(byOrder);
  const from = list.findIndex((action) => action.id === id);
  const to = from + step;
  if (from < 0 || to < 0 || to >= list.length) return list;
  [list[from], list[to]] = [list[to]!, list[from]!];
  return renumber(list);
}

/** Puts one preset back to its built-in form in the given language, including its default place in the list. */
export function resetQuickAction(actions: readonly CustomAction[], id: string, locale: PresetLocale): CustomAction[] {
  const preset = presetsFor(locale).find((candidate) => candidate.id === id);
  return preset ? actions.map((action) => (action.id === id ? preset : action)) : [...actions];
}

/** Puts every preset back to its built-in form and order; custom actions follow them. */
export function restorePresets(actions: readonly CustomAction[], locale: PresetLocale): CustomAction[] {
  const presets = presetsFor(locale);
  const custom = actions.filter((action) => !isPresetId(action.id)).sort(byOrder);
  return [...presets, ...custom.map((action, index) => ({ ...action, order: presets.length + index }))];
}

export const isRegistryFull = (actions: readonly CustomAction[]): boolean => actions.length >= QUICK_ACTION_LIMITS.actions;

export function newActionId(): string {
  return `qa_${crypto.randomUUID()}`;
}

/** A fresh execution of a kind, with the smallest content that passes the schema once the person fills in the text. */
export function blankExecution(kind: ExecutionKind): CustomAction['execution'] {
  switch (kind) {
    case 'quick_generate':
      return { kind, promptTemplate: '', modelTier: 'fast', params: [] };
    case 'policy_decision':
      return {
        kind,
        scoreRubric: ['Does not match', 'Matches a little', 'Mostly matches', 'Matches fully'],
        verdicts: [
          { maxPercent: 30, label: 'Low', icon: 'check', tone: 'success' },
          { maxPercent: 65, label: 'Medium', icon: 'warning', tone: 'warning' },
          { maxPercent: 100, label: 'High', icon: 'alert', tone: 'danger' },
        ],
        metricLabel: '',
      };
    case 'decision':
      return { kind, questions: {} };
    case 'memorize':
      return { kind };
    case 'agent':
      return { kind, promptTemplate: '', openSidePanel: true };
  }
}

/** A new, not yet valid action for the editor: the person still has to name it and write its prompt. */
export function blankQuickAction(): CustomAction {
  return {
    id: newActionId(),
    name: '',
    icon: 'sparkle',
    pinned: false,
    enabled: true,
    order: 0,
    triggers: ['selection'],
    siteFilter: { mode: 'all', hosts: [] },
    context: { selection: true },
    execution: blankExecution('quick_generate'),
    output: 'popover',
    autoReplace: false,
  };
}
