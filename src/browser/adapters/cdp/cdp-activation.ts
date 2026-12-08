/**
 * The debugger adapter's view for new-context.ts: the same decision as the page script, read from
 * the DOM index of one `DOM.getDocument` (cdp-outline.ts). Only tag names and attributes are used.
 *
 * Frames are known here by their `name` attribute only (nothing is evaluated in the page), so a
 * target names a frame of this tab when an `<iframe>`/`<frame>` of a document the index holds
 * carries it. A target naming anything else, an out-of-process frame included, counts as a new
 * window and is refused.
 */
import type { ActivationView } from '../../new-context';
import type { DomInfo } from './cdp-outline';

const FORM_CONTROLS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OUTPUT', 'FIELDSET', 'OBJECT']);
const LABELABLE = new Set(['BUTTON', 'INPUT', 'METER', 'OUTPUT', 'PROGRESS', 'SELECT', 'TEXTAREA']);
const SHADOW_ROOT = '#DOCUMENT-FRAGMENT';
const DOCUMENT = '#DOCUMENT';
const TEXT = '#TEXT';
const MAX_DEPTH = 512;

/**
 * A labelable element, as `HTMLLabelElement.control` counts them: an HTML element of these tags,
 * an `input` only when it is not `type=hidden`. A label whose `for` names anything else has no
 * control, so its click goes on to a link around it.
 */
function labelable(node: DomInfo | undefined): boolean {
  if (!node || node.foreign || !LABELABLE.has(node.tag)) return false;
  return node.tag !== 'INPUT' || (node.attrs.get('type') ?? '').toLowerCase() !== 'hidden';
}

export function indexActivationView(index: ReadonlyMap<number, DomInfo>): ActivationView<number> {
  const info = (node: number) => index.get(node);
  /** The first element of this frame's document, in tree order, that `test` accepts. */
  const first = (frame: string, test: (node: DomInfo) => boolean): number | null => {
    for (const [backend, node] of index) if (node.frame === frame && test(node)) return backend;
    return null;
  };
  /** The root of the node's tree: the shadow root it is in, or the document of its frame. */
  const rootOf = (node: number): number => {
    let at = node;
    for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
      const here = info(at);
      if (!here || here.tag === SHADOW_ROOT || here.tag === DOCUMENT) return at;
      const up = here.parent;
      if (up === undefined || info(up)?.frame !== here.frame) return at;
      at = up;
    }
    return at;
  };
  /** The first element with this id in tree order, in the same tree as `scope` (as `for` and `form` resolve it). */
  const byId = (scope: number, id: string): number | null => {
    if (id === '') return null;
    const root = rootOf(scope);
    for (const [backend, node] of index) if (node.attrs.get('id') === id && rootOf(backend) === root) return backend;
    return null;
  };
  /** Ancestors within the node's own tree: not across a shadow root, not out of its frame. */
  const within = (node: number, test: (node: DomInfo) => boolean): number | null => {
    const frame = info(node)?.frame;
    let at = info(node)?.parent;
    for (let depth = 0; at !== undefined && depth < MAX_DEPTH; at = info(at)?.parent, depth += 1) {
      const up = info(at);
      if (!up || up.frame !== frame || up.tag === SHADOW_ROOT) return null;
      if (test(up)) return at;
    }
    return null;
  };
  /** The `<slot>` an element or text node is assigned to, null when it is not slotted. */
  const slotOf = (node: number): number | null => {
    const here = info(node);
    if (!here || (here.tag.startsWith('#') && here.tag !== TEXT)) return null;
    if (here.slot !== undefined && info(here.slot)) return here.slot;
    const host = here.parent === undefined ? undefined : info(here.parent);
    if (host?.shadowRoot === undefined || host.frame !== here.frame) return null;
    // Chrome reported no slot for a child of a shadow host: assign it by name, as a shadow root
    // does by default, so a link or submitter around that slot is still seen.
    const named = here.tag === TEXT ? '' : (here.attrs.get('slot') ?? '');
    for (const [backend, candidate] of index) {
      if (candidate.frame === here.frame && candidate.tag === 'SLOT' && !candidate.foreign && (candidate.attrs.get('name') ?? '') === named && rootOf(backend) === host.shadowRoot) return backend;
    }
    return null;
  };
  const view: ActivationView<number> = {
    tag: (node) => info(node)?.tag ?? '',
    attr: (node, name) => info(node)?.attrs.get(name) ?? null,
    parent: (node) => {
      const here = info(node);
      // Slotted content is clicked inside the shadow tree: the path goes to its slot, then up from there.
      const slot = slotOf(node);
      if (slot !== null) return slot;
      const up = here?.parent;
      // The document of a frame ends the click's path: its parent in the index is the frame element.
      return up === undefined || info(up)?.frame !== here?.frame ? null : up;
    },
    textSlots: (node) => {
      if (info(node)?.shadowRoot === undefined) return [];
      const slots = new Set<number>();
      for (const [backend, child] of index) {
        if (child.parent !== node || child.tag !== TEXT) continue;
        const slot = slotOf(backend);
        if (slot !== null) slots.add(slot);
      }
      return [...slots];
    },
    formOwner: (node) => {
      const here = info(node);
      if (!here || !FORM_CONTROLS.has(here.tag)) return null;
      const id = here.attrs.get('form');
      if (id !== undefined) {
        const form = byId(node, id);
        return form !== null && info(form)?.tag === 'FORM' ? form : null;
      }
      return within(node, (up) => up.tag === 'FORM');
    },
    labelControl: (node) => {
      const here = info(node);
      if (!here) return null;
      const id = here.attrs.get('for');
      if (id !== undefined) {
        const control = byId(node, id);
        return control !== null && labelable(info(control)) ? control : null;
      }
      for (const [backend, candidate] of index) {
        if (candidate.frame === here.frame && labelable(candidate) && within(backend, (up) => up === here) !== null) return backend;
      }
      return null;
    },
    formButtons: (form) => {
      const frame = info(form)?.frame;
      return [...index.keys()].filter((backend) => info(backend)?.frame === frame && ['BUTTON', 'INPUT'].includes(info(backend)?.tag ?? '') && view.formOwner(backend) === form);
    },
    baseTarget: (node) => {
      const frame = info(node)?.frame;
      if (frame === undefined) return null;
      const base = first(frame, (candidate) => candidate.tag === 'BASE' && candidate.attrs.has('target'));
      return base === null ? null : (info(base)?.attrs.get('target') ?? null);
    },
    // Only an element that holds a frame (an SVG-namespaced `iframe`, say, holds none).
    hasFrame: (name) => [...index.values()].some((node) => (node.tag === 'IFRAME' || node.tag === 'FRAME') && node.childFrame !== undefined && node.attrs.get('name') === name),
  };
  return view;
}
