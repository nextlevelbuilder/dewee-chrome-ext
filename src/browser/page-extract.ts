/**
 * Reads one element for the agent: its visible text, the table it is or sits in, the links in it,
 * or one allowlisted attribute. Everything follows the snapshot's rules (page-text.ts): hidden
 * nodes and frames outside the grant are left out and a sensitive field reads `[redacted]`. Every
 * list and string is capped here, so a huge page cannot produce a huge answer.
 */
import { REDACTED, tidyLines, webAddress } from './extract-shape';
import { EXTRACT_CELL_MAX, EXTRACT_HREF_MAX, EXTRACT_MAX_COLS, EXTRACT_MAX_LINKS, EXTRACT_MAX_ROWS } from './limits';
import { isSensitive, isTextEntry } from './sensitive-dom';
import { clip, collapse, tagOf, type PageKit } from './page-kit';
import { flatText, visibleText } from './page-text';
import type { PageRequest, PageResponse } from './snapshot';

type ExtractRequest = Extract<PageRequest, { op: 'extract' }>;
type ExtractResult = Extract<PageResponse, { ok: true; op: 'extract' }>;

/** The element is, or sits inside, a sensitive editable: its text is that field's value. */
function insideSecret(el: Element): boolean {
  for (let node: Element | null = el; node; node = node.parentElement) {
    if (isSensitive(node) && (node === el || isTextEntry(node))) return true;
  }
  return false;
}

function readText(kit: PageKit, el: Element, maxChars: number): { text: string; truncated: boolean } {
  let raw = '';
  let truncated = false;
  visibleText(kit, el, { values: true }, (piece) => {
    raw += piece;
    // Whitespace still shrinks, so read a little past the limit before stopping.
    if (raw.length <= maxChars * 2 + 1024) return true;
    truncated = true;
    return false;
  });
  return tidyLines(raw, maxChars, truncated);
}

const TABLES = 'table, [role="table"], [role="grid"]';
const CELLS = '[role="cell"], [role="gridcell"], [role="columnheader"], [role="rowheader"]';

function readTable(kit: PageKit, table: Element, maxChars: number): { rows: string[][]; truncated: boolean } {
  const native = tagOf(table) === 'TABLE';
  const rowNodes = native ? [...(table as HTMLTableElement).rows] : [...table.querySelectorAll('[role="row"]')];
  const rows: string[][] = [];
  let truncated = false;
  let used = 0;
  for (const row of rowNodes) {
    if (!kit.isShown(row)) continue;
    if (rows.length >= EXTRACT_MAX_ROWS) {
      truncated = true;
      break;
    }
    const cellNodes = native ? [...(row as HTMLTableRowElement).cells] : [...row.querySelectorAll(CELLS)];
    if (cellNodes.length > EXTRACT_MAX_COLS) truncated = true;
    // A cell inside a secret editable is part of that field's value, whatever the table around it.
    const cells = cellNodes.slice(0, EXTRACT_MAX_COLS).map((cell) => (insideSecret(cell) ? REDACTED : clip(flatText(kit, cell, { values: true }, EXTRACT_CELL_MAX), EXTRACT_CELL_MAX)));
    used += cells.reduce((sum, cell) => sum + cell.length + 1, 0);
    if (used > maxChars) {
      truncated = true;
      break;
    }
    rows.push(cells);
  }
  return { rows, truncated };
}

function readLinks(kit: PageKit, el: Element, maxChars: number): { links: Array<{ text: string; href: string }>; truncated: boolean } {
  const anchors = [...(tagOf(el) === 'A' ? [el] : []), ...el.querySelectorAll('a[href]')];
  const links: Array<{ text: string; href: string }> = [];
  let truncated = false;
  let used = 0;
  for (const anchor of anchors) {
    // A link inside a secret editable is part of that field's value: its text and address are left out.
    if (!kit.isShown(anchor) || insideSecret(anchor)) continue;
    const href = webAddress(anchor.getAttribute('href'), anchor.ownerDocument.baseURI);
    if (!href) continue;
    const text = clip(flatText(kit, anchor, { values: false }, EXTRACT_CELL_MAX) || kit.nameOf(anchor), EXTRACT_CELL_MAX);
    used += text.length + href.length + 2;
    if (links.length >= EXTRACT_MAX_LINKS || used > maxChars) {
      truncated = true;
      break;
    }
    links.push({ text, href });
  }
  return { links, truncated };
}

export function extract(kit: PageKit, request: ExtractRequest): PageResponse {
  const found = kit.resolve(request.ref, request.generation, 'read');
  if (!found.ok) return found;
  const el = found.el;
  const doc = el.ownerDocument;
  const base: Pick<ExtractResult, 'ok' | 'op' | 'kind' | 'url' | 'title'> = { ok: true, op: 'extract', kind: request.kind, url: document.location.href, title: collapse(document.title) };
  const maxChars = Math.max(1, request.maxChars);
  kit.outline(el);

  switch (request.kind) {
    case 'text': {
      if (insideSecret(el)) return { ...base, text: REDACTED, truncated: false };
      return { ...base, ...readText(kit, el, maxChars) };
    }
    case 'table': {
      // The table the element is or sits in, else the first shown one it holds (a landmark's ref names a region).
      const table = el.closest(TABLES) ?? [...el.querySelectorAll(TABLES)].find((candidate) => kit.isShown(candidate));
      // No table here: the same answer as for an element that is not there.
      if (!table || !doc.contains(table)) return { ok: false, code: 'element_not_found' };
      if (insideSecret(table)) return { ...base, rows: [], truncated: false };
      return { ...base, ...readTable(kit, table, maxChars) };
    }
    case 'links': {
      if (insideSecret(el)) return { ...base, links: [], truncated: false };
      return { ...base, ...readLinks(kit, el, maxChars) };
    }
    case 'attr': {
      // The schema pairs `attr` with this kind; anything else is a request built another way.
      if (!request.attr) return { ok: false, code: 'internal' };
      const raw = el.getAttribute(request.attr);
      if (request.attr === 'href') return { ...base, value: webAddress(raw, doc.baseURI), truncated: false };
      const value = raw === null ? null : collapse(raw);
      const limit = Math.min(maxChars, EXTRACT_HREF_MAX);
      return { ...base, value: value === null ? null : clip(value, limit), truncated: value !== null && value.length > limit };
    }
  }
}
