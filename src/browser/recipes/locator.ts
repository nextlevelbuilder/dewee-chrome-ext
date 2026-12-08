/**
 * The Semantic Locator of a recipe step, `{ role, name, exact?, landmark?, nth? }`, matched against
 * the outline items both page adapters build (outline/items.ts). One resolver for the two adapters,
 * and for the recorder, which writes the locator this resolver will later find its control by.
 *
 * Exactly one control must be left, or nothing is chosen: the caller reports drift with the
 * candidates listed here. Sensitive fields are never candidates and candidates carry no value.
 *
 * Nothing here touches the DOM or the schema library: the module is bundled into the page scripts.
 */
import type { OutlineItem } from '../outline/items';

export interface Locator {
  role: string;
  name: string;
  /** The name must equal the control's name. Without it, a case-insensitive substring is enough. */
  exact?: boolean;
  /** A landmark around the control, as the outline prints it: `form`, or `form "Sign in"`. */
  landmark?: string;
  /** Which of several matches, counted from 0. */
  nth?: number;
}

/** A control a drifted step could have meant. Page text: untrusted, clipped, never a value. */
export interface DriftCandidate {
  role: string;
  name: string;
  /** The nearest landmark around it, '' when there is none. */
  landmark: string;
  hint: string;
  disabled: boolean;
}

export type DriftReason = 'not_found' | 'ambiguous';

export type Located =
  | { ok: true; item: OutlineItem }
  /** The one control the locator names cannot be used; nothing else is tried in its place. */
  | { ok: false; refused: 'disabled' | 'sensitive' }
  | { ok: false; drift: DriftReason; candidates: DriftCandidate[] };

export const MAX_CANDIDATES = 15;
export const CANDIDATE_NAME_MAX = 120;
export const CANDIDATE_HINT_MAX = 80;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const fold = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

/** A landmark the way a locator names it: its role, with its label when it has one. */
export function landmarkLabel(item: Pick<OutlineItem, 'role' | 'name'>): string {
  return item.name ? `${item.role} ${JSON.stringify(item.name)}` : item.role;
}

export const isDisabled = (item: OutlineItem): boolean => item.state.endsWith(' disabled');

/** The landmarks around each control, by ref. */
function landmarksOf(items: readonly OutlineItem[]): Map<string, OutlineItem> {
  const landmarks = new Map<string, OutlineItem>();
  for (const item of items) if (item.kind === 'landmark' && item.ref !== undefined) landmarks.set(item.ref, item);
  return landmarks;
}

/** The nearest landmark around a control, '' when it sits in none. */
function nearestLandmark(item: OutlineItem, landmarks: Map<string, OutlineItem>): string {
  const nearest = landmarks.get(item.parents[item.parents.length - 1] ?? '');
  return nearest ? landmarkLabel(nearest) : '';
}

/** A locator's landmark names any landmark around the control: by role alone, or by role and label. */
function insideLandmark(item: OutlineItem, wanted: string, landmarks: Map<string, OutlineItem>): boolean {
  return item.parents.some((ref) => {
    const landmark = landmarks.get(ref);
    return landmark !== undefined && (landmark.role === wanted || landmarkLabel(landmark) === wanted);
  });
}

function nameMatches(item: OutlineItem, locator: Locator): boolean {
  if (locator.exact) return item.name === locator.name;
  return fold(item.name).includes(fold(locator.name));
}

function candidateOf(item: OutlineItem, landmarks: Map<string, OutlineItem>): DriftCandidate {
  return {
    role: item.role,
    name: clip(item.name, CANDIDATE_NAME_MAX),
    landmark: clip(nearestLandmark(item, landmarks), CANDIDATE_NAME_MAX),
    hint: clip(item.hint ?? '', CANDIDATE_HINT_MAX),
    disabled: isDisabled(item),
  };
}

/** The controls a locator leaves, in page order, sensitive ones included. */
function matchesOf(items: readonly OutlineItem[], locator: Locator, landmarks: Map<string, OutlineItem>): OutlineItem[] {
  return items.filter(
    (item) => item.kind === 'control' && item.role === locator.role && nameMatches(item, locator) && (locator.landmark === undefined || insideLandmark(item, locator.landmark, landmarks)),
  );
}

/**
 * The one control a locator names. `items` is the whole interactive outline of the page as it is
 * now, with hints already added (`addHints`), so a candidate says what tells it apart.
 */
export function locate(items: readonly OutlineItem[], locator: Locator): Located {
  const landmarks = landmarksOf(items);
  const matches = matchesOf(items, locator, landmarks);
  const candidates = (from: readonly OutlineItem[]) =>
    from
      .filter((item) => !item.sensitive)
      .slice(0, MAX_CANDIDATES)
      .map((item) => candidateOf(item, landmarks));
  if (matches.length === 0) return { ok: false, drift: 'not_found', candidates: candidates(items.filter((item) => item.kind === 'control' && item.role === locator.role)) };
  let found: OutlineItem | undefined;
  if (locator.nth !== undefined) found = matches[locator.nth];
  else if (matches.length === 1) found = matches[0];
  // An `nth` past the matches that are there names a control that is gone, not the ones left.
  if (!found) return { ok: false, drift: matches.length > 1 ? 'ambiguous' : 'not_found', candidates: candidates(matches) };
  if (found.sensitive) return { ok: false, refused: 'sensitive' };
  if (isDisabled(found)) return { ok: false, refused: 'disabled' };
  return { ok: true, item: found };
}

/**
 * The locator that finds `item` again on this page: its role and exact name, then the landmark it
 * sits in when the name alone is shared, then its position among what is still alike. Null for a
 * control without a name, which no locator can name.
 */
export function locatorFor(items: readonly OutlineItem[], item: OutlineItem): Locator | null {
  if (item.kind !== 'control' || item.name === '') return null;
  const landmarks = landmarksOf(items);
  const base: Locator = { role: item.role, name: item.name, exact: true };
  const alike = matchesOf(items, base, landmarks);
  if (alike.length <= 1) return base;
  const landmark = nearestLandmark(item, landmarks);
  const scoped: Locator = landmark ? { ...base, landmark } : base;
  const within = matchesOf(items, scoped, landmarks);
  if (within.length <= 1) return scoped;
  const nth = within.indexOf(item);
  return nth < 0 ? null : { ...scoped, nth };
}
