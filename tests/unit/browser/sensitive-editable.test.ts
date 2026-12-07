/**
 * Editable elements that are not form controls (content-editable, or a text-entry role): a
 * card-number or one-time-code widget built from divs has no input type or `autocomplete`, so it
 * is sensitive by what names it. Every case runs through both engines: the page script (Standard)
 * and the debugger outline (Advanced), which must agree.
 */
import { formatOutline, indexDom, isSensitiveNode, type AXNode, type DomNode } from '@/browser/adapters/cdp/cdp-outline';
import { pageRun } from '@/browser/snapshot';

interface Case {
  label: string;
  /** The element under test is the one with `class="t"`; `SECRET` stands for the text typed into it. */
  html: string;
  sensitive: boolean;
  /** False when the element under test gets no ref (it is not a field at all). */
  field?: boolean;
}

const SECRET = '4111-0000-secret';

const CASES: Case[] = [
  // Sensitive: each source of a hint.
  { label: 'aria-label', html: '<div class="t" contenteditable="true" aria-label="Card number">SECRET</div>', sensitive: true },
  { label: 'role textbox, not content-editable', html: '<div class="t" role="textbox" tabindex="0" aria-label="One-time code">SECRET</div>', sensitive: true },
  { label: 'data-* value', html: '<div class="t" contenteditable data-testid="otp-input">SECRET</div>', sensitive: true },
  { label: 'data-* name', html: '<div class="t" contenteditable data-cvv>SECRET</div>', sensitive: true },
  { label: 'camelCase data value', html: '<div class="t" contenteditable="plaintext-only" data-field="cardNumber">SECRET</div>', sensitive: true },
  { label: 'aria-placeholder', html: '<div class="t" role="textbox" aria-placeholder="Security code">SECRET</div>', sensitive: true },
  { label: 'title', html: '<div class="t" contenteditable title="Password">SECRET</div>', sensitive: true },
  { label: 'label for', html: '<label for="f1">Verification code</label><div class="t" id="f1" contenteditable>SECRET</div>', sensitive: true },
  { label: 'wrapping label', html: '<label>PIN <span class="t" contenteditable>SECRET</span></label>', sensitive: true },
  { label: 'aria-labelledby', html: '<span id="l1">CVV</span><div class="t" role="textbox" aria-labelledby="l1">SECRET</div>', sensitive: true },
  { label: 'labelled group', html: '<div role="group" aria-label="One-time code"><div class="t" contenteditable>SECRET</div><div contenteditable>7</div></div>', sensitive: true },
  { label: 'group labelled by', html: '<p id="g1">Enter your passcode</p><div role="group" aria-labelledby="g1"><div><div class="t" contenteditable>SECRET</div></div></div>', sensitive: true },
  { label: 'fieldset legend', html: '<fieldset><legend>Card number</legend><div class="t" role="textbox">SECRET</div></fieldset>', sensitive: true },
  { label: 'id alone', html: '<div class="t" id="otp" contenteditable>SECRET</div>', sensitive: true },
  { label: 'structured text inside', html: '<div class="t" contenteditable aria-label="IBAN"><p><b>SECRET</b></p></div>', sensitive: true },
  // Sensitive under a role that would otherwise print the text.
  { label: 'heading role', html: '<div class="t" role="heading" contenteditable aria-label="Password">SECRET</div>', sensitive: true },
  { label: 'combobox role names itself by its text', html: '<div class="t" role="combobox" data-kind="cvc">SECRET</div>', sensitive: true },
  { label: 'button role', html: '<div class="t" role="button" contenteditable title="Card number">SECRET</div>', sensitive: true },
  // Sensitive inside, or named into, an element that would otherwise be summed up from its text.
  { label: 'inside an unlabelled textbox wrapper', html: '<div role="textbox"><div class="t" contenteditable aria-label="Card number">SECRET</div></div>', sensitive: true },
  { label: 'inside a combobox wrapper', html: '<div role="combobox"><span>Pay with</span><div class="t" role="textbox" data-field="cvv">SECRET</div></div>', sensitive: true },
  { label: 'inside a heading', html: '<h2>Your code <span class="t" contenteditable aria-label="PIN">SECRET</span></h2>', sensitive: true },
  { label: 'inside a button', html: '<button type="button">Pay <span class="t" role="textbox" aria-label="CVV">SECRET</span></button>', sensitive: true },
  { label: 'inside a link', html: '<a href="#x">Resend <span class="t" contenteditable title="One-time code">SECRET</span></a>', sensitive: true },
  { label: 'names another field by aria-labelledby', html: '<div class="t" id="c" contenteditable aria-label="Card number">SECRET</div><input type="text" aria-labelledby="c">', sensitive: true },
  { label: 'inside a label that names an input', html: '<label for="i">Code <span class="t" contenteditable aria-label="OTP">SECRET</span></label><input type="text" id="i">', sensitive: true },
  { label: 'inside a label wrapping an input', html: '<label><span class="t" contenteditable aria-label="Passcode">SECRET</span><input type="checkbox"> Remember</label>', sensitive: true },
  // Not sensitive: ordinary editors keep working.
  { label: 'message composer', html: '<div class="t" contenteditable="true" role="textbox" aria-label="Message">SECRET</div>', sensitive: false },
  { label: 'comment box', html: '<div class="t" role="textbox" contenteditable aria-label="Add a comment">SECRET</div>', sensitive: false },
  { label: 'rich editor data attributes', html: '<div class="t" contenteditable data-lexical-editor="true" data-placeholder="Write a reply">SECRET</div>', sensitive: false },
  { label: 'unrelated title', html: '<div class="t" contenteditable title="Shipping notes">SECRET</div>', sensitive: false },
  { label: 'unrelated group', html: '<div role="group" aria-label="Address"><div class="t" contenteditable>SECRET</div></div>', sensitive: false },
  { label: 'search box label', html: '<label for="q">Search</label><div class="t" id="q" role="searchbox" contenteditable>SECRET</div>', sensitive: false },
  { label: 'long data value is content', html: `<div class="t" contenteditable data-state="${'x'.repeat(60)} password">SECRET</div>`, sensitive: false },
  { label: 'two hints do not join into one', html: '<div class="t" contenteditable aria-label="Card" title="Number">SECRET</div>', sensitive: false },
  { label: 'only the nearest labelled group', html: '<div role="group" aria-label="One-time code"><div role="group" aria-label="Notes"><div class="t" contenteditable>SECRET</div></div></div>', sensitive: false },
  { label: 'label of another element', html: '<label for="other">Password</label><div class="t" id="mine" contenteditable>SECRET</div>', sensitive: false },
  { label: 'labelled text that is not editable', html: '<div class="t" aria-label="Card number">SECRET</div>', sensitive: false, field: false },
];

const TEXT_ENTRY_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const NATIVE_ROLES: Record<string, string> = { BUTTON: 'button', A: 'link', H2: 'heading', INPUT: 'textbox' };

/** The live document as `DOM.getDocument` would return it, and the backend id given to each node. */
function domTree(): { root: DomNode; ids: Map<Node, number> } {
  const ids = new Map<Node, number>();
  let next = 1;
  const convert = (node: Node): DomNode => {
    const id = next++;
    ids.set(node, id);
    const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : null;
    return {
      nodeId: id,
      backendNodeId: id,
      nodeType: node.nodeType,
      nodeName: node.nodeName,
      ...(node.nodeType === Node.TEXT_NODE ? { nodeValue: node.nodeValue ?? '' } : {}),
      ...(element ? { attributes: [...element.attributes].flatMap((a) => [a.name, a.value]) } : {}),
      children: [...node.childNodes].map(convert),
      ...(element?.shadowRoot ? { shadowRoots: [convert(element.shadowRoot)] } : {}),
    };
  };
  return { root: convert(document), ids };
}

/**
 * An accessibility tree for the document, shaped the way that leaks most: an element keeps its
 * `role` attribute or is `generic`, its text hangs below it as `StaticText`, and a text-entry role
 * also carries the text as its value.
 */
function axTree(ids: Map<Node, number>): AXNode[] {
  const nodes: AXNode[] = [];
  const convert = (node: Node, parentId?: string): string => {
    const nodeId = `ax${ids.get(node)}`;
    const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : null;
    if (node.nodeType === Node.TEXT_NODE) {
      nodes.push({ nodeId, ignored: false, role: { type: 'role', value: 'StaticText' }, name: { type: 'computedString', value: node.nodeValue ?? '' }, parentId });
      return nodeId;
    }
    const role = element?.getAttribute('role') ?? (element ? (NATIVE_ROLES[element.tagName] ?? 'generic') : 'RootWebArea');
    // Chrome names an element by `aria-labelledby`, then its labels, and a button, link or heading by its text.
    const labelledBy = (element?.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map((id) => (element?.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? '').join(' ');
    const labels = [...((element as HTMLInputElement | null)?.labels ?? [])].map((label) => label.textContent ?? '').join(' ');
    const fromText = role === 'button' || role === 'link' || role === 'heading' ? (element?.textContent ?? '') : '';
    const entry: AXNode = {
      nodeId,
      ignored: false,
      role: { type: 'role', value: role },
      name: { type: 'computedString', value: element?.getAttribute('aria-label') || labelledBy || labels || fromText },
      ...(TEXT_ENTRY_ROLES.has(role) ? { value: { type: 'string', value: element?.textContent ?? '' } } : {}),
      backendDOMNodeId: ids.get(node),
      parentId,
    };
    nodes.push(entry);
    entry.childIds = [...node.childNodes, ...(element?.shadowRoot ? [element.shadowRoot] : [])].filter((child) => child.nodeType !== Node.COMMENT_NODE).map((child) => convert(child, nodeId));
    return nodeId;
  };
  convert(document);
  return nodes;
}

function advanced() {
  const { root, ids } = domTree();
  const dom = indexDom(root, 'F1');
  const refs = new Map<number, string>();
  const outline = formatOutline({
    trees: new Map([['F1', axTree(ids)]]),
    mainFrame: 'F1',
    dom,
    grantedFrames: new Set(['F1']),
    maxChars: 20_000,
    refFor: (backend) => refs.get(backend) ?? (refs.set(backend, `e${refs.size + 1}`), `e${refs.size}`),
  });
  const info = (node: Node) => dom.get(ids.get(node) ?? -1);
  return { text: outline.text, info, ref: (node: Node) => refs.get(ids.get(node) ?? -1) };
}

let generation = 0;
function standard() {
  generation += 1;
  const response = pageRun({ op: 'snapshot', origins: [location.origin], generation, maxChars: 20_000 });
  if (!response.ok || response.op !== 'snapshot') throw new Error('snapshot failed');
  return response.text;
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__deweeBrowserControl;
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
  // jsdom has no layout: a click at the element's centre lands on the element.
  document.elementFromPoint = () => document.querySelector('.t');
  Element.prototype.scrollIntoView = () => undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('sensitive editable elements that are not form controls', () => {
  it.each(CASES)('$label: both engines agree', ({ html, sensitive, field }) => {
    document.body.innerHTML = html.replace('SECRET', SECRET);
    const target = document.querySelector('.t') as Element;

    const page = standard();
    const outline = advanced();
    expect(page.includes(SECRET), 'page script prints the text').toBe(!sensitive);
    expect(outline.text.includes(SECRET), 'debugger outline prints the text').toBe(!sensitive);
    expect(isSensitiveNode(outline.info(target))).toBe(sensitive);
    expect(page.includes('value=[redacted]')).toBe(sensitive);
    expect(outline.text.includes('value=[redacted]')).toBe(sensitive);

    if (field === false) return;
    // The element under test is the first one with a ref. A secret editable gets one in the debugger
    // outline too, even under a role Chrome would not give one.
    expect(page).toContain('[e1] ');
    if (sensitive) expect(outline.ref(target)).toBe('e1');
    const described = pageRun({ op: 'describe', origins: [location.origin], generation, ref: 'e1' });
    expect(described).toMatchObject({ ok: true, op: 'describe', sensitive });
    if (sensitive && described.ok && described.op === 'describe') expect(described.name).not.toContain(SECRET);
    const typed = pageRun({ op: 'type', origins: [location.origin], generation, ref: 'e1', text: 'guess', submit: false });
    expect(!typed.ok && typed.code === 'sensitive_field').toBe(sensitive);
    if (sensitive) expect(target.textContent).toContain(SECRET);
  });

  it('really splits both ways', () => {
    expect(CASES.filter((c) => c.sensitive).length).toBe(26);
    expect(CASES.filter((c) => !c.sensitive).length).toBe(11);
  });

  it('writes a secret editable as one redacted line with its label, whatever role it carries', () => {
    document.body.innerHTML = `<div class="t" role="heading" contenteditable aria-label="Password">${SECRET}</div><p>after</p>`;
    expect(standard().split('\n')).toEqual(['[e1] textbox "Password" value=[redacted]', 'text "after"']);
    expect(advanced().text.split('\n')).toEqual(['[e1] textbox "Password" value=[redacted]', 'text "after"']);
  });

  it('leaves out a secret editable that has no size, instead of walking its text', () => {
    document.body.innerHTML = `<div class="t" contenteditable aria-label="Card number">${SECRET}</div><p>after</p>`;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }) as DOMRect);
    expect(standard()).toBe('text "after"');
  });

  it('drops a secret editable the accessibility tree ignores, and a node moved out of one', () => {
    document.body.innerHTML = `<div class="t" contenteditable aria-label="Card number"><span id="inner">${SECRET}</span></div>`;
    const { root, ids } = domTree();
    const tree = axTree(ids);
    const host = tree.find((n) => n.backendDOMNodeId === ids.get(document.querySelector('.t') as Element)) as AXNode;
    const inner = tree.find((n) => n.backendDOMNodeId === ids.get(document.getElementById('inner') as Element)) as AXNode;
    const body = tree.find((n) => n.backendDOMNodeId === ids.get(document.body)) as AXNode;
    host.ignored = true;
    // `aria-owns` elsewhere on the page would list the inner node under another parent.
    body.childIds = [...(body.childIds ?? []), inner.nodeId];
    const outline = formatOutline({ trees: new Map([['F1', tree]]), mainFrame: 'F1', dom: indexDom(root, 'F1'), grantedFrames: new Set(['F1']), maxChars: 20_000, refFor: () => 'e1' });
    expect(outline.text).toBe('');
  });

  it('counts the accessible name Chrome computed as one more hint', () => {
    document.body.innerHTML = `<div class="t" contenteditable>${SECRET}</div>`;
    const info = advanced().info(document.querySelector('.t') as Element);
    expect(isSensitiveNode(info)).toBe(false);
    expect(isSensitiveNode(info, 'Card number')).toBe(true);
  });

  it('looks up ids and labels inside the shadow root the element lives in', () => {
    document.body.innerHTML = '<label for="f">Password</label><span id="l">CVV</span><x-widget></x-widget>';
    const shadow = (document.querySelector('x-widget') as Element).attachShadow({ mode: 'open' });
    shadow.innerHTML = `<label for="f">Nickname</label><span id="l">Bio</span><div class="t" id="f" contenteditable aria-labelledby="l">${SECRET}</div>`;
    const target = shadow.querySelector('.t') as Element;
    expect(standard()).toContain(SECRET);
    const outline = advanced();
    expect(outline.text).toContain(SECRET);
    expect(isSensitiveNode(outline.info(target))).toBe(false);

    (shadow.querySelector('label') as Element).textContent = 'Passcode';
    expect(standard()).not.toContain(SECRET);
    const relabelled = advanced();
    expect(relabelled.text).not.toContain(SECRET);
    expect(isSensitiveNode(relabelled.info(target))).toBe(true);
  });

  it('sends no key while focus is inside a secret editable', () => {
    document.body.innerHTML = `<div class="t" role="textbox" aria-label="One-time code"><span id="cell" tabindex="0">${SECRET}</span></div>`;
    const cell = document.getElementById('cell') as HTMLElement;
    cell.focus();
    expect(document.activeElement).toBe(cell);
    expect(pageRun({ op: 'focused', origins: [location.origin] })).toMatchObject({ ok: true, sensitive: true });
    expect(pageRun({ op: 'press', origins: [location.origin], key: 'Backspace' })).toEqual({ ok: false, code: 'sensitive_field' });
    expect(isSensitiveNode(advanced().info(cell))).toBe(true);
  });

  it('never reads a secret form control under a role that gets no ref', () => {
    document.body.innerHTML = `<input class="t" role="note" name="cvv" value="${SECRET}"><div id="password-help">Use 12 characters</div>`;
    const { root, ids } = domTree();
    const tree = axTree(ids);
    // Chrome lists an input's text below it.
    const input = tree.find((n) => n.backendDOMNodeId === ids.get(document.querySelector('.t') as Element)) as AXNode;
    tree.push({ nodeId: 'value', ignored: false, role: { type: 'role', value: 'StaticText' }, name: { type: 'computedString', value: SECRET }, parentId: input.nodeId });
    input.childIds = ['value'];
    const outline = formatOutline({ trees: new Map([['F1', tree]]), mainFrame: 'F1', dom: indexDom(root, 'F1'), grantedFrames: new Set(['F1']), maxChars: 20_000, refFor: () => 'e1' });
    // A plain container whose id merely contains a secret word is still read.
    expect(outline.text).toBe('text "Use 12 characters"');
    expect(standard()).toBe('text "Use 12 characters"');
  });
});
