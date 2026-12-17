/**
 * The split "Ask Dewee" pill shown next to text the person selects on a web page. The left half
 * runs the default action in one click; the right half opens the action menu. Nothing is read
 * until one of them is pressed, and then only the selection.
 *
 * Selections in form fields and editable areas are ignored unless the person turned on Ask Dewee
 * in text fields; a sensitive field (password, code, payment) never gets the pill either way.
 */
import { MAX_SELECTION, type AskButtonPosition } from '@/protocol/ask-selection';
import { BASE_CSS, GAP, ICONS, button, clampBox, icon, onPress, trusted, viewOf, type ByPerson, type Rect } from './ask-ui';
import { closedHost } from './dom-utils';
import { focusedEditable } from './input-writer';

const PILL_W = 150;
const PILL_H = 30;

/**
 * Top-left of the pill for a selection box. A fixed side lets the person keep the pill clear of
 * other extensions' popups (Google Translate shows its icon below the selection, for example).
 * Every placement is clamped inside the viewport.
 */
export function placeButton(rect: Rect, position: AskButtonPosition, view: { width: number; height: number }): { top: number; left: number } {
  let top: number;
  let left: number;
  const midY = (rect.top + rect.bottom) / 2 - PILL_H / 2;
  switch (position) {
    case 'top':
      top = rect.top - GAP - PILL_H;
      left = rect.left;
      break;
    case 'bottom':
      top = rect.bottom + GAP;
      left = rect.left;
      break;
    case 'left':
      top = midY;
      left = rect.left - GAP - PILL_W;
      break;
    case 'right':
      top = midY;
      left = rect.right + GAP;
      break;
    default:
      top = rect.bottom + GAP > view.height - 40 ? rect.top - 40 : rect.bottom + GAP;
      left = rect.right - 100;
  }
  return clampBox({ top, left }, { width: PILL_W, height: PILL_H }, view);
}

const STYLE = `
.pill { display: inline-flex; border-radius: 999px; background: #1b1840; color: #f4f2ff; border: 1px solid rgb(255 255 255 / 0.14); box-shadow: 0 6px 20px rgb(15 12 40 / 0.28); overflow: hidden; font-size: 12px; font-weight: 500; line-height: 1; }
.pill button { border: 0; border-radius: 0; color: inherit; display: inline-flex; align-items: center; gap: 6px; padding: 7px 9px; max-width: 220px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pill button:hover { background: #2a2560; }
.pill button:focus-visible { outline: 2px solid #8f7cff; outline-offset: -2px; }
.pill .more { padding: 7px 8px 7px 6px; border-left: 1px solid rgb(255 255 255 / 0.18); }
svg { width: 13px; height: 13px; }
`;

const FIELD = 'input, textarea, select';
const SPARKLE = 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z';

/** Fields whose selection is not page text: inputs, text areas and editable regions. */
function inEditable(node: Node | null): boolean {
  const element = node instanceof Element ? node : node?.parentElement;
  return Boolean(element && (element.closest(FIELD) || (element as HTMLElement).isContentEditable || element.closest('[contenteditable]:not([contenteditable="false" i])')));
}

/** Chrome reports text selected inside an input or text area with the field's parent as anchor, so check focus too. */
function focusInField(doc: Document): boolean {
  // Follow focus into web components, whose host element is all the document reports.
  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return Boolean(active && (active.matches(FIELD) || (active as HTMLElement).isContentEditable));
}

export function selectedText(doc: Document): { text: string; rect: DOMRect; range: Range } | null {
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  if (focusInField(doc) || inEditable(selection.anchorNode) || inEditable(selection.focusNode)) return null;
  const text = selection.toString().trim();
  if (!text) return null;
  const range = selection.getRangeAt(0);
  return { text: text.slice(0, MAX_SELECTION + 1), rect: range.getBoundingClientRect(), range: range.cloneRange() };
}

/** What the pill was shown for. A field's text is not here: it is read only when an action runs. */
export type PillTarget = { kind: 'selection'; text: string; range: Range; rect: Rect } | { kind: 'editable'; field: Element; rect: Rect };

export interface AskPillOptions {
  /** The left half's text for this target: the action it runs, or "Ask Dewee". Read each time the pill shows. */
  label(target: PillTarget): string;
  onRun(target: PillTarget): void;
  /** `at` is where the pill was, for the menu to open in its place. */
  onMenu(target: PillTarget, at: { top: number; left: number }): void;
  menuLabel?: () => string;
  /** Whether a press came from the person rather than page script (tests replace it, since they cannot make trusted events). */
  byPerson?: ByPerson;
  position?: () => AskButtonPosition;
  /** Whether the pill may also appear for a text field with nothing selected in it; text selected in one always offers it (never a sensitive field). */
  editable?: () => boolean;
}

export interface AskPill {
  /** The left half. */
  button: HTMLButtonElement;
  more: HTMLButtonElement;
  hide(): void;
  dispose(): void;
}

/** The focused text field with something in it, when the pill may be offered there. */
function editableTarget(doc: Document): PillTarget | null {
  const field = focusedEditable(doc);
  if (!field) return null;
  const control = field as HTMLInputElement;
  const empty = typeof control.value === 'string' ? control.value === '' : (field.textContent ?? '').trim() === '';
  return empty ? null : { kind: 'editable', field, rect: field.getBoundingClientRect() };
}

/** Text is selected inside the focused field: a clear ask, offered without the "in text fields" setting. */
function selectionInField(field: Element): boolean {
  const control = field as HTMLInputElement;
  if (typeof control.selectionStart === 'number') return control.selectionStart !== control.selectionEnd;
  const selection = field.ownerDocument.getSelection();
  return Boolean(selection && !selection.isCollapsed && field.contains(selection.anchorNode) && field.contains(selection.focusNode));
}

export function mountAskPill(doc: Document, options: AskPillOptions): AskPill {
  const byPerson = options.byPerson ?? trusted;
  const view = doc.defaultView;
  const { host, root } = closedHost(doc, 'dewee-ask', BASE_CSS + STYLE);
  const pill = doc.createElement('div');
  pill.className = 'ui pill';
  pill.hidden = true;
  const run = button(doc, '', '');
  const label = doc.createElement('span');
  run.append(icon(doc, SPARKLE), label);
  const more = button(doc, 'More actions', 'icon more', ICONS.chevron);
  more.setAttribute('aria-haspopup', 'menu');
  pill.append(run, more);
  root.append(pill);

  let current: PillTarget | null = null;
  let at = { top: 0, left: 0 };
  /** The selection changed since the pill last looked at it. A press that changes nothing shows nothing. */
  let changed = false;
  /** A look at the selection is due, because it changed before the release that scheduled it. */
  let due = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Where the selection was when the mouse went down. `selectionchange` is delivered later than the
   * change itself, so a quick double click can be released before it arrives.
   */
  const mark = () => {
    const selection = doc.getSelection();
    return selection ? ([selection.anchorNode, selection.anchorOffset, selection.focusNode, selection.focusOffset] as const) : null;
  };
  let pressed: ReturnType<typeof mark> = null;
  const movedSincePress = () => {
    const now = mark();
    return Boolean(pressed && now && pressed.some((part, i) => part !== now[i]));
  };

  const cancel = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    due = false;
  };
  const hide = () => {
    cancel();
    pill.hidden = true;
    current = null;
  };
  const show = (target: PillTarget | null) => {
    if (!target) return hide();
    current = target;
    label.textContent = options.label(target);
    const menuLabel = options.menuLabel?.();
    if (menuLabel) {
      more.title = menuLabel;
      more.setAttribute('aria-label', menuLabel);
    }
    at = placeButton(target.rect, options.position?.() ?? 'auto', viewOf(doc));
    pill.style.top = `${at.top}px`;
    pill.style.left = `${at.left}px`;
    if (!host.isConnected) doc.documentElement.append(host);
    pill.hidden = false;
  };
  const inField = (): PillTarget | null => {
    const target = editableTarget(doc);
    return target?.kind === 'editable' && (options.editable?.() || selectionInField(target.field)) ? target : null;
  };
  /** After the event settles: the page selection when it changed, else a text field the person is in. */
  const later = (event: Event, field: boolean) => {
    if (event.composedPath().includes(host)) return;
    // One release arrives as both `pointerup` and `mouseup`: the second must not undo the first.
    const fresh = due || changed;
    changed = false;
    if (!fresh && !field) return;
    cancel();
    due = fresh;
    timer = setTimeout(() => {
      timer = undefined;
      due = false;
      const picked = fresh || movedSincePress() ? selectedText(doc) : null;
      pressed = null;
      show(picked ? { kind: 'selection', ...picked } : field ? inField() : null);
    }, 0);
  };
  const onUp = (event: Event) => later(event, true);
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      changed = false;
      return hide();
    }
    // In a text field the pill follows a selection made with the keyboard, not every key typed.
    const field = focusedEditable(doc) as HTMLInputElement | null;
    later(event, Boolean(field && (typeof field.selectionStart === 'number' ? field.selectionStart !== field.selectionEnd : !doc.getSelection()?.isCollapsed)));
  };
  /** A press outside the pill dismisses it, and its own release must not bring it back. */
  const onDown = (event: Event) => {
    if (event.composedPath().includes(host)) return;
    changed = false;
    pressed = mark();
    hide();
  };
  // A selection can also vanish without a mouseup or keyup here: a click a page swallows, a page or
  // another extension clearing it, or a tap. Whenever it is gone, the pill goes too.
  const onSelectionChange = () => {
    changed = true;
    if (!pill.hidden && current?.kind === 'selection' && !selectedText(doc)) hide();
  };
  const onInput = (event: Event) => {
    if (!event.composedPath().includes(host)) hide();
  };

  // Keep the page selection, and the field's focus, while the pill is pressed.
  pill.addEventListener('mousedown', (event) => event.preventDefault());
  // Only a real click: a page cannot press the pill from script to slip its own text into a request.
  onPress(run, byPerson, () => {
    const target = current;
    if (!target) return;
    hide();
    options.onRun(target);
  });
  onPress(more, byPerson, () => {
    const target = current;
    if (!target) return;
    const place = at;
    hide();
    options.onMenu(target, place);
  });

  doc.addEventListener('mouseup', onUp);
  doc.addEventListener('pointerup', onUp);
  doc.addEventListener('keyup', onKey);
  // On the window, in capture: a page stopping the event on the document cannot keep the pill up.
  view?.addEventListener('pointerdown', onDown, true);
  view?.addEventListener('mousedown', onDown, true);
  view?.addEventListener('input', onInput, true);
  doc.addEventListener('selectionchange', onSelectionChange);
  view?.addEventListener('scroll', hide, { passive: true, capture: true });
  view?.addEventListener('blur', hide);
  view?.addEventListener('pagehide', hide);

  const dispose = () => {
    cancel();
    doc.removeEventListener('mouseup', onUp);
    doc.removeEventListener('pointerup', onUp);
    doc.removeEventListener('keyup', onKey);
    view?.removeEventListener('pointerdown', onDown, true);
    view?.removeEventListener('mousedown', onDown, true);
    view?.removeEventListener('input', onInput, true);
    doc.removeEventListener('selectionchange', onSelectionChange);
    view?.removeEventListener('scroll', hide, { capture: true });
    view?.removeEventListener('blur', hide);
    view?.removeEventListener('pagehide', hide);
    host.remove();
  };
  return { button: run, more, hide, dispose };
}
