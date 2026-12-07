/**
 * The page side of "attach the current page": one read-only function, bundled as
 * `page-context-runtime.js` (src/entrypoints/page-context-runtime.ts) and loaded by the side panel
 * with `chrome.scripting.executeScript` into the isolated world of the tab in front, top frame
 * only. It turns what a person can see of the main content into compact Markdown.
 *
 * It never reads: the value of any form control, editable content, password, payment or
 * one-time-code fields, hidden or invisible nodes, scripts and metadata other than the title and
 * description, frames (same-origin ones included), cookies, storage or page JavaScript objects. It
 * changes nothing in the page, keeps no state there, and stops at fixed text, node and time limits.
 *
 * Bundled into pages, so it must stay free of the schema library and of extension-page code. It
 * has nothing in common with the connected-browser page script but the sensitive-field rule.
 */
import { isSensitiveField, isTextEntryField } from '@/browser/sensitive';

export interface PageContextRequest {
  /** Stop after about this many characters of page text. */
  maxChars: number;
  maxSelectionChars: number;
  /** Stop walking the page after this long. */
  budgetMs: number;
}

export type PageContextResponse =
  | { ok: true; url: string; title: string; description: string; selection: string; text: string; truncated: boolean }
  /** `unsupported`: not an HTML or plain-text document (a PDF viewer, an image). */
  | { ok: false; code: 'unsupported' | 'internal' };

/** Elements visited at most, whatever the time budget says. */
export const PAGE_CONTEXT_MAX_NODES = 20_000;

export function pageContextRun(request: PageContextRequest): PageContextResponse {
  /** Never read: code, media, frames and every form control (their values are not page content). */
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'OBJECT', 'EMBED', 'IFRAME', 'FRAME',
    'FRAMESET', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'OPTGROUP', 'DATALIST', 'BUTTON', 'DIALOG', 'NAV', 'ASIDE', 'IMG', 'PICTURE', 'MAP',
  ]);
  /** Page furniture, by role. */
  const SKIP_ROLES = new Set(['navigation', 'complementary', 'search', 'menu', 'menubar', 'toolbar', 'dialog', 'alertdialog', 'banner', 'contentinfo']);
  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'UL', 'OL', 'DL', 'DT', 'DD', 'TABLE', 'FIGURE', 'FIGCAPTION', 'DETAILS', 'SUMMARY',
    'ADDRESS', 'FORM', 'FIELDSET', 'LABEL',
  ]);
  const SUPPORTED_TYPES = new Set(['text/html', 'application/xhtml+xml', 'text/plain']);
  const CELL_MAX = 200;

  const tagOf = (el: Element) => el.tagName.toUpperCase();
  const attr = (el: Element, name: string) => el.getAttribute(name);
  const collapse = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
  const now = () => (typeof performance === 'undefined' ? Date.now() : performance.now());

  function isVisible(el: Element): boolean {
    if ((el as HTMLElement).hidden || attr(el, 'aria-hidden') === 'true') return false;
    const view = el.ownerDocument.defaultView;
    const style = view ? view.getComputedStyle(el) : null;
    if (style) {
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      // Text nobody can see is not page content, and is where a page would hide instructions for an agent.
      if (style.opacity === '0' || Number.parseFloat(style.fontSize) === 0) return false;
      if (style.display === 'contents') return true;
    }
    if (el.getClientRects().length === 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 && rect.height <= 1) return false;
    const scrollX = view?.scrollX ?? 0;
    const scrollY = view?.scrollY ?? 0;
    // Parked far outside the page, above or to the left of where scrolling can reach.
    return rect.right + scrollX > 0 && rect.bottom + scrollY > 0;
  }

  /** Editable content and secret fields: what the person typed is theirs, not the page's. */
  function isPrivate(el: Element): boolean {
    const field = { tag: tagOf(el), type: attr(el, 'type'), autocomplete: attr(el, 'autocomplete'), name: attr(el, 'name'), id: attr(el, 'id'), role: attr(el, 'role'), contenteditable: attr(el, 'contenteditable') };
    if (isTextEntryField(field) || isSensitiveField(field)) return true;
    return (el as HTMLElement).isContentEditable === true;
  }

  function skipped(el: Element): boolean {
    const tag = tagOf(el);
    if (SKIP_TAGS.has(tag) || isPrivate(el)) return true;
    // The site's own header and footer (a header inside an article is content).
    if ((tag === 'HEADER' || tag === 'FOOTER') && el.parentElement === document.body) return true;
    const role = collapse(attr(el, 'role')).split(' ')[0]?.toLowerCase();
    return (role !== undefined && SKIP_ROLES.has(role)) || !isVisible(el);
  }

  /** True when `node` sits in something the walk would skip (used for the selection). */
  function insideSkipped(node: Node | null): boolean {
    for (let el = node && node.nodeType === 1 ? (node as Element) : (node?.parentElement ?? null); el; el = el.parentElement) {
      if (tagOf(el) !== 'BODY' && tagOf(el) !== 'HTML' && (SKIP_TAGS.has(tagOf(el)) || isPrivate(el) || !isVisible(el))) return true;
    }
    return false;
  }

  /** The nearest ancestor that starts its own line, so two pieces of one sentence stay on one line. */
  function lineOf(node: Node): Element | null {
    for (let el = node.parentElement; el; el = el.parentElement) {
      const display = el.ownerDocument.defaultView?.getComputedStyle(el).display ?? '';
      if (!display.startsWith('inline') && display !== 'contents') return el;
    }
    return null;
  }

  /**
   * The selected text, built node by node under the same rules as the page text. The browser's own
   * `Selection.toString()` is never used: a selection that spans the page (select all) would bring
   * along editable drafts, form text and text nobody can see.
   */
  function readSelection(): string {
    const active = document.activeElement;
    // Chrome reports text selected inside a focused form control as the page selection: never take it.
    if (active && active !== document.body && (SKIP_TAGS.has(tagOf(active)) || isPrivate(active))) return '';
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return '';
    const range = selection.getRangeAt(0);
    const root = range.commonAncestorContainer;
    const limit = request.maxSelectionChars * 2;
    const allowed = new Map<Element, boolean>();
    const readable = (text: Node): boolean => {
      const parent = text.parentElement;
      if (!parent) return false;
      let known = allowed.get(parent);
      if (known === undefined) {
        known = !insideSkipped(parent);
        allowed.set(parent, known);
      }
      return known;
    };
    const nodes = root.nodeType === 3 ? [root] : [];
    if (root.nodeType !== 3) {
      const walker = document.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
      for (let node = walker.nextNode(), seen = 0; node && seen < PAGE_CONTEXT_MAX_NODES; node = walker.nextNode(), seen += 1) nodes.push(node);
    }
    const started = now();
    let out = '';
    let line: Element | null = null;
    for (const node of nodes) {
      if (out.length >= limit || now() - started > request.budgetMs) break;
      if (!range.intersectsNode(node) || !readable(node)) continue;
      const value = node.nodeValue ?? '';
      const piece = value.slice(node === range.startContainer ? range.startOffset : 0, node === range.endContainer ? range.endOffset : value.length).replace(/\s+/g, ' ');
      if (!piece.trim()) continue;
      const here = lineOf(node);
      if (out && here !== line) out = `${out.trimEnd()}\n`;
      line = here;
      out += out.endsWith('\n') || out.endsWith(' ') || !out ? piece.replace(/^ /, '') : piece;
    }
    return out.trim().slice(0, limit);
  }

  /** The main content when the page marks it; otherwise the whole body. */
  function contentRoot(): Element | null {
    const visible = (selector: string) => [...document.querySelectorAll(selector)].filter((el) => !insideSkipped(el));
    const main = visible('main, [role="main"]');
    if (main.length === 1) return main[0]!;
    const articles = visible('article');
    if (articles.length === 1 && collapse(articles[0]!.textContent).length >= 200) return articles[0]!;
    return document.body;
  }

  try {
    if (!SUPPORTED_TYPES.has(document.contentType)) return { ok: false, code: 'unsupported' };

    const started = now();
    const out: string[] = [];
    let length = 0;
    let pending = 0;
    let lineStart = true;
    let visited = 0;
    let truncated = false;

    const breakLine = (lines: number) => {
      if (length > 0) pending = Math.max(pending, lines);
      lineStart = true;
    };
    const write = (text: string) => {
      if (!text) return;
      if (pending) {
        out.push('\n'.repeat(pending));
        length += pending;
        pending = 0;
      }
      out.push(text);
      length += text.length;
      lineStart = false;
    };
    const full = () => {
      if (truncated) return true;
      if (length >= request.maxChars || visited >= PAGE_CONTEXT_MAX_NODES || now() - started > request.budgetMs) truncated = true;
      return truncated;
    };
    const lastChar = () => out[out.length - 1]?.slice(-1) ?? '';

    /** Plain text of an element, by the same rules as the walk, for table cells and headings. */
    const textOf = (el: Element, max: number): string => {
      const parts: string[] = [];
      const collect = (node: Node) => {
        for (const child of node.childNodes) {
          if (parts.length > 400) return;
          if (child.nodeType === 3) parts.push(child.nodeValue ?? '');
          else if (child.nodeType === 1 && !skipped(child as Element)) {
            visited += 1;
            collect(child);
          }
        }
      };
      collect(el);
      return collapse(parts.join(' ')).slice(0, max);
    };

    /** Text of a code block with its whitespace kept, by the same rules as the walk. */
    const preText = (el: Element, max: number): string => {
      let text = '';
      const collect = (node: Node) => {
        for (const child of node.childNodes) {
          if (text.length >= max || visited >= PAGE_CONTEXT_MAX_NODES) return;
          if (child.nodeType === 3) text += child.nodeValue ?? '';
          else if (child.nodeType === 1) {
            visited += 1;
            if (tagOf(child as Element) === 'BR') text += '\n';
            else if (!skipped(child as Element)) collect(child);
          }
        }
      };
      collect(el);
      return text.replace(/\s+$/, '').slice(0, max);
    };

    const walk = (node: Node, listDepth: number, ordered: { n: number } | null): void => {
      for (const child of node.childNodes) {
        if (full()) return;
        if (child.nodeType === 3) {
          let text = (child.nodeValue ?? '').replace(/\s+/g, ' ');
          if (lineStart || pending || lastChar() === ' ') text = text.replace(/^ /, '');
          write(text);
          continue;
        }
        if (child.nodeType !== 1) continue;
        const el = child as Element;
        visited += 1;
        if (skipped(el)) continue;
        const tag = tagOf(el);
        if (/^H[1-6]$/.test(tag)) {
          const heading = textOf(el, 300);
          if (heading) {
            breakLine(2);
            write(`${'#'.repeat(Number(tag[1]))} ${heading}`);
            breakLine(2);
          }
        } else if (tag === 'PRE') {
          const code = preText(el, Math.max(0, request.maxChars - length));
          if (code.trim()) {
            breakLine(2);
            write(`\`\`\`\n${code}\n\`\`\``);
            breakLine(2);
          }
        } else if (tag === 'BR') {
          breakLine(1);
        } else if (tag === 'HR') {
          breakLine(2);
          write('---');
          breakLine(2);
        } else if (tag === 'LI') {
          breakLine(1);
          write(`${'  '.repeat(Math.max(0, listDepth - 1))}${ordered ? `${(ordered.n += 1)}. ` : '- '}`);
          lineStart = true;
          walk(el, listDepth, null);
          breakLine(1);
        } else if (tag === 'UL' || tag === 'OL') {
          breakLine(listDepth ? 1 : 2);
          walk(el, listDepth + 1, tag === 'OL' ? { n: 0 } : null);
          breakLine(listDepth ? 1 : 2);
        } else if (tag === 'BLOCKQUOTE') {
          const quote = textOf(el, 2000);
          if (quote) {
            breakLine(2);
            write(`> ${quote}`);
            breakLine(2);
          }
        } else if (tag === 'TR') {
          const cells = [...el.children].filter((cell) => (tagOf(cell) === 'TD' || tagOf(cell) === 'TH') && !skipped(cell)).map((cell) => textOf(cell, CELL_MAX).replace(/\|/g, '/'));
          if (cells.some(Boolean)) {
            breakLine(1);
            write(`| ${cells.join(' | ')} |`);
            breakLine(1);
          }
        } else if (tag === 'CODE') {
          const code = textOf(el, 300);
          if (code) write(`\`${code}\``);
        } else {
          const block = BLOCK_TAGS.has(tag);
          if (block) breakLine(2);
          walk(el, listDepth, ordered);
          // Open shadow roots hold visible content too; closed ones cannot be reached, by design.
          const shadow = (el as HTMLElement).shadowRoot;
          if (shadow) walk(shadow, listDepth, null);
          if (block) breakLine(2);
        }
      }
    };

    const root = contentRoot();
    if (root) walk(root, 0, null);
    const description =
      document.querySelector('meta[name="description" i]')?.getAttribute('content') ?? document.querySelector('meta[property="og:description" i]')?.getAttribute('content') ?? '';
    return {
      ok: true,
      url: document.location.href,
      title: collapse(document.title).slice(0, 600),
      description: collapse(description).slice(0, 2000),
      selection: readSelection(),
      text: out.join('').trim(),
      truncated,
    };
  } catch {
    return { ok: false, code: 'internal' };
  }
}
