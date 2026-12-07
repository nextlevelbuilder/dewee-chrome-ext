/**
 * Writes the text of a snapshot in one of the modes of relay contract 2 from the items an adapter
 * collected, and keeps what a later `delta` is compared with: the interactive outline as it was
 * last read, by ref. That baseline lives where the refs live (the page's isolated world, or the
 * debugger adapter in the service worker), for one tab and one generation, in memory only.
 */
import { shareableUrl } from '@/shared/shareable-url';
import { addHints } from './hints';
import { clipped, fitted, lineOf, renderOutline, renderRead, select, type OutlineItem, type OutlineMode } from './items';

export interface Baseline {
  url: string;
  title: string;
  /** The open dialog, by ref ('' when none). */
  modal: string;
  entries: Map<string, { line: string; parents: readonly string[] }>;
}

export interface RenderRequest {
  mode: OutlineMode;
  maxChars: number;
  viewportOnly: boolean;
  /** The ref the items were collected under, when the snapshot was scoped. */
  scope?: string;
  url: string;
  title: string;
}

export interface Rendered {
  text: string;
  /** The mode the text is in: `interactive` when a delta was asked for and could not be given. */
  mode: OutlineMode;
  deltaFallback?: true;
  /** What the next delta is compared with. */
  baseline: Baseline | undefined;
  /**
   * The refs whose lines the text holds, as their elements are now. Only these were shown to the
   * reader: a ref that was left out (off screen, cut for length, a mode without refs) is not here,
   * and neither is one that only page text spells out.
   */
  shown: string[];
}

/** A delta longer than this share of the whole interactive outline is not worth sending as one. */
export const DELTA_MAX_SHARE = 0.7;

const safeUrl = (url: string): string => {
  try {
    return shareableUrl(url);
  } catch {
    return '';
  }
};

const dialogOf = (items: OutlineItem[]) => items.find((item) => item.kind === 'landmark' && item.role === 'dialog');
const keyOf = (item: OutlineItem, line: string) => item.ref ?? `${item.kind}:${line}`;
const refsOf = (items: OutlineItem[]) => items.flatMap((item) => (item.ref === undefined ? [] : [item.ref]));

function entriesOf(items: OutlineItem[]): Baseline['entries'] {
  const entries: Baseline['entries'] = new Map();
  for (const item of select(items, 'interactive', false)) {
    const line = lineOf(item).trim();
    entries.set(keyOf(item, line), { line, parents: item.parents });
  }
  return entries;
}

const inScope = (key: string, entry: { parents: readonly string[] }, scope: string | undefined) => scope === undefined || key === scope || entry.parents.includes(scope);

/**
 * The baseline after a snapshot that printed `told`. Only what was printed goes in. `whole`: the
 * snapshot printed all there is (of the page, or of its scope), so what it did not print is gone;
 * otherwise what it left out (off screen, cut for length) stays as it was last printed, and a
 * later delta still reports it.
 */
function nextBaseline(previous: Baseline | undefined, told: Baseline['entries'], whole: boolean, items: OutlineItem[], request: RenderRequest): Baseline | undefined {
  // Part of a page says nothing about the rest: without an earlier whole snapshot there is nothing to compare with.
  if (request.scope !== undefined && !previous) return undefined;
  const before = [...(previous?.entries ?? [])].filter(([key, entry]) => !whole || (request.scope !== undefined && !inScope(key, entry, request.scope)));
  const entries: Baseline['entries'] = new Map([...before, ...told]);
  if (request.scope !== undefined && previous) return { ...previous, entries };
  return { url: request.url, title: request.title, modal: dialogOf(items)?.ref ?? '', entries };
}

/** The outline in `interactive` or `full` mode, with what it printed. */
function outline(items: OutlineItem[], previous: Baseline | undefined, request: RenderRequest, mode: 'interactive' | 'full'): Pick<Rendered, 'text' | 'baseline' | 'shown'> {
  const selected = select(items, mode, request.viewportOnly);
  const { text, kept } = fitted(selected, request.maxChars);
  const whole = !request.viewportOnly && kept.length === selected.length;
  return { text, shown: refsOf(kept), baseline: nextBaseline(previous, entriesOf(kept), whole, items, request) };
}

/** One line of a delta, and what reading it adds to what the reader knows. */
interface Change {
  line: string;
  /** The ref the line prints as its element is now. */
  ref?: string;
  apply(baseline: Baseline): void;
}

/** `+` added, `~` changed, `-` removed, after a note when the address, the title or the open dialog changed. */
function delta(previous: Baseline, items: OutlineItem[], request: RenderRequest): Change[] {
  const changes: Change[] = [];
  if (request.scope === undefined) {
    if (previous.url !== request.url) changes.push({ line: `url: ${safeUrl(request.url)}`, apply: (baseline) => void (baseline.url = request.url) });
    if (previous.title !== request.title) changes.push({ line: `title: ${JSON.stringify(request.title)}`, apply: (baseline) => void (baseline.title = request.title) });
    const dialog = dialogOf(items);
    const modal = dialog?.ref ?? '';
    if (modal !== previous.modal) {
      changes.push({ line: dialog ? `modal: opened${dialog.name ? ` ${JSON.stringify(dialog.name)}` : ''}` : 'modal: closed', apply: (baseline) => void (baseline.modal = modal) });
    }
  }
  const now = entriesOf(items);
  const refs = new Set(refsOf(items));
  const onScreen = new Set(select(items, 'interactive', request.viewportOnly).map((item) => keyOf(item, lineOf(item).trim())));
  for (const [key, entry] of now) {
    const before = previous.entries.get(key);
    if (before?.line === entry.line || !onScreen.has(key)) continue;
    changes.push({ line: `${before ? '~' : '+'} ${entry.line}`, ...(refs.has(key) ? { ref: key } : {}), apply: (baseline) => void baseline.entries.set(key, entry) });
  }
  for (const [key, entry] of previous.entries) {
    if (!now.has(key) && inScope(key, entry, request.scope)) changes.push({ line: `- ${entry.line}`, apply: (baseline) => void baseline.entries.delete(key) });
  }
  return changes;
}

/** The text of one snapshot. `previous` is the baseline of the same tab and generation, if any. */
export function render(items: OutlineItem[], previous: Baseline | undefined, request: RenderRequest): Rendered {
  if (request.mode === 'outline') return { text: renderOutline(items, request.maxChars), mode: 'outline', baseline: previous, shown: [] };
  if (request.mode === 'read') return { text: renderRead(items, request.maxChars), mode: 'read', baseline: previous, shown: [] };
  addHints(items);
  if (request.mode === 'full') return { ...outline(items, previous, request, 'full'), mode: 'full' };
  const interactive = outline(items, previous, request, 'interactive');
  if (request.mode === 'interactive') return { ...interactive, mode: 'interactive' };
  if (!previous) return { ...interactive, mode: 'interactive', deltaFallback: true };
  const changes = delta(previous, items, request);
  const { text, whole } = clipped(changes.length > 0 ? changes.map((change) => change.line) : ['(no changes)'], request.maxChars);
  if (text.length > DELTA_MAX_SHARE * interactive.text.length) return { ...interactive, mode: 'interactive', deltaFallback: true };
  // Only the lines the text holds whole were read: a change that was cut off is reported again next time.
  const baseline: Baseline = { ...previous, entries: new Map(previous.entries) };
  const shown: string[] = [];
  for (const change of changes.slice(0, whole)) {
    change.apply(baseline);
    if (change.ref !== undefined) shown.push(change.ref);
  }
  return { text, mode: 'delta', baseline, shown };
}
