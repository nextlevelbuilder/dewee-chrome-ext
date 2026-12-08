/**
 * The keys `press` may send, and the few modifier combinations it accepts. Shared by the protocol
 * schemas, the executor and both page adapters, so it stays free of the schema library (the bundled
 * page script imports it).
 *
 * A combination is allowed only when it is listed here. Browser shortcuts (close or open a tab or
 * window, the address bar, reload, DevTools) cannot be written with these keys at all.
 */

export const PRESS_KEYS = ['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace', 'PageUp', 'PageDown', 'Home', 'End'] as const;
export type PressKey = (typeof PRESS_KEYS)[number];

/** Keys that are sent only together with a modifier (relay contract v2). */
export const COMBO_KEYS = ['a'] as const;
export type ComboKey = (typeof COMBO_KEYS)[number];
export type AnyPressKey = PressKey | ComboKey;

export const PRESS_MODIFIERS = ['Shift', 'Control', 'Alt', 'Meta'] as const;
export type PressModifier = (typeof PRESS_MODIFIERS)[number];

const SHIFT_KEYS: ReadonlySet<string> = new Set(['Tab', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

/**
 * A key alone must be one of `PRESS_KEYS`. With modifiers, exactly one is accepted: `Shift` with
 * Tab, Enter or an arrow key, and `Control` or `Meta` with `a` (select all). `Alt` is never
 * accepted, and neither is any pair of modifiers.
 */
export function isAllowedKeyPress(key: string, modifiers: readonly string[] = []): boolean {
  if (modifiers.length === 0) return (PRESS_KEYS as readonly string[]).includes(key);
  if (modifiers.length !== 1) return false;
  const modifier = modifiers[0];
  if (modifier === 'Shift') return SHIFT_KEYS.has(key);
  if (modifier === 'Control' || modifier === 'Meta') return key === 'a';
  return false;
}

/** Select all: the one combination that needs an editable, non-sensitive field under focus. */
export function isSelectAll(key: string, modifiers: readonly string[] = []): boolean {
  return key === 'a' && modifiers.length === 1 && (modifiers[0] === 'Control' || modifiers[0] === 'Meta');
}
