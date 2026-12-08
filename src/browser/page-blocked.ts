/**
 * A pointer at the element's centre lands on something else. Says what covers it
 * (`element_obscured`) or, when what covers it is a step only the person can do, which one
 * (`human_step_required`). Only tag names and attributes are read (blockers.ts); the answer is a
 * fixed word.
 */
import { humanStepReason, obscuredByRole, type BlockerNode } from './blockers';
import type { PageKit, Reach } from './page-kit';

const nodeOf = (el: Element): BlockerNode => ({ tag: el.tagName.toUpperCase(), attr: (name) => el.getAttribute(name) });

/** Most elements of a covering subtree looked at for a human step. */
const SCAN_MAX = 2_000;

export function blocked(kit: PageKit, el: Element, hit: Element): Reach {
  // The pointer lands on something around the element: the element itself takes no pointer input.
  if (hit.contains(el)) return { ok: false, code: 'element_not_interactable' };
  // The covering subtree: the largest one around what was hit that does not hold the element.
  const chain: Element[] = [hit];
  for (let node = hit.parentElement; node && !node.contains(el); node = node.parentElement) chain.push(node);
  const root = chain[chain.length - 1] as Element;
  const inside = [root, ...[...root.querySelectorAll('iframe, input, [class], [data-sitekey]')].slice(0, SCAN_MAX)].filter((node) => kit.isShown(node));
  const reason = humanStepReason(inside.map(nodeOf));
  if (reason) return { ok: false, code: 'human_step_required', details: { reason } };
  return { ok: false, code: 'element_obscured', details: { obscured_by_role: obscuredByRole(chain.map(nodeOf)) } };
}
