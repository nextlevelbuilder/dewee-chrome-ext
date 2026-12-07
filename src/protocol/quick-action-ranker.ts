/**
 * Orders quick actions for the menu from what is under the pointer. Pure and synchronous: no
 * network, no storage and no model, so opening the menu sends nothing anywhere.
 */
import { siteAllows, type ActionTrigger, type CustomAction, type SiteFilter } from './quick-actions';

export interface RankContext {
  /** Host of the page, for site filters. Leave out when the list is already filtered for this page. */
  host?: string;
  /** Text is selected. */
  selection?: boolean;
  /** The focus is in a text field that is not sensitive. */
  editable?: boolean;
  /** An element (a post, a card) was picked. */
  element?: boolean;
  /** The target holds images, video or audio. */
  media?: boolean;
}

/** What ranking reads. Both a stored action and its projection for the page script fit. */
export type RankableAction = Pick<CustomAction, 'id' | 'name' | 'pinned' | 'order' | 'triggers'> & { enabled?: boolean; siteFilter?: SiteFilter };

/** The more specific the context an action is made for, the higher it ranks. `page` is always available. */
const TRIGGER_PRIORITY: Record<ActionTrigger, number> = { editable: 4, element: 3, media: 2, selection: 1, page: 0 };

function contextRank(action: RankableAction, context: RankContext): number {
  let best = -1;
  for (const trigger of action.triggers) {
    if (trigger !== 'page' && !context[trigger]) continue;
    best = Math.max(best, TRIGGER_PRIORITY[trigger]);
  }
  return best;
}

/**
 * The actions that apply here, best first: enabled, allowed on this site and started by something
 * present. Order: most specific matching trigger, then pinned, then the person's own order.
 */
export function rankQuickActions<T extends RankableAction>(actions: readonly T[], context: RankContext): T[] {
  return actions
    .map((action) => ({ action, rank: contextRank(action, context) }))
    .filter(({ action, rank }) => rank >= 0 && action.enabled !== false && (!action.siteFilter || siteAllows(action.siteFilter, context.host)))
    .sort((a, b) => b.rank - a.rank || Number(b.action.pinned) - Number(a.action.pinned) || a.action.order - b.action.order || a.action.name.localeCompare(b.action.name) || a.action.id.localeCompare(b.action.id))
    .map(({ action }) => action);
}
