/**
 * Whether activating an element would open a new tab or window. The navigation fence keeps every
 * document load of an agent's tab inside its grant, but a tab the page opens from there (a link or
 * form with `target="_blank"`, a target no frame of the tab is named) is not the agent's: Chrome
 * cannot fence it before its first request leaves. So the adapters refuse such an activation
 * (`origin_not_granted`) before any input is sent, wherever it points: an address inside the grant
 * is no safer in an unfenced tab, since a redirect there would go out unchecked.
 *
 * The rules follow the HTML activation behaviour of links (`a`, `area`) and submit buttons, a
 * `label` that forwards its click, and implicit submission (Enter in a form field). One function
 * serves both adapters: the page script walks DOM elements, the debugger adapter walks its DOM
 * index. A page's own script (`window.open` in a click handler) is not seen here: it is the
 * granted site's code, like its `fetch` and beacons (ADR-004).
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
  /** The form a button or field submits (`form` attribute or the form around it). */
  formOwner(node: N): N | null;
  /** The control a `label` activates. */
  labelControl(node: N): N | null;
  /** The `button` and `input` elements a form owns, in tree order (implicit submission activates its first submit button). */
  formButtons(form: N): N[];
  /** The `target` of the first `<base target>` of the node's document; null without one. */
  baseTarget(node: N): string | null;
  /** A frame of this tab carries the name, so a target naming it stays in the (fenced) tab. */
  hasFrame(name: string): boolean;
}

const SAME_CONTEXT = new Set(['_self', '_parent', '_top']);
/** Every chain is short; a cycle in a malformed view must still end. */
const MAX_DEPTH = 512;

/** True when navigating with this target opens a new browsing context instead of one in this tab. */
export function targetOpensNewContext(target: string | null, hasFrame: (name: string) => boolean): boolean {
  if (target === null || target === '') return false;
  const keyword = target.toLowerCase();
  if (SAME_CONTEXT.has(keyword)) return false;
  if (keyword === '_blank') return true;
  // Any other name is a frame of this tab, or a window found (or made) elsewhere.
  return !hasFrame(target);
}

function isLink<N>(view: ActivationView<N>, node: N): boolean {
  const tag = view.tag(node);
  return (tag === 'A' && (view.attr(node, 'href') !== null || view.attr(node, 'xlink:href') !== null)) || (tag === 'AREA' && view.attr(node, 'href') !== null);
}

/** A button or input that submits its form when activated. */
function isSubmitter<N>(view: ActivationView<N>, node: N): boolean {
  const tag = view.tag(node);
  const type = (view.attr(node, 'type') ?? '').toLowerCase();
  if (tag === 'BUTTON') return type !== 'button' && type !== 'reset';
  return tag === 'INPUT' && (type === 'submit' || type === 'image');
}

/**
 * A chosen target, or the document's `<base target>` when there is none. Chrome treats an empty
 * target like a missing one here (`target=""` under `<base target="_blank">` opens a new tab).
 */
function orBaseTarget<N>(view: ActivationView<N>, node: N, chosen: string | null): string | null {
  return chosen === null || chosen === '' ? view.baseTarget(node) : chosen;
}

/** The target of the link's navigation. */
function linkTarget<N>(view: ActivationView<N>, link: N): string | null {
  return orBaseTarget(view, link, view.attr(link, 'target'));
}

/**
 * The target of the form's submission with this submitter (null: submitted without one). A present
 * `formtarget` replaces the form's `target` even when empty; only the result falls back to the base.
 */
function submissionTarget<N>(view: ActivationView<N>, form: N, submitter: N | null): string | null {
  const own = submitter === null ? null : view.attr(submitter, 'formtarget');
  return orBaseTarget(view, form, own !== null ? own : view.attr(form, 'target'));
}

/**
 * Clicking `el` would open a new tab or window. `modified`: a modifier key is held (Shift, Control
 * or Meta), which sends any link or form submission to a new tab or window whatever its target.
 */
export function clickOpensNewContext<N>(view: ActivationView<N>, el: N, modified = false, depth = 0): boolean {
  // A host whose text is slotted: the press may land on that text, whose path runs through the slot.
  if (view.textSlots(el).some((slot) => clickOpensNewContext(view, slot, modified, depth))) return true;
  const passed: N[] = [];
  let node: N | null = el;
  for (let steps = 0; node !== null && steps < MAX_DEPTH; node = view.parent(node), steps += 1) {
    if (isLink(view, node)) return modified || targetOpensNewContext(linkTarget(view, node), (name) => view.hasFrame(name));
    // Chrome lets a click go on to an enclosing link unless an element on the way consumed it. Only
    // a submitter with a form and a label that forwards the click are taken to consume it: any other
    // button or input (`type=button`, a submitter with no form, a text field, a checkbox) and a label
    // with no control leave the walk going, so a link around them is still checked. That refuses a
    // checkbox inside a `target="_blank"` link, which Chrome would not follow: refusing is the safe side.
    if (isSubmitter(view, node)) {
      const form = view.formOwner(node);
      if (form !== null) return modified || targetOpensNewContext(submissionTarget(view, form, node), (name) => view.hasFrame(name));
    } else if (view.tag(node) === 'LABEL' && depth === 0) {
      // A label on the path of the click it forwarded ignores that click, so it is walked past there.
      const control = view.labelControl(node);
      if (control !== null) {
        if (clickOpensNewContext(view, control, modified, depth + 1)) return true;
        // A label leaves alone a click that landed on its control or on interactive content inside
        // it: that click goes on to a link around the label, so the walk does too.
        if (!passed.some((seen) => seen === control || isInteractive(view, seen))) return false;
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

/** The page script's view: live DOM elements of the tab's top document `top` and its frames. */
export function domActivationView(top: Document): ActivationView<Element> {
  let names: Set<string> | null = null;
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
    formOwner: (el) => (FORM_CONTROLS.has(el.tagName.toUpperCase()) ? ((el as HTMLButtonElement).form ?? null) : null),
    labelControl: (el) => (el as HTMLLabelElement).control ?? null,
    formButtons: (form) => Array.from(form.ownerDocument.querySelectorAll('button, input')).filter((el) => (el as HTMLButtonElement).form === form),
    baseTarget: (el) => el.ownerDocument.querySelector('base[target]')?.getAttribute('target') ?? null,
    hasFrame: (name) => (names ??= frameNames(top, new Set())).has(name),
  };
}

/**
 * Submitting the form `field` belongs to (Enter in it, or the page script's `requestSubmit`) would
 * open a new tab or window. Both ways are checked, through the form's default button and without
 * one, so either adapter's way of submitting is covered.
 */
export function submitOpensNewContext<N>(view: ActivationView<N>, field: N, modified = false): boolean {
  const form = view.formOwner(field);
  if (form === null) return false;
  if (modified) return true;
  const frame = (name: string) => view.hasFrame(name);
  const button = view.formButtons(form).find((node) => isSubmitter(view, node)) ?? null;
  return targetOpensNewContext(submissionTarget(view, form, null), frame) || (button !== null && targetOpensNewContext(submissionTarget(view, form, button), frame));
}
