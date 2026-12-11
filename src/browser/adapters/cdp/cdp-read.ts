/**
 * `extract` and `select` for the Advanced adapter, read from what Chrome returned: the
 * accessibility tree of the element's frame and the DOM index. The rules are the outline's
 * (cdp-outline.ts): ignored nodes are skipped, a sensitive field reads `[redacted]` and nothing
 * below it is read, a node the DOM read does not know is treated like a secret one, frames inside
 * the element are left out. No script runs in the page.
 */
import { REDACTED, webAddress } from '../../extract-shape';
import { EXTRACT_CELL_MAX, EXTRACT_MAX_COLS, EXTRACT_MAX_LINKS, EXTRACT_MAX_ROWS } from '../../limits';
import { isSensitiveNode, isTextEntryNode, nameOf, property, roleOf, shownName, type AXNode, type DomInfo, type DomNode } from './cdp-outline';

const FORM_CONTROLS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);
/** Roles whose text starts on its own line. */
const BLOCK_ROLES = new Set(['paragraph', 'heading', 'listitem', 'row', 'cell', 'gridcell', 'columnheader', 'rowheader', 'blockquote', 'DescriptionListTerm', 'DescriptionListDetail', 'figure', 'form', 'table', 'grid', 'list']);
const TABLE_ROLES = new Set(['table', 'grid', 'treegrid']);
const CELL_ROLES = new Set(['cell', 'gridcell', 'columnheader', 'rowheader']);

const collapse = (text: unknown) => (typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text)).replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export interface AxIndex {
  byId: Map<string, AXNode>;
  byBackend: Map<number, AXNode>;
  root: AXNode | undefined;
}

export function indexAx(nodes: AXNode[]): AxIndex {
  const byId = new Map<string, AXNode>();
  const byBackend = new Map<number, AXNode>();
  for (const node of nodes) {
    byId.set(node.nodeId, node);
    if (node.backendDOMNodeId !== undefined && !byBackend.has(node.backendDOMNodeId)) byBackend.set(node.backendDOMNodeId, node);
  }
  return { byId, byBackend, root: nodes.find((node) => !node.parentId) ?? nodes[0] };
}

const childrenOf = (ax: AxIndex, node: AXNode): AXNode[] => (node.childIds ?? []).map((id) => ax.byId.get(id)).filter((child): child is AXNode => child !== undefined);

/**
 * Every node below `node` (not itself) that `pick` accepts; the walk does not go below a picked
 * node, nor at or below a node `stop` accepts.
 */
export function descendants(ax: AxIndex, node: AXNode, pick: (node: AXNode) => boolean, limit = 5_000, stop?: (node: AXNode) => boolean): AXNode[] {
  const found: AXNode[] = [];
  let seen = 0;
  const visit = (current: AXNode) => {
    for (const child of childrenOf(ax, current)) {
      if ((seen += 1) > limit) return;
      if (stop?.(child)) continue;
      if (pick(child)) found.push(child);
      else visit(child);
    }
  };
  visit(node);
  return found;
}

/**
 * Calls `emit` with every piece of text the outline would show at or below `node`, in order, with
 * a line break around blocks. `values`: also what form fields hold (`[redacted]` for a sensitive one).
 */
export function axPieces(ax: AxIndex, node: AXNode, dom: Map<number, DomInfo>, values: boolean, emit: (piece: string) => void): void {
  const visit = (current: AXNode, depth: number) => {
    if (depth > 512) return;
    const role = roleOf(current);
    const info = current.backendDOMNodeId === undefined ? undefined : dom.get(current.backendDOMNodeId);
    // Before anything else, ignored or not: nothing at or below a secret field is read.
    if (info !== undefined && isSensitiveNode(info, collapse(current.name?.value))) {
      if (values && !current.ignored && (isTextEntryNode(info) || FORM_CONTROLS.has(info.tag))) emit(` ${REDACTED} `);
      return;
    }
    const below = () => {
      for (const child of childrenOf(ax, current)) visit(child, depth + 1);
    };
    if (current.ignored) return below();
    if (role === 'StaticText') return emit(collapse(current.name?.value));
    if (role === 'InlineTextBox') return;
    if (role === 'LineBreak') return emit('\n');
    // A frame inside the element is another document: left out.
    if (role === 'Iframe' || role === 'IframePresentational') return;
    if (VALUE_ROLES.has(role) && current.backendDOMNodeId !== undefined) {
      // A field's text is its value: a field the DOM read does not know cannot be shown to hold no secret.
      if (values) emit(info === undefined ? ` ${REDACTED} ` : ` ${collapse(current.value?.value)} `);
      return;
    }
    if (role === 'img') return emit(` ${shownName(current, info)} `);
    const block = BLOCK_ROLES.has(role);
    if (block) emit('\n');
    below();
    if (block) emit('\n');
  };
  visit(node, 0);
}

export function axText(ax: AxIndex, node: AXNode, dom: Map<number, DomInfo>, values: boolean): string {
  let text = '';
  axPieces(ax, node, dom, values, (piece) => {
    text += piece;
  });
  return text;
}

/** A sensitive field: nothing at or below it is listed as a row, a cell or a link (axPieces' rule). */
const secretAt = (dom: Map<number, DomInfo>) => (node: AXNode): boolean => {
  const info = node.backendDOMNodeId === undefined ? undefined : dom.get(node.backendDOMNodeId);
  return info !== undefined && isSensitiveNode(info, collapse(node.name?.value));
};

const flat = (ax: AxIndex, node: AXNode, dom: Map<number, DomInfo>, values: boolean) => clip(collapse(axText(ax, node, dom, values)), EXTRACT_CELL_MAX);

/**
 * The rows of the table `node` is or sits in or, for a region (a landmark ref), the first table it
 * holds; null when there is none.
 */
export function axTable(ax: AxIndex, node: AXNode, dom: Map<number, DomInfo>, maxChars: number): { rows: string[][]; truncated: boolean } | null {
  const isTable = (candidate: AXNode) => !candidate.ignored && TABLE_ROLES.has(roleOf(candidate));
  const secret = secretAt(dom);
  let table: AXNode | undefined = node;
  for (let depth = 0; table && !TABLE_ROLES.has(roleOf(table)) && depth < 512; depth += 1) table = table.parentId === undefined ? undefined : ax.byId.get(table.parentId);
  if (!table || !TABLE_ROLES.has(roleOf(table))) table = descendants(ax, node, isTable, undefined, secret)[0];
  if (!table) return null;
  // A table inside a secret field is part of that field's value.
  for (let up: AXNode | undefined = table, depth = 0; up && depth < 512; depth += 1) {
    if (secret(up)) return { rows: [], truncated: false };
    up = up.parentId === undefined ? undefined : ax.byId.get(up.parentId);
  }
  const rows: string[][] = [];
  let truncated = false;
  let used = 0;
  for (const row of descendants(ax, table, (candidate) => !candidate.ignored && roleOf(candidate) === 'row', undefined, secret)) {
    if (rows.length >= EXTRACT_MAX_ROWS) {
      truncated = true;
      break;
    }
    const cellNodes = descendants(ax, row, (candidate) => !candidate.ignored && CELL_ROLES.has(roleOf(candidate)), undefined, secret);
    if (cellNodes.length > EXTRACT_MAX_COLS) truncated = true;
    const cells = cellNodes.slice(0, EXTRACT_MAX_COLS).map((cell) => flat(ax, cell, dom, true));
    used += cells.reduce((sum, cell) => sum + cell.length + 1, 0);
    if (used > maxChars) {
      truncated = true;
      break;
    }
    rows.push(cells);
  }
  return { rows, truncated };
}

/** The http(s) links at or below `node`; `base` resolves relative addresses (the frame's URL). */
export function axLinks(ax: AxIndex, node: AXNode, dom: Map<number, DomInfo>, base: string, maxChars: number): { links: Array<{ text: string; href: string }>; truncated: boolean } {
  const isLink = (candidate: AXNode) => !candidate.ignored && roleOf(candidate) === 'link';
  const anchors = [...(isLink(node) ? [node] : []), ...descendants(ax, node, isLink, undefined, secretAt(dom))];
  const links: Array<{ text: string; href: string }> = [];
  let truncated = false;
  let used = 0;
  for (const anchor of anchors) {
    const info = anchor.backendDOMNodeId === undefined ? undefined : dom.get(anchor.backendDOMNodeId);
    const href = webAddress(info?.attrs.get('href'), base);
    if (!href) continue;
    const text = flat(ax, anchor, dom, false) || clip(shownName(anchor, info), EXTRACT_CELL_MAX);
    used += text.length + href.length + 2;
    if (links.length >= EXTRACT_MAX_LINKS || used > maxChars) {
      truncated = true;
      break;
    }
    links.push({ text, href });
  }
  return { links, truncated };
}

/** One option of a dropdown as `select` matches it. `backend`: the node to press. */
export interface OptionChoice {
  backend: number;
  label: string;
  value: string | null;
  disabled: boolean;
}

/** The first option the request names: by value exactly, by label exactly, then by label whatever the case. */
export function pickOption(options: OptionChoice[], wanted: { value?: string; label?: string }): OptionChoice | undefined {
  if (wanted.value !== undefined) return options.find((option) => option.value === wanted.value);
  const label = collapse(wanted.label);
  return options.find((option) => option.label === label) ?? options.find((option) => option.label.toLowerCase() === label.toLowerCase());
}

const attributesOf = (node: DomNode): Map<string, string> => {
  const attrs = new Map<string, string>();
  const list = node.attributes ?? [];
  for (let i = 0; i + 1 < list.length; i += 2) attrs.set((list[i] as string).toLowerCase(), list[i + 1] as string);
  return attrs;
};

const textBelow = (node: DomNode): string => {
  let text = '';
  const visit = (current: DomNode) => {
    if (current.nodeType === 3) text += current.nodeValue ?? '';
    for (const child of current.children ?? []) visit(child);
  };
  visit(node);
  return collapse(text);
};

/** The options of a native `<select>`, from its DOM subtree (`DOM.describeNode` with `depth: -1`). */
export function nativeOptions(select: DomNode): OptionChoice[] {
  const options: OptionChoice[] = [];
  const visit = (node: DomNode, groupDisabled: boolean) => {
    for (const child of node.children ?? []) {
      const tag = child.nodeName.toUpperCase();
      const attrs = attributesOf(child);
      if (tag === 'OPTGROUP') visit(child, groupDisabled || attrs.has('disabled'));
      else if (tag === 'OPTION') {
        const text = textBelow(child);
        options.push({ backend: child.backendNodeId, label: collapse(attrs.get('label')) || text, value: attrs.get('value') ?? text, disabled: groupDisabled || attrs.has('disabled') });
      }
    }
  };
  visit(select, false);
  return options;
}

/**
 * The options an ARIA listbox or combobox shows now: below the element, below the popup it names
 * (`aria-controls`, `aria-owns`), else below any listbox of the frame.
 */
export function ariaOptions(ax: AxIndex, node: AXNode, info: DomInfo, dom: Map<number, DomInfo>): OptionChoice[] {
  const isOption = (candidate: AXNode) => !candidate.ignored && roleOf(candidate) === 'option' && candidate.backendDOMNodeId !== undefined;
  const ids = `${info.attrs.get('aria-controls') ?? ''} ${info.attrs.get('aria-owns') ?? ''}`.split(/\s+/).filter(Boolean);
  const named: AXNode[] = [];
  if (ids.length > 0) {
    for (const [backend, other] of dom) {
      const id = other.attrs.get('id');
      if (id === undefined || other.frame !== info.frame || !ids.includes(id)) continue;
      const popup = ax.byBackend.get(backend);
      if (popup) named.push(popup);
    }
  }
  let found = [node, ...named].flatMap((root) => descendants(ax, root, isOption));
  if (found.length === 0 && ax.root) {
    found = descendants(ax, ax.root, (candidate) => !candidate.ignored && roleOf(candidate) === 'listbox').flatMap((list) => descendants(ax, list, isOption));
  }
  return found.map((option) => {
    const optionInfo = dom.get(option.backendDOMNodeId as number);
    return {
      backend: option.backendDOMNodeId as number,
      label: optionInfo === undefined ? nameOf(option) : shownName(option, optionInfo),
      value: optionInfo?.attrs.get('data-value') ?? optionInfo?.attrs.get('value') ?? null,
      disabled: property(option, 'disabled') === true,
    };
  });
}
