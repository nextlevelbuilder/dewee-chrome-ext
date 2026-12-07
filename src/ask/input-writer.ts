/**
 * Changes the text of the field the person is typing in, for an Ask Dewee action they started, and
 * takes the change back on Undo. It runs in the page's isolated world.
 *
 * What it never does: read or write a sensitive field (`isSensitiveElement`), submit a form, or send
 * a key. A change is made only after its undo step is kept, in memory in this page and nowhere else.
 */
import { editorText, insertEditableText, replaceEditableText, setValue } from '@/browser/editable-write';
import { isSensitiveElement, isSensitiveToRead } from '@/browser/sensitive-dom';
import { deepActiveElement, tagOf } from './dom-utils';

export type WriteMode = 'replace_selection' | 'replace_all' | 'insert_after';

export interface EditableTarget {
  elementRef: WeakRef<Element>;
  /** The field's text when it was captured, and again after each write made through this target. */
  initialValue: string;
  /** Selection of an `<input>` or `<textarea>`; absent for types that have none (email). */
  selectionStart?: number;
  selectionEnd?: number;
  /** Selection of a contenteditable editor. */
  rangeClone?: Range;
  /** Counts the edits made in the field since the capture that did not come from this module. */
  version: number;
  /** Stops watching the field. */
  release(): void;
}

export type WriteFailure = 'detached' | 'sensitive' | 'not_editable' | 'no_selection' | 'undo_unavailable';
export type AutoReplaceBlock = WriteFailure | 'edited' | 'injection_flagged';

export interface UndoEntry {
  elementRef: WeakRef<Element>;
  /** The whole text before the write. */
  value: string;
  selectionStart?: number;
  selectionEnd?: number;
  /** For an editor: where the write went, what it put there and what it replaced. */
  span?: { start: number; inserted: string; removed: string };
}

export type WriteResult<Failure = WriteFailure> = { ok: true; undo: UndoEntry } | { ok: false; reason: Failure };
export type UndoResult = { ok: true } | { ok: false; reason: 'nothing_to_undo' | 'detached' | 'sensitive' };

/** Text inputs a replacement makes sense in. A date or number field would turn most text into nothing. */
const TEXT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel']);
const EDITOR = '[contenteditable]:not([contenteditable="false" i])';
/** Undo steps kept for one page; older ones fall off. */
export const UNDO_MAX = 20;

const undoStack: UndoEntry[] = [];
/** Above zero while this module changes a field, so its own input events are not counted as the person's. */
let writing = 0;

type Control = HTMLInputElement | HTMLTextAreaElement;
const isControl = (el: Element): el is Control => tagOf(el) === 'INPUT' || tagOf(el) === 'TEXTAREA';

/** The field that would take the text: a text `<input>`, a `<textarea>` or the editor around the element. */
function editableHost(el: Element): Element | null {
  if (isControl(el)) {
    if (tagOf(el) === 'INPUT' && !TEXT_TYPES.has((el.getAttribute('type') ?? '').toLowerCase())) return null;
    return el.readOnly || el.disabled ? null : el;
  }
  return el.closest(EDITOR);
}

/** An editor's text as it reads, line breaks included where the browser lays them out. */
const editorValue = (el: Element): string => (el as HTMLElement).innerText ?? el.textContent ?? '';
const valueOf = (el: Element): string => (isControl(el) ? el.value : editorValue(el));

function controlSelection(el: Control): { start: number; end: number } | null {
  try {
    const { selectionStart: start, selectionEnd: end } = el;
    return start === null || end === null ? null : { start, end };
  } catch {
    return null;
  }
}

/** The page's selection when it lies inside the editor. */
function editorSelection(el: Element): Range | null {
  const selection = el.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  return el.contains(range.startContainer) && el.contains(range.endContainer) ? range.cloneRange() : null;
}

/**
 * The text field that has focus, when Ask Dewee may work on it. Null when focus is elsewhere or the
 * field is held back by either guard: what the read side redacts is never captured for writing.
 */
export function focusedEditable(doc: Document): Element | null {
  const active = deepActiveElement(doc);
  const el = active ? editableHost(active) : null;
  return el && el.isConnected && !isSensitiveElement(el) && !isSensitiveToRead(el) ? el : null;
}

/**
 * Remembers the field that has focus and where the selection is in it. Null when focus is not in an
 * editable field or the field is sensitive; a sensitive field's value is never read.
 */
export function captureEditableTarget(doc: Document): EditableTarget | null {
  const el = focusedEditable(doc);
  if (!el) return null;
  const onEdit = () => {
    if (writing === 0) target.version += 1;
  };
  const target: EditableTarget = {
    elementRef: new WeakRef(el),
    initialValue: valueOf(el),
    version: 0,
    release() {
      el.removeEventListener('beforeinput', onEdit, true);
      el.removeEventListener('input', onEdit, true);
    },
  };
  if (isControl(el)) {
    const selection = controlSelection(el);
    if (selection) [target.selectionStart, target.selectionEnd] = [selection.start, selection.end];
  } else {
    target.rangeClone = editorSelection(el) ?? undefined;
  }
  el.addEventListener('beforeinput', onEdit, true);
  el.addEventListener('input', onEdit, true);
  return target;
}

/** The target's field when it is still on the page, still editable and not sensitive. */
function liveElement(target: EditableTarget): { ok: true; el: Element } | { ok: false; reason: WriteFailure } {
  const el = target.elementRef.deref();
  if (!el || !el.isConnected) return { ok: false, reason: 'detached' };
  if (isSensitiveElement(el)) return { ok: false, reason: 'sensitive' };
  return editableHost(el) === el ? { ok: true, el } : { ok: false, reason: 'not_editable' };
}

/** The field holds what it held at the capture: no typing, and no change made behind the events. */
const untouched = (target: EditableTarget, el: Element): boolean => target.version === 0 && valueOf(el) === target.initialValue;

function forget(entry: UndoEntry) {
  const at = undoStack.lastIndexOf(entry);
  if (at >= 0) undoStack.splice(at, 1);
}

/**
 * Whether a result may replace the field's text without the person confirming it first. All must
 * hold: the field is still on the page, editable and not sensitive; nothing changed in it since the
 * capture; the guard model answered that the page text is not a prompt injection (no answer counts
 * as flagged); and the undo step for this field is already kept. The write itself never submits.
 */
export function autoReplaceBlock(target: EditableTarget, check: { injectionFlagged: boolean; undo: UndoEntry | null }): AutoReplaceBlock | null {
  const early = blockedBeforeUndo(target, check.injectionFlagged);
  if (early) return early;
  if (!check.undo || !undoStack.includes(check.undo) || check.undo.elementRef.deref() !== target.elementRef.deref()) return 'undo_unavailable';
  return null;
}

/** The conditions that need no undo step, checked first so a refusal costs none. */
function blockedBeforeUndo(target: EditableTarget, injectionFlagged: boolean): AutoReplaceBlock | null {
  const live = liveElement(target);
  if (!live.ok) return live.reason;
  if (!untouched(target, live.el)) return 'edited';
  return injectionFlagged !== false ? 'injection_flagged' : null;
}

export const canAutoReplace = (target: EditableTarget, check: { injectionFlagged: boolean; undo: UndoEntry | null }): boolean => autoReplaceBlock(target, check) === null;

/** Keeps the field's current text and selection so the next write can be taken back. Null for a field that may not be read. */
export function recordUndo(target: EditableTarget): UndoEntry | null {
  const live = liveElement(target);
  if (!live.ok) return null;
  const entry: UndoEntry = { elementRef: target.elementRef, value: valueOf(live.el) };
  if (isControl(live.el)) {
    const selection = controlSelection(live.el);
    if (selection) [entry.selectionStart, entry.selectionEnd] = [selection.start, selection.end];
  }
  undoStack.push(entry);
  if (undoStack.length > UNDO_MAX) undoStack.shift();
  return entry;
}

type Plan = { kind: 'control'; start: number; end: number } | { kind: 'all' } | { kind: 'range'; range: Range };

function planControl(target: EditableTarget, el: Control, mode: WriteMode): Plan | null {
  if (mode === 'replace_all') return { kind: 'control', start: 0, end: el.value.length };
  // Offsets from the capture are good only while the text is the same; after that the live ones are.
  const captured = untouched(target, el) && target.selectionStart !== undefined && target.selectionEnd !== undefined;
  const selection = captured ? { start: target.selectionStart as number, end: target.selectionEnd as number } : controlSelection(el);
  if (mode === 'replace_selection') return selection ? { kind: 'control', ...selection } : null;
  const at = selection && selection.end > selection.start ? selection.end : el.value.length;
  return { kind: 'control', start: at, end: at };
}

function planEditor(target: EditableTarget, el: Element, mode: WriteMode): Plan | null {
  if (mode === 'replace_all') return { kind: 'all' };
  const saved = target.rangeClone;
  const captured = untouched(target, el) && saved && el.contains(saved.startContainer) && el.contains(saved.endContainer);
  const range = captured ? saved.cloneRange() : editorSelection(el);
  if (mode === 'replace_selection') return range ? { kind: 'range', range } : null;
  if (range && !range.collapsed) {
    range.collapse(false);
    return { kind: 'range', range };
  }
  const end = el.ownerDocument.createRange();
  end.selectNodeContents(el);
  end.collapse(false);
  return { kind: 'range', range: end };
}

/** How many characters of the editor's text come before the start of the range. */
function offsetIn(el: Element, range: Range): number {
  const lead = el.ownerDocument.createRange();
  lead.selectNodeContents(el);
  lead.setEnd(range.startContainer, range.startOffset);
  return lead.toString().length;
}

/** The range covering characters `start` to `end` of the editor's text. */
function rangeAt(el: Element, start: number, end: number): Range | null {
  const doc = el.ownerDocument;
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  let seen = 0;
  let open = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (!open && start <= seen + length) {
      range.setStart(node, start - seen);
      open = true;
    }
    if (open && end <= seen + length) {
      range.setEnd(node, end - seen);
      return range;
    }
    seen += length;
  }
  return null;
}

function apply(el: Element, plan: Plan, text: string, entry: UndoEntry) {
  writing += 1;
  try {
    if (plan.kind === 'control') {
      const control = el as Control;
      try {
        control.setRangeText(text, plan.start, plan.end, 'end');
        const view = el.ownerDocument.defaultView ?? window;
        el.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new view.Event('change', { bubbles: true }));
      } catch {
        // Types without a text selection (email) take the whole new value instead.
        setValue(el, control.value.slice(0, plan.start) + text + control.value.slice(plan.end));
      }
      return;
    }
    // Editors read the selection and need focus to take a change through their own input handling.
    (el as HTMLElement).focus?.({ preventScroll: true });
    if (plan.kind === 'all') return replaceEditableText(el, text);
    entry.span = { start: offsetIn(el, plan.range), inserted: text, removed: plan.range.toString() };
    insertEditableText(el, plan.range, text);
  } finally {
    writing -= 1;
  }
}

/** After a write the target describes the field as it is now, so a later edit by the person still shows. */
function rebase(target: EditableTarget, el: Element) {
  target.initialValue = valueOf(el);
  if (isControl(el)) {
    const selection = controlSelection(el);
    [target.selectionStart, target.selectionEnd] = selection ? [selection.start, selection.end] : [undefined, undefined];
  } else {
    target.rangeClone = editorSelection(el) ?? undefined;
  }
}

function write(target: EditableTarget, mode: WriteMode, text: string, auto?: { injectionFlagged: boolean }): WriteResult<AutoReplaceBlock> {
  const live = liveElement(target);
  if (!live.ok) return live;
  const el = live.el;
  const plan = isControl(el) ? planControl(target, el, mode) : planEditor(target, el, mode);
  if (!plan) return { ok: false, reason: 'no_selection' };
  const early = auto ? blockedBeforeUndo(target, auto.injectionFlagged) : null;
  if (early) return { ok: false, reason: early };
  // The undo step is kept before anything on the page changes.
  const undo = recordUndo(target);
  if (!undo) return { ok: false, reason: 'undo_unavailable' };
  const blocked = auto ? autoReplaceBlock(target, { injectionFlagged: auto.injectionFlagged, undo }) : null;
  if (blocked) {
    forget(undo);
    return { ok: false, reason: blocked };
  }
  apply(el, plan, text, undo);
  rebase(target, el);
  return { ok: true, undo };
}

/** A change the person confirmed (Replace or Insert after a preview). */
export function writeToTarget(target: EditableTarget, mode: WriteMode, text: string): WriteResult {
  return write(target, mode, text) as WriteResult;
}

/** A change made without a preview: refused unless every auto-replace condition holds. */
export function autoReplace(target: EditableTarget, mode: WriteMode, text: string, check: { injectionFlagged: boolean }): WriteResult<AutoReplaceBlock> {
  return write(target, mode, text, check);
}

function restore(el: Element, entry: UndoEntry) {
  writing += 1;
  try {
    if (isControl(el)) {
      setValue(el, entry.value);
      try {
        if (entry.selectionStart !== undefined && entry.selectionEnd !== undefined) el.setSelectionRange(entry.selectionStart, entry.selectionEnd);
      } catch {
        // No text selection on this type.
      }
      return;
    }
    (el as HTMLElement).focus?.({ preventScroll: true });
    // Take back only what the write put in, so the rest of a rich editor keeps its formatting.
    const span = entry.span;
    const range = span ? rangeAt(el, span.start, span.start + span.inserted.length) : null;
    if (span && range && range.toString() === span.inserted) insertEditableText(el, range, span.removed);
    if (editorText(el) !== entry.value.replace(/\s+/g, ' ').trim()) replaceEditableText(el, entry.value);
  } finally {
    writing -= 1;
  }
}

/**
 * Takes back the latest write (of this target's field when one is given) and puts the earlier text
 * back. A field that left the page or became sensitive is left alone and its step is dropped.
 */
export function undoLastWrite(target?: EditableTarget): UndoResult {
  const wanted = target?.elementRef.deref();
  let at = undoStack.length - 1;
  if (target) while (at >= 0 && undoStack[at]?.elementRef.deref() !== wanted) at -= 1;
  const entry = at >= 0 ? undoStack.splice(at, 1)[0] : undefined;
  if (!entry) return { ok: false, reason: 'nothing_to_undo' };
  const el = entry.elementRef.deref();
  if (!el || !el.isConnected) return { ok: false, reason: 'detached' };
  if (isSensitiveElement(el)) return { ok: false, reason: 'sensitive' };
  restore(el, entry);
  if (target) rebase(target, el);
  return { ok: true };
}

/** How many writes can still be taken back in this page. */
export const undoDepth = (): number => undoStack.length;

/** Drops every undo step, for when the feature is turned off in the page. */
export function clearUndoStack() {
  undoStack.length = 0;
}
