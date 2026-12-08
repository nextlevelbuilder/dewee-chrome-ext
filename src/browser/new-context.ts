/**
 * Whether activating an element would open a new tab or window. The navigation fence keeps every
 * document load of an agent's tab inside its grant, but a tab the page opens from there (a link or
 * form with `target="_blank"`, a target no frame of the tab is named) is not the agent's: Chrome
 * cannot fence it before its first request leaves. So the adapters refuse such an activation
 * (`origin_not_granted`) before any press or key is sent, wherever it points: an address inside the grant
 * is no safer in an unfenced tab, since a redirect there would go out unchecked.
 *
 * The rules start from the HTML activation behaviour of links (`a`, `area`) and submit buttons, a
 * `label` that forwards its click, and implicit submission (Enter in a form field), but they are
 * deliberately fail-closed rather than an exact copy of Chrome: wherever markup allows more than
 * one reading (which `<base target>` applies, a target name carrying a line break, which button
 * Enter submits through) an activation is refused if any reading opens a new context. Over-refusal
 * is acceptable: the agent can `open` an address of its grant instead. One function serves both
 * adapters: the page script walks DOM elements, the debugger adapter walks its DOM index. The
 * debugger adapter also checks what its trusted press lands on with `pressOpensNewContext`, which is
 * stricter than the page script's `el.click()` needs: hover and `:active` styles can move what is
 * under a real pointer between press and release, so nothing on the path consumes that click. A page's
 * own script (`window.open` in a click handler) is not seen here: it is the granted site's code,
 * like its `fetch` and beacons (ADR-004).
 *
 * A followed link also sends a hyperlink-auditing ping to every URL in its `ping` attribute. That
 * request is not a navigation either, so a link whose `ping` names anything outside the grant is
 * refused the same way (the navigation fence also blocks such pings in Chrome; this check does not
 * rely on that).
 *
 * Bundled into the page script: no imports.
 */

/** What the decision reads of a document, for one kind of node handle. */
export interface ActivationView<N> {
  /** Upper-case tag name. */
  tag(node: N): string;
  attr(node: N, name: string): string | null;
  /**
   * The parent in the event path: a node assigned to a slot goes to that slot, then up through the
   * shadow tree; a shadow root goes to its host; the walk stops at the document.
   */
  parent(node: N): N | null;
  /**
   * For a shadow host: the slots its own text children are assigned to. That text is rendered
   * inside the shadow tree, so a press on the host's box can land on it and act through the slot.
   */
  textSlots(node: N): N[];
  /** Outside the HTML namespace (an SVG `<a>`, say). In a document that is not HTML, every element. */
  foreign(node: N): boolean;
  /** The form a button or field submits (`form` attribute or the form around it). */
  formOwner(node: N): N | null;
  /**
   * For a form-associated element that `formOwner` finds no form for, and whose `form` attribute
   * does not name a missing form: every form of its tree. The parser ties a control to the form
   * still open when it was parsed (`<div><form></div><button>`, a `<form>` inside a `<table>`, an
   * HTML button in an SVG `<form>`), which neither the attribute nor the ancestors show, so any of
   * them may be the one it submits.
   */
  parserFormOwners(node: N): N[];
  /** The control a `label` activates. */
  labelControl(node: N): N | null;
  /**
   * The `button` and `input` elements a form owns, shadow trees of its document included. Every
   * submitter among them is checked, not only the first one implicit submission would use.
   */
  formButtons(form: N): N[];
  /**
   * The `target` of every `<base target>` in the node's document: light DOM, shadow trees and
   * foreign (SVG) elements alike. Only the first HTML one counts in Chrome, but a decoy before it
   * must not hide the one that opens a new tab, so all are checked.
   */
  baseTargets(node: N): string[];
  /**
   * A frame inside the node's document (at any depth) carries the name, so a target naming it from
   * there stays in the (fenced) tab. Chrome navigates only a frame the acting document may navigate
   * and makes a new window otherwise (a sandboxed document may not navigate a sibling), so a name
   * that only a sibling, parent or cousin frame carries counts as a new window.
   */
  hasFrame(node: N, name: string): boolean;
  /**
   * The link's `ping` attribute names a URL that is not on an origin of the grant, as its document
   * resolves it. A URL that cannot be resolved counts as outside.
   */
  pingLeavesGrant(link: N): boolean;
  /** Every element of the node's document: light DOM, shadow trees and foreign (SVG) elements alike. */
  documentElements(node: N): N[];
}

const SAME_CONTEXT = new Set(['_self', '_parent', '_top']);
/** Every chain is short; a cycle in a malformed view must still end. */
const MAX_DEPTH = 512;

/** True when navigating with this target opens a new browsing context instead of one in this tab. */
export function targetOpensNewContext(target: string | null, hasFrame: (name: string) => boolean): boolean {
  if (target === null || target === '') return false;
  // Chrome sends a dangling-markup target (a line break or tab together with `<`) to `_blank`.
  // Any tab, CR or LF counts here, with or without `<`: no frame name needs one.
  if (/[\t\r\n]/.test(target)) return true;
  const keyword = target.toLowerCase();
  if (SAME_CONTEXT.has(keyword)) return false;
  if (keyword === '_blank') return true;
  // Any other name is a frame of this tab, or a window found (or made) elsewhere.
  return !hasFrame(target);
}

/**
 * Some URL of a `ping` attribute (a set of URLs split on ASCII whitespace, each resolved against the
 * document's base URL) is not on one of `origins`. An unparsable URL, or a relative one with no base
 * to resolve it against, counts as outside: refusing is the safe side.
 */
export function pingOutside(ping: string | null, base: string | undefined, origins: readonly string[]): boolean {
  if (ping === null) return false;
  return ping.split(/[\t\n\f\r ]+/).some((token) => {
    if (token === '') return false;
    try {
      return !origins.includes(new URL(token, base).origin);
    } catch {
      return true;
    }
  });
}

function isLink<N>(view: ActivationView<N>, node: N): boolean {
  const tag = view.tag(node);
  return (tag === 'A' || tag === 'AREA') && view.attr(node, 'href') !== null;
}

/**
 * An `<a>` outside the HTML namespace. Chrome takes an SVG link's target from `xlink:show="new"`
 * and its target and address from SMIL animation (`<set attributeName="target">`), none of which
 * its attributes show, so it is refused whatever they say. The agent can `open` an address instead.
 */
function isForeignLink<N>(view: ActivationView<N>, node: N): boolean {
  return view.tag(node) === 'A' && view.foreign(node);
}

/**
 * An SVG `<use>` whose instance may hold a link. A press on a `<use>` lands in the clone Chrome
 * renders for it, so a link cloned there acts, though it is not on the path either view walks. The
 * clone is not resolved: SMIL can retarget the reference and a file elsewhere cannot be read. A
 * `<use>` is let through only when every reference is a `#fragment` of this document and the
 * document has no link inside SVG (an SVG `<a>`, or an HTML one in `foreignObject`) and no
 * animation of an `href`, so a sprite icon in a button still clicks.
 */
function isRiskyUse<N>(view: ActivationView<N>, node: N): boolean {
  if (view.tag(node) !== 'USE' || !view.foreign(node)) return false;
  for (const name of ['href', 'xlink:href']) {
    const ref = view.attr(node, name);
    if (ref !== null && !ref.trim().startsWith('#')) return true;
  }
  return view.documentElements(node).some((el) => {
    const tag = view.tag(el);
    // The DOM keeps SVG's `attributeName` as written; the debugger index lower-cases every name.
    if (tag === 'SET' || tag === 'ANIMATE') return (view.attr(el, 'attributeName') ?? view.attr(el, 'attributename') ?? '').toLowerCase().includes('href');
    if (tag !== 'A') return false;
    for (let up: N | null = el, steps = 0; up !== null && steps < MAX_DEPTH; up = view.parent(up), steps += 1) {
      if (view.foreign(up)) return true;
    }
    return false;
  });
}

/**
 * The forms a submitter or field may submit. `definite`: its `form` attribute or the form around it;
 * otherwise the forms the parser may have tied it to (`parserFormOwners`).
 */
function formsOf<N>(view: ActivationView<N>, node: N): { forms: N[]; definite: boolean } {
  const form = view.formOwner(node);
  return form !== null ? { forms: [form], definite: true } : { forms: view.parserFormOwners(node), definite: false };
}

/** A button or input that submits its form when activated. */
function isSubmitter<N>(view: ActivationView<N>, node: N): boolean {
  const tag = view.tag(node);
  const type = (view.attr(node, 'type') ?? '').toLowerCase();
  if (tag === 'BUTTON') return type !== 'button' && type !== 'reset';
  return tag === 'INPUT' && (type === 'submit' || type === 'image');
}

/**
 * Navigating with the chosen target, or with the document's `<base target>` when there is none,
 * opens a new context. Chrome treats an empty target like a missing one here (`target=""` under
 * `<base target="_blank">` opens a new tab). Any base of the document that opens one counts.
 */
function opensWith<N>(view: ActivationView<N>, node: N, chosen: string | null): boolean {
  const frame = (name: string) => view.hasFrame(node, name);
  if (chosen !== null && chosen !== '') return targetOpensNewContext(chosen, frame);
  return view.baseTargets(node).some((base) => targetOpensNewContext(base, frame));
}

/** Following the link opens a new context. */
function linkOpens<N>(view: ActivationView<N>, link: N): boolean {
  return opensWith(view, link, view.attr(link, 'target'));
}

/**
 * Submitting the form with this submitter (null: without one) opens a new context. A present
 * `formtarget` replaces the form's `target` even when empty; only the result falls back to the base.
 */
function submissionOpens<N>(view: ActivationView<N>, form: N, submitter: N | null): boolean {
  const own = submitter === null ? null : view.attr(submitter, 'formtarget');
  return opensWith(view, form, own !== null ? own : view.attr(form, 'target'));
}

/**
 * Clicking `el` would open a new tab or window. `modified`: a modifier key is held (Shift, Control
 * or Meta), which sends any link or form submission to a new tab or window whatever its target.
 */
export function clickOpensNewContext<N>(view: ActivationView<N>, el: N, modified = false): boolean {
  return activationOpens(view, el, modified, 0, true);
}

/**
 * A trusted press on `hit` (the node a pointer lands on) followed by a release would open a new tab
 * or window. The release can land elsewhere (an `:active` style moves what is under the pointer),
 * and the click then goes to the nearest node the press and release share, which is `hit` or any
 * node above it. So no node on the path consumes the click here: every link, every submitter whose
 * form opens one and every label whose control does, anywhere from `hit` up, refuses the press.
 * That refuses a submit button inside a `target="_blank"` link, which Chrome would not follow.
 */
export function pressOpensNewContext<N>(view: ActivationView<N>, hit: N): boolean {
  return activationOpens(view, hit, false, 0, false);
}

/** `consume`: a submitter with a form or a label that forwards the click ends the walk (see above). */
function activationOpens<N>(view: ActivationView<N>, el: N, modified: boolean, depth: number, consume: boolean): boolean {
  // A host whose text is slotted: the press may land on that text, whose path runs through the slot.
  if (view.textSlots(el).some((slot) => activationOpens(view, slot, modified, depth, consume))) return true;
  // Checked over the whole path first: a submitter or label below the link must not hide it.
  for (let node: N | null = el, steps = 0; node !== null && steps < MAX_DEPTH; node = view.parent(node), steps += 1) {
    if (isForeignLink(view, node) || isRiskyUse(view, node)) return true;
  }
  const passed: N[] = [];
  let node: N | null = el;
  for (let steps = 0; node !== null && steps < MAX_DEPTH; node = view.parent(node), steps += 1) {
    if (isLink(view, node)) {
      // Following the link sends its pings wherever it navigates.
      if (modified || linkOpens(view, node) || view.pingLeavesGrant(node)) return true;
      if (consume) return false;
    }
    // Chrome lets a click go on to an enclosing link unless an element on the way consumed it. Only
    // a submitter with a form and a label that forwards the click are taken to consume it: any other
    // button or input (`type=button`, a submitter with no form, a text field, a checkbox) and a label
    // with no control leave the walk going, so a link around them is still checked. That refuses a
    // checkbox inside a `target="_blank"` link, which Chrome would not follow: refusing is the safe side.
    if (isSubmitter(view, node)) {
      const { forms, definite } = formsOf(view, node);
      if (forms.some((form) => modified || submissionOpens(view, form, node))) return true;
      // Only a form the submitter surely has consumes the click; one the parser may have tied it to
      // does not, so a link around the submitter is still checked.
      if (definite && consume) return false;
    } else if (view.tag(node) === 'LABEL' && depth === 0) {
      // A label on the path of the click it forwarded ignores that click, so it is walked past there.
      const control = view.labelControl(node);
      if (control !== null) {
        // The label sends a click of its own to the control, which nothing moves.
        if (activationOpens(view, control, modified, depth + 1, true)) return true;
        // A label leaves alone a click that landed on its control or on interactive content inside
        // it: that click goes on to a link around the label, so the walk does too.
        if (consume && !passed.some((seen) => seen === control || isInteractive(view, seen))) return false;
      }
    }
    passed.push(node);
  }
  return false;
}

/** HTML interactive content, whose own click a label does not forward (links have returned before this is asked). */
function isInteractive<N>(view: ActivationView<N>, node: N): boolean {
  switch (view.tag(node)) {
    case 'BUTTON':
    case 'SELECT':
    case 'TEXTAREA':
    case 'LABEL':
    case 'DETAILS':
    case 'EMBED':
    case 'IFRAME':
      return true;
    case 'INPUT':
      return (view.attr(node, 'type') ?? '').toLowerCase() !== 'hidden';
    case 'IMG':
    case 'OBJECT':
      return view.attr(node, 'usemap') !== null;
    case 'AUDIO':
    case 'VIDEO':
      return view.attr(node, 'controls') !== null;
    default:
      return false;
  }
}

const FORM_CONTROLS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OUTPUT', 'FIELDSET', 'OBJECT']);

/** The names of the frames in `doc` and every same-origin document below it, as the frames themselves now say. */
function frameNames(doc: Document, names: Set<string>, depth = 0): Set<string> {
  if (depth > 16) return names;
  for (const owner of Array.from(doc.querySelectorAll('iframe, frame'))) {
    try {
      const win = (owner as HTMLIFrameElement).contentWindow;
      // A frame of another origin cannot be asked its name: a target naming it is taken as a new window.
      if (win) names.add(win.name);
      const inner = (owner as HTMLIFrameElement).contentDocument;
      if (inner) frameNames(inner, names, depth + 1);
    } catch {
      // Another origin: left out.
    }
  }
  return names;
}

/** The host's shadow root, closed ones included (`chrome.dom` reaches them from the extension's world). */
function shadowRootOf(host: Element): ShadowRoot | null {
  try {
    const dom = typeof chrome === 'undefined' ? undefined : chrome.dom;
    return dom?.openOrClosedShadowRoot(host as HTMLElement) ?? host.shadowRoot;
  } catch {
    return host.shadowRoot;
  }
}

/**
 * The slot `el` is assigned to. `assignedSlot` hides a slot in a closed shadow root, so those are
 * found by asking the slots of the parent's shadow root which nodes they hold.
 */
function assignedSlotOf(el: Element | Text): Element | null {
  if (el.assignedSlot) return el.assignedSlot;
  const host = el.parentElement;
  const root = host === null ? null : shadowRootOf(host);
  if (root === null) return null;
  return Array.from(root.querySelectorAll('slot')).find((slot) => slot.assignedNodes().includes(el)) ?? null;
}

/** Every element of the document, and of every shadow tree in it (closed ones included), in tree order. */
function deepElements(doc: Document): Element[] {
  const out: Element[] = [];
  const visit = (root: Document | ShadowRoot, depth: number) => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      out.push(el);
      const shadow = depth < MAX_DEPTH ? shadowRootOf(el) : null;
      if (shadow !== null) visit(shadow, depth + 1);
    }
  };
  visit(doc, 0);
  return out;
}

const HTML_NS = 'http://www.w3.org/1999/xhtml';

/**
 * Chrome reports the form the parser tied an element to in `.form`, but this view still takes
 * every form of the element's tree as a possible owner when `.form` is null, as the debugger view
 * (which cannot ask) does: both views then refuse the same activations of an element.
 */
function parserOwners(el: Element): Element[] {
  if (el.namespaceURI !== HTML_NS || !FORM_CONTROLS.has(el.tagName.toUpperCase()) || el.hasAttribute('form') || (el as HTMLButtonElement).form) return [];
  const root = el.getRootNode() as Document | ShadowRoot;
  if (typeof root.querySelectorAll !== 'function') return [];
  return Array.from(root.querySelectorAll('form')).filter((form) => form.namespaceURI === HTML_NS);
}

/**
 * The page script's view: live DOM elements of the tab's documents (a same-origin frame's included).
 * `origins`: the grant, for the URLs of a link's `ping`.
 */
export function domActivationView(origins: readonly string[]): ActivationView<Element> {
  const names = new Map<Document, Set<string>>();
  const deep = new Map<Document, Element[]>();
  const all = (doc: Document) => {
    let list = deep.get(doc);
    if (list === undefined) deep.set(doc, (list = deepElements(doc)));
    return list;
  };
  return {
    tag: (el) => el.tagName.toUpperCase(),
    attr: (el, name) => el.getAttribute(name),
    parent: (el) => {
      // Slotted content is rendered, and clicked, inside the shadow tree: a link around the slot acts.
      const slot = assignedSlotOf(el);
      if (slot !== null) return slot;
      if (el.parentElement) return el.parentElement;
      const root = el.parentNode;
      // A shadow root: the click goes on to its host.
      return root !== null && root.nodeType === 11 ? ((root as ShadowRoot).host ?? null) : null;
    },
    textSlots: (el) => {
      if (shadowRootOf(el) === null) return [];
      const slots = new Set<Element>();
      for (const child of Array.from(el.childNodes)) {
        const slot = child.nodeType === 3 ? assignedSlotOf(child as Text) : null;
        if (slot !== null) slots.add(slot);
      }
      return [...slots];
    },
    foreign: (el) => el.namespaceURI !== HTML_NS,
    formOwner: (el) => (FORM_CONTROLS.has(el.tagName.toUpperCase()) ? ((el as HTMLButtonElement).form ?? null) : null),
    parserFormOwners: parserOwners,
    labelControl: (el) => (el as HTMLLabelElement).control ?? null,
    formButtons: (form) => all(form.ownerDocument).filter((el) => ['BUTTON', 'INPUT'].includes(el.tagName.toUpperCase()) && ((el as HTMLButtonElement).form === form || parserOwners(el).includes(form))),
    // Compared by tag, not a selector, so an SVG-namespaced `<base>` is checked too.
    baseTargets: (el) => all(el.ownerDocument).flatMap((node) => (node.tagName.toUpperCase() === 'BASE' && node.hasAttribute('target') ? [node.getAttribute('target') as string] : [])),
    // From the element's own document down: the page script also acts in same-origin frames.
    hasFrame: (el, name) => {
      const doc = el.ownerDocument;
      let known = names.get(doc);
      if (known === undefined) names.set(doc, (known = frameNames(doc, new Set())));
      return known.has(name);
    },
    // `baseURI` is the document's base URL, `<base href>` included, as Chrome resolves the pings.
    pingLeavesGrant: (el) => pingOutside(el.getAttribute('ping'), el.ownerDocument.baseURI, origins),
    documentElements: (el) => all(el.ownerDocument),
  };
}

/**
 * Submitting the form `field` belongs to (Enter in it, or the page script's `requestSubmit`) would
 * open a new tab or window. It is checked without a submitter and through every submitter of the
 * form, not only the default button Chrome would pick, so neither adapter's way of submitting (nor
 * a page that reorders its buttons) gets past it.
 */
export function submitOpensNewContext<N>(view: ActivationView<N>, field: N, modified = false): boolean {
  return formsOf(view, field).forms.some(
    (form) => modified || submissionOpens(view, form, null) || view.formButtons(form).some((node) => isSubmitter(view, node) && submissionOpens(view, form, node)),
  );
}

/**
 * Enter (with Shift: `shift`) on the focused element would open a new tab or window: it activates
 * a focused link or button, and submits the form of any focused form-associated element (a field,
 * a checkbox, a drop-down or list-box `select`, a button) except a `textarea`, where it adds a line.
 */
export function enterOpensNewContext<N>(view: ActivationView<N>, focused: N, shift = false): boolean {
  return clickOpensNewContext(view, focused, shift) || (view.tag(focused) !== 'TEXTAREA' && submitOpensNewContext(view, focused, shift));
}
