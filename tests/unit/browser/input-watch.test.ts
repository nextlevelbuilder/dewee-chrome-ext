import { markAgentInput, watchInput } from '@/browser/input-watch';

type Listener = (event: { isTrusted: boolean; target: unknown }) => void;

/**
 * Runs the watcher in a window the way Chrome does after `executeScript({ func })`: from its source
 * text alone, so anything it took from its module would fail here. Returns the listeners it added.
 */
function install(target: Window, origins: string[]) {
  const sendMessage = vi.fn(async () => undefined);
  const listeners = new Map<string, Listener>();
  const scope = target as unknown as { chrome: unknown; eval(code: string): (origins: string[]) => boolean };
  scope.chrome = { runtime: { sendMessage } };
  vi.spyOn(target, 'addEventListener').mockImplementation(((type: string, listener: Listener) => void listeners.set(type, listener)) as never);
  const installed = scope.eval(`(${watchInput.toString()})`)(origins);
  const fire = (type: string, isTrusted = true) => listeners.get(type)?.({ isTrusted, target });
  return { installed, sendMessage, listeners, fire };
}

function childFrame(): Window {
  const frame = document.createElement('iframe');
  document.body.appendChild(frame);
  const inner = frame.contentWindow!;
  // A frame has its own `Date` here, which the fake timers do not reach; in Chrome the frames of a tab share one clock.
  vi.spyOn((inner as unknown as { Date: DateConstructor }).Date, 'now').mockImplementation(() => Date.now());
  return inner;
}

const HOLDER_KEYS = ['__deweeBrowserWatch', '__deweeBrowserAgentInput'];

/**
 * The page script marking its step in the top frame, as a frame inside it sees it. Here the test's
 * global is not the window a frame has as its parent; in Chrome they are one object.
 */
function markAgentInputInTop(frame: Window): void {
  markAgentInput();
  const key = '__deweeBrowserAgentInput';
  (frame.parent as unknown as Record<string, unknown>)[key] = (globalThis as unknown as Record<string, unknown>)[key];
}

beforeEach(() => {
  vi.useFakeTimers({ now: 10_000 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  for (const key of HOLDER_KEYS) delete (window as unknown as Record<string, unknown>)[key];
});

describe('watchInput', () => {
  it('reports the person’s clicks and keys in the top frame, without any page data, and not the page script’s own', () => {
    const t = install(window, ['https://shop.example.test']);
    expect(t.installed).toBe(true);
    t.fire('pointerdown', false);
    t.fire('keydown', false);
    expect(t.sendMessage).not.toHaveBeenCalled();

    t.fire('keydown');
    expect(t.sendMessage).toHaveBeenCalledTimes(1);
    expect(t.sendMessage).toHaveBeenCalledWith({ type: 'browser.userInput' });
    // A burst of input is one notice.
    t.fire('pointerdown');
    expect(t.sendMessage).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(600);
    t.fire('pointerdown');
    expect(t.sendMessage).toHaveBeenCalledTimes(2);
  });

  it('is installed once per document', () => {
    const first = install(window, []);
    expect(first.listeners.size).toBe(3);
    const second = install(window, []);
    expect(second.installed).toBe(true);
    expect(second.listeners.size).toBe(0);
  });

  it('watches a child frame only when the frame’s own origin is granted', () => {
    const refused = install(childFrame(), ['https://shop.example.test']);
    expect(refused.installed).toBe(false);
    expect(refused.listeners.size).toBe(0);

    const frame = childFrame();
    const granted = install(frame, [frame.origin]);
    expect(granted.installed).toBe(true);
    granted.fire('keydown');
    expect(granted.sendMessage).toHaveBeenCalledWith({ type: 'browser.userInput' });
  });

  /** Puts focus where the test says: in a child frame of the document, in the document itself, or outside the tab. */
  function focusState(doc: Document = document) {
    const state = { frame: null as Element | null, tabFocused: true };
    vi.spyOn(doc, 'hasFocus').mockImplementation(() => state.tabFocused);
    vi.spyOn(doc, 'activeElement', 'get').mockImplementation(() => state.frame ?? doc.body);
    return state;
  }
  const frameElement = (doc: Document = document) => doc.body.appendChild(doc.createElement('iframe'));

  it('reports focus moving into a child frame, which covers frames it cannot run in', () => {
    const focus = focusState();
    const t = install(window, []);
    const payment = frameElement();
    const signIn = frameElement();

    // Leaving the window for one of its frames is seen at once.
    focus.frame = payment;
    t.fire('blur');
    expect(t.sendMessage).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    expect(t.sendMessage).toHaveBeenCalledTimes(1);

    // From one frame to another there is no event in this document: the next look finds it.
    focus.frame = signIn;
    vi.advanceTimersByTime(300);
    expect(t.sendMessage).toHaveBeenCalledTimes(2);
    expect(t.sendMessage).toHaveBeenLastCalledWith({ type: 'browser.userInput' });
  });

  it('finds a frame inside a closed shadow root', () => {
    const focus = focusState();
    const t = install(window, []);
    const host = document.body.appendChild(document.createElement('div'));
    const root = host.attachShadow({ mode: 'closed' });
    const hidden = root.appendChild(document.createElement('iframe'));
    vi.spyOn(root, 'activeElement', 'get').mockReturnValue(hidden);
    (window as unknown as { chrome: { dom: unknown } }).chrome.dom = { openOrClosedShadowRoot: (el: Element) => (el === host ? root : null) };
    focus.frame = host;
    vi.advanceTimersByTime(300);
    expect(t.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not report focus that was in a frame before it came, focus inside the page, or leaving the tab', () => {
    const focus = focusState();
    const payment = frameElement();
    focus.frame = payment;
    const t = install(window, []);
    t.fire('blur');
    vi.advanceTimersByTime(1_000);
    expect(t.sendMessage).not.toHaveBeenCalled();

    // Another tab or window took focus; the frame is still the page's active element.
    focus.tabFocused = false;
    t.fire('blur');
    vi.advanceTimersByTime(1_000);
    focus.frame = null;
    focus.tabFocused = true;
    vi.advanceTimersByTime(1_000);
    expect(t.sendMessage).not.toHaveBeenCalled();

    // Coming back to the tab with focus inside a frame: keys there could not be seen, so it counts.
    focus.tabFocused = false;
    vi.advanceTimersByTime(300);
    focus.frame = payment;
    focus.tabFocused = true;
    vi.advanceTimersByTime(300);
    expect(t.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not take focus the agent’s own step moved into a frame for the person’s', () => {
    const focus = focusState();
    const t = install(window, []);
    const inner = frameElement();
    markAgentInput();
    focus.frame = inner;
    t.fire('blur');
    vi.advanceTimersByTime(5_000);
    expect(t.sendMessage).not.toHaveBeenCalled();

    // The person stepping into another frame later is theirs.
    focus.frame = frameElement();
    vi.advanceTimersByTime(300);
    expect(t.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not take focus the agent’s own step moved into a frame nested in a watched frame for the person’s', () => {
    // The page script runs in the top frame only, and marks its step there.
    const outer = childFrame();
    const focus = focusState(outer.document);
    const t = install(outer, [outer.origin]);
    const nested = frameElement(outer.document);
    markAgentInputInTop(outer);
    focus.frame = nested;
    t.fire('blur');
    vi.advanceTimersByTime(5_000);
    expect(t.sendMessage).not.toHaveBeenCalled();

    // The person stepping into another nested frame later is theirs.
    focus.frame = frameElement(outer.document);
    t.fire('blur');
    expect(t.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not look for the agent’s step past a window of another origin', () => {
    const outer = childFrame();
    const focus = focusState(outer.document);
    const t = install(outer, [outer.origin]);
    // The frame around this one belongs to another site: the page script cannot have come through it.
    markAgentInputInTop(outer);
    vi.spyOn(outer, 'parent', 'get').mockReturnValue(
      new Proxy({}, { get: () => { throw new DOMException('Blocked a frame from accessing a cross-origin frame.', 'SecurityError'); } }) as Window,
    );
    focus.frame = frameElement(outer.document);
    t.fire('blur');
    expect(t.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('reports focus in a frame the page script cannot reach even right after the agent acted', () => {
    const focus = focusState();
    const t = install(window, []);
    // Another site's frame: its document is closed to this one.
    const payment = frameElement();
    vi.spyOn(payment, 'contentDocument', 'get').mockReturnValue(null);
    markAgentInput();
    focus.frame = payment;
    t.fire('blur');
    expect(t.sendMessage).toHaveBeenCalledTimes(1);
  });
});
