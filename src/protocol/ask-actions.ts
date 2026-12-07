/**
 * What the "Ask Dewee" page script may learn about quick actions. It cannot read `storage.local`,
 * so it asks the service worker with `ask.actions.list` and gets back only what a menu needs: no
 * prompt, policy, site list, agent key, profile or credential. The action itself runs in the
 * service worker, looked up by id.
 */
import { z } from 'zod';
import { ACTION_ICONS, ACTION_OUTPUTS, ACTION_TRIGGERS, EXECUTION_KINDS, siteAllows, type CustomAction } from './quick-actions';

export const askActionsRequestSchema = z.strictObject({ type: z.literal('ask.actions.list') });

const pageParamSchema = z.strictObject({
  key: z.string(),
  label: z.string(),
  options: z.array(z.string()).optional(),
  default: z.string(),
});

const pageActionSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  icon: z.enum(ACTION_ICONS),
  pinned: z.boolean(),
  order: z.number(),
  triggers: z.array(z.enum(ACTION_TRIGGERS)),
  /** Which kinds of page context to collect when the action runs. */
  context: z.array(z.string()),
  kind: z.enum(EXECUTION_KINDS),
  output: z.enum(ACTION_OUTPUTS),
  autoReplace: z.boolean(),
  params: z.array(pageParamSchema),
});
export type PageQuickAction = z.infer<typeof pageActionSchema>;

export const askActionsResponseSchema = z.strictObject({
  /** Whether the button may also appear in text fields. */
  askInEditable: z.boolean(),
  /** The interface language, so the page UI matches the side panel. */
  locale: z.enum(['en', 'vi']),
  actions: z.array(pageActionSchema),
});
export type AskActionsResponse = z.infer<typeof askActionsResponseSchema>;

export const NO_PAGE_ACTIONS: AskActionsResponse = { askInEditable: false, locale: 'en', actions: [] };

/** Copies the listed fields one by one; anything not named here never leaves the worker. */
function toPageAction(action: CustomAction): PageQuickAction {
  const { execution } = action;
  return {
    id: action.id,
    name: action.name,
    icon: action.icon,
    pinned: action.pinned,
    order: action.order,
    triggers: [...action.triggers],
    context: Object.entries(action.context)
      .filter(([, wanted]) => wanted === true)
      .map(([key]) => key),
    kind: execution.kind,
    output: action.output,
    autoReplace: action.autoReplace,
    params: execution.kind === 'quick_generate' ? execution.params.map((param) => ({ key: param.key, label: param.label, ...(param.options ? { options: [...param.options] } : {}), default: param.default })) : [],
  };
}

/** The enabled actions allowed on this host, in the person's order. The site filter is applied here, so host lists stay in the worker. */
export function pageQuickActions(actions: readonly CustomAction[], host: string | undefined): PageQuickAction[] {
  return actions
    .filter((action) => action.enabled && siteAllows(action.siteFilter, host))
    .sort((a, b) => a.order - b.order)
    .map(toPageAction);
}
