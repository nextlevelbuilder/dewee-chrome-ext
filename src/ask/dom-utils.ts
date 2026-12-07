/** Small DOM helpers shared by the Ask Dewee page tools. They read structure and style only, never field values. */

export const collapse = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim();
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text);
export const tagOf = (el: Element): string => el.tagName.toUpperCase();

/** The element above, out of a shadow root through its host. */
export const parentOf = (el: Element): Element | null => el.parentElement ?? (el.getRootNode() as ShadowRoot).host ?? null;

/** `<html>` and `<body>`: never a target, they stand for the whole page. */
export const isPageRoot = (el: Element): boolean => el === el.ownerDocument.documentElement || el === el.ownerDocument.body;

/** The element with keyboard focus, followed through open shadow roots. */
export function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  for (let depth = 0; active?.shadowRoot?.activeElement && depth < 64; depth += 1) active = active.shadowRoot.activeElement;
  return active;
}

/** Hidden by attribute or by style. Only the element itself is judged; callers walk from the top. */
export function isHiddenElement(el: Element): boolean {
  if ((el as HTMLElement).hidden || el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return true;
  if (tagOf(el) === 'INPUT' && (el.getAttribute('type') ?? '').toLowerCase() === 'hidden') return true;
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  return Boolean(style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'));
}

/** Tags of the elements this extension adds to a page; they are never a target. */
const OWN_TAGS = new Set(['DEWEE-ASK', 'DEWEE-INSPECTOR', 'DEWEE-ASK-MENU', 'DEWEE-ASK-RESULT', 'DEWEE-ASK-BADGE', 'DEWEE-ASK-TOAST', 'DEWEE-ASK-TARGET']);
export const isOwnUi = (node: EventTarget | null | undefined): boolean => node instanceof Element && OWN_TAGS.has(tagOf(node));

/** The innermost element an event happened on, through open shadow roots; null inside this extension's own UI. */
export function eventElement(event: Event): Element | null {
  // The path is there only while the event is being dispatched; afterwards the target stands in.
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const first = (path[0] ?? event.target) as Node | null;
  const el = first && first.nodeType === Node.ELEMENT_NODE ? (first as Element) : (first?.parentElement ?? null);
  for (let node = el; node; node = parentOf(node)) if (isOwnUi(node)) return null;
  return el;
}

/** An empty element with a closed shadow root and one style sheet: page script cannot reach inside. */
export function closedHost(doc: Document, tag: string, css: string): { host: HTMLElement; root: ShadowRoot } {
  const host = doc.createElement(tag);
  const root = host.attachShadow({ mode: 'closed' });
  if ('adoptedStyleSheets' in root && typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype) {
    // Constructed sheets are not blocked by a page's style-src policy.
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
  } else {
    const style = doc.createElement('style');
    style.textContent = css;
    root.append(style);
  }
  return { host, root };
}
