/**
 * Which form fields hold secrets (password, PIN, payment card, one-time code), decided from the
 * element's attributes and, for editable elements that are not form controls, from the text that
 * names them. The one rule for both adapters: the debugger adapter and the bundled page script
 * (`pageRun` in snapshot.ts) import it from here, and each gathers the naming text its own way.
 * Keep this module free of imports and of DOM access, so the page script stays small.
 */

export interface FieldAttributes {
  /** Upper-case tag name (`INPUT`, `TEXTAREA`, ...). */
  tag: string;
  type?: string | null;
  autocomplete?: string | null;
  name?: string | null;
  id?: string | null;
  role?: string | null;
  contenteditable?: string | null;
  /**
   * What names the element besides its name and id: `aria-label`, placeholder, title, `data-*`,
   * the accessible name and the nearest label. Read only for an editable element that is not a
   * form control (see `isTextEntryField`): a widget built from divs has no type or `autocomplete`.
   */
  hints?: readonly string[];
}

/** Words in a field's name or id that mark a password, PIN or one-time code. */
const SECRET_WORDS = new Set(['pass', 'password', 'passwd', 'passcode', 'passphrase', 'pwd', 'pin', 'otp', 'totp', 'otc', 'mfa', '2fa']);

/** Roles under which an element that is not a form control takes typed text. */
const TEXT_ENTRY_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

/** A `data-*` value longer than this is content, not a hint about the field. */
export const DATA_HINT_MAX = 64;

/**
 * Vietnamese for password, card number, one-time code, verification code, PIN and the national ID
 * numbers (CCCD, CMND), written with their accents. Only Vietnamese spells these, so a space
 * between the words is enough.
 */
const VIETNAMESE_ACCENTED = /mật\s*khẩu|số\s*thẻ|mã\s*(otp|pin|xác\s*(thực|nhận)|bảo\s*mật)|căn\s*cước/;

/**
 * The same vocabulary without accents, as field names and ids are written (`mat_khau`, `matKhau`,
 * `so_the`, `ma_xac_thuc`). "so the" with a space is ordinary English, so that one counts only
 * when it is joined.
 */
const VIETNAMESE_PLAIN = /(^|[^a-z0-9])(mat[ _-]?khau|so[_-]?the|ma[ _-]?(otp|pin|xac[ _-]?(thuc|nhan)|bao[ _-]?mat)|can[ _-]?cuoc|cccd|cmnd)([^a-z0-9]|$)/;

/** Accents folded away (`mật khẩu` reads `mat khau`), so one pattern covers both spellings. */
const unaccented = (text: string) => text.normalize('NFD').replace(/\p{Mn}/gu, '').replace(/[đĐ]/g, 'd');

/** The password, PIN, one-time-code and payment vocabulary, looked for in a field's hints. */
export function hasSecretWord(raw: string): boolean {
  // Split camelCase and separators into words, so "userPin" and "otp_code" match but "shipping" does not.
  const hints = raw.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  if (hints.split(/[^a-z0-9]+/).some((word) => SECRET_WORDS.has(word) || word.startsWith('password'))) return true;
  if (/card.?num|cc.?num|cc.?number|cvc|cvv|csc|security.?code|card.?code|expiry|exp.?date|iban|verification.?code|auth.?code|one.?time/.test(hints)) return true;
  if (VIETNAMESE_ACCENTED.test(raw.normalize('NFC').toLowerCase())) return true;
  // A camelCase boundary becomes "_", so "soThe" joins like "so_the" while the words "so the" stay apart.
  return VIETNAMESE_PLAIN.test(unaccented(raw).replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase());
}

/** An editable element that is not a form control: content-editable, or given a text-entry role. */
export function isTextEntryField(field: Pick<FieldAttributes, 'tag' | 'role' | 'contenteditable'>): boolean {
  const tag = field.tag.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
  const editable = field.contenteditable;
  if (editable !== null && editable !== undefined && editable !== 'false') return true;
  return TEXT_ENTRY_ROLES.has((field.role ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '');
}

/**
 * A password field switched to `type=text` by a "show password" button is still caught by its
 * `autocomplete`, name or id.
 */
export function isSensitiveField(field: FieldAttributes): boolean {
  if (field.tag.toUpperCase() === 'INPUT' && (field.type ?? '').toLowerCase() === 'password') return true;
  const autocomplete = (field.autocomplete ?? '').toLowerCase();
  if (/(^|\s)(cc-|one-time-code|current-password|new-password)/.test(autocomplete)) return true;
  if (hasSecretWord(`${field.name ?? ''} ${field.id ?? ''}`)) return true;
  // One hint per line, so a pattern never matches across two of them.
  return isTextEntryField(field) && hasSecretWord((field.hints ?? []).join('\n'));
}

const TEXT_INPUT_TYPES = new Set(['', 'text', 'email', 'search', 'tel', 'url', 'number', 'password', 'date', 'datetime-local', 'month', 'time', 'week']);

/** Accepts typed text: a text-like `<input>`, a `<textarea>` or a content-editable element, not read-only. */
export function isEditableField(field: FieldAttributes & { readonly?: boolean; contenteditable?: string | null }): boolean {
  const tag = field.tag.toUpperCase();
  if (tag === 'TEXTAREA') return !field.readonly;
  if (tag === 'INPUT') return TEXT_INPUT_TYPES.has((field.type ?? '').toLowerCase()) && !field.readonly;
  const editable = field.contenteditable;
  return editable !== null && editable !== undefined && editable !== 'false';
}
