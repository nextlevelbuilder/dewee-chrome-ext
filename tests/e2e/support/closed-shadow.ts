/**
 * Looks inside the closed shadow roots the in-page Ask Dewee UI lives in. Page script cannot reach
 * them, and neither can Playwright's locators; the DevTools protocol can. Presses still go through
 * the real mouse, so the UI sees them as the person's.
 */
import type { CDPSession, Page } from '@playwright/test';

interface DomNode {
  nodeId: number;
  nodeType: number;
  nodeName: string;
  nodeValue: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: Array<DomNode & { shadowRootType?: string }>;
}

export interface ShadowView {
  /** `closed`, `open` or absent when there is no such element on the page. */
  mode: string | undefined;
  text: string;
  html: string;
  /** Whether an element with this class is present and not hidden. */
  shows(className: string): boolean;
}

const walk = (node: DomNode, visit: (node: DomNode) => void): void => {
  visit(node);
  for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) walk(child, visit);
};
const attr = (node: DomNode, name: string): string | undefined => {
  const list = node.attributes ?? [];
  for (let i = 0; i < list.length; i += 2) if (list[i] === name) return list[i + 1];
  return undefined;
};
function textOf(node: DomNode): string {
  let out = '';
  walk(node, (inner) => {
    if (inner.nodeType === 3) out += inner.nodeValue;
  });
  return out;
}
const hasClass = (node: DomNode, className: string) => (attr(node, 'class') ?? '').split(/\s+/).includes(className);

export class ClosedShadow {
  private constructor(
    private readonly page: Page,
    private readonly cdp: CDPSession,
  ) {}

  static async attach(page: Page): Promise<ClosedShadow> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('DOM.enable');
    return new ClosedShadow(page, cdp);
  }

  private async hosts(tag: string): Promise<DomNode[]> {
    const { root } = (await this.cdp.send('DOM.getDocument', { depth: -1, pierce: true })) as unknown as { root: DomNode };
    const found: DomNode[] = [];
    walk(root, (node) => {
      if (node.nodeName === tag.toUpperCase()) found.push(node);
    });
    return found;
  }

  async count(tag: string): Promise<number> {
    return (await this.hosts(tag)).length;
  }

  /** What the `index`-th element with this tag holds in its shadow root. */
  async view(tag: string, index = 0): Promise<ShadowView> {
    const root = (await this.hosts(tag))[index]?.shadowRoots?.[0];
    if (!root) return { mode: undefined, text: '', html: '', shows: () => false };
    const { outerHTML } = await this.cdp.send('DOM.getOuterHTML', { nodeId: root.nodeId });
    // A constructed style sheet is not in the tree; a `<style>` fallback would be, so leave it out of the text.
    const parts: string[] = [];
    for (const child of root.children ?? []) if (child.nodeName !== 'STYLE') parts.push(textOf(child));
    return {
      mode: root.shadowRootType,
      text: parts.join(''),
      html: outerHTML,
      shows(className) {
        let shown = false;
        const visit = (node: DomNode, hidden: boolean) => {
          const off = hidden || attr(node, 'hidden') !== undefined;
          if (!off && hasClass(node, className)) shown = true;
          for (const child of node.children ?? []) visit(child, off);
        };
        visit(root, false);
        return shown;
      },
    };
  }

  /** Where the first element with this class inside `tag` is drawn, in viewport pixels. */
  async box(tag: string, className: string, index = 0): Promise<{ x: number; y: number }> {
    const root = (await this.hosts(tag))[index]?.shadowRoots?.[0];
    let match: DomNode | undefined;
    if (root) walk(root, (node) => (match ??= hasClass(node, className) ? node : undefined));
    if (!match) throw new Error(`no .${className} in <${tag}>`);
    const { model } = await this.cdp.send('DOM.getBoxModel', { nodeId: match.nodeId });
    return { x: model.border[0]!, y: model.border[1]! };
  }

  /** Presses, with the real mouse, the first visible button in `tag` whose label or text is `name`. */
  async press(tag: string, name: string, index = 0): Promise<void> {
    const root = (await this.hosts(tag))[index]?.shadowRoots?.[0];
    if (!root) throw new Error(`no <${tag}> on the page`);
    let match: DomNode | undefined;
    const visit = (node: DomNode, hidden: boolean) => {
      const off = hidden || attr(node, 'hidden') !== undefined;
      if (!match && !off && node.nodeName === 'BUTTON' && (attr(node, 'aria-label') === name || textOf(node).trim() === name)) match = node;
      for (const child of node.children ?? []) visit(child, off);
    };
    visit(root, false);
    if (!match) throw new Error(`no button "${name}" in <${tag}>`);
    const { model } = await this.cdp.send('DOM.getBoxModel', { nodeId: match.nodeId });
    const [x1, y1, , , x3, y3] = model.content as number[];
    await this.page.mouse.click((x1! + x3!) / 2, (y1! + y3!) / 2);
  }
}
