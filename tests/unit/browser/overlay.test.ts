import { overlayRun } from '@/browser/indicator/overlay';
import { buildView, type IndicatorPrefs } from '@/browser/indicator/indicator-text';
import { OVERLAY_HOST_ID, OVERLAY_SLOT, PAGE_CHECK, PAGE_PAUSE, PAGE_STOP, type OverlayInspection, type OverlayView } from '@/browser/indicator/overlay-view';
import { pageRun } from '@/browser/snapshot';
import overlayRuntime from '@/entrypoints/overlay-runtime';
import { dispatchRuntime, RUNTIME_FILES, RUNTIME_SLOT } from '@/browser/page-runtime';

interface Internals {
  host: HTMLElement;
  root: HTMLElement;
  bar: HTMLElement;
  pause: HTMLButtonElement;
  stop: HTMLButtonElement;
  cursor: HTMLElement;
}

const holder = globalThis as unknown as Record<string, unknown>;
const internals = () => holder[OVERLAY_SLOT] as Internals | undefined;
const host = () => document.getElementById(OVERLAY_HOST_ID);
const inspect = () => overlayRun({ op: 'inspect' }) as OverlayInspection;

const prefs = (more: Partial<IndicatorPrefs> = {}): IndicatorPrefs => ({ mode: 'minimal', cursor: true, highlightMs: 600, theme: 'system', ...more });
const view = (more: Partial<Parameters<typeof buildView>[0]> = {}): OverlayView => buildView({ agentName: 'Researcher', control: 'active', takeover: false, prefs: prefs(), vi: false, ...more });

/** jsdom cannot make a trusted event, so the tests mark the ones the person made (as the Ask tests do). */
const persons = new WeakSet<Event>();
const byPerson = (event: Event) => persons.has(event);
function personDoes(target: EventTarget, event: Event): void {
  persons.add(event);
  target.dispatchEvent(event);
}
const draw = (drawn: OverlayView) => overlayRun({ op: 'sync', view: drawn }, byPerson);
const watch = () => pageRun({ op: 'watch', origins: [location.origin] }, byPerson);

let sent: unknown[];
let answer: unknown;

beforeEach(() => {
  delete holder[RUNTIME_SLOT];
  delete holder.__deweeBrowserControl;
  document.body.innerHTML = '<main><h1>Shop</h1><button id="buy">Buy</button><input id="card" autocomplete="cc-number"></main>';
  sent = [];
  answer = { controlled: true };
  vi.spyOn(chrome.runtime, 'sendMessage').mockImplementation((async (message: unknown) => {
    sent.push(message);
    return answer;
  }) as never);
  // The input watcher asks Chrome for closed shadow roots when it looks for the focused frame.
  vi.spyOn(chrome.dom, 'openOrClosedShadowRoot').mockImplementation(((el: HTMLElement) => el.shadowRoot) as never);
  Object.defineProperty(chrome.runtime, 'id', { value: 'poicgajeapmbcilfbeobdfedibiffbbm', configurable: true });
});

afterEach(() => {
  overlayRun({ op: 'sync', view: null });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('in-page indicator', () => {
  it('is registered as the bundled "overlay" runtime', () => {
    expect(RUNTIME_FILES.overlay).toBe('overlay-runtime.js');
    overlayRuntime.main();
    expect(dispatchRuntime(RUNTIME_SLOT, 'overlay', { op: 'inspect' })).toMatchObject({ mounted: false });
  });

  it('draws the state, the agent and Pause / Stop in a closed shadow root the page cannot read', () => {
    overlayRun({ op: 'sync', view: view() });
    const el = host() as HTMLElement;
    expect(el.parentElement).toBe(document.documentElement);
    // Closed: the page gets no handle on the content, and none of it sits in the page's own DOM.
    expect(el.shadowRoot).toBeNull();
    expect(el.textContent).toBe('');
    expect(el.childNodes).toHaveLength(0);
    expect(document.documentElement.outerHTML).not.toContain('Researcher');
    expect(el.getAttributeNames().sort()).toEqual(['id', 'style']);
    expect(inspect()).toMatchObject({ mounted: true, state: 'active', mode: 'minimal', text: 'Dewee · AI is controlling this tab | Researcher · Active', action: '', buttons: ['Pause', 'Stop'], dock: 'top' });
  });

  it('never takes pointer events, focus or layout from the page', () => {
    const active = document.getElementById('buy') as HTMLElement;
    active.focus();
    overlayRun({ op: 'sync', view: view() });
    const el = host() as HTMLElement;
    expect(el.style.pointerEvents).toBe('none');
    expect(el.style.position).toBe('fixed');
    expect(document.activeElement).toBe(active);
    // Outside <body>: the page's own content is where it was, and a snapshot never walks it.
    expect(document.body.contains(el)).toBe(false);
    const { root, pause, stop } = internals() as Internals;
    const css = (root.getRootNode() as ShadowRoot).querySelector('style')?.textContent ?? '';
    // Only the two buttons opt back in to pointer events.
    expect(css.match(/pointer-events:\s*auto/g)).toHaveLength(1);
    expect(css).toMatch(/button \{[^}]*pointer-events: auto/);
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toContain('prefers-color-scheme: dark');
    expect(css).toContain('button:focus-visible');
    for (const button of [pause, stop]) expect(button.type).toBe('button');
  });

  it('shows Paused and "You took over" without a Pause button, and never a Resume', () => {
    overlayRun({ op: 'sync', view: view({ action: { name: 'click' } }) });
    expect(inspect()).toMatchObject({ state: 'active', action: 'Clicking' });
    overlayRun({ op: 'sync', view: view({ control: 'paused', action: { name: 'click' } }) });
    expect(inspect()).toMatchObject({ state: 'paused', text: 'Dewee · AI is controlling this tab | Researcher · Paused | Resume in the Dewee side panel', action: '', buttons: ['Stop'] });
    overlayRun({ op: 'sync', view: view({ control: 'paused', takeover: true }) });
    expect(inspect()).toMatchObject({ state: 'takeover', buttons: ['Stop'] });
    expect(inspect().text).toContain('Researcher · You took over');
    expect((internals() as Internals).root.className).toContain('takeover');
    // One host however often it is redrawn.
    expect(document.querySelectorAll(`#${OVERLAY_HOST_ID}`)).toHaveLength(1);
  });

  it('applies the theme and the mode, in Vietnamese too', () => {
    overlayRun({ op: 'sync', view: view({ prefs: prefs({ theme: 'dark', mode: 'watch' }), vi: true, action: { name: 'type', target: 'Email' } }) });
    const { root } = internals() as Internals;
    expect(root.classList.contains('t-dark')).toBe(true);
    expect(root.classList.contains('watch')).toBe(true);
    expect(root.classList.contains('busy')).toBe(true);
    expect(inspect()).toMatchObject({ theme: 'dark', mode: 'watch', action: 'Đang nhập vào “Email”', buttons: ['Tạm dừng', 'Dừng'] });
    overlayRun({ op: 'sync', view: view({ prefs: prefs({ theme: 'light' }) }) });
    expect(root.classList.contains('t-light')).toBe(true);
    expect(root.classList.contains('busy')).toBe(false);
  });

  it("sends Pause or Stop only for the person's own click, and nothing else", () => {
    draw(view());
    const { pause, stop } = internals() as Internals;
    // A click the page dispatches, or `button.click()`, is not the person.
    pause.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    stop.click();
    expect(sent).toEqual([]);
    personDoes(pause, new MouseEvent('click', { bubbles: true }));
    personDoes(stop, new MouseEvent('click', { bubbles: true }));
    expect(sent).toEqual([{ type: PAGE_PAUSE }, { type: PAGE_STOP }]);
  });

  it('is removed with nothing left behind, and put back when the page removes it', async () => {
    overlayRun({ op: 'sync', view: view() });
    host()?.remove();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host()).not.toBeNull();
    overlayRun({ op: 'sync', view: null });
    expect(host()).toBeNull();
    expect(internals()).toBeUndefined();
    // The page removing nothing: no observer puts it back after that.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(host()).toBeNull();
    expect(inspect()).toMatchObject({ mounted: false, state: null, buttons: [] });
  });

  it('says "Stopped" for a moment without buttons, then removes itself', () => {
    vi.useFakeTimers();
    overlayRun({ op: 'sync', view: view({ action: { name: 'click' } }) });
    overlayRun({ op: 'sync', view: null, farewell: 'Dewee · Stopped. The AI no longer controls this tab' });
    expect(inspect()).toMatchObject({ mounted: true, state: null, text: 'Dewee · Stopped. The AI no longer controls this tab', action: 'Clicking', buttons: [] });
    expect((internals() as Internals).root.classList.contains('bye')).toBe(true);
    vi.advanceTimersByTime(2000);
    expect(host()).toBeNull();
  });

  it('comes back at once when an agent takes the tab again during the goodbye', () => {
    vi.useFakeTimers();
    overlayRun({ op: 'sync', view: view() });
    overlayRun({ op: 'sync', view: null, farewell: 'Stopped' });
    overlayRun({ op: 'sync', view: view() });
    vi.advanceTimersByTime(5000);
    expect(inspect()).toMatchObject({ mounted: true, state: 'active', buttons: ['Pause', 'Stop'] });
  });

  it('has nothing to say goodbye with in a page that never showed it', () => {
    overlayRun({ op: 'sync', view: null, farewell: 'Stopped' });
    expect(host()).toBeNull();
  });

  it('shows the agent pointer only in Watch mode with the pointer on, and never dispatches input', () => {
    vi.useFakeTimers();
    const events: string[] = [];
    for (const type of ['click', 'pointerdown', 'mousedown', 'mousemove', 'keydown']) window.addEventListener(type, () => events.push(type), true);
    overlayRun({ op: 'sync', view: view() });
    overlayRun({ op: 'point', box: { x: 100, y: 200, width: 40, height: 20 }, ms: 600 });
    expect(inspect().cursor.shown).toBe(false);

    overlayRun({ op: 'sync', view: view({ prefs: prefs({ mode: 'watch' }) }) });
    overlayRun({ op: 'point', box: { x: 100, y: 200, width: 40, height: 20 }, ms: 600 });
    expect(inspect().cursor).toEqual({ shown: true, x: 120, y: 210 });
    const { cursor } = internals() as Internals;
    expect(cursor.getAttribute('aria-hidden')).toBe('true');
    expect(cursor.textContent).toBe('AI');
    expect(cursor.style.transform).toBe('translate(120px, 210px)');
    vi.advanceTimersByTime(600 + 800);
    expect(inspect().cursor.shown).toBe(false);

    overlayRun({ op: 'sync', view: view({ prefs: prefs({ mode: 'watch', cursor: false }) }) });
    overlayRun({ op: 'point', box: { x: 1, y: 1, width: 1, height: 1 }, ms: 600 });
    expect(inspect().cursor.shown).toBe(false);
    // Over a sensitive field nothing is drawn: a pointer that is showing goes away.
    overlayRun({ op: 'sync', view: view({ prefs: prefs({ mode: 'watch' }) }) });
    overlayRun({ op: 'point', box: { x: 1, y: 1, width: 1, height: 1 }, ms: 600 });
    overlayRun({ op: 'point', box: { x: 300, y: 300, width: 100, height: 20 }, ms: 600, cursor: false });
    expect(inspect().cursor.shown).toBe(false);
    // Pausing takes the pointer away with the action.
    overlayRun({ op: 'sync', view: view({ prefs: prefs({ mode: 'watch' }) }) });
    overlayRun({ op: 'point', box: { x: 1, y: 1, width: 1, height: 1 }, ms: 600 });
    overlayRun({ op: 'sync', view: view({ control: 'paused', prefs: prefs({ mode: 'watch' }) }) });
    expect(inspect().cursor.shown).toBe(false);
    expect(events).toEqual([]);
  });

  it('moves out of the way of a target and of a field that gets focus, never over it', () => {
    overlayRun({ op: 'sync', view: view() });
    const { bar } = internals() as Internals;
    vi.spyOn(bar, 'getBoundingClientRect').mockImplementation(() => ({ left: 300, right: 700, top: 8, bottom: 48, x: 300, y: 8, width: 400, height: 40, toJSON: () => ({}) }) as DOMRect);
    // Far from the status: it stays.
    overlayRun({ op: 'point', box: { x: 100, y: 400, width: 50, height: 20 }, ms: 600 });
    expect(inspect().dock).toBe('top');
    // The target is under it: it goes to the other edge.
    overlayRun({ op: 'point', box: { x: 350, y: 20, width: 50, height: 20 }, ms: 600 });
    expect(inspect().dock).toBe('bottom');
    expect((internals() as Internals).root.classList.contains('bottom')).toBe(true);

    // A payment field under the status takes focus: the status leaves it uncovered.
    const card = document.getElementById('card') as HTMLElement;
    vi.spyOn(card, 'getBoundingClientRect').mockImplementation(() => ({ left: 320, right: 520, top: 10, bottom: 40, x: 320, y: 10, width: 200, height: 30, toJSON: () => ({}) }) as DOMRect);
    card.focus();
    expect(inspect().dock).toBe('top');
    // The dock survives a redraw.
    overlayRun({ op: 'sync', view: view({ action: { name: 'scroll' } }) });
    expect(inspect().dock).toBe('top');
  });

  it('is hidden while a screenshot is taken and shown again, also when nobody says so', async () => {
    overlayRun({ op: 'sync', view: view() });
    await overlayRun({ op: 'conceal', on: true });
    expect((host() as HTMLElement).style.display).toBe('none');
    expect(inspect().concealed).toBe(true);
    await overlayRun({ op: 'conceal', on: false });
    expect((host() as HTMLElement).style.display).toBe('');
    expect(inspect().concealed).toBe(false);

    vi.useFakeTimers();
    void overlayRun({ op: 'conceal', on: true });
    vi.advanceTimersByTime(5100);
    expect((host() as HTMLElement).style.display).toBe('');
    // Nothing to hide in a page without the indicator.
    overlayRun({ op: 'sync', view: null });
    expect(overlayRun({ op: 'conceal', on: true })).toBeUndefined();
  });

  it('removes itself when the worker says the tab is no longer controlled, or the extension is gone', async () => {
    vi.useFakeTimers();
    overlayRun({ op: 'sync', view: view() });
    await vi.advanceTimersByTimeAsync(20_100);
    expect(sent).toEqual([{ type: PAGE_CHECK }]);
    expect(host()).not.toBeNull();
    // No answer (a worker that is busy) is not a reason to go.
    answer = undefined;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(host()).not.toBeNull();
    answer = { controlled: false };
    await vi.advanceTimersByTimeAsync(20_000);
    expect(host()).toBeNull();
    // Nothing keeps asking afterwards.
    sent.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toEqual([]);

    overlayRun({ op: 'sync', view: view() });
    Object.defineProperty(chrome.runtime, 'id', { value: undefined, configurable: true });
    window.dispatchEvent(new Event('pageshow'));
    await vi.advanceTimersByTimeAsync(0);
    expect(host()).toBeNull();
  });

  it('is never part of what the agent reads from the page', () => {
    vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
    overlayRun({ op: 'sync', view: view({ prefs: prefs({ mode: 'watch' }), action: { name: 'click', target: 'Buy' } }) });
    const snapshot = pageRun({ op: 'snapshot', origins: [location.origin], generation: 1, maxChars: 4000 });
    if (!snapshot.ok || snapshot.op !== 'snapshot') throw new Error('no snapshot');
    expect(snapshot.text).toContain('button "Buy"');
    for (const own of ['Dewee', 'Researcher', 'Active', 'Clicking', 'Pause', 'Stop', 'AI is controlling']) expect(snapshot.text).not.toContain(own);
    expect(pageRun({ op: 'waitFor', origins: [location.origin], id: 'w1', until: 'text', text: 'AI is controlling', timeoutMs: 0 })).toEqual({ ok: true, op: 'waitFor', met: false });
  });

  it("does not count Pause or Stop on the indicator as the person taking over the tab", () => {
    vi.useFakeTimers();
    draw(view());
    expect(watch()).toEqual({ ok: true, op: 'watch' });
    const { stop } = internals() as Internals;
    personDoes(stop, new MouseEvent('pointerdown', { bubbles: true, composed: true }));
    expect(sent).toEqual([]);
    // The same input anywhere in the page is the person taking over.
    personDoes(document.getElementById('buy') as HTMLElement, new MouseEvent('pointerdown', { bubbles: true, composed: true }));
    expect(sent).toEqual([{ type: 'browser.userInput' }]);
  });

  it('gives the page no way to pose as the indicator to hide its own input', () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 60_000);
    expect(watch()).toEqual({ ok: true, op: 'watch' });
    const fake = document.createElement('div');
    fake.id = OVERLAY_HOST_ID;
    document.body.appendChild(fake);
    personDoes(fake, new MouseEvent('pointerdown', { bubbles: true, composed: true }));
    expect(sent).toEqual([{ type: 'browser.userInput' }]);
  });
});
