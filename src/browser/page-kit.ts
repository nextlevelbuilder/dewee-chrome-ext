/**
 * What the page primitives (page-pointer.ts, page-select.ts, page-extract.ts, page-wait.ts) use of
 * one `pageRun` call: the grant's origins, the refs of the current snapshot and the rules the
 * snapshot itself follows (what is visible, what is disabled, how an element is named). `pageRun`
 * builds it, so those rules exist once.
 *
 * Bundled into the page script: types only from the protocol, no schema library.
 */
import type { PageFailure } from './snapshot';

export type Resolved = { ok: true; el: Element } | PageFailure;
/** Where a pointer at the element's centre lands on it, or why it does not. */
export type Reach = { ok: true; x: number; y: number } | PageFailure;
/** `stale`: the ref is not of this page and snapshot generation; `gone`: no longer in the document. */
export type RefPresence = 'stale' | 'gone' | 'hidden' | 'visible';
export type Need = 'act' | 'point' | 'read';

export interface PageKit {
  readonly origins: readonly string[];
  roleOf(el: Element): string;
  nameOf(el: Element): string;
  /** The element itself is not hidden; an ancestor may still be (the outline walks from the top). */
  isVisible(el: Element): boolean;
  /** Shown on the page: neither it nor anything around it is hidden, and it has a box. */
  isShown(el: Element): boolean;
  isDisabled(el: Element): boolean;
  isEditable(el: Element): boolean;
  /** Tags whose content is never read (`script`, `style`, media, ...). */
  skipped(el: Element): boolean;
  pageOrigin(doc: Document): string;
  /**
   * `act`: shown and enabled, about to get input. `point`: shown, under the pointer without input
   * (hover). `read`: shown, to be read or scrolled. Only `read` takes a landmark's ref, which names
   * a region and nothing to press.
   */
  resolve(ref: string, generation: number, need: Need): Resolved;
  presence(ref: string, generation: number): RefPresence;
  reachable(el: Element): Reach;
  /** Draws the extension's outline around the element for a moment. */
  outline(el: Element): void;
  /** Call right before the first event goes to the page: a failure after it may have had an effect. */
  acting(): void;
  acted(): boolean;
  /** Presses the element like `click` does; null when it was pressed. */
  click(el: Element): PageFailure | null;
}

export const collapse = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim();
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
export const tagOf = (el: Element): string => el.tagName.toUpperCase();

/** Marks a failure that came after events reached the page, so it is reported as an unknown outcome. */
export function afterEffect(kit: PageKit, failure: PageFailure): PageFailure {
  return kit.acted() ? { ...failure, effect: 'maybe' } : failure;
}
