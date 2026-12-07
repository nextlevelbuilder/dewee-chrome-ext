/**
 * What names an editable element that is not a form control (content-editable, or given a
 * text-entry role), read from the `DOM.getDocument` tree: the same hints, found the same way, as
 * `fieldHints` in the page script (snapshot.ts). The sensitive-field rule looks in them for the
 * password, one-time-code and payment vocabulary, because a card-number or code widget built from
 * divs has no input type or `autocomplete` to go by.
 */
import { DATA_HINT_MAX, isTextEntryField } from '../../sensitive';
import type { DomNode } from './cdp-outline';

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
