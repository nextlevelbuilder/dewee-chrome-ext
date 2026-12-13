/**
 * The debugger adapter's view for new-context.ts: the same decision as the page script, read from
 * the DOM index of one `DOM.getDocument` (cdp-outline.ts). Only tag names and attributes are used.
 * Like the page script's view it is fail-closed: every `<base target>` and every submitter of a
 * form in the frame's document, shadow trees included, is offered to the decision.
 *
 * Frames are known here by their `name` attribute only (nothing is evaluated in the page), and a
 * frame of another origin can rename itself (`window.name`) whatever its attribute says. So a target
 * names a frame of this tab only when an `<iframe>`/`<frame>` carries it whose document the index
 * holds (an in-process frame) and whose origin is the acting document's, in the acting document or
 * in a same-origin document below it: what the page script, which can only ask a same-origin frame
 * its name, would also see. An `about:blank` or `srcdoc` frame has no origin of its own in the frame
 * tree's URL; it holds the origin of whoever put it there, which Chrome reports as the frame's
 * security origin. So it counts as same-origin only when that security origin is the acting
 * document's and, in addition, its owner neither sandboxes it into another origin nor names a page
 * to load (`keepsParentOrigin`). A target naming anything else (a sibling or parent
 * frame, a frame of another origin, an out-of-process frame, a blank frame under a frame of another
 * or unknown origin) counts as a new window and is refused.
 */
import { pingOutside, type ActivationView } from '../../new-context';
import type { DomInfo } from './cdp-outline';

/** What the decision needs beyond the document: the grant and where each frame is. */
export interface ActivationScope {
  /** The origins of the grant, for the URLs of a link's `ping`. */
  origins: readonly string[];
  /**
   * The security origin of each frame of the tab's frame tree, by frame id (`Page.getFrameTree`'s
   * `securityOrigin`, never the URL's): null when it is opaque (sandboxed) or unknown.
   */
  frameOrigins: ReadonlyMap<string, string | null>;
  /** Child frames whose document is `about:blank` or `srcdoc`: they count only when their owner keeps the parent's origin too. */
  blank: ReadonlySet<string>;
}

/**
 * The owner is an `<iframe>` or `<frame>` whose blank document is its parent's own. Not when it is
 * sandboxed without `allow-same-origin` (the document then has an origin of its own), and not when
 * its `src` names a page: a blank document takes the origin of whoever navigated the frame to it,
 * so a frame that loaded another origin's page and went blank afterwards may still belong to that
 * origin, which nothing read here can tell apart. `srcdoc` content always comes from the parent.
 */
export function keepsParentOrigin(info: DomInfo): boolean {
  if (info.tag !== 'IFRAME' && info.tag !== 'FRAME') return false;
  const sandbox = info.attrs.get('sandbox');
  if (sandbox !== undefined && !sandbox.toLowerCase().split(/\s+/).includes('allow-same-origin')) return false;
  if (info.attrs.has('srcdoc')) return true;
  const src = (info.attrs.get('src') ?? '').trim().toLowerCase();
  return src === '' || src === 'about:blank' || src.startsWith('javascript:');
}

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

export function indexActivationView(index: ReadonlyMap<number, DomInfo>, scope: ActivationScope): ActivationView<number> {
  const info = (node: number) => index.get(node);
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
  /** The form a control names with its `form` attribute, or the nearest `FORM` around it, whatever its namespace. */
  const formFound = (node: number): number | null => {
    const here = info(node);
    if (!here || !FORM_CONTROLS.has(here.tag)) return null;
    const id = here.attrs.get('form');
    if (id !== undefined) {
      const form = byId(node, id);
      return form !== null && info(form)?.tag === 'FORM' ? form : null;
    }
    return within(node, (up) => up.tag === 'FORM');
  };
  /** The form found is surely the owner only when it and the control are HTML elements of an HTML document. */
  const definiteOwner = (node: number): number | null => {
    const form = formFound(node);
    return form !== null && !info(node)?.foreign && !info(form)?.foreign ? form : null;
  };
  /**
   * See `ActivationView.parserFormOwners`: every `FORM` of the element's tree. Names alone cannot
   * tell an SVG `<form>` or `<button>` from an HTML one in a non-HTML document, where every element
   * is foreign, so a foreign control or form is never a definite owner: all the tree's forms count.
   */
  const parserOwners = (node: number): number[] => {
    const here = info(node);
    if (!here || !FORM_CONTROLS.has(here.tag) || definiteOwner(node) !== null) return [];
    // An HTML control whose `form` attribute names no form has none.
    if (!here.foreign && here.attrs.has('form') && formFound(node) === null) return [];
    const root = rootOf(node);
    const forms: number[] = [];
    for (const [backend, candidate] of index) {
      if (candidate.tag === 'FORM' && candidate.frame === here.frame && rootOf(backend) === root) forms.push(backend);
    }
    return forms;
  };
  /**
   * A frame owner in one of `frames` (all of `origin`) whose document the index holds and whose
   * frame shows exactly this origin, or is a blank or `srcdoc` frame that inherits it from there.
   */
  const sameOriginOwner = (owner: DomInfo, frames: ReadonlySet<string>, origin: string): boolean => {
    if (!frames.has(owner.frame) || (owner.tag !== 'IFRAME' && owner.tag !== 'FRAME') || owner.contentIndexed !== true || owner.childFrame === undefined) return false;
    // The document's own security origin decides, so a blank child of a sandboxed parent (opaque)
    // or a frame that navigated away and came back blank (the other origin's) never counts; a blank
    // or srcdoc one must also be kept by its owner, as the page script's view would see it.
    if (scope.frameOrigins.get(owner.childFrame) !== origin) return false;
    return !scope.blank.has(owner.childFrame) || keepsParentOrigin(owner);
  };
  /**
   * The frame of the node's document and every frame below it, through same-origin frames only
   * (blank and `srcdoc` ones inheriting it included), with that origin. Empty when the node's frame
   * has no origin of its own in the frame tree.
   */
  const framesFrom = (node: number): { frames: Set<string>; origin: string | null } => {
    const start = info(node)?.frame;
    // A blank or srcdoc acting document proves no frame name, as before: its origin is borrowed.
    const origin = start === undefined || scope.blank.has(start) ? null : (scope.frameOrigins.get(start) ?? null);
    if (start === undefined || origin === null) return { frames: new Set(), origin: null };
    const frames = new Set<string>([start]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const candidate of index.values()) {
        if (sameOriginOwner(candidate, frames, origin) && !frames.has(candidate.childFrame as string)) {
          frames.add(candidate.childFrame as string);
          grew = true;
        }
      }
    }
    return { frames, origin };
  };
  /** The base URL of the document of the node's frame (shadow trees resolve against it too). */
  const baseOf = (node: number): string | undefined => {
    const frame = info(node)?.frame;
    for (const candidate of index.values()) if (candidate.tag === DOCUMENT && candidate.frame === frame) return candidate.baseUrl;
    return undefined;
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
    formOwner: definiteOwner,
    // Chrome gives non-HTML elements (and every element of a non-HTML document) lower-case names.
    foreign: (node) => info(node)?.foreign === true,
    parserFormOwners: parserOwners,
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
      return [...index.keys()].filter((backend) => info(backend)?.frame === frame && ['BUTTON', 'INPUT'].includes(info(backend)?.tag ?? '') && (view.formOwner(backend) === form || parserOwners(backend).includes(form)));
    },
    // Every `<base target>` of the node's document: shadow trees and SVG-namespaced ones included.
    baseTargets: (node) => {
      const frame = info(node)?.frame;
      if (frame === undefined) return [];
      const targets: string[] = [];
      for (const candidate of index.values()) {
        const target = candidate.attrs.get('target');
        if (candidate.frame === frame && candidate.tag === 'BASE' && target !== undefined) targets.push(target);
      }
      return targets;
    },
    // Only an element that holds a frame (an SVG-namespaced `iframe`, say, holds none), in the
    // acting node's document or below it: a sibling frame a sandboxed document names is a new window.
    // The frame must be same-origin with the acting document (a blank or `srcdoc` one by inheriting
    // it), so its `name` attribute is that origin's own markup and no other origin's script can have
    // renamed the frame behind it.
    hasFrame: (node, name) => {
      const { frames, origin } = framesFrom(node);
      if (origin === null) return false;
      return [...index.values()].some((owner) => sameOriginOwner(owner, frames, origin) && owner.attrs.get('name') === name);
    },
    pingLeavesGrant: (link) => pingOutside(info(link)?.attrs.get('ping') ?? null, baseOf(link), scope.origins),
    documentElements: (node) => {
      const frame = info(node)?.frame;
      if (frame === undefined) return [];
      return [...index].flatMap(([backend, candidate]) => (candidate.frame === frame && !candidate.tag.startsWith('#') ? [backend] : []));
    },
  };
  return view;
}
