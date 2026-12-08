/**
 * The text a person can see under an element, read with the snapshot's own rules: hidden and
 * `aria-hidden` nodes, skipped tags and frames outside the grant are left out, and nothing below a
 * sensitive editable is read. `extract` and the text conditions of `wait` both use it, so neither
 * shows or confirms text the snapshot hides.
 */
import { REDACTED } from './extract-shape';
import { isSensitive, isTextEntry } from './sensitive-dom';
import { collapse, tagOf, type PageKit } from './page-kit';

const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TD', 'TH', 'TR', 'UL',
]);
/** Inputs that hold no text of their own. */
const VALUELESS_INPUTS = new Set(['checkbox', 'radio', 'file', 'image', 'range', 'color', 'hidden']);

export interface TextOptions {
  /** Also what form fields hold: their value, or `[redacted]` for a sensitive one. Off for text matching. */
  values: boolean;
}

/**
 * Calls `emit` with every piece of visible text under `root` (itself included), in document order,
 * and with a line break around block elements. `emit` returns false to stop.
 */
export function visibleText(kit: PageKit, root: Element, options: TextOptions, emit: (piece: string) => boolean): void {
  let stopped = false;
  const out = (piece: string) => {
    if (!stopped && piece && !emit(piece)) stopped = true;
  };

  const children = (node: Element | ShadowRoot) => {
    for (const child of [...node.childNodes]) {
      if (stopped) return;
      if (child.nodeType === Node.TEXT_NODE) out(child.textContent ?? '');
      else if (child.nodeType === Node.ELEMENT_NODE) element(child as Element);
    }
  };

  const element = (el: Element) => {
    if (kit.skipped(el) || !kit.isVisible(el)) return;
    const tag = tagOf(el);
    if (tag === 'IFRAME' || tag === 'FRAME') {
      let inner: Document | null;
      try {
        inner = (el as HTMLIFrameElement).contentDocument;
      } catch {
        inner = null;
      }
      // As in the snapshot: only a same-origin frame whose origin is in the grant.
      if (inner?.body && kit.origins.includes(kit.pageOrigin(inner))) element(inner.body);
      return;
    }
    // A sensitive editable that is not a form control: its text is its value.
    if (isTextEntry(el) && isSensitive(el)) {
      if (options.values) out(` ${REDACTED} `);
      return;
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (!options.values) return;
      if (isSensitive(el)) return out(` ${REDACTED} `);
      if (tag === 'SELECT') return out(` ${[...(el as HTMLSelectElement).selectedOptions].map((option) => collapse(option.textContent)).join(', ')} `);
      if (tag === 'INPUT' && VALUELESS_INPUTS.has(((el as HTMLInputElement).getAttribute('type') ?? '').toLowerCase())) return;
      return out(` ${(el as HTMLInputElement).value} `);
    }
    const block = BLOCK_TAGS.has(tag);
    if (block) out('\n');
    children(el);
    const shadow = (el as HTMLElement).shadowRoot;
    if (shadow) children(shadow);
    if (block) out('\n');
  };

  element(root);
}

/** The visible text of an element on one line, whitespace collapsed. */
export function flatText(kit: PageKit, root: Element, options: TextOptions, max = Number.POSITIVE_INFINITY): string {
  let text = '';
  visibleText(kit, root, options, (piece) => {
    text += piece;
    return text.length <= max * 2 + 64;
  });
  return collapse(text);
}
