/**
 * What an allowed key combination does. Synthetic key events carry no default action, so the page
 * script applies the harmless ones itself after the page let the `keydown` through: moving focus
 * back, a line break, extending the selection, selecting all of the focused field.
 *
 * Bundled into the page script: no schema library.
 */
import { setValue } from './editable-write';
import type { AnyPressKey, PressModifier } from './keys';
import { isSelectAll } from './keys';

type TextControl = HTMLInputElement | HTMLTextAreaElement;

const isTextControl = (el: Element): el is TextControl => {
  const tag = el.tagName.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  // Only inputs that have a caret: the others throw on a selection range.
  return tag === 'INPUT' && ['', 'text', 'search', 'url', 'tel'].includes((el.getAttribute('type') ?? '').toLowerCase());
};

/** Moves the moving end of the selection of a text control, keeping the other end where it is. */
function extendInControl(el: TextControl, key: AnyPressKey) {
  const start = el.selectionStart ?? 0;
  const end = el.selectionEnd ?? start;
  const backward = el.selectionDirection === 'backward';
  const anchor = backward ? end : start;
  const focus = backward ? start : end;
  const text = el.value;
  let next = focus;
  if (key === 'ArrowLeft') next = Math.max(0, focus - 1);
  else if (key === 'ArrowRight') next = Math.min(text.length, focus + 1);
  else if (key === 'ArrowUp' || key === 'ArrowDown') {
    // By line of the text itself (not as wrapped on screen); a single line goes to its start or end.
    const lineStart = text.lastIndexOf('\n', focus - 1) + 1;
    const column = focus - lineStart;
    if (key === 'ArrowUp') {
      if (lineStart === 0) next = 0;
      else {
        const previousStart = text.lastIndexOf('\n', lineStart - 2) + 1;
        next = Math.min(previousStart + column, lineStart - 1);
      }
    } else {
      const lineEnd = text.indexOf('\n', focus);
      if (lineEnd === -1) next = text.length;
      else {
        const nextEnd = text.indexOf('\n', lineEnd + 1);
        next = Math.min(lineEnd + 1 + column, nextEnd === -1 ? text.length : nextEnd);
      }
    }
  }
  el.setSelectionRange(Math.min(anchor, next), Math.max(anchor, next), next < anchor ? 'backward' : 'forward');
}

const ARROWS: Partial<Record<AnyPressKey, [direction: 'backward' | 'forward', granularity: 'character' | 'line']>> = {
  ArrowLeft: ['backward', 'character'],
  ArrowRight: ['forward', 'character'],
  ArrowUp: ['backward', 'line'],
  ArrowDown: ['forward', 'line'],
};

/**
 * Applies the default of `key` pressed with `modifiers` on the focused `target`. The caller already
 * checked the combination against keys.ts and refused a sensitive target; Shift+Enter only gets a
 * line break in a text area or a rich editor, never an activation.
 */
export function comboDefault(target: Element, key: AnyPressKey, modifiers: readonly PressModifier[], focusables: HTMLElement[]) {
  const doc = target.ownerDocument;
  const selection = doc.getSelection();
  const editable = target instanceof (doc.defaultView ?? window).HTMLElement && target.isContentEditable;

  if (isSelectAll(key, modifiers)) {
    if (isTextControl(target)) target.select();
    else if (editable) selection?.selectAllChildren(target);
    return;
  }
  if (key === 'Tab') {
    const index = focusables.indexOf(target as HTMLElement);
    const previous = focusables[(index <= 0 ? focusables.length : index) - 1];
    previous?.focus();
    return;
  }
  if (key === 'Enter') {
    if (target.tagName.toUpperCase() === 'TEXTAREA') {
      const area = target as HTMLTextAreaElement;
      const start = area.selectionStart ?? area.value.length;
      const end = area.selectionEnd ?? start;
      setValue(area, `${area.value.slice(0, start)}\n${area.value.slice(end)}`);
      area.setSelectionRange(start + 1, start + 1);
    } else if (editable && typeof doc.execCommand === 'function') {
      doc.execCommand('insertLineBreak');
    }
    return;
  }
  const arrow = ARROWS[key];
  if (!arrow) return;
  if (isTextControl(target)) extendInControl(target, key);
  else if (selection && typeof selection.modify === 'function' && selection.rangeCount > 0) selection.modify('extend', arrow[0], arrow[1]);
}
