/**
 * The workflow recorder's page script. The promise it has to keep: nothing the person enters, and
 * nothing a sensitive field holds, ever leaves the page. Every message it posts is checked for the
 * sentinel values typed below.
 */
import { recordInto } from '@/browser/recipes/recorder-page';
import type { RecorderMessage } from '@/browser/recipes/recorder-port';
import { pageRun } from '@/browser/snapshot';
import { parseRecorderMessage } from '@/sidepanel/recipes/recorded-steps';

const STATE_KEY = '__deweeBrowserControl';
const SENTINELS = ['SENTINEL-TEXT-1', 'SENTINEL-AREA-2', 'SENTINEL-EDITABLE-3', 'SENTINEL-PASSWORD-4', '4111111111111111', '918273', 'SENTINEL-OPTION-7', 'SENTINEL-COMBO-8', 'SENTINEL-SHOWN-9'];

const PAGE = `
  <main>
    <form aria-label="Checkout">
      <label for="email">Email</label><input id="email" name="email">
      <label for="note">Note</label><textarea id="note"></textarea>
      <div id="rich" role="textbox" contenteditable="true" aria-label="Message"></div>
      <label for="pw">Password</label><input id="pw" type="password">
      <label for="shown">Password again</label><input id="shown" type="text" name="password_confirm" autocomplete="new-password">
      <label for="card">Card number</label><input id="card" autocomplete="cc-number">
      <label for="otp">Code</label><input id="otp" autocomplete="one-time-code" inputmode="numeric">
      <label for="month">Month</label>
      <select id="month" name="month"><option>January</option><option>SENTINEL-OPTION-7</option></select>
      <div id="combo" role="combobox" tabindex="0">SENTINEL-COMBO-8</div>
      <label><input type="checkbox" id="terms"> Accept terms</label>
      <button id="buy" type="button"><span id="icon">→</span> Continue</button>
      <button id="bare" type="button"></button>
    </form>
    <p id="text">Just text</p>
  </main>
`;

let messages: RecorderMessage[];
let stop: () => void;
/** Events the test dispatches stand for the person's own. */
const byPerson = () => true;

const el = <T extends Element = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;
const fire = (target: Element, type: string, init: Record<string, unknown> = {}) => {
  const event = type === 'keydown' ? new KeyboardEvent(type, { bubbles: true, composed: true, ...init }) : new Event(type, { bubbles: true, composed: true });
  target.dispatchEvent(event);
};
/** The person types `value` into a field and leaves it. */
function fill(target: HTMLElement, value: string, leave: 'change' | 'focusout' | 'Enter' = 'change') {
  if ('value' in target) (target as HTMLInputElement).value = value;
  else target.textContent = value;
  fire(target, 'input');
  if (leave === 'Enter') fire(target, 'keydown', { key: 'Enter' });
  else fire(target, leave);
}
const steps = () => messages.flatMap((message) => (message.type === 'step' ? [message.step] : []));
const skipped = () => messages.flatMap((message) => (message.type === 'skipped' ? [message.reason] : []));

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)[STATE_KEY];
  // jsdom has no layout: everything gets a box on screen.
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
  document.body.innerHTML = PAGE;
  messages = [];
  stop = recordInto(location.origin, (message) => messages.push(message), byPerson);
});

afterEach(() => {
  stop();
  vi.restoreAllMocks();
});

describe('workflow recorder: what is recorded', () => {
  it('records a click on a control by its locator, also when an element inside it was hit', () => {
    fire(el('icon'), 'click');
    expect(steps()).toEqual([{ action: 'click', locator: { role: 'button', name: '→ Continue', exact: true } }]);
  });

  it('records a checkbox as a click and never as a field', () => {
    fire(el('terms'), 'click');
    fire(el('terms'), 'input');
    fire(el('terms'), 'change');
    expect(steps()).toEqual([{ action: 'click', locator: { role: 'checkbox', name: 'Accept terms', exact: true } }]);
  });

  it('records a filled field once, as a parameter, when the person leaves it', () => {
    fire(el('email'), 'click');
    fill(el('email'), 'SENTINEL-TEXT-1');
    fire(el('email'), 'focusout');
    expect(steps()).toEqual([{ action: 'type', locator: { role: 'textbox', name: 'Email', exact: true }, field: 'email', submit: false }]);
  });

  it('marks a field the person submitted with Enter, and looks at no other key', () => {
    fill(el('email'), 'SENTINEL-TEXT-1', 'Enter');
    fire(el('email'), 'change');
    expect(steps()).toEqual([{ action: 'type', locator: { role: 'textbox', name: 'Email', exact: true }, field: 'email', submit: true }]);
    messages = [];
    el<HTMLInputElement>('email').value = 'x';
    fire(el('email'), 'input');
    fire(el('email'), 'keydown', { key: 'a' });
    expect(messages).toEqual([]);
  });

  it('records a textarea and an editable element without their text', () => {
    fill(el('note'), 'SENTINEL-AREA-2');
    fill(el('rich'), 'SENTINEL-EDITABLE-3', 'focusout');
    expect(steps().map((step) => [step.action, step.locator.name])).toEqual([
      ['type', 'Note'],
      ['type', 'Message'],
    ]);
  });

  it('records that a list was changed, not the option that was chosen', () => {
    el<HTMLSelectElement>('month').selectedIndex = 1;
    fire(el('month'), 'click');
    fire(el('month'), 'input');
    fire(el('month'), 'change');
    fire(el('month'), 'focusout');
    expect(steps()).toEqual([{ action: 'select', locator: { role: 'combobox', name: 'Month', exact: true }, field: 'month' }]);
  });

  it('records nothing for text, for a control without a name, or for events the person did not make', () => {
    fire(el('text'), 'click');
    fire(el('bare'), 'click');
    expect(steps()).toEqual([]);
    expect(skipped()).toEqual(['unnamed']);

    stop();
    messages = [];
    stop = recordInto(location.origin, (message) => messages.push(message));
    // Scripted events are not trusted.
    fire(el('buy'), 'click');
    fill(el('email'), 'SENTINEL-TEXT-1');
    expect(messages).toEqual([]);
  });

  it('stops listening when told to', () => {
    stop();
    fire(el('buy'), 'click');
    fill(el('email'), 'SENTINEL-TEXT-1');
    expect(messages).toEqual([]);
  });

  it('records nothing on a page of another origin', () => {
    stop();
    stop = recordInto('https://other.example.test', (message) => messages.push(message), byPerson);
    fire(el('buy'), 'click');
    expect(messages).toEqual([]);
  });
});

describe('workflow recorder: what is never recorded', () => {
  it('leaves password, payment and one-time-code fields out entirely, also a password shown as text', () => {
    fill(el('pw'), 'SENTINEL-PASSWORD-4');
    fill(el('shown'), 'SENTINEL-SHOWN-9');
    fill(el('card'), '4111111111111111');
    fill(el('otp'), '918273', 'Enter');
    fire(el('pw'), 'click');
    expect(steps()).toEqual([]);
    expect(new Set(skipped())).toEqual(new Set(['sensitive']));
  });

  it('skips a widget whose only name would be the value it shows', () => {
    fire(el('combo'), 'click');
    expect(steps()).toEqual([]);
    expect(skipped()).toEqual(['unnamed']);
  });

  it('never posts anything the person typed or chose, in any message', () => {
    fill(el('email'), 'SENTINEL-TEXT-1');
    fill(el('note'), 'SENTINEL-AREA-2', 'focusout');
    fill(el('rich'), 'SENTINEL-EDITABLE-3', 'focusout');
    fill(el('pw'), 'SENTINEL-PASSWORD-4');
    fill(el('shown'), 'SENTINEL-SHOWN-9');
    fill(el('card'), '4111111111111111');
    fill(el('otp'), '918273');
    el<HTMLSelectElement>('month').selectedIndex = 1;
    fire(el('month'), 'change');
    fire(el('combo'), 'click');
    fire(el('buy'), 'click');
    fire(el('terms'), 'click');

    expect(steps().length).toBeGreaterThanOrEqual(5);
    const wire = JSON.stringify(messages);
    for (const sentinel of SENTINELS) expect(wire).not.toContain(sentinel);
    // Every message is one the side panel accepts, and only locators, field names and reasons are in them.
    for (const message of messages) expect(parseRecorderMessage(JSON.parse(JSON.stringify(message)))).toEqual(message);
    for (const step of steps()) expect(Object.keys(step).sort()).toEqual(step.action === 'click' ? ['action', 'locator'] : step.action === 'select' ? ['action', 'field', 'locator'] : ['action', 'field', 'locator', 'submit']);
  });

  it('writes nothing to storage and leaves the agent refs of the page alone', () => {
    const before = pageRun({ op: 'snapshot', origins: [location.origin], generation: 1, maxChars: 20_000, mode: 'interactive' });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    fill(el('email'), '');
    fire(el('buy'), 'click');
    fire(el('terms'), 'click');
    expect(steps()).toHaveLength(3);
    expect(setItem).not.toHaveBeenCalled();
    const after = pageRun({ op: 'snapshot', origins: [location.origin], generation: 1, maxChars: 20_000, mode: 'interactive' });
    expect(after).toEqual(before);
  });
});
