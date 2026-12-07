/**
 * The page side of the executor: one function bundled with the extension as the `page-runtime.js`
 * script (src/entrypoints/page-runtime.ts) and loaded with `chrome.scripting.executeScript` into
 * the isolated world of an owned tab. It is never built from a string and never receives code; the
 * Gateway only picks an operation and plain arguments.
 *
 * The script is bundled, so this module imports what it shares with the rest of the extension (the
 * sensitive-field rule, wire limits). It must stay free of the schema library and of anything that
 * only works in the service worker.
 *
 * Snapshot: a compact accessibility outline, one element per line (`[e12] button "Sign in"`).
 * Refs live in the isolated world (invisible to the page), bound to a generation the extension
 * moves on every navigation; a large DOM change marks them stale. Values of password, PIN, payment
 * and one-time-code fields are never read out, whatever role the page gives them; hidden and
 * invisible nodes are skipped;
 * cross-origin frames are omitted and same-origin frames are included only when their origin is
 * in the grant.
 */
import { TYPED_VALUE_MAX } from './limits';
import type { PressKey } from './protocol';
import { isHighRiskTarget, riskRole } from './risk';
import { DATA_HINT_MAX, isEditableField, isSensitiveField, isTextEntryField, type FieldAttributes } from './sensitive';

export type PageRequest =
  | { op: 'snapshot'; origins: string[]; generation: number; maxChars: number }
  | { op: 'describe'; origins: string[]; generation: number; ref: string }
  /** Describes the element that has keyboard focus (the page body when nothing has). */
  | { op: 'focused'; origins: string[] }
  | { op: 'click'; origins: string[]; generation: number; ref: string }
  /**
   * One call for an ordinary click: looks the element up and, when a click on it needs no
   * confirmation, outlines and clicks it. When it does (see risk.ts), nothing is clicked: the
   * element is outlined for the person and described, so the executor can ask them.
   */
  | { op: 'clickOrDescribe'; origins: string[]; generation: number; ref: string }
  /** Outlines the element, so the person sees what the agent is about to press. */
  | { op: 'highlight'; origins: string[]; generation: number; ref: string }
  | { op: 'type'; origins: string[]; generation: number; ref: string; text: string; submit: boolean }
  | { op: 'press'; origins: string[]; key: PressKey }
  | { op: 'scroll'; origins: string[]; direction: 'up' | 'down'; amount: 'page' | 'half' }
  | { op: 'findText'; origins: string[]; text: string }
  | { op: 'watch'; origins: string[] };

export type PageErrorCode = 'stale_ref' | 'element_not_found' | 'element_not_interactable' | 'sensitive_field' | 'origin_not_granted' | 'internal';

export type PageResponse =
  | { ok: true; op: 'snapshot'; text: string; url: string; title: string }
  | { ok: true; op: 'describe'; role: string; name: string; sensitive: boolean; editable: boolean }
  | { ok: true; op: 'click' | 'highlight' | 'press' | 'scroll' | 'watch' }
  /** `needApproval: false`: the element was clicked. `true`: nothing was clicked, the person must confirm first. */
  | { ok: true; op: 'clickOrDescribe'; needApproval: boolean; role: string; name: string; sensitive: boolean; editable: boolean }
  /** value: the field's text afterwards, clipped; submitted: a form submit was requested (a synthetic Enter is not one). */
  | { ok: true; op: 'type'; value?: string; submitted?: boolean }
  | { ok: true; op: 'findText'; found: boolean }
  /** `effect: 'maybe'`: the step failed after events had already been dispatched to the page. */
  | { ok: false; code: PageErrorCode; effect?: 'maybe' };

export function pageRun(request: PageRequest): PageResponse {
  const STATE_KEY = '__deweeBrowserControl';
  /** Set right before the first event reaches the page; a failure after it may have had an effect. */
  let acted = false;
  /** DOM nodes added or removed after a snapshot beyond which its refs are treated as stale. */
  const MUTATION_LIMIT = 200;
  const TEXT_LINE_MAX = 300;
  const VALUE_MAX = 200;
  /** How long the outline stays after a click, and while the person is asked to confirm one. */
  const OUTLINE_MS = 900;
  const OUTLINE_WAITING_MS = 15_000;
  const OUTLINE_KEY = '__deweeBrowserOutline';

  interface RefState {
    generation: number;
    next: number;
    refs: Map<string, WeakRef<Element>>;
    ids: WeakMap<Element, string>;
    mutations: number;
    dirty: boolean;
    observer: MutationObserver | null;
  }
  type Holder = Record<string, unknown>;
  const holder = globalThis as unknown as Holder;

  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton', 'switch', 'tab', 'menuitem',
    'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem',
  ]);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'svg', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'OBJECT', 'EMBED']);

  const collapse = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
  const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  const tagOf = (el: Element) => el.tagName.toUpperCase();
  const attr = (el: Element, name: string) => el.getAttribute(name);

  function pageOrigin(doc: Document): string {
    try {
      return doc.location.origin;
    } catch {
      return 'null';
    }
  }

  function inputType(el: Element): string {
    return tagOf(el) === 'INPUT' ? (attr(el, 'type') ?? '').toLowerCase() : '';
  }

  function roleOf(el: Element): string {
    const explicit = collapse(attr(el, 'role')).split(' ')[0];
    if (explicit) return explicit;
    switch (tagOf(el)) {
      case 'A':
        return el.hasAttribute('href') ? 'link' : '';
      case 'BUTTON':
      case 'SUMMARY':
        return 'button';
      case 'SELECT':
        return el.hasAttribute('multiple') || Number(attr(el, 'size') ?? 0) > 1 ? 'listbox' : 'combobox';
      case 'TEXTAREA':
        return 'textbox';
      case 'OPTION':
        return 'option';
      case 'IMG':
        return collapse(attr(el, 'alt')) ? 'img' : '';
      case 'H1':
      case 'H2':
      case 'H3':
      case 'H4':
      case 'H5':
      case 'H6':
        return 'heading';
      case 'INPUT': {
        const type = inputType(el);
        if (type === 'hidden') return '';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        if (['button', 'submit', 'reset', 'image', 'file'].includes(type)) return 'button';
        return 'textbox';
      }
    }
    const editable = attr(el, 'contenteditable');
    if (editable !== null && editable !== 'false') return 'textbox';
    return '';
  }

  function isVisible(el: Element): boolean {
    if ((el as HTMLElement).hidden || attr(el, 'aria-hidden') === 'true' || inputType(el) === 'hidden') return false;
    const view = el.ownerDocument.defaultView;
    const style = view ? view.getComputedStyle(el) : null;
    if (style) {
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
      if (style.display === 'contents') return true;
    }
    return el.getClientRects().length > 0;
  }

  function hasArea(el: Element): boolean {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /** An editable element that is not a form control: content-editable, or given a text-entry role. */
  const isTextEntry = (el: Element): boolean => isTextEntryField({ tag: tagOf(el), role: attr(el, 'role'), contenteditable: attr(el, 'contenteditable') });

  /**
   * What names an editable element that is not a form control, one hint per entry: `aria-label`,
   * placeholder, title, `data-*`, the elements `aria-labelledby` points at, its `<label>` (by `for`
   * or wrapping it) and the label of the nearest group or fieldset around it.
   */
  function fieldHints(el: Element): string[] {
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
  const fieldOf = (el: Element): FieldAttributes => ({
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
  const isSecretField = (el: Element): boolean => isSensitiveField(fieldOf(el));

  /**
   * Password, PIN, payment card and one-time-code fields: their values never leave the page and
   * nothing is typed into them. A card-number or code widget built from divs (content-editable, or
   * `role="textbox"`) is caught by what names it, and so is anything inside one, so focus on a node
   * within it takes no keys either.
   */
  function isSensitive(el: Element): boolean {
    if (isSecretField(el)) return true;
    const above = (node: Element): Element | null => node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null;
    for (let node = above(el), depth = 0; node && depth < 512; node = above(node), depth += 1) {
      if (isTextEntry(node) && isSecretField(node)) return true;
    }
    return false;
  }

  const isEditable = (el: Element): boolean =>
    isEditableField({ tag: tagOf(el), type: attr(el, 'type'), readonly: (el as HTMLInputElement).readOnly === true, contenteditable: attr(el, 'contenteditable') });

  function isDisabled(el: Element): boolean {
    if ((el as HTMLButtonElement).disabled === true) return true;
    if (attr(el, 'aria-disabled') === 'true') return true;
    return Boolean(el.closest('fieldset[disabled]'));
  }

  /** The secret editables (not form controls) of one document or shadow root, found once per call. */
  const secretEditables = new Map<Node, Element[]>();
  function secretsNear(el: Element): Element[] {
    const root = el.getRootNode() as Document | ShadowRoot;
    let found = secretEditables.get(root);
    if (!found) {
      found = typeof root.querySelectorAll === 'function' ? [...root.querySelectorAll('[contenteditable], [role]')].filter((node) => isTextEntry(node) && isSecretField(node)) : [];
      secretEditables.set(root, found);
    }
    return found;
  }

  /** A secret editable sits inside the element, so the element's text holds a secret value. */
  function holdsSecret(el: Element): boolean {
    return secretsNear(el).some((secret) => secret !== el && el.contains(secret));
  }

  /** The element's text without the text of any secret editable in it: what a name or value may show. */
  function textOf(el: Element): string {
    const secrets = secretsNear(el);
    if (!secrets.some((secret) => secret === el || el.contains(secret) || secret.contains(el))) return collapse(el.textContent);
    let text = '';
    const visit = (node: Node) => {
      if (node.nodeType === Node.ELEMENT_NODE && secrets.includes(node as Element)) return;
      if (node.nodeType === Node.TEXT_NODE) text += node.textContent ?? '';
      for (const child of [...node.childNodes]) visit(child);
    };
    if (!secrets.some((secret) => secret.contains(el))) visit(el);
    return collapse(text);
  }

  function nameOf(el: Element): string {
    const label = collapse(attr(el, 'aria-label'));
    if (label) return label;
    const labelledBy = attr(el, 'aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => el.ownerDocument.getElementById(id))
        .filter((node): node is HTMLElement => Boolean(node))
        .map((node) => textOf(node))
        .join(' ');
      if (collapse(text)) return collapse(text);
    }
    const tag = tagOf(el);
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      const labels = (el as HTMLInputElement).labels;
      const fromLabels = labels ? collapse([...labels].map((node) => textOf(node)).join(' ')) : '';
      if (fromLabels) return fromLabels;
      const type = inputType(el);
      if (['button', 'submit', 'reset'].includes(type)) return collapse((el as HTMLInputElement).value) || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '');
      if (type === 'image') return collapse(attr(el, 'alt'));
      return collapse(attr(el, 'placeholder')) || collapse(attr(el, 'title'));
    }
    if (tag === 'IMG') return collapse(attr(el, 'alt'));
    const role = roleOf(el);
    // The text of a secret editable is its value, whatever role it carries: never its name.
    if (role === 'textbox' || (isTextEntry(el) && isSensitive(el))) return collapse(attr(el, 'placeholder')) || collapse(attr(el, 'title'));
    return textOf(el) || collapse(attr(el, 'title'));
  }

  function valueOf(el: Element, role: string): string {
    // Before anything else: a sensitive field is redacted whatever role the page gives it.
    if (isSensitive(el)) return ' value=[redacted]';
    if (role === 'checkbox' || role === 'radio' || role === 'switch') {
      const checked = tagOf(el) === 'INPUT' ? (el as HTMLInputElement).checked : attr(el, 'aria-checked') === 'true';
      return checked ? ' checked' : ' unchecked';
    }
    const tag = tagOf(el);
    if (tag === 'SELECT') {
      const select = el as HTMLSelectElement;
      const chosen = [...select.selectedOptions].map((option) => collapse(option.textContent)).join(', ');
      return ` value=${JSON.stringify(clip(chosen, VALUE_MAX))}`;
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      if (['button', 'submit', 'reset', 'image', 'file'].includes(inputType(el))) return '';
      return ` value=${JSON.stringify(clip((el as HTMLInputElement).value, VALUE_MAX))}`;
    }
    if (role === 'textbox') return ` value=${JSON.stringify(clip(textOf(el), VALUE_MAX))}`;
    return '';
  }

  function topGranted(): boolean {
    return request.origins.includes(pageOrigin(document));
  }

  function currentState(): RefState | undefined {
    return holder[STATE_KEY] as RefState | undefined;
  }

  function freshState(generation: number): RefState {
    currentState()?.observer?.disconnect();
    const state: RefState = { generation, next: 1, refs: new Map(), ids: new WeakMap(), mutations: 0, dirty: false, observer: null };
    if (typeof MutationObserver === 'function' && document.documentElement) {
      state.observer = new MutationObserver((records) => {
        for (const record of records) state.mutations += record.addedNodes.length + record.removedNodes.length;
        if (state.mutations > MUTATION_LIMIT) state.dirty = true;
      });
      state.observer.observe(document.documentElement, { childList: true, subtree: true });
    }
    holder[STATE_KEY] = state;
    return state;
  }

  function refFor(state: RefState, el: Element): string {
    const known = state.ids.get(el);
    if (known) return known;
    const ref = `e${state.next++}`;
    state.ids.set(el, ref);
    state.refs.set(ref, new WeakRef(el));
    return ref;
  }

  function snapshot(generation: number, maxChars: number): PageResponse {
    const existing = currentState();
    if (existing && existing.generation === generation && existing.dirty) return { ok: false, code: 'stale_ref' };
    const state = existing && existing.generation === generation ? existing : freshState(generation);
    state.mutations = 0;
    const lines: string[] = [];
    let used = 0;
    let full = false;
    const budget = Math.max(64, maxChars) - 32;

    const push = (line: string) => {
      if (full) return;
      if (used + line.length + 1 > budget) {
        full = true;
        lines.push('… (truncated)');
        return;
      }
      lines.push(line);
      used += line.length + 1;
    };

    const walk = (node: Element, indent: string) => {
      for (const child of [...node.childNodes]) {
        if (full) return;
        if (child.nodeType === Node.TEXT_NODE) {
          const text = collapse(child.textContent);
          if (text) push(`${indent}text ${JSON.stringify(clip(text, TEXT_LINE_MAX))}`);
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        const el = child as Element;
        if (SKIP_TAGS.has(el.tagName) || SKIP_TAGS.has(tagOf(el))) continue;
        if (!isVisible(el)) continue;
        const tag = tagOf(el);
        if (tag === 'IFRAME' || tag === 'FRAME') {
          let inner: Document | null;
          try {
            inner = (el as HTMLIFrameElement).contentDocument;
          } catch {
            inner = null;
          }
          // Cross-origin frames are unreadable and omitted; same-origin ones only when the grant covers them.
          if (inner?.body && request.origins.includes(pageOrigin(inner))) {
            push(`${indent}frame ${JSON.stringify(clip(nameOf(el) || collapse(attr(el, 'title')), TEXT_LINE_MAX))}`);
            walk(inner.body, `${indent}  `);
          }
          continue;
        }
        const role = roleOf(el);
        if (isTextEntry(el) && isSensitive(el)) {
          // A secret editable is one redacted line whatever its role or size; its text is never walked.
          if (hasArea(el)) push(`${indent}[${refFor(state, el)}] ${INTERACTIVE_ROLES.has(role) ? role : 'textbox'} ${JSON.stringify(clip(nameOf(el), TEXT_LINE_MAX))} value=[redacted]${isDisabled(el) ? ' disabled' : ''}`);
          continue;
        }
        // An element with a secret editable inside it is walked, not summed up in one line, so the
        // field gets its own redacted line.
        const summed = !holdsSecret(el);
        if (summed && role === 'heading') {
          const level = /^H[1-6]$/.test(tag) ? tag.slice(1) : attr(el, 'aria-level') ?? '';
          push(`${indent}heading ${JSON.stringify(clip(nameOf(el), TEXT_LINE_MAX))}${level ? ` level=${level}` : ''}`);
          continue;
        }
        if (role === 'img') {
          const alt = nameOf(el);
          if (alt) push(`${indent}img ${JSON.stringify(clip(alt, TEXT_LINE_MAX))}`);
          continue;
        }
        if (summed && INTERACTIVE_ROLES.has(role) && hasArea(el)) {
          const name = clip(nameOf(el), TEXT_LINE_MAX);
          const type = inputType(el) === 'password' ? ' type=password' : '';
          push(`${indent}[${refFor(state, el)}] ${role} ${JSON.stringify(name)}${type}${valueOf(el, role)}${isDisabled(el) ? ' disabled' : ''}`);
          continue;
        }
        walk(el, indent);
        const shadow = (el as HTMLElement).shadowRoot;
        if (shadow) walk(shadow as unknown as Element, indent);
      }
    };

    if (document.body) walk(document.body, '');
    return { ok: true, op: 'snapshot', text: lines.join('\n'), url: document.location.href, title: collapse(document.title) };
  }

  type Resolved = { ok: true; el: Element } | { ok: false; code: PageErrorCode };

  function resolve(ref: string, generation: number): Resolved {
    const state = currentState();
    if (!state || state.generation !== generation || state.dirty) return { ok: false, code: 'stale_ref' };
    const el = state.refs.get(ref)?.deref();
    if (!el || !el.isConnected) return { ok: false, code: 'element_not_found' };
    if (!request.origins.includes(pageOrigin(el.ownerDocument))) return { ok: false, code: 'origin_not_granted' };
    for (let node: Element | null = el; node; node = node.parentElement) {
      if (!isVisible(node)) return { ok: false, code: 'element_not_interactable' };
    }
    if (!hasArea(el) || isDisabled(el)) return { ok: false, code: 'element_not_interactable' };
    return { ok: true, el };
  }

  /** Scrolls the element into view and checks that a click at its centre would land on it. */
  function reachable(el: Element): { x: number; y: number } | null {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = el.ownerDocument.elementFromPoint(x, y);
    if (!hit) return null;
    if (hit === el || el.contains(hit)) return { x, y };
    // A label wrapping or naming the control receives the click on its behalf.
    const labels = (el as HTMLInputElement).labels;
    if (labels && [...labels].some((label) => label === hit || label.contains(hit))) return { x, y };
    return null;
  }

  function pointer(el: Element, x: number, y: number) {
    const view = el.ownerDocument.defaultView ?? window;
    // `view` is optional and left out: some DOM implementations reject a window from another realm.
    const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0 };
    const PointerCtor = (view as unknown as { PointerEvent?: typeof PointerEvent }).PointerEvent;
    if (PointerCtor) el.dispatchEvent(new PointerCtor('pointerdown', { ...init, pointerId: 1, isPrimary: true }));
    el.dispatchEvent(new view.MouseEvent('mousedown', init));
    if (PointerCtor) el.dispatchEvent(new PointerCtor('pointerup', { ...init, pointerId: 1, isPrimary: true }));
    el.dispatchEvent(new view.MouseEvent('mouseup', init));
  }

  /** Whitespace-insensitive text of a rich editor, for checking what a step left in it. */
  function editorText(el: Element): string {
    return ((el as HTMLElement).innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  function selectAllIn(el: Element) {
    const doc = el.ownerDocument;
    const selection = doc.getSelection();
    const range = doc.createRange();
    range.selectNodeContents(el);
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  /**
   * Replaces the text of a contenteditable editor. insertText goes through the editor's own input
   * handling (Draft.js, Lexical, ProseMirror). Those editors often cancel the native insertion and
   * apply it themselves, so execCommand reports false although the text is in: writing textContent
   * then would insert it a second time. The plain-text fallback runs only when nothing changed, and a
   * doubled or partial result is replaced once more through the editor.
   */
  function replaceEditableText(el: Element, text: string) {
    const doc = el.ownerDocument;
    const want = text.replace(/\s+/g, ' ').trim();
    const before = editorText(el);
    selectAllIn(el);
    const canExec = typeof doc.execCommand === 'function';
    const inserted = canExec && (text ? doc.execCommand('insertText', false, text) : doc.execCommand('delete'));
    if (!inserted && editorText(el) === before && before !== want) {
      el.textContent = text;
      el.dispatchEvent(new (doc.defaultView ?? window).Event('input', { bubbles: true, composed: true }));
      return;
    }
    // Retry only a clear doubling or a lost insertion, and only while the element is still the live,
    // focused editor: an editor that re-rendered (new node) or rewrote the text (emoji, mentions,
    // smart quotes) is left alone, so the retry never deletes at a caret somewhere else.
    const after = editorText(el);
    const doubled = want !== '' && after.split(want).length > 2;
    const lost = want !== '' && before !== want && after === before;
    const live = el.isConnected && el.contains(doc.activeElement);
    if (canExec && live && (doubled || lost)) {
      selectAllIn(el);
      doc.execCommand('delete');
      if (text) doc.execCommand('insertText', false, text);
    }
  }

  function setValue(el: Element, text: string) {
    const view = el.ownerDocument.defaultView ?? window;
    const proto = tagOf(el) === 'TEXTAREA' ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    // The prototype setter keeps frameworks that track the value (React) in sync with the change.
    if (setter) setter.call(el, text);
    else (el as HTMLInputElement).value = text;
    el.dispatchEvent(new view.Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new view.Event('change', { bubbles: true }));
  }

  function key(target: Element, name: string, type: 'keydown' | 'keyup'): boolean {
    const view = target.ownerDocument.defaultView ?? window;
    return target.dispatchEvent(new view.KeyboardEvent(type, { key: name, code: name, bubbles: true, cancelable: true, composed: true }));
  }

  const isFrameOwner = (el: Element) => tagOf(el) === 'IFRAME' || tagOf(el) === 'FRAME';

  /** The element with keyboard focus in `doc`, followed through open shadow roots (the body when none). */
  function deepActive(doc: Document): Element | null {
    let el: Element | null = doc.activeElement && doc.activeElement !== doc.documentElement ? doc.activeElement : doc.body;
    for (let depth = 0; el?.shadowRoot?.activeElement && depth < 64; depth += 1) el = el.shadowRoot.activeElement;
    return el;
  }

  /**
   * Where keys would go: through open shadow roots and into same-origin frames whose origin is in
   * the grant. Focus inside a frame that cannot be read here (cross-origin) or is not granted is refused.
   */
  function focusTarget(): { ok: true; el: Element | null } | { ok: false; code: PageErrorCode } {
    let el = deepActive(document);
    for (let depth = 0; el && isFrameOwner(el) && depth < 16; depth += 1) {
      let inner: Document | null;
      try {
        inner = (el as HTMLIFrameElement).contentDocument;
      } catch {
        inner = null;
      }
      if (!inner || !request.origins.includes(pageOrigin(inner))) return { ok: false, code: 'origin_not_granted' };
      el = deepActive(inner);
    }
    if (el && isFrameOwner(el)) return { ok: false, code: 'origin_not_granted' };
    return { ok: true, el };
  }

  function focusables(doc: Document): HTMLElement[] {
    const selector = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex], [contenteditable]:not([contenteditable="false"])';
    return [...doc.querySelectorAll<HTMLElement>(selector)].filter((el) => el.tabIndex >= 0 && !isDisabled(el) && isVisible(el));
  }

  const describe = (el: Element) => ({ role: roleOf(el), name: clip(nameOf(el), TEXT_LINE_MAX), sensitive: isSensitive(el), editable: isEditable(el) });

  /**
   * Draws the extension's outline around the element for `ms` (one at a time; it takes no clicks).
   * Best effort: a page that refuses the box does not stop the action.
   */
  function outline(el: Element, ms: number) {
    try {
      const previous = holder[OUTLINE_KEY] as { box: Element; timer: ReturnType<typeof setTimeout> } | undefined;
      if (previous) {
        clearTimeout(previous.timer);
        previous.box.remove();
      }
      const rect = el.getBoundingClientRect();
      const doc = el.ownerDocument;
      const box = doc.createElement('div');
      box.setAttribute('aria-hidden', 'true');
      box.style.cssText = [
        'position:fixed',
        `left:${rect.left - 3}px`,
        `top:${rect.top - 3}px`,
        `width:${rect.width + 6}px`,
        `height:${rect.height + 6}px`,
        'border:3px solid #7c3aed',
        'border-radius:4px',
        'background:rgba(124,58,237,0.12)',
        'box-sizing:border-box',
        'pointer-events:none',
        'z-index:2147483647',
      ].join(';');
      doc.documentElement.appendChild(box);
      holder[OUTLINE_KEY] = { box, timer: setTimeout(() => box.remove(), ms) };
    } catch {
      // No outline; the action itself is checked on its own.
    }
  }

  /** Presses the element where a pointer at its centre lands on it. Marks `acted` before the first event. */
  function press(el: Element): PageResponse | null {
    const point = reachable(el);
    if (!point) return { ok: false, code: 'element_not_interactable' };
    // The outline goes up first and stays a moment after the click, so the person sees what was pressed.
    outline(el, OUTLINE_MS);
    acted = true;
    pointer(el, point.x, point.y);
    (el as HTMLElement).focus?.({ preventScroll: true });
    (el as HTMLElement).click();
    return null;
  }

  try {
    if (!topGranted()) return { ok: false, code: 'origin_not_granted' };
    switch (request.op) {
      case 'snapshot':
        return snapshot(request.generation, request.maxChars);
      case 'describe': {
        const found = resolve(request.ref, request.generation);
        if (!found.ok) return found;
        return { ok: true, op: 'describe', ...describe(found.el) };
      }
      case 'focused': {
        const focus = focusTarget();
        if (!focus.ok) return focus;
        const el = focus.el;
        if (!el) return { ok: true, op: 'describe', role: '', name: '', sensitive: false, editable: false };
        const body = el === el.ownerDocument.body;
        return { ok: true, op: 'describe', role: body ? '' : roleOf(el), name: body ? '' : clip(nameOf(el), TEXT_LINE_MAX), sensitive: isSensitive(el), editable: isEditable(el) };
      }
      case 'click': {
        const found = resolve(request.ref, request.generation);
        if (!found.ok) return found;
        return press(found.el) ?? { ok: true, op: 'click' };
      }
      case 'clickOrDescribe': {
        const found = resolve(request.ref, request.generation);
        if (!found.ok) return found;
        const el = found.el;
        const described = describe(el);
        if (isHighRiskTarget(riskRole(tagOf(el), attr(el, 'href'), described.role), described.name)) {
          // Not clicked: outlined while the person decides, which the executor asks them next.
          el.scrollIntoView({ block: 'center', inline: 'center' });
          outline(el, OUTLINE_WAITING_MS);
          return { ok: true, op: 'clickOrDescribe', needApproval: true, ...described };
        }
        return press(el) ?? { ok: true, op: 'clickOrDescribe', needApproval: false, ...described };
      }
      case 'highlight': {
        const found = resolve(request.ref, request.generation);
        if (!found.ok) return found;
        found.el.scrollIntoView({ block: 'center', inline: 'center' });
        outline(found.el, OUTLINE_MS);
        return { ok: true, op: 'highlight' };
      }
      case 'type': {
        const found = resolve(request.ref, request.generation);
        if (!found.ok) return found;
        const el = found.el;
        if (isSensitive(el)) return { ok: false, code: 'sensitive_field' };
        if (!isEditable(el) || !reachable(el)) return { ok: false, code: 'element_not_interactable' };
        (el as HTMLElement).focus({ preventScroll: true });
        acted = true;
        const tag = tagOf(el);
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          setValue(el, request.text);
        } else {
          replaceEditableText(el, request.text);
        }
        let submitted = false;
        if (request.submit) {
          const form = (el as HTMLInputElement).form;
          if (form) {
            // requestSubmit does nothing when validation fails: report only a submit that can happen.
            submitted = form.checkValidity();
            if (typeof form.requestSubmit === 'function') form.requestSubmit();
            else form.submit();
          } else {
            key(el, 'Enter', 'keydown');
            key(el, 'Enter', 'keyup');
          }
        }
        const now = tag === 'INPUT' || tag === 'TEXTAREA' ? (el as HTMLInputElement).value : editorText(el);
        // Without a form, a page that accepted the Enter usually clears or removes the field: report
        // that as sent, so the agent does not click send again and post twice.
        if (request.submit && !(el as HTMLInputElement).form && request.text.trim() !== '' && (!el.isConnected || now.trim() === '')) submitted = true;
        // Clip by code points, so an emoji is never cut in half.
        const chars = Array.from(now);
        return { ok: true, op: 'type', value: chars.length > TYPED_VALUE_MAX ? chars.slice(0, TYPED_VALUE_MAX).join('') : now, submitted };
      }
      case 'press': {
        const doc = document;
        const target = deepActive(doc) ?? doc.documentElement;
        // Keys never go into a frame (this script cannot see what has focus there) or a secret field.
        if (isFrameOwner(target)) return { ok: false, code: 'origin_not_granted' };
        if (isSensitive(target)) return { ok: false, code: 'sensitive_field' };
        acted = true;
        const proceed = key(target, request.key, 'keydown');
        // Synthetic key events have no default action, so the harmless ones are applied here. Enter and
        // Escape are only dispatched: activating a focused control could skip the high-risk confirmation.
        if (proceed) {
          const editing = isEditable(target);
          const page = window.innerHeight * 0.9;
          if (request.key === 'Tab') {
            const list = focusables(doc);
            const next = list[(list.indexOf(target as HTMLElement) + 1) % Math.max(1, list.length)];
            next?.focus();
          } else if (request.key === 'Backspace' && editing && (tagOf(target) === 'INPUT' || tagOf(target) === 'TEXTAREA')) {
            if (!isSensitive(target)) setValue(target, (target as HTMLInputElement).value.slice(0, -1));
          } else if (request.key === 'Backspace' && editing) {
            // Rich editors (contenteditable) delete through their own input handling.
            if (typeof target.ownerDocument.execCommand === 'function') target.ownerDocument.execCommand('delete');
          } else if (!editing) {
            const delta: Partial<Record<PressKey, number>> = { PageDown: page, PageUp: -page, ArrowDown: 40, ArrowUp: -40, ArrowRight: 0, ArrowLeft: 0 };
            if (request.key === 'Home') window.scrollTo({ top: 0 });
            else if (request.key === 'End') window.scrollTo({ top: doc.documentElement.scrollHeight });
            else if (delta[request.key]) window.scrollBy({ top: delta[request.key] });
          }
        }
        key(target, request.key, 'keyup');
        return { ok: true, op: 'press' };
      }
      case 'scroll': {
        const distance = window.innerHeight * (request.amount === 'half' ? 0.5 : 0.9);
        window.scrollBy({ top: request.direction === 'down' ? distance : -distance });
        return { ok: true, op: 'scroll' };
      }
      case 'findText': {
        const body = document.body;
        const text = body ? ((body as HTMLElement).innerText ?? body.textContent ?? '') : '';
        return { ok: true, op: 'findText', found: text.includes(request.text) };
      }
      case 'watch': {
        // Clicks and key presses made by the person (trusted events only; the executor's own events
        // are synthetic) stop the agent's current command in this tab.
        const WATCH_KEY = '__deweeBrowserWatch';
        if (!holder[WATCH_KEY]) {
          holder[WATCH_KEY] = true;
          let last = 0;
          const notify = (event: Event) => {
            if (!event.isTrusted || Date.now() - last < 500) return;
            last = Date.now();
            void chrome.runtime.sendMessage({ type: 'browser.userInput' }).catch(() => undefined);
          };
          window.addEventListener('pointerdown', notify, true);
          window.addEventListener('keydown', notify, true);
        }
        return { ok: true, op: 'watch' };
      }
    }
  } catch {
    return acted ? { ok: false, code: 'internal', effect: 'maybe' } : { ok: false, code: 'internal' };
  }
}
