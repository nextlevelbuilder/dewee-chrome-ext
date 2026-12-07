/**
 * An address that is safe to hand on: no fragment, no user info and no query values that could
 * carry a credential. Kept free of imports, so the scripts bundled into pages can use it too.
 */

const SECRET_PARAM = /pass(word)?|secret|token|key|auth|code|session|sig(nature)?|hmac|expir|state|ticket|jwt|credential|^(t|s|k|sid|oh|oe|x-amz-.*|x-goog-.*)$/i;

/** The page address without its fragment and without query values that could carry a credential. */
export function shareableUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = '';
  url.username = '';
  url.password = '';
  for (const name of [...url.searchParams.keys()]) if (SECRET_PARAM.test(name)) url.searchParams.delete(name);
  return url.toString();
}
