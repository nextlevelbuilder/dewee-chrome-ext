import { extractElementSummary, isInspectShortcut, mountInspectorShortcut, REDACTED, startInspector, type Inspector } from '@/ask/dom-inspector';

const byId = (id: string) => document.getElementById(id)!;
/** jsdom cannot make trusted events; an event with detail 1 stands in for one the person made. */
const byPerson = (event: Event) => (event as UIEvent).detail === 1;
const person = { bubbles: true, composed: true, cancelable: true, detail: 1 };
const altShiftI = (init: KeyboardEventInit = {}) => new KeyboardEvent('keydown', { key: 'I', code: 'KeyI', altKey: true, shiftKey: true, bubbles: true, cancelable: true, detail: 1, ...init });

/** Records what is added to and removed from the window, to check nothing is left behind. */
function trackListeners() {
  const live: Array<{ type: string; handler: unknown; capture: boolean }> = [];
  const captureOf = (options: unknown) => (typeof options === 'boolean' ? options : Boolean((options as AddEventListenerOptions | undefined)?.capture));
  const realAdd = window.addEventListener.bind(window);
  const realRemove = window.removeEventListener.bind(window);
  const add = vi.spyOn(window, 'addEventListener').mockImplementation((type: string, handler: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    live.push({ type, handler, capture: captureOf(options) });
    realAdd(type, handler, options);
  });
  const remove = vi.spyOn(window, 'removeEventListener').mockImplementation((type: string, handler: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
    const at = live.findIndex((item) => item.type === type && item.handler === handler && item.capture === captureOf(options));
    if (at >= 0) live.splice(at, 1);
    realRemove(type, handler, options);
  });
  return { live, restore: () => (add.mockRestore(), remove.mockRestore()) };
}

describe('element inspector', () => {
  let roots: ShadowRoot[];
  let modes: string[];
  let inspector: Inspector | undefined;
  let tracker: ReturnType<typeof trackListeners>;

  beforeEach(() => {
    document.body.innerHTML = '<article id="post"><p id="para">Text of the post</p><button id="btn">Like</button></article>';
    roots = [];
    modes = [];
    const attach = Element.prototype.attachShadow;
    vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
      const root = attach.call(this, init);
      roots.push(root);
      modes.push(init.mode);
      return root;
    });
    byId('para').getBoundingClientRect = () => new DOMRect(10, 100, 320, 48);
    tracker = trackListeners();
  });
  afterEach(() => {
    inspector?.stop();
    inspector = undefined;
    tracker.restore();
    vi.restoreAllMocks();
  });

  const start = (options: Partial<Parameters<typeof startInspector>[1]> = {}) => {
    const picked: Element[] = [];
    const cancelled = vi.fn();
    inspector = startInspector(document, { onPick: (el) => picked.push(el), onCancel: cancelled, byPerson, ...options });
    return { picked, cancelled };
  };
  const host = () => document.querySelector('dewee-inspector');

  it('draws its frame in a closed shadow root that takes no pointer events', () => {
    start();
    expect(host()).not.toBeNull();
    expect(host()!.shadowRoot).toBeNull();
    expect(modes).toEqual(['closed']);
    const sheets = (roots[0]!.adoptedStyleSheets ?? []).map((sheet) => [...sheet.cssRules].map((rule) => rule.cssText).join(' ')).join(' ') + (roots[0]!.querySelector('style')?.textContent ?? '');
    expect(sheets).toMatch(/pointer-events:\s*none/);
    expect(sheets).toMatch(/z-index:\s*2147483647/);
  });

  it('follows the pointer and shows the tag and size, never page text', () => {
    start();
    byId('para').dispatchEvent(new MouseEvent('mousemove', person));
    const [box, tip] = [roots[0]!.querySelector<HTMLElement>('.box')!, roots[0]!.querySelector<HTMLElement>('.tip')!];
    expect(box.hidden).toBe(false);
    expect(box.style.left).toBe('10px');
    expect(box.style.width).toBe('320px');
    expect(tip.textContent).toBe('p  320 × 48');
    expect(roots[0]!.textContent).not.toContain('Text of the post');
  });

  it('a click by the person chooses the element and never reaches the page', () => {
    const { picked, cancelled } = start();
    const reached: string[] = [];
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) byId('btn').addEventListener(type, () => reached.push(type));
    const events = ['pointerdown', 'mousedown', 'mouseup', 'click'].map((type) => new MouseEvent(type, person));
    for (const event of events) byId('btn').dispatchEvent(event);
    expect(picked).toEqual([byId('btn')]);
    expect(reached).toEqual([]);
    expect(events.every((event) => event.defaultPrevented)).toBe(true);
    expect(cancelled).not.toHaveBeenCalled();
    expect(inspector!.active).toBe(false);
    expect(host()).toBeNull();
    expect(tracker.live).toEqual([]);
  });

  it('a click made by page script chooses nothing and is left alone', () => {
    const { picked } = start({ byPerson: undefined });
    const reached = vi.fn();
    byId('btn').addEventListener('click', reached);
    byId('btn').click();
    expect(picked).toEqual([]);
    expect(reached).toHaveBeenCalledOnce();
    expect(inspector!.active).toBe(true);
  });

  it('Escape leaves and removes every listener and the frame', () => {
    const { picked, cancelled } = start();
    expect(tracker.live.length).toBeGreaterThan(0);
    byId('para').dispatchEvent(new MouseEvent('mousemove', person));
    const pageKey = vi.fn();
    document.addEventListener('keydown', pageKey);
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(escape);
    document.removeEventListener('keydown', pageKey);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(pageKey).not.toHaveBeenCalled();
    expect(host()).toBeNull();
    expect(tracker.live).toEqual([]);
    // Nothing reacts any more.
    byId('btn').dispatchEvent(new MouseEvent('click', person));
    expect(picked).toEqual([]);
  });

  it('stop is safe to call twice and leaves nothing behind', () => {
    start();
    inspector!.stop();
    inspector!.stop();
    expect(host()).toBeNull();
    expect(tracker.live).toEqual([]);
  });

  it('never chooses the page itself or the extension’s own UI', () => {
    const { picked } = start();
    document.body.dispatchEvent(new MouseEvent('click', person));
    host()!.dispatchEvent(new MouseEvent('click', person));
    expect(picked).toEqual([]);
    expect(inspector!.active).toBe(true);
  });

  describe('Alt+Shift+I', () => {
    it('matches only that combination', () => {
      expect(isInspectShortcut(altShiftI())).toBe(true);
      // Another layout types a different character for the same physical key.
      expect(isInspectShortcut(altShiftI({ key: 'ˆ' }))).toBe(true);
      expect(isInspectShortcut(altShiftI({ ctrlKey: true }))).toBe(false);
      expect(isInspectShortcut(altShiftI({ metaKey: true }))).toBe(false);
      expect(isInspectShortcut(altShiftI({ shiftKey: false }))).toBe(false);
      expect(isInspectShortcut(altShiftI({ key: 'D', code: 'KeyD' }))).toBe(false);
    });

    it('starts the inspector, leaves it when pressed again, and cleans up on dispose', () => {
      const picked: Element[] = [];
      const cancelled = vi.fn();
      const shortcut = mountInspectorShortcut(document, { onPick: (el) => picked.push(el), onCancel: cancelled, byPerson });
      document.body.dispatchEvent(altShiftI({ detail: 0 }));
      expect(host()).toBeNull();
      document.body.dispatchEvent(altShiftI());
      expect(host()).not.toBeNull();
      document.body.dispatchEvent(altShiftI());
      expect(host()).toBeNull();
      expect(cancelled).toHaveBeenCalledOnce();

      document.body.dispatchEvent(altShiftI());
      byId('para').dispatchEvent(new MouseEvent('click', person));
      expect(picked).toEqual([byId('para')]);

      document.body.dispatchEvent(altShiftI());
      shortcut.dispose();
      expect(host()).toBeNull();
      expect(tracker.live).toEqual([]);
      document.body.dispatchEvent(altShiftI());
      expect(host()).toBeNull();
    });
  });
});

describe('extractElementSummary', () => {
  const SECRET = 'hunter2-4111';

  it('describes a post: tag, role, name, text, size, media and the steps available', () => {
    document.body.innerHTML = `
      <main><h1>Feed</h1><article id="post" aria-label="Post by Ada"><p id="para">Hello <b id="raw">world</b></p>
        <img src="https://cdn.example.com/a.jpg" alt="A cat"></article></main>`;
    byId('post').getBoundingClientRect = () => new DOMRect(8.4, 20.6, 600.2, 240);
    const summary = extractElementSummary(byId('post'), undefined, byId('raw'))!;
    expect(summary).toMatchObject({
      tag: 'article',
      role: 'article',
      accessibleName: 'Post by Ada',
      textPreview: 'Hello world',
      editable: false,
      sensitive: false,
      rect: { x: 8, y: 21, width: 600, height: 240 },
      canExpandParent: true,
      canShrinkChild: true,
    });
    expect(summary.media).toEqual([expect.objectContaining({ kind: 'image', alt: 'A cat', cleanUrl: 'https://cdn.example.com/a.jpg', signed: false })]);
    expect(extractElementSummary(byId('raw'), undefined, byId('raw'))).toMatchObject({ tag: 'b', canShrinkChild: false });
  });

  it('leaves out scripts, styles, frames and hidden parts', () => {
    document.body.innerHTML = `
      <div id="card">Shown <script>var leaked = 1;</script><style>.leaked{}</style><noscript>leaked</noscript><template>leaked</template>
        <span hidden>leaked</span><span aria-hidden="true">leaked</span><span style="display:none">leaked</span><span style="visibility:hidden">leaked</span>
        <iframe srcdoc="leaked" title="leaked frame"></iframe><input type="hidden" value="leaked"> text</div>`;
    const summary = extractElementSummary(byId('card'))!;
    expect(summary.textPreview).toBe('Shown text');
  });

  it('redacts every sensitive field and reads no other field’s value', () => {
    document.body.innerHTML = `
      <form id="form">Sign in <input type="password" value="${SECRET}"><input name="otp" value="${SECRET}">
        <div contenteditable aria-label="Card number">${SECRET}</div><div role="textbox" aria-label="API token">${SECRET}</div>
        <input name="email" value="ada@example.com"><textarea name="note">${SECRET}</textarea> done</form>`;
    const summary = extractElementSummary(byId('form'))!;
    expect(summary.textPreview).toBe(`Sign in ${REDACTED} ${REDACTED} ${REDACTED} ${REDACTED} done`);
    expect(JSON.stringify(summary)).not.toContain(SECRET);
    expect(JSON.stringify(summary)).not.toContain('ada@example.com');
  });

  it('shows a sensitive element only as redacted, with no media', () => {
    document.body.innerHTML = `<div id="otp" contenteditable aria-label="One-time code">${SECRET}<img src="https://cdn.example.com/qr.png"></div>
      <label for="pw">Password</label><input id="pw" type="password" value="${SECRET}">`;
    for (const id of ['otp', 'pw']) {
      const summary = extractElementSummary(byId(id))!;
      expect(summary).toMatchObject({ sensitive: true, editable: false, textPreview: REDACTED, media: [] });
      expect(JSON.stringify(summary)).not.toContain(SECRET);
    }
    expect(extractElementSummary(byId('pw'))!.accessibleName).toBe('Password');
    expect(extractElementSummary(byId('otp').querySelector('img')!)).toMatchObject({ sensitive: true, media: [] });
  });

  it('redacts a secret shown in a plain element, not only in a field', () => {
    document.body.innerHTML = `<div id="card">Your code: <span id="otp">${SECRET}</span> <code data-x id="revealedPassword">${SECRET}</code> expires soon</div>`;
    const summary = extractElementSummary(byId('card'))!;
    expect(summary.textPreview).toBe(`Your code: ${REDACTED} ${REDACTED} expires soon`);
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });

  it('redacts whatever sits inside a plain element named as a secret', () => {
    for (const id of ['otp-code', 'revealedPassword']) {
      document.body.innerHTML = `<div id="${id}"><b id="b">${SECRET}</b><span id="s"><i id="deep">${SECRET}</i></span>
        <img id="img" src="https://cdn.example.com/qr.png" alt="${SECRET}"><input id="field" value="${SECRET}"><div id="host"></div></div>
        <p id="beside">Shown <img src="https://cdn.example.com/ok.png"></p>`;
      const root = byId('host').attachShadow({ mode: 'open' });
      root.innerHTML = `<em id="shadowed">${SECRET}</em>`;
      const inside = [...['b', 's', 'deep', 'img', 'field'].map(byId), root.getElementById('shadowed')!];
      for (const el of inside) {
        const summary = extractElementSummary(el, undefined, el)!;
        expect(summary).toMatchObject({ sensitive: true, editable: false, textPreview: REDACTED, accessibleName: '', media: [] });
        expect(JSON.stringify(summary)).not.toContain(SECRET);
      }
      expect(extractElementSummary(byId(id))).toMatchObject({ sensitive: true, textPreview: REDACTED, media: [] });
      expect(extractElementSummary(byId('beside'))).toMatchObject({ sensitive: false, textPreview: 'Shown', media: [expect.objectContaining({ cleanUrl: 'https://cdn.example.com/ok.png' })] });
    }
  });

  it('does not build a label from text inside an element named as a secret', () => {
    document.body.innerHTML = `<div id="otp-code"><b id="code">${SECRET}</b></div><div id="named" aria-labelledby="code">content</div>`;
    expect(extractElementSummary(byId('named'))!.accessibleName).toBe('');
  });

  it('builds the label from visible, non-secret text only', () => {
    document.body.innerHTML = `
      <span id="l1">Billing <span hidden>${SECRET}</span><span style="display:none">${SECRET}</span>
        <span contenteditable aria-label="Card number">${SECRET}</span><input value="${SECRET}">address</span>
      <div id="named" aria-labelledby="l1 l2 l3">content</div>
      <span id="l2" hidden>${SECRET}</span><span id="l3" contenteditable aria-label="PIN">${SECRET}</span>
      <label>Notes <span id="otp">${SECRET}</span><textarea id="notes">typed</textarea><input type="password" value="${SECRET}"></label>`;
    expect(extractElementSummary(byId('named'))!.accessibleName).toBe('Billing address');
    const notes = extractElementSummary(byId('notes'))!;
    expect(notes.accessibleName).toBe('Notes');
    expect(JSON.stringify([extractElementSummary(byId('named')), notes])).not.toContain(SECRET);
  });

  it('gives the value of an editable field the person pointed at', () => {
    document.body.innerHTML = '<input id="title" value="My draft" placeholder="Title"><div id="edit" contenteditable="true">Rich <b>draft</b></div><input id="ro" value="fixed" readonly>';
    expect(extractElementSummary(byId('title'))).toMatchObject({ tag: 'input', role: 'textbox', accessibleName: 'Title', textPreview: 'My draft', editable: true });
    expect(extractElementSummary(byId('edit'))).toMatchObject({ role: 'textbox', textPreview: 'Rich draft', editable: true });
    expect(extractElementSummary(byId('ro'))).toMatchObject({ textPreview: '', editable: false });
  });

  it('reads nothing from a hidden element', () => {
    document.body.innerHTML = '<div hidden><p id="inside">leaked</p></div>';
    expect(extractElementSummary(byId('inside'))!.textPreview).toBe('');
  });

  it('reads open shadow roots and clips long text', () => {
    document.body.innerHTML = '<div id="host">light</div><p id="long"></p>';
    byId('host').attachShadow({ mode: 'open' }).innerHTML = '<span>shadow text</span><input type="password" value="x">';
    expect(extractElementSummary(byId('host'))!.textPreview).toBe(`light shadow text ${REDACTED}`);
    byId('long').textContent = 'word '.repeat(2000);
    const clipped = extractElementSummary(byId('long'), 100)!.textPreview;
    expect(clipped).toHaveLength(100);
    expect(clipped.endsWith('…')).toBe(true);
    expect(extractElementSummary(byId('long'))!.textPreview.length).toBeLessThanOrEqual(4000);
  });

  it('refuses an element of another document or one that left the page', () => {
    document.body.innerHTML = '<iframe id="frame"></iframe><p id="gone">text</p>';
    const inner = (byId('frame') as HTMLIFrameElement).contentDocument!;
    inner.body.innerHTML = '<p id="in-frame">framed</p>';
    expect(extractElementSummary(inner.getElementById('in-frame')!)).toBeNull();
    const gone = byId('gone');
    gone.remove();
    expect(extractElementSummary(gone)).toBeNull();
  });
});
