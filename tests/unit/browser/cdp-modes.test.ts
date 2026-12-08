import { CdpAdapter, MAX_MEASURED } from '@/browser/adapters/cdp/cdp-adapter';
import { CDP_METHODS, CdpClient, type DebuggerApi } from '@/browser/adapters/cdp/cdp-client';
import type { AXNode, DomNode } from '@/browser/adapters/cdp/cdp-outline';
import type { ImageCodec } from '@/browser/adapters/cdp/screenshot';
import type { DriverRequest } from '@/browser/adapters/page-driver';
import { OVERLAY_HOST_ID } from '@/browser/indicator/overlay-view';
import { ORIGIN } from './fixtures';

const SECRET = 'hunter2-cdp-secret';
const paragraph = 'Connected browsing lets an agent read and use the pages a person opened for it, one step at a time.';

const text = (backendNodeId: number, nodeValue: string): DomNode => ({ nodeId: backendNodeId, backendNodeId, nodeType: 3, nodeName: '#text', nodeValue });
const el = (backendNodeId: number, nodeName: string, attributes: string[] = [], children: DomNode[] = []): DomNode => ({ nodeId: backendNodeId, backendNodeId, nodeType: 1, nodeName, attributes, children });
const prop = (name: string, value: unknown) => ({ name, value: { type: 'boolean', value } });
const ax = (nodeId: string, role: string, name: string, backend: number | undefined, childIds: string[] = [], extra: Partial<AXNode> = {}): AXNode => ({
  nodeId,
  ignored: false,
  role: { type: 'role', value: role },
  name: { type: 'computedString', value: name },
  ...(backend !== undefined ? { backendDOMNodeId: backend } : {}),
  childIds,
  ...extra,
});

interface PageState {
  /** The dialog (nodes 70 and 71) is open. */
  dialog: boolean;
  /** What the email field holds. */
  email: string;
  /** The "More" button's menu is open (node 55 appears). */
  menu: boolean;
  paragraphs: number;
  /** Backend ids Chrome places below the fold. */
  offscreen: Set<number>;
  /** Backend ids that are not rendered: Chrome cannot compute their quads. */
  unrendered: Set<number>;
  /** The id of an element under <html> shaped like the extension's indicator (nodes 90 to 94), or null for none. */
  indicator: string | null;
}

/** The indicator's status line and buttons, as its closed shadow root shows them to Chrome. */
const INDICATOR_TEXT = ['Dewee · AI is controlling this tab', 'Researcher · Active', 'Pause', 'Stop'];

/** A page as Chrome describes it: navigation, main content with look-alike row buttons and a form, a footer and a dialog. */
function describe_(state: PageState) {
  const paragraphIds = Array.from({ length: state.paragraphs }, (_, i) => 200 + i * 2);
  const dom: DomNode = {
    nodeId: 1,
    backendNodeId: 1,
    nodeType: 9,
    nodeName: '#document',
    children: [
      el(2, 'HTML', [], [
        el(3, 'BODY', [], [
          el(10, 'NAV', ['aria-label', 'Primary'], [el(11, 'A', ['href', '/home#top']), el(12, 'A', ['href', '/reset?token=abc123secret'])]),
          el(20, 'MAIN', [], [
            el(21, 'H1'),
            ...paragraphIds.map((id) => el(id, 'P', [], [text(id + 1, paragraph)])),
            el(30, 'TR', [], [el(31, 'TD', [], [text(35, 'Invoice #1041')]), el(32, 'BUTTON'), el(33, 'BUTTON', ['class', 'btn'], [el(34, 'I', ['class', 'fa fa-trash'])])]),
            el(40, 'TR', [], [el(41, 'TD', [], [text(45, 'Invoice #1042')]), el(42, 'BUTTON'), el(43, 'BUTTON', ['class', 'btn'], [el(44, 'I', ['class', 'fa fa-trash'])])]),
            el(50, 'INPUT', ['type', 'password', 'name', 'password']),
            el(51, 'INPUT', ['type', 'email', 'name', 'email']),
            el(52, 'INPUT', ['type', 'text', 'name', 'ma_otp']),
            el(54, 'BUTTON', ['id', 'more']),
            ...(state.menu ? [el(55, 'BUTTON', ['role', 'menuitem'])] : []),
          ]),
          el(60, 'FOOTER', [], [el(61, 'A', ['href', 'https://legal.example.test/terms'])]),
          ...(state.dialog ? [el(70, 'DIV', ['role', 'dialog', 'aria-label', 'Remove invoice?'], [el(71, 'BUTTON'), el(72, 'BUTTON')])] : []),
        ]),
        // The indicator mounts its host on <html>, with everything else in a closed shadow root.
        ...(state.indicator === null ? [] : [{ ...el(90, 'DIV', ['id', state.indicator]), shadowRoots: [{ nodeId: 91, backendNodeId: 91, nodeType: 11, nodeName: '#document-fragment', children: [el(92, 'DIV'), el(93, 'BUTTON'), el(94, 'BUTTON')] }] }]),
      ]),
    ],
  };
  // Chrome takes a table without header cells for layout and names its rows and cells accordingly.
  const row = (id: number, name: string, layout = false): AXNode[] => [
    ax(`${id}`, layout ? 'LayoutTableRow' : 'row', '', id, [`${id + 1}`, `${id + 2}`, `${id + 3}`]),
    ax(`${id + 1}`, layout ? 'LayoutTableCell' : 'cell', name, id + 1, [`${id + 5}`]),
    ax(`${id + 5}`, 'StaticText', name, undefined),
    ax(`${id + 2}`, 'button', 'Edit', id + 2),
    ax(`${id + 3}`, 'button', '', id + 3),
  ];
  const nodes: AXNode[] = [
    ax('1', 'RootWebArea', 'Invoices', 1, ['10', '20', '60', ...(state.dialog ? ['70'] : []), ...(state.indicator === null ? [] : ['90'])]),
    ax('10', 'navigation', 'Primary', 10, ['11', '12']),
    ax('11', 'link', 'Home', 11),
    ax('12', 'link', 'Reset password', 12),
    ax('20', 'main', '', 20, ['21', ...paragraphIds.map(String), '30', '40', '50', '51', '52', '54', ...(state.menu ? ['55'] : [])]),
    ax('21', 'heading', 'Open invoices', 21, [], { properties: [{ name: 'level', value: { type: 'integer', value: 1 } }] }),
    ...paragraphIds.flatMap((id) => [ax(`${id}`, 'paragraph', '', id, [`${id + 1}`]), ax(`${id + 1}`, 'StaticText', paragraph, undefined)]),
    ...row(30, 'Invoice #1041'),
    ...row(40, 'Invoice #1042', true),
    ax('50', 'textbox', 'Password', 50, [], { value: { type: 'string', value: SECRET } }),
    ax('51', 'textbox', 'Email', 51, [], { value: { type: 'string', value: state.email }, properties: [prop('required', true)] }),
    ax('52', 'textbox', 'Mã OTP', 52, [], { value: { type: 'string', value: '492817' } }),
    ax('54', 'button', 'More', 54, [], { properties: [prop('expanded', state.menu)] }),
    ...(state.menu ? [ax('55', 'menuitem', 'Export', 55)] : []),
    ax('60', 'contentinfo', '', 60, ['61']),
    ax('61', 'link', 'Terms', 61),
    ...(state.dialog ? [ax('70', 'dialog', 'Remove invoice?', 70, ['71', '72'], { properties: [prop('modal', true)] }), ax('71', 'button', 'Remove', 71), ax('72', 'button', 'Cancel', 72, [], { properties: [prop('disabled', true)] })] : []),
    ...(state.indicator === null
      ? []
      : [ax('90', 'generic', '', 90, ['92', '93', '94']), ax('92', 'status', `${INDICATOR_TEXT[0]} ${INDICATOR_TEXT[1]}`, 92), ax('93', 'button', 'Pause', 93), ax('94', 'button', 'Stop', 94)]),
  ];
  const parents = new Map<string, string>();
  for (const node of nodes) for (const child of node.childIds ?? []) parents.set(child, node.nodeId);
  return { dom, nodes: nodes.map((node) => ({ ...node, ...(parents.has(node.nodeId) ? { parentId: parents.get(node.nodeId) } : {}) })) };
}

function setup(initial: Partial<PageState> = {}) {
  const state: PageState = { dialog: true, email: 'ada@example.test', menu: false, paragraphs: 30, offscreen: new Set([60, 61]), unrendered: new Set(), indicator: null, ...initial };
  let url = `${ORIGIN}/invoices`;
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const reply = (method: string, params: Record<string, unknown> = {}): unknown => {
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'F1', url } } };
      case 'DOM.getDocument':
        return { root: describe_(state).dom };
      case 'Accessibility.getFullAXTree':
        return { nodes: describe_(state).nodes };
      case 'DOM.getContentQuads': {
        const backend = params.backendNodeId as number;
        if (state.unrendered.has(backend)) throw new Error('Could not compute content quads.');
        const top = state.offscreen.has(backend) ? 5000 : 40;
        return { quads: [[10, top, 110, top, 110, top + 20, 10, top + 20]] };
      }
      case 'Accessibility.getPartialAXTree': {
        // One node, as Chrome answers for an element an action looks up by its ref.
        const node = describe_(state).nodes.find((candidate) => candidate.backendDOMNodeId === params.backendNodeId);
        if (!node) throw new Error('No node with given id found');
        return { nodes: [node] };
      }
      case 'Page.getLayoutMetrics':
        return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 }, cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 } };
      default:
        return {};
    }
  };
  const debuggerApi: DebuggerApi = {
    attach: vi.fn(async () => undefined),
    detach: vi.fn(async () => undefined),
    sendCommand: vi.fn(async (_target, method, params) => {
      sent.push({ method, params });
      return reply(method, params);
    }),
    onDetach: { addListener: () => undefined },
  };
  const codec: ImageCodec = { decode: async () => ({ width: 1, height: 1 }), encode: async () => new Uint8Array(1) };
  const adapter = new CdpAdapter({ client: new CdpClient({ debugger: debuggerApi, check: async () => null }), codec, now: () => 1000 });
  const run = (request: Partial<Extract<DriverRequest, { op: 'snapshot' }>> = {}) => adapter.run(1, { op: 'snapshot', origins: [ORIGIN], generation: 1, maxChars: 200_000, mode: 'interactive', ...request });
  const snap = async (request: Partial<Extract<DriverRequest, { op: 'snapshot' }>> = {}) => {
    const response = await run(request);
    if (!response.ok || response.op !== 'snapshot') throw new Error(`snapshot failed: ${JSON.stringify(response)}`);
    return response;
  };
  return { adapter, state, sent, run, snap, methods: () => sent.map((s) => s.method), setUrl: (next: string) => (url = next) };
}

const refOf = (outline: string, needle: string): string => {
  const ref = outline.split('\n').find((l) => l.includes(needle))?.match(/\[(e\d+)\]/)?.[1];
  if (!ref) throw new Error(`no ref for ${needle} in\n${outline}`);
  return ref;
};
const controlRefs = (outline: string) => [...outline.matchAll(/\[(e\d+)\] (?!nav|main|dialog|form|region|banner|contentinfo|aside|search)/g)].map((m) => m[1]);

describe('CdpAdapter: snapshot modes', () => {
  it('writes the interactive outline under landmarks, with state, short link addresses and hints', async () => {
    const t = setup();
    const result = await t.snap();
    expect(result).toMatchObject({ mode: 'interactive', url: `${ORIGIN}/invoices`, title: 'Invoices' });
    expect(result.text.split('\n')).toEqual([
      '[e1] nav "Primary"',
      '  [e2] link "Home" href="/home"',
      expect.stringMatching(/^ {2}\[e3\] link "Reset password" href="\/reset[^"]*"$/),
      '[e4] main',
      '  heading "Open invoices" level=1',
      '  [e5] button "Edit" hint="in:Invoice #1041"',
      '  [e6] button "" hint="icon:trash in:Invoice #1041"',
      '  [e7] button "Edit" hint="in:Invoice #1042"',
      '  [e8] button "" hint="icon:trash in:Invoice #1042"',
      '  [e9] textbox "Password" type=password value=[redacted]',
      '  [e10] textbox "Email" value="ada@example.test" required',
      '  [e11] textbox "Mã OTP" value=[redacted]',
      '  [e12] button "More" collapsed',
      '[e13] contentinfo',
      '  [e14] link "Terms" href="https://legal.example.test/terms"',
      '[e15] dialog "Remove invoice?" modal',
      '  [e16] button "Remove"',
      '  [e17] button "Cancel" disabled',
    ]);
    expect(result.text).not.toContain('abc123secret');
    // Nothing had to be measured: the outline fits and the whole page was asked for.
    expect(t.methods()).not.toContain('DOM.getContentQuads');
  });

  it('is at least 70% shorter than full and keeps every control and the dialog', async () => {
    const t = setup();
    const full = await t.snap({ mode: 'full' });
    const interactive = await t.snap();
    expect(full.mode).toBe('full');
    expect(full.text).toContain(`text "${paragraph}"`);
    expect(interactive.text.length).toBeLessThanOrEqual(full.text.length * 0.3);
    expect(controlRefs(interactive.text)).toEqual(controlRefs(full.text));
    expect(controlRefs(interactive.text)).toHaveLength(13);
  });

  it('never prints a secret value, in any mode', async () => {
    const t = setup();
    for (const mode of ['interactive', 'full', 'read', 'outline', 'delta'] as const) {
      const { text: outline } = await t.snap({ mode });
      expect(outline).not.toContain(SECRET);
      expect(outline).not.toContain('492817');
    }
  });

  it('reads the main content as text and lists its headings', async () => {
    const t = setup({ paragraphs: 2 });
    const read = await t.snap({ mode: 'read' });
    expect(read.mode).toBe('read');
    expect(read.text.split('\n').slice(0, 3)).toEqual(['# Open invoices', paragraph, paragraph]);
    expect(read.text).not.toContain('Terms');
    expect(read.text).not.toContain('Home');
    const outline = await t.snap({ mode: 'outline' });
    expect(outline).toMatchObject({ mode: 'outline', text: expect.stringMatching(/^heading "Open invoices" level=1 ~\d+ chars$/) });
    expect(t.methods()).not.toContain('DOM.getContentQuads');
  });

  it('keeps the dialog and what is on screen when the outline is too long, measuring with allow-listed calls only', async () => {
    const t = setup();
    const result = await t.snap({ maxChars: 600 });
    expect(result.text.length).toBeLessThanOrEqual(600);
    expect(result.text).toContain('button "Remove"');
    expect(result.text).toContain('button "Edit" hint="in:Invoice #1041"');
    expect(result.text).not.toContain('Terms');
    expect(result.text).toMatch(/… \(truncated: \d+ lines left out\)$/);
    expect(t.methods()).toContain('DOM.getContentQuads');
    for (const method of t.methods()) expect(CDP_METHODS).toContain(method);
  });

  it('shows only what is on screen with viewport_only, and counts what is not rendered as off screen', async () => {
    const t = setup();
    t.state.unrendered.add(12);
    const result = await t.snap({ viewportOnly: true });
    expect(result.text).toContain('link "Home"');
    expect(result.text).not.toContain('Reset password');
    expect(result.text).not.toContain('Terms');
    expect(result.text).not.toContain('contentinfo');
    expect(result.text).toContain('button "Remove"');
  });

  it('measures a bounded number of items', async () => {
    const t = setup({ paragraphs: MAX_MEASURED + 50 });
    await t.snap({ mode: 'full', viewportOnly: true });
    expect(t.sent.filter((s) => s.method === 'DOM.getContentQuads').length).toBeLessThanOrEqual(MAX_MEASURED);
  });

  it('reads only what is inside a landmark, with the refs it already gave out', async () => {
    const t = setup();
    const whole = await t.snap();
    const dialog = refOf(whole.text, 'dialog "Remove invoice?"');
    const scoped = await t.snap({ scope: dialog });
    expect(scoped.text.split('\n')).toEqual([`[${dialog}] dialog "Remove invoice?" modal`, '  [e16] button "Remove"', '  [e17] button "Cancel" disabled']);
    await expect(t.run({ scope: 'e999' })).resolves.toEqual({ ok: false, code: 'element_not_found' });
    t.state.dialog = false;
    await expect(t.run({ scope: dialog })).resolves.toEqual({ ok: false, code: 'element_not_found' });
  });

  it('takes no input on a landmark', async () => {
    const t = setup();
    const whole = await t.snap();
    const main = refOf(whole.text, '] main');
    await expect(t.adapter.run(1, { op: 'click', origins: [ORIGIN], generation: 1, ref: main })).resolves.toEqual({ ok: false, code: 'element_not_interactable' });
    expect(t.methods().filter((m) => m.startsWith('Input.'))).toEqual([]);
  });

  it('returns the interactive outline for the first delta, then only what changed', async () => {
    const t = setup();
    const first = await t.snap({ mode: 'delta' });
    expect(first).toMatchObject({ mode: 'interactive', deltaFallback: true });
    await expect(t.snap({ mode: 'delta' })).resolves.toMatchObject({ mode: 'delta', text: '(no changes)' });

    t.state.dialog = false;
    t.state.menu = true;
    t.state.email = 'grace@example.test';
    const delta = await t.snap({ mode: 'delta' });
    expect(delta.mode).toBe('delta');
    expect(delta.deltaFallback).toBeUndefined();
    expect(delta.text.split('\n').sort()).toEqual(
      [
        'modal: closed',
        '~ [e10] textbox "Email" value="grace@example.test" required',
        '~ [e12] button "More" expanded',
        '+ [e18] menuitem "Export"',
        '- [e15] dialog "Remove invoice?" modal',
        '- [e16] button "Remove"',
        '- [e17] button "Cancel" disabled',
      ].sort(),
    );
    expect(delta.text.length).toBeLessThan(first.text.length * 0.5);
  });

  it('falls back to the interactive outline in a new generation, and notes a new address within one', async () => {
    const t = setup();
    await t.snap();
    t.setUrl(`${ORIGIN}/invoices?page=2`);
    const same = await t.snap({ mode: 'delta' });
    expect(same).toMatchObject({ mode: 'delta', text: `url: ${ORIGIN}/invoices?page=2` });
    await expect(t.snap({ mode: 'delta', generation: 2 })).resolves.toMatchObject({ mode: 'interactive', deltaFallback: true });
  });

  it('leaves the v1 outline untouched when no mode is named', async () => {
    const t = setup({ paragraphs: 1 });
    const response = await t.adapter.run(1, { op: 'snapshot', origins: [ORIGIN], generation: 1, maxChars: 20_000 });
    if (!response.ok || response.op !== 'snapshot') throw new Error('snapshot failed');
    expect(response).not.toHaveProperty('mode');
    expect(response.text).not.toContain('hint=');
    expect(response.text).not.toMatch(/\] (nav|main|dialog|contentinfo)\b/);
    expect(response.text).toContain(`text "${paragraph}"`);
    expect(response.text).toContain('[e1] link "Home"');
  });

  it('refuses a page outside the grant before reading it', async () => {
    const t = setup();
    await expect(t.adapter.run(1, { op: 'snapshot', origins: ['https://other.example.test'], generation: 1, maxChars: 1000, mode: 'interactive' })).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(t.methods()).not.toContain('Accessibility.getFullAXTree');
  });
});

describe('CdpAdapter: locate (recipe steps)', () => {
  const locate = (t: ReturnType<typeof setup>, locator: Extract<DriverRequest, { op: 'locateControl' }>['locator'], origins = [ORIGIN]) => t.adapter.run(1, { op: 'locateControl', origins, generation: 1, locator });

  it('finds the one control a locator names and hands out a ref the other operations accept', async () => {
    const t = setup();
    const found = await locate(t, { role: 'link', name: 'home' });
    expect(found).toMatchObject({ ok: true, op: 'locateControl', found: true, role: 'link', name: 'Home' });
    if (!found.ok || found.op !== 'locateControl' || !found.found) throw new Error('not found');
    await expect(t.adapter.run(1, { op: 'describe', origins: [ORIGIN], generation: 1, ref: found.ref })).resolves.toEqual({ ok: true, op: 'describe', role: 'link', name: 'Home', sensitive: false, editable: false });
    // A snapshot's own ref answers the same, and it is the same ref.
    expect(refOf((await t.snap()).text, 'link "Home"')).toBe(found.ref);
  });

  it('uses the landmark and the position to tell look-alike controls apart', async () => {
    const t = setup();
    await expect(locate(t, { role: 'button', name: 'Edit', exact: true })).resolves.toMatchObject({ ok: true, found: false, drift: 'ambiguous', candidates: [{ name: 'Edit', hint: 'in:Invoice #1041' }, { name: 'Edit', hint: 'in:Invoice #1042' }] });
    await expect(locate(t, { role: 'button', name: 'Edit', exact: true, nth: 1 })).resolves.toMatchObject({ ok: true, found: true, name: 'Edit' });
    await expect(locate(t, { role: 'button', name: 'Remove', landmark: 'dialog "Remove invoice?"' })).resolves.toMatchObject({ ok: true, found: true, name: 'Remove' });
    await expect(locate(t, { role: 'button', name: 'Remove', landmark: 'navigation' })).resolves.toMatchObject({ ok: true, found: false, drift: 'not_found' });
  });

  it('reports drift with redacted candidates: no value, and never a sensitive field', async () => {
    const t = setup();
    const missing = await locate(t, { role: 'textbox', name: 'Phone' });
    expect(missing).toMatchObject({ ok: true, op: 'locateControl', found: false, drift: 'not_found' });
    if (!missing.ok || missing.op !== 'locateControl' || missing.found) throw new Error('expected drift');
    expect(missing.candidates.map((candidate) => candidate.name)).toEqual(['Email']);
    const wire = JSON.stringify(missing);
    expect(wire).not.toContain(SECRET);
    expect(wire).not.toContain('492817');
    expect(wire).not.toContain('ada@example.test');
    for (const candidate of missing.candidates) expect(Object.keys(candidate).sort()).toEqual(['disabled', 'hint', 'landmark', 'name', 'role']);
  });

  it('refuses the control it names when that is a sensitive field or disabled', async () => {
    const t = setup();
    await expect(locate(t, { role: 'textbox', name: 'Password' })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
    await expect(locate(t, { role: 'textbox', name: 'OTP' })).resolves.toEqual({ ok: false, code: 'sensitive_field' });
    await expect(locate(t, { role: 'button', name: 'Cancel' })).resolves.toEqual({ ok: false, code: 'element_not_interactable' });
  });

  it('reads nothing of a page outside the origins it was given, and uses allow-listed calls only', async () => {
    const t = setup();
    await expect(locate(t, { role: 'link', name: 'Home' }, ['https://other.example.test'])).resolves.toEqual({ ok: false, code: 'origin_not_granted' });
    expect(t.methods()).not.toContain('Accessibility.getFullAXTree');
    await locate(t, { role: 'link', name: 'Home' });
    for (const method of t.methods()) expect(CDP_METHODS).toContain(method);
  });
});

describe('CdpAdapter: the in-page indicator under relay contract 2', () => {
  const MODES = ['interactive', 'full', 'read', 'outline', 'delta'] as const;
  const locate = (t: ReturnType<typeof setup>, locator: Extract<DriverRequest, { op: 'locateControl' }>['locator']) => t.adapter.run(1, { op: 'locateControl', origins: [ORIGIN], generation: 1, locator });
  const leaksNone = (wire: string) => {
    for (const own of INDICATOR_TEXT) expect(wire).not.toContain(own);
  };

  it('leaves the indicator out of every snapshot mode, whole page or on screen only, so the agent can neither read nor press it', async () => {
    const requests: Array<Partial<Extract<DriverRequest, { op: 'snapshot' }>>> = [...MODES.map((mode) => ({ mode })), { viewportOnly: true }, { mode: 'full', viewportOnly: true }];
    for (const request of requests) {
      const plain = await setup().snap(request);
      const shown = await setup({ indicator: OVERLAY_HOST_ID }).snap(request);
      // The same text, refs included: none is handed out for the indicator.
      expect(shown.text, JSON.stringify(request)).toBe(plain.text);
      leaksNone(shown.text);
    }
  });

  it('does not report the indicator appearing as a change of the page', async () => {
    const t = setup();
    await t.snap({ mode: 'delta' });
    t.state.indicator = OVERLAY_HOST_ID;
    await expect(t.snap({ mode: 'delta' })).resolves.toMatchObject({ mode: 'delta', text: '(no changes)' });
  });

  it('gives a recipe locator no ref for the indicator, and no candidate from it', async () => {
    const t = setup({ indicator: OVERLAY_HOST_ID });
    for (const name of ['Stop', 'Pause']) {
      const result = await locate(t, { role: 'button', name, exact: true });
      expect(result).toMatchObject({ ok: true, op: 'locateControl', found: false, drift: 'not_found' });
      leaksNone(JSON.stringify(result));
    }
    // A name match that is not exact reaches no further.
    await expect(locate(t, { role: 'button', name: 'Stop' })).resolves.toMatchObject({ ok: true, found: false, drift: 'not_found' });
    for (const name of ['Dewee', 'controlling']) {
      const status = await locate(t, { role: 'status', name });
      expect(status).toMatchObject({ ok: true, found: false });
      leaksNone(JSON.stringify(status));
    }
  });

  it('leaves the indicator out of a structured observation', async () => {
    const observe = (t: ReturnType<typeof setup>) => t.adapter.run(1, { op: 'observe', origins: [ORIGIN], generation: 1, maxElements: 500 });
    const plain = await observe(setup());
    const observed = await observe(setup({ indicator: OVERLAY_HOST_ID }));
    expect(observed).toMatchObject({ ok: true });
    expect(observed).toEqual(plain);
    leaksNone(JSON.stringify(observed));
  });

  it('still reads and locates a page element that only looks like it', async () => {
    // Same shape, another id: this is the page's own content.
    const t = setup({ indicator: 'presence' });
    const { text } = await t.snap();
    expect(text).toMatch(/\[e\d+\] button "Pause"/);
    expect(text).toMatch(/\[e\d+\] button "Stop"/);
    await expect(locate(t, { role: 'button', name: 'Stop', exact: true })).resolves.toMatchObject({ ok: true, found: true, ref: refOf(text, 'button "Stop"') });
  });
});
