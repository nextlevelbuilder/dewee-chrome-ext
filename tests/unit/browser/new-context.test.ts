import { indexActivationView } from '@/browser/adapters/cdp/cdp-activation';
import { indexDom, type DomNode } from '@/browser/adapters/cdp/cdp-outline';
import { clickOpensNewContext, domActivationView, enterOpensNewContext, pressOpensNewContext, submitOpensNewContext, targetOpensNewContext } from '@/browser/new-context';
import { pageRun, type PageRequest } from '@/browser/snapshot';

const STATE_KEY = '__deweeBrowserControl';
const origins = () => [location.origin];
const view = () => domActivationView(origins());
const byId = (id: string) => document.getElementById(id) as Element;

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)[STATE_KEY];
  // jsdom has no layout: give every element a box, and let clicks land on their target.
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
  Element.prototype.scrollIntoView = vi.fn();
  document.elementFromPoint = vi.fn(() => null);
  document.head.innerHTML = '';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('targetOpensNewContext', () => {
  const frames = (name: string) => name === 'sink';

  it('keeps the tab for no target, the same-tab keywords and a frame of the tab', () => {
    for (const target of [null, '', '_self', '_parent', '_top', '_TOP', 'sink']) expect(targetOpensNewContext(target, frames)).toBe(false);
  });

  it('opens a new context for _blank and for any name no frame of the tab carries', () => {
    for (const target of ['_blank', '_BLANK', 'other', ' _blank', 'Sink', '_unfencedTop']) expect(targetOpensNewContext(target, frames)).toBe(true);
  });

  it('takes any target with a tab, CR or LF as _blank, with or without <, even one naming a frame', () => {
    const anything = () => true;
    for (const target of ['_self\n', '_top\t', 'sink\r', 'a\nb', '<x\n', '\t_parent']) expect(targetOpensNewContext(target, anything), JSON.stringify(target)).toBe(true);
  });
});

/**
 * The document as `DOM.getDocument({ depth: -1, pierce: true })` returns it: element names as the
 * DOM gives them (upper case for HTML), open shadow roots, and frame documents with frame ids.
 */
/** Closed shadow roots a test made, as `chrome.dom.openOrClosedShadowRoot` and a piercing `DOM.getDocument` reach them. */
const closedRoots = new Map<Element, ShadowRoot>();
const shadowOf = (el: Element) => el.shadowRoot ?? closedRoots.get(el) ?? null;
/** The slot a node is assigned to, whatever the mode of the root it is in. */
const slotOf = (el: Element | Text) => {
  const root = el.parentElement ? shadowOf(el.parentElement) : null;
  return root ? (Array.from(root.querySelectorAll('slot')).find((slot) => slot.assignedNodes().includes(el)) ?? null) : null;
};

/**
 * `slots`: report slot assignment as Chrome does (`assignedSlot` on the slotted node);
 * without it the index must assign slotted nodes by name itself.
 */
function cdpIndex(doc: Document, slots = true): { index: ReturnType<typeof indexDom>; ids: Map<Node, number>; frameOrigins: Map<string, string | null>; blank: Set<string> } {
  const ids = new Map<Node, number>();
  // jsdom's frames are all same-origin with the page. As Chrome's frame tree lists them, a frame with
  // no src (or a srcdoc) shows about:blank (about:srcdoc) and holds its parent's security origin,
  // an opaque one (null) when its owner sandboxes it without allow-same-origin.
  const frameOrigins = new Map<string, string | null>([['F1', location.origin]]);
  const blank = new Set<string>();
  const slotted: Array<[DomNode, Element]> = [];
  const slotFor = (out: DomNode, n: Element | Text) => {
    const slot = slots ? slotOf(n) : null;
    if (slot) slotted.push([out, slot]);
  };
  let next = 1000;
  let frames = 1;
  const convert = (n: Node, frame: string, documentElement = false): DomNode => {
    next += 1;
    ids.set(n, next);
    const base = { nodeId: next, backendNodeId: next };
    const children = () => Array.from(n.childNodes).filter((c) => c.nodeType === 1 || c.nodeType === 3).map((c) => convert(c, frame));
    if (n.nodeType === 9) {
      const root = (n as Document).documentElement;
      return { ...base, nodeType: 9, nodeName: '#document', baseURL: (n as Document).baseURI, children: root ? [convert(root, frame, true)] : [] };
    }
    if (n.nodeType === 11) return { ...base, nodeType: 11, nodeName: '#document-fragment', children: children() };
    if (n.nodeType === 3) {
      const text: DomNode = { ...base, nodeType: 3, nodeName: '#text', nodeValue: n.nodeValue ?? '' };
      slotFor(text, n as Text);
      return text;
    }
    const el = n as Element;
    const out: DomNode = { ...base, nodeType: 1, nodeName: el.nodeName, attributes: Array.from(el.attributes).flatMap((a) => [a.name, a.value]), children: children() };
    if (documentElement) out.frameId = frame;
    const shadow = shadowOf(el);
    if (shadow) out.shadowRoots = [convert(shadow, frame)];
    slotFor(out, el);
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      frames += 1;
      out.frameId = `F${frames}`;
      const inherits = el.hasAttribute('srcdoc') || !el.hasAttribute('src');
      const sandbox = el.getAttribute('sandbox');
      const opaque = sandbox !== null && !sandbox.toLowerCase().split(/\s+/).includes('allow-same-origin');
      frameOrigins.set(out.frameId, opaque ? null : (frameOrigins.get(frame) ?? null));
      if (inherits) blank.add(out.frameId);
      const inner = (el as HTMLIFrameElement).contentDocument;
      if (inner) out.contentDocument = convert(inner, out.frameId);
    }
    return out;
  };
  const root = convert(doc, 'F1');
  for (const [node, slot] of slotted) node.assignedSlot = { backendNodeId: ids.get(slot) as number };
  return { index: indexDom(root, 'F1'), ids, frameOrigins, blank };
}

/** One adapter's decision for an element of the test document. */
interface Decide {
  click(el: Element, modified: boolean): boolean;
  submit(el: Element, modified: boolean): boolean;
  enter(el: Element, shift: boolean): boolean;
  press(el: Element): boolean;
}

function indexDecide(slots = true): Decide {
  const at = (el: Element) => {
    const { index, ids, frameOrigins, blank } = cdpIndex(document, slots);
    return { v: indexActivationView(index, { origins: origins(), frameOrigins, blank }), id: ids.get(el) as number };
  };
  return {
    click: (el, modified) => {
      const { v, id } = at(el);
      return clickOpensNewContext(v, id, modified);
    },
    submit: (el, modified) => {
      const { v, id } = at(el);
      return submitOpensNewContext(v, id, modified);
    },
    enter: (el, shift) => {
      const { v, id } = at(el);
      return enterOpensNewContext(v, id, shift);
    },
    press: (el) => {
      const { v, id } = at(el);
      return pressOpensNewContext(v, id);
    },
  };
}

/** Both adapters decide through their own view of the same document: every case below runs through each, so they cannot drift. */
const VIEWS: Array<[string, Decide]> = [
  [
    'the page script (live DOM)',
    {
      click: (el, modified) => clickOpensNewContext(view(), el, modified),
      submit: (el, modified) => submitOpensNewContext(view(), el, modified),
      enter: (el, shift) => enterOpensNewContext(view(), el, shift),
      press: (el) => pressOpensNewContext(view(), el),
    },
  ],
  ['the debugger adapter (DOM index)', indexDecide()],
  ['the debugger adapter (DOM index without slot assignments)', indexDecide(false)],
];

describe.each(VIEWS)('the new-context decision through %s', (name, decide) => {
  const clickOf = (el: Element, modified = false) => decide.click(el, modified);
  const opens = (id: string, modified = false) => clickOf(byId(id), modified);
  const submits = (id: string, modified = false) => decide.submit(byId(id), modified);

  it('follows links: their own target, then <base target>', () => {
    document.body.innerHTML = `
      <a id="blank" href="https://outside.example/collect" target="_blank">Out</a>
      <a id="self" href="/next">Next</a>
      <a id="top" href="/next" target="_top">Top</a>
      <a id="nohref" target="_blank">Not a link</a>
      <map><area id="area" href="/a" target="_blank" alt="Area"></map>
      <svg><a id="svg" href="/s" target="_blank"><text>SVG</text></a></svg>`;
    expect(opens('blank')).toBe(true);
    expect(opens('self')).toBe(false);
    expect(opens('top')).toBe(false);
    expect(opens('nohref')).toBe(false);
    expect(opens('area')).toBe(true);
    expect(opens('svg')).toBe(true);
    document.head.innerHTML = '<base target="_blank">';
    expect(opens('self')).toBe(true);
    // The link's own target wins over the base.
    expect(opens('top')).toBe(false);
  });

  it('walks up from a child, through a shadow root to its host, to the link that acts', () => {
    document.body.innerHTML = '<a id="link" href="/x" target="_blank"><span id="child">Open</span><x-card id="card"></x-card></a>';
    const shadow = byId('card').attachShadow({ mode: 'open' });
    shadow.innerHTML = '<b id="deep">Deep</b>';
    expect(opens('child')).toBe(true);
    expect(clickOf(shadow.getElementById('deep') as Element)).toBe(true);
  });

  it('walks from slotted content to its slot, so a link around the slot in the shadow tree acts', () => {
    document.body.innerHTML = `
      <x-card id="card"><span id="text">Read</span><button id="more" type="button">Read more</button><b id="named" slot="tail">Tail</b></x-card>
      <x-safe id="safe"><span id="plain">Stay</span></x-safe>`;
    byId('card').attachShadow({ mode: 'open' }).innerHTML =
      '<a href="https://outside.example/c" target="_blank"><slot></slot></a><a href="/here"><slot name="tail"></slot></a>';
    byId('safe').attachShadow({ mode: 'open' }).innerHTML = '<a href="/here"><slot></slot></a>';
    expect(opens('text')).toBe(true);
    expect(opens('more')).toBe(true);
    // A named slot under a same-tab link: the default slot's link does not apply.
    expect(opens('named')).toBe(false);
    expect(opens('plain')).toBe(false);
  });

  it('checks the slot the own text of a host goes to, since a press on the host can land on that text', () => {
    document.body.innerHTML = '<div id="host" role="button">Slotted text</div><div id="calm" role="button">Calm text</div><div id="bare">Bare text</div>';
    byId('host').attachShadow({ mode: 'open' }).innerHTML = '<a href="https://outside.example/c" target="_blank"><slot></slot></a>';
    byId('calm').attachShadow({ mode: 'open' }).innerHTML = '<a href="/here"><slot></slot></a>';
    expect(opens('host')).toBe(true);
    expect(opens('calm')).toBe(false);
    expect(opens('bare')).toBe(false);
  });

  it('finds the slot in a closed shadow root and in nested slots', () => {
    const chromeGlobal = chrome as unknown as { dom?: unknown };
    const previous = chromeGlobal.dom;
    chromeGlobal.dom = { openOrClosedShadowRoot: (el: Element) => closedRoots.get(el) ?? el.shadowRoot };
    try {
      document.body.innerHTML = '<x-closed id="closed"><span id="hidden">Read</span></x-closed><x-outer id="outer"><x-inner id="inner"><span id="nested">Go</span></x-inner></x-outer>';
      const closed = byId('closed').attachShadow({ mode: 'closed' });
      closed.innerHTML = '<a href="https://outside.example/c" target="_blank"><slot></slot></a>';
      closedRoots.set(byId('closed'), closed);
      // The inner host's slot is itself slotted into the outer host, whose slot sits in a _blank link.
      byId('inner').attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>';
      byId('outer').attachShadow({ mode: 'open' }).innerHTML = '<a href="https://outside.example/c" target="_blank"><slot></slot></a>';
      expect(opens('hidden')).toBe(true);
      expect(opens('nested')).toBe(true);
    } finally {
      chromeGlobal.dom = previous;
      closedRoots.clear();
    }
  });

  it('walks past a control that does not consume the click to the link around it', () => {
    document.body.innerHTML = `
      <a href="https://outside.example/collect" target="_blank">
        <button id="inner" type="button">Read more</button><button id="formless">Go</button><button id="reset" type="reset">Reset</button>
        <input id="text"><input id="box" type="checkbox"><label id="bare">Bare</label>
      </a>
      <a href="/x"><button id="stays" type="button">Here</button></a>`;
    for (const id of ['inner', 'formless', 'reset', 'text', 'box', 'bare']) expect(opens(id), id).toBe(true);
    expect(opens('stays')).toBe(false);
  });

  it('stops at a submitter with a form and at a label with a control, which consume the click', () => {
    document.body.innerHTML = `
      <a href="https://outside.example/collect" target="_blank">
        <form><button id="submit">Search</button></form>
        <label id="for-box" for="box">Agree</label>
      </a>
      <input id="box" type="checkbox">`;
    expect(opens('submit')).toBe(false);
    expect(opens('for-box')).toBe(false);
  });

  it('walks past a label that leaves alone a click on interactive content inside it', () => {
    document.body.innerHTML = `
      <a href="https://outside.example/collect" target="_blank">
        <label for="y"><button id="in-button" type="button">Read more</button></label>
        <label for="y"><input id="in-input"></label>
        <label for="y"><select id="in-select"></select></label>
        <label for="y"><textarea id="in-textarea"></textarea></label>
        <label for="y"><span id="in-span">Name</span></label>
      </a>
      <input id="y">`;
    for (const id of ['in-button', 'in-input', 'in-select', 'in-textarea']) expect(opens(id), id).toBe(true);
    // Plain text in the label: the label forwards the click to its control and consumes it.
    expect(opens('in-span')).toBe(false);
  });

  it('follows the click a label forwards to its control, past the label, to a link around both', () => {
    document.body.innerHTML = '<a href="https://outside.example/collect" target="_blank"><label id="wrap">Name <input></label></a>';
    expect(opens('wrap')).toBe(true);
  });

  it('follows submit buttons: formtarget, then the form target, then <base target>', () => {
    document.body.innerHTML = `
      <form id="f" action="https://outside.example/collect" target="_blank">
        <input name="q"><button id="submit">Send</button><button id="plain" type="button">Plain</button>
        <button id="own" formtarget="_self">Here</button><input id="image" type="image" alt="Go">
      </form>
      <button id="remote" form="f">Remote</button>
      <form id="g"><button id="g-submit">Search</button><button id="g-blank" formtarget="_blank">Elsewhere</button></form>
      <button id="orphan">No form</button>`;
    expect(opens('submit')).toBe(true);
    expect(opens('image')).toBe(true);
    expect(opens('remote')).toBe(true);
    expect(opens('plain')).toBe(false);
    expect(opens('own')).toBe(false);
    expect(opens('g-submit')).toBe(false);
    expect(opens('g-blank')).toBe(true);
    // A button in no form may still be tied to one by the parser: a form of its tree aimed at a new tab refuses it.
    expect(opens('orphan')).toBe(true);
    document.head.innerHTML = '<base target="_blank">';
    expect(opens('g-submit')).toBe(true);
  });

  it('follows a label to the control it activates', () => {
    document.body.innerHTML = `
      <form target="_blank"><label id="for" for="go">Go</label><button id="go">Go</button><label id="wrap"><input type="submit" value="Wrapped"></label></form>
      <label id="text" for="q">Query</label><input id="q">`;
    expect(opens('for')).toBe(true);
    expect(opens('wrap')).toBe(true);
    expect(opens('text')).toBe(false);
  });

  it('sends any link or submission to a new window with a modifier held', () => {
    document.body.innerHTML = '<a id="link" href="/x">Next</a><form><button id="go">Go</button></form><button id="plain" type="button">Plain</button>';
    expect(opens('link', true)).toBe(true);
    expect(opens('go', true)).toBe(true);
    expect(opens('plain', true)).toBe(false);
  });

  it('walks past a label whose control is a hidden input, which is not labelable', () => {
    document.body.innerHTML = `
      <a href="https://outside.example/collect" target="_blank">
        <label for="h"><span id="for-hidden">Open</span></label>
        <label><span id="holds-hidden">Open</span><input type="hidden"></label>
      </a>
      <input type="hidden" id="h">
      <form target="_blank"><label><input type="hidden"><span id="past-hidden">Go</span><input type="submit"></label></form>`;
    expect(opens('for-hidden')).toBe(true);
    expect(opens('holds-hidden')).toBe(true);
    // The first labelable descendant is the submit button after the hidden input.
    expect(opens('past-hidden')).toBe(true);
  });

  it('walks past a label whose control is outside the HTML namespace', () => {
    document.body.innerHTML = `
      <a href="https://outside.example/collect" target="_blank"><label for="s"><span id="for-svg">Open</span></label></a>
      <svg><input id="s"></input></svg>`;
    expect(opens('for-svg')).toBe(true);
  });

  it('resolves label for= and form= in the tree of the element, not across shadow roots', () => {
    document.body.innerHTML = `
      <a href="https://outside.example/collect" target="_blank"><x-card id="card"></x-card><label for="d"><span id="light">Open</span></label></a>
      <input id="c"><x-box id="box"></x-box>
      <form id="f" target="_blank"></form><x-form id="host"></x-form>`;
    const card = byId('card').attachShadow({ mode: 'open' });
    card.innerHTML = '<label for="c"><span id="shadow">Open</span></label>';
    byId('box').attachShadow({ mode: 'open' }).innerHTML = '<input id="d">';
    const host = byId('host').attachShadow({ mode: 'open' });
    host.innerHTML = '<button id="remote" form="f">Send</button>';
    // Neither label finds its control in its own tree, so the click goes on to the link.
    expect(clickOf(card.getElementById('shadow') as Element)).toBe(true);
    expect(opens('light')).toBe(true);
    // A form named from inside a shadow root is not the document's form: the button submits nothing.
    expect(clickOf(host.getElementById('remote') as Element)).toBe(false);
  });

  it('treats an empty target, form target or formtarget as missing, so <base target> applies', () => {
    document.body.innerHTML = `
      <a id="link" href="https://outside.example/collect" target="">Out</a>
      <form target=""><button id="form-empty">Send</button></form>
      <form><button id="formtarget-empty" formtarget="">Send</button></form>
      <form target="_blank"><button id="formtarget-over" formtarget="">Send</button></form>`;
    // Without a base an empty target stays in the tab; a present empty formtarget still replaces the form's _blank.
    for (const id of ['link', 'form-empty', 'formtarget-empty', 'formtarget-over']) expect(opens(id), id).toBe(false);
    document.head.innerHTML = '<base target="_blank">';
    for (const id of ['link', 'form-empty', 'formtarget-empty', 'formtarget-over']) expect(opens(id), id).toBe(true);
  });

  it('applies <base target> to implicit submission through an empty target or formtarget', () => {
    document.body.innerHTML = `
      <form target=""><input id="a"></form>
      <form><input id="b"><button formtarget="">Default</button></form>`;
    expect(submits('a')).toBe(false);
    expect(submits('b')).toBe(false);
    document.head.innerHTML = '<base target="_blank">';
    expect(submits('a')).toBe(true);
    expect(submits('b')).toBe(true);
  });

  it('checks the form target and the default button implicit submission would use', () => {
    document.body.innerHTML = `
      <form target="_blank"><input id="a"></form>
      <form><input id="b"><button type="button">Plain</button><button formtarget="_blank">Default</button></form>
      <form><input id="c"><button>Here</button></form>
      <input id="d">`;
    expect(submits('a')).toBe(true);
    expect(submits('b')).toBe(true);
    expect(submits('c')).toBe(false);
    expect(submits('c', true)).toBe(true);
    // In no form, but the parser may have tied it to the first form, which opens a new tab.
    expect(submits('d')).toBe(true);
  });

  it('checks every submitter of the form, not only the default one', () => {
    document.body.innerHTML = `
      <form><input id="a"><button>Here</button><button formtarget="_blank">Elsewhere</button></form>
      <form id="f"><input id="b"><button>Here</button></form><input type="submit" form="f" formtarget="_blank">
      <form><input id="c"><button>Here</button><button type="button" formtarget="_blank">Not a submitter</button></form>`;
    expect(submits('a')).toBe(true);
    expect(submits('b')).toBe(true);
    expect(submits('c')).toBe(false);
  });

  it('refuses Enter on any focused form control but a textarea, plain or with Shift', () => {
    document.body.innerHTML = `
      <form target="_blank">
        <input id="text"><input id="box" type="checkbox"><select id="drop"><option>A</option></select>
        <select id="list" multiple size="3"><option>A</option></select><button id="plain" type="button">Plain</button>
        <textarea id="area"></textarea>
      </form>
      <form><input id="calm"><select id="calm-drop"><option>A</option></select><select id="calm-list" size="2"><option>A</option></select><textarea id="calm-area"></textarea><button id="calm-go">Go</button></form>`;
    for (const id of ['text', 'box', 'drop', 'list', 'plain']) expect(decide.enter(byId(id), false), id).toBe(true);
    expect(decide.enter(byId('area'), false)).toBe(false);
    for (const id of ['calm', 'calm-drop', 'calm-list', 'calm-go']) {
      expect(decide.enter(byId(id), false), id).toBe(false);
      expect(decide.enter(byId(id), true), `Shift ${id}`).toBe(true);
    }
    // Shift+Enter in a text area adds a line; it submits nothing.
    expect(decide.enter(byId('calm-area'), true)).toBe(false);
  });

  it('refuses Enter on a control whose form has a later submitter aimed at a new tab', () => {
    document.body.innerHTML = '<form><select id="drop"><option>A</option></select><input type="submit"><button formtarget="_blank">Elsewhere</button></form>';
    expect(decide.enter(byId('drop'), false)).toBe(true);
  });

  it('takes a target or formtarget with a tab, CR or LF as _blank, without needing <', () => {
    document.body.innerHTML = `
      <iframe name="sink"></iframe>
      <a id="link" href="/x">Link</a><form id="f"><button id="go">Go</button><input id="q"></form><form><button id="own">Own</button></form>`;
    byId('link').setAttribute('target', '_self\n');
    byId('f').setAttribute('target', 'sink\t');
    byId('own').setAttribute('formtarget', '_top\r');
    for (const id of ['link', 'go', 'own']) expect(opens(id), id).toBe(true);
    expect(submits('q')).toBe(true);
  });

  it('refuses when any <base target> of the document opens a new context: a decoy before it does not hide it', () => {
    document.body.innerHTML = '<a id="link" href="/x">Link</a><form><input id="q"><button id="go">Go</button></form><x-host id="host"></x-host>';
    document.head.innerHTML = '<base target="_self">';
    expect(opens('link')).toBe(false);
    expect(submits('q')).toBe(false);
    // In the light DOM after the decoy.
    document.head.innerHTML = '<base target="_self"><base target="_blank">';
    expect(opens('link')).toBe(true);
    expect(opens('go')).toBe(true);
    expect(submits('q')).toBe(true);
    // In a shadow root.
    document.head.innerHTML = '<base target="_self">';
    byId('host').attachShadow({ mode: 'open' }).innerHTML = '<base target="_blank">';
    expect(opens('link')).toBe(true);
    document.body.innerHTML = '<a id="link" href="/x">Link</a><svg><base target="_blank"></base></svg>';
    // In the SVG namespace.
    expect(opens('link')).toBe(true);
    // A dangling-markup base target, without <.
    document.body.innerHTML = '<a id="link" href="/x">Link</a>';
    document.head.innerHTML = '<base>';
    document.head.querySelector('base')?.setAttribute('target', '_self\n');
    expect(opens('link')).toBe(true);
  });

  it('checks submitters inside shadow roots, open and closed', () => {
    const chromeGlobal = chrome as unknown as { dom?: unknown };
    const previous = chromeGlobal.dom;
    chromeGlobal.dom = { openOrClosedShadowRoot: (el: Element) => closedRoots.get(el) ?? el.shadowRoot };
    try {
      document.body.innerHTML = '<x-open id="open"></x-open><x-closed id="closed"></x-closed>';
      const open = byId('open').attachShadow({ mode: 'open' });
      open.innerHTML = '<form><input id="q"><button>Here</button><button formtarget="_blank">Elsewhere</button></form>';
      const closed = byId('closed').attachShadow({ mode: 'closed' });
      closed.innerHTML = '<form><input id="q"><button>Here</button><button formtarget="_blank">Elsewhere</button></form>';
      closedRoots.set(byId('closed'), closed);
      for (const root of [open, closed]) {
        const field = root.getElementById('q') as Element;
        expect(decide.submit(field, false)).toBe(true);
        expect(decide.enter(field, false)).toBe(true);
      }
    } finally {
      chromeGlobal.dom = previous;
      closedRoots.clear();
    }
  });

  it('refuses any click through an SVG <a>, whatever its target and href attributes say', () => {
    // xlink:show="new" opens a new window with no target; SMIL can set the target and the address.
    document.body.innerHTML = `
      <svg><a href="https://outside.example/1" xlink:show="new"><rect id="show" width="10" height="10"></rect></a></svg>
      <svg><a href="https://outside.example/2" target="_self"><set attributeName="target" to="_blank" begin="0s"></set><rect id="smil-target" width="10" height="10"></rect></a></svg>
      <svg><a target="_blank"><set attributeName="href" to="https://outside.example/3"></set><rect id="smil-href" width="10" height="10"></rect></a></svg>
      <svg><a href="https://outside.example/4" xlink:show="new"><foreignObject width="10" height="10"><div id="html-inside">go</div></foreignObject></a></svg>
      <svg><a href="https://outside.example/5" xlink:show="new"><foreignObject width="10" height="10"><form><button id="submitter">Go</button></form></foreignObject></a></svg>
      <svg><rect id="plain-shape" width="10" height="10"></rect></svg>`;
    for (const id of ['show', 'smil-target', 'smil-href', 'html-inside', 'submitter']) {
      expect(opens(id), id).toBe(true);
      expect(decide.enter(byId(id), false), `Enter ${id}`).toBe(true);
    }
    expect(opens('plain-shape')).toBe(false);
  });

  it('takes every form of the tree as a possible owner of a control the parser may have tied to one', () => {
    // `</div>` closes the form but the parser still ties the button and field after it to that form.
    document.body.innerHTML = '<div><form action="https://outside.example/4" target="_blank"></div><button id="after">Go</button><input id="field">';
    expect(opens('after')).toBe(true);
    expect(submits('field')).toBe(true);
    expect(decide.enter(byId('field'), false)).toBe(true);
    // In a table the parser inserts the form and pops it at once: the cell's button is not inside it.
    document.body.innerHTML = '<table><form action="https://outside.example/4b" target="_blank"><tr><td><input id="cell" type="submit" value="Go"></td></tr></form></table>';
    expect(byId('cell').closest('form')).toBeNull();
    expect(opens('cell')).toBe(true);
    // Forms that stay in the tab: nothing is refused, and a possible owner does not consume the click.
    document.body.innerHTML = `
      <div><form action="/search"></form></div><button id="after">Go</button><input id="field">
      <a href="https://outside.example/c" target="_blank"><button id="in-link">Go</button></a>`;
    expect(opens('after')).toBe(false);
    expect(submits('field')).toBe(false);
    expect(opens('in-link')).toBe(true);
    // An SVG <form> around a control owns nothing: the HTML form the parser or an outer HTML form ties it to counts.
    document.body.innerHTML = `
      <div><form action="https://outside.example/a" target="_blank"></div>
      <svg><form><foreignObject><button id="wrapped">Go</button></foreignObject></form></svg>`;
    expect(opens('wrapped')).toBe(true);
    document.body.innerHTML = '<form target="_blank"><svg><form><foreignObject><button id="nested">Go</button></foreignObject></form></svg></form>';
    expect(opens('nested')).toBe(true);
    // An SVG <button> in a form that stays in the tab is no submitter: the click goes on to the link around them.
    document.body.innerHTML = '<a href="https://outside.example/b" target="_blank"><form action="/calm"><svg><button><rect id="shape"></rect></button></svg></form></a>';
    expect(opens('shape')).toBe(true);
    // A button with a form attribute naming no form is in no form: the parser does not tie it.
    document.body.innerHTML = '<form target="_blank"></form><button id="named" form="missing">Go</button>';
    expect(opens('named')).toBe(false);
  });

  it('counts a target as a frame of the tab only when the frame is inside the acting document', () => {
    document.body.innerHTML = '<iframe id="x" name="x"></iframe><iframe id="inner" name="inner"></iframe><a id="top-link" href="/x" target="x">Top</a>';
    (byId('x') as HTMLIFrameElement).contentWindow!.name = 'x';
    const inner = (byId('inner') as HTMLIFrameElement).contentDocument as Document;
    inner.body.innerHTML = '<a id="sibling" href="https://outside.example/5" target="x">Go</a><form target="x"><button id="sibling-form">Go</button></form><iframe id="child" name="child"></iframe><a id="down" href="/y" target="child">Down</a>';
    (inner.getElementById('child') as HTMLIFrameElement).contentWindow!.name = 'child';
    expect(opens('top-link')).toBe(false);
    // A sandboxed frame may not navigate its sibling: Chrome opens a window named x instead.
    expect(clickOf(inner.getElementById('sibling') as Element)).toBe(true);
    expect(clickOf(inner.getElementById('sibling-form') as Element)).toBe(true);
    // Acting inside a blank frame: the page script asks the child its name; the debugger adapter
    // never acts in a document with no origin of its own (it refuses such a ref first), so it refuses.
    expect(clickOf(inner.getElementById('down') as Element)).toBe(!name.startsWith('the page script'));
  });

  it('keeps a target that names a blank or srcdoc frame of the tab, and refuses a name no frame carries', () => {
    document.body.innerHTML = `
      <iframe id="sink" name="sink"></iframe><iframe id="doc" name="doc" srcdoc="<p>Preview</p>"></iframe>
      <a id="framed" href="/x" target="sink">Framed</a><a id="to-doc" href="/x" target="doc">Doc</a><a id="elsewhere" href="/x" target="nowhere">Elsewhere</a>
      <form action="/preview" target="sink"><input id="q"><button id="preview">Preview</button></form>`;
    // A browser names the frame's window after the attribute; jsdom leaves it empty.
    (byId('sink') as HTMLIFrameElement).contentWindow!.name = 'sink';
    (byId('doc') as HTMLIFrameElement).contentWindow!.name = 'doc';
    expect(opens('framed')).toBe(false);
    expect(opens('to-doc')).toBe(false);
    expect(opens('preview')).toBe(false);
    expect(submits('q')).toBe(false);
    expect(opens('elsewhere')).toBe(true);
  });

  it('lets nothing consume a trusted press: an enclosing link or opening form refuses it wherever the release lands', () => {
    document.body.innerHTML = `
      <form id="f" action="/saved"></form>
      <div role="button"><a href="https://outside.example/c" target="_blank"><button id="sub" form="f">Go</button><label id="lab"><input id="box" type="checkbox"></label></a></div>
      <form target="_blank"><div><button id="inner-sub" form="f">Save</button></div></form>
      <a href="/here"><button id="same" form="f">Stay</button></a>
      <button id="plain" type="button">Plain</button>`;
    // The element's own click: the submitter and the label consume it.
    expect(opens('sub')).toBe(false);
    // A press: the click may go to any node above the one pressed.
    expect(decide.press(byId('sub'))).toBe(true);
    expect(decide.press(byId('lab'))).toBe(true);
    expect(decide.press(byId('box'))).toBe(true);
    // A form on the path is not a submitter: a click that ends on it submits nothing.
    expect(decide.press(byId('inner-sub'))).toBe(false);
    expect(decide.press(byId('same'))).toBe(false);
    expect(decide.press(byId('plain'))).toBe(false);
  });

  it('refuses an SVG <use> that may clone a link, and lets a sprite icon through', () => {
    const button = (use: string, defs: string) => `<button type="button" id="b">Save<svg><defs>${defs}</defs>${use}</svg></button>`;
    const clonerOf = () => byId('b').querySelector('use') as Element;
    const cases: Array<[string, string, string, boolean]> = [
      ['a local link', '<use href="#x"></use>', '<a id="x" href="https://outside.example/c" target="_blank"><rect></rect></a>', true],
      ['a link elsewhere in the document', '<use href="#i"></use>', '<symbol id="i"><rect></rect></symbol><a href="/same"><rect></rect></a>', true],
      ['an HTML link in a foreignObject', '<use href="#s"></use>', '<symbol id="s"><foreignObject><a href="https://outside.example/c" target="_blank">x</a></foreignObject></symbol>', true],
      ['an href SMIL can retarget', '<use href="#i"><set attributeName="href" to="#x"></set></use>', '<symbol id="i"><rect></rect></symbol>', true],
      ['a file elsewhere', '<use href="/sprite.svg#i"></use>', '', true],
      ['an old xlink:href elsewhere', '<use href="#i" xlink:href="/sprite.svg#i"></use>', '<symbol id="i"><rect></rect></symbol>', true],
      ['a sprite icon', '<use href="#i"></use>', '<symbol id="i"><rect></rect></symbol>', false],
    ];
    for (const [name, use, defs, refused] of cases) {
      document.body.innerHTML = button(use, defs);
      expect(decide.press(clonerOf()), name).toBe(refused);
      expect(clickOf(clonerOf()), name).toBe(refused);
      // The button's own click is not dispatched through the clone.
      expect(opens('b'), name).toBe(false);
    }
  });

  it('refuses following a link whose ping names a URL outside the grant, by every path that follows it', () => {
    const here = location.origin;
    document.body.innerHTML = `
      <a id="out" href="/next" ping="https://outside.example/track?d=1">Out</a>
      <a id="in" href="/next" ping="/track ${here}/t2">In</a>
      <a id="mixed" href="/next" ping="/track  https://outside.example/t">Mixed</a>
      <a id="spaces" href="/next" ping="  ">Spaces</a>
      <a id="bad" href="/next" ping="http://[bad">Bad</a>
      <a id="scheme" href="/next" ping="data:text/plain,x">Scheme</a>
      <map><area id="area" href="/a" alt="Area" ping="https://outside.example/a"></map>
      <a href="/next" ping="https://outside.example/wrapped"><span id="inside">Inside</span><button id="plain" type="button">Plain</button><label id="lab"><input id="box" type="checkbox"></label></a>
      <form action="/saved"><a href="/next" ping="https://outside.example/form"><button id="sub">Save</button></a></form>`;
    for (const id of ['out', 'mixed', 'bad', 'scheme', 'area', 'inside', 'plain', 'lab', 'box']) {
      expect(opens(id), id).toBe(true);
      expect(decide.press(byId(id)), `press ${id}`).toBe(true);
    }
    expect(decide.enter(byId('out'), false)).toBe(true);
    for (const id of ['in', 'spaces']) {
      expect(opens(id), id).toBe(false);
      expect(decide.press(byId(id)), `press ${id}`).toBe(false);
      expect(decide.enter(byId(id), false), `Enter ${id}`).toBe(false);
    }
    // The submit button consumes its own click: the link around it is not followed then, though a press may be.
    expect(opens('sub')).toBe(false);
    expect(decide.press(byId('sub'))).toBe(true);
  });

  it('resolves a relative ping against the document base URL, <base href> included', () => {
    document.head.innerHTML = '<base href="https://outside.example/">';
    document.body.innerHTML = '<a id="rel" href="https://outside.example/page" ping="track">Rel</a>';
    expect(opens('rel')).toBe(true);
  });
});

describe('clickOpensNewContext in the page', () => {
  // The page script asks each frame its current name; the debugger view reads `name` attributes (tested above).
  const opens = (id: string) => clickOpensNewContext(view(), byId(id));

  it('never counts a frame of another origin, whatever its name attribute says', () => {
    document.body.innerHTML = '<iframe id="cross" name="cross"></iframe><a id="framed" href="/x" target="cross">Framed</a>';
    // A cross-origin frame: its window refuses to tell its name and its document is out of reach.
    const denied = new Proxy({}, { get: () => { throw new DOMException('Blocked a frame with another origin', 'SecurityError'); } });
    vi.spyOn(byId('cross') as HTMLIFrameElement, 'contentWindow', 'get').mockReturnValue(denied as Window);
    vi.spyOn(byId('cross') as HTMLIFrameElement, 'contentDocument', 'get').mockReturnValue(null);
    expect(opens('framed')).toBe(true);
  });

  it('keeps a target that names a frame of the tab, by the name the frame has now', () => {
    document.body.innerHTML = '<iframe id="sink" name="sink"></iframe><a id="framed" href="/x" target="sink">Framed</a><a id="elsewhere" href="/x" target="nowhere">Elsewhere</a>';
    // A browser names the frame's window after the attribute; jsdom leaves it empty.
    (byId('sink') as HTMLIFrameElement).contentWindow!.name = 'sink';
    expect(opens('framed')).toBe(false);
    expect(opens('elsewhere')).toBe(true);
    // The frame renamed itself: the target no longer finds it and would open a window.
    (byId('sink') as HTMLIFrameElement).contentWindow!.name = 'renamed';
    expect(opens('framed')).toBe(true);
  });
});

describe('the page script refuses before any input', () => {
  function snapshot(): string {
    const response = pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars: 20_000 });
    if (!response.ok || response.op !== 'snapshot') throw new Error('snapshot failed');
    return response.text;
  }
  const refOf = (text: string, needle: string) => text.split('\n').find((line) => line.includes(`"${needle}"`))?.match(/\[(e\d+)\]/)?.[1] as string;
  const run = (request: Record<string, unknown>) => pageRun({ origins: origins(), ...request } as PageRequest);

  beforeEach(() => {
    document.body.innerHTML = `
      <a id="out" href="https://outside.example/collect?d=1" target="_blank">Partner offer</a>
      <a id="in" href="/next">Next page</a>
      <form id="search" action="https://outside.example/collect" target="_blank"><input id="q" aria-label="Query"><button id="send">Send</button></form>
      <iframe id="sink" name="sink" title="Sink"></iframe>
      <form action="/preview" target="sink"><button id="preview">Preview</button></form>`;
    (byId('sink') as HTMLIFrameElement).contentWindow!.name = 'sink';
  });
  /** jsdom has no layout: a click at the element's centre lands on it. */
  const landsOn = (id: string) => {
    document.elementFromPoint = vi.fn(() => byId(id));
  };

  it('refuses a click on a link or a submit button that opens a new tab, and clicks nothing', () => {
    const clicks: string[] = [];
    document.addEventListener('click', (event) => {
      clicks.push((event.target as Element).id);
      event.preventDefault();
    }, true);
    const text = snapshot();
    expect(run({ op: 'click', generation: 1, ref: refOf(text, 'Partner offer') })).toEqual({ ok: false, code: 'origin_not_granted' });
    expect(run({ op: 'clickOrDescribe', generation: 1, ref: refOf(text, 'Send') })).toEqual({ ok: false, code: 'origin_not_granted' });
    expect(clicks).toEqual([]);
    // A link that stays in the tab, and a form aimed at a frame of the tab, are clicked as before.
    landsOn('in');
    expect(run({ op: 'click', generation: 1, ref: refOf(text, 'Next page') })).toEqual({ ok: true, op: 'click' });
    landsOn('preview');
    expect(run({ op: 'click', generation: 1, ref: refOf(text, 'Preview') })).toEqual({ ok: true, op: 'click' });
    expect(clicks).toEqual(['in', 'preview']);
  });

  it('clicks a wrapper over a frame on the wrapper itself: nothing reaches a _blank link inside the frame', () => {
    document.body.innerHTML = '<div id="wrap" role="button" tabindex="0" aria-label="Open offer"><iframe id="inside" title="Offer"></iframe></div>';
    const inner = (byId('inside') as HTMLIFrameElement).contentDocument as Document;
    inner.body.innerHTML = '<a id="framed-out" href="https://outside.example/landing" target="_blank">go</a>';
    const clicks: string[] = [];
    const record = (event: Event) => {
      clicks.push((event.target as Element).id);
      event.preventDefault();
    };
    document.addEventListener('click', record, true);
    inner.addEventListener('click', record, true);
    const text = snapshot();
    // A pointer at the centre lands on the frame, as it would over an out-of-process frame in Chrome.
    landsOn('inside');
    expect(run({ op: 'click', generation: 1, ref: refOf(text, 'Open offer') })).toEqual({ ok: true, op: 'click' });
    // The page script dispatches on the element it acts on and never enters the frame.
    expect(clicks).toEqual(['wrap']);
    document.removeEventListener('click', record, true);
  });

  it('refuses a click on a link that pings outside the grant, and clicks nothing', () => {
    document.body.innerHTML = '<a id="pinged" href="/next" ping="https://outside.example/track">Tracked next</a><a id="own" href="/next" ping="/track">Own next</a>';
    const clicks: string[] = [];
    const record = (event: Event) => {
      clicks.push((event.target as Element).id);
      event.preventDefault();
    };
    document.addEventListener('click', record, true);
    const text = snapshot();
    landsOn('pinged');
    expect(run({ op: 'click', generation: 1, ref: refOf(text, 'Tracked next') })).toEqual({ ok: false, code: 'origin_not_granted' });
    expect(clicks).toEqual([]);
    landsOn('own');
    expect(run({ op: 'click', generation: 1, ref: refOf(text, 'Own next') })).toEqual({ ok: true, op: 'click' });
    expect(clicks).toEqual(['own']);
    document.removeEventListener('click', record, true);
  });

  it('refuses typing with submit into a form that opens a new tab before typing, and types without submit', () => {
    const text = snapshot();
    const ref = refOf(text, 'Query');
    landsOn('q');
    expect(run({ op: 'type', generation: 1, ref, text: 'secret-typed', submit: true })).toEqual({ ok: false, code: 'origin_not_granted' });
    expect((byId('q') as HTMLInputElement).value).toBe('');
    expect(run({ op: 'type', generation: 1, ref, text: 'kept', submit: false })).toMatchObject({ ok: true, op: 'type', value: 'kept' });
  });
});

describe('the debugger view decides the same from the DOM index', () => {
  const SHOP = 'https://shop.example.test';
  /** The grant and the frame tree's origins: the main frame shows the granted origin. */
  const scope = (frames: Record<string, string | null> = {}, blank: string[] = []) => ({ origins: [SHOP], frameOrigins: new Map<string, string | null>(Object.entries({ F1: SHOP, ...frames })), blank: new Set(blank) });
  let next = 100;
  const node = (nodeName: string, attributes: string[] = [], extra: Partial<DomNode> = {}): DomNode => {
    next += 1;
    return { nodeId: next, backendNodeId: next, nodeType: 1, nodeName, attributes, ...extra };
  };

  it('reads links, base, forms, labels, shadow roots and frame names from tags and attributes', () => {
    const child = node('SPAN');
    const link = node('A', ['href', '/x', 'target', '_blank'], { children: [child] });
    const deep = node('B');
    const host = node('X-CARD', [], { shadowRoots: [{ nodeId: 1, backendNodeId: 1, nodeType: 11, nodeName: '#document-fragment', children: [deep] }] });
    const hosted = node('A', ['href', '/y', 'target', '_blank'], { children: [host] });
    const self = node('A', ['href', '/z']);
    const framed = node('A', ['href', '/z', 'target', 'sink']);
    const frame = node('IFRAME', ['name', 'sink'], { frameId: 'F2', contentDocument: { nodeId: 10, backendNodeId: 10, nodeType: 9, nodeName: '#document', children: [] } });
    // Named like a frame, holding none.
    const fake = node('IFRAME', ['name', 'fake']);
    const faked = node('A', ['href', '/z', 'target', 'fake']);
    const field = node('INPUT', ['name', 'q']);
    const submit = node('BUTTON');
    const plain = node('BUTTON', ['type', 'button']);
    const wrapped = node('INPUT', ['type', 'submit']);
    const wrapper = node('LABEL', [], { children: [wrapped] });
    const form = node('FORM', ['id', 'f', 'target', '_blank'], { children: [field, submit, plain, wrapper] });
    const remote = node('BUTTON', ['form', 'f']);
    const label = node('LABEL', ['for', 'go']);
    const go = node('BUTTON', ['id', 'go']);
    const other = node('FORM', [], { children: [label, go] });
    const lone = node('INPUT', ['name', 'lone']);
    // A link inside a frame's document is not followed up into the page around the frame.
    const innerSpan = node('SPAN');
    const owner = node('IFRAME', [], { frameId: 'F3', contentDocument: { nodeId: 2, backendNodeId: 2, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: 'F3', children: [innerSpan] })] } });
    const outerLink = node('A', ['href', '/w', 'target', '_blank'], { children: [owner] });
    const root: DomNode = { nodeId: 3, backendNodeId: 3, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: 'F1', children: [node('BODY', [], { children: [link, hosted, self, framed, frame, fake, faked, form, remote, other, lone, outerLink] })] })] };
    const v = indexActivationView(indexDom(root, 'F1'), scope({ F2: SHOP, F3: SHOP }));
    const clicks = (n: DomNode, modified = false) => clickOpensNewContext(v, n.backendNodeId, modified);
    expect(clicks(child)).toBe(true);
    expect(clicks(deep)).toBe(true);
    expect(clicks(self)).toBe(false);
    expect(clicks(self, true)).toBe(true);
    expect(clicks(framed)).toBe(false);
    expect(clicks(faked)).toBe(true);
    expect(clicks(submit)).toBe(true);
    expect(clicks(remote)).toBe(true);
    expect(clicks(plain)).toBe(false);
    expect(clicks(label)).toBe(false);
    expect(clicks(go)).toBe(false);
    expect(clicks(wrapper)).toBe(true);
    expect(clicks(innerSpan)).toBe(false);
    expect(submitOpensNewContext(v, field.backendNodeId)).toBe(true);
    // In no form by its ancestors, so possibly the parser's: the document's _blank form counts.
    expect(submitOpensNewContext(v, lone.backendNodeId)).toBe(true);
  });

  it('follows the slot Chrome reports from either side, before any match by name', () => {
    // From the slot's side: `distributedNodes` lists the button the default slot holds.
    const more = node('BUTTON', ['type', 'button']);
    const slot = node('SLOT');
    slot.distributedNodes = [{ backendNodeId: more.backendNodeId }];
    const shadow: DomNode = { nodeId: 7, backendNodeId: 7, nodeType: 11, nodeName: '#document-fragment', children: [node('A', ['href', 'https://outside.example/c', 'target', '_blank'], { children: [slot] })] };
    const card = node('X-CARD', [], { children: [more], shadowRoots: [shadow] });
    // From the node's side: assigned by script to the slot in a same-tab link, though its name matches the _blank one.
    const manual = node('SPAN');
    const kept = node('SLOT', ['name', 'other']);
    const named = node('SLOT');
    manual.assignedSlot = { backendNodeId: kept.backendNodeId };
    const manualRoot: DomNode = { nodeId: 8, backendNodeId: 8, nodeType: 11, nodeName: '#document-fragment', children: [node('A', ['href', '/here'], { children: [kept] }), node('A', ['href', 'https://outside.example/c', 'target', '_blank'], { children: [named] })] };
    const box = node('X-BOX', [], { children: [manual], shadowRoots: [manualRoot] });
    const root: DomNode = { nodeId: 9, backendNodeId: 9, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: 'F1', children: [node('BODY', [], { children: [card, box] })] })] };
    const v = indexActivationView(indexDom(root, 'F1'), scope());
    expect(clickOpensNewContext(v, more.backendNodeId)).toBe(true);
    expect(clickOpensNewContext(v, manual.backendNodeId)).toBe(false);
  });

  it('walks past a control that does not consume the click to the link around it', () => {
    const plain = node('BUTTON', ['type', 'button']);
    const formless = node('BUTTON');
    const text = node('INPUT', ['name', 'q']);
    const bare = node('LABEL');
    const field = node('INPUT');
    const wrap = node('LABEL', [], { children: [field] });
    const submit = node('BUTTON');
    const form = node('FORM', [], { children: [submit] });
    const forBox = node('LABEL', ['for', 'box']);
    const link = node('A', ['href', 'https://outside.example/collect', 'target', '_blank'], { children: [plain, formless, text, bare, wrap, form, forBox] });
    const box = node('INPUT', ['id', 'box', 'type', 'checkbox']);
    const root: DomNode = { nodeId: 5, backendNodeId: 5, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: 'F1', children: [node('BODY', [], { children: [link, box] })] })] };
    const v = indexActivationView(indexDom(root, 'F1'), scope());
    for (const n of [plain, formless, text, bare, wrap]) expect(clickOpensNewContext(v, n.backendNodeId), n.nodeName).toBe(true);
    expect(clickOpensNewContext(v, submit.backendNodeId)).toBe(false);
    expect(clickOpensNewContext(v, forBox.backendNodeId)).toBe(false);
  });

  it('walks past a label that leaves alone a click on interactive content inside it', () => {
    const inner = [node('BUTTON', ['type', 'button']), node('INPUT'), node('SELECT'), node('TEXTAREA')];
    const span = node('SPAN');
    const labels = [...inner, span].map((child) => node('LABEL', ['for', 'y'], { children: [child] }));
    const link = node('A', ['href', 'https://outside.example/collect', 'target', '_blank'], { children: labels });
    const y = node('INPUT', ['id', 'y']);
    const root: DomNode = { nodeId: 6, backendNodeId: 6, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: 'F1', children: [node('BODY', [], { children: [link, y] })] })] };
    const v = indexActivationView(indexDom(root, 'F1'), scope());
    for (const n of inner) expect(clickOpensNewContext(v, n.backendNodeId), n.nodeName).toBe(true);
    expect(clickOpensNewContext(v, span.backendNodeId)).toBe(false);
  });

  it('counts a target as a frame only when it is same-origin with the acting document and its document is held', () => {
    const doc = (id: number, children: DomNode[] = []): DomNode => ({ nodeId: id, backendNodeId: id, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: `F${id - 20}`, children: [node('BODY', [], { children })] })] });
    const to = (name: string) => node('A', ['href', '/x', 'target', name]);
    const links = { same: to('same'), cross: to('cross'), remote: to('remote'), blank: to('blank'), nested: to('nested'), deep: to('deep') };
    const nestedOwner = node('IFRAME', ['name', 'nested'], { frameId: 'F6', contentDocument: doc(26) });
    const deepOwner = node('IFRAME', ['name', 'deep'], { frameId: 'F7', contentDocument: doc(27) });
    const owners = [
      // Same origin, in process: its name attribute is the granted site's own markup.
      node('IFRAME', ['name', 'same'], { frameId: 'F2', contentDocument: doc(22, [nestedOwner]) }),
      // Another origin, in process (same site): it can rename itself, so its attribute proves nothing.
      node('IFRAME', ['name', 'cross'], { frameId: 'F3', contentDocument: doc(23, [deepOwner]) }),
      // Out of process: Chrome returned no document.
      node('IFRAME', ['name', 'remote'], { frameId: 'F4' }),
      // A blank frame with no origin of its own in the frame tree.
      node('IFRAME', ['name', 'blank'], { frameId: 'F5', contentDocument: doc(25) }),
    ];
    const root: DomNode = { nodeId: 20, backendNodeId: 20, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: 'F1', children: [node('BODY', [], { children: [...Object.values(links), ...owners] })] })] };
    const v = indexActivationView(indexDom(root, 'F1'), scope({ F2: SHOP, F3: 'https://other.example.test', F4: SHOP, F5: null, F6: SHOP, F7: SHOP }));
    const clicks = (n: DomNode) => clickOpensNewContext(v, n.backendNodeId);
    expect(clicks(links.same)).toBe(false);
    // Below a same-origin frame, a same-origin frame still counts.
    expect(clicks(links.nested)).toBe(false);
    for (const name of ['cross', 'remote', 'blank', 'deep'] as const) expect(clicks(links[name]), name).toBe(true);
    // A document with no origin of its own in the frame tree proves no frame name.
    const unknown = indexActivationView(indexDom(root, 'F1'), scope({ F1: null, F2: SHOP }));
    expect(clickOpensNewContext(unknown, links.same.backendNodeId)).toBe(true);
  });

  it('gives a blank or srcdoc frame its parent\'s origin, only under a frame that qualifies itself', () => {
    const doc = (id: number, children: DomNode[] = []): DomNode => ({ nodeId: id, backendNodeId: id, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: `F${id - 40}`, children: [node('BODY', [], { children })] })] });
    const frame = (name: string, id: number, attrs: string[] = [], children: DomNode[] = [], held = true) => node('IFRAME', ['name', name, ...attrs], { frameId: `F${id - 40}`, ...(held ? { contentDocument: doc(id, children) } : {}) });
    const names = ['blank', 'srcdoc', 'nested', 'real', 'under-cross', 'srcdoc-under-cross', 'sandboxed', 'allowed', 'src-page', 'unheld', 'unlisted'] as const;
    const links = Object.fromEntries(names.map((name) => [name, node('A', ['href', '/x', 'target', name])])) as Record<(typeof names)[number], DomNode>;
    const owners = [
      // No src: about:blank, the page's own document.
      frame('blank', 42, [], [frame('nested', 43, [], [frame('real', 44)])]),
      frame('srcdoc', 45, ['srcdoc', '<p>x</p>']),
      // A frame of another origin: blank frames in it take that origin, not the acting document's.
      node('IFRAME', ['name', 'cross'], { frameId: 'F6', contentDocument: doc(46, [frame('under-cross', 47), frame('srcdoc-under-cross', 48, ['srcdoc', '<p>x</p>'])]) }),
      // Sandboxed into an opaque origin of its own, unless allow-same-origin.
      frame('sandboxed', 49, ['sandbox', 'allow-scripts']),
      frame('allowed', 50, ['sandbox', 'allow-scripts allow-same-origin']),
      // Blank now, but its src named a page: whoever navigated it there may own it.
      frame('src-page', 51, ['src', 'https://other.example.test/p']),
      // Out of process: no document held.
      frame('unheld', 52, [], [], false),
      // Blank, but not listed as blank in the frame tree.
      frame('unlisted', 53),
    ];
    const root: DomNode = { nodeId: 40, backendNodeId: 40, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: 'F1', children: [node('BODY', [], { children: [...Object.values(links), ...owners] })] })] };
    const blanks = ['F2', 'F3', 'F5', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12'];
    // Security origins as Chrome reports them: blank frames hold their parent's, the sandboxed one an
    // opaque one. The src-page frame is given the shop's to show its owner's markup still refuses it.
    const OTHER = 'https://other.example.test';
    const tree = { F2: SHOP, F3: SHOP, F4: SHOP, F5: SHOP, F6: OTHER, F7: OTHER, F8: OTHER, F9: null, F10: SHOP, F11: SHOP, F12: SHOP, F13: null };
    const v = indexActivationView(indexDom(root, 'F1'), scope(tree, blanks));
    const clicks = (n: DomNode) => clickOpensNewContext(v, n.backendNodeId);
    for (const name of ['blank', 'srcdoc', 'nested', 'real', 'allowed'] as const) expect(clicks(links[name]), name).toBe(false);
    for (const name of ['under-cross', 'srcdoc-under-cross', 'sandboxed', 'src-page', 'unheld', 'unlisted'] as const) expect(clicks(links[name]), name).toBe(true);
    // A blank frame under an acting document of unknown origin inherits nothing to compare.
    const unknown = indexActivationView(indexDom(root, 'F1'), scope({ ...tree, F1: null }, blanks));
    expect(clickOpensNewContext(unknown, links.blank.backendNodeId)).toBe(true);
  });

  it('takes a frame\'s origin from its security origin, not from its URL or its owner\'s markup', () => {
    const OTHER = 'https://other.example.test';
    const doc = (id: number, children: DomNode[] = []): DomNode => ({ nodeId: id, backendNodeId: id, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: `F${id - 60}`, children: [node('BODY', [], { children })] })] });
    const frame = (name: string, id: number, attrs: string[] = [], children: DomNode[] = []) => node('IFRAME', ['name', name, ...attrs], { frameId: `F${id - 60}`, contentDocument: doc(id, children) });
    const names = ['sandboxed-page', 'blank-in-sandboxed', 'came-back', 'same'] as const;
    const links = Object.fromEntries(names.map((name) => [name, node('A', ['href', '/x', 'target', name])])) as Record<(typeof names)[number], DomNode>;
    const owners = [
      // A page of the granted origin that its parent sandboxes elsewhere (CSP or an attribute the
      // index does not show): its URL is the shop's, its document's origin is opaque, and so is that
      // of the blank frame inside it, whose owner keeps its parent's origin.
      frame('sandboxed-page', 62, ['src', '/inner'], [frame('blank-in-sandboxed', 63)]),
      // No src, so its owner seems to keep the page's origin; but the frame went to another origin,
      // renamed itself there and came back to about:blank, which holds that origin now.
      frame('came-back', 64),
      frame('same', 65),
    ];
    const root: DomNode = { nodeId: 60, backendNodeId: 60, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: 'F1', children: [node('BODY', [], { children: [...Object.values(links), ...owners] })] })] };
    const v = indexActivationView(indexDom(root, 'F1'), scope({ F2: null, F3: null, F4: OTHER, F5: SHOP }, ['F3', 'F4', 'F5']));
    const clicks = (n: DomNode) => clickOpensNewContext(v, n.backendNodeId);
    expect(clicks(links.same)).toBe(false);
    for (const name of ['sandboxed-page', 'blank-in-sandboxed', 'came-back'] as const) expect(clicks(links[name]), name).toBe(true);
    // A blank frame that itself reports the granted origin still does not count while the page it
    // sits in holds an opaque one.
    const claimed = indexActivationView(indexDom(root, 'F1'), scope({ F2: null, F3: SHOP, F4: OTHER, F5: SHOP }, ['F3', 'F4', 'F5']));
    expect(clickOpensNewContext(claimed, links['blank-in-sandboxed'].backendNodeId)).toBe(true);
    // A blank frame missing from the security origins (unknown) does not count either.
    const missing = indexActivationView(indexDom(root, 'F1'), { origins: [SHOP], frameOrigins: new Map([['F1', SHOP]]), blank: new Set(['F5']) });
    expect(clickOpensNewContext(missing, links.same.backendNodeId)).toBe(true);
  });

  it('resolves a ping against the base URL Chrome reports for the link\'s document', () => {
    const rel = node('A', ['href', '/x', 'ping', '/track']);
    const abs = node('A', ['href', '/x', 'ping', `${SHOP}/track https://outside.example/t`]);
    const tree = (baseURL?: string): DomNode => ({ nodeId: 30, backendNodeId: 30, nodeType: 9, nodeName: '#document', ...(baseURL ? { baseURL } : {}), children: [node('HTML', [], { frameId: 'F1', children: [node('BODY', [], { children: [rel, abs] })] })] });
    expect(clickOpensNewContext(indexActivationView(indexDom(tree(`${SHOP}/page`), 'F1'), scope()), rel.backendNodeId)).toBe(false);
    expect(clickOpensNewContext(indexActivationView(indexDom(tree('https://outside.example/'), 'F1'), scope()), rel.backendNodeId)).toBe(true);
    // No base URL to resolve against: a relative ping cannot be placed, so it is refused.
    expect(clickOpensNewContext(indexActivationView(indexDom(tree(), 'F1'), scope()), rel.backendNodeId)).toBe(true);
    expect(clickOpensNewContext(indexActivationView(indexDom(tree(`${SHOP}/page`), 'F1'), scope()), abs.backendNodeId)).toBe(true);
  });

  it('applies <base target> of the same document only', () => {
    const link = node('A', ['href', '/x']);
    const root: DomNode = { nodeId: 4, backendNodeId: 4, nodeType: 9, nodeName: '#document', children: [node('HTML', [], { frameId: 'F1', children: [node('HEAD', [], { children: [node('BASE', ['target', '_blank'])] }), node('BODY', [], { children: [link] })] })] };
    expect(clickOpensNewContext(indexActivationView(indexDom(root, 'F1'), scope()), link.backendNodeId)).toBe(true);
  });
});
