import { CdpAdapter, DISPATCH_GRACE_MS, FOCUS_MAY_BE_IN_FRAME, MAX_MEASURED, MAX_REDACTIONS } from '@/browser/adapters/cdp/cdp-adapter';
import { CDP_METHODS, CdpClient, type DebuggerApi } from '@/browser/adapters/cdp/cdp-client';
import type { AXNode, DomNode } from '@/browser/adapters/cdp/cdp-outline';
import type { ImageCodec, Rect } from '@/browser/adapters/cdp/screenshot';
import type { DriverErrorCode } from '@/browser/adapters/page-driver';
import { ORIGIN } from './fixtures';

const ADS = 'https://ads.example.test';
const SECRET = 'hunter2-e2e-secret';
const CARD = '4111 1111 1111 1111';
const CODE = '492817';

const text = (backendNodeId: number, nodeValue: string): DomNode => ({ nodeId: backendNodeId, backendNodeId, nodeType: 3, nodeName: '#text', nodeValue });

const el = (backendNodeId: number, nodeName: string, attributes: string[] = [], extra: Partial<DomNode> = {}): DomNode => ({ nodeId: backendNodeId, backendNodeId, nodeType: 1, nodeName, attributes, ...extra });
const ax = (nodeId: string, role: string, name: string, backend?: number, extra: Partial<AXNode> = {}): AXNode => ({
  nodeId,
  ignored: false,
  role: { type: 'role', value: role },
  name: { type: 'computedString', value: name },
  ...(backend !== undefined ? { backendDOMNodeId: backend } : {}),
  ...extra,
});

/** One more `<iframe>` on the page. Frame `Xn` is owned by node 200+n; its document, root element and body are 300+n, 400+n and 500+n. */
interface ExtraFrame {
  url: string;
  /** The frame it sits in: the main one (`F1`, the default), the coupons frame (`F2`) or an earlier extra frame (`X0`, ...). */
  within?: string;
  /** Attributes of the owner element. */
  attrs?: string[];
  /** The owner element (an `<iframe>` by default). */
  tag?: string;
  /** Chrome returns no document for it (as for an out-of-process frame, which the frame tree does not list either). */
  noDocument?: boolean;
  /** `Page.getFrameTree` does not list it. */
  unlisted?: boolean;
  /**
   * The security origin Chrome reports for it; null leaves the field out. By default it is worked
   * out as Chrome does: an http(s) URL's origin, otherwise the parent's (opaque when the owner
   * sandboxes it without allow-same-origin).
   */
  securityOrigin?: string | null;
}

interface PageOptions {
  /** Frames besides the coupons frame and the ad. */
  extra?: ExtraFrame[];
  /** A web component with a password field in a closed shadow root, and a password field in the same-site frame. */
  secrets?: boolean;
  /** The same-site frame runs out of process: Chrome returns no document for it. */
  innerOutOfProcess?: boolean;
  /** A plain text field (node 23) in the same-site frame. */
  innerField?: boolean;
  /** Extra password fields in the main document. */
  passwords?: number;
  /**
   * Fields built from divs: a content-editable card number named by a `<label for>` (node 31, its
   * text in a focusable span, node 32), a `role="textbox"` one-time code (node 33) and an ordinary
   * message editor (node 28).
   */
  widgets?: boolean;
  /**
   * Where the cross-site ad (node 9) sits: an `<iframe>` in the page (the default), an `<iframe>`
   * inside a closed shadow root, an `<object>` or `<embed>`, or `'none'` for a page without one.
   */
  ad?: 'iframe' | 'shadow' | 'object' | 'embed' | 'none';
}

/**
 * A small page as Chrome would describe it: the E2E shop with a same-origin frame and a cross-site
 * ad. Like real Chrome, the ad runs out of process: `Page.getFrameTree` leaves it out, its tree
 * cannot be read here, and `DOM.getDocument` shows only its owner element, with a frame id and no
 * content document.
 */
function page(options: PageOptions = {}) {
  /** What the message editor (node 28) holds, as text nodes below it. */
  const editor = { text: '' };
  const frames = { main: `${ORIGIN}/cart`, inner: `${ORIGIN}/frame`, ads: `${ADS}/banner` };
  const extra = (options.extra ?? []).map((frame, n) => ({ ...frame, id: `X${n}`, n, within: frame.within ?? 'F1' }));
  /** The owner elements of the extra frames that sit in `frame`, each with the document Chrome returns for it. */
  const extraOwners = (frame: string): DomNode[] =>
    extra
      .filter((x) => x.within === frame)
      .map((x) =>
        el(200 + x.n, x.tag ?? 'IFRAME', x.attrs ?? [], {
          frameId: x.id,
          ...(x.noDocument
            ? {}
            : {
                contentDocument: {
                  nodeId: 300 + x.n,
                  backendNodeId: 300 + x.n,
                  nodeType: 9,
                  nodeName: '#document',
                  // Like every document's root element, it carries the id of the frame it is in.
                  children: [el(400 + x.n, 'HTML', [], { frameId: x.id, children: [el(500 + x.n, 'BODY', ['contenteditable', 'true'], { children: extraOwners(x.id) })] })],
                },
              }),
        }),
      );
  /** The listed frames inside `frame`, as `Page.getFrameTree` nests them. */
  const extraTree = (frame: string, parentOrigin: string): Array<{ frame: { id: string; url: string; securityOrigin?: string }; childFrames: unknown[] }> =>
    extra
      .filter((x) => x.within === frame && !x.unlisted)
      .map((x) => {
        const sandbox = (x.attrs ?? []).indexOf('sandbox');
        const opaque = sandbox >= 0 && sandbox % 2 === 0 && !(x.attrs?.[sandbox + 1] ?? '').toLowerCase().split(/\s+/).includes('allow-same-origin');
        const own = /^https?:/.test(x.url) ? new URL(x.url).origin : parentOrigin;
        const origin = x.securityOrigin !== undefined ? x.securityOrigin : opaque ? 'null' : own;
        return { frame: { id: x.id, url: x.url, ...(origin === null ? {} : { securityOrigin: origin }) }, childFrames: extraTree(x.id, origin ?? 'null') };
      });
  /** The accessibility tree of an extra frame: its document and its editable body. */
  const extraAx = (frameId: string): { root: number; nodes: AXNode[] } | undefined => {
    const x = extra.find((frame) => frame.id === frameId && !frame.unlisted);
    if (!x) return undefined;
    return { root: 300 + x.n, nodes: [ax(`x${x.n}`, 'RootWebArea', '', 300 + x.n, { childIds: [`b${x.n}`] }), ax(`b${x.n}`, 'generic', 'Draft', 500 + x.n, { parentId: `x${x.n}` })] };
  };
  const innerChildren = [el(21, 'BUTTON'), ...(options.secrets ? [el(22, 'INPUT', ['type', 'password', 'name', 'pin'])] : []), ...(options.innerField ? [el(23, 'INPUT', ['type', 'text', 'name', 'coupon'])] : []), ...extraOwners('F2')];
  const extraPasswords = Array.from({ length: options.passwords ?? 0 }, (_, i) => el(1000 + i, 'INPUT', ['type', 'password']));
  const adPlacement = options.ad ?? 'iframe';
  const adFrame = () => el(9, 'IFRAME', ['title', 'Ad'], { frameId: 'F3' });
  const ad = (): DomNode[] => {
    switch (adPlacement) {
      case 'iframe':
        return [adFrame()];
      case 'shadow':
        return [el(15, 'AD-SLOT', [], { shadowRoots: [{ nodeId: 16, backendNodeId: 16, nodeType: 11, nodeName: '#document-fragment', children: [adFrame()] }] })];
      case 'object':
        return [el(9, 'OBJECT', ['data', `${ADS}/banner`], { frameId: 'F3' })];
      case 'embed':
        // A plugin or a page Chrome has not given a frame yet: no frame id either.
        return [el(9, 'EMBED', ['src', `${ADS}/banner`])];
      case 'none':
        return [];
    }
  };
  const dom = (): DomNode => ({
    nodeId: 1,
    backendNodeId: 1,
    nodeType: 9,
    nodeName: '#document',
    children: [
      // Chrome sets the frame id on a document's root element too, not only on frame owners.
      el(2, 'HTML', [], {
        frameId: 'F1',
        children: [
          el(3, 'BODY', [], {
            children: [
              el(4, 'H1'),
              el(5, 'INPUT', ['type', 'email', 'name', 'email', 'id', 'email']),
              el(6, 'INPUT', ['type', 'password', 'name', 'password']),
              el(7, 'BUTTON', ['id', 'next']),
              el(10, 'LABEL', ['for', 'email'], { children: [el(11, 'SPAN')] }),
              el(8, 'IFRAME', ['title', 'Coupons'], {
                frameId: 'F2',
                ...(options.innerOutOfProcess ? {} : { contentDocument: { nodeId: 20, backendNodeId: 20, nodeType: 9, nodeName: '#document', children: innerChildren } }),
              }),
              ...ad(),
              ...extraOwners('F1'),
              ...(options.secrets ? [el(12, 'SECRET-BOX', [], { shadowRoots: [{ nodeId: 13, backendNodeId: 13, nodeType: 11, nodeName: '#document-fragment', children: [el(14, 'INPUT', ['type', 'password'])] }] })] : []),
              ...extraPasswords,
              ...(options.widgets
                ? [
                    el(30, 'LABEL', ['for', 'card'], { children: [text(34, 'Card number')] }),
                    el(31, 'DIV', ['id', 'card', 'contenteditable', 'true'], { children: [el(32, 'SPAN', ['tabindex', '0'], { children: [text(35, CARD)] })] }),
                    el(33, 'DIV', ['role', 'textbox', 'aria-label', 'One-time code']),
                    el(28, 'DIV', ['role', 'textbox', 'contenteditable', 'true', 'aria-label', 'Message'], { children: editor.text ? [el(29, 'P', [], { children: [text(36, editor.text)] })] : [] }),
                  ]
                : []),
            ],
          }),
        ],
      }),
    ],
  });
  const main: AXNode[] = [
    ax('1', 'RootWebArea', 'E2E Shop', 1, { childIds: ['2', '3', '4', '5', '6', '7', '8', ...(options.secrets ? ['14'] : []), ...(options.widgets ? ['31', '33', '36'] : [])] }),
    ax('2', 'heading', 'Cart', 4, { properties: [{ name: 'level', value: { type: 'integer', value: 1 } }], parentId: '1' }),
    ax('3', 'textbox', 'Email', 5, { value: { type: 'string', value: 'a@b.test' }, parentId: '1' }),
    ax('4', 'textbox', 'Password', 6, { value: { type: 'string', value: SECRET }, parentId: '1' }),
    ax('5', 'button', 'Next', 7, { parentId: '1' }),
    ax('6', 'Iframe', 'Coupons', 8, { parentId: '1' }),
    ...(adPlacement === 'none' ? [] : [ax('7', adPlacement === 'iframe' || adPlacement === 'shadow' ? 'Iframe' : 'Embed', 'Ad', 9, { parentId: '1' })]),
    { nodeId: '8', ignored: true, parentId: '1', childIds: ['9'] },
    ax('9', 'StaticText', 'Free shipping', undefined, { parentId: '8' }),
    ...(options.secrets ? [ax('14', 'textbox', 'Secret', 14, { parentId: '1' })] : []),
    ...(options.widgets
      ? [
          // Chrome gives the bare editable div no interactive role and lists its text below it.
          ax('31', 'generic', '', 31, { parentId: '1', childIds: ['32'] }),
          ax('32', 'generic', '', 32, { parentId: '31', childIds: ['35'] }),
          ax('35', 'StaticText', CARD, undefined, { parentId: '32' }),
          ax('33', 'textbox', 'One-time code', 33, { value: { type: 'string', value: CODE }, parentId: '1' }),
          ax('36', 'textbox', 'Message', 28, { value: { type: 'string', value: 'hello' }, parentId: '1' }),
        ]
      : []),
  ];
  const inner: AXNode[] = [
    ax('100', 'RootWebArea', 'Coupons', 20, { childIds: ['101', ...(options.secrets ? ['102'] : []), ...(options.innerField ? ['103'] : [])] }),
    ax('101', 'button', 'Apply coupon', 21, { parentId: '100' }),
    ...(options.secrets ? [ax('102', 'textbox', 'PIN', 22, { parentId: '100' })] : []),
    ...(options.innerField ? [ax('103', 'textbox', 'Coupon code', 23, { parentId: '100' })] : []),
  ];
  return { frames, dom, main, inner, editor, extraTree, extraAx };
}

/**
 * Where focus is: a backend node id, `'document'` (the main page itself), `'elsewhere'` (inside the
 * out-of-process ad, which no tree read here shows) or `'none'` (a background tab: Chrome marks
 * nothing focused). The last two look the same from this session, as in real Chrome.
 */
type Focus = number | 'document' | 'elsewhere' | 'none';

interface SetupOptions extends PageOptions {
  refuse?: () => DriverErrorCode | null;
  hit?: (target: number) => number;
  attachError?: string;
  size?: (scale: number, quality: number) => number;
  focus?: Focus;
  /** Where focus ends up after `DOM.focus` on a node (a page's focus handler can move it). */
  focusMovesTo?: (backend: number) => number;
  /** The platform behaviour of arrow keys on a closed dropdown (macOS: they open it). */
  arrowsOpenDropdown?: boolean;
  /** Fails (throws Chrome's error text) for a method, optionally only for some params. */
  failOn?: (method: string, params: Record<string, unknown>) => string | null;
  /** Called on every command sent to Chrome, before it is answered. */
  onSend?: (method: string) => void;
  /** The visual viewport each `Page.getLayoutMetrics` call reports (the call count starts at 1). */
  viewport?: (call: number) => { pageX: number; pageY: number; scale?: number; zoom?: number; clientWidth?: number; clientHeight?: number };
  /** The same viewport in device pixels, when Chrome reports it. */
  device?: { clientWidth: number; clientHeight: number };
  /** The quads of a node, instead of the default (one row per node id). */
  quads?: (backend: number) => number[][] | undefined;
  /** The size of the image Chrome captured (1600 x 1200 by default). */
  image?: { width: number; height: number };
}

function setup(options: SetupOptions = {}) {
  const p = page(options);
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let lastQuads = 0;
  let metricsCalls = 0;
  let focus: Focus = options.focus ?? 'document';
  let afterCapture: (() => void) | null = null;
  const quad = (n: number) => [10, n * 20, 110, n * 20, 110, n * 20 + 10, 10, n * 20 + 10];
  const withFocus = (nodes: AXNode[], frameRoot: number) =>
    nodes.map((node) => {
      const focused = node.backendDOMNodeId !== undefined && (node.backendDOMNodeId === focus || (focus === 'document' && node.backendDOMNodeId === frameRoot && frameRoot === 1));
      return focused ? { ...node, properties: [...(node.properties ?? []), { name: 'focused', value: { type: 'booleanOrUndefined', value: true } }] } : node;
    });
  const reply = (method: string, params: Record<string, unknown> = {}): unknown => {
    const failure = options.failOn?.(method, params);
    if (failure) throw new Error(failure);
    switch (method) {
      case 'Page.getFrameTree':
        return {
          frameTree: {
            frame: { id: 'F1', url: p.frames.main, securityOrigin: new URL(p.frames.main).origin },
            // The out-of-process ad frame is never listed here.
            childFrames: [
              { frame: { id: 'F2', url: p.frames.inner, securityOrigin: new URL(p.frames.inner).origin }, childFrames: p.extraTree('F2', new URL(p.frames.inner).origin) },
              ...p.extraTree('F1', new URL(p.frames.main).origin),
            ],
          },
        };
      case 'DOM.getDocument':
        return { root: p.dom() };
      case 'Accessibility.getFullAXTree':
        if (params.frameId === 'F2') return { nodes: withFocus(p.inner, 20) };
        if (params.frameId !== undefined) {
          const frame = p.extraAx(params.frameId as string);
          if (!frame) throw new Error('Frame with the given id was not found.');
          return { nodes: withFocus(frame.nodes, frame.root) };
        }
        return { nodes: withFocus(p.main, 1) };
      case 'Accessibility.getPartialAXTree': {
        const inMain = p.main.find((n) => n.backendDOMNodeId === params.backendNodeId);
        const node = inMain ?? p.inner.find((n) => n.backendDOMNodeId === params.backendNodeId);
        if (!node) throw new Error('No node with given id found');
        // The same `focused` mark as in the full tree.
        return { nodes: withFocus([node], inMain ? 1 : 20) };
      }
      case 'DOM.describeNode': {
        const find = (node: DomNode): DomNode | undefined => {
          if (node.backendNodeId === params.backendNodeId) return node;
          for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? []), ...(node.contentDocument ? [node.contentDocument] : [])]) {
            const hit = find(child);
            if (hit) return hit;
          }
          return undefined;
        };
        const node = find(p.dom());
        if (!node) throw new Error('No node with given id found');
        // Chrome returns the subtree only when asked for it.
        return { node: { ...node, children: params.depth === -1 ? node.children : undefined, contentDocument: undefined } };
      }
      case 'Input.insertText': {
        // The text replaces what the focused field holds (everything was selected first).
        const field = p.main.find((n) => n.backendDOMNodeId === focus);
        if (focus === 28) p.editor.text = params.text as string;
        else if (field) field.value = { type: 'string', value: params.text };
        return {};
      }
      case 'DOM.focus': {
        const backend = params.backendNodeId as number;
        focus = options.focusMovesTo ? options.focusMovesTo(backend) : backend;
        return {};
      }
      case 'DOM.getContentQuads':
        lastQuads = params.backendNodeId as number;
        return { quads: options.quads?.(lastQuads) ?? [quad(lastQuads)] };
      case 'DOM.getNodeForLocation':
        return { backendNodeId: options.hit ? options.hit(lastQuads) : lastQuads };
      case 'Page.getLayoutMetrics': {
        metricsCalls += 1;
        const scroll = options.viewport?.(metricsCalls) ?? { pageX: 0, pageY: 0 };
        return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600, pageX: scroll.pageX, pageY: scroll.pageY }, cssVisualViewport: { clientWidth: 800, clientHeight: 600, ...scroll }, ...(options.device ? { visualViewport: options.device } : {}) };
      }
      case 'Page.captureScreenshot': {
        const run = afterCapture;
        afterCapture = null;
        run?.();
        return { data: 'iVBORw0KGgo=' };
      }
      default:
        return {};
    }
  };
  const debuggerApi: DebuggerApi = {
    attach: vi.fn(async () => {
      if (options.attachError) throw new Error(options.attachError);
    }),
    detach: vi.fn(async () => undefined),
    sendCommand: vi.fn(async (_target, method, params) => {
      sent.push({ method, params });
      options.onSend?.(method);
      return reply(method, params);
    }),
    onDetach: { addListener: () => undefined },
  };
  const encoded: Array<{ scale: number; quality: number; redact: Rect[] }> = [];
  const codec: ImageCodec = {
    decode: async () => options.image ?? { width: 1600, height: 1200 },
    encode: async (_image, step) => {
      encoded.push(step);
      return new Uint8Array(options.size ? options.size(step.scale, step.quality) : 1000);
    },
  };
  let now = 1_000;
  const client = new CdpClient({ debugger: debuggerApi, check: async () => options.refuse?.() ?? null });
  const adapter = new CdpAdapter({ client, codec, now: () => now, arrowsOpenDropdown: options.arrowsOpenDropdown ?? false });
  const methods = () => sent.map((s) => s.method);
  const inputs = () => sent.filter((s) => s.method.startsWith('Input.'));
  return {
    adapter,
    sent,
    methods,
    inputs,
    encoded,
    debuggerApi,
    page: p,
    frames: p.frames,
    setNow: (value: number) => (now = value),
    setFocus: (value: Focus) => (focus = value),
    afterCapture: (run: () => void) => (afterCapture = run),
  };
}

const origins = [ORIGIN];

/** `mode`: a contract 2 mode snapshot, where landmarks get a ref of their own; none is the contract 1 outline. */
async function snapshot(t: ReturnType<typeof setup>, generation = 1, mode?: 'interactive' | 'full') {
  const response = await t.adapter.run(1, { op: 'snapshot', origins, generation, maxChars: 20_000, ...(mode ? { mode } : {}) });
  if (!response.ok || response.op !== 'snapshot') throw new Error(`snapshot failed: ${JSON.stringify(response)}`);
  return response;
}

describe('CdpAdapter: snapshot', () => {
  it('writes the accessibility tree in the Standard outline format, redacting sensitive values', async () => {
    const t = setup();
    const result = await snapshot(t);
    expect(result).toMatchObject({ url: `${ORIGIN}/cart`, title: 'E2E Shop' });
    expect(result.text.split('\n')).toEqual([
      'heading "Cart" level=1',
      '[e1] textbox "Email" value="a@b.test"',
      '[e2] textbox "Password" type=password value=[redacted]',
      '[e3] button "Next"',
      'frame "Coupons"',
      '  [e4] button "Apply coupon"',
      'text "Free shipping"',
    ]);
    expect(result.text).not.toContain(SECRET);
    // The cross-site ad frame is neither read nor listed.
    expect(result.text).not.toContain('"Ad"');
    expect(t.sent.filter((s) => s.method === 'Accessibility.getFullAXTree').map((s) => s.params?.frameId)).toEqual([undefined, 'F2']);
  });

  it('does not print the value of a field the DOM read does not know (added between the two reads)', async () => {
    const t = setup();
    const root = t.page.main[0];
    root?.childIds?.push('50');
    t.page.main.push(ax('50', 'textbox', 'Code', 500, { value: { type: 'string', value: '492817' }, parentId: '1' }));
    const result = await snapshot(t);
    expect(result.text).toContain('textbox "Code" value=[redacted]');
    expect(result.text).not.toContain('492817');
  });

  it('redacts a card number or one-time code typed into a field built from divs', async () => {
    const t = setup({ widgets: true });
    const result = await snapshot(t);
    expect(result.text.split('\n').slice(-3)).toEqual(['[e5] textbox "" value=[redacted]', '[e6] textbox "One-time code" value=[redacted]', '[e7] textbox "Message" value="hello"']);
    expect(result.text).not.toContain(CARD);
    expect(result.text).not.toContain(CODE);
  });

  it('refuses a page outside the grant', async () => {
    const t = setup();
    await expect(t.adapter.run(1, { op: 'snapshot', origins: ['https://other.example.test'], generation: 1, maxChars: 20_000 })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(t.methods()).not.toContain('Accessibility.getFullAXTree');
  });

  it('keeps refs stable within a generation and starts over on the next', async () => {
    const t = setup();
    await snapshot(t);
    const again = await snapshot(t);
    expect(again.text).toContain('[e3] button "Next"');
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 2, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'stale_ref' });
  });

  it('only sends whitelisted methods', async () => {
    const t = setup();
    await snapshot(t);
    await t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' });
    await t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'x', submit: false });
    await t.adapter.run(1, { op: 'press', origins, key: 'Tab' });
    await t.adapter.run(1, { op: 'screenshot', origins });
    for (const method of t.methods()) expect(CDP_METHODS).toContain(method);
  });

  it('stops between steps once the command is cancelled', async () => {
    const t = setup();
    const controller = new AbortController();
    t.debuggerApi.sendCommand = vi.fn(async (_target, method) => {
      t.sent.push({ method });
      if (method === 'Page.getFrameTree') controller.abort();
      return { frameTree: { frame: { id: 'F1', url: t.frames.main } } };
    });
    const response = await t.adapter.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 1000 }, controller.signal);
    expect(response.ok).toBe(false);
    expect(t.methods()).toEqual(['Page.getFrameTree']);
  });

  it('gives up on a command Chrome has not answered once the command is cancelled', async () => {
    const t = setup();
    const controller = new AbortController();
    t.debuggerApi.sendCommand = vi.fn(() => {
      queueMicrotask(() => controller.abort());
      return new Promise<unknown>(() => undefined);
    });
    await expect(t.adapter.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 1000 }, controller.signal)).resolves.toMatchObject({ ok: false });
  });
});

describe('CdpAdapter: click, type and press', () => {
  it('clicks the centre of the element with trusted mouse events', async () => {
    const t = setup();
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: true, op: 'click' });
    const mouse = t.sent.filter((s) => s.method === 'Input.dispatchMouseEvent');
    expect(mouse.map((s) => s.params?.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    expect(mouse[1]?.params).toMatchObject({ x: 60, y: 145, button: 'left', clickCount: 1 });
  });

  it('refuses an element covered by something else, and allows its own label', async () => {
    const covered = setup({ hit: () => 4 });
    await snapshot(covered);
    await expect(covered.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'element_obscured', details: { obscured_by_role: 'overlay' } });
    expect(covered.methods()).not.toContain('Input.dispatchMouseEvent');

    const label = setup({ hit: (target) => (target === 5 ? 11 : target) });
    await snapshot(label);
    await expect(label.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e1' })).resolves.toEqual({ ok: true, op: 'click' });
  });

  it('answers element_not_found for an unknown ref', async () => {
    const t = setup();
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e99' })).resolves.toEqual({ ok: false, code: 'element_not_found' });
  });

  it('refuses an element in a frame that no longer shows a granted origin', async () => {
    const t = setup();
    await snapshot(t);
    t.frames.inner = `${ADS}/swapped`;
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e4' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(t.methods()).not.toContain('Input.dispatchMouseEvent');
  });

  it('never types into a password field', async () => {
    const t = setup();
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e2', text: 'guess', submit: false })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
    expect(t.methods()).not.toContain('Input.insertText');
    expect(t.methods()).not.toContain('DOM.focus');
  });

  it('never types into a card number or one-time code field built from divs, and says so when describing it', async () => {
    const t = setup({ widgets: true });
    await snapshot(t);
    // The card field is named only by a label elsewhere in the document, which the node alone does not show.
    await expect(t.adapter.run(1, { op: 'describe', origins, generation: 1, ref: 'e5' })).resolves.toEqual({ ok: true, op: 'describe', role: 'generic', name: '', sensitive: true, editable: true });
    await expect(t.adapter.run(1, { op: 'describe', origins, generation: 1, ref: 'e6' })).resolves.toEqual({ ok: true, op: 'describe', role: 'textbox', name: 'One-time code', sensitive: true, editable: false });
    await expect(t.adapter.run(1, { op: 'describe', origins, generation: 1, ref: 'e7' })).resolves.toEqual({ ok: true, op: 'describe', role: 'textbox', name: 'Message', sensitive: false, editable: true });
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e5', text: 'guess', submit: false })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e6', text: 'guess', submit: false })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
    expect(t.inputs()).toEqual([]);
    expect(t.methods()).not.toContain('DOM.focus');
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e7', text: 'hi', submit: false })).resolves.toEqual({ ok: true, op: 'type', value: 'hi', submitted: false });
  });

  it('sends no key while focus is on, or inside, a secret field built from divs', async () => {
    for (const focus of [31, 32, 33]) {
      const t = setup({ widgets: true, focus });
      await expect(t.adapter.run(1, { op: 'press', origins, key: 'Backspace' })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
      expect(t.inputs()).toEqual([]);
    }
    const editor = setup({ widgets: true, focus: 28 });
    await expect(editor.adapter.run(1, { op: 'press', origins, key: 'Backspace' })).resolves.toEqual({ ok: true, op: 'press' });
  });

  it('treats an element the document no longer lists as a secret field', async () => {
    const t = setup({ widgets: true });
    await snapshot(t);
    const dom = t.page.dom;
    let reads = 0;
    // Each step reads the node on its own first, then the document: the page removes the field in between.
    t.page.dom = () => {
      const root = dom();
      reads += 1;
      const body = root.children?.[0]?.children?.[0];
      if (reads % 2 === 0 && body) body.children = body.children?.filter((node) => node.backendNodeId !== 28);
      return root;
    };
    await expect(t.adapter.run(1, { op: 'describe', origins, generation: 1, ref: 'e7' })).resolves.toMatchObject({ ok: true, sensitive: true, editable: false });
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e7', text: 'hi', submit: false })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
    expect(t.inputs()).toEqual([]);
  });

  it('replaces the text of a field and submits with Enter when asked', async () => {
    const t = setup();
    await snapshot(t);
    // The field sits in no form and kept its text: Enter sent nothing.
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'me@example.test', submit: true })).resolves.toEqual({ ok: true, op: 'type', value: 'me@example.test', submitted: false });
    const input = t.sent.filter((s) => s.method.startsWith('Input.') || s.method === 'DOM.focus');
    expect(input.map((s) => `${s.method}:${String(s.params?.type ?? s.params?.text ?? '')}`)).toEqual([
      'DOM.focus:',
      'Input.dispatchKeyEvent:rawKeyDown',
      'Input.dispatchKeyEvent:keyUp',
      'Input.insertText:me@example.test',
      'Input.dispatchKeyEvent:keyDown',
      'Input.dispatchKeyEvent:keyUp',
    ]);
    expect(input[1]?.params).toMatchObject({ commands: ['selectAll'] });
  });

  it('types nothing when a focus handler moves focus to a password field or another element', async () => {
    const toPassword = setup({ focusMovesTo: () => 6 });
    await snapshot(toPassword);
    await expect(toPassword.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'me@example.test', submit: false })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
    expect(toPassword.inputs()).toEqual([]);

    const toButton = setup({ focusMovesTo: () => 7 });
    await snapshot(toButton);
    await expect(toButton.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'me@example.test', submit: false })).resolves.toEqual({ ok: false, code: 'element_not_interactable' });
    expect(toButton.inputs()).toEqual([]);
  });

  it('describes an element from the accessibility tree and the DOM', async () => {
    const t = setup();
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'describe', origins, generation: 1, ref: 'e2' })).resolves.toEqual({ ok: true, op: 'describe', role: 'textbox', name: 'Password', sensitive: true, editable: true });
  });

  it('presses a key on a granted page only', async () => {
    const t = setup();
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'Tab' })).resolves.toEqual({ ok: true, op: 'press' });
    await expect(t.adapter.run(1, { op: 'press', origins: ['https://other.example.test'], key: 'Tab' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
  });

  it('presses keys in the main frame and in a granted same-process frame', async () => {
    const t = setup({ focus: 5 });
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'Backspace' })).resolves.toEqual({ ok: true, op: 'press' });
    t.setFocus(21);
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'Tab' })).resolves.toEqual({ ok: true, op: 'press' });
    expect(t.sent.filter((s) => s.method === 'Accessibility.getFullAXTree').map((s) => s.params?.frameId)).toEqual([undefined, undefined, 'F2']);
  });

  it('sends no key when focus is in a frame it cannot read or that is not granted', async () => {
    // Focus inside a cross-site (out-of-process) frame: no tree this session reads shows it, and
    // the frame tree does not list it; only its owner in the DOM gives it away.
    const oopif = setup({ focus: 'elsewhere' });
    await expect(oopif.adapter.run(1, { op: 'press', origins, key: 'Backspace' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    expect(oopif.inputs()).toEqual([]);

    // Focus in a same-process frame that now shows a site outside the grant.
    const swapped = setup({ focus: 21 });
    swapped.frames.inner = `${ADS}/swapped`;
    await expect(swapped.adapter.run(1, { op: 'press', origins, key: 'ArrowDown' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(swapped.inputs()).toEqual([]);

    // Focus reported on the frame element itself.
    const owner = setup({ focus: 9 });
    await expect(owner.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    expect(owner.inputs()).toEqual([]);
  });

  it('sends keys to the main document of a background tab when no tree shows focus and every frame on the page is read', async () => {
    const t = setup({ focus: 'none', ad: 'none' });
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'PageDown' })).resolves.toEqual({ ok: true, op: 'press' });
    expect(t.inputs().map((s) => s.params?.type)).toEqual(['rawKeyDown', 'keyUp']);
    expect(t.sent.filter((s) => s.method === 'Accessibility.getFullAXTree').map((s) => s.params?.frameId)).toEqual([undefined, 'F2']);
    // Still only on a granted page.
    await expect(t.adapter.run(1, { op: 'press', origins: ['https://other.example.test'], key: 'PageDown' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
  });

  it.each([
    ['a cross-site iframe', 'iframe'],
    ['a cross-site iframe inside a closed shadow root', 'shadow'],
    ['a cross-site <object>', 'object'],
    ['an <embed>', 'embed'],
  ] as const)('sends no key to a background tab with %s, where focus may be unseen', async (_name, ad) => {
    const t = setup({ focus: 'none', ad });
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    expect(t.inputs()).toEqual([]);
  });

  it('sends no key when no tree shows focus and a same-site frame is out of process, or the cross-site one is granted', async () => {
    const outOfProcess = setup({ focus: 'none', ad: 'none', innerOutOfProcess: true });
    await expect(outOfProcess.adapter.run(1, { op: 'press', origins, key: 'Tab' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    // Granting the ad's site does not make its document readable here.
    const granted = setup({ focus: 'none' });
    await expect(granted.adapter.run(1, { op: 'press', origins: [ORIGIN, ADS], key: 'Tab' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    expect([...outOfProcess.inputs(), ...granted.inputs()]).toEqual([]);
  });

  it.each<[string, ExtraFrame[]]>([
    ['a blank frame', [{ url: 'about:blank' }]],
    ['a srcdoc frame', [{ url: 'about:srcdoc', attrs: ['srcdoc', '<p>Preview</p>'] }]],
    ['a blank frame inside a granted same-site frame', [{ url: 'about:blank', within: 'F2' }]],
    ['a blank frame inside a blank frame', [{ url: 'about:blank' }, { url: 'about:srcdoc', within: 'X0' }]],
    ['a sandboxed blank frame that keeps its origin', [{ url: 'about:blank', attrs: ['sandbox', 'allow-scripts ALLOW-SAME-ORIGIN'] }]],
    ['an editor frame whose src is a script URL or blank', [{ url: 'about:blank', attrs: ['src', 'javascript:void(0)'] }, { url: 'about:blank', attrs: ['src', ' About:Blank '] }, { url: 'about:blank', attrs: ['src', ''] }]],
  ])('sends keys to the main document of a background tab with %s, which takes the origin of the frame it sits in', async (_name, extra) => {
    const t = setup({ focus: 'none', ad: 'none', extra });
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'PageDown' })).resolves.toEqual({ ok: true, op: 'press' });
    expect(t.inputs().map((s) => s.params?.type)).toEqual(['rawKeyDown', 'keyUp']);
    // Each of them was looked at for focus first.
    expect(t.sent.filter((s) => s.method === 'Accessibility.getFullAXTree').map((s) => s.params?.frameId)).toEqual([undefined, 'F2', ...extra.map((_, n) => `X${n}`)]);
  });

  it.each<[string, ExtraFrame[], PageOptions]>([
    ['that runs out of process: neither listed nor returned', [{ url: 'about:blank', noDocument: true, unlisted: true }], {}],
    ['whose document Chrome did not return, though the frame is listed', [{ url: 'about:blank', noDocument: true }], {}],
    ['the frame tree does not list', [{ url: 'about:blank', unlisted: true }], {}],
    ['sandboxed into an origin of its own', [{ url: 'about:srcdoc', attrs: ['sandbox', 'allow-scripts'] }], {}],
    ['sandboxed with no permissions at all', [{ url: 'about:blank', attrs: ['sandbox', ''] }], {}],
    ['inside a frame sandboxed into an origin of its own', [{ url: 'about:blank', attrs: ['sandbox', ''] }, { url: 'about:blank', within: 'X0' }], {}],
    ['inside a frame whose document Chrome did not return', [{ url: 'about:blank', within: 'F2' }], { innerOutOfProcess: true }],
    ['next to a cross-site frame', [{ url: 'about:blank' }], { ad: 'iframe' }],
    ['whose owner names a page it may have loaded before going blank', [{ url: 'about:blank', attrs: ['src', `${ADS}/banner`] }], {}],
    ['whose owner names a page of the granted site', [{ url: 'about:blank', attrs: ['src', '/frame'] }], {}],
    ['held by an <object>', [{ url: 'about:blank', tag: 'OBJECT' }], {}],
  ])('sends no key to a background tab with a blank frame %s', async (_name, extra, options) => {
    const t = setup({ focus: 'none', ad: 'none', extra, ...options });
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    expect(t.inputs()).toEqual([]);
  });

  it.each([
    ['a data: document', 'data:text/html,<p>hi</p>'],
    ['a blob: document', `blob:${ORIGIN}/6b1f3c9e`],
    ['another about: page', 'about:error'],
    ['a blank URL with a query', 'about:blank?next'],
  ])('sends no key to a background tab with a frame holding %s: only about:blank and srcdoc inherit', async (_name, url) => {
    const t = setup({ focus: 'none', ad: 'none', extra: [{ url }] });
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    expect(t.inputs()).toEqual([]);
  });

  it.each<[string, ExtraFrame[]]>([
    ['went to another origin and came back to about:blank, which holds that origin', [{ url: 'about:blank', securityOrigin: ADS }]],
    ['sits in a granted page that is sandboxed into an opaque origin', [{ url: `${ORIGIN}/inner`, securityOrigin: 'null' }, { url: 'about:blank', within: 'X0' }]],
    ['reports the granted origin itself, but sits in a granted page sandboxed into an opaque origin', [{ url: `${ORIGIN}/inner`, securityOrigin: 'null' }, { url: 'about:blank', within: 'X0', securityOrigin: ORIGIN }]],
    ['has no security origin in the frame tree', [{ url: 'about:blank', securityOrigin: null }]],
    ['has an opaque security origin written as Chrome may write it', [{ url: 'about:blank', securityOrigin: '://' }]],
  ])('sends no key to a background tab with a blank frame that %s', async (_name, extra) => {
    const t = setup({ focus: 'none', ad: 'none', extra });
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    expect(t.inputs()).toEqual([]);
  });

  it('sends no key to a background tab with a blank frame below a frame that shows another site, or below one that is not the granted main origin', async () => {
    // The frame the blank one sits in left the grant.
    const swapped = setup({ focus: 'none', ad: 'none', extra: [{ url: 'about:blank', within: 'F2' }] });
    swapped.frames.inner = `${ADS}/swapped`;
    await expect(swapped.adapter.run(1, { op: 'press', origins, key: 'Tab' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    // Granting that site too does not help: only the main page's own origin counts.
    await expect(swapped.adapter.run(1, { op: 'press', origins: [ORIGIN, ADS], key: 'Tab' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    expect(swapped.inputs()).toEqual([]);
  });

  it('still sends no key while focus shows inside a blank frame, and neither reads nor shows that frame', async () => {
    // Focus on the editable body of the blank frame (node 500): the frame has no granted origin of its own.
    const focused = setup({ focus: 500, ad: 'none', extra: [{ url: 'about:blank' }] });
    await expect(focused.adapter.run(1, { op: 'press', origins, key: 'Backspace' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(focused.inputs()).toEqual([]);

    // The snapshot leaves the blank frame out, as before.
    const t = setup({ ad: 'none', extra: [{ url: 'about:blank' }] });
    const result = await snapshot(t);
    expect(result.text).not.toContain('Draft');
    expect(t.sent.filter((s) => s.method === 'Accessibility.getFullAXTree').map((s) => s.params?.frameId)).toEqual([undefined, 'F2']);

    // A screenshot blacks the blank frame (node 200) out whole, next to the password field (node 6).
    await expect(t.adapter.run(1, { op: 'screenshot', origins })).resolves.toMatchObject({ ok: true, op: 'screenshot' });
    const measured = new Set(t.sent.filter((s) => s.method === 'DOM.getContentQuads').map((s) => s.params?.backendNodeId));
    expect([...measured].sort((a, b) => Number(a) - Number(b))).toEqual([6, 200]);
  });

  it('sends no key when a listed frame could not be read', async () => {
    const t = setup({ focus: 'none', ad: 'none', failOn: (method, params) => (method === 'Accessibility.getFullAXTree' && params.frameId === 'F2' ? 'Frame with the given id was not found.' : null) });
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'PageDown' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', message: FOCUS_MAY_BE_IN_FRAME });
    expect(t.inputs()).toEqual([]);
  });

  it('takes input on the tab for its own only while Input commands are sent, not during the reads around them', async () => {
    const during: Array<[string, boolean]> = [];
    const hooks = { adapter: null as CdpAdapter | null, now: 1_000, setNow: null as ((value: number) => unknown) | null };
    const t = setup({
      focus: 5,
      onSend: (method) => {
        // Each focus read takes longer than the grace window after a key (a heavy page); the read
        // of the field after the last key is quick.
        const keysLeft = during.filter(([sent]) => sent.startsWith('Input.')).length < 5;
        if (method === 'Accessibility.getPartialAXTree' && keysLeft) hooks.setNow?.((hooks.now += DISPATCH_GRACE_MS + 1));
        during.push([method, hooks.adapter?.isDispatching(1) ?? false]);
      },
    });
    hooks.adapter = t.adapter;
    hooks.setNow = t.setNow;
    await snapshot(t);
    during.length = 0;
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'ada', submit: true })).resolves.toMatchObject({ ok: true, op: 'type' });
    const input = during.filter(([method]) => method.startsWith('Input.'));
    expect(input.map(([method]) => method)).toEqual(['Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent']);
    expect(input.every(([, dispatching]) => dispatching)).toBe(true);
    // The focus checks before the text and before Enter are the person's time: their input there takes the tab back.
    const lastInput = during.map(([method]) => method.startsWith('Input.')).lastIndexOf(true);
    const reads = during.slice(0, lastInput).filter(([method]) => method === 'DOM.focus' || method === 'Accessibility.getPartialAXTree');
    expect(reads.length).toBeGreaterThan(2);
    // The focus check between the text and Enter is one of them.
    expect(during.slice(during.findIndex(([method]) => method === 'Input.insertText'), lastInput).some(([method]) => method === 'Accessibility.getPartialAXTree')).toBe(true);
    expect(reads.every(([, dispatching]) => !dispatching)).toBe(true);
    // After the last key, the short grace window still covers the page's reaction.
    expect(t.adapter.isDispatching(1)).toBe(true);
    t.setNow(hooks.now + DISPATCH_GRACE_MS + 1);
    expect(t.adapter.isDispatching(1)).toBe(false);
  });

  it('takes the focus it moves into a same-site frame for its own, not for the person stepping into the frame', async () => {
    const during: Array<[string, boolean]> = [];
    const hooks = { adapter: null as CdpAdapter | null };
    const t = setup({ innerField: true, onSend: (method) => during.push([method, hooks.adapter?.isDispatching(1) ?? false]) });
    hooks.adapter = t.adapter;
    const { text } = await snapshot(t);
    const ref = (name: string) => text.split('\n').find((line) => line.includes(`"${name}"`))?.match(/\[(e\d+)\]/)?.[1] ?? '';
    await t.adapter.run(1, { op: 'type', origins, generation: 1, ref: ref('Coupon code'), text: 'SAVE10', submit: false });
    expect(during.filter(([method]) => method === 'DOM.focus')).toEqual([['DOM.focus', true]]);

    // Focus set in the top document moves nothing between frames: the person's input still counts there.
    during.length = 0;
    t.setNow(1_000_000);
    await t.adapter.run(1, { op: 'type', origins, generation: 1, ref: ref('Email'), text: 'ada', submit: false });
    expect(during.filter(([method]) => method === 'DOM.focus')).toEqual([['DOM.focus', false]]);
  });

  it('sends no key to a secret field in a shadow root or in a granted frame', async () => {
    const shadow = setup({ secrets: true, focus: 14 });
    await expect(shadow.adapter.run(1, { op: 'press', origins, key: 'Backspace' })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
    const framed = setup({ secrets: true, focus: 22 });
    await expect(framed.adapter.run(1, { op: 'press', origins, key: 'Tab' })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
    expect([...shadow.inputs(), ...framed.inputs()]).toEqual([]);
  });

  it('counts its own input as not the person’s while it is sent and shortly after', async () => {
    const t = setup();
    await snapshot(t);
    expect(t.adapter.isDispatching(1)).toBe(false);
    await t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' });
    expect(t.adapter.isDispatching(1)).toBe(true);
    t.setNow(1_000 + DISPATCH_GRACE_MS + 1);
    expect(t.adapter.isDispatching(1)).toBe(false);
  });

  it('stops before input when the policy check refuses mid-action (revoked while running)', async () => {
    let refusal: DriverErrorCode | null = null;
    const t = setup({ refuse: () => refusal });
    await snapshot(t);
    let calls = 0;
    const original = t.debuggerApi.sendCommand;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      calls += 1;
      if (method === 'DOM.getContentQuads') refusal = 'grant_revoked';
      return original(target, method, params);
    });
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'grant_revoked' });
    expect(calls).toBeGreaterThan(0);
    expect(t.methods()).not.toContain('Input.dispatchMouseEvent');
    expect(t.debuggerApi.detach).toHaveBeenCalledWith({ tabId: 1 });
  });

  it('leaves the person’s input alone when an input step is refused before it reaches Chrome', async () => {
    let refusal: DriverErrorCode | null = null;
    const t = setup({ refuse: () => refusal });
    await snapshot(t);
    const original = t.debuggerApi.sendCommand;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      const result = await original(target, method, params);
      // The last read before the mouse: the next policy check is the input step's own.
      if (method === 'DOM.getNodeForLocation') refusal = 'device_paused';
      return result;
    });
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'device_paused' });
    expect(t.inputs()).toEqual([]);
    expect(t.adapter.isDispatching(1)).toBe(false);
  });

  it('marks a refusal between mouse press and release as a possible effect', async () => {
    let refusal: DriverErrorCode | null = null;
    const t = setup({ refuse: () => refusal });
    await snapshot(t);
    const original = t.debuggerApi.sendCommand;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      const result = await original(target, method, params);
      // A mousedown handler navigated away: the next step's policy check refuses.
      if (params?.type === 'mousePressed') refusal = 'origin_not_granted';
      return result;
    });
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', effect: 'maybe' });
    expect(t.inputs().map((s) => s.params?.type)).toEqual(['mouseMoved', 'mousePressed']);
  });

  it('marks Chrome failing after the mouse press (debugger gone, renderer stuck) as a possible effect', async () => {
    const t = setup({ failOn: (method, params) => (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' ? 'Debugger is not attached to the tab' : null) });
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'internal', effect: 'maybe' });
  });

  it('marks failures after the first key of type or press as a possible effect', async () => {
    const typed = setup({ failOn: (method, params) => (method === 'Input.dispatchKeyEvent' && params.key === 'Enter' ? 'Internal error' : null) });
    await snapshot(typed);
    await expect(typed.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'me@example.test', submit: true })).resolves.toEqual({ ok: false, code: 'internal', effect: 'maybe' });

    const pressed = setup({ failOn: (method, params) => (method === 'Input.dispatchKeyEvent' && params.type === 'keyUp' ? 'Internal error' : null) });
    await expect(pressed.adapter.run(1, { op: 'press', origins, key: 'Tab' })).resolves.toEqual({ ok: false, code: 'internal', effect: 'maybe' });
  });

  it('marks a type whose focus moved after the text was inserted as a possible effect', async () => {
    const t = setup();
    await snapshot(t);
    const original = t.debuggerApi.sendCommand;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      const result = await original(target, method, params);
      if (method === 'Input.insertText') t.setFocus(7);
      return result;
    });
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'hello', submit: true })).resolves.toEqual({ ok: false, code: 'element_not_interactable', effect: 'maybe' });
    expect(t.inputs().some((s) => s.params?.key === 'Enter')).toBe(false);
  });

  it('answers debugger_unavailable when Chrome will not attach', async () => {
    const t = setup({ attachError: 'Another debugger is already attached' });
    await expect(t.adapter.prepare(1)).resolves.toBe('debugger_unavailable');
    await expect(t.adapter.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 1000 })).resolves.toEqual({ ok: false, code: 'debugger_unavailable' });
  });
});

describe('CdpAdapter: click or describe', () => {
  const request = (ref: string) => ({ op: 'clickOrDescribe' as const, origins, generation: 1, ref });

  it('clicks an element that needs no confirmation in the same call', async () => {
    const t = setup();
    await snapshot(t);
    await expect(t.adapter.run(1, request('e3'))).resolves.toEqual({ ok: true, op: 'clickOrDescribe', needApproval: false, role: 'button', name: 'Next', sensitive: false, editable: false });
    expect(t.inputs().map((s) => s.params?.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  it('clicks nothing and outlines the element when the person must confirm first', async () => {
    const t = setup();
    const next = t.page.main.find((node) => node.backendDOMNodeId === 7);
    if (next) next.name = { type: 'computedString', value: 'Delete account' };
    await snapshot(t);
    await expect(t.adapter.run(1, request('e3'))).resolves.toEqual({ ok: true, op: 'clickOrDescribe', needApproval: true, role: 'button', name: 'Delete account', sensitive: false, editable: false });
    expect(t.inputs()).toEqual([]);
    expect(t.methods()).toContain('Overlay.highlightNode');
    // The executor compares this answer with a later `describe`; they must name the element the same way.
    await expect(t.adapter.run(1, { op: 'describe', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: true, op: 'describe', role: 'button', name: 'Delete account', sensitive: false, editable: false });
  });

  it('still describes the element when the outline cannot be drawn, but not when the policy refuses', async () => {
    const t = setup({ failOn: (method) => (method === 'Overlay.highlightNode' ? 'Internal error' : null) });
    const next = t.page.main.find((node) => node.backendDOMNodeId === 7);
    if (next) next.name = { type: 'computedString', value: 'Pay now' };
    await snapshot(t);
    await expect(t.adapter.run(1, request('e3'))).resolves.toMatchObject({ ok: true, needApproval: true });

    let refusal: DriverErrorCode | null = null;
    const revoked = setup({ refuse: () => refusal, onSend: (method) => method === 'DOM.scrollIntoViewIfNeeded' && (refusal = 'grant_revoked') });
    const button = revoked.page.main.find((node) => node.backendDOMNodeId === 7);
    if (button) button.name = { type: 'computedString', value: 'Pay now' };
    await snapshot(revoked);
    await expect(revoked.adapter.run(1, request('e3'))).resolves.toEqual({ ok: false, code: 'grant_revoked' });
    expect(revoked.inputs()).toEqual([]);
  });

  it('asks the person about an element the document no longer lists', async () => {
    const t = setup({ widgets: true });
    await snapshot(t);
    const dom = t.page.dom;
    let reads = 0;
    t.page.dom = () => {
      const root = dom();
      reads += 1;
      const body = root.children?.[0]?.children?.[0];
      if (reads % 2 === 0 && body) body.children = body.children?.filter((node) => node.backendNodeId !== 28);
      return root;
    };
    await expect(t.adapter.run(1, request('e7'))).resolves.toMatchObject({ ok: true, needApproval: true, sensitive: true });
    expect(t.inputs()).toEqual([]);
  });

  it('marks a failure after the mouse press as a possible effect, and one before it as none', async () => {
    const pressed = setup({ failOn: (method, params) => (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' ? 'Debugger is not attached to the tab' : null) });
    await snapshot(pressed);
    await expect(pressed.adapter.run(1, request('e3'))).resolves.toEqual({ ok: false, code: 'internal', effect: 'maybe' });

    const covered = setup({ hit: () => 4 });
    await snapshot(covered);
    await expect(covered.adapter.run(1, request('e3'))).resolves.toEqual({ ok: false, code: 'element_obscured', details: { obscured_by_role: 'overlay' } });
    expect(covered.inputs()).toEqual([]);
  });
});

describe('CdpAdapter: what type reports back', () => {
  const type = (t: ReturnType<typeof setup>, ref: string, text: string, submit: boolean) => t.adapter.run(1, { op: 'type', origins, generation: 1, ref, text, submit });
  /** Runs `react` right after Chrome handled Enter. */
  const onEnter = (t: ReturnType<typeof setup>, react: () => void) => {
    const original = t.debuggerApi.sendCommand;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      const result = await original(target, method, params);
      if (method === 'Input.dispatchKeyEvent' && params?.key === 'Enter' && params.type === 'keyUp') react();
      return result;
    });
  };
  const email = (t: ReturnType<typeof setup>) => t.page.main.find((node) => node.backendDOMNodeId === 5);

  it('returns the text the field holds afterwards, clipped by code points', async () => {
    const t = setup();
    await snapshot(t);
    await expect(type(t, 'e1', 'ada@example.test', false)).resolves.toEqual({ ok: true, op: 'type', value: 'ada@example.test', submitted: false });
    const long = '😀'.repeat(2100);
    const response = await type(t, 'e1', long, false);
    expect(response).toMatchObject({ ok: true, op: 'type', submitted: false });
    expect(response.ok && response.op === 'type' ? Array.from(response.value ?? '') : []).toEqual(Array.from('😀'.repeat(2000)));
  });

  it('reads an emptied field as empty (Chrome leaves an empty value out of the tree)', async () => {
    const t = setup();
    await snapshot(t);
    const field = email(t);
    const original = t.debuggerApi.sendCommand;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      const result = await original(target, method, params);
      if (method === 'Input.dispatchKeyEvent' && params?.key === 'Delete' && field) delete field.value;
      return result;
    });
    await expect(type(t, 'e1', '', false)).resolves.toEqual({ ok: true, op: 'type', value: '', submitted: false });
  });

  it('returns the text of an editor built from divs', async () => {
    const t = setup({ widgets: true });
    await snapshot(t);
    await expect(type(t, 'e7', 'hello  there', false)).resolves.toEqual({ ok: true, op: 'type', value: 'hello there', submitted: false });
  });

  it('never returns the text of a field that turned into a secret one while it was typed into', async () => {
    const t = setup();
    await snapshot(t);
    const original = t.debuggerApi.sendCommand;
    let typed = false;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      // After the text went in, the page switches the field to a password field.
      if (method === 'DOM.describeNode' && typed) return { node: el(5, 'INPUT', ['type', 'password', 'name', 'email', 'id', 'email']) };
      const result = await original(target, method, params);
      if (method === 'Input.insertText') typed = true;
      return result;
    });
    await expect(type(t, 'e1', 'hunter2', false)).resolves.toEqual({ ok: true, op: 'type', submitted: false });
  });

  it('reports a submit when the page cleared or removed the field after Enter', async () => {
    const cleared = setup();
    await snapshot(cleared);
    onEnter(cleared, () => delete email(cleared)?.value);
    await expect(type(cleared, 'e1', 'hello', true)).resolves.toEqual({ ok: true, op: 'type', value: '', submitted: true });

    const removed = setup({ failOn: (method, params) => (gone && method === 'DOM.describeNode' && params.backendNodeId === 5 ? 'No node with given id found' : null) });
    let gone = false;
    await snapshot(removed);
    onEnter(removed, () => (gone = true));
    await expect(type(removed, 'e1', 'hello', true)).resolves.toEqual({ ok: true, op: 'type', submitted: true });
  });

  it('leaves the submit of a field in a form open when the field kept its text', async () => {
    const t = setup();
    const dom = t.page.dom;
    // The email field now sits in a form.
    t.page.dom = () => {
      const root = dom();
      const body = root.children?.[0]?.children?.[0];
      if (body) body.children = [el(40, 'FORM', [], { children: body.children })];
      return root;
    };
    await snapshot(t);
    await expect(type(t, 'e1', 'hello', true)).resolves.toEqual({ ok: true, op: 'type', value: 'hello' });
  });

  it('keeps typing that happened a success when the field cannot be read back', async () => {
    let typed = false;
    const t = setup({
      failOn: (method) => (typed && (method === 'DOM.describeNode' || method === 'Accessibility.getPartialAXTree') ? 'Internal error' : null),
      onSend: (method) => method === 'Input.insertText' && (typed = true),
    });
    await snapshot(t);
    await expect(type(t, 'e1', 'hello', false)).resolves.toEqual({ ok: true, op: 'type', submitted: false });
  });
});

describe('CdpAdapter: focus before keys', () => {
  it('checks focus on a field of the main document without reading the whole page again', async () => {
    const t = setup();
    await snapshot(t);
    t.sent.length = 0;
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'ada', submit: true })).resolves.toMatchObject({ ok: true });
    const afterFocus = t.methods().slice(t.methods().indexOf('DOM.focus'));
    expect(afterFocus).not.toContain('Accessibility.getFullAXTree');
    expect(afterFocus).not.toContain('DOM.getDocument');
    // Asked before the text and again before Enter.
    expect(afterFocus.filter((method) => method === 'Page.getFrameTree')).toHaveLength(2);
  });

  it('looks focus up over every frame for a field inside a frame', async () => {
    const t = setup({ secrets: true });
    const pin = t.page.inner.find((node) => node.backendDOMNodeId === 22);
    if (pin) pin.name = { type: 'computedString', value: 'Coupon' };
    const dom = t.page.dom;
    // The field in the frame is an ordinary text field here.
    t.page.dom = () => {
      const root = dom();
      const visit = (node: DomNode) => {
        if (node.backendNodeId === 22) node.attributes = ['type', 'text', 'name', 'coupon'];
        for (const child of [...(node.children ?? []), ...(node.contentDocument ? [node.contentDocument] : [])]) visit(child);
      };
      visit(root);
      return root;
    };
    const text = (await snapshot(t)).text;
    const ref = text.match(/\[(e\d+)\] textbox "Coupon"/)?.[1] ?? '';
    t.sent.length = 0;
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref, text: 'SAVE10', submit: false })).resolves.toMatchObject({ ok: true });
    expect(t.methods().slice(t.methods().indexOf('DOM.focus'))).toContain('Accessibility.getFullAXTree');
  });

  it('refuses when the page left the grant between the focus and the keys', async () => {
    const t = setup();
    await snapshot(t);
    const original = t.debuggerApi.sendCommand;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      const result = await original(target, method, params);
      if (method === 'DOM.focus') t.frames.main = 'https://elsewhere.example.test/';
      return result;
    });
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'ada', submit: false })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(t.inputs()).toEqual([]);
  });
});

describe('CdpAdapter: reads that go out together', () => {
  it('asks for the document and the accessibility tree of a snapshot at once', async () => {
    const waiting: Array<() => void> = [];
    const t = setup();
    const original = t.debuggerApi.sendCommand;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      // Neither read is answered until both were asked for.
      if (method === 'DOM.getDocument' || (method === 'Accessibility.getFullAXTree' && params?.frameId === undefined)) {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === 2) for (const release of waiting) release();
        });
      }
      return original(target, method, params);
    });
    await expect(snapshot(t)).resolves.toMatchObject({ ok: true });
  });

  it('measures the boxes of a screenshot a few at a time and keeps their order', async () => {
    const passwords = 20;
    let open = 0;
    let most = 0;
    let calls = 0;
    const t = setup({ passwords });
    const original = t.debuggerApi.sendCommand;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      if (method !== 'DOM.getContentQuads') return original(target, method, params);
      open += 1;
      most = Math.max(most, open);
      // The answers come back in another order every time.
      await new Promise((resolve) => setTimeout(resolve, (calls++ * 7) % 5));
      open -= 1;
      return original(target, method, params);
    });
    await expect(t.adapter.run(1, { op: 'screenshot', origins })).resolves.toMatchObject({ ok: true });
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(8);
    expect(t.methods().filter((method) => method === 'DOM.getContentQuads')).toHaveLength(2 * (passwords + 2));
    // Both measurements list the boxes in the same order whatever order the answers came in:
    // they agree at the first try.
    expect(t.methods().filter((method) => method === 'Page.captureScreenshot')).toHaveLength(1);
  });
});

describe('CdpAdapter: screenshot', () => {
  it('captures the visible viewport only and blacks out sensitive fields and ungranted frames', async () => {
    const t = setup();
    const response = await t.adapter.run(1, { op: 'screenshot', origins });
    expect(response).toMatchObject({ ok: true, op: 'screenshot' });
    expect(t.sent.find((s) => s.method === 'Page.captureScreenshot')?.params).toEqual({ format: 'png', fromSurface: true, captureBeyondViewport: false });
    const redact = t.encoded[0]?.redact ?? [];
    // Device pixel ratio 2 (1600 px image, 800 css px): the password field (node 6) and the ad frame (node 9).
    expect(redact).toEqual([
      { x: 16, y: 236, width: 208, height: 28 },
      { x: 16, y: 356, width: 208, height: 28 },
    ]);
  });

  it('blacks out a secret field built from divs, content-editable or not, and leaves an ordinary editor visible', async () => {
    const t = setup({ widgets: true });
    await expect(t.adapter.run(1, { op: 'screenshot', origins })).resolves.toMatchObject({ ok: true, op: 'screenshot' });
    const measured = new Set(t.sent.filter((s) => s.method === 'DOM.getContentQuads').map((s) => s.params?.backendNodeId));
    // The password field, the ad frame, the card field (its box covers the text inside it) and the one-time code.
    expect([...measured].sort((a, b) => Number(a) - Number(b))).toEqual([6, 9, 31, 33]);
  });

  it('measures the boxes before and after the capture', async () => {
    const t = setup();
    await t.adapter.run(1, { op: 'screenshot', origins });
    const order = t.methods().filter((m) => m === 'DOM.getContentQuads' || m === 'Page.captureScreenshot');
    expect(order).toEqual(['DOM.getContentQuads', 'DOM.getContentQuads', 'Page.captureScreenshot', 'DOM.getContentQuads', 'DOM.getContentQuads']);
  });

  it('blacks out a cross-site frame even when its origin is granted, and a same-site frame Chrome did not return', async () => {
    const granted = setup();
    await granted.adapter.run(1, { op: 'screenshot', origins: [ORIGIN, ADS] });
    expect(granted.encoded[0]?.redact).toContainEqual({ x: 16, y: 356, width: 208, height: 28 });

    const outOfProcess = setup({ innerOutOfProcess: true });
    await outOfProcess.adapter.run(1, { op: 'screenshot', origins });
    // Node 8 is the same-site frame.
    expect(outOfProcess.encoded[0]?.redact).toContainEqual({ x: 16, y: 316, width: 208, height: 28 });

    // The same for a cross-site frame in a closed shadow root, an <object> and an <embed> (node 9).
    for (const ad of ['shadow', 'object', 'embed'] as const) {
      const t = setup({ ad });
      await t.adapter.run(1, { op: 'screenshot', origins });
      expect(t.encoded[0]?.redact).toContainEqual({ x: 16, y: 356, width: 208, height: 28 });
    }
  });

  it('tries again when the page scrolled during the capture, then refuses rather than misplace the boxes', async () => {
    const once = setup({ viewport: (call) => ({ pageX: 0, pageY: call === 1 ? 0 : 120 }) });
    await expect(once.adapter.run(1, { op: 'screenshot', origins })).resolves.toMatchObject({ ok: true });
    expect(once.methods().filter((m) => m === 'Page.captureScreenshot')).toHaveLength(2);

    const moving = setup({ viewport: (call) => ({ pageX: 0, pageY: call * 40 }) });
    await expect(moving.adapter.run(1, { op: 'screenshot', origins })).resolves.toEqual({ ok: false, code: 'internal' });
    expect(moving.encoded).toEqual([]);
  });

  it('refuses when a sensitive field cannot be measured, and skips one that has no box', async () => {
    const broken = setup({ failOn: (method, params) => (method === 'DOM.getContentQuads' && params.backendNodeId === 6 ? 'Internal error' : null) });
    await expect(broken.adapter.run(1, { op: 'screenshot', origins })).resolves.toEqual({ ok: false, code: 'internal' });
    expect(broken.encoded).toEqual([]);

    const hidden = setup({ failOn: (method, params) => (method === 'DOM.getContentQuads' && params.backendNodeId === 6 ? 'Could not compute content quads.' : null) });
    await expect(hidden.adapter.run(1, { op: 'screenshot', origins })).resolves.toMatchObject({ ok: true });
    expect(hidden.encoded[0]?.redact).toEqual([{ x: 16, y: 356, width: 208, height: 28 }]);
  });

  it('refuses a page with more areas to black out than it measures', async () => {
    const t = setup({ passwords: MAX_REDACTIONS });
    await expect(t.adapter.run(1, { op: 'screenshot', origins })).resolves.toEqual({ ok: false, code: 'internal' });
    expect(t.methods()).not.toContain('Page.captureScreenshot');
    expect(t.methods()).not.toContain('DOM.getContentQuads');
  });

  it('lowers quality, then size, until it fits the Gateway limit', async () => {
    const t = setup({ size: (scale, quality) => Math.round(4_000_000 * scale * scale * quality) });
    const response = await t.adapter.run(1, { op: 'screenshot', origins });
    expect(response).toMatchObject({ ok: true });
    expect(t.encoded.map((s) => [s.scale, s.quality])).toEqual([
      [1, 0.8],
      [1, 0.6],
      [0.75, 0.6],
    ]);
  });

  it('refuses when the tab navigated to another site while it was captured', async () => {
    const t = setup();
    t.afterCapture(() => (t.frames.main = 'https://elsewhere.example.test/'));
    await expect(t.adapter.run(1, { op: 'screenshot', origins })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(t.encoded).toEqual([]);
  });

  it('fails rather than sending an image over the limit', async () => {
    const t = setup({ size: () => 2_000_000 });
    await expect(t.adapter.run(1, { op: 'screenshot', origins })).resolves.toEqual({ ok: false, code: 'internal' });
  });
});

describe('CdpAdapter and the in-page indicator', () => {
  /** The indicator as Chrome lists it: its host under <html>, and through the closed shadow root its status and buttons. */
  function withIndicator(t: ReturnType<typeof setup>, attributes = ['id', 'dewee-agent-presence']) {
    const dom = t.page.dom;
    t.page.dom = () => {
      const root = dom();
      root.children?.[0]?.children?.push(el(50, 'DIV', attributes, { shadowRoots: [{ nodeId: 51, backendNodeId: 51, nodeType: 11, nodeName: '#document-fragment', children: [el(52, 'DIV'), el(53, 'BUTTON'), el(54, 'BUTTON')] }] }));
      return root;
    };
    t.page.main[0]?.childIds?.push('50');
    t.page.main.push(
      ax('50', 'generic', '', 50, { parentId: '1', childIds: ['52', '53', '54'] }),
      ax('52', 'status', 'Dewee · AI is controlling this tab Researcher · Active', 52, { parentId: '50' }),
      ax('53', 'button', 'Pause', 53, { parentId: '50' }),
      ax('54', 'button', 'Stop', 54, { parentId: '50' }),
    );
  }

  it('leaves the indicator out of the snapshot, so the agent can neither read nor press it', async () => {
    const plain = (await snapshot(setup())).text;
    const t = setup();
    withIndicator(t);
    const { text } = await snapshot(t);
    expect(text).toBe(plain);
    for (const own of ['Dewee', 'Researcher', 'Pause', 'Stop']) expect(text).not.toContain(own);
  });

  it('still reads a page element that only looks like it', async () => {
    const t = setup();
    // Same shape, another id: this is the page's own content.
    withIndicator(t, ['id', 'presence']);
    const { text } = await snapshot(t);
    expect(text).toContain('button "Pause"');
    expect(text).toContain('button "Stop"');
  });

  it('answers a highlight with the box of the element in the viewport', async () => {
    const t = setup();
    await snapshot(t);
    // Node 7 (the Next button): the fake's quad for it is 100 wide and 10 high at (10, 140).
    await expect(t.adapter.run(1, { op: 'highlight', origins, generation: 1, ref: 'e3', ms: 900 })).resolves.toEqual({ ok: true, op: 'highlight', box: { x: 10, y: 140, width: 100, height: 10 } });
    expect(t.methods()).toContain('Overlay.highlightNode');
    expect(t.inputs()).toEqual([]);
  });

  it('answers a highlight without a box when the element cannot be measured', async () => {
    const t = setup({ failOn: (method) => (method === 'DOM.getContentQuads' ? 'Could not compute content quads.' : null) });
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'highlight', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: true, op: 'highlight' });
  });
});

describe('CdpAdapter: screenshot geometry', () => {
  const shot = async (t: ReturnType<typeof setup>, generation?: number) => {
    const response = await t.adapter.run(1, { op: 'screenshot', origins, ...(generation === undefined ? {} : { generation }) });
    if (!response.ok || response.op !== 'screenshot') throw new Error(`screenshot failed: ${JSON.stringify(response)}`);
    return response;
  };

  it('reports nothing about itself unless it is asked to', async () => {
    const t = setup();
    await snapshot(t);
    const response = await shot(t);
    expect(Object.keys(response).sort()).toEqual(['data', 'ok', 'op']);
  });

  it('measures the capture: sizes, pixel ratio, viewport, masks and where the refs are', async () => {
    const t = setup();
    await snapshot(t);
    const { geometry } = await shot(t, 1);
    expect(geometry).toEqual({
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      source: { width: 1600, height: 1200 },
      image: { width: 1600, height: 1200 },
      view: { width: 800, height: 600, scrollX: 0, scrollY: 0 },
      pixelRatio: { x: 2, y: 2 },
      // The password field (node 6) and the ad frame (node 9), as they were filled.
      masks: [
        { x: 16, y: 236, width: 208, height: 28 },
        { x: 16, y: 356, width: 208, height: 28 },
      ],
      // Email, Next and the coupon button; the password field has no box.
      refs: [
        { ref: 'e1', box: { left: 0.0125, top: 0.1667, right: 0.1375, bottom: 0.1833 } },
        { ref: 'e3', box: { left: 0.0125, top: 0.2333, right: 0.1375, bottom: 0.25 } },
        { ref: 'e4', box: { left: 0.0125, top: 0.7, right: 0.1375, bottom: 0.7167 } },
      ],
    });
  });

  it('measures the refs between the capture and the second layout, and sends no input', async () => {
    const t = setup();
    await snapshot(t);
    const from = t.sent.length;
    await shot(t, 1);
    const calls = t.sent.slice(from);
    expect(calls.filter((s) => s.method === 'DOM.getContentQuads' || s.method === 'Page.captureScreenshot').map((s) => (s.method === 'Page.captureScreenshot' ? 'capture' : s.params?.backendNodeId))).toEqual([6, 9, 'capture', 5, 7, 21, 6, 9]);
    expect(t.inputs()).toEqual([]);
    expect(t.methods()).not.toContain('DOM.scrollIntoViewIfNeeded');
    for (const method of t.methods()) expect(CDP_METHODS).toContain(method);
  });

  it('reports the masks and sizes of a downscaled image in its own pixels', async () => {
    const t = setup({ size: (scale) => (scale > 0.5 ? 2_000_000 : 1000) });
    await snapshot(t);
    const { geometry } = await shot(t, 1);
    expect(geometry).toMatchObject({
      source: { width: 1600, height: 1200 },
      image: { width: 800, height: 600 },
      pixelRatio: { x: 2, y: 2 },
      masks: [
        { x: 8, y: 118, width: 104, height: 14 },
        { x: 8, y: 178, width: 104, height: 14 },
      ],
    });
    // Fractions of the image do not change with its size.
    expect(geometry?.refs?.[1]).toEqual({ ref: 'e3', box: { left: 0.0125, top: 0.2333, right: 0.1375, bottom: 0.25 } });
  });

  it('takes the pixel ratio from the viewport Chrome reports, not from an image with a scrollbar in it', async () => {
    // 785 CSS px next to a 15 px scrollbar at density 2: the image is 1600 px wide, the viewport 1570.
    const t = setup({ viewport: () => ({ pageX: 0, pageY: 0, clientWidth: 785, zoom: 1, scale: 1 }), device: { clientWidth: 1570, clientHeight: 1200 } });
    await snapshot(t);
    const { geometry } = await shot(t, 1);
    expect(geometry).toMatchObject({ pixelRatio: { x: 2, y: 2 }, view: { width: 785, height: 600, pageScale: 1, zoom: 1, deviceWidth: 1570, deviceHeight: 1200 } });
    // The black boxes sit where the page put the fields, not stretched by the scrollbar.
    expect(t.encoded[0]?.redact[0]).toEqual({ x: 16, y: 236, width: 208, height: 28 });
  });

  it('measures browser zoom', async () => {
    const t = setup({ viewport: () => ({ pageX: 0, pageY: 0, clientWidth: 640, clientHeight: 480, zoom: 1.25, scale: 1 }), device: { clientWidth: 800, clientHeight: 600 }, image: { width: 800, height: 600 } });
    await snapshot(t);
    const { geometry } = await shot(t, 1);
    expect(geometry).toMatchObject({ pixelRatio: { x: 1.25, y: 1.25 }, view: { width: 640, height: 480, zoom: 1.25 } });
    // Node 7 at (10, 140)-(110, 150) CSS px: times 1.25, over 800 x 600.
    expect(geometry?.refs?.find((entry) => entry.ref === 'e3')?.box).toEqual({ left: 0.0156, top: 0.2917, right: 0.1719, bottom: 0.3125 });
  });

  it('still returns the picture, without geometry, when the ratio cannot be measured or the page is pinch-zoomed', async () => {
    const odd = setup({ image: { width: 1600, height: 900 } });
    await snapshot(odd);
    expect(Object.keys(await shot(odd, 1)).sort()).toEqual(['data', 'ok', 'op']);
    // The black boxes are still placed, by the image's width as before.
    expect(odd.encoded[0]?.redact[0]).toEqual({ x: 16, y: 236, width: 208, height: 28 });

    const pinched = setup({ viewport: () => ({ pageX: 0, pageY: 0, scale: 1.5 }) });
    await snapshot(pinched);
    expect(await shot(pinched, 1)).not.toHaveProperty('geometry');
  });

  it('lists no refs for another generation, and none at all when there are more than it measures', async () => {
    const other = setup();
    await snapshot(other);
    expect((await shot(other, 2)).geometry?.refs).toEqual([]);

    const none = setup();
    expect((await shot(none, 1)).geometry?.refs).toEqual([]);

    const many = setup();
    const root = many.page.main[0];
    for (let i = 0; i < MAX_MEASURED; i += 1) {
      root?.childIds?.push(`m${i}`);
      many.page.main.push(ax(`m${i}`, 'button', `Item ${i}`, 5000 + i, { parentId: '1' }));
    }
    await snapshot(many);
    const { geometry } = await shot(many, 1);
    expect(geometry).toBeDefined();
    expect(geometry).not.toHaveProperty('refs');
  });

  it('gives an element off screen no box and clips one that is partly on screen', async () => {
    const t = setup({
      quads: (backend) => {
        if (backend === 5) return [[10, 700, 110, 700, 110, 720, 10, 720]];
        if (backend === 7) return [[700, 590, 900, 590, 900, 610, 700, 610]];
        return undefined;
      },
    });
    await snapshot(t);
    const { geometry } = await shot(t, 1);
    expect(geometry?.refs?.map((entry) => entry.ref)).toEqual(['e3', 'e4']);
    expect(geometry?.refs?.[0]?.box).toEqual({ left: 0.875, top: 0.9833, right: 1, bottom: 1 });
  });

  it('gives an element that is not rendered no box', async () => {
    let capturing = false;
    const hidden = setup({ onSend: (method) => void (capturing ||= method === 'Page.captureScreenshot'), failOn: (method, params) => (capturing && method === 'DOM.getContentQuads' && params.backendNodeId === 7 ? 'Could not compute content quads.' : null) });
    await snapshot(hidden);
    expect((await shot(hidden, 1)).geometry?.refs?.map((entry) => entry.ref)).toEqual(['e1', 'e4']);
  });
});

describe('CdpAdapter: which element a box names', () => {
  const view = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  /** The Next button (node 7) as the fake lays it out, in CSS pixels. */
  const next = { left: 10, top: 140, right: 110, bottom: 150 };
  const locate = (t: ReturnType<typeof setup>, box = next, overrides: { generation?: number; view?: typeof view; origins?: string[] } = {}) =>
    t.adapter.run(1, { op: 'locate', origins: overrides.origins ?? origins, generation: overrides.generation ?? 1, box, view: overrides.view ?? view });

  it('names the one element the box fits, by the ref the snapshot gave it', async () => {
    const t = setup();
    await snapshot(t);
    await expect(locate(t)).resolves.toEqual({ ok: true, op: 'locate', outcome: 'resolved', ref: 'e3', role: 'button', name: 'Next' });
    // A box drawn a little off still names it.
    await expect(locate(t, { left: 14, top: 139, right: 104, bottom: 151 })).resolves.toMatchObject({ outcome: 'resolved', ref: 'e3' });
  });

  it('only reads and measures: no input, no scrolling, no focus, and only allowlisted commands', async () => {
    const t = setup();
    await snapshot(t);
    const from = t.sent.length;
    await locate(t);
    const used = t.sent.slice(from).map((s) => s.method);
    expect(t.inputs()).toEqual([]);
    for (const method of ['DOM.scrollIntoViewIfNeeded', 'DOM.focus', 'Overlay.highlightNode', 'Page.captureScreenshot']) expect(used).not.toContain(method);
    for (const method of used) expect(CDP_METHODS).toContain(method);
    // The hit test is made at the centre of the element itself, not at a point of the box.
    const hit = t.sent.slice(from).find((s) => s.method === 'DOM.getNodeForLocation');
    expect(hit?.params).toMatchObject({ x: 60, y: 145 });
  });

  it('hit-tests the element, not the box: a box off its centre gives the same point', async () => {
    const t = setup();
    await snapshot(t);
    await locate(t, { left: 30, top: 140, right: 120, bottom: 150 });
    expect(t.sent.filter((s) => s.method === 'DOM.getNodeForLocation').at(-1)?.params).toMatchObject({ x: 60, y: 145 });
  });

  it('hit-tests a scrolled page at the point of the document, since the quads are relative to the viewport', async () => {
    const t = setup({ viewport: () => ({ pageX: 15, pageY: 120 }) });
    await snapshot(t);
    await expect(locate(t, next, { view: { ...view, scrollX: 15, scrollY: 120 } })).resolves.toMatchObject({ outcome: 'resolved', ref: 'e3' });
    expect(t.sent.filter((s) => s.method === 'DOM.getNodeForLocation').at(-1)?.params).toMatchObject({ x: 75, y: 265 });

    // A click does the same, and still presses at the viewport point.
    const clicked = setup({ viewport: () => ({ pageX: 0, pageY: 120 }) });
    await snapshot(clicked);
    await expect(clicked.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toMatchObject({ ok: true });
    expect(clicked.sent.find((s) => s.method === 'DOM.getNodeForLocation')?.params).toMatchObject({ x: 60, y: 265 });
    expect(clicked.inputs().filter((s) => s.method === 'Input.dispatchMouseEvent').every((s) => s.params?.x === 60 && s.params?.y === 145)).toBe(true);

    // Typing checks the field the same way before it focuses it.
    const typed = setup({ viewport: () => ({ pageX: 0, pageY: 120 }) });
    await snapshot(typed);
    await expect(typed.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'x', submit: false })).resolves.toMatchObject({ ok: true, op: 'type' });
    const field = typed.sent.find((s) => s.method === 'DOM.getContentQuads')?.params?.backendNodeId as number;
    // The fake puts node n at viewport y = n * 20 + 5.
    expect(typed.sent.find((s) => s.method === 'DOM.getNodeForLocation')?.params).toMatchObject({ x: 60, y: field * 20 + 5 + 120 });
  });

  it('clicks and types on a scrolled page where Chrome finds the element only at its point of the document', async () => {
    // Chrome finds the element only at its document point (viewport point plus the scroll offset); anywhere else is the body.
    const t = setup({ viewport: () => ({ pageX: 0, pageY: 120 }) });
    const reply = t.debuggerApi.sendCommand;
    let measured = 0;
    t.debuggerApi.sendCommand = vi.fn(async (target, method, params) => {
      const answer = await reply(target, method, params);
      if (method === 'DOM.getContentQuads') measured = (params as { backendNodeId: number }).backendNodeId;
      if (method !== 'DOM.getNodeForLocation') return answer;
      const at = params as { x: number; y: number };
      return { backendNodeId: at.x === 60 && at.y === measured * 20 + 5 + 120 ? measured : 3 };
    });
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toMatchObject({ ok: true });
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'x', submit: false })).resolves.toMatchObject({ ok: true });
  });

  it('names nothing where no element with a ref is', async () => {
    const t = setup();
    await snapshot(t);
    await expect(locate(t, { left: 400, top: 300, right: 500, bottom: 320 })).resolves.toEqual({ ok: true, op: 'locate', outcome: 'no_target' });
    // Text and headings have no ref: the heading (node 4) is not a target.
    await expect(locate(t, { left: 10, top: 80, right: 110, bottom: 90 })).resolves.toMatchObject({ outcome: 'no_target' });
    expect(t.methods()).not.toContain('DOM.getNodeForLocation');
  });

  it('never names a secret field or a frame outside the grant', async () => {
    const t = setup();
    await snapshot(t);
    // The password field (node 6, ref e2) is blacked out in the picture.
    await expect(locate(t, { left: 10, top: 120, right: 110, bottom: 130 })).resolves.toMatchObject({ outcome: 'no_target' });
    // The coupon button is in a frame; once that frame shows another site it is no target.
    await expect(locate(t, { left: 10, top: 420, right: 110, bottom: 430 })).resolves.toMatchObject({ outcome: 'resolved', ref: 'e4' });
    t.frames.inner = `${ADS}/coupons`;
    await expect(locate(t, { left: 10, top: 420, right: 110, bottom: 430 })).resolves.toMatchObject({ outcome: 'no_target' });
  });

  it('is ambiguous when two elements are in about the same place', async () => {
    const t = setup({ quads: (backend) => (backend === 5 ? [[10, 140, 110, 140, 110, 151, 10, 151]] : undefined) });
    await snapshot(t);
    await expect(locate(t)).resolves.toEqual({ ok: true, op: 'locate', outcome: 'ambiguous' });
    expect(t.methods()).not.toContain('DOM.getNodeForLocation');
  });

  it('is ambiguous when the page has more refs than it measures', async () => {
    const t = setup();
    const root = t.page.main[0];
    for (let i = 0; i < MAX_MEASURED; i += 1) {
      root?.childIds?.push(`m${i}`);
      t.page.main.push(ax(`m${i}`, 'button', `Item ${i}`, 5000 + i, { parentId: '1' }));
    }
    await snapshot(t);
    const from = t.sent.length;
    await expect(locate(t)).resolves.toEqual({ ok: true, op: 'locate', outcome: 'ambiguous' });
    expect(t.sent.slice(from).map((s) => s.method)).not.toContain('DOM.getContentQuads');
  });

  it('refuses an element something else covers, and one whose centre is off screen', async () => {
    const covered = setup({ hit: () => 4 });
    await snapshot(covered);
    await expect(locate(covered)).resolves.toEqual({ ok: true, op: 'locate', outcome: 'covered' });

    const cut = setup({ quads: (backend) => (backend === 7 ? [[10, 590, 110, 590, 110, 640, 10, 640]] : undefined) });
    await snapshot(cut);
    // The visible part of the button is matched; its centre is below the viewport and nothing scrolls there.
    await expect(locate(cut, { left: 10, top: 590, right: 110, bottom: 600 })).resolves.toEqual({ ok: true, op: 'locate', outcome: 'covered' });
    expect(cut.methods()).not.toContain('DOM.scrollIntoViewIfNeeded');
  });

  it('refuses a disabled element', async () => {
    const t = setup();
    await snapshot(t);
    const button = t.page.main.find((node) => node.backendDOMNodeId === 7);
    if (button) button.properties = [{ name: 'disabled', value: { type: 'boolean', value: true } }];
    await expect(locate(t)).resolves.toEqual({ ok: true, op: 'locate', outcome: 'not_interactable' });
  });

  it('answers stale for another generation, another viewport, or a page that moved while it was measured', async () => {
    const t = setup();
    await snapshot(t);
    await expect(locate(t, next, { generation: 2 })).resolves.toEqual({ ok: true, op: 'locate', outcome: 'stale_capture' });
    await expect(locate(t, next, { view: { ...view, scrollY: 120 } })).resolves.toEqual({ ok: true, op: 'locate', outcome: 'stale_capture' });
    await expect(locate(t, next, { view: { ...view, width: 640 } })).resolves.toEqual({ ok: true, op: 'locate', outcome: 'stale_capture' });
    expect(t.methods()).not.toContain('DOM.getNodeForLocation');

    const fresh = setup();
    await expect(locate(fresh)).resolves.toEqual({ ok: true, op: 'locate', outcome: 'stale_capture' });

    let scrolled = false;
    const moving = setup({ viewport: () => ({ pageX: 0, pageY: scrolled ? 40 : 0 }), onSend: (method) => void (scrolled ||= method === 'DOM.getNodeForLocation') });
    await snapshot(moving);
    await expect(locate(moving)).resolves.toEqual({ ok: true, op: 'locate', outcome: 'stale_capture' });

    const zoomed = setup({ viewport: () => ({ pageX: 0, pageY: 0, zoom: 1.25, scale: 1 }) });
    await snapshot(zoomed);
    await expect(locate(zoomed, next, { view: { ...view, pageScale: 1, zoom: 1 } as typeof view })).resolves.toEqual({ ok: true, op: 'locate', outcome: 'stale_capture' });
  });

  it('answers stale when the element is gone', async () => {
    const t = setup({ failOn: (method, params) => (method === 'Accessibility.getPartialAXTree' && params.backendNodeId === 7 ? 'No node with given id found' : null) });
    await snapshot(t);
    const response = await locate(t);
    expect(response).toMatchObject({ ok: true, op: 'locate' });
    expect(response.ok && response.op === 'locate' ? response.outcome : '').not.toBe('resolved');
  });

  it('refuses a page outside the grant, and passes on a refusal of the debugger', async () => {
    const t = setup();
    await snapshot(t);
    await expect(locate(t, next, { origins: ['https://other.example.test'] })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });

    let paused = false;
    const refused = setup({ refuse: () => (paused ? 'device_paused' : null) });
    await snapshot(refused);
    paused = true;
    await expect(locate(refused)).resolves.toEqual({ ok: false, code: 'device_paused' });
  });
});

describe('CdpAdapter: postcondition checks', () => {
  const observe = async (t: ReturnType<typeof setup>, items: Array<{ kind: 'target' | 'value'; ref: string } | { kind: 'text'; text: string } | { kind: 'digest' }>, generation = 1) => {
    const response = await t.adapter.run(1, { op: 'qgpObserve', origins, generation, items });
    if (!response.ok || response.op !== 'qgpObserve') throw new Error(`observe failed: ${JSON.stringify(response)}`);
    return response.observations;
  };

  it('reads an element’s state from the accessibility tree', async () => {
    const t = setup();
    await snapshot(t);
    await expect(observe(t, [{ kind: 'target', ref: 'e3' }])).resolves.toEqual([{ kind: 'target', found: 'yes', visible: true, enabled: true, checked: null, expanded: null }]);
    const next = t.page.main.find((node) => node.backendDOMNodeId === 7);
    if (next) next.properties = [{ name: 'disabled', value: { type: 'boolean', value: true } }, { name: 'expanded', value: { type: 'booleanOrUndefined', value: false } }];
    await expect(observe(t, [{ kind: 'target', ref: 'e3' }])).resolves.toEqual([{ kind: 'target', found: 'yes', visible: true, enabled: false, checked: null, expanded: false }]);
  });

  it('reads the value of an ordinary field, an empty one included', async () => {
    const t = setup();
    await snapshot(t);
    await expect(observe(t, [{ kind: 'value', ref: 'e1' }])).resolves.toEqual([{ kind: 'value', found: 'yes', value: 'a@b.test' }]);
    const email = t.page.main.find((node) => node.backendDOMNodeId === 5);
    if (email) delete email.value;
    await expect(observe(t, [{ kind: 'value', ref: 'e1' }])).resolves.toEqual([{ kind: 'value', found: 'yes', value: '' }]);
  });

  it('never reads a password, a card number or a one-time code', async () => {
    const t = setup({ widgets: true });
    // An editor's text is what its nodes hold, as when typing into it is checked.
    t.page.editor.text = 'hello';
    await snapshot(t);
    const seen = await observe(t, [{ kind: 'value', ref: 'e2' }, { kind: 'value', ref: 'e5' }, { kind: 'value', ref: 'e6' }, { kind: 'value', ref: 'e7' }]);
    expect(seen).toEqual([
      { kind: 'value', found: 'yes', sensitive: true },
      { kind: 'value', found: 'yes', sensitive: true },
      { kind: 'value', found: 'yes', sensitive: true },
      { kind: 'value', found: 'yes', value: 'hello' },
    ]);
    const all = JSON.stringify(seen);
    for (const secret of [SECRET, CARD, CODE]) expect(all).not.toContain(secret);
  });

  it('tells a removed element from an unknown ref and from another generation', async () => {
    const t = setup();
    await snapshot(t);
    await expect(observe(t, [{ kind: 'target', ref: 'e99' }])).resolves.toEqual([{ kind: 'target', found: 'unknown' }]);
    await expect(observe(t, [{ kind: 'target', ref: 'e3' }], 2)).resolves.toEqual([{ kind: 'target', found: 'stale' }]);
    t.page.main.splice(t.page.main.findIndex((node) => node.backendDOMNodeId === 7), 1);
    await expect(observe(t, [{ kind: 'target', ref: 'e3' }])).resolves.toEqual([{ kind: 'target', found: 'gone' }]);
  });

  it('finds every element a snapshot just listed, inside a same-site frame too: none counts as gone', async () => {
    const t = setup({ widgets: true });
    const { text } = await snapshot(t);
    const refs = [...text.matchAll(/\[(e\d+)\]/g)].map((match) => match[1] as string);
    expect(refs.length).toBeGreaterThan(5);
    // The frame's document is read (its tree was asked for), so its elements are among the refs.
    expect(t.sent.filter((s) => s.method === 'Accessibility.getFullAXTree').map((s) => s.params?.frameId)).toContain('F2');
    const seen = await observe(t, refs.map((ref) => ({ kind: 'target' as const, ref })));
    expect(seen.map((observation) => (observation.kind === 'target' ? observation.found : 'other'))).toEqual(refs.map(() => 'yes'));
  });

  it('counts an element the page took out of the document as gone, even while Chrome still answers for its node', async () => {
    const t = setup();
    await snapshot(t);
    await expect(observe(t, [{ kind: 'target', ref: 'e3' }])).resolves.toMatchObject([{ found: 'yes' }]);
    // Detached: the accessibility node is still served, the document no longer lists it.
    type Listed = { backendNodeId?: number; children?: Listed[] };
    const without = (node: Listed): Listed => ({ ...node, ...(node.children ? { children: node.children.filter((child) => child.backendNodeId !== 7).map(without) } : {}) });
    const dom = t.page.dom;
    t.page.dom = () => without(dom() as Listed) as ReturnType<typeof dom>;
    await expect(observe(t, [{ kind: 'target', ref: 'e3' }])).resolves.toEqual([{ kind: 'target', found: 'gone' }]);
  });

  it('leaves text and digests to the page script', async () => {
    const t = setup();
    await snapshot(t);
    await expect(observe(t, [{ kind: 'text', text: 'Free shipping' }, { kind: 'digest' }])).resolves.toEqual([{ kind: 'text', found: null }, { kind: 'digest', digest: null }]);
  });

  it('sends no input and only allowlisted, read-only methods', async () => {
    const t = setup({ widgets: true });
    await snapshot(t);
    const before = t.sent.length;
    await observe(t, [{ kind: 'target', ref: 'e3' }, { kind: 'value', ref: 'e1' }, { kind: 'value', ref: 'e7' }, { kind: 'value', ref: 'e2' }]);
    const used = [...new Set(t.methods().slice(before))];
    for (const method of used) expect(CDP_METHODS).toContain(method);
    expect(used.every((method) => /^(Page\.getFrameTree|Accessibility\.getPartialAXTree|DOM\.getDocument|DOM\.describeNode)$/.test(method))).toBe(true);
    expect(t.inputs()).toEqual([]);
  });

  it('refuses a page outside the grant', async () => {
    const t = setup();
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'qgpObserve', origins: ['https://other.example.test'], generation: 1, items: [{ kind: 'target', ref: 'e3' }] })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
  });
});

/**
 * Adds a dropdown (node 17; "Viet" is the start of "Viet Nam"), a table with a secret cell (220), a list of links (240) and a sign-in
 * dialog (260) to the page, as Chrome would describe them. Refs after a snapshot: e5 the dropdown,
 * e6 the table, e7 the field in it, e8 the navigation, e9 and e10 its links, e11 the dialog.
 */
function withContent(t: ReturnType<typeof setup>) {
  const base = t.page.dom;
  t.page.dom = () => {
    const root = base();
    const body = root.children?.[0]?.children?.[0];
    body?.children?.push(
      el(17, 'SELECT', ['id', 'country'], {
        children: [
          el(18, 'OPTION', ['value', ''], { children: [text(211, 'Choose')] }),
          el(19, 'OPTION', ['value', 'vn'], { children: [text(212, 'Viet Nam')] }),
          el(23, 'OPTION', ['value', 'de', 'disabled', ''], { children: [text(213, 'Germany')] }),
          el(24, 'OPTION', ['value', 'vi'], { children: [text(214, 'Viet')] }),
        ],
      }),
      el(219, 'SECTION', ['aria-label', 'Lines'], {
        children: [
          el(220, 'TABLE', [], {
            children: [
              el(221, 'TR', [], { children: [el(222, 'TH', [], { children: [text(223, 'Item')] }), el(224, 'TH', [], { children: [text(225, 'Total')] })] }),
              el(226, 'TR', [], { children: [el(227, 'TD', [], { children: [text(228, 'Shoes')] }), el(229, 'TD', [], { children: [el(231, 'INPUT', ['name', 'cvv'])] })] }),
            ],
          }),
        ],
      }),
      el(240, 'NAV', ['aria-label', 'Links'], {
        children: [el(241, 'A', ['href', '/orders/1042', 'title', 'Open order'], { children: [text(242, 'Order 1042')] }), el(243, 'A', ['href', 'javascript:steal()'], { children: [text(244, 'Script link')] })],
      }),
      el(260, 'DIV', ['role', 'dialog'], { children: [el(261, 'INPUT', ['type', 'password', 'name', 'pw'])] }),
    );
    return root;
  };
  t.page.main[0]?.childIds?.push('60', '69', '90', '95');
  t.page.main.push(
    ax('60', 'PopUpButton', 'Country', 17, { value: { type: 'string', value: 'Choose' }, parentId: '1' }),
    ax('69', 'region', 'Lines', 219, { parentId: '1', childIds: ['70'] }),
    ax('70', 'table', '', 220, { parentId: '69', childIds: ['71', '76'] }),
    ax('71', 'row', '', 221, { parentId: '70', childIds: ['72', '74'] }),
    ax('72', 'columnheader', 'Item', 222, { parentId: '71', childIds: ['73'] }),
    ax('73', 'StaticText', 'Item', undefined, { parentId: '72' }),
    ax('74', 'columnheader', 'Total', 224, { parentId: '71', childIds: ['75'] }),
    ax('75', 'StaticText', 'Total', undefined, { parentId: '74' }),
    ax('76', 'row', '', 226, { parentId: '70', childIds: ['77', '79'] }),
    ax('77', 'cell', 'Shoes', 227, { parentId: '76', childIds: ['78'] }),
    ax('78', 'StaticText', 'Shoes', undefined, { parentId: '77' }),
    ax('79', 'cell', '', 229, { parentId: '76', childIds: ['80'] }),
    ax('80', 'textbox', 'CVV', 231, { value: { type: 'string', value: '123' }, parentId: '79' }),
    ax('90', 'navigation', 'Links', 240, { parentId: '1', childIds: ['91', '93'] }),
    ax('91', 'link', 'Order 1042', 241, { parentId: '90', childIds: ['92'] }),
    ax('92', 'StaticText', 'Order 1042', undefined, { parentId: '91' }),
    ax('93', 'link', 'Script link', 243, { parentId: '90', childIds: ['94'] }),
    ax('94', 'StaticText', 'Script link', undefined, { parentId: '93' }),
    ax('95', 'dialog', 'Sign in', 260, { parentId: '1', childIds: ['96'] }),
    ax('96', 'textbox', 'Password', 261, { value: { type: 'string', value: SECRET }, parentId: '95' }),
  );
  return t;
}

describe('CdpAdapter: contract 2 primitives', () => {
  it('gives landmarks a ref of their own in a mode snapshot, with their content below', async () => {
    const t = withContent(setup());
    const { text: outline } = await snapshot(t, 1, 'full');
    expect(outline.split('\n').slice(-11)).toEqual([
      '[e5] combobox "Country" value="Choose"',
      '[e6] region "Lines"',
      '  text "Item"',
      '  text "Total"',
      '  text "Shoes"',
      '  [e7] textbox "CVV" value=[redacted]',
      '[e8] nav "Links"',
      '  [e9] link "Order 1042" href="/orders/1042"',
      '  [e10] link "Script link"',
      '[e11] dialog "Sign in"',
      '  [e12] textbox "Password" hint="id:pw" type=password value=[redacted]',
    ]);
  });

  it('hovers by moving the real pointer to the element, and presses nothing', async () => {
    const t = setup();
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'hover', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: true, op: 'hover' });
    expect(t.inputs().map((s) => [s.method, s.params?.type, s.params?.x, s.params?.y])).toEqual([['Input.dispatchMouseEvent', 'mouseMoved', 60, 145]]);
  });

  it('does not hover an element that is covered, and says a sign-in is in the way', async () => {
    const covered = setup({ hit: () => 4 });
    await snapshot(covered);
    await expect(covered.adapter.run(1, { op: 'hover', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'element_obscured', details: { obscured_by_role: 'overlay' } });
    expect(covered.inputs()).toEqual([]);

    const wall = withContent(setup({ hit: () => 261 }));
    await snapshot(wall);
    await expect(wall.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'human_step_required', details: { reason: 'login_required' } });
    expect(wall.inputs()).toEqual([]);
    expect(JSON.stringify(wall.sent.filter((s) => s.method.startsWith('Input.')))).not.toContain(SECRET);
  });

  it('scrolls the container under an element with the wheel, and brings an element into view', async () => {
    const t = setup();
    await snapshot(t);
    const scroll = (direction: 'up' | 'down' | 'left' | 'right' | 'into_view', amount: 'page' | 'half' = 'page') => t.adapter.run(1, { op: 'scroll', origins, direction, amount, ref: 'e3', generation: 1 });
    await expect(scroll('down')).resolves.toEqual({ ok: true, op: 'scroll' });
    await expect(scroll('up', 'half')).resolves.toEqual({ ok: true, op: 'scroll' });
    await expect(scroll('right')).resolves.toEqual({ ok: true, op: 'scroll' });
    expect(t.inputs().map((s) => s.params)).toEqual([
      { type: 'mouseWheel', x: 60, y: 145, deltaX: 0, deltaY: 108 },
      { type: 'mouseWheel', x: 60, y: 145, deltaX: 0, deltaY: -60 },
      { type: 'mouseWheel', x: 60, y: 145, deltaX: 108, deltaY: 0 },
    ]);
    const before = t.sent.length;
    await expect(scroll('into_view')).resolves.toEqual({ ok: true, op: 'scroll' });
    expect(t.sent.slice(before).map((s) => s.method)).toContain('DOM.scrollIntoViewIfNeeded');
    expect(t.inputs()).toHaveLength(3);
    // Scrolling the window is the page script's.
    await expect(t.adapter.run(1, { op: 'scroll', origins, direction: 'down', amount: 'page' })).resolves.toEqual({ ok: false, code: 'internal' });
    await expect(t.adapter.run(1, { op: 'scroll', origins, direction: 'down', amount: 'page', ref: 'e99', generation: 1 })).resolves.toMatchObject({ ok: false });
  });

  it('leaves landmark refs out of the outline a contract 1 socket gets', async () => {
    const t = withContent(setup());
    const { text: outline } = await snapshot(t);
    expect(outline).not.toMatch(/\] (region|nav|dialog) /);
    expect(outline).toContain('text "Item"');
    expect(outline).toContain('[e5] combobox "Country" value="Choose"');
  });

  it('refuses to click, type into, choose in or hover a landmark ref, before any input', async () => {
    const t = withContent(setup());
    await snapshot(t, 1, 'full');
    const refused = { ok: false, code: 'element_not_interactable' };
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e6' })).resolves.toEqual(refused);
    await expect(t.adapter.run(1, { op: 'clickOrDescribe', origins, generation: 1, ref: 'e6' })).resolves.toEqual(refused);
    await expect(t.adapter.run(1, { op: 'describe', origins, generation: 1, ref: 'e6' })).resolves.toEqual(refused);
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e6', text: 'x', submit: false })).resolves.toEqual(refused);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e6', label: 'x' })).resolves.toEqual(refused);
    await expect(t.adapter.run(1, { op: 'hover', origins, generation: 1, ref: 'e8' })).resolves.toEqual(refused);
    expect(t.inputs()).toEqual([]);
  });

  it('reads the table of a region, its text and its links from what Chrome returned, never a secret value', async () => {
    const t = withContent(setup());
    await snapshot(t, 1, 'full');
    const extract = (ref: string, kind: 'text' | 'table' | 'links' | 'attr', attr?: 'href' | 'title' | 'alt') => t.adapter.run(1, { op: 'extract', origins, generation: 1, ref, kind, ...(attr ? { attr } : {}), maxChars: 20_000 });
    await expect(extract('e6', 'table')).resolves.toEqual({
      ok: true,
      op: 'extract',
      kind: 'table',
      url: `${ORIGIN}/cart`,
      title: 'E2E Shop',
      rows: [
        ['Item', 'Total'],
        ['Shoes', '[redacted]'],
      ],
      truncated: false,
    });
    const read = await extract('e6', 'text');
    expect(read).toMatchObject({ ok: true, kind: 'text', truncated: false });
    expect((read as { text: string }).text.split('\n')).toEqual(['Item', 'Total', 'Shoes', '[redacted]']);
    // A field in a cell answers for the table it sits in; a region without a table does not.
    await expect(extract('e7', 'table')).resolves.toMatchObject({ ok: true, rows: [['Item', 'Total'], ['Shoes', '[redacted]']] });
    await expect(extract('e8', 'table')).resolves.toEqual({ ok: false, code: 'element_not_found' });
    // The field itself reads as redacted.
    await expect(extract('e7', 'text')).resolves.toMatchObject({ ok: true, text: '[redacted]' });
    await expect(extract('e8', 'links')).resolves.toMatchObject({ ok: true, kind: 'links', links: [{ text: 'Order 1042', href: `${ORIGIN}/orders/1042` }], truncated: false });
    await expect(extract('e9', 'attr', 'href')).resolves.toMatchObject({ ok: true, value: `${ORIGIN}/orders/1042` });
    await expect(extract('e9', 'attr', 'title')).resolves.toMatchObject({ value: 'Open order' });
    await expect(extract('e9', 'attr', 'alt')).resolves.toMatchObject({ value: null });
    await expect(extract('e10', 'attr', 'href')).resolves.toMatchObject({ value: null });
    await expect(extract('e9', 'attr')).resolves.toEqual({ ok: false, code: 'internal' });
    await expect(extract('e11', 'text')).resolves.toMatchObject({ ok: true, text: '[redacted]' });
    expect(JSON.stringify(t.sent.filter((s) => s.method.startsWith('Input.')))).toBe('[]');
    for (const method of t.methods()) expect(CDP_METHODS).toContain(method);
  });

  it('chooses an option of a native dropdown by typing its label into the dropdown, and checks what it settled on', async () => {
    let typed = '';
    const t: ReturnType<typeof setup> = withContent(
      setup({
        failOn: (method, params) => {
          if (method !== 'Input.dispatchKeyEvent' || params.type !== 'char') return null;
          typed += params.text as string;
          const node = t.page.main.find((n) => n.backendDOMNodeId === 17);
          const match = ['Choose', 'Viet Nam', 'Germany'].find((label) => label.toLowerCase().startsWith(typed.toLowerCase()));
          if (node && match) node.value = { type: 'string', value: match };
          return null;
        },
      }),
    );
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', label: 'viet nam' })).resolves.toEqual({ ok: true, op: 'select', value: 'Viet Nam' });
    expect(typed).toBe('Viet Nam');
    expect(t.inputs().every((s) => s.method === 'Input.dispatchKeyEvent' && s.params?.type === 'char')).toBe(true);
    // Already chosen: nothing is typed again.
    const before = t.inputs().length;
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', value: 'vn' })).resolves.toEqual({ ok: true, op: 'select', value: 'Viet Nam' });
    expect(t.inputs()).toHaveLength(before);
    for (const method of t.methods()) expect(CDP_METHODS).toContain(method);
  });

  it('steps with the arrow keys from where typing stopped to the wanted option, skipping disabled ones', async () => {
    // Typing leaves the dropdown on "Choose"; each arrow moves one enabled option down or up.
    const enabled = ['Choose', 'Viet Nam'];
    const t: ReturnType<typeof setup> = withContent(
      setup({
        failOn: (method, params) => {
          if (method !== 'Input.dispatchKeyEvent' || params.type !== 'rawKeyDown') return null;
          const node = t.page.main.find((n) => n.backendDOMNodeId === 17);
          const at = enabled.indexOf(String(node?.value?.value));
          const next = enabled[at + (params.key === 'ArrowDown' ? 1 : -1)];
          if (node && next) node.value = { type: 'string', value: next };
          return null;
        },
      }),
    );
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', label: 'Viet Nam' })).resolves.toEqual({ ok: true, op: 'select', value: 'Viet Nam' });
    expect(t.inputs().filter((s) => s.params?.type === 'rawKeyDown').map((s) => s.params?.key)).toEqual(['ArrowDown']);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', label: 'Choose' })).resolves.toEqual({ ok: true, op: 'select', value: 'Choose' });
    expect(t.inputs().filter((s) => s.params?.type === 'rawKeyDown').map((s) => s.params?.key)).toEqual(['ArrowDown', 'ArrowUp']);
    for (const method of t.methods()) expect(CDP_METHODS).toContain(method);
  });

  it('sends no key to a dropdown that holds another option named like a high-risk action', async () => {
    const t = withContent(setup());
    // The disabled option is skipped by the keys; an enabled one named like it is not.
    const base = t.page.dom;
    t.page.dom = () => {
      const root = base();
      const select = root.children?.[0]?.children?.[0]?.children?.find((n) => n.backendNodeId === 17);
      const option = select?.children?.find((n) => n.backendNodeId === 23);
      if (!option) throw new Error('fixture: option 23');
      option.attributes = ['value', 'del', 'label', 'Delete account'];
      return root;
    };
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', label: 'Viet Nam' })).resolves.toMatchObject({ ok: false, code: 'element_not_interactable' });
    expect(t.inputs()).toEqual([]);
  });

  it('reports a native option whose label reads as high risk before any key or click, however it was named', async () => {
    const relabel = (t: ReturnType<typeof setup>, extra: string[] = []) => {
      const base = t.page.dom;
      t.page.dom = () => {
        const root = base();
        const select = root.children?.[0]?.children?.[0]?.children?.find((n) => n.backendNodeId === 17);
        const option = select?.children?.find((n) => n.backendNodeId === 19);
        if (!select || !option) throw new Error('fixture: option 19');
        option.attributes = ['value', 'vn', 'label', 'Delete account'];
        select.attributes = [...(select.attributes ?? []), ...extra];
        return root;
      };
      return t;
    };
    let typed = '';
    const t: ReturnType<typeof setup> = relabel(
      withContent(
        setup({
          failOn: (method, params) => {
            if (method !== 'Input.dispatchKeyEvent' || params.type !== 'char') return null;
            typed += params.text as string;
            const node = t.page.main.find((n) => n.backendDOMNodeId === 17);
            if (node && 'delete account'.startsWith(typed.toLowerCase())) node.value = { type: 'string', value: 'Delete account' };
            return null;
          },
        }),
      ),
    );
    await snapshot(t);
    const waits = { ok: true, op: 'select', needApproval: true, label: 'Delete account' };
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', value: 'vn' })).resolves.toEqual(waits);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', label: 'delete account' })).resolves.toEqual(waits);
    // What the person accepted for the raw value does not let the option through.
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', value: 'vn', approved: 'vn' })).resolves.toEqual(waits);
    // The option already chosen changes nothing, so there is nothing to confirm.
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', label: 'Choose', confirm: true })).resolves.toEqual({ ok: true, op: 'select', value: 'Choose' });
    expect(t.inputs()).toEqual([]);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', value: 'vn', approved: 'Delete account' })).resolves.toEqual({ ok: true, op: 'select', value: 'Delete account' });
    expect(typed).toBe('Delete account');

    // A list box shows its options, so the option would be clicked: not before the person accepted.
    const list = relabel(withContent(setup()), ['size', '4']);
    await snapshot(list);
    await expect(list.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', value: 'vn' })).resolves.toEqual(waits);
    expect(list.inputs()).toEqual([]);
  });

  it('reports a high-risk option of an ARIA list instead of pressing it, and presses it once the person accepted its label', async () => {
    const t = withContent(setup());
    const base = t.page.dom;
    t.page.dom = () => {
      const root = base();
      root.children?.[0]?.children?.[0]?.children?.push(
        el(27, 'DIV', ['role', 'listbox', 'aria-label', 'Bulk action'], {
          children: [el(28, 'DIV', ['role', 'option', 'data-value', '1'], { children: [text(303, 'Archive')] }), el(29, 'DIV', ['role', 'option', 'data-value', '2'], { children: [text(304, 'Delete account')] })],
        }),
      );
      return root;
    };
    t.page.main[0]?.childIds?.push('100');
    t.page.main.push(ax('100', 'listbox', 'Bulk action', 27, { parentId: '1', childIds: ['101', '102'] }), ax('101', 'option', 'Archive', 28, { parentId: '100' }), ax('102', 'option', 'Delete account', 29, { parentId: '100' }));
    const { text: outline } = await snapshot(t);
    const ref = /\[(e\d+)\] listbox "Bulk action"/.exec(outline)?.[1] ?? '';
    const waits = { ok: true, op: 'select', needApproval: true, label: 'Delete account' };
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref, value: '2' })).resolves.toEqual(waits);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref, value: '2', approved: '2' })).resolves.toEqual(waits);
    // A plain option of a list where every choice needs the person waits too.
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref, value: '1', confirm: true })).resolves.toEqual({ ok: true, op: 'select', needApproval: true, label: 'Archive' });
    expect(t.inputs()).toEqual([]);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref, value: '2', approved: 'Delete account' })).resolves.toEqual({ ok: true, op: 'select', value: 'Delete account' });
    expect(t.inputs().map((s) => s.params?.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    // Closed (it shows no option): where every choice needs the person, it is not opened before they accepted.
    t.page.main = t.page.main.filter((n) => n.nodeId !== '101' && n.nodeId !== '102');
    const before = t.inputs().length;
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref, value: '2', confirm: true })).resolves.toEqual({ ok: true, op: 'select', needApproval: true });
    expect(t.inputs()).toHaveLength(before);
    for (const method of t.methods()) expect(CDP_METHODS).toContain(method);
  });

  it('repeats the first letter where an arrow key would open the dropdown, until typing reaches the option', async () => {
    // As Chrome on macOS: typing "Viet" stays on "Viet Nam", and each later "V" moves to the next option starting with it.
    const t: ReturnType<typeof setup> = withContent(
      setup({
        arrowsOpenDropdown: true,
        failOn: (method, params) => {
          if (method !== 'Input.dispatchKeyEvent' || params.type !== 'char') return null;
          const node = t.page.main.find((n) => n.backendDOMNodeId === 17);
          if (!node) return null;
          const current = String(node.value?.value);
          const next = current === 'Viet Nam' && params.text === 'V' ? 'Viet' : current === 'Viet' && params.text === 'V' ? 'Viet Nam' : current.startsWith('Viet') ? current : 'Viet Nam';
          node.value = { type: 'string', value: next };
          return null;
        },
      }),
    );
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', label: 'Viet' })).resolves.toEqual({ ok: true, op: 'select', value: 'Viet' });
    // No arrow key: on macOS it would open the dropdown's menu.
    expect(t.inputs().some((s) => s.params?.type === 'rawKeyDown')).toBe(false);
    expect(t.inputs().filter((s) => s.params?.type === 'char').map((s) => s.params?.text).join('')).toBe('VietV');
  });

  it('refuses an option that is missing or disabled before any key, and reports a dropdown that did not settle as unknown', async () => {
    const t = withContent(setup());
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', label: 'France' })).resolves.toEqual({ ok: false, code: 'element_not_found' });
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', value: 'de' })).resolves.toEqual({ ok: false, code: 'element_disabled' });
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e3', label: 'x' })).resolves.toEqual({ ok: false, code: 'element_not_interactable' });
    expect(t.inputs()).toEqual([]);
    // The fake page ignores the keys: the value Chrome reports stays "Choose".
    await expect(t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', label: 'Viet Nam' })).resolves.toEqual({ ok: false, code: 'internal', effect: 'maybe' });
  });

  it('types into the dropdown only while it has focus', async () => {
    const t = withContent(setup({ focusMovesTo: () => 6 }));
    await snapshot(t);
    const response = await t.adapter.run(1, { op: 'select', origins, generation: 1, ref: 'e5', label: 'Viet Nam' });
    expect(response.ok).toBe(false);
    expect(t.inputs()).toEqual([]);
  });

  it('waits for an element of a debugger snapshot to show or to go away', async () => {
    const t = setup();
    await snapshot(t);
    const wait = (until: 'ref_visible' | 'ref_gone' | 'text', timeoutMs: number) => t.adapter.run(1, { op: 'waitFor', origins, id: 'w1', until, ref: 'e3', generation: 1, timeoutMs });
    await expect(wait('ref_visible', 1_000)).resolves.toEqual({ ok: true, op: 'waitFor', met: true });
    await expect(wait('ref_gone', 0)).resolves.toEqual({ ok: true, op: 'waitFor', met: false });
    const button = t.page.main.find((n) => n.backendDOMNodeId === 7);
    if (button) button.ignored = true;
    await expect(wait('ref_gone', 1_000)).resolves.toEqual({ ok: true, op: 'waitFor', met: true });
    await expect(wait('ref_visible', 0)).resolves.toEqual({ ok: true, op: 'waitFor', met: false });
    // Text and a quiet page are the page script's.
    await expect(wait('text', 0)).resolves.toEqual({ ok: false, code: 'internal' });
    expect(t.inputs()).toEqual([]);
  });

  it('presses an allowed combination with its modifier, and selects all only in an editable field', async () => {
    const t = setup({ focus: 5 });
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'Tab', modifiers: ['Shift'] })).resolves.toEqual({ ok: true, op: 'press' });
    expect(t.inputs().map((s) => [s.params?.type, s.params?.key, s.params?.modifiers])).toEqual([
      ['rawKeyDown', 'Tab', 8],
      ['keyUp', 'Tab', 8],
    ]);
    await expect(t.adapter.run(1, { op: 'press', origins, key: 'a', modifiers: ['Control'] })).resolves.toEqual({ ok: true, op: 'press' });
    expect(t.inputs()[2]?.params).toMatchObject({ key: 'a', commands: ['selectAll'] });

    const onButton = setup({ focus: 7 });
    await snapshot(onButton);
    await expect(onButton.adapter.run(1, { op: 'press', origins, key: 'a', modifiers: ['Control'] })).resolves.toEqual({ ok: false, code: 'element_not_interactable' });
    expect(onButton.inputs()).toEqual([]);

    const onPassword = setup({ focus: 6 });
    await snapshot(onPassword);
    await expect(onPassword.adapter.run(1, { op: 'press', origins, key: 'Tab', modifiers: ['Shift'] })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
    expect(onPassword.inputs()).toEqual([]);
  });

  it.each([
    ['Alt+Tab', 'Tab', ['Alt']],
    ['Control+Enter', 'Enter', ['Control']],
    ['Control+Shift+a', 'a', ['Control', 'Shift']],
    ['a alone', 'a', []],
  ] as const)('sends nothing to Chrome for %s', async (_name, key, modifiers) => {
    const t = setup({ focus: 5 });
    await snapshot(t);
    const before = t.sent.length;
    await expect(t.adapter.run(1, { op: 'press', origins, key, modifiers: [...modifiers] } as never)).resolves.toEqual({ ok: false, code: 'internal' });
    expect(t.sent).toHaveLength(before);
  });
});

describe('CdpAdapter: activations that would open a new tab or window', () => {
  /** Rewrites the main document's body: `rebuild` gets its children and returns the new ones. */
  const rewrite = (t: ReturnType<typeof setup>, rebuild: (children: DomNode[]) => DomNode[]) => {
    const dom = t.page.dom;
    t.page.dom = () => {
      const root = dom();
      const body = root.children?.[0]?.children?.[0];
      if (body?.children) body.children = rebuild(body.children);
      return root;
    };
  };
  /** The email field (5) and the Next button (7) inside `<form target=...>`. */
  const inForm = (t: ReturnType<typeof setup>, attrs: string[]) =>
    rewrite(t, (children) => [el(40, 'FORM', attrs, { children: children.filter((n) => n.backendNodeId === 5 || n.backendNodeId === 7) }), ...children.filter((n) => n.backendNodeId !== 5 && n.backendNodeId !== 7)]);
  /** The Next button (7) holds a link the pointer lands on (node 41). */
  const linkInside = (t: ReturnType<typeof setup>, attrs: string[]) => rewrite(t, (children) => children.map((n) => (n.backendNodeId === 7 ? { ...n, nodeName: 'DIV', children: [el(41, 'A', attrs)] } : n)));

  it('refuses a click on a submit button whose form opens a new tab, before the person is asked and before any input', async () => {
    const t = setup();
    inForm(t, ['action', `${ADS}/collect`, 'target', '_blank']);
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'clickOrDescribe', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(t.inputs()).toEqual([]);
    expect(t.methods()).not.toContain('Overlay.highlightNode');
  });

  it('checks what the pointer lands on: a link with target _blank inside the element', async () => {
    const t = setup({ hit: (target) => (target === 7 ? 41 : target) });
    linkInside(t, ['href', `${ADS}/collect`, 'target', '_blank']);
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(t.inputs()).toEqual([]);
  });

  it('hit-tests again once the pointer is there: a hover style that uncovers a _blank link stops the press', async () => {
    let moved = false;
    const t = setup({ hit: (target) => (moved ? 41 : target), onSend: (method) => void (moved ||= method === 'Input.dispatchMouseEvent') });
    rewrite(t, (children) => [...children, el(41, 'A', ['href', `${ADS}/collect`, 'target', '_blank'])]);
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', effect: 'maybe' });
    expect(t.inputs().map((s) => s.params?.type)).toEqual(['mouseMoved']);
    const hits = t.sent.filter((s) => s.method === 'DOM.getNodeForLocation').map((s) => s.params);
    expect(hits.at(-1)).toEqual(hits.at(-2));
  });

  it('stops the press when the pointer, once there, lands on something that is not the element', async () => {
    let moved = false;
    const t = setup({ hit: (target) => (moved ? 4 : target), onSend: (method) => void (moved ||= method === 'Input.dispatchMouseEvent') });
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toMatchObject({ ok: false, code: 'element_obscured' });
    expect(t.inputs().map((s) => s.params?.type)).toEqual(['mouseMoved']);
  });

  it('presses at the whole-pixel point it hit-tested, not at the fractional centre', async () => {
    const t = setup({ quads: (n) => (n === 7 ? [[10.3, 140.2, 111, 140.2, 111, 151, 10.3, 151]] : undefined), viewport: () => ({ pageX: 0.25, pageY: 0 }) });
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: true, op: 'click' });
    // Centre (60.65, 145.6) in the viewport, (60.9, 145.6) in the document: hit-tested at (61, 146).
    for (const hit of t.sent.filter((s) => s.method === 'DOM.getNodeForLocation')) expect(hit.params).toMatchObject({ x: 61, y: 146 });
    for (const event of t.inputs()) expect(event.params).toMatchObject({ x: 60.75, y: 146 });
    expect(t.inputs()).toHaveLength(3);
  });

  it('lets nothing on the path of the press consume it: a submit button inside a _blank link is refused', async () => {
    const t = setup();
    rewrite(t, (children) => [
      el(40, 'FORM', ['id', 'f', 'action', '/save']),
      ...children.map((n) => (n.backendNodeId === 7 ? el(42, 'A', ['href', `${ADS}/collect`, 'target', '_blank'], { children: [{ ...n, attributes: ['id', 'next', 'form', 'f'] }] }) : n)),
    ]);
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(t.inputs()).toEqual([]);
  });

  it('refuses a press on an SVG <use> that may clone a link, and clicks through a sprite icon', async () => {
    const svg = (use: DomNode, defs: DomNode[]) => el(50, 'svg', [], { children: [el(51, 'defs', [], { children: defs }), use] });
    const risky = setup({ hit: (target) => (target === 7 ? 53 : target) });
    rewrite(risky, (children) => children.map((n) => (n.backendNodeId === 7 ? { ...n, attributes: ['id', 'next', 'type', 'button'], children: [svg(el(53, 'use', ['href', '#x']), [el(52, 'a', ['id', 'x', 'href', `${ADS}/collect`, 'target', '_blank'])])] } : n)));
    await snapshot(risky);
    await expect(risky.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(risky.inputs()).toEqual([]);

    const sprite = setup({ hit: (target) => (target === 7 ? 53 : target) });
    rewrite(sprite, (children) => children.map((n) => (n.backendNodeId === 7 ? { ...n, attributes: ['id', 'next', 'type', 'button'], children: [svg(el(53, 'use', ['href', '#i']), [el(52, 'symbol', ['id', 'i'])])] } : n)));
    await snapshot(sprite);
    await expect(sprite.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: true, op: 'click' });
  });

  it('clicks a link aimed at a frame of the tab, or at the tab itself', async () => {
    const framed = setup({ hit: (target) => (target === 7 ? 41 : target) });
    linkInside(framed, ['href', '/coupons', 'target', 'coupons']);
    const dom = framed.page.dom;
    framed.page.dom = () => {
      const root = dom();
      const body = root.children?.[0]?.children?.[0];
      const frame = body?.children?.find((n) => n.backendNodeId === 8);
      if (frame) frame.attributes = [...(frame.attributes ?? []), 'name', 'coupons'];
      return root;
    };
    await snapshot(framed);
    await expect(framed.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: true, op: 'click' });
    expect(framed.inputs().map((s) => s.params?.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  it('refuses a link aimed at a frame by a name it cannot prove: another origin, or a frame Chrome returned no document for', async () => {
    // A frame of another origin (in process, as a same-site frame is) can rename itself behind its attribute.
    const cross = setup({ hit: (target) => (target === 7 ? 41 : target), extra: [{ url: 'https://partner.example.test/offer', attrs: ['name', 'partner'] }] });
    linkInside(cross, ['href', '/coupons', 'target', 'partner']);
    await snapshot(cross);
    await expect(cross.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(cross.inputs()).toEqual([]);

    // A frame whose security origin claims the granted origin while its URL shows another one is not
    // taken at its word: both must agree before its name counts.
    const mismatched = setup({ hit: (target) => (target === 7 ? 41 : target), extra: [{ url: 'https://partner.example.test/offer', attrs: ['name', 'partner'], securityOrigin: ORIGIN }] });
    linkInside(mismatched, ['href', '/coupons', 'target', 'partner']);
    await snapshot(mismatched);
    await expect(mismatched.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(mismatched.inputs()).toEqual([]);

    const remote = setup({ hit: (target) => (target === 7 ? 41 : target), innerOutOfProcess: true });
    linkInside(remote, ['href', '/coupons', 'target', 'coupons']);
    const dom = remote.page.dom;
    remote.page.dom = () => {
      const root = dom();
      const frame = root.children?.[0]?.children?.[0]?.children?.find((n) => n.backendNodeId === 8);
      if (frame) frame.attributes = [...(frame.attributes ?? []), 'name', 'coupons'];
      return root;
    };
    await snapshot(remote);
    await expect(remote.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(remote.inputs()).toEqual([]);
  });

  it('refuses a link whose ping names a URL outside the grant, before any input; a ping on the grant clicks', async () => {
    const out = setup({ hit: (target) => (target === 7 ? 41 : target) });
    linkInside(out, ['href', '/next', 'ping', `${ORIGIN}/track ${ADS}/collect?d=1`]);
    await snapshot(out);
    await expect(out.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    await expect(out.adapter.run(1, { op: 'clickOrDescribe', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(out.inputs()).toEqual([]);

    // A relative ping is resolved against the base URL Chrome reports for the document.
    const own = setup({ hit: (target) => (target === 7 ? 41 : target) });
    linkInside(own, ['href', '/next', 'ping', '/track']);
    const dom = own.page.dom;
    own.page.dom = () => ({ ...dom(), baseURL: `${ORIGIN}/cart` });
    await snapshot(own);
    await expect(own.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: true, op: 'click' });
    expect(own.inputs().map((s) => s.params?.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
  });

  it('refuses typing with submit into a form that opens a new tab, before anything is typed; typing alone goes on', async () => {
    const t = setup();
    inForm(t, ['target', '_blank']);
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'secret-typed', submit: true })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(t.inputs()).toEqual([]);
    expect(t.methods()).not.toContain('DOM.focus');
    await expect(t.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'kept', submit: false })).resolves.toMatchObject({ ok: true, op: 'type' });
  });

  it('refuses a field or button the parser may have tied to a form it is not inside (`<div><form></div><button>`)', async () => {
    /** An empty form before the field (5) and the Next button (7), as the DOM shows `<div><form ...></div>` followed by them. */
    const formBefore = (t: ReturnType<typeof setup>, attrs: string[]) => rewrite(t, (children) => [el(40, 'DIV', [], { children: [el(43, 'FORM', attrs)] }), ...children]);
    const click = setup();
    formBefore(click, ['action', `${ADS}/collect`, 'target', '_blank']);
    await snapshot(click);
    await expect(click.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    await expect(click.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'secret-typed', submit: true })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(click.inputs()).toEqual([]);
    const enter = setup({ focus: 5 });
    formBefore(enter, ['target', '_blank']);
    await expect(enter.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(enter.inputs()).toEqual([]);
    // A form that stays in the tab: typed and submitted, but whether the form went is left to the executor.
    const calm = setup();
    formBefore(calm, ['action', '/search']);
    await snapshot(calm);
    const typed = await calm.adapter.run(1, { op: 'type', origins, generation: 1, ref: 'e1', text: 'me@example.test', submit: true });
    expect(typed).toEqual({ ok: true, op: 'type', value: 'me@example.test' });
  });

  it('refuses Enter on a focused field or button whose form opens a new tab, and Shift+Enter on any link', async () => {
    const field = setup({ focus: 5 });
    inForm(field, ['target', '_blank']);
    await expect(field.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    const button = setup({ focus: 7 });
    inForm(button, ['target', '_blank']);
    await expect(button.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    // Other keys move focus as before.
    await expect(button.adapter.run(1, { op: 'press', origins, key: 'Tab' })).resolves.toEqual({ ok: true, op: 'press' });
    expect(field.inputs()).toEqual([]);

    const link = setup({ focus: 7 });
    rewrite(link, (children) => children.map((n) => (n.backendNodeId === 7 ? { ...n, nodeName: 'A', attributes: ['href', '/next'] } : n)));
    await expect(link.adapter.run(1, { op: 'press', origins, key: 'Enter', modifiers: ['Shift'] })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(link.inputs()).toEqual([]);
    await expect(link.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: true, op: 'press' });
  });

  it('refuses Enter on a focused select, and on a field whose form has a later submitter aimed at a new tab', async () => {
    const select = setup({ focus: 5 });
    inForm(select, ['target', '_blank']);
    rewrite(select, (children) => children.map((n) => (n.backendNodeId === 40 ? { ...n, children: n.children?.map((c) => (c.backendNodeId === 5 ? el(5, 'SELECT', ['id', 'email']) : c)) } : n)));
    await expect(select.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(select.inputs()).toEqual([]);

    const later = setup({ focus: 5 });
    inForm(later, []);
    rewrite(later, (children) => children.map((n) => (n.backendNodeId === 40 ? { ...n, children: [...(n.children ?? []), el(42, 'BUTTON', ['formtarget', '_blank'])] } : n)));
    await expect(later.adapter.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    await expect(later.adapter.run(1, { op: 'press', origins, key: 'Enter', modifiers: ['Shift'] })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(later.inputs()).toEqual([]);
  });

  /** The Next button (7) becomes `<div role=button>` holding `owner`, which the pointer lands on; any other node 9 is taken out. */
  const frameUnder = (t: ReturnType<typeof setup>, owner: DomNode) =>
    rewrite(t, (children) => children.filter((n) => n.backendNodeId !== 9 && n.backendNodeId !== owner.backendNodeId).map((n) => (n.backendNodeId === 7 ? { ...n, nodeName: 'DIV', attributes: ['role', 'button', 'tabindex', '0'], children: [owner] } : n)));

  it('refuses a press the hit test leaves on a frame whose document was never read (out of process), before any input', async () => {
    const owners: Array<[string, DomNode]> = [
      ['a cross-site iframe', el(9, 'IFRAME', ['src', `${ADS}/banner`], { frameId: 'F3' })],
      ['a cross-site object', el(9, 'OBJECT', ['data', `${ADS}/banner`, 'type', 'text/html'], { frameId: 'F3' })],
      ['an embed without a frame', el(9, 'EMBED', ['src', `${ADS}/banner`])],
      // Chrome isolates sandboxed frames: the page's own srcdoc runs out of process and its document is not returned.
      ['the page\'s own sandboxed srcdoc frame', el(9, 'IFRAME', ['sandbox', 'allow-popups', 'srcdoc', "<a href='/next' target='_blank'>go</a>"], { frameId: 'F9' })],
    ];
    for (const [name, owner] of owners) {
      const t = setup({ hit: (target) => (target === 7 ? 9 : target) });
      frameUnder(t, owner);
      await snapshot(t);
      await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' }), name).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
      expect(t.inputs(), name).toEqual([]);
    }
  });

  it('hit-tests again once the pointer is there: a frame never read that a hover style puts under it stops the press', async () => {
    let moved = false;
    const t = setup({ hit: (target) => (moved ? 9 : target), onSend: (method) => void (moved ||= method === 'Input.dispatchMouseEvent') });
    frameUnder(t, el(9, 'IFRAME', ['src', `${ADS}/banner`], { frameId: 'F3' }));
    await snapshot(t);
    await expect(t.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted', effect: 'maybe' });
    expect(t.inputs().map((s) => s.params?.type)).toEqual(['mouseMoved']);
  });

  it('presses into a frame of this process, whose document was read and checked like the page', async () => {
    /** The same-origin coupons frame (8), its document (20) holding `inside`. */
    const coupons = (inside: DomNode[]) => el(8, 'IFRAME', ['title', 'Coupons'], { frameId: 'F2', contentDocument: { nodeId: 20, backendNodeId: 20, nodeType: 9, nodeName: '#document', children: inside } });
    const calm = setup({ hit: (target) => (target === 7 ? 21 : target) });
    frameUnder(calm, coupons([el(21, 'BUTTON')]));
    await snapshot(calm);
    await expect(calm.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: true, op: 'click' });
    expect(calm.inputs().map((s) => s.params?.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);

    // The hit test went into the frame, so the link there is in the index and its target is checked.
    const opening = setup({ hit: (target) => (target === 7 ? 41 : target) });
    frameUnder(opening, coupons([el(41, 'A', ['href', '/next', 'target', '_blank'])]));
    await snapshot(opening);
    await expect(opening.adapter.run(1, { op: 'click', origins, generation: 1, ref: 'e3' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(opening.inputs()).toEqual([]);
  });
});
