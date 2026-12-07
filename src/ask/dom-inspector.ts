/**
 * Pick an element on the page by pointing at it. The person starts it (a button in the Ask Dewee
 * menu, or Alt+Shift+I); a frame follows the pointer, a click chooses the element and Escape leaves.
 * The frame lives in a closed shadow root and takes no pointer events, so the page neither sees it
 * nor loses clicks to it once the inspector is gone. Nothing is read from the page while pointing;
 * the chosen element is described by `extractElementSummary`.
 */
import { closedHost, eventElement, isPageRoot } from './dom-utils';

export { extractElementSummary, REDACTED, SUMMARY_MAX_CHARS, type ElementSummary } from './element-summary';
export { captureContextMenuTarget, CONTEXT_TARGET_TTL_MS, resolveSemanticContainer, stepTargetChild, stepTargetParent, watchContextMenuTarget, type ContextMenuTarget } from './semantic-target';

export interface InspectorOptions {
  onPick(el: Element): void;
  onCancel?(): void;
  /** Whether an event came from the person and not from page script (tests replace it: they cannot make trusted events). */
  byPerson?: (event: Event) => boolean;
}

export interface Inspector {
  readonly active: boolean;
  /** Ends the inspector without a choice; `onCancel` is not called. */
  stop(): void;
}

const STYLE = `
:host { all: initial; }
.box, .tip { position: fixed; z-index: 2147483647; pointer-events: none; box-sizing: border-box; }
.box { border: 2px solid #8f7cff; border-radius: 3px; background: rgb(143 124 255 / 0.14); }
.tip {
  padding: 3px 7px; border-radius: 4px; background: #1b1840; color: #f4f2ff; white-space: nowrap;
  font: 500 11px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; letter-spacing: 0;
}
`;
const TIP_H = 22;
const GAP = 6;

/** Alt+Shift+I, by the physical key so a keyboard layout that types another character still matches. */
export function isInspectShortcut(event: KeyboardEvent): boolean {
  return event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && (event.code === 'KeyI' || (!event.code && event.key.toLowerCase() === 'i'));
}

export function startInspector(doc: Document, options: InspectorOptions): Inspector {
  const view = doc.defaultView;
  const byPerson = options.byPerson ?? ((event: Event) => event.isTrusted);
  const { host, root } = closedHost(doc, 'dewee-inspector', STYLE);
  host.setAttribute('aria-hidden', 'true');
  const box = doc.createElement('div');
  box.className = 'box';
  const tip = doc.createElement('div');
  tip.className = 'tip';
  box.hidden = tip.hidden = true;
  root.append(box, tip);
  let current: Element | null = null;
  let active = true;

  const draw = () => {
    if (!current?.isConnected) {
      box.hidden = tip.hidden = true;
      return;
    }
    const rect = current.getBoundingClientRect();
    box.style.cssText = `left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px`;
    // Only the tag and the size: never text from the page.
    tip.textContent = `${current.tagName.toLowerCase()}  ${Math.round(rect.width)} × ${Math.round(rect.height)}`;
    const above = rect.top - TIP_H - GAP;
    tip.style.cssText = `left:${Math.max(GAP, rect.left)}px;top:${above >= GAP ? above : Math.max(GAP, rect.bottom + GAP)}px`;
    box.hidden = tip.hidden = false;
  };
  const pointAt = (event: Event) => {
    const el = eventElement(event);
    if (!el || isPageRoot(el) || el === current) return;
    current = el;
    draw();
  };
  /** Keeps a press by the person from reaching the page while it only chooses an element. */
  const swallow = (event: Event) => {
    if (!byPerson(event)) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  };
  const onClick = (event: Event) => {
    if (!swallow(event)) return;
    const el = eventElement(event);
    const picked = el && !isPageRoot(el) ? el : current;
    if (!picked) return;
    stop();
    options.onPick(picked);
  };
  const onKey = (event: Event) => {
    if ((event as KeyboardEvent).key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    stop();
    options.onCancel?.();
  };

  // On the window, in capture: before the page's own handlers and whatever they stop.
  const listeners: Array<[string, (event: Event) => void, AddEventListenerOptions]> = [
    ['mousemove', pointAt, { capture: true, passive: true }],
    ['pointerdown', swallow, { capture: true }],
    ['mousedown', swallow, { capture: true }],
    ['pointerup', swallow, { capture: true }],
    ['mouseup', swallow, { capture: true }],
    ['click', onClick, { capture: true }],
    ['keydown', onKey, { capture: true }],
    ['scroll', draw, { capture: true, passive: true }],
    ['resize', draw, { passive: true }],
  ];

  function stop() {
    if (!active) return;
    active = false;
    for (const [type, handler, listenerOptions] of listeners) view?.removeEventListener(type, handler, listenerOptions);
    current = null;
    host.remove();
  }

  for (const [type, handler, listenerOptions] of listeners) view?.addEventListener(type, handler, listenerOptions);
  doc.documentElement.append(host);
  return {
    get active() {
      return active;
    },
    stop,
  };
}

/**
 * Alt+Shift+I starts the inspector, and pressed again leaves it. Only a key the person pressed counts.
 * `dispose` removes the shortcut and any inspector it started.
 */
export function mountInspectorShortcut(doc: Document, options: InspectorOptions): { dispose(): void } {
  const view = doc.defaultView;
  const byPerson = options.byPerson ?? ((event: Event) => event.isTrusted);
  let inspector: Inspector | null = null;
  const onKey = (event: KeyboardEvent) => {
    if (!isInspectShortcut(event) || event.repeat || !byPerson(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (inspector?.active) {
      inspector.stop();
      options.onCancel?.();
    } else {
      inspector = startInspector(doc, options);
    }
  };
  view?.addEventListener('keydown', onKey, true);
  return {
    dispose() {
      view?.removeEventListener('keydown', onKey, true);
      inspector?.stop();
      inspector = null;
    },
  };
}
