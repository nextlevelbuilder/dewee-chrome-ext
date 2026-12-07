/**
 * Hints that tell apart controls an outline would otherwise print alike: a button without a name
 * (`[e14] button ""`) and controls that share role and name (the `Edit` and `Delete` of every table
 * row). A hint is short and comes from what describes the control, never from what was typed into
 * it: its icon, its description, its id, or the row or card it sits in. The adapters gather those
 * candidates; the choice between them is made here.
 */
import { shareableUrl } from '@/shared/shareable-url';
import { hasSecretWord } from '../sensitive';
import type { OutlineItem } from './items';

export const HINT_MAX = 60;
/** How much of a row's or card's text names it. */
export const CONTEXT_MAX = 40;
const HREF_MAX = 120;

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** Class prefixes of the common icon sets: what follows names the icon. */
const ICON_CLASS = /^(?:icon|icons|ico|fa|fas|far|fab|bi|ti|mdi|ri|lucide|glyphicon|octicon|codicon|heroicon|feather|ph|tabler|anticon|material-symbols|svg-icon)[-_](.+)$/i;
/** Words an icon class carries besides the icon's name. */
const ICON_NOISE = new Set(['icon', 'icons', 'fw', 'lg', 'sm', 'xs', 'xl', '2x', '3x', 'solid', 'regular', 'outline', 'outlined', 'filled', 'fill', 'line', 'spin']);

const iconWord = (raw: string): string => {
  const name = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return name && name.length <= 32 && !ICON_NOISE.has(name) && !/^\d+$/.test(name) ? name : '';
};

/** The icon a class list names (`fa fa-trash`, `lucide lucide-pencil`, `icon-close`), or ''. */
export function iconFromClass(classes: string | null | undefined): string {
  for (const token of (classes ?? '').split(/\s+/)) {
    const name = iconWord(ICON_CLASS.exec(token)?.[1] ?? '');
    if (name) return name;
  }
  return '';
}

/** The icon an attribute names: `data-icon="trash"`, `data-lucide="pencil"`, `<use href="#icon-trash">`. */
export function iconFromValue(value: string | null | undefined): string {
  const raw = (value ?? '').trim();
  if (!raw) return '';
  return iconWord(raw.slice(raw.lastIndexOf('#') + 1).replace(/^(?:icon|ico|svg)[-_]/i, ''));
}

/**
 * An id, name or test id that says what the control is for (`save-draft`), or ''. Generated ids
 * (`:r1:`, `radix-12`, long digit runs) say nothing, and one that names a secret is never shown.
 */
export function describingIdent(value: string | null | undefined): string {
  const raw = (value ?? '').trim();
  if (!/^[A-Za-z][\w-]{1,39}$/.test(raw) || /\d{3,}/.test(raw) || hasSecretWord(raw)) return '';
  return raw;
}

/** `icon:trash`, else the description, else `id:save-draft`: what describes a control by itself. */
export function ownHint(source: { icon?: string; description?: string | null; idents: ReadonlyArray<string | null | undefined> }): string {
  if (source.icon) return `icon:${source.icon}`;
  const description = collapse(source.description ?? '');
  if (description) return clip(description, CONTEXT_MAX);
  for (const value of source.idents) {
    const ident = describingIdent(value);
    if (ident) return `id:${ident}`;
  }
  return '';
}

/** `in:Invoice #1042` for the row or card text, or ''. */
export const contextHint = (text: string): string => {
  const name = collapse(text);
  return name ? `in:${clip(name, CONTEXT_MAX)}` : '';
};

/**
 * A link's address, short: path and query for a link within the page's own site, the whole address
 * otherwise; no fragment, no user info, no query value that could carry a credential. '' for
 * anything that is not an http(s) address.
 */
export function shortHref(href: string | null | undefined, base: string): string {
  if (!href) return '';
  try {
    const url = new URL(href, base);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    const safe = new URL(shareableUrl(url.toString()));
    const text = safe.origin === new URL(base).origin ? `${safe.pathname}${safe.search}` : safe.toString();
    return clip(text, HREF_MAX);
  } catch {
    return '';
  }
}

const distinct = (values: string[]) => values.every(Boolean) && new Set(values).size === values.length;

/**
 * Gives a hint to every control without a name and to every control that shares role and name with
 * another one in the same outline. Among look-alikes the first kind of hint that tells them all
 * apart is used: what describes each one, then the row or card it sits in, then both. A control
 * without a name keeps what describes it (its icon) even when the row is what tells it apart.
 */
export function addHints(items: OutlineItem[]): void {
  const groups = new Map<string, OutlineItem[]>();
  for (const item of items) {
    if (item.kind !== 'control') continue;
    const key = `${item.role}\n${item.name}`;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  for (const group of groups.values()) {
    const first = group[0] as OutlineItem;
    if (group.length === 1 && first.name !== '') continue;
    const own = group.map((item) => item.own?.() ?? '');
    const context = group.map((item) => item.context?.() ?? '');
    const both = own.map((hint, index) => [hint, context[index]].filter(Boolean).join(' '));
    const kinds = first.name === '' ? [own, both] : [own, context, both];
    const chosen = group.length === 1 ? (own[0] ? own : context) : (kinds.find(distinct) ?? both);
    group.forEach((item, index) => {
      const hint = clip(collapse(chosen[index] ?? ''), HINT_MAX);
      if (hint) item.hint = hint;
    });
  }
}
