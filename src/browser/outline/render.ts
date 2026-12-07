/**
 * Writes the text of a snapshot in one of the modes of relay contract 2 from the items an adapter
 * collected, and keeps what a later `delta` is compared with: the interactive outline as it was
 * last read, by ref. That baseline lives where the refs live (the page's isolated world, or the
 * debugger adapter in the service worker), for one tab and one generation, in memory only.
 */
import { shareableUrl } from '@/shared/shareable-url';
import { addHints } from './hints';
import { clipLines, fit, lineOf, renderOutline, renderRead, select, type OutlineItem, type OutlineMode } from './items';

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

function entriesOf(items: OutlineItem[]): Baseline['entries'] {
  const entries: Baseline['entries'] = new Map();
  for (const item of select(items, 'interactive', false)) {
    const line = lineOf(item).trim();
    entries.set(item.ref ?? `${item.kind}:${line}`, { line, parents: item.parents });
  }
  return entries;
}

const inScope = (key: string, entry: { parents: readonly string[] }, scope: string | undefined) => scope === undefined || key === scope || entry.parents.includes(scope);

/** The baseline after this snapshot. A scoped one replaces only what is inside its scope. */
function nextBaseline(previous: Baseline | undefined, items: OutlineItem[], request: RenderRequest): Baseline | undefined {
  const entries = entriesOf(items);
  if (request.scope === undefined) return { url: request.url, title: request.title, modal: dialogOf(items)?.ref ?? '', entries };
  // Part of a page says nothing about the rest: without an earlier whole snapshot there is nothing to compare with.
  if (!previous) return undefined;
  const merged: Baseline['entries'] = new Map([...previous.entries].filter(([key, entry]) => !inScope(key, entry, request.scope)));
  for (const [key, entry] of entries) merged.set(key, entry);
  return { ...previous, entries: merged };
}

/** `+` added, `~` changed, `-` removed, after a note when the address, the title or the open dialog changed. */
function delta(previous: Baseline, items: OutlineItem[], request: RenderRequest): string[] {
  const lines: string[] = [];
  if (request.scope === undefined) {
    if (previous.url !== request.url) lines.push(`url: ${safeUrl(request.url)}`);
    if (previous.title !== request.title) lines.push(`title: ${JSON.stringify(request.title)}`);
    const dialog = dialogOf(items);
    if ((dialog?.ref ?? '') !== previous.modal) lines.push(dialog ? `modal: opened${dialog.name ? ` ${JSON.stringify(dialog.name)}` : ''}` : 'modal: closed');
  }
  const now = entriesOf(items);
  const shown = new Set(select(items, 'interactive', request.viewportOnly).map((item) => item.ref ?? `${item.kind}:${lineOf(item).trim()}`));
  for (const [key, entry] of now) {
    const before = previous.entries.get(key);
    if (before?.line === entry.line || !shown.has(key)) continue;
    lines.push(`${before ? '~' : '+'} ${entry.line}`);
  }
  for (const [key, entry] of previous.entries) if (!now.has(key) && inScope(key, entry, request.scope)) lines.push(`- ${entry.line}`);
  return lines;
}

/** The text of one snapshot. `previous` is the baseline of the same tab and generation, if any. */
export function render(items: OutlineItem[], previous: Baseline | undefined, request: RenderRequest): Rendered {
  if (request.mode === 'outline') return { text: renderOutline(items, request.maxChars), mode: 'outline', baseline: previous };
  if (request.mode === 'read') return { text: renderRead(items, request.maxChars), mode: 'read', baseline: previous };
  addHints(items);
  const baseline = nextBaseline(previous, items, request);
  if (request.mode === 'full') return { text: fit(select(items, 'full', request.viewportOnly), request.maxChars), mode: 'full', baseline };
  const interactive = fit(select(items, 'interactive', request.viewportOnly), request.maxChars);
  if (request.mode === 'interactive') return { text: interactive, mode: 'interactive', baseline };
  if (!previous) return { text: interactive, mode: 'interactive', deltaFallback: true, baseline };
  const lines = delta(previous, items, request);
  const text = clipLines(lines.length > 0 ? lines : ['(no changes)'], request.maxChars);
  if (text.length > DELTA_MAX_SHARE * interactive.length) return { text: interactive, mode: 'interactive', deltaFallback: true, baseline };
  return { text, mode: 'delta', baseline };
}
