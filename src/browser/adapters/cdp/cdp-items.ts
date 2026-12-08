/**
 * Walks Chrome's accessibility tree into outline items (outline/items.ts) for the snapshot modes
 * of relay contract 2: the debugger adapter's counterpart of page-walk.ts. The rules about what
 * may be read are those of the v1 outline (cdp-outline.ts): nothing below a sensitive field, no
 * name computed from the text of a secret editable, a frame only when its origin is granted and
 * Chrome could read its tree here.
 *
 * Where an item sits on screen is not known from the tree; the adapter measures the items that
 * carry a `node` when a mode needs it.
 */
import { OVERLAY_HOST_ID } from '../../indicator/overlay-view';
import { contextHint, CONTEXT_MAX, iconFromClass, iconFromValue, ownHint, shortHref } from '../../outline/hints';
import { BLOCK_TAGS, BOILERPLATE, LANDMARK_ROLES, type OutlineItem } from '../../outline/items';
import { fieldState, FORM_CONTROLS, INTERACTIVE_ROLES, isSensitiveNode, isTextEntryNode, property, roleOf, shownName, type AXNode, type DomInfo } from './cdp-outline';

export interface ItemsInput {
  /** Accessibility trees by frame id; the main frame's must be present. */
  trees: Map<string, AXNode[]>;
  mainFrame: string;
  dom: Map<number, DomInfo>;
  /** Frames (by id) whose origin is in the grant. */
  grantedFrames: Set<string>;
  /** The page's address: what a link's address is read against. */
  baseUrl: string;
  /** Collect text and images too (`full`, `read`, `outline`). */
  text: boolean;
  /** Read only this element and what is inside it. */
  scope?: { backend: number; frame: string };
  /** The ref of a node, new or known. `container`: a landmark, which only names a scope. */
  refFor(backend: number, frame: string, container: boolean): string;
  /** The ref a landmark already has, if any. */
  landmarkRef(backend: number): string | undefined;
}

interface Env {
  depth: number;
  parents: readonly string[];
  inDialog: boolean;
  inMain: boolean;
  boilerplate: boolean;
  article: number;
  /** The nearest row, list item or article around the node. */
  row?: AXNode;
}

const TEXT_LINE_MAX = 300;
/** Chrome calls the row of a table it takes for layout (no header cells) `LayoutTableRow`. */
const ROW_ROLES = new Set(['row', 'LayoutTableRow', 'listitem', 'article']);
const ROW_TAGS = new Set(['TR', 'LI', 'ARTICLE']);
/** How many nodes of a row are looked at for what it is called. */
const ROW_NODES = 80;
/** How far above an icon the control it belongs to is looked for. */
const ICON_DEPTH = 4;

const collapse = (text: unknown) => (typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text)).replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The icon each element shows, by the class or attribute of what is drawn in or on it. */
function iconsOf(dom: Map<number, DomInfo>): Map<number, string> {
  const icons = new Map<number, string>();
  for (const [backend, info] of dom) {
    const icon =
      iconFromClass(info.attrs.get('class')) ||
      iconFromValue(info.attrs.get('data-icon')) ||
      iconFromValue(info.attrs.get('data-lucide')) ||
      (info.tag === 'USE' ? iconFromValue(info.attrs.get('href') ?? info.attrs.get('xlink:href')) : '');
    if (!icon) continue;
    for (let node: number | undefined = backend, depth = 0; node !== undefined && depth <= ICON_DEPTH; node = dom.get(node)?.parent, depth += 1) {
      if (!icons.has(node)) icons.set(node, icon);
    }
  }
  return icons;
}

export function collectAxItems(input: ItemsInput): OutlineItem[] {
  const items: OutlineItem[] = [];
  let block = 0;
  let articles = 0;
  let icons: Map<number, string> | undefined;
  const walked = new Set<string>();
  const infoOf = (node: AXNode) => (node.backendDOMNodeId === undefined ? undefined : input.dom.get(node.backendDOMNodeId));

  const place = (env: Env, node: AXNode) => ({
    depth: env.depth,
    parents: env.parents,
    inViewport: false,
    inDialog: env.inDialog,
    inMain: env.inMain,
    boilerplate: env.boilerplate,
    article: env.article,
    block,
    ...(node.backendDOMNodeId !== undefined ? { node: node.backendDOMNodeId } : {}),
  });

  /**
   * What a row or card is called: its heading, else its first text that is not inside a control.
   * Nothing below a sensitive field or a secret editable is looked at.
   */
  const rowName = (map: Map<string, AXNode>, row: AXNode): string => {
    let left = ROW_NODES;
    let firstText = '';
    const find = (node: AXNode | undefined): string => {
      if (!node || left <= 0) return '';
      left -= 1;
      const info = infoOf(node);
      if (info !== undefined && (info.secretEditable === true || isSensitiveNode(info, collapse(node.name?.value)))) return '';
      const role = roleOf(node);
      if (!node.ignored && !info?.holdsSecret) {
        if (INTERACTIVE_ROLES.has(role)) return '';
        if (role === 'heading') return shownName(node, info);
        if (role === 'StaticText' && !firstText) firstText = collapse(node.name?.value);
      }
      for (const id of node.childIds ?? []) {
        const found = find(map.get(id));
        if (found) return found;
      }
      return '';
    };
    return clip(find(row) || firstText, CONTEXT_MAX);
  };

  const stateOf = (node: AXNode, role: string, info: DomInfo | undefined): string => {
    let state = fieldState(node, role, info);
    if (role === 'link') {
      const href = shortHref(info?.attrs.get('href'), input.baseUrl);
      if (href) state += ` href=${JSON.stringify(href)}`;
    }
    const expanded = property(node, 'expanded');
    if (expanded === true) state += ' expanded';
    else if (expanded === false) state += ' collapsed';
    if (property(node, 'selected') === true) state += ' selected';
    if (property(node, 'required') === true) state += ' required';
    if (property(node, 'disabled') === true) state += ' disabled';
    return state;
  };

  const control = (map: Map<string, AXNode>, node: AXNode, frame: string, role: string, name: string, state: string, env: Env): OutlineItem => {
    const backend = node.backendDOMNodeId as number;
    const info = input.dom.get(backend);
    const row = env.row;
    return {
      kind: 'control',
      ref: input.refFor(backend, frame, false),
      role,
      name,
      state,
      ...place(env, node),
      ...(role === 'link' ? { link: true } : {}),
      // A control the document does not list cannot be checked: it counts as a secret field, as it does when it is described.
      ...(info === undefined || isSensitiveNode(info, collapse(node.name?.value)) ? { sensitive: true as const } : {}),
      own: () => ownHint({ icon: (icons ??= iconsOf(input.dom)).get(backend), description: info?.attrs.get('aria-description'), idents: [info?.attrs.get('data-testid'), info?.attrs.get('id'), info?.attrs.get('name')] }),
      context: () => (row ? contextHint(rowName(map, row)) : ''),
    };
  };

  const walkFrame = (frame: string, env: Env) => {
    const nodes = input.trees.get(frame);
    if (!nodes || walked.has(frame)) return;
    walked.add(frame);
    const map = new Map(nodes.map((node) => [node.nodeId, node]));
    const root = nodes.find((node) => !node.parentId) ?? nodes[0];
    for (const id of root?.childIds ?? []) walk(map, map.get(id), frame, env);
  };

  const walk = (map: Map<string, AXNode>, node: AXNode | undefined, frame: string, env: Env): void => {
    if (!node) return;
    const role = roleOf(node);
    const info = infoOf(node);
    const children = (inside: Env) => {
      for (const id of node.childIds ?? []) walk(map, map.get(id), frame, inside);
    };
    // The extension's own indicator (its status, Pause and Stop) is for the person, as in the v1
    // outline: the accessibility tree sees into its closed shadow root, so no ref is handed out for it.
    if (info?.attrs.get('id') === OVERLAY_HOST_ID && info.frame === input.mainFrame) return;
    // Before anything else, ignored or not: nothing below a secret field is read, whatever role Chrome
    // gives it (the accessibility tree lists a field's text as its children).
    if (info !== undefined && isSensitiveNode(info, collapse(node.name?.value))) {
      const shown = !node.ignored && node.backendDOMNodeId !== undefined;
      if (isTextEntryNode(info)) {
        // A secret editable that is not a form control is one redacted line.
        if (shown) items.push(control(map, node, frame, INTERACTIVE_ROLES.has(role) ? role : 'textbox', shownName(node, info), ` value=[redacted]${property(node, 'disabled') === true ? ' disabled' : ''}`, env));
        return;
      }
      // A node from inside a secret editable (moved here by `aria-owns`) is part of its value.
      if (info.secretEditable) return;
      // A secret form control under a role that gets no ref: nothing of it is written.
      if (FORM_CONTROLS.has(info.tag) && (!shown || !INTERACTIVE_ROLES.has(role))) return;
    }
    if (node.ignored) return children(env);
    const blockTag = info !== undefined && BLOCK_TAGS.has(info.tag);
    if (blockTag) block += 1;
    let inside = env;
    const landmark = LANDMARK_ROLES[role];
    if (landmark && node.backendDOMNodeId !== undefined) {
      // `shownName` leaves out a name Chrome may have computed from the text of a secret editable.
      const name = shownName(node, info);
      const ref = input.refFor(node.backendDOMNodeId, frame, true);
      const dialog = env.inDialog || landmark === 'dialog';
      items.push({ kind: 'landmark', ref, role: landmark, name, state: landmark === 'dialog' && property(node, 'modal') === true ? ' modal' : '', ...place({ ...env, inDialog: dialog }, node) });
      inside = { ...env, depth: env.depth + 1, parents: [...env.parents, ref], inDialog: dialog, inMain: env.inMain || landmark === 'main', boilerplate: env.boilerplate || BOILERPLATE.has(landmark) };
    }
    if (role === 'article') inside = { ...inside, article: inside.article || (articles += 1) };
    if (ROW_ROLES.has(role) || (info !== undefined && ROW_TAGS.has(info.tag))) inside = { ...inside, row: node };
    const below = () => {
      children(inside);
      if (blockTag) block += 1;
    };
    // A node with a secret editable inside it is walked, not summed up in one line: the name or
    // value Chrome computed from its text would carry the secret, and the field gets its own line.
    if (info?.holdsSecret) return below();
    if (role === 'StaticText') {
      const text = collapse(node.name?.value);
      if (text && input.text) items.push({ kind: 'text', role: 'text', name: clip(text, TEXT_LINE_MAX), state: '', ...place(env, node) });
      return;
    }
    if (role === 'InlineTextBox' || role === 'LineBreak') return;
    if (role === 'Iframe' || role === 'IframePresentational') {
      const child = info?.childFrame;
      if (child && input.grantedFrames.has(child) && input.trees.has(child)) {
        items.push({ kind: 'frame', role: 'frame', name: clip(shownName(node, info) || collapse(info?.attrs.get('title')), TEXT_LINE_MAX), state: '', ...place(env, node) });
        walkFrame(child, { ...env, depth: env.depth + 1, row: undefined });
      }
      return;
    }
    if (role === 'heading') {
      const level = Number(property(node, 'level')) || undefined;
      items.push({ kind: 'heading', role, name: shownName(node, info), state: level ? ` level=${level}` : '', ...(level ? { level } : {}), ...place(env, node) });
      if (blockTag) block += 1;
      return;
    }
    if (role === 'img') {
      const alt = shownName(node, info);
      if (alt && input.text) items.push({ kind: 'img', role, name: alt, state: '', ...place(env, node) });
      return;
    }
    if (INTERACTIVE_ROLES.has(role) && node.backendDOMNodeId !== undefined) {
      items.push(control(map, node, frame, role, shownName(node, info), stateOf(node, role, info), env));
      // A list of options built from elements is read through, so each option can be picked;
      // a native `<select>` stays one line with its value.
      if (role === 'listbox' && info?.tag !== 'SELECT') children({ ...inside, depth: inside.depth + 1 });
      if (blockTag) block += 1;
      return;
    }
    below();
  };

  const scope = input.scope;
  if (!scope) {
    walkFrame(input.mainFrame, { depth: 0, parents: [], inDialog: false, inMain: false, boilerplate: false, article: 0 });
    return items;
  }
  // A scoped walk starts at the element itself, under the landmarks around it that already have a ref.
  const nodes = input.trees.get(scope.frame) ?? [];
  const map = new Map(nodes.map((node) => [node.nodeId, node]));
  const start = nodes.find((node) => node.backendDOMNodeId === scope.backend);
  const env: Env = { depth: 0, parents: [], inDialog: false, inMain: false, boilerplate: false, article: 0 };
  const parents: string[] = [];
  for (let up = start?.parentId ? map.get(start.parentId) : undefined, depth = 0; up && depth < 512; up = up.parentId ? map.get(up.parentId) : undefined, depth += 1) {
    const landmark = up.ignored ? undefined : LANDMARK_ROLES[roleOf(up)];
    if (!landmark) continue;
    if (landmark === 'dialog') env.inDialog = true;
    if (landmark === 'main') env.inMain = true;
    if (BOILERPLATE.has(landmark)) env.boilerplate = true;
    const ref = up.backendDOMNodeId === undefined ? undefined : input.landmarkRef(up.backendDOMNodeId);
    if (ref) parents.unshift(ref);
  }
  walked.add(scope.frame);
  walk(map, start, scope.frame, { ...env, parents });
  return items;
}
