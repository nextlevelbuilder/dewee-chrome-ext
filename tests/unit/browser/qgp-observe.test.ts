/** The page script's read for postcondition checks (`qgpObserve`): what it reports, and what it never reads. */
import type { ObserveItem, Observation } from '@/browser/qgp/observe';
import { pageRun } from '@/browser/snapshot';

const STATE_KEY = '__deweeBrowserControl';
const origins = () => [location.origin];

function snapshot(generation = 1): string {
  const response = pageRun({ op: 'snapshot', origins: origins(), generation, maxChars: 20_000 });
  if (!response.ok || response.op !== 'snapshot') throw new Error(`snapshot failed: ${JSON.stringify(response)}`);
  return response.text;
}

function refOf(text: string, needle: string): string {
  const ref = text
    .split('\n')
    .find((line) => /\[e\d+\]/.test(line) && line.includes(`"${needle}"`))
    ?.match(/\[(e\d+)\]/)?.[1];
  if (!ref) throw new Error(`no ref for ${needle} in\n${text}`);
  return ref;
}

function observe(items: ObserveItem[], generation = 1) {
  const response = pageRun({ op: 'qgpObserve', origins: origins(), generation, items });
  if (!response.ok || response.op !== 'qgpObserve') throw new Error(`observe failed: ${JSON.stringify(response)}`);
  return response;
}
const one = (item: ObserveItem, generation = 1): Observation => observe([item], generation).observations[0] as Observation;

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)[STATE_KEY];
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
  document.title = 'Profile';
  document.body.innerHTML = `
    <h1>Your profile</h1>
    <form>
      <label for="name">Display name</label><input id="name" value="Ada">
      <label for="pw">Password</label><input id="pw" type="password" value="hunter2-secret">
      <label for="card">Card number</label><input id="card" autocomplete="cc-number" value="4111111111111111">
      <label for="otp">One-time code</label><input id="otp" autocomplete="one-time-code" value="493817">
      <label><input id="news" type="checkbox"> Newsletter</label>
      <button type="button" id="more" aria-expanded="false">More options</button>
      <button type="submit" id="save">Save profile</button>
    </form>
    <p id="status" role="status"></p>
  `;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('qgpObserve', () => {
  it('reports the state of an element by its ref', () => {
    const text = snapshot();
    const save = refOf(text, 'Save profile');
    expect(one({ kind: 'target', ref: save })).toEqual({ kind: 'target', found: 'yes', visible: true, enabled: true, checked: null, expanded: null });
    (document.getElementById('save') as HTMLButtonElement).disabled = true;
    expect(one({ kind: 'target', ref: save })).toMatchObject({ found: 'yes', enabled: false });

    const more = refOf(text, 'More options');
    expect(one({ kind: 'target', ref: more })).toMatchObject({ expanded: false });
    document.getElementById('more')?.setAttribute('aria-expanded', 'true');
    expect(one({ kind: 'target', ref: more })).toMatchObject({ expanded: true });

    const news = refOf(text, 'Newsletter');
    expect(one({ kind: 'target', ref: news })).toMatchObject({ checked: false });
    (document.getElementById('news') as HTMLInputElement).checked = true;
    expect(one({ kind: 'target', ref: news })).toMatchObject({ checked: true });
  });

  it('tells a hidden element from one that left the document', () => {
    const save = refOf(snapshot(), 'Save profile');
    const button = document.getElementById('save') as HTMLElement;
    button.style.display = 'none';
    expect(one({ kind: 'target', ref: save })).toMatchObject({ found: 'yes', visible: false });
    button.remove();
    expect(one({ kind: 'target', ref: save })).toEqual({ kind: 'target', found: 'gone' });
  });

  it('does not take an unknown ref, or one of another generation, for a missing element', () => {
    snapshot();
    expect(one({ kind: 'target', ref: 'e999' })).toEqual({ kind: 'target', found: 'unknown' });
    expect(one({ kind: 'target', ref: 'e1' }, 2)).toEqual({ kind: 'target', found: 'stale' });
    delete (globalThis as Record<string, unknown>)[STATE_KEY];
    expect(one({ kind: 'value', ref: 'e1' })).toEqual({ kind: 'value', found: 'stale' });
  });

  it('reads the value of an ordinary field', () => {
    const name = refOf(snapshot(), 'Display name');
    expect(one({ kind: 'value', ref: name })).toEqual({ kind: 'value', found: 'yes', value: 'Ada' });
    (document.getElementById('name') as HTMLInputElement).value = '';
    expect(one({ kind: 'value', ref: name })).toEqual({ kind: 'value', found: 'yes', value: '' });
  });

  it('never reads the value of a password, payment or one-time-code field', () => {
    const text = snapshot();
    for (const label of ['Password', 'Card number', 'One-time code']) {
      const seen = one({ kind: 'value', ref: refOf(text, label) });
      expect(seen).toEqual({ kind: 'value', found: 'yes', sensitive: true });
    }
    const all = JSON.stringify(observe([{ kind: 'digest' }, { kind: 'text', text: 'hunter2' }, { kind: 'text', text: '4111111111111111' }, { kind: 'text', text: '493817' }]));
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('4111');
  });

  it('finds visible text, in the page or under one element', () => {
    const text = snapshot();
    expect(one({ kind: 'text', text: 'Your profile' })).toEqual({ kind: 'text', found: true });
    expect(one({ kind: 'text', text: 'Saved' })).toEqual({ kind: 'text', found: false });
    (document.getElementById('status') as HTMLElement).textContent = 'Saved  just\n now';
    expect(one({ kind: 'text', text: 'Saved just now' })).toEqual({ kind: 'text', found: true });
    // Text that is not shown is not there.
    (document.getElementById('status') as HTMLElement).style.display = 'none';
    expect(one({ kind: 'text', text: 'Saved just now' })).toEqual({ kind: 'text', found: false });
    expect(one({ kind: 'text', text: 'Saved', scope: 'e999' })).toEqual({ kind: 'text', found: null });
    expect(one({ kind: 'text', text: 'Save profile', scope: refOf(text, 'Save profile') })).toEqual({ kind: 'text', found: true });
  });

  it('gives a digest that moves when what the page shows moves, and not otherwise', () => {
    snapshot();
    const digest = () => (one({ kind: 'digest' }) as { digest: string | null }).digest;
    const before = digest();
    expect(before).toMatch(/^[0-9a-f]{8}$/);
    expect(digest()).toBe(before);
    (document.getElementById('status') as HTMLElement).textContent = 'Saved';
    const saved = digest();
    expect(saved).not.toBe(before);
    (document.getElementById('save') as HTMLButtonElement).disabled = true;
    const disabled = digest();
    expect(disabled).not.toBe(saved);
    (document.getElementById('name') as HTMLInputElement).value = 'Ada Lovelace';
    expect(digest()).not.toBe(disabled);
  });

  it('keeps a sensitive field’s content out of the digest', () => {
    snapshot();
    const digest = () => (one({ kind: 'digest' }) as { digest: string | null }).digest;
    const before = digest();
    (document.getElementById('pw') as HTMLInputElement).value = 'another-secret';
    (document.getElementById('card') as HTMLInputElement).value = '5555555555554444';
    // A digest that followed the secret would let a workflow test guesses against it.
    expect(digest()).toBe(before);
  });

  it('never looks for text, or takes a digest, inside a secret editable named as the scope', () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="inner" contenteditable="true" role="textbox" aria-label="Account password">hunter2-secret</div><p>Forgot it?</p>');
    const text = snapshot();
    expect(text).toContain('"Account password" value=[redacted]');
    expect(text).not.toContain('hunter2');
    const scope = refOf(text, 'Account password');
    // Neither a right guess nor a wrong one is told apart from the other.
    for (const guess of ['hunter2', 'h', 'hunter2-secret', 'not-the-secret', '']) {
      expect(one({ kind: 'text', text: guess, scope })).toEqual({ kind: 'text', found: null, sensitive: true });
    }
    expect(one({ kind: 'digest', scope })).toEqual({ kind: 'digest', digest: null, sensitive: true });
    (document.getElementById('inner') as HTMLElement).textContent = 'another-secret';
    expect(one({ kind: 'digest', scope })).toEqual({ kind: 'digest', digest: null, sensitive: true });
    // A password input named as the scope is not read either.
    const field = refOf(text, 'Password');
    expect(one({ kind: 'text', text: 'hunter2', scope: field })).toEqual({ kind: 'text', found: null, sensitive: true });
    expect(one({ kind: 'digest', scope: field })).toEqual({ kind: 'digest', digest: null, sensitive: true });
    // The page as a whole, and an ordinary element, are still read, without the secret.
    expect(one({ kind: 'text', text: 'another-secret' })).toEqual({ kind: 'text', found: false });
    expect(one({ kind: 'text', text: 'Forgot it?' })).toEqual({ kind: 'text', found: true });
    expect(one({ kind: 'text', text: 'Save profile', scope: refOf(text, 'Save profile') })).toEqual({ kind: 'text', found: true });
    const before = one({ kind: 'digest' });
    expect(before).toEqual({ kind: 'digest', digest: expect.stringMatching(/^[0-9a-f]{8}$/) });
    (document.getElementById('inner') as HTMLElement).textContent = 'a-third-secret';
    expect(one({ kind: 'digest' })).toEqual(before);
  });

  it('changes nothing on the page and hands out no refs', () => {
    const text = snapshot();
    const html = document.body.innerHTML;
    const focused = document.activeElement;
    observe([{ kind: 'digest' }, { kind: 'text', text: 'Saved' }, { kind: 'target', ref: refOf(text, 'Save profile') }, { kind: 'value', ref: refOf(text, 'Display name') }]);
    expect(document.body.innerHTML).toBe(html);
    expect(document.activeElement).toBe(focused);
    // The refs of the snapshot still stand, and a delta is still compared with that snapshot.
    expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref: refOf(text, 'Save profile') })).toMatchObject({ ok: true });
  });

  it('reports the view it looked at, and refuses a page outside the grant', () => {
    const first = observe([]);
    expect(first.url).toBe(document.location.href);
    expect(first.layout).toMatch(/^[0-9a-f]{8}$/);
    expect(observe([]).layout).toBe(first.layout);
    Object.defineProperty(window, 'scrollY', { value: 400, configurable: true });
    expect(observe([]).layout).not.toBe(first.layout);
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
    expect(pageRun({ op: 'qgpObserve', origins: ['https://elsewhere.example.test'], generation: 1, items: [] })).toEqual({ ok: false, code: 'origin_not_granted' });
  });
});
