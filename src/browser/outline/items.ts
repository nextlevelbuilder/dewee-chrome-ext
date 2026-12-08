/**
 * The outline of a page as a list of items, the form both page adapters produce for the snapshot
 * modes of relay contract 2: the bundled page script walks the DOM (page-walk.ts), the debugger
 * adapter walks Chrome's accessibility tree (adapters/cdp/cdp-items.ts). What a mode shows, what
 * is dropped first when the text is too long and how a delta is written is decided here once, so
 * the two adapters cannot drift apart.
 *
 * Nothing here touches the DOM or the schema library: the module is bundled into the page script.
 */

export type OutlineMode = 'interactive' | 'delta' | 'read' | 'outline' | 'full';

export type ItemKind = 'landmark' | 'heading' | 'control' | 'text' | 'img' | 'frame';

export interface OutlineItem {
  kind: ItemKind;
  /** Nesting: one step per landmark or frame around the item. */
  depth: number;
  /** Landmarks and controls have one. A landmark's ref only names a `scope`; it takes no input. */
  ref?: string;
  /** `button`, `link`, ... for a control; `nav`, `main`, `dialog`, `form`, `region`, ... for a landmark. */
  role: string;
  /** Already clipped, never the value of a sensitive field. */
  name: string;
  /** What follows the name, ready to print: ` value="x" checked disabled`, ` level=2`, ` href="/a"`. */
  state: string;
  /** Heading level, when known. */
  level?: number;
  /** Refs of the landmarks around the item, outermost first. */
  parents: readonly string[];
  inViewport: boolean;
  /** Inside an open dialog (or the dialog itself). */
  inDialog: boolean;
  /** Inside the page's main content. */
  inMain: boolean;
  /** Inside a navigation bar, page header, page footer or aside. */
  boilerplate: boolean;
  /** The `<article>` around the item (a counter), 0 when there is none. */
  article: number;
  /** Text of one block reads as one paragraph: consecutive items share the number. */
  block: number;
  /** A link: in `read` mode its name is part of the text. */
  link?: boolean;
  /** A password, payment or one-time-code field (or inside one): never a recipe step's target or a drift candidate. */
  sensitive?: true;
  /** What tells the control apart by itself (`icon:trash`, `id:save-draft`); asked only when a hint is needed. */
  own?: () => string;
  /** The row or card around the control (`in:Invoice #1042`); asked only when a hint is needed. */
  context?: () => string;
  /** Set by `addHints`. */
  hint?: string;
  /** Debugger adapter only: the DOM backend node id, for measuring where the item is. */
  node?: number;
}

/** ARIA landmark roles (and dialogs) as the outline names them. */
export const LANDMARK_ROLES: Readonly<Record<string, string>> = {
  navigation: 'nav',
  main: 'main',
  dialog: 'dialog',
  alertdialog: 'dialog',
  form: 'form',
  region: 'region',
  banner: 'banner',
  contentinfo: 'contentinfo',
  complementary: 'aside',
  search: 'search',
};
/** Landmarks that are page chrome: what is inside them is dropped first and left out of `read`. */
export const BOILERPLATE: ReadonlySet<string> = new Set(['nav', 'banner', 'contentinfo', 'aside']);
/** Elements whose text starts a new paragraph. */
export const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'P', 'DIV', 'LI', 'TR', 'TD', 'TH', 'PRE', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'UL', 'OL', 'DL', 'DT', 'DD', 'TABLE', 'FIGURE', 'FIGCAPTION', 'BR', 'HR',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'FOOTER', 'MAIN', 'NAV', 'ASIDE', 'FORM', 'DETAILS', 'SUMMARY',
]);

const quote = (text: string) => JSON.stringify(text);

/** One line of the outline, indented by the item's depth. */
export function lineOf(item: OutlineItem): string {
  const pad = '  '.repeat(item.depth);
  switch (item.kind) {
    case 'landmark':
      return `${pad}[${item.ref}] ${item.role}${item.name ? ` ${quote(item.name)}` : ''}${item.state}`;
    case 'control':
      return `${pad}[${item.ref}] ${item.role} ${quote(item.name)}${item.hint ? ` hint=${quote(item.hint)}` : ''}${item.state}`;
    case 'heading':
      return `${pad}heading ${quote(item.name)}${item.state}`;
    default:
      return `${pad}${item.kind} ${quote(item.name)}`;
  }
}

/** Kinds an `interactive` snapshot keeps: where things are and what can be used. */
const INTERACTIVE_KINDS: ReadonlySet<ItemKind> = new Set(['landmark', 'heading', 'control', 'frame']);

/** A landmark stays while something inside it is shown; an open dialog always stays. */
function pruneLandmarks(items: OutlineItem[]): OutlineItem[] {
  const used = new Set<string>();
  for (const item of items) if (item.kind !== 'landmark') for (const parent of item.parents) used.add(parent);
  return items.filter((item) => item.kind !== 'landmark' || item.role === 'dialog' || (item.ref !== undefined && used.has(item.ref)));
}

/** The items a mode shows, before the length limit. */
export function select(items: OutlineItem[], mode: 'interactive' | 'full', viewportOnly: boolean): OutlineItem[] {
  const kept = items.filter((item) => (mode === 'full' || INTERACTIVE_KINDS.has(item.kind)) && (!viewportOnly || item.kind === 'landmark' || item.inViewport));
  return pruneLandmarks(kept);
}

/** The lines of a mode are longer than `maxChars` allows, so some will be left out. */
export function overflows(items: OutlineItem[], mode: 'interactive' | 'full', maxChars: number): boolean {
  return select(items, mode, false).reduce((sum, item) => sum + lineOf(item).length + 1, 0) > Math.max(64, maxChars) - 48;
}

/**
 * Dropped last to first: an open dialog, what is on screen, the main content, the rest, page
 * chrome. Among what is on screen, page chrome goes before the content.
 */
function tier(item: OutlineItem): number {
  if (item.inDialog) return 0;
  if (item.inViewport) return item.boilerplate ? 1.5 : 1;
  if (item.boilerplate) return 4;
  return item.inMain ? 2 : 3;
}

/**
 * Keeps the outline within `maxChars`. When it does not fit, whole lines are left out, the least
 * important first (page header and footer, then what is off screen), never from the middle of a
 * line, and the last line says how many.
 */
export function fit(items: OutlineItem[], maxChars: number): string {
  return fitted(items, maxChars).text;
}

/** `fit`, with the items whose lines the text holds whole: what the reader was actually shown. */
export function fitted(items: OutlineItem[], maxChars: number): { text: string; kept: OutlineItem[] } {
  const budget = Math.max(64, maxChars) - 48;
  const lines = items.map(lineOf);
  let total = lines.reduce((sum, line) => sum + line.length + 1, 0);
  if (total <= budget) return { text: lines.join('\n'), kept: items };
  const dropped = new Set<number>();
  const order = items
    .map((item, index) => ({ index, rank: tier(item), landmark: item.kind === 'landmark' }))
    .filter((entry) => !entry.landmark)
    .sort((a, b) => b.rank - a.rank || b.index - a.index);
  for (const entry of order) {
    if (total <= budget) break;
    dropped.add(entry.index);
    total -= (lines[entry.index] as string).length + 1;
  }
  const kept = pruneLandmarks(items.filter((_, index) => !dropped.has(index)));
  const text = [...kept.map(lineOf), `… (truncated: ${items.length - kept.length} lines left out)`].join('\n');
  if (text.length <= maxChars) return { text, kept };
  // Landmark lines alone can still be too many on a page made of nothing else. The cut may fall
  // inside a line: only the lines before it count as shown.
  const cut = Math.max(0, maxChars - 16);
  const whole: OutlineItem[] = [];
  let end = -1;
  for (const item of kept) {
    end += lineOf(item).length + 1;
    if (end > cut) break;
    whole.push(item);
  }
  return { text: `${text.slice(0, cut)}\n… (truncated)`, kept: whole };
}

/** `outline` mode: the headings, each with the length of the text below it. Page chrome is not counted. */
export function renderOutline(items: OutlineItem[], maxChars: number): string {
  const sections: Array<{ title: string; chars: number }> = [{ title: '', chars: 0 }];
  for (const item of items) {
    if (item.boilerplate) continue;
    if (item.kind === 'heading') sections.push({ title: `heading ${quote(item.name)}${item.state}`, chars: 0 });
    else if (item.kind === 'text' || item.link) (sections[sections.length - 1] as { chars: number }).chars += item.name.length;
  }
  const lines = sections.filter((section) => section.title || section.chars > 0).map((section) => `${section.title || '(before the first heading)'} ~${section.chars} chars`);
  return clipLines(lines.length > 0 ? lines : ['(no headings or text)'], maxChars);
}

/** The items `read` mode reads: the one article of the page, else its main content, else all of it. */
function readable(items: OutlineItem[]): OutlineItem[] {
  const content = items.filter((item) => !item.boilerplate);
  const articles = new Set(content.map((item) => item.article).filter((id) => id !== 0));
  if (articles.size === 1) return content.filter((item) => item.article !== 0);
  return content.some((item) => item.inMain) ? content.filter((item) => item.inMain) : content;
}

/** `read` mode: the main content as text, headings marked with `#`, one paragraph per block. */
export function renderRead(items: OutlineItem[], maxChars: number): string {
  const paragraphs: string[] = [];
  let current = '';
  let block = -1;
  const flush = () => {
    if (current) paragraphs.push(current);
    current = '';
  };
  for (const item of readable(items)) {
    if (item.kind === 'heading') {
      flush();
      if (item.name) paragraphs.push(`${'#'.repeat(Math.min(6, Math.max(1, item.level ?? 2)))} ${item.name}`);
      block = -1;
      continue;
    }
    const piece = item.kind === 'text' || item.link ? item.name : item.kind === 'img' ? `[image: ${item.name}]` : '';
    if (!piece) continue;
    if (item.block !== block) flush();
    block = item.block;
    current = current ? `${current} ${piece}` : piece;
  }
  flush();
  return clipLines(paragraphs.length > 0 ? paragraphs : ['(no readable text)'], maxChars);
}

/** Whole lines from the top until `maxChars`; the last line says the rest was cut. */
export function clipLines(lines: string[], maxChars: number): string {
  return clipped(lines, maxChars).text;
}

/** `clipLines`, with how many of the lines the text holds whole. */
export function clipped(lines: string[], maxChars: number): { text: string; whole: number } {
  const budget = Math.max(64, maxChars) - 32;
  const kept: string[] = [];
  let used = 0;
  let whole = 0;
  for (const line of lines) {
    if (used + line.length + 1 > budget) {
      // One line longer than the whole budget is cut rather than dropped, so something is always read.
      if (kept.length === 0) kept.push(line.slice(0, Math.max(0, budget - 1)));
      kept.push('… (truncated)');
      break;
    }
    kept.push(line);
    used += line.length + 1;
    whole += 1;
  }
  return { text: kept.join('\n'), whole };
}
