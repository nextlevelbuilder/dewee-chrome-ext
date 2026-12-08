/**
 * The live jsdom document as the debugger would describe it, so one page can be put through both
 * engines: the page script reads the document itself, the debugger outline reads these trees.
 */
import type { AXNode, DomNode } from '@/browser/adapters/cdp/cdp-outline';

const TEXT_ENTRY_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const NATIVE_ROLES: Record<string, string> = { BUTTON: 'button', A: 'link', H2: 'heading', INPUT: 'textbox' };

/** The live document as `DOM.getDocument` would return it, and the backend id given to each node. */
export function domTree(): { root: DomNode; ids: Map<Node, number> } {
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
export function axTree(ids: Map<Node, number>): AXNode[] {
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
      ...(TEXT_ENTRY_ROLES.has(role) ? { value: { type: 'string', value: element instanceof HTMLInputElement ? element.value : (element?.textContent ?? '') } } : {}),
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
