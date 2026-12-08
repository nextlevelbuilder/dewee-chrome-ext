/**
 * What a postcondition check asks a page adapter to look at, and what the adapter answers. Plain
 * types only: the bundled page script imports this file, so it must stay free of the schema library.
 *
 * An observation is a fact about the page right now. It never carries page text: a text item
 * answers found or not, a value item hands the field's text to the service worker for one
 * comparison and it is never reported, and a digest is a hash that never leaves the extension.
 */

export type ObserveItem =
  /** The state of the element a ref of this generation names. */
  | { kind: 'target'; ref: string }
  /** What a field holds. Never read from a sensitive field. */
  | { kind: 'value'; ref: string }
  /** Whether the visible, non-secret text of the page (or of `scope`) contains `text`. Never read when `scope` is a sensitive field. */
  | { kind: 'text'; text: string; scope?: string }
  /** A hash of what the page (or `scope`) shows, to tell whether anything changed. Never taken of a sensitive field. */
  | { kind: 'digest'; scope?: string };

/**
 * - `yes`: the ref names an element that is in the document.
 * - `gone`: the element it named was removed.
 * - `unknown`: no snapshot of this generation handed that ref out.
 * - `stale`: the refs belong to another generation (the page was rebuilt or navigated).
 * - `foreign`: the element sits in a frame outside the grant.
 * - `unreadable`: the adapter could not look.
 */
export type RefFound = 'yes' | 'gone' | 'unknown' | 'stale' | 'foreign' | 'unreadable';

export type Observation =
  | { kind: 'target'; found: RefFound; visible?: boolean; enabled?: boolean; checked?: boolean | null; expanded?: boolean | null }
  | { kind: 'value'; found: RefFound; sensitive?: boolean; value?: string }
  /** `null`: the scope could not be resolved, or (`sensitive`) it is a secret field and was not read. */
  | { kind: 'text'; found: boolean | null; sensitive?: boolean }
  | { kind: 'digest'; digest: string | null; sensitive?: boolean };

/** The most a value observation carries (the longest `equals` a check may ask for is shorter). */
export const OBSERVED_VALUE_MAX = 2000;
/** The page text and the elements one observation walks at most. */
export const OBSERVE_TEXT_MAX = 400_000;
export const OBSERVE_NODES_MAX = 20_000;

/** FNV-1a over UTF-16 code units, as eight hex digits. Not a secret and not collision-proof: it only tells "same" from "changed". */
export function fnv1a(text: string, seed = 0x811c9dc5): number {
  let hash = seed;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

export const hex8 = (hash: number): string => hash.toString(16).padStart(8, '0');
