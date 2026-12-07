import { askStrings } from '@/ask/ask-strings';
import { collectContext, rankContextOf, selectedInField, summaryOf, targetLabel, targetMedia, targetText, type AskTarget } from '@/ask/ask-target';
import { captureEditableTarget, type EditableTarget } from '@/ask/input-writer';
import { chosenMediaUrls, toMediaChoices } from '@/ask/media-chips';
import { QUICK_ACTION_LIMITS as LIMITS } from '@/protocol/quick-action-limits';
import { parseQuickPortRequest } from '@/protocol/quick-port';

const strings = askStrings('en');
const byId = (id: string) => document.getElementById(id)!;
const ALL = ['selection', 'surroundingText', 'inputField', 'elementSummary', 'mediaUrls', 'pageMeta'];

function selectionTarget(id: string): AskTarget {
  const range = document.createRange();
  range.selectNodeContents(byId(id));
  return { kind: 'selection', text: range.toString(), range };
}
const elementTarget = (id: string): AskTarget => ({ kind: 'element', element: byId(id), raw: byId(id) });

describe('collectContext', () => {
  let captured: EditableTarget[];
  const fieldTarget = (id: string, select?: [number, number]): AskTarget => {
    const field = byId(id) as HTMLInputElement;
    field.focus();
    if (select) field.setSelectionRange(select[0], select[1]);
    const editable = captureEditableTarget(document)!;
    captured.push(editable);
    return { kind: 'editable', editable, selected: selectedInField(editable) };
  };

  beforeEach(() => {
    captured = [];
    document.body.innerHTML = `
      <article id="post"><h2>Launch notes</h2><p id="para">Intro sentence. <span id="pick">Picked words</span> and the rest.</p>
        <img src="https://cdn.example/photo.png?X-Amz-Signature=SECRETSIG" alt="Photo"></article>
      <label for="comment">Your comment</label><input id="comment" placeholder="Say something" value="Draft reply to send">
      <form id="login"><input id="user" value="alice"><input id="pw" type="password" value="hunter2"></form>
      <div id="secretbox"><p id="near">Before <span id="word">shown</span> after</p><input type="password" value="hunter2"></div>`;
  });
  afterEach(() => {
    for (const target of captured) target.release();
    document.getSelection()?.removeAllRanges();
  });

  it('collects only what the action asks for', () => {
    const target = selectionTarget('pick');
    expect(collectContext(target, ['selection'], [])).toEqual({ selection: 'Picked words' });
    expect(collectContext(target, ['pageMeta'], [])).toEqual({});
    const full = collectContext(target, ALL, ['https://cdn.example/photo.png']);
    expect(full.selection).toBe('Picked words');
    expect(full.surroundingText).toContain('Intro sentence. Picked words and the rest.');
    expect(full.mediaUrls).toEqual(['https://cdn.example/photo.png']);
    expect(full).not.toHaveProperty('input');
    expect(full).not.toHaveProperty('elementSummary');
  });

  it('never holds the page title or address: the worker reads those from the tab', () => {
    expect(Object.keys(collectContext(selectionTarget('pick'), null, [])).sort()).toEqual(['selection', 'surroundingText']);
  });

  it('gives a typed prompt whatever the target offers', () => {
    const context = collectContext(elementTarget('post'), null, ['https://cdn.example/photo.png']);
    expect(context.elementSummary).toContain('Launch notes');
    expect(context.mediaUrls).toEqual(['https://cdn.example/photo.png']);
  });

  it('sends a text field with its label and placeholder, and the part selected in it', () => {
    const context = collectContext(fieldTarget('comment', [0, 5]), ALL, []);
    expect(context.selection).toBe('Draft');
    expect(context.input).toEqual({ value: 'Draft reply to send', label: 'Your comment', placeholder: 'Say something' });
    // Nothing selected in the field: an action that only wants a selection gets nothing.
    expect(collectContext(fieldTarget('comment', [3, 3]), ['selection'], [])).toEqual({});
  });

  it('never captures a password field, and sends nothing of a field that turned sensitive afterwards', () => {
    (byId('pw') as HTMLInputElement).focus();
    expect(captureEditableTarget(document)).toBeNull();

    const target = fieldTarget('comment');
    byId('comment').setAttribute('autocomplete', 'one-time-code');
    expect(collectContext(target, ALL, [])).toEqual({});
    const removed = fieldTarget('user');
    byId('user').remove();
    expect(collectContext(removed, ALL, [])).toEqual({});
  });

  it('redacts sensitive fields inside an element and gives no context for a held-back one', () => {
    const context = collectContext(elementTarget('secretbox'), ALL, []);
    expect(context.elementSummary).toContain('Before shown after');
    expect(JSON.stringify(context)).not.toContain('hunter2');

    const password: AskTarget = elementTarget('pw');
    expect(summaryOf(password as Extract<AskTarget, { kind: 'element' }>)).toBeNull();
    expect(collectContext(password, ALL, [])).toEqual({});
    expect(targetText(password)).toBe('');
    expect(targetMedia(password)).toEqual([]);
  });

  it('keeps redaction in the text around a selection', () => {
    const context = collectContext(selectionTarget('word'), ALL, []);
    expect(context.selection).toBe('shown');
    expect(JSON.stringify(context)).not.toContain('hunter2');
  });

  it('cuts every part to the request limits, so the worker accepts the message', () => {
    byId('pick').textContent = 'x'.repeat(LIMITS.selection + 500);
    byId('para').append('y'.repeat(LIMITS.surrounding + 500));
    const fromSelection = collectContext(selectionTarget('pick'), ALL, []);
    expect(fromSelection.selection!.length).toBeLessThanOrEqual(LIMITS.selection);
    expect(fromSelection.surroundingText!.length).toBeLessThanOrEqual(LIMITS.surrounding);

    (byId('comment') as HTMLInputElement).value = 'z'.repeat(LIMITS.inputValue + 500);
    byId('comment').setAttribute('placeholder', 'p'.repeat(LIMITS.inputLabel + 50));
    const fromField = collectContext(fieldTarget('comment'), ALL, []);
    expect(fromField.input!.value.length).toBeLessThanOrEqual(LIMITS.inputValue);
    expect(fromField.input!.placeholder!.length).toBeLessThanOrEqual(LIMITS.inputLabel);

    byId('post').append('w'.repeat(LIMITS.elementSummary * 2));
    const fromElement = collectContext(elementTarget('post'), ALL, []);
    expect(fromElement.elementSummary!.length).toBeLessThanOrEqual(LIMITS.elementSummary);

    for (const context of [fromSelection, fromField, fromElement]) {
      expect(parseQuickPortRequest({ type: 'run', runId: 'r1', actionId: 'a', context })).not.toBeNull();
    }
  });

  it('sends media addresses without their signature unless the person kept the original', () => {
    const choices = toMediaChoices(targetMedia(elementTarget('post')));
    expect(choices).toHaveLength(1);
    expect(choices[0]!.item.signed).toBe(true);
    expect(chosenMediaUrls(choices).join()).not.toContain('SECRETSIG');
    choices[0]!.useRaw = true;
    expect(chosenMediaUrls(choices).join()).toContain('SECRETSIG');
    const many = Array.from({ length: LIMITS.mediaUrls + 5 }, () => choices[0]!);
    expect(chosenMediaUrls(many)).toHaveLength(LIMITS.mediaUrls);
  });
});

describe('describing a target', () => {
  beforeEach(() => {
    document.body.innerHTML = '<article id="post">Post text here</article><p id="text">Selected sentence</p><input id="field" value="Field value">';
  });
  afterEach(() => document.getSelection()?.removeAllRanges());

  it('labels it in words that hold no page text', () => {
    expect(targetLabel(selectionTarget('text'), strings)).toBe('Selection · 17 characters');
    const label = targetLabel(elementTarget('post'), strings);
    expect(label).toMatch(/^article · \d+ characters$/);
    expect(label).not.toContain('Post text');
  });

  it('quotes the selection, the selected part of a field or the element text', () => {
    expect(targetText(selectionTarget('text'))).toBe('Selected sentence');
    expect(targetText(elementTarget('post'))).toBe('Post text here');
    const field = byId('field') as HTMLInputElement;
    field.focus();
    field.setSelectionRange(0, 5);
    const editable = captureEditableTarget(document)!;
    expect(targetText({ kind: 'editable', editable, selected: selectedInField(editable) })).toBe('Field');
    expect(targetText({ kind: 'editable', editable, selected: '' })).toBe('Field value');
    editable.release();
  });

  it('tells the ranker what kind of target it is', () => {
    expect(rankContextOf(selectionTarget('text'), 0)).toEqual({ selection: true, editable: false, element: false, media: false });
    expect(rankContextOf(elementTarget('post'), 2)).toEqual({ selection: false, editable: false, element: true, media: true });
  });
});
