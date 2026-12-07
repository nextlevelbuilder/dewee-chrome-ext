/**
 * What a right-click on a page points at. The element under the pointer is usually a text span or
 * an image deep inside a post; the person means the post. This finds that container, and lets them
 * widen or narrow the choice one step at a time. Nothing is read from the page here: only the
 * elements are remembered, weakly, for one minute.
 */
import { collapse, eventElement, isPageRoot, parentOf, tagOf } from './dom-utils';

/** How long a right-click target stays usable. */
export const CONTEXT_TARGET_TTL_MS = 60_000;
/** Ancestors looked at above the element for a container. */
const MAX_CLIMB = 8;
/** A feed post: Facebook, plain articles, X and LinkedIn. */
const POST = '[role="article"], article, [data-testid="tweet"], [data-urn]';
/** Shortest text for a `section` or list item to count as a card. */
const CARD_TEXT_MIN = 40;

export interface ContextMenuTarget {
  rawTarget: WeakRef<Element>;
  semanticTarget: WeakRef<Element>;
  clientX: number;
  clientY: number;
  capturedAt: number;
}

/** Takes up about the whole page, so it is a layout wrapper and not a card. Unknown sizes pass. */
function coversPage(el: Element): boolean {
  const body = el.ownerDocument.body;
  if (!body) return false;
  const own = el.getBoundingClientRect();
  const page = body.getBoundingClientRect();
  const pageArea = page.width * page.height;
  return pageArea > 0 && own.width * own.height >= pageArea * 0.9;
}

/**
 * The post or card around an element: the nearest feed post within a few ancestors, else the nearest
 * `section` or list item that has real text and is not the whole page, else the element itself.
 */
export function resolveSemanticContainer(el: Element): Element {
  let card: Element | null = null;
  for (let node: Element | null = el, depth = 0; node && depth <= MAX_CLIMB && !isPageRoot(node); node = parentOf(node), depth += 1) {
    if (node.matches(POST)) return node;
    const tag = tagOf(node);
    if (!card && (tag === 'SECTION' || tag === 'LI') && collapse(node.textContent).length >= CARD_TEXT_MIN && !coversPage(node)) card = node;
  }
  return card ?? el;
}

/** A parent that adds nothing to its one child: no other element and no text of its own. */
function isBareWrapper(parent: Element, child: Element): boolean {
  if (child.parentElement !== parent || parent.children.length !== 1) return false;
  return [...parent.childNodes].every((node) => node === child || node.nodeType !== Node.TEXT_NODE || collapse(node.textContent) === '');
}

/** One step wider: the nearest ancestor that holds more than the current target. Null at the top of the page. */
export function stepTargetParent(current: Element): Element | null {
  let child = current;
  let node = parentOf(current);
  while (node && !isPageRoot(node) && isBareWrapper(node, child)) {
    child = node;
    node = parentOf(node);
  }
  return node && !isPageRoot(node) ? node : null;
}

/** One step narrower, towards the element that was right-clicked. Null when the target already is that element. */
export function stepTargetChild(current: Element, rawTarget: Element): Element | null {
  if (current === rawTarget) return null;
  // The elements from the right-clicked one up to the child of the current target.
  const path: Element[] = [];
  let node: Element | null = rawTarget;
  for (let depth = 0; node && node !== current && depth < 512; node = parentOf(node), depth += 1) path.push(node);
  if (node !== current) return null;
  let at = path.length - 1;
  while (at > 0 && isBareWrapper(path[at] as Element, path[at - 1] as Element)) at -= 1;
  return path[at] ?? null;
}

/** The target of one right-click. Null for an event made by page script or one on this extension's own UI. */
export function captureContextMenuTarget(event: MouseEvent, byPerson: (event: Event) => boolean = (e) => e.isTrusted, now: number = Date.now()): ContextMenuTarget | null {
  if (!byPerson(event)) return null;
  const raw = eventElement(event);
  if (!raw) return null;
  return { rawTarget: new WeakRef(raw), semanticTarget: new WeakRef(resolveSemanticContainer(raw)), clientX: event.clientX, clientY: event.clientY, capturedAt: now };
}

/**
 * Remembers the latest right-click in the page, for the "Ask Dewee" context menu to act on.
 * `current()` gives it back while it is under a minute old and both elements are still on the page.
 */
export function watchContextMenuTarget(
  doc: Document,
  byPerson: (event: Event) => boolean = (event) => event.isTrusted,
  now: () => number = Date.now,
): { current(): ContextMenuTarget | null; clear(): void; dispose(): void } {
  let latest: ContextMenuTarget | null = null;
  const onContextMenu = (event: MouseEvent) => {
    latest = captureContextMenuTarget(event, byPerson, now());
  };
  const view = doc.defaultView;
  // On the window, in capture: a page that stops the event cannot hide the target.
  view?.addEventListener('contextmenu', onContextMenu, true);
  return {
    current() {
      if (!latest) return null;
      const fresh = now() - latest.capturedAt < CONTEXT_TARGET_TTL_MS;
      if (!fresh || !latest.rawTarget.deref()?.isConnected || !latest.semanticTarget.deref()?.isConnected) latest = null;
      return latest;
    },
    clear() {
      latest = null;
    },
    dispose() {
      latest = null;
      view?.removeEventListener('contextmenu', onContextMenu, true);
    },
  };
}
