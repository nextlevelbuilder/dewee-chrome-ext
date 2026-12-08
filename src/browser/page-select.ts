/**
 * Choosing one option: of a native `<select>` (set and announced with `input` and `change`, as a
 * person's choice is) or of an ARIA listbox or combobox (opened, then the option is pressed like a
 * click). A sensitive control is refused. An option that needs the person's confirmation is found
 * and reported, not chosen: the page hears nothing of it until the person accepted its label.
 */
import { choiceNeedsApproval } from './risk';
import { isSensitive } from './sensitive-dom';
import { afterEffect, clip, collapse, tagOf, type PageKit } from './page-kit';
import type { PageRequest, PageResponse } from './snapshot';

const VALUE_MAX = 200;
/** How long a custom dropdown gets to show its options after it was opened. */
const OPTIONS_WAIT_MS = 1_500;
const OPTIONS_POLL_MS = 50;

type SelectRequest = Extract<PageRequest, { op: 'select' }>;

const same = (a: string, b: string) => a === b;
const sameLoose = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The first item `wanted` names: by value exactly, by label exactly, then by label whatever the case. */
function pick<T>(items: T[], request: SelectRequest, valueOf: (item: T) => string | null, labelOf: (item: T) => string): T | undefined {
  if (request.value !== undefined) return items.find((item) => valueOf(item) === request.value);
  const label = collapse(request.label);
  return items.find((item) => same(labelOf(item), label)) ?? items.find((item) => sameLoose(labelOf(item), label));
}

function selectNative(kit: PageKit, select: HTMLSelectElement, request: SelectRequest): PageResponse {
  const labelOf = (option: HTMLOptionElement) => collapse(option.label || option.textContent);
  const option = pick([...select.options], request, (item) => item.value, labelOf);
  if (!option) return { ok: false, code: 'element_not_found' };
  if (option.disabled || (option.parentElement as HTMLOptGroupElement | null)?.disabled === true) return { ok: false, code: 'element_disabled' };
  const reach = kit.reachable(select);
  if (!reach.ok) return reach;
  kit.outline(select);
  const shown = clip(labelOf(option), VALUE_MAX);
  if (!option.selected || (select.multiple && select.selectedOptions.length !== 1)) {
    if (choiceNeedsApproval(labelOf(option), shown, request)) return { ok: true, op: 'select', needApproval: true, label: shown };
    kit.acting();
    select.focus({ preventScroll: true });
    // In a multiple select the option becomes the whole choice, as a plain click on it does.
    if (select.multiple) for (const other of select.options) other.selected = other === option;
    else option.selected = true;
    const view = select.ownerDocument.defaultView ?? window;
    select.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }));
    select.dispatchEvent(new view.Event('change', { bubbles: true }));
  }
  return { ok: true, op: 'select', value: shown };
}

const optionLabel = (kit: PageKit, option: Element) => collapse(option.getAttribute('aria-label')) || kit.nameOf(option);
const optionValue = (option: Element) => option.getAttribute('data-value') ?? option.getAttribute('value');

/** The options a listbox or combobox shows now: its own, those of the popup it names, else of any open listbox. */
function shownOptions(kit: PageKit, el: Element): Element[] {
  const doc = el.ownerDocument;
  const named = `${el.getAttribute('aria-controls') ?? ''} ${el.getAttribute('aria-owns') ?? ''}`
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => doc.getElementById(id))
    .filter((node): node is HTMLElement => Boolean(node));
  const visible = (roots: Element[]) => roots.flatMap((root) => [...root.querySelectorAll('[role="option"]')]).filter((option) => kit.isShown(option));
  const own = visible([el, ...named]);
  if (own.length > 0) return own;
  return visible([...doc.querySelectorAll('[role="listbox"]')].filter((list) => kit.isShown(list)));
}

function pressOption(kit: PageKit, options: Element[], request: SelectRequest, opened: boolean): PageResponse | undefined {
  const option = pick(options, request, optionValue, (item) => optionLabel(kit, item));
  if (!option) return undefined;
  if (kit.isDisabled(option)) return afterEffect(kit, { ok: false, code: 'element_disabled' });
  const label = optionLabel(kit, option);
  const shown = clip(label, VALUE_MAX);
  // Not pressed: the person is asked about the label the option really carries.
  if (choiceNeedsApproval(label, shown, request)) return { ok: true, op: 'select', needApproval: true, label: shown, ...(opened ? { opened } : {}) };
  const failure = kit.click(option);
  if (failure) return afterEffect(kit, failure);
  return { ok: true, op: 'select', value: shown };
}

function selectAria(kit: PageKit, el: Element, request: SelectRequest): PageResponse | Promise<PageResponse> {
  const open = shownOptions(kit, el);
  if (open.length > 0) return pressOption(kit, open, request, false) ?? { ok: false, code: 'element_not_found' };
  // Opening is a click on the dropdown: where every choice here waits for the person, so does that.
  if (request.confirm === true && request.approved === undefined) return { ok: true, op: 'select', needApproval: true };
  // Closed: open it the way a person does, then give its options a moment to appear.
  const failure = kit.click(el);
  if (failure) return failure;
  return new Promise<PageResponse>((done) => {
    const started = Date.now();
    const look = () => {
      let result: PageResponse | undefined;
      try {
        result = pressOption(kit, shownOptions(kit, el), request, true);
      } catch {
        result = { ok: false, code: 'internal', effect: 'maybe' };
      }
      if (result) return done(result);
      // Opened, but no such option showed up: the dropdown may still be open.
      if (Date.now() - started >= OPTIONS_WAIT_MS) return done({ ok: false, code: 'element_not_found', effect: 'maybe' });
      setTimeout(look, OPTIONS_POLL_MS);
    };
    look();
  });
}

export function selectOption(kit: PageKit, request: SelectRequest): PageResponse | Promise<PageResponse> {
  const found = kit.resolve(request.ref, request.generation, 'act');
  if (!found.ok) return found;
  const el = found.el;
  if (isSensitive(el)) return { ok: false, code: 'sensitive_field' };
  if (tagOf(el) === 'SELECT') return selectNative(kit, el as HTMLSelectElement, request);
  const role = kit.roleOf(el);
  if (role !== 'combobox' && role !== 'listbox') return { ok: false, code: 'element_not_interactable' };
  return selectAria(kit, el, request);
}
