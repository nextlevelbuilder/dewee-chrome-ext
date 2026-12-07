/**
 * Wire limits the bundled page script needs as well as the protocol schemas. They live apart from
 * `protocol.ts` so the script injected into pages does not carry the schema library with it.
 */

/** The longest field content a type result reports back. */
export const TYPED_VALUE_MAX = 2000;
