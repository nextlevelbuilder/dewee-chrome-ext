/**
 * Writing text into a field the way a page's framework notices it: the bundled page script
 * (`pageRun` in snapshot.ts) and the Ask Dewee input writer (src/ask/input-writer.ts) share these,
 * so a fix for one editor reaches both. Nothing here submits a form or sends a key.
 */

const tagOf = (el: Element) => el.tagName.toUpperCase();

/** Whitespace-insensitive text of a rich editor, for checking what a step left in it. */
export function editorText(el: Element): string {
  return ((el as HTMLElement).innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function selectAllIn(el: Element) {
  const doc = el.ownerDocument;
  const selection = doc.getSelection();
  const range = doc.createRange();
  range.selectNodeContents(el);
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/**
 * Replaces the text of a contenteditable editor. insertText goes through the editor's own input
 * handling (Draft.js, Lexical, ProseMirror). Those editors often cancel the native insertion and
 * apply it themselves, so execCommand reports false although the text is in: writing textContent
 * then would insert it a second time. The plain-text fallback runs only when nothing changed, and a
 * doubled or partial result is replaced once more through the editor.
 */
export function replaceEditableText(el: Element, text: string) {
  const doc = el.ownerDocument;
  const want = text.replace(/\s+/g, ' ').trim();
  const before = editorText(el);
  selectAllIn(el);
  const canExec = typeof doc.execCommand === 'function';
  const inserted = canExec && (text ? doc.execCommand('insertText', false, text) : doc.execCommand('delete'));
  if (!inserted && editorText(el) === before && before !== want) {
    el.textContent = text;
    el.dispatchEvent(new (doc.defaultView ?? window).Event('input', { bubbles: true, composed: true }));
    return;
  }
  // Retry only a clear doubling or a lost insertion, and only while the element is still the live,
  // focused editor: an editor that re-rendered (new node) or rewrote the text (emoji, mentions,
  // smart quotes) is left alone, so the retry never deletes at a caret somewhere else.
  const after = editorText(el);
  const doubled = want !== '' && after.split(want).length > 2;
  const lost = want !== '' && before !== want && after === before;
  const live = el.isConnected && el.contains(doc.activeElement);
  if (canExec && live && (doubled || lost)) {
    selectAllIn(el);
    doc.execCommand('delete');
    if (text) doc.execCommand('insertText', false, text);
  }
}

export function setValue(el: Element, text: string) {
  const view = el.ownerDocument.defaultView ?? window;
  const proto = tagOf(el) === 'TEXTAREA' ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  // The prototype setter keeps frameworks that track the value (React) in sync with the change.
  if (setter) setter.call(el, text);
  else (el as HTMLInputElement).value = text;
  el.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }));
  el.dispatchEvent(new view.Event('change', { bubbles: true }));
}

/**
 * Puts text where `range` is inside a contenteditable editor, replacing what the range covers.
 * It goes through the editor's own input handling first, like `replaceEditableText`. An editor that
 * cancels the native insertion and applies it itself reports false with the text already in, so the
 * plain fallback runs only when the editor's text did not change at all.
 */
export function insertEditableText(el: Element, range: Range, text: string) {
  const doc = el.ownerDocument;
  const before = el.textContent ?? '';
  const selection = doc.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  if (text === '' && range.collapsed) return;
  const canExec = typeof doc.execCommand === 'function';
  const inserted = canExec && (text ? doc.execCommand('insertText', false, text) : doc.execCommand('delete'));
  if (inserted || (el.textContent ?? '') !== before) return;
  range.deleteContents();
  if (text) {
    const node = doc.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node);
  }
  range.collapse(true);
  selection?.removeAllRanges();
  selection?.addRange(range);
  el.dispatchEvent(new (doc.defaultView ?? window).Event('input', { bubbles: true, composed: true }));
}
