/**
 * Pointer primitives of the page script that need no click: hovering an element and scrolling,
 * either the window or the scrollable container an element sits in.
 */
import type { PageKit } from './page-kit';
import type { PageRequest, PageResponse } from './snapshot';

/**
 * Moves the pointer over the element, as far as a script can: the page's own hover handlers
 * (`mouseenter`, `mouseover`, `pointermove`) run, which opens menus and tooltips built with them.
 * A menu shown only by the CSS `:hover` rule does not open; the Advanced engine moves the real pointer.
 */
export function hover(kit: PageKit, request: Extract<PageRequest, { op: 'hover' }>): PageResponse {
  const found = kit.resolve(request.ref, request.generation, 'point');
  if (!found.ok) return found;
  const el = found.el;
  const point = kit.reachable(el);
  if (!point.ok) return point;
  kit.outline(el);
  kit.acting();
  const view = el.ownerDocument.defaultView ?? window;
  const init = { bubbles: true, cancelable: true, composed: true, clientX: point.x, clientY: point.y };
  const PointerCtor = (view as unknown as { PointerEvent?: typeof PointerEvent }).PointerEvent;
  const pointer = (type: string, bubbles: boolean) => {
    if (PointerCtor) el.dispatchEvent(new PointerCtor(type, { ...init, bubbles, pointerId: 1, isPrimary: true }));
  };
  pointer('pointerover', true);
  pointer('pointerenter', false);
  el.dispatchEvent(new view.MouseEvent('mouseover', init));
  el.dispatchEvent(new view.MouseEvent('mouseenter', { ...init, bubbles: false }));
  pointer('pointermove', true);
  el.dispatchEvent(new view.MouseEvent('mousemove', init));
  return { ok: true, op: 'hover' };
}

type Axis = 'x' | 'y';

function scrolls(el: Element, axis: Axis): boolean {
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  const overflow = style ? (axis === 'y' ? style.overflowY : style.overflowX) : '';
  if (overflow !== 'auto' && overflow !== 'scroll' && overflow !== 'overlay') return false;
  return axis === 'y' ? el.scrollHeight > el.clientHeight : el.scrollWidth > el.clientWidth;
}

/** The nearest element around `el` (itself included) that scrolls along `axis`; null: the window does. */
function scrollContainer(el: Element, axis: Axis): Element | null {
  const root = el.ownerDocument.scrollingElement;
  for (let node: Element | null = el; node && node !== root && node !== el.ownerDocument.body; node = node.parentElement) {
    if (scrolls(node, axis)) return node;
  }
  return null;
}

export function scrollElement(kit: PageKit, request: Extract<PageRequest, { op: 'scroll' }>): PageResponse {
  const share = request.amount === 'half' ? 0.5 : 0.9;
  const axis: Axis = request.direction === 'left' || request.direction === 'right' ? 'x' : 'y';
  const sign = request.direction === 'down' || request.direction === 'right' ? 1 : -1;

  if (request.ref === undefined || request.generation === undefined) {
    // The schema already refused `into_view` without a ref.
    if (request.direction === 'into_view') return { ok: false, code: 'internal' };
    const distance = (axis === 'y' ? window.innerHeight : window.innerWidth) * share * sign;
    window.scrollBy(axis === 'y' ? { top: distance } : { left: distance });
    return { ok: true, op: 'scroll' };
  }

  const found = kit.resolve(request.ref, request.generation, 'read');
  if (!found.ok) return found;
  const el = found.el;
  if (request.direction === 'into_view') {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    kit.outline(el);
    return { ok: true, op: 'scroll' };
  }
  const container = scrollContainer(el, axis);
  const view = el.ownerDocument.defaultView ?? window;
  if (!container) {
    const distance = (axis === 'y' ? view.innerHeight : view.innerWidth) * share * sign;
    view.scrollBy(axis === 'y' ? { top: distance } : { left: distance });
    return { ok: true, op: 'scroll' };
  }
  const distance = (axis === 'y' ? container.clientHeight : container.clientWidth) * share * sign;
  container.scrollBy(axis === 'y' ? { top: distance } : { left: distance });
  return { ok: true, op: 'scroll' };
}
