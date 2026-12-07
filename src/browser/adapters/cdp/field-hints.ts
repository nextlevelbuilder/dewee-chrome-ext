/**
 * What names an editable element that is not a form control (content-editable, or given a
 * text-entry role), read from the `DOM.getDocument` tree: the same hints, found the same way, as
 * `fieldHints` in the page script (snapshot.ts). The sensitive-field rule looks in them for the
 * password, one-time-code and payment vocabulary, because a card-number or code widget built from
 * divs has no input type or `autocomplete` to go by.
 */
import { DATA_HINT_MAX, isTextEntryField } from '../../sensitive';
import type { DomInfo, DomNode } from './cdp-outline';

const ELEMENT = 1;
const TEXT = 3;

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();

function attributes(node: DomNode): Map<string, string> {
  const attrs = new Map<string, string>();
  const list = node.attributes ?? [];
  for (let i = 0; i + 1 < list.length; i += 2) attrs.set((list[i] as string).toLowerCase(), list[i + 1] as string);
  return attrs;
}

/** Like `textContent`: the text below the node, not into shadow roots or frames. */
function textOf(node: DomNode): string {
  let text = '';
  const visit = (current: DomNode) => {
    if (current.nodeType === TEXT) text += current.nodeValue ?? '';
    for (const child of current.children ?? []) visit(child);
  };
  visit(node);
  return collapse(text);
}

/** One document or shadow root: where an id or a label's `for` is looked up. */
interface Scope {
  ids: Map<string, DomNode>;
  labelsFor: Map<string, DomNode[]>;
}

interface Entry {
  node: DomNode;
  attrs: Map<string, string>;
  scope: Scope;
  /** The parent element; undefined at the top of a document or shadow root. */
  parent?: Entry;
}

/** Hints by backend node id, for every editable element that is not a form control. */
export function collectFieldHints(root: DomNode): Map<number, string[]> {
  const fields: Entry[] = [];
  const visit = (node: DomNode, scope: Scope, parent: Entry | undefined) => {
    let entry: Entry | undefined;
    if (node.nodeType === ELEMENT) {
      const attrs = attributes(node);
      entry = { node, attrs, scope, parent };
      const id = attrs.get('id');
      if (id && !scope.ids.has(id)) scope.ids.set(id, node);
      const target = node.nodeName.toUpperCase() === 'LABEL' ? attrs.get('for') : undefined;
      if (target) scope.labelsFor.set(target, [...(scope.labelsFor.get(target) ?? []), node]);
      if (isTextEntryField({ tag: node.nodeName, role: attrs.get('role'), contenteditable: attrs.has('contenteditable') ? (attrs.get('contenteditable') ?? '') : null })) fields.push(entry);
    }
    for (const child of node.children ?? []) visit(child, scope, entry);
    for (const shadow of node.shadowRoots ?? []) visit(shadow, { ids: new Map(), labelsFor: new Map() }, undefined);
    if (node.contentDocument) visit(node.contentDocument, { ids: new Map(), labelsFor: new Map() }, undefined);
  };
  visit(root, { ids: new Map(), labelsFor: new Map() }, undefined);

  const hints = new Map<number, string[]>();
  for (const field of fields) hints.set(field.node.backendNodeId, hintsOf(field));
  return hints;
}

/**
 * Marks, in the index, what a secret editable means for the nodes around it:
 * - the editable and everything inside it (`secretEditable`): the text there is the value;
 * - every node it sits in (`holdsSecret`): a name or value Chrome computes from that node's text
 *   would carry the value, so the node is walked instead of summed up in one line;
 * - every node named through text that holds one (`nameFromSecret`): by `aria-labelledby`, or by
 *   a `<label>` (wrapping it or by `for`) with the editable inside.
 * Shadow roots are followed like Chrome's own name computation; frames are separate documents.
 */
export function markSecretEditables(root: DomNode, index: Map<number, DomInfo>, isSecret: (info: DomInfo) => boolean): void {
  const secretIds = new Set<string>();
  const secretFor = new Set<string>();
  const mark = (node: DomNode, inside: boolean): boolean => {
    const info = index.get(node.backendNodeId);
    const secret = inside || (info?.hints !== undefined && isSecret(info));
    let holds = false;
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) holds = mark(child, secret) || holds;
    if (node.contentDocument) mark(node.contentDocument, false);
    if (info && secret) info.secretEditable = true;
    else if (info && holds) info.holdsSecret = true;
    if (info && (secret || holds)) {
      const id = info.attrs.get('id');
      if (id) secretIds.add(id);
      const target = info.tag === 'LABEL' ? info.attrs.get('for') : undefined;
      if (target) secretFor.add(target);
    }
    return secret || holds;
  };
  if (!mark(root, false)) return;

  const taint = (node: DomNode, labelled: boolean) => {
    const info = index.get(node.backendNodeId);
    if (info) {
      const id = info.attrs.get('id');
      const by = (info.attrs.get('aria-labelledby') ?? '').split(/\s+/).some((ref) => secretIds.has(ref));
      if (labelled || by || (id !== undefined && secretFor.has(id))) info.nameFromSecret = true;
    }
    const under = labelled || (info?.tag === 'LABEL' && (info.holdsSecret === true || info.secretEditable === true));
    for (const child of node.children ?? []) taint(child, under);
    for (const shadow of node.shadowRoots ?? []) taint(shadow, false);
    if (node.contentDocument) taint(node.contentDocument, false);
  };
  taint(root, false);
}

function hintsOf(field: Entry): string[] {
  const hints: string[] = [];
  const add = (text: string | undefined) => {
    if (text) hints.push(text);
  };
  const labelledBy = (entry: Entry) =>
    (entry.attrs.get('aria-labelledby') ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => entry.scope.ids.get(id))
      .filter((found): found is DomNode => found !== undefined)
      .map((found) => textOf(found))
      .join(' ');
  for (const name of ['aria-label', 'placeholder', 'aria-placeholder', 'title']) add(field.attrs.get(name));
  for (const [name, value] of field.attrs) {
    if (!name.startsWith('data-')) continue;
    add(name.slice(5));
    if (value.length <= DATA_HINT_MAX) add(value);
  }
  add(labelledBy(field));
  const id = field.attrs.get('id');
  if (id) for (const label of field.scope.labelsFor.get(id) ?? []) add(textOf(label));
  for (let entry = field.parent, grouped = false; entry; entry = entry.parent) {
    const tag = entry.node.nodeName.toUpperCase();
    if (tag === 'LABEL') add(textOf(entry.node));
    const role = (entry.attrs.get('role') ?? '').trim().toLowerCase().split(/\s+/)[0];
    if (grouped || (tag !== 'FIELDSET' && role !== 'group' && role !== 'radiogroup')) continue;
    const legend = tag === 'FIELDSET' ? (entry.node.children ?? []).find((child) => child.nodeName.toUpperCase() === 'LEGEND') : undefined;
    const named = [entry.attrs.get('aria-label') ?? '', labelledBy(entry), legend ? textOf(legend) : ''].filter(Boolean);
    // Only the nearest group that has a label counts.
    if (named.length > 0) grouped = true;
    for (const text of named) add(text);
  }
  return hints;
}
