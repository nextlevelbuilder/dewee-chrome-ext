/**
 * Turns Chrome's accessibility tree (`Accessibility.getFullAXTree`) plus the DOM attributes
 * (`DOM.getDocument`) into the same compact outline the Standard adapter writes:
 * `[e12] button "Sign in"`, `heading "Account" level=1`, `text "..."`.
 *
 * The rules match the page script: values of sensitive fields (password, PIN, payment card,
 * one-time code; see sensitive.ts) are written as `value=[redacted]` whatever role the page gives
 * them, and so is the value of any node whose DOM attributes could not be read; a sensitive
 * editable that is not a form control (content-editable, or `role="textbox"`) is one redacted line
 * and nothing below it is read; ignored nodes (hidden, `aria-hidden`) are skipped; a frame is walked only when its origin
 * is in the grant and Chrome could read its tree here (in-process frames). Out-of-process frames
 * are left out, like cross-origin frames in Standard.
 */
import { OVERLAY_HOST_ID } from '../../indicator/overlay-view';
import { isEditableField, isSensitiveField, isTextEntryField, type FieldAttributes } from '../../sensitive';
import { collectFieldHints, markSecretEditables } from './field-hints';

export interface AXValue {
  type: string;
  value?: unknown;
}

export interface AXNode {
  nodeId: string;
  ignored: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: Array<{ name: string; value: AXValue }>;
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

/** A `DOM.Node` from `DOM.getDocument({ depth: -1, pierce: true })`, reduced to what is read. */
export interface DomNode {
  nodeId: number;
  backendNodeId: number;
  nodeType: number;
  nodeName: string;
  /** The text of a text node. */
  nodeValue?: string;
  /** On a document: the base URL it resolves relative URLs against (`<base href>` included). */
  baseURL?: string;
  attributes?: string[];
  children?: DomNode[];
  contentDocument?: DomNode;
  shadowRoots?: DomNode[];
  /** On a slotted node: the `<slot>` it is assigned to. */
  assignedSlot?: { backendNodeId: number };
  /** On a `<slot>` in a shadow tree: the nodes assigned to it. */
  distributedNodes?: Array<{ backendNodeId: number }>;
  /**
   * On a frame owner element (`<iframe>`): the frame it holds. Chrome also sets it on the root
   * element of every document (`<html>`), where it is the frame that document is in.
   */
  frameId?: string;
}

export interface DomInfo {
  tag: string;
  attrs: Map<string, string>;
  parent?: number;
  /** The `<slot>` the node is assigned to, as Chrome reported it: the click's path goes through it. */
  slot?: number;
  /** For a shadow host: its shadow root. */
  shadowRoot?: number;
  /** Frame whose document holds the node. */
  frame: string;
  /** For `<iframe>`/`<frame>` owners: the frame they hold. */
  childFrame?: string;
  /**
   * An element Chrome names in lower case: outside the HTML namespace (`<svg><input>`), or in a
   * document that is not HTML. Chrome gives HTML elements of an HTML document upper-case names.
   */
  foreign?: boolean;
  /** For frame owners: Chrome returned the frame's document here (an in-process frame), so its fields are indexed. */
  contentIndexed?: boolean;
  /** For a document: its base URL, as Chrome reported it. */
  baseUrl?: string;
  /** For an editable element that is not a form control: what names it (see field-hints.ts). */
  hints?: string[];
  /** The node is, or is inside, a sensitive editable that is not a form control. */
  secretEditable?: boolean;
  /** A sensitive editable sits inside the node: a name or value computed from its text would carry the secret. */
  holdsSecret?: boolean;
  /** The node is named through text that holds a sensitive editable (`aria-labelledby`, a `<label>`). */
  nameFromSecret?: boolean;
}

const TEXT_LINE_MAX = 300;
const VALUE_MAX = 200;

/** Roles that get a ref, the same list as the page script, plus Chrome's own names for some of them. */
export const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'switch', 'tab', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem',
]);
const ROLE_ALIASES: Record<string, string> = { PopUpButton: 'combobox', MenuListOption: 'option', ToggleButton: 'button', image: 'img' };
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);
const CHECK_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']);
/** Roles Chrome never names from the element's own text. Under any other, a secret editable's name could be its value. */
const NAME_NOT_FROM_TEXT = new Set([...VALUE_ROLES, 'generic']);
export const FORM_CONTROLS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

const collapse = (text: unknown) => (typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text)).replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function roleOf(node: Pick<AXNode, 'role'>): string {
  const raw = collapse(node.role?.value);
  return ROLE_ALIASES[raw] ?? raw;
}

export function nameOf(node: Pick<AXNode, 'name'>): string {
  return clip(collapse(node.name?.value), TEXT_LINE_MAX);
}

export function property(node: Pick<AXNode, 'properties'>, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value.value;
}

/** Indexes every DOM node by backend id with its tag, attributes, parent and frame. */
export function indexDom(root: DomNode, mainFrame: string): Map<number, DomInfo> {
  const index = new Map<number, DomInfo>();
  /** Slot assignments Chrome reported from the slot's side, applied once every node is indexed. */
  const distributed: Array<[number, number]> = [];
  const visit = (node: DomNode, parent: number | undefined, frame: string, documentChild: boolean) => {
    const attrs = new Map<string, string>();
    const list = node.attributes ?? [];
    for (let i = 0; i + 1 < list.length; i += 2) attrs.set((list[i] as string).toLowerCase(), list[i + 1] as string);
    // A document's root element carries the id of the frame it is in: it holds no frame. Any other
    // frame id on an element (one that differs, or sits deeper in the document) is a frame it holds.
    const held = node.nodeType === 1 && !(documentChild && node.frameId === frame) ? node.frameId : undefined;
    const owner = node.nodeType === 1 && (held !== undefined || node.contentDocument !== undefined);
    index.set(node.backendNodeId, {
      tag: node.nodeName.toUpperCase(),
      attrs,
      parent,
      frame,
      childFrame: held || undefined,
      ...(node.nodeType === 1 && node.nodeName !== node.nodeName.toUpperCase() ? { foreign: true } : {}),
      ...(owner ? { contentIndexed: node.contentDocument !== undefined } : {}),
      ...(node.nodeType === 9 && node.baseURL ? { baseUrl: node.baseURL } : {}),
      ...(node.assignedSlot ? { slot: node.assignedSlot.backendNodeId } : {}),
      ...(node.shadowRoots?.[0] ? { shadowRoot: node.shadowRoots[0].backendNodeId } : {}),
    });
    for (const assigned of node.distributedNodes ?? []) distributed.push([assigned.backendNodeId, node.backendNodeId]);
    for (const child of node.children ?? []) visit(child, node.backendNodeId, frame, node.nodeType === 9);
    for (const shadow of node.shadowRoots ?? []) visit(shadow, node.backendNodeId, frame, false);
    if (node.contentDocument) visit(node.contentDocument, node.backendNodeId, node.frameId ?? frame, false);
  };
  visit(root, undefined, mainFrame, false);
  for (const [assigned, slot] of distributed) {
    const info = index.get(assigned);
    if (info && info.slot === undefined) info.slot = slot;
  }
  for (const [backend, hints] of collectFieldHints(root)) {
    const info = index.get(backend);
    if (info) info.hints = hints;
  }
  markSecretEditables(root, index, (info) => isSensitiveField(fieldOf(info)));
  return index;
}

/** `name`: the accessible name Chrome computed, one more hint for an editable that is not a form control. */
export function fieldOf(info: DomInfo | undefined, name = ''): FieldAttributes & { readonly: boolean; contenteditable: string | null } {
  const attrs = info?.attrs ?? new Map<string, string>();
  return {
    tag: info?.tag ?? '',
    type: attrs.get('type') ?? '',
    autocomplete: attrs.get('autocomplete') ?? '',
    name: attrs.get('name') ?? '',
    id: attrs.get('id') ?? '',
    role: attrs.get('role') ?? '',
    readonly: attrs.has('readonly'),
    contenteditable: attrs.has('contenteditable') ? (attrs.get('contenteditable') ?? '') : null,
    hints: [...(info?.hints ?? []), ...(name ? [name] : [])],
  };
}

/**
 * The host of the extension's own indicator (its status, Pause and Stop), which is for the person
 * only. The accessibility tree sees into its closed shadow root, so every walker of the tree skips
 * it here: the agent never reads it, gets a ref for it or locates it. A look-alike in a frame is the
 * page's own content.
 */
export const isOwnIndicator = (info: DomInfo | undefined, mainFrame: string): boolean => info?.attrs.get('id') === OVERLAY_HOST_ID && info.frame === mainFrame;

export const isSensitiveNode = (info: DomInfo | undefined, name = ''): boolean => info !== undefined && (info.secretEditable === true || isSensitiveField(fieldOf(info, name)));
/** An editable element that is not a form control: content-editable, or given a text-entry role. */
export const isTextEntryNode = (info: DomInfo | undefined): boolean => info !== undefined && isTextEntryField(fieldOf(info));

/**
 * The name written for a node: never one Chrome may have computed from the text of a sensitive
 * editable that is not a form control (that text is the value). That rules out the name of a node
 * labelled through such text or holding such an editable, and, for the editable itself, a name
 * taken from its own text.
 */
export function shownName(node: Pick<AXNode, 'role' | 'name'>, info: DomInfo | undefined): string {
  if (info === undefined) return nameOf(node);
  if (info.nameFromSecret || info.holdsSecret) return '';
  if (!info.secretEditable && !(isTextEntryNode(info) && isSensitiveNode(info, nameOf(node)))) return nameOf(node);
  return NAME_NOT_FROM_TEXT.has(roleOf(node)) ? nameOf(node) : clip(collapse(info.attrs.get('aria-label')), TEXT_LINE_MAX);
}

export const isEditableNode =(info: DomInfo | undefined): boolean => info !== undefined && isEditableField(fieldOf(info));

export interface OutlineInput {
  /** Accessibility trees by frame id; the main frame's must be present. */
  trees: Map<string, AXNode[]>;
  mainFrame: string;
  dom: Map<number, DomInfo>;
  /** Frames (by id) whose origin is in the grant. */
  grantedFrames: Set<string>;
  maxChars: number;
  refFor(backendNodeId: number, frame: string): string;
}

/**
 * What follows a control's name about its content: ` type=password`, then its value or whether it
 * is checked. The value of a sensitive field, and of a node the DOM read does not know (added
 * between the two reads, so it cannot be checked), is written as `value=[redacted]`.
 */
export function fieldState(node: Pick<AXNode, 'value' | 'properties'>, role: string, info: DomInfo | undefined): string {
  const type = info?.tag === 'INPUT' && (info.attrs.get('type') ?? '').toLowerCase() === 'password' ? ' type=password' : '';
  // Before anything else: a sensitive field is redacted whatever role the page gives it.
  if (info === undefined || isSensitiveNode(info)) return `${type} value=[redacted]`;
  if (CHECK_ROLES.has(role)) return `${type}${property(node, 'checked') === 'true' || property(node, 'checked') === true ? ' checked' : ' unchecked'}`;
  if (VALUE_ROLES.has(role)) return `${type} value=${JSON.stringify(clip(collapse(node.value?.value), VALUE_MAX))}`;
  return type;
}

/** The page's title: the name of the main frame's root. */
export function titleOf(trees: Map<string, AXNode[]>, mainFrame: string): string {
  const nodes = trees.get(mainFrame) ?? [];
  return collapse((nodes.find((node) => !node.parentId) ?? nodes[0])?.name?.value);
}

export function formatOutline(input: OutlineInput): { text: string; title: string } {
  const lines: string[] = [];
  let used = 0;
  let full = false;
  const budget = Math.max(64, input.maxChars) - 32;
  const push = (line: string) => {
    if (full) return;
    if (used + line.length + 1 > budget) {
      full = true;
      lines.push('… (truncated)');
      return;
    }
    lines.push(line);
    used += line.length + 1;
  };

  const byId = (nodes: AXNode[]) => new Map(nodes.map((node) => [node.nodeId, node]));
  const rootOf = (nodes: AXNode[]) => nodes.find((node) => !node.parentId) ?? nodes[0];
  const walked = new Set<string>();

  const walkFrame = (frame: string, indent: string) => {
    const nodes = input.trees.get(frame);
    if (!nodes || walked.has(frame)) return;
    walked.add(frame);
    const map = byId(nodes);
    const root = rootOf(nodes);
    if (root) for (const id of root.childIds ?? []) walk(map, map.get(id), frame, indent);
  };

  const walk = (map: Map<string, AXNode>, node: AXNode | undefined, frame: string, indent: string) => {
    if (!node || full) return;
    const children = () => {
      for (const id of node.childIds ?? []) walk(map, map.get(id), frame, indent);
    };
    const role = roleOf(node);
    const info = node.backendDOMNodeId === undefined ? undefined : input.dom.get(node.backendDOMNodeId);
    if (isOwnIndicator(info, input.mainFrame)) return;
    // Before anything else, ignored or not: nothing below a secret field is read, whatever role Chrome
    // gives it (the accessibility tree lists a field's text as its children).
    if (info !== undefined && isSensitiveNode(info, collapse(node.name?.value))) {
      const shown = !node.ignored && node.backendDOMNodeId !== undefined;
      if (isTextEntryNode(info)) {
        // A secret editable that is not a form control is one redacted line.
        if (!shown) return;
        const name = shownName(node, info);
        const disabled = property(node, 'disabled') === true ? ' disabled' : '';
        push(`${indent}[${input.refFor(node.backendDOMNodeId as number, frame)}] ${INTERACTIVE_ROLES.has(role) ? role : 'textbox'} ${JSON.stringify(name)} value=[redacted]${disabled}`);
        return;
      }
      // A node from inside a secret editable (moved here by `aria-owns`) is part of its value.
      if (info.secretEditable) return;
      // A secret form control under a role that gets no ref: like the page script, nothing of it is written.
      if (FORM_CONTROLS.has(info.tag) && (!shown || !INTERACTIVE_ROLES.has(role))) return;
    }
    if (node.ignored) return children();
    // A node with a secret editable inside it is walked, not summed up in one line: the name or
    // value Chrome computed from its text would carry the secret, and the field gets its own line.
    if (info?.holdsSecret) return children();
    if (role === 'StaticText') {
      const text = collapse(node.name?.value);
      if (text) push(`${indent}text ${JSON.stringify(clip(text, TEXT_LINE_MAX))}`);
      return;
    }
    if (role === 'InlineTextBox' || role === 'LineBreak') return;
    if (role === 'Iframe' || role === 'IframePresentational') {
      const child = info?.childFrame;
      if (child && input.grantedFrames.has(child) && input.trees.has(child)) {
        push(`${indent}frame ${JSON.stringify(clip(shownName(node, info) || collapse(info?.attrs.get('title')), TEXT_LINE_MAX))}`);
        walkFrame(child, `${indent}  `);
      }
      return;
    }
    if (role === 'heading') {
      const level = property(node, 'level');
      push(`${indent}heading ${JSON.stringify(shownName(node, info))}${level !== undefined ? ` level=${String(level)}` : ''}`);
      return;
    }
    if (role === 'img') {
      const alt = shownName(node, info);
      if (alt) push(`${indent}img ${JSON.stringify(alt)}`);
      return;
    }
    if (INTERACTIVE_ROLES.has(role) && node.backendDOMNodeId !== undefined) {
      const disabled = property(node, 'disabled') === true ? ' disabled' : '';
      push(`${indent}[${input.refFor(node.backendDOMNodeId, frame)}] ${role} ${JSON.stringify(shownName(node, info))}${fieldState(node, role, info)}${disabled}`);
      return;
    }
    children();
  };

  walkFrame(input.mainFrame, '');
  return { text: lines.join('\n'), title: titleOf(input.trees, input.mainFrame) };
}
