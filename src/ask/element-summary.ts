/**
 * A short description of the element the person pointed at, for an Ask Dewee action: what it is,
 * its visible text and its media addresses. Scripts, styles, frames and hidden parts are not read,
 * and a sensitive field shows as `[redacted]`: its value is never read at all.
 */
import { isEditableField } from '@/browser/sensitive';
import { isGuardedField, isInsideGuarded, isSensitiveToRead, isTextEntry } from '@/browser/sensitive-dom';
import { clip, collapse, isHiddenElement, isPageRoot, tagOf } from './dom-utils';
import { extractMedia, type MediaItem } from './media-extractor';
import { stepTargetChild, stepTargetParent } from './semantic-target';

export interface ElementSummary {
  /** Lower-case tag name. */
  tag: string;
  role: string;
  accessibleName: string;
  textPreview: string;
  editable: boolean;
  sensitive: boolean;
  rect: { x: number; y: number; width: number; height: number };
  media: MediaItem[];
  canExpandParent: boolean;
  canShrinkChild: boolean;
}

export const SUMMARY_MAX_CHARS = 4000;
export const REDACTED = '[redacted]';
const NAME_MAX = 200;
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED']);
const CONTROL_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const IMPLICIT_ROLES: Record<string, string> = {
  ARTICLE: 'article', BUTTON: 'button', IMG: 'img', NAV: 'navigation', MAIN: 'main', TEXTAREA: 'textbox', SELECT: 'combobox', LI: 'listitem', UL: 'list', OL: 'list',
  H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading', SECTION: 'region', FORM: 'form', TABLE: 'table',
};

function roleOf(el: Element): string {
  const explicit = collapse(el.getAttribute('role')).split(' ')[0];
  if (explicit) return explicit;
  const tag = tagOf(el);
  if (tag === 'A') return el.hasAttribute('href') ? 'link' : '';
  if (tag === 'INPUT') return 'textbox';
  return IMPLICIT_ROLES[tag] ?? (isTextEntry(el) ? 'textbox' : '');
}

/** What labels the element. Its own text is never used: for a field that text is the value. */
function nameOf(el: Element): string {
  const root = el.getRootNode() as Document | ShadowRoot;
  const labelledBy = (el.getAttribute('aria-labelledby') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => (typeof root.getElementById === 'function' ? root.getElementById(id) : null))
    .filter((found): found is HTMLElement => Boolean(found) && !isHiddenFromTop(found as Element) && !isSensitiveToRead(found as Element))
    .map((found) => visibleText(found, NAME_MAX, ''))
    .join(' ');
  const labels = CONTROL_TAGS.has(tagOf(el)) ? [...((el as HTMLInputElement).labels ?? [])].map((label) => visibleText(label, NAME_MAX, '')).join(' ') : '';
  const name = [el.getAttribute('aria-label'), labelledBy, el.getAttribute('alt'), labels, el.getAttribute('placeholder'), el.getAttribute('title')].map((text) => collapse(text)).find(Boolean);
  return clip(name ?? '', NAME_MAX);
}

function isEditable(el: Element): boolean {
  return isEditableField({ tag: tagOf(el), type: el.getAttribute('type'), readonly: (el as HTMLInputElement).readOnly === true, contenteditable: el.getAttribute('contenteditable') });
}

/**
 * The visible text below `root`. Whatever the guard holds back shows as `marker` (nothing, for a
 * label), and what the person typed into other fields is left out.
 */
function visibleText(root: Element, maxChars: number, marker: string = REDACTED): string {
  const parts: string[] = [];
  let used = 0;
  const push = (text: string) => {
    const clean = collapse(text);
    if (!clean) return;
    parts.push(clean);
    used += clean.length + 1;
  };
  const visit = (node: Node) => {
    if (used > maxChars) return;
    if (node.nodeType === Node.TEXT_NODE) return push(node.textContent ?? '');
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      const tag = tagOf(el);
      if (SKIP_TAGS.has(tag) || isHiddenElement(el)) return;
      // Every element, not only fields: a page can show a code or a revealed password in a plain element.
      if (isGuardedField(el)) return push(marker);
      // What the person typed into other fields is not part of the thing they pointed at.
      if (CONTROL_TAGS.has(tag)) return;
      const shadow = (el as HTMLElement).shadowRoot;
      if (shadow) visit(shadow);
    }
    for (const child of [...node.childNodes]) visit(child);
  };
  for (const child of [...root.childNodes]) visit(child);
  const shadow = (root as HTMLElement).shadowRoot;
  if (shadow) visit(shadow);
  return clip(parts.join(' '), maxChars);
}

/** Hidden itself or inside something hidden. */
function isHiddenFromTop(el: Element): boolean {
  for (let node: Element | null = el; node; node = node.parentElement) if (isHiddenElement(node)) return true;
  return false;
}

/**
 * Describes one element of the top page. Null for an element of another document (a frame), which
 * is never read. `rawTarget` is the element first pointed at, when the current one was widened from it.
 */
export function extractElementSummary(el: Element, maxChars: number = SUMMARY_MAX_CHARS, rawTarget?: Element): ElementSummary | null {
  if (el.ownerDocument !== document || !el.isConnected) return null;
  const tag = tagOf(el);
  // The same rule as the walk down in `visibleText`: text held back in a summary of the element
  // around it is held back when the person points inside it.
  const sensitive = isSensitiveToRead(el);
  const rect = el.getBoundingClientRect();
  const editable = isEditable(el) && !sensitive;
  let textPreview = '';
  if (sensitive) textPreview = REDACTED;
  else if (isHiddenFromTop(el) || SKIP_TAGS.has(tag)) textPreview = '';
  else if (tag === 'INPUT' || tag === 'TEXTAREA') textPreview = editable ? clip(collapse((el as HTMLInputElement).value), maxChars) : '';
  else if (tag !== 'SELECT') textPreview = visibleText(el, maxChars);
  return {
    tag: tag.toLowerCase(),
    role: roleOf(el),
    // Inside a held-back element, an `alt` or a title is as much its content as the text is.
    accessibleName: isInsideGuarded(el) ? '' : nameOf(el),
    textPreview,
    editable,
    sensitive,
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    media: sensitive || isPageRoot(el) ? [] : extractMedia(el),
    canExpandParent: stepTargetParent(el) !== null,
    canShrinkChild: rawTarget ? stepTargetChild(el, rawTarget) !== null : false,
  };
}
