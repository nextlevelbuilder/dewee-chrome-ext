/**
 * The sensitive-field rule (sensitive.ts) applied to a live element: what the bundled page script
 * (`pageRun` in snapshot.ts) and the Ask Dewee page tools (src/ask) both use, so a field is secret
 * in one place exactly when it is secret in the other. The debugger adapter reads the same hints
 * from the `DOM.getDocument` tree instead (adapters/cdp/field-hints.ts).
 *
 * It runs in pages, so it stays free of the schema library and of anything that only works in the
 * service worker.
 */
import { DATA_HINT_MAX, hasSecretWord, isSensitiveField, isTextEntryField, type FieldAttributes } from './sensitive';

const collapse = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const tagOf = (el: Element) => el.tagName.toUpperCase();
const attr = (el: Element, name: string) => el.getAttribute(name);

/** An editable element that is not a form control: content-editable, or given a text-entry role. */
export const isTextEntry = (el: Element): boolean => isTextEntryField({ tag: tagOf(el), role: attr(el, 'role'), contenteditable: attr(el, 'contenteditable') });

/**
 * What names an editable element that is not a form control, one hint per entry: `aria-label`,
 * placeholder, title, `data-*`, the elements `aria-labelledby` points at, its `<label>` (by `for`
 * or wrapping it) and the label of the nearest group or fieldset around it.
 */
export function fieldHints(el: Element): string[] {
  // Label text is read whole here: it only decides whether the field is secret and is never written out.
  const textOf = (node: Element) => collapse(node.textContent);
  const hints: string[] = [];
  const add = (text: string | null | undefined) => {
    if (text) hints.push(text);
  };
  // Ids and `for` are looked up where the element lives: its document or its shadow root.
  const root = el.getRootNode() as Document | ShadowRoot;
  const labelledBy = (node: Element) =>
    (attr(node, 'aria-labelledby') ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => (typeof root.getElementById === 'function' ? root.getElementById(id) : null))
      .filter((found): found is HTMLElement => Boolean(found))
      .map((found) => textOf(found))
      .join(' ');
  for (const name of ['aria-label', 'placeholder', 'aria-placeholder', 'title']) add(attr(el, name));
  for (const item of [...el.attributes]) {
    if (!item.name.startsWith('data-')) continue;
    add(item.name.slice(5));
    if (item.value.length <= DATA_HINT_MAX) add(item.value);
  }
  add(labelledBy(el));
  const id = attr(el, 'id');
  if (id && typeof root.querySelectorAll === 'function') {
    for (const label of [...root.querySelectorAll('label[for]')]) if (attr(label, 'for') === id) add(textOf(label));
  }
  for (let node = el.parentElement, grouped = false; node; node = node.parentElement) {
    const tag = tagOf(node);
    if (tag === 'LABEL') add(textOf(node));
    const role = (attr(node, 'role') ?? '').trim().toLowerCase().split(/\s+/)[0];
    if (grouped || (tag !== 'FIELDSET' && role !== 'group' && role !== 'radiogroup')) continue;
    const legend = tag === 'FIELDSET' ? [...node.children].find((child) => tagOf(child) === 'LEGEND') : undefined;
    const named = [attr(node, 'aria-label') ?? '', labelledBy(node), legend ? textOf(legend) : ''].filter(Boolean);
    // Only the nearest group that has a label counts.
    if (named.length > 0) grouped = true;
    for (const text of named) add(text);
  }
  return hints;
}

/** The element as the shared rule reads it. What names it is gathered only where the rule reads it. */
export const fieldOf = (el: Element): FieldAttributes => ({
  tag: tagOf(el),
  type: attr(el, 'type'),
  autocomplete: attr(el, 'autocomplete'),
  name: attr(el, 'name'),
  id: attr(el, 'id'),
  role: attr(el, 'role'),
  contenteditable: attr(el, 'contenteditable'),
  hints: isTextEntry(el) ? fieldHints(el) : [],
});

/** The rule for one element. The rule itself is in sensitive.ts, shared with the debugger adapter. */
export const isSecretField = (el: Element): boolean => isSensitiveField(fieldOf(el));

/** The element above, out of a shadow root through its host. */
const above = (node: Element): Element | null => node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null;

/**
 * Password, PIN, payment card and one-time-code fields: their values never leave the page and
 * nothing is typed into them. A card-number or code widget built from divs (content-editable, or
 * `role="textbox"`) is caught by what names it, and so is anything inside one, so focus on a node
 * within it takes no keys either.
 */
export function isSensitive(el: Element): boolean {
  if (isSecretField(el)) return true;
  for (let node = above(el), depth = 0; node && depth < 512; node = above(node), depth += 1) {
    if (isTextEntry(node) && isSecretField(node)) return true;
  }
  return false;
}

/**
 * Words the Ask Dewee page tools treat as secret on top of the shared vocabulary: API secrets and
 * tokens. They are not in sensitive.ts, where they would also change which fields the connected
 * browser reads and types into.
 */
function hasCredentialWord(raw: string): boolean {
  const hints = raw.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  if (hints.split(/[^a-z0-9]+/).some((word) => /^(secrets?|tokens?|apikeys?)$/.test(word))) return true;
  return /api.?key|private.?key|access.?key/.test(hints);
}

const FORM_HINT_ATTRIBUTES = ['name', 'id', 'aria-label', 'data-testid'];

/** One element judged on its own: the shared rule, a hidden input, and what names the element or its form. */
export function isGuardedField(el: Element): boolean {
  if (isSecretField(el)) return true;
  const tag = tagOf(el);
  if (tag === 'INPUT' && (attr(el, 'type') ?? '').toLowerCase() === 'hidden') return true;
  const control = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  const textEntry = isTextEntry(el);
  if (!control && !textEntry) return false;
  // One hint per line, so a pattern never matches across two of them.
  const hints = fieldHints(el);
  // A form control is named by more than its name and id; here that naming text counts as well.
  if (control && hasSecretWord(hints.join('\n'))) return true;
  if (hasCredentialWord([attr(el, 'name') ?? '', attr(el, 'id') ?? '', ...hints].join('\n'))) return true;
  if (!textEntry) return false;
  // An editor built from divs is not a form control, so the form it sits in names it too.
  const form = el.closest('form');
  return form !== null && isSecretForm(form);
}

/** A form named as a secret, a token or an API key. */
function isSecretForm(form: Element): boolean {
  const formHints = FORM_HINT_ATTRIBUTES.map((name) => attr(form, name) ?? '').join('\n');
  return hasSecretWord(formHints) || hasCredentialWord(formHints);
}

/** Input types that can hold the digits of a code, so the type alone says nothing about the field. */
const UNTELLING_INPUT_TYPES = new Set(['', 'text', 'tel', 'number', 'password']);

/**
 * A form control that says what it is for: a name, an id, an `autocomplete` purpose, a label, a
 * placeholder, or an input type that cannot hold a code (`email`, `url`, `date`). The caller has
 * already judged the control on those, so here they only show that it is not an anonymous box.
 * A box for one character or for digits only is one cell of a code whatever it is called
 * (`<input name="digit-1" maxlength="1">`), so it never counts.
 */
function identifiesItself(el: Element): boolean {
  const tag = tagOf(el);
  if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return true;
  if (tag === 'INPUT' && !UNTELLING_INPUT_TYPES.has((attr(el, 'type') ?? '').trim().toLowerCase())) return true;
  if ((attr(el, 'maxlength') ?? '').trim() === '1' || (attr(el, 'inputmode') ?? '').trim().toLowerCase() === 'numeric') return false;
  const autocomplete = (attr(el, 'autocomplete') ?? '').trim().toLowerCase();
  if (autocomplete && autocomplete !== 'on' && autocomplete !== 'off') return true;
  if (['name', 'id', 'aria-label', 'aria-labelledby', 'placeholder'].some((name) => collapse(attr(el, name)))) return true;
  const label = el.closest('label');
  return label !== null && collapse(label.textContent) !== '';
}

/**
 * The guard for everything Ask Dewee reads from or writes to a page: `isSensitive` and, beyond it,
 * hidden inputs, fields named as a secret, token or API key, form controls named as secret only by
 * their label or placeholder, and editors inside a form named that way. Anything inside an element
 * that is itself held back is sensitive too, whatever kind of element that is: the digits of a code
 * typed into `<div id="otp-code"><input><input></div>`, or shown in `<div id="otp-code"><b>`. A
 * form named as a secret holds back its editors and every form control that does not say what it is
 * for, such as the unnamed digit boxes of `<form id="otp-form">`, and every one-character or
 * digits-only box. A control that does, like the email field of a password-reset form, is judged
 * on its own. It errs towards refusing: a field
 * wrongly held back costs one manual edit.
 */
export function isSensitiveElement(el: Element): boolean {
  if (isSensitive(el) || isGuardedField(el)) return true;
  for (let node = above(el), depth = 0; node && depth < 512; node = above(node), depth += 1) {
    if (tagOf(node) === 'FORM') {
      if ((isGuardedField(node) || isSecretForm(node)) && !identifiesItself(el)) return true;
    } else if (isGuardedField(node)) return true;
  }
  return false;
}

/**
 * The guard for reading: `isSensitiveElement` and, beyond it, anything inside a form named as a
 * secret. A summary of such a form shows it only as redacted, so pointing inside it shows no more.
 */
export const isSensitiveToRead = (el: Element): boolean => isSensitiveElement(el) || isInsideGuarded(el);

/** Inside an element that is itself held back, so even what names this one is that element's content. */
export function isInsideGuarded(el: Element): boolean {
  for (let node = above(el), depth = 0; node && depth < 512; node = above(node), depth += 1) {
    if (isGuardedField(node)) return true;
  }
  return false;
}
