/**
 * Wire limits the bundled page script needs as well as the protocol schemas. They live apart from
 * `protocol.ts` so the script injected into pages does not carry the schema library with it.
 */

/** The longest field content a type result reports back. */
export const TYPED_VALUE_MAX = 2000;

/** `extract`: default and largest size of what one call returns, in characters. */
export const EXTRACT_DEFAULT_CHARS = 20_000;
export const EXTRACT_MAX_CHARS = 60_000;
/** `extract` of a table: most rows, most cells per row and the longest cell. */
export const EXTRACT_MAX_ROWS = 200;
export const EXTRACT_MAX_COLS = 50;
export const EXTRACT_CELL_MAX = 300;
/** `extract` of links: most links and the longest address. */
export const EXTRACT_MAX_LINKS = 200;
export const EXTRACT_HREF_MAX = 2048;

/** Longest text `wait` looks for, and the longest option value or label `select` names. */
export const NEEDLE_MAX = 500;
/** `wait` until `dom_idle`: the page counts as settled after this long without a DOM change. */
export const DOM_IDLE_MS = 500;
