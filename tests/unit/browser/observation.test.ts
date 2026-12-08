/**
 * Structured observations: the typed elements both engines hand out with the refs of the text
 * outline, what they never carry, their limits, and the hash and binding added in the service worker.
 */
import { collectAxItems } from '@/browser/adapters/cdp/cdp-items';
import { observeAxItems } from '@/browser/adapters/cdp/cdp-observe';
import { formatOutline, indexDom } from '@/browser/adapters/cdp/cdp-outline';
import { OVERLAY_HOST_ID } from '@/browser/indicator/overlay-view';
import { OBSERVE_GROUP_MAX, OBSERVE_MAX_ELEMENTS, OBSERVE_MAX_FRAME_DEPTH, OBSERVE_MAX_FRAMES, OBSERVE_NAME_MAX, OBSERVE_VALUE_MAX } from '@/browser/limits';
import { observeItems, readState, type ObservedElement } from '@/browser/observation';
import { buildObservation, stateHash, type ObservedPage } from '@/browser/observation-result';
import type { OutlineItem } from '@/browser/outline/items';
import { actionResultSchemas } from '@/browser/protocol';
import { pageRun } from '@/browser/snapshot';
import { axTree, domTree } from './dual-engine-harness';
import { AGENT_ID, command, DEVICE_ID, GRANT_ID, ORIGIN } from './fixtures';

const observeResultSchema = actionResultSchemas.observe;

const PASSWORD = 'hunter2-secret';
const CARD = '4111111111111111';
const CODE = '492817';

let generation = 0;

function standard(maxElements = OBSERVE_MAX_ELEMENTS) {
  generation += 1;
  const observed = pageRun({ op: 'observe', origins: [location.origin], generation, maxElements });
  if (!observed.ok || observed.op !== 'observe') throw new Error(`observe failed: ${JSON.stringify(observed)}`);
  const outline = pageRun({ op: 'snapshot', origins: [location.origin], generation, maxChars: 20_000 });
  if (!outline.ok || outline.op !== 'snapshot') throw new Error('snapshot failed');
  return { ...observed, text: outline.text };
}

function advanced(maxElements = OBSERVE_MAX_ELEMENTS) {
  const { root, ids } = domTree();
  const refs = new Map<number, string>();
  const trees = new Map([['F1', axTree(ids)]]);
  const dom = indexDom(root, 'F1');
  const grantedFrames = new Set(['F1']);
  const refFor = (backend: number) => refs.get(backend) ?? (refs.set(backend, `e${refs.size + 1}`), `e${refs.size}`);
  // As the adapter reads it: the outline's own items, without text, then the controls among them.
  const items = collectAxItems({ trees, mainFrame: 'F1', dom, grantedFrames, baseUrl: location.href, text: false, refFor, landmarkRef: () => undefined });
  const observed = observeAxItems(items, dom, maxElements);
  return { ...observed, text: formatOutline({ trees, mainFrame: 'F1', dom, grantedFrames, maxChars: 20_000, refFor }).text };
}

/** The refs the text outline shows, in order. */
const refsIn = (text: string) => [...text.matchAll(/\[(e\d+)\]/g)].map((match) => match[1]);
const named = (elements: ObservedElement[], name: string) => elements.find((element) => element.name === name);

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__deweeBrowserControl;
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
  document.title = 'Checkout';
  document.body.innerHTML = `
    <h2>Contact</h2>
    <label for="email">Email</label><input id="email" type="email" value="ada@example.com">
    <label for="pw">Password</label><input id="pw" type="password" value="${PASSWORD}">
    <h2>Payment</h2>
    <label for="card">Card number</label><input id="card" autocomplete="cc-number" value="${CARD}">
    <label for="otp">One-time code</label><input id="otp" autocomplete="one-time-code" value="${CODE}">
    <button id="pay">Pay now</button>
    <button id="del" disabled>Delete account</button>
    <a href="/help">Help</a>
    <p>Plain paragraph text</p>
  `;
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe.each([
  ['standard', standard],
  ['advanced', advanced],
] as const)('structured observation (%s engine)', (_engine, observe) => {
  it('lists the elements of the text outline under the same refs, in the same order', () => {
    const page = observe();
    expect(page.elements.map((element) => element.ref)).toEqual(refsIn(page.text));
    expect(page.elements.length).toBeGreaterThan(0);
    expect(page.truncated).toBe(false);
    for (const element of page.elements) expect(page.text).toContain(`[${element.ref}] ${element.role} ${JSON.stringify(element.name)}`);
  });

  it('describes a field by role, name, state and value', () => {
    const { elements } = observe();
    expect(named(elements, 'Email')).toMatchObject({ role: 'textbox', visible: true, enabled: true, editable: true, sensitive: false, value: 'ada@example.com' });
    expect(named(elements, 'Pay now')).toMatchObject({ role: 'button', enabled: true, editable: false, sensitive: false });
    expect(named(elements, 'Pay now')).not.toHaveProperty('value');
    expect(named(elements, 'Help')).toMatchObject({ role: 'link', enabled: true });
  });

  it('never carries the value of a password, payment or one-time-code field', () => {
    const { elements } = observe();
    for (const name of ['Password', 'Card number', 'One-time code']) {
      const field = named(elements, name);
      expect(field, name).toMatchObject({ sensitive: true, editable: true });
      expect(field, name).not.toHaveProperty('value');
      expect(field, name).not.toHaveProperty('checked');
    }
    expect(named(elements, 'Password')?.hints).toContain('password');
    const wire = JSON.stringify(elements);
    for (const secret of [PASSWORD, CARD, CODE]) expect(wire).not.toContain(secret);
  });

  it('marks what needs a confirmation before it is clicked', () => {
    const { elements } = observe();
    expect(named(elements, 'Pay now')?.hints).toEqual(['high_risk']);
    expect(named(elements, 'Delete account')?.hints).toEqual(['high_risk']);
    expect(named(elements, 'Help')).not.toHaveProperty('hints');
  });

  it('stops at the element limit and says so', () => {
    const page = observe(3);
    expect(page.elements).toHaveLength(3);
    expect(page.truncated).toBe(true);
    // The elements it does list are the first of the outline, under the same refs.
    expect(page.elements.map((element) => element.ref)).toEqual(refsIn(page.text).slice(0, 3));
  });
});

describe('structured observation (advanced engine)', () => {
  it("leaves out the extension's own indicator, which the accessibility tree sees into, as the text outline does", () => {
    // The indicator's Pause and Stop sit in a closed shadow root that Chrome's accessibility tree still lists.
    document.body.insertAdjacentHTML('beforeend', `<div id="${OVERLAY_HOST_ID}"><button>Pause</button><button>Stop</button></div>`);
    const page = advanced();
    expect(named(page.elements, 'Pay now')).toBeDefined();
    expect(named(page.elements, 'Pause')).toBeUndefined();
    expect(named(page.elements, 'Stop')).toBeUndefined();
    expect(page.text).not.toContain('Pause');
  });
});

describe('structured observation (standard engine)', () => {
  // The debugger engine never sees these: Chrome leaves them out of the accessibility tree it reads.
  it('leaves out hidden elements and hidden inputs, as the outline does', () => {
    document.body.insertAdjacentHTML('beforeend', '<input type="hidden" name="csrf" value="csrf-token-value"><button style="display:none">Hidden by style</button><div aria-hidden="true"><button>Hidden from AT</button></div>');
    const { elements } = standard();
    const names = elements.map((element) => element.name);
    expect(names).not.toContain('Hidden by style');
    expect(names).not.toContain('Hidden from AT');
    expect(JSON.stringify(elements)).not.toContain('csrf-token-value');
  });

  it('says when an element is disabled', () => {
    expect(named(standard().elements, 'Delete account')).toMatchObject({ role: 'button', enabled: false });
  });

  it('groups elements under the heading before them', () => {
    const { elements } = standard();
    expect(named(elements, 'Email')?.group).toBe('Contact');
    expect(named(elements, 'Pay now')?.group).toBe('Payment');
  });

  it('reports a checkbox by its state, not a value', () => {
    document.body.innerHTML = '<label><input type="checkbox" checked> Remember me</label><label><input type="checkbox"> Newsletter</label>';
    const boxes = standard().elements.filter((element) => element.role === 'checkbox');
    expect(boxes.map((box) => box.checked)).toEqual([true, false]);
    for (const box of boxes) expect(box).not.toHaveProperty('value');
  });

  /** jsdom has no real cross-document origins: the frame's document is stood in for with its origin. */
  function frameWith(origin: string, html: string, parent: Element = document.body) {
    const inner = document.implementation.createHTMLDocument('inner');
    inner.body.innerHTML = html;
    const frame = document.createElement('iframe');
    frame.title = 'Embedded';
    Object.defineProperty(frame, 'contentDocument', { get: () => ({ body: inner.body, location: { origin } }) });
    parent.append(frame);
    return inner;
  }

  it('numbers the granted same-origin frame an element sits in, and never reads another origin', () => {
    frameWith(location.origin, '<button>Inside frame</button>');
    frameWith('https://ads.example.test', '<button>Ad button</button>');
    const page = standard();
    expect(page.frames).toBe(1);
    expect(named(page.elements, 'Inside frame')).toMatchObject({ frame: 1 });
    expect(named(page.elements, 'Email')).not.toHaveProperty('frame');
    expect(named(page.elements, 'Ad button')).toBeUndefined();
    // A heading of the page does not name what sits in the frame.
    expect(named(page.elements, 'Inside frame')).not.toHaveProperty('group');
  });

  it('reads a bounded number of frames and says the rest was cut', () => {
    for (let i = 0; i <= OBSERVE_MAX_FRAMES; i += 1) frameWith(location.origin, `<button>Frame ${i}</button>`);
    const page = standard();
    expect(page.frames).toBe(OBSERVE_MAX_FRAMES);
    expect(page.truncated).toBe(true);
    expect(named(page.elements, `Frame ${OBSERVE_MAX_FRAMES - 1}`)).toMatchObject({ frame: OBSERVE_MAX_FRAMES });
    expect(named(page.elements, `Frame ${OBSERVE_MAX_FRAMES}`)).toBeUndefined();
  });

  it('follows nested frames to a bounded depth', () => {
    let parent: Element = document.body;
    for (let depth = 1; depth <= OBSERVE_MAX_FRAME_DEPTH + 1; depth += 1) parent = frameWith(location.origin, `<button>Depth ${depth}</button>`, parent).body;
    const page = standard();
    expect(named(page.elements, `Depth ${OBSERVE_MAX_FRAME_DEPTH}`)).toBeDefined();
    expect(named(page.elements, `Depth ${OBSERVE_MAX_FRAME_DEPTH + 1}`)).toBeUndefined();
    expect(page.truncated).toBe(true);
  });

  it('refuses a page outside the grant before reading anything', () => {
    expect(pageRun({ op: 'observe', origins: ['https://other.example.test'], generation: 1, maxElements: 10 })).toEqual({ ok: false, code: 'origin_not_granted' });
  });

  it('binds only the refs it lists: a ref the walk handed out but the observation left out is refused until it is shown', () => {
    generation += 1;
    const observed = pageRun({ op: 'observe', origins: [location.origin], generation, maxElements: 1 });
    if (!observed.ok || observed.op !== 'observe') throw new Error('observe failed');
    const [first] = observed.elements;
    const next = `e${Number((first?.ref ?? 'e0').slice(1)) + 1}`;
    expect(pageRun({ op: 'describe', origins: [location.origin], generation, ref: first?.ref as string })).toMatchObject({ ok: true, op: 'describe' });
    expect(pageRun({ op: 'describe', origins: [location.origin], generation, ref: next })).toMatchObject({ ok: false });
    // The same ref, once a snapshot of this generation printed it, is the next control of the page.
    const shown = pageRun({ op: 'snapshot', origins: [location.origin], generation, maxChars: 20_000 });
    if (!shown.ok || shown.op !== 'snapshot') throw new Error('snapshot failed');
    expect(shown.text).toContain(`[${next}]`);
    expect(pageRun({ op: 'describe', origins: [location.origin], generation, ref: next })).toMatchObject({ ok: true, op: 'describe' });
  });

  it('hands out refs an action of the same generation accepts, and a later generation refuses', () => {
    generation += 1;
    const observed = pageRun({ op: 'observe', origins: [location.origin], generation, maxElements: 50 });
    if (!observed.ok || observed.op !== 'observe') throw new Error('observe failed');
    const ref = named(observed.elements, 'Email')?.ref as string;
    expect(pageRun({ op: 'describe', origins: [location.origin], generation, ref })).toMatchObject({ ok: true, op: 'describe', name: 'Email' });
    expect(pageRun({ op: 'describe', origins: [location.origin], generation: generation + 1, ref })).toEqual({ ok: false, code: 'stale_ref' });
  });
});

describe('observeItems', () => {
  const item = (overrides: Partial<OutlineItem>): OutlineItem => ({ kind: 'control', depth: 0, ref: 'e1', role: 'textbox', name: 'Notes', state: '', ...overrides }) as OutlineItem;
  const facts = () => ({ editable: true, highRisk: false });

  it('drops the value and state of a sensitive element whatever the outline printed', () => {
    const { elements } = observeItems([item({ sensitive: true, state: ` value=${JSON.stringify(PASSWORD)} checked` })], facts, 5);
    expect(elements).toEqual([{ ref: 'e1', role: 'textbox', name: 'Notes', visible: true, enabled: true, editable: true, sensitive: true }]);
  });

  it('treats a redacted value as a sensitive element', () => {
    const { elements } = observeItems([item({ state: ' value=[redacted]' })], facts, 5);
    expect(elements[0]).toMatchObject({ sensitive: true });
    expect(elements[0]).not.toHaveProperty('value');
  });

  it('clips names, values and group headings', () => {
    const { elements } = observeItems([item({ kind: 'heading', ref: undefined, role: 'heading', name: 'h'.repeat(500) }), item({ name: 'n'.repeat(500), state: ` value=${JSON.stringify('v'.repeat(500))}` })], facts, 5);
    const [element] = elements;
    expect(element?.name).toHaveLength(OBSERVE_NAME_MAX);
    expect(element?.value).toHaveLength(OBSERVE_VALUE_MAX);
    expect(element?.group).toHaveLength(OBSERVE_GROUP_MAX);
  });

  it('never holds more than the contract allows, whatever limit it is asked for', () => {
    const many = Array.from({ length: OBSERVE_MAX_ELEMENTS + 1 }, (_, i) => item({ ref: `e${i + 1}` }));
    const { elements, truncated } = observeItems(many, facts, 10_000);
    expect(elements).toHaveLength(OBSERVE_MAX_ELEMENTS);
    expect(truncated).toBe(true);
    expect(observeItems([item({})], facts, 0).elements).toHaveLength(1);
  });

  it('lists only controls with a ref: text, images and landmarks are not elements', () => {
    const { elements } = observeItems([item({ kind: 'text', ref: undefined, name: 'Plain' }), item({ kind: 'landmark', ref: 'e7', role: 'navigation', name: 'Main' }), item({ ref: 'e2', role: 'button', name: 'Go' })], facts, 5);
    expect(elements.map((element) => element.ref)).toEqual(['e2']);
  });
});

describe('readState', () => {
  it('reads the value, checked and disabled flags the outline prints', () => {
    expect(readState(' value="a \\"b\\"" checked disabled')).toEqual({ redacted: false, password: false, disabled: true, value: 'a "b"', checked: true });
    expect(readState(' type=password')).toMatchObject({ password: true, redacted: false });
    expect(readState(' unchecked')).toMatchObject({ checked: false });
  });

  it('takes anything it does not recognise as redacted, so it never becomes a value', () => {
    expect(readState(' value=unquoted')).toMatchObject({ redacted: true });
    expect(readState(' value="unterminated')).toMatchObject({ redacted: true });
    expect(readState(' value="x"').value).toBe('x');
    expect(readState(' value="x"garbage')).toMatchObject({ redacted: true });
  });
});

describe('observation result', () => {
  const page = (): ObservedPage => ({
    url: `${ORIGIN}/cart`,
    title: 'Cart',
    truncated: false,
    frames: 0,
    elements: [
      { ref: 'e1', role: 'textbox', name: 'Email', visible: true, enabled: true, editable: true, sensitive: false, value: 'a@b.test' },
      { ref: 'e2', role: 'button', name: 'Next', visible: true, enabled: true, editable: false, sensitive: false },
    ],
  });

  it('hashes the same state the same, whatever refs it was read under', async () => {
    const first = page();
    const again = page();
    again.elements = again.elements.map((element, index) => ({ ...element, ref: `e${index + 40}` }));
    expect(await stateHash('standard', first)).toMatch(/^[0-9a-f]{64}$/);
    expect(await stateHash('standard', again)).toBe(await stateHash('standard', first));
  });

  it.each([
    ['a value', (p: ObservedPage) => void ((p.elements[0] as ObservedElement).value = 'c@d.test')],
    ['an element becoming disabled', (p: ObservedPage) => void ((p.elements[1] as ObservedElement).enabled = false)],
    ['a new element', (p: ObservedPage) => void p.elements.push({ ref: 'e3', role: 'link', name: 'Help', visible: true, enabled: true, editable: false, sensitive: false })],
    ['the address', (p: ObservedPage) => void (p.url = `${ORIGIN}/checkout`)],
    ['the title', (p: ObservedPage) => void (p.title = 'Checkout')],
    ['the order of elements', (p: ObservedPage) => void p.elements.reverse()],
  ])('hashes differently after a change of %s', async (_what, change) => {
    const changed = page();
    change(changed);
    expect(await stateHash('standard', changed)).not.toBe(await stateHash('standard', page()));
  });

  it('hashes per engine: refs of one engine mean nothing to the other', async () => {
    expect(await stateHash('advanced', page())).not.toBe(await stateHash('standard', page()));
  });

  it('binds the observation to the command it answers and fits the contract', async () => {
    const observe = command('observe', { tab: 't1' });
    const result = await buildObservation({ command: observe, tab: 't1', generation: 7, origin: ORIGIN, engine: 'advanced', page: page() });
    expect(observeResultSchema.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      schema: 'structured_observation_v2',
      binding: { device_id: DEVICE_ID, grant_id: GRANT_ID, agent_id: AGENT_ID, tab: 't1' },
      tab: 't1',
      origin: ORIGIN,
      generation: 7,
      engine: 'advanced',
      truncated: false,
      frames: 0,
    });
    expect(result.state_hash).toBe(await stateHash('advanced', page()));
  });

  it('is refused by the contract when a sensitive element carries a value', async () => {
    const leaking = page();
    leaking.elements[0] = { ...(leaking.elements[0] as ObservedElement), sensitive: true };
    const observe = command('observe', { tab: 't1' });
    const result = await buildObservation({ command: observe, tab: 't1', generation: 1, origin: ORIGIN, engine: 'standard', page: leaking });
    expect(observeResultSchema.safeParse(result).success).toBe(false);
  });
});
