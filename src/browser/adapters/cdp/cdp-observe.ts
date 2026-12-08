/**
 * Structured observation over the debugger's outline items (observation.ts): what only the DOM
 * index can tell about a control. Kept apart from the adapter so both engines can be checked
 * against one page.
 */
import { observeItems, type ObservedElements } from '../../observation';
import type { OutlineItem } from '../../outline/items';
import { isHighRiskTarget, riskRole } from '../../risk';
import { isEditableNode, type DomInfo } from './cdp-outline';

export function observeAxItems(items: readonly OutlineItem[], dom: Map<number, DomInfo>, maxElements: number): ObservedElements {
  return observeItems(
    items,
    (item) => {
      const info = item.node === undefined ? undefined : dom.get(item.node);
      // A node the document read does not list cannot be judged: it takes no text, and a click on it asks the person.
      if (!info) return { editable: false, highRisk: true };
      return { editable: isEditableNode(info), highRisk: isHighRiskTarget(riskRole(info.tag, info.attrs.get('href'), item.role), item.name) };
    },
    maxElements,
  );
}
