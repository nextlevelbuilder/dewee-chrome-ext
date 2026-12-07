import { readFileSync } from 'node:fs';
import { act, cleanup, render } from '@testing-library/react';
import { useState } from 'react';
import {
  autoReplace,
  autoReplaceBlock,
  canAutoReplace,
  captureEditableTarget,
  clearUndoStack,
  recordUndo,
  UNDO_MAX,
  undoDepth,
  undoLastWrite,
  writeToTarget,
  type EditableTarget,
} from '@/ask/input-writer';

function focusField<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id) as T;
  el.focus();
  return el;
}

/** Selects characters `start` to `end` of the element's first text node. */
function selectText(el: Element, start: number, end: number) {
  const range = document.createRange();
  range.setStart(el.firstChild!, start);
  range.setEnd(el.firstChild!, end);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

/** What the person does when they type: an input event this module did not cause. */
const typeInto = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

function capture(): EditableTarget {
  const target = captureEditableTarget(document);
  if (!target) throw new Error('no editable target');
  return target;
}

type Exec = (command: string, showUi?: boolean, value?: string) => boolean;
const setExec = (exec: Exec | undefined) => Object.assign(document, { execCommand: exec });

/** A browser's own editing: the selection is replaced with the text and the command reports success. */
function nativeExec(command: string, _showUi?: boolean, value?: string): boolean {
  const selection = document.getSelection()!;
  const range = selection.getRangeAt(0);
  range.deleteContents();
  if (command === 'insertText' && value) {
    const node = document.createTextNode(value);
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
  }
  return true;
}
/** A rich editor (Lexical, ProseMirror): it cancels the native insertion, applies it itself, and the command reports false. */
const editorExec: Exec = (...args) => {
  nativeExec(...args);
  return false;
};

beforeEach(() => {
  clearUndoStack();
  setExec(undefined);
  document.body.innerHTML = `
    <form id="form"><input id="text" name="title" value="hello world"><textarea id="area" name="body">one two three</textarea>
      <input id="mail" type="email" name="mail" value="a@b.co"><input id="pw" type="password" value="hunter2">
      <input id="date" type="date"><input id="ro" value="fixed" readonly></form>
    <div id="edit" contenteditable="true" tabindex="0">alpha beta gamma</div>
    <div id="otp" contenteditable="true" tabindex="0" aria-label="One-time code">123456</div>
    <p id="plain" tabindex="0">not a field</p>`;
});
afterEach(() => {
  cleanup();
  setExec(undefined);
});

describe('captureEditableTarget', () => {
  it('remembers the focused input and its selection', () => {
    const input = focusField<HTMLInputElement>('text');
    input.setSelectionRange(0, 5);
    const target = capture();
    expect(target.elementRef.deref()).toBe(input);
    expect(target).toMatchObject({ initialValue: 'hello world', selectionStart: 0, selectionEnd: 5, version: 0 });
  });

  it('remembers the selection inside an editor', () => {
    const edit = focusField('edit');
    selectText(edit, 6, 10);
    const target = capture();
    expect(target.initialValue).toBe('alpha beta gamma');
    expect(target.rangeClone?.toString()).toBe('beta');
  });

  it('finds the editor around a focused node inside it', () => {
    const edit = document.getElementById('edit')!;
    edit.innerHTML = '<p id="para" tabindex="0">inner text</p>';
    focusField('para');
    expect(capture().elementRef.deref()).toBe(edit);
  });

  it.each(['pw', 'otp', 'date', 'ro', 'plain'])('gives nothing for #%s', (id) => {
    focusField(id);
    expect(captureEditableTarget(document)).toBeNull();
  });

  it('never reads the value of a sensitive field', () => {
    const pw = focusField<HTMLInputElement>('pw');
    const read = vi.spyOn(HTMLInputElement.prototype, 'value', 'get');
    expect(captureEditableTarget(document)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(pw.value).toBe('hunter2');
  });

  it('never reads an unnamed digit box inside a form named as a secret', () => {
    const form = document.createElement('form');
    form.id = 'otp-form';
    form.innerHTML = '<input id="f1" class="digit" value="4"><input class="digit" value="8">';
    document.body.appendChild(form);
    const digit = focusField<HTMLInputElement>('f1');
    // The id is only how the test finds the box: the page's own boxes carry none.
    digit.removeAttribute('id');
    const read = vi.spyOn(HTMLInputElement.prototype, 'value', 'get');
    expect(captureEditableTarget(document)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(digit.value).toBe('4');
  });

  it('never reads a plain field inside an element named as a secret', () => {
    const wrap = document.createElement('div');
    wrap.id = 'otp-code';
    wrap.innerHTML = '<input id="d1" value="4"><input id="d2" value="8">';
    document.body.appendChild(wrap);
    const digit = focusField<HTMLInputElement>('d1');
    const read = vi.spyOn(HTMLInputElement.prototype, 'value', 'get');
    expect(captureEditableTarget(document)).toBeNull();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    expect(digit.value).toBe('4');
  });

  it('counts what the person types afterwards, until released', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    typeInto(input, 'hello world!');
    expect(target.version).toBeGreaterThan(0);
    const seen = target.version;
    target.release();
    typeInto(input, 'hello world!!');
    expect(target.version).toBe(seen);
  });
});

describe('writing to an input or text area', () => {
  it('replaces the selection', () => {
    const input = focusField<HTMLInputElement>('text');
    input.setSelectionRange(0, 5);
    const events: string[] = [];
    input.addEventListener('input', () => events.push('input'));
    input.addEventListener('change', () => events.push('change'));
    const target = capture();
    expect(writeToTarget(target, 'replace_selection', 'howdy').ok).toBe(true);
    expect(input.value).toBe('howdy world');
    expect(events).toEqual(['input', 'change']);
    expect(target.version).toBe(0);
  });

  it('inserts at the caret when nothing is selected', () => {
    const area = focusField<HTMLTextAreaElement>('area');
    area.setSelectionRange(4, 4);
    writeToTarget(capture(), 'replace_selection', 'and ');
    expect(area.value).toBe('one and two three');
  });

  it('replaces everything', () => {
    const area = focusField<HTMLTextAreaElement>('area');
    area.setSelectionRange(4, 7);
    writeToTarget(capture(), 'replace_all', 'new text');
    expect(area.value).toBe('new text');
  });

  it('inserts after the selection, or at the end without one', () => {
    const input = focusField<HTMLInputElement>('text');
    input.setSelectionRange(0, 5);
    writeToTarget(capture(), 'insert_after', ' there');
    expect(input.value).toBe('hello there world');
    const area = focusField<HTMLTextAreaElement>('area');
    area.setSelectionRange(2, 2);
    writeToTarget(capture(), 'insert_after', ' four');
    expect(area.value).toBe('one two three four');
  });

  it('uses the live selection once the person typed more', () => {
    const input = focusField<HTMLInputElement>('text');
    input.setSelectionRange(0, 5);
    const target = capture();
    typeInto(input, 'say hello world');
    input.setSelectionRange(4, 9);
    writeToTarget(target, 'replace_selection', 'howdy');
    expect(input.value).toBe('say howdy world');
  });

  it('writes a field that has no text selection (email)', () => {
    const mail = focusField<HTMLInputElement>('mail');
    const target = capture();
    expect(writeToTarget(target, 'replace_all', 'c@d.co').ok).toBe(true);
    expect(mail.value).toBe('c@d.co');
    expect(undoLastWrite(target)).toEqual({ ok: true });
    expect(mail.value).toBe('a@b.co');
  });

  it('undo puts the text and the selection back', () => {
    const input = focusField<HTMLInputElement>('text');
    input.setSelectionRange(6, 11);
    const target = capture();
    writeToTarget(target, 'replace_selection', 'there');
    writeToTarget(target, 'insert_after', '!');
    expect(input.value).toBe('hello there!');
    expect(undoLastWrite(target)).toEqual({ ok: true });
    expect(input.value).toBe('hello there');
    expect(undoLastWrite(target)).toEqual({ ok: true });
    expect(input.value).toBe('hello world');
    expect([input.selectionStart, input.selectionEnd]).toEqual([6, 11]);
    expect(undoLastWrite(target)).toEqual({ ok: false, reason: 'nothing_to_undo' });
  });
});

describe('writing to a React-controlled field', () => {
  function Fields() {
    const [title, setTitle] = useState('hello world');
    const [body, setBody] = useState('one two three');
    return (
      <>
        <input id="r-title" value={title} onChange={(event) => setTitle(event.target.value)} />
        <textarea id="r-body" value={body} onChange={(event) => setBody(event.target.value)} />
        <output id="r-state">{`${title}|${body}`}</output>
      </>
    );
  }
  const state = () => document.getElementById('r-state')!.textContent;

  it('keeps React state in step for every mode, and for undo', () => {
    render(<Fields />);
    const input = focusField<HTMLInputElement>('r-title');
    input.setSelectionRange(0, 5);
    const title = capture();
    act(() => void writeToTarget(title, 'replace_selection', 'howdy'));
    expect([input.value, state()]).toEqual(['howdy world', 'howdy world|one two three']);
    act(() => void writeToTarget(title, 'insert_after', '!'));
    expect(state()).toBe('howdy world!|one two three');

    const area = focusField<HTMLTextAreaElement>('r-body');
    const body = capture();
    act(() => void writeToTarget(body, 'replace_all', 'rewritten'));
    expect([area.value, state()]).toEqual(['rewritten', 'howdy world!|rewritten']);

    act(() => void undoLastWrite(body));
    act(() => void undoLastWrite(title));
    act(() => void undoLastWrite(title));
    expect([input.value, area.value, state()]).toEqual(['hello world', 'one two three', 'hello world|one two three']);
  });
});

describe.each([
  ['a browser that edits natively', nativeExec],
  ['an editor that applies the change itself', editorExec],
  ['no editing command at all', undefined],
] as Array<[string, Exec | undefined]>)('writing to a contenteditable editor with %s', (_name, exec) => {
  beforeEach(() => setExec(exec));

  it('replaces the selection once, and undo takes it back', () => {
    const edit = focusField('edit');
    selectText(edit, 6, 10);
    const target = capture();
    expect(writeToTarget(target, 'replace_selection', 'BETA').ok).toBe(true);
    expect(edit.textContent).toBe('alpha BETA gamma');
    expect(undoLastWrite(target)).toEqual({ ok: true });
    expect(edit.textContent).toBe('alpha beta gamma');
  });

  it('replaces everything, and undo takes it back', () => {
    const edit = focusField('edit');
    const target = capture();
    writeToTarget(target, 'replace_all', 'all new');
    expect(edit.textContent).toBe('all new');
    undoLastWrite(target);
    expect(edit.textContent).toBe('alpha beta gamma');
  });

  it('inserts after the selection, or at the end without one', () => {
    const edit = focusField('edit');
    selectText(edit, 0, 5);
    const target = capture();
    writeToTarget(target, 'insert_after', '!');
    expect(edit.textContent).toBe('alpha! beta gamma');
    undoLastWrite(target);
    document.getSelection()!.removeAllRanges();
    writeToTarget(capture(), 'insert_after', ' delta');
    expect(edit.textContent).toBe('alpha beta gamma delta');
  });

  it('keeps the formatting around a replaced selection through undo', () => {
    const edit = focusField('edit');
    edit.innerHTML = '<b>bold</b> plain <i>italic</i>';
    const plain = edit.childNodes[1]!;
    const range = document.createRange();
    range.setStart(plain, 1);
    range.setEnd(plain, 6);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    const target = capture();
    writeToTarget(target, 'replace_selection', 'fancy');
    expect(edit.textContent).toBe('bold fancy italic');
    undoLastWrite(target);
    expect(edit.innerHTML).toBe('<b>bold</b> plain <i>italic</i>');
  });
});

describe('writing: what is refused', () => {
  it('needs a selection to replace one in an editor', () => {
    const edit = focusField('edit');
    document.getSelection()!.removeAllRanges();
    expect(writeToTarget(capture(), 'replace_selection', 'x')).toEqual({ ok: false, reason: 'no_selection' });
    expect(edit.textContent).toBe('alpha beta gamma');
    expect(undoDepth()).toBe(0);
  });

  it('a field that left the page', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    input.remove();
    expect(writeToTarget(target, 'replace_all', 'x')).toEqual({ ok: false, reason: 'detached' });
    expect(input.value).toBe('hello world');
  });

  it('a field that became sensitive, for writing and for undo', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    writeToTarget(target, 'replace_all', 'changed');
    input.type = 'password';
    expect(writeToTarget(target, 'replace_all', 'x')).toEqual({ ok: false, reason: 'sensitive' });
    expect(undoLastWrite(target)).toEqual({ ok: false, reason: 'sensitive' });
    expect(input.value).toBe('changed');
    expect(recordUndo(target)).toBeNull();
  });

  it('a field that ended up inside an element named as a secret, for writing and for undo', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    writeToTarget(target, 'replace_all', 'changed');
    const wrap = document.createElement('div');
    wrap.id = 'revealedPassword';
    input.replaceWith(wrap);
    wrap.appendChild(input);
    expect(writeToTarget(target, 'replace_all', 'x')).toEqual({ ok: false, reason: 'sensitive' });
    expect(autoReplace(target, 'replace_all', 'x', { injectionFlagged: false })).toEqual({ ok: false, reason: 'sensitive' });
    expect(undoLastWrite(target)).toEqual({ ok: false, reason: 'sensitive' });
    expect(input.value).toBe('changed');
    expect(recordUndo(target)).toBeNull();
  });

  it('a field that became read-only', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    input.readOnly = true;
    expect(writeToTarget(target, 'replace_all', 'x')).toEqual({ ok: false, reason: 'not_editable' });
  });

  it('undo of a field that left the page', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    writeToTarget(target, 'replace_all', 'changed');
    input.remove();
    expect(undoLastWrite()).toEqual({ ok: false, reason: 'detached' });
    expect(undoDepth()).toBe(0);
  });

  it('keeps a bounded number of undo steps, in memory only', () => {
    focusField('text');
    const target = capture();
    for (let i = 0; i < UNDO_MAX + 5; i += 1) writeToTarget(target, 'replace_all', `v${i}`);
    expect(undoDepth()).toBe(UNDO_MAX);
  });
});

describe('auto-replace', () => {
  const allowed = { injectionFlagged: false };

  it('goes ahead when every condition holds', () => {
    const input = focusField<HTMLInputElement>('text');
    input.setSelectionRange(0, 5);
    const target = capture();
    const result = autoReplace(target, 'replace_selection', 'howdy', allowed);
    expect(result.ok).toBe(true);
    expect(input.value).toBe('howdy world');
    expect(undoLastWrite(target)).toEqual({ ok: true });
    expect(input.value).toBe('hello world');
  });

  it('is refused once the person typed more', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    typeInto(input, 'hello world, and more');
    expect(autoReplace(target, 'replace_all', 'x', allowed)).toEqual({ ok: false, reason: 'edited' });
    expect(input.value).toBe('hello world, and more');
    expect(undoDepth()).toBe(0);
  });

  it('is refused when the text changed without an input event', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    input.value = 'rewritten by the page';
    expect(target.version).toBe(0);
    expect(autoReplace(target, 'replace_all', 'x', allowed)).toEqual({ ok: false, reason: 'edited' });
  });

  it('is refused for a detached, sensitive or read-only field', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    input.readOnly = true;
    expect(autoReplace(target, 'replace_all', 'x', allowed)).toEqual({ ok: false, reason: 'not_editable' });
    input.readOnly = false;
    input.type = 'password';
    expect(autoReplace(target, 'replace_all', 'x', allowed)).toEqual({ ok: false, reason: 'sensitive' });
    input.type = 'text';
    input.remove();
    expect(autoReplace(target, 'replace_all', 'x', allowed)).toEqual({ ok: false, reason: 'detached' });
    expect(input.value).toBe('hello world');
  });

  it('is refused when the guard flagged the page, or gave no answer', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    expect(autoReplace(target, 'replace_all', 'x', { injectionFlagged: true })).toEqual({ ok: false, reason: 'injection_flagged' });
    expect(autoReplace(target, 'replace_all', 'x', {} as { injectionFlagged: boolean })).toEqual({ ok: false, reason: 'injection_flagged' });
    expect(autoReplace(target, 'replace_all', 'x', { injectionFlagged: null as unknown as boolean })).toEqual({ ok: false, reason: 'injection_flagged' });
    expect(input.value).toBe('hello world');
    expect(undoDepth()).toBe(0);
  });

  it('a refusal costs no undo step, even with a full stack', () => {
    const input = focusField<HTMLInputElement>('text');
    const target = capture();
    for (let i = 0; i < UNDO_MAX; i += 1) writeToTarget(target, 'replace_all', `v${i}`);
    expect(autoReplace(target, 'replace_all', 'x', { injectionFlagged: true })).toEqual({ ok: false, reason: 'injection_flagged' });
    typeInto(input, 'typed');
    expect(autoReplace(target, 'replace_all', 'x', allowed)).toEqual({ ok: false, reason: 'edited' });
    expect(undoDepth()).toBe(UNDO_MAX);
    for (let i = 0; i < UNDO_MAX; i += 1) expect(undoLastWrite(target)).toEqual({ ok: true });
    // The oldest step is still there: the field is back to what it held before the first write.
    expect(input.value).toBe('hello world');
  });

  it('needs the undo step of this field to be kept first', () => {
    focusField('text');
    const target = capture();
    expect(canAutoReplace(target, { injectionFlagged: false, undo: null })).toBe(false);
    expect(autoReplaceBlock(target, { injectionFlagged: false, undo: null })).toBe('undo_unavailable');
    const undo = recordUndo(target)!;
    expect(canAutoReplace(target, { injectionFlagged: false, undo })).toBe(true);
    clearUndoStack();
    expect(canAutoReplace(target, { injectionFlagged: false, undo })).toBe(false);

    focusField('area');
    const other = recordUndo(capture())!;
    expect(canAutoReplace(target, { injectionFlagged: false, undo: other })).toBe(false);
  });
});

describe('a write never submits', () => {
  it('sends no submit and no key, in a form or in an editor', () => {
    const form = document.getElementById('form') as HTMLFormElement;
    const seen: string[] = [];
    for (const type of ['submit', 'keydown', 'keypress', 'keyup']) window.addEventListener(type, () => seen.push(type), true);
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
    const requestSubmit = vi.spyOn(HTMLFormElement.prototype, 'requestSubmit').mockImplementation(() => undefined);

    focusField('text');
    const input = capture();
    autoReplace(input, 'replace_all', 'line one\nline two', { injectionFlagged: false });
    writeToTarget(input, 'insert_after', '\n');
    undoLastWrite(input);
    focusField('edit');
    const editor = capture();
    writeToTarget(editor, 'replace_all', 'done\n');
    undoLastWrite(editor);

    expect(seen).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
    expect(requestSubmit).not.toHaveBeenCalled();
    expect(form.isConnected).toBe(true);
    submit.mockRestore();
    requestSubmit.mockRestore();
  });

  it.each(['src/ask/input-writer.ts', 'src/browser/editable-write.ts'])('%s has no code that submits or sends a key', (file) => {
    const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(code).not.toMatch(/submit\s*\(|KeyboardEvent|['"]Enter['"]|\.click\s*\(/);
  });
});
