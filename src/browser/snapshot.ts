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
 * moves on every navigation. Each ref remembers what its element was when a snapshot showed it
 * (role, name, whether it is sensitive or editable, its frame's origin) and is checked against
 * that before it is used; the refs of a page go stale together only when most of their elements
 * are gone. Values of password, PIN, payment
 * and one-time-code fields are never read out, whatever role the page gives them; hidden and
 * invisible nodes are skipped;
 * cross-origin frames are omitted and same-origin frames are included only when their origin is
 * in the grant.
 *
 * With a `mode` (relay contract 2) the snapshot is written from outline items instead
 * (page-walk.ts, outline/): interactive only, a delta against the last one, the main text, or the
 * headings. Without one the text is the v1 outline, line for line.
 *
 * The action primitives of relay contract 2 (select, hover, a scroll or wait on a ref, extract)
 * live in the page-*.ts modules and use the refs through `PageKit`: they never hand out a ref.
 */
import { blocked } from './page-blocked';
import { extract } from './page-extract';
import { comboDefault } from './page-keys';
import type { Need, PageKit, Reach, RefPresence, Resolved } from './page-kit';
import { hover, scrollElement } from './page-pointer';
import { selectOption } from './page-select';
import { waitCancel, waitFor } from './page-wait';
import { isAllowedKeyPress, isSelectAll, type AnyPressKey, type PressKey, type PressModifier } from './keys';
import { TYPED_VALUE_MAX } from './limits';
import type { ErrorDetails, ExtractAttr, ExtractKind, ScrollDirection, WaitUntil } from './protocol';
import { editorText, replaceEditableText, setValue } from './editable-write';
import type { Box } from './indicator/overlay-view';
import { markAgentInput, watchInput } from './input-watch';
import { clickOpensNewContext, domActivationView, submitOpensNewContext } from './new-context';
import { isHighRiskTarget, riskRole } from './risk';
import { isEditableField } from './sensitive';
import { isSecretField, isSensitive, isSensitiveToRead, isTextEntry } from './sensitive-dom';
import { addHints } from './outline/hints';
import type { OutlineItem, OutlineMode } from './outline/items';
import { render, type Baseline } from './outline/render';
import { collectItems, type WalkContext } from './page-walk';
import { observeItems, type ObservedElements } from './observation';
import { locate, locatorFor, type DriftCandidate, type DriftReason, type Locator } from './recipes/locator';
import { hasModelContext } from './webmcp-available';
import { fnv1a, hex8, OBSERVE_NODES_MAX, OBSERVE_TEXT_MAX, OBSERVED_VALUE_MAX, type ObserveItem, type Observation, type RefFound } from './qgp/observe';

export type PageRequest =
  /**
   * `mode`: one of the snapshot modes of relay contract 2; without it the text is the v1 outline.
   * `scope`: a ref of this generation, to read only that element. `viewportOnly`: only what is on screen.
   */
  | { op: 'snapshot'; origins: string[]; generation: number; maxChars: number; mode?: OutlineMode; scope?: string; viewportOnly?: boolean }
  /** What the page offers besides its DOM, read without touching it: WebMCP tools (`document.modelContext`). */
  | { op: 'probe'; origins: string[] }
  /** The page's controls as typed elements (observation.ts), with refs of this generation. */
  | { op: 'observe'; origins: string[]; generation: number; maxElements: number }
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
  /** `ms`: how long the outline stays (Watch mode holds it until the action that follows). */
  | { op: 'highlight'; origins: string[]; generation: number; ref: string; ms?: number }
  | { op: 'type'; origins: string[]; generation: number; ref: string; text: string; submit: boolean }
  /** `modifiers`: one of the combinations keys.ts allows; anything else is refused. */
  | { op: 'press'; origins: string[]; key: AnyPressKey; modifiers?: PressModifier[] }
  /**
   * With `ref`: scrolls the nearest scrollable container of that element, or brings it into view.
   * The ref may be a landmark's: scrolling it names a region, it sends no input to an element.
   */
  | { op: 'scroll'; origins: string[]; direction: ScrollDirection; amount: 'page' | 'half'; ref?: string; generation?: number }
  | { op: 'hover'; origins: string[]; generation: number; ref: string }
  /**
   * Exactly one of `value` and `label` names the option. `confirm`: any choice here needs the
   * person's confirmation. `approved`: the text of the confirmation the person last accepted; the
   * option is chosen only when its label is exactly that (see `choiceNeedsApproval`).
   */
  | { op: 'select'; origins: string[]; generation: number; ref: string; value?: string; label?: string; confirm?: boolean; approved?: string }
  /** The ref may be a landmark's: reading a region is what it names. */
  | { op: 'extract'; origins: string[]; generation: number; ref: string; kind: ExtractKind; attr?: ExtractAttr; maxChars: number }
  /**
   * Waits inside the page (a MutationObserver wakes the check, the worker does not poll) until the
   * condition holds or `timeoutMs` passed. `id` names the wait so `waitCancel` can end it early.
   */
  | { op: 'waitFor'; origins: string[]; id: string; until: Exclude<WaitUntil, 'url_contains'>; text?: string; ref?: string; generation?: number; idleMs?: number; timeoutMs: number }
  | { op: 'waitCancel'; origins: string[]; id: string }
  /**
   * Postcondition checks (qgp/): what the page shows right now, read without touching it. No input
   * is sent, no ref is created or moved, and the comparison a `delta` snapshot is made against stays as it was.
   */
  | { op: 'qgpObserve'; origins: string[]; generation: number; items: ObserveItem[] }
  | { op: 'watch'; origins: string[] }
  /**
   * A recipe step's target: the one control the locator names on the page as it is now gets a ref
   * of this generation, like a snapshot that printed that one line. Nothing is chosen when the
   * locator leaves no control or several (see recipes/locator.ts).
   */
  | { op: 'locateControl'; origins: string[]; generation: number; locator: Locator };

/**
 * Asked by the workflow recorder (recipes/recorder-page.ts), which runs in the same isolated world
 * and calls `pageRun` directly: the locator that finds the control the person just used. It takes
 * a live element, so it never comes from the service worker.
 */
export interface RecordRequest {
  op: 'locatorOf';
  origins: string[];
  target: Element;
}

export type RecordResponse =
  /** `field`: the control's `name` or `id` attribute, to suggest a parameter name. Never a value. */
  | { ok: true; op: 'locatorOf'; locator: Locator; role: string; tag: string; editable: boolean; field: string }
  /** Nothing to record: a sensitive field, no control there, or a control only its content would name. */
  | { ok: false; op: 'locatorOf'; skipped: 'sensitive' | 'not_control' | 'unnamed' };

/** Requests answered once something happened in the page; every other one is answered at once. */
export type AsyncPageRequest = Extract<PageRequest, { op: 'waitFor' | 'select' }>;
export type SyncPageRequest = Exclude<PageRequest, AsyncPageRequest>;

/**
 * `element_obscured`, `element_disabled`, `element_not_visible` and `human_step_required` refine
 * `element_not_interactable`; a contract 1 Gateway is sent that one instead (`wireErrorCode`).
 */
export type PageErrorCode =
  | 'stale_ref'
  | 'element_not_found'
  | 'element_not_interactable'
  | 'element_obscured'
  | 'element_disabled'
  | 'element_not_visible'
  | 'human_step_required'
  | 'sensitive_field'
  | 'origin_not_granted'
  | 'cancelled'
  | 'internal';

/** Enumerated words only (what covers the element, which step the person has to do): never page text. */
export type PageErrorDetails = Pick<ErrorDetails, 'obscured_by_role' | 'reason'>;

export type PageResponse =
  /** `mode`: the mode the text is in, when one was asked for. `deltaFallback`: a delta was asked for and the whole interactive outline is returned. */
  | { ok: true; op: 'snapshot'; text: string; url: string; title: string; mode?: OutlineMode; deltaFallback?: boolean }
  | { ok: true; op: 'probe'; webmcp: boolean }
  | ({ ok: true; op: 'observe'; url: string; title: string } & ObservedElements)
  | { ok: true; op: 'describe'; role: string; name: string; sensitive: boolean; editable: boolean }
  | { ok: true; op: 'click' | 'press' | 'scroll' | 'watch' | 'hover' | 'waitCancel' }
  /** value: the label of the option now selected, clipped. */
  | { ok: true; op: 'select'; value: string }
  /**
   * Nothing was chosen: the person must confirm first. `label`: the label of the option the
   * request resolves to, clipped (absent while a closed dropdown has not been opened, so its
   * options are not known). `opened`: the dropdown was opened to find the option.
   */
  | { ok: true; op: 'select'; needApproval: true; label?: string; opened?: boolean }
  /** One of `text`, `rows`, `links` and `value`, by `kind`; sensitive fields are written as `[redacted]`. */
  | { ok: true; op: 'extract'; kind: ExtractKind; url: string; title: string; text?: string; rows?: string[][]; links?: Array<{ text: string; href: string }>; value?: string | null; truncated: boolean }
  /** `met: false`: the time ran out first. */
  | { ok: true; op: 'waitFor'; met: boolean }
  /** box: where the element is in the top page's viewport, for the indicator's pointer. It never leaves the extension. */
  | { ok: true; op: 'highlight'; box?: Box }
  /** `needApproval: false`: the element was clicked. `true`: nothing was clicked, the person must confirm first. */
  | { ok: true; op: 'clickOrDescribe'; needApproval: boolean; role: string; name: string; sensitive: boolean; editable: boolean }
  /** value: the field's text afterwards, clipped; submitted: a form submit was requested (a synthetic Enter is not one). */
  | { ok: true; op: 'type'; value?: string; submitted?: boolean }
  /** `layout`: a hash of the scroll position and viewport size, to tell whether the view moved. */
  | { ok: true; op: 'qgpObserve'; url: string; layout: string; observations: Observation[] }
  /** `role`, `name`, `state`: the control as the outline prints it (a sensitive field is never located). */
  | { ok: true; op: 'locateControl'; found: true; ref: string; role: string; name: string; state: string }
  /** Drift: no control, or several. The candidates are page text, without values or sensitive fields. */
  | { ok: true; op: 'locateControl'; found: false; drift: DriftReason; candidates: DriftCandidate[] }
  /** `effect: 'maybe'`: the step failed after events had already been dispatched to the page. */
  /**
   * `refOnly`: with `stale_ref`, only this ref is out of date (its element is no longer what the
   * snapshot showed); the other refs of the generation still hold.
   * `details`: enumerated words about what is in the way (never page content).
   */
  | { ok: false; code: PageErrorCode; effect?: 'maybe'; refOnly?: true; details?: PageErrorDetails };

export type PageFailure = Extract<PageResponse, { ok: false }>;

export function pageRun(request: RecordRequest): RecordResponse;
export function pageRun(request: SyncPageRequest, byPerson?: (event: Event) => boolean): PageResponse;
export function pageRun(request: AsyncPageRequest, byPerson?: (event: Event) => boolean): Promise<PageResponse>;
export function pageRun(request: PageRequest, byPerson?: (event: Event) => boolean): PageResponse | Promise<PageResponse>;
export function pageRun(request: PageRequest | RecordRequest, byPerson: (event: Event) => boolean = (event) => event.isTrusted): PageResponse | Promise<PageResponse> | RecordResponse {
  const STATE_KEY = '__deweeBrowserControl';
  /** Set right before the first event reaches the page; a failure after it may have had an effect. */
  let acted = false;
  /** The share of a snapshot's refs whose elements must be gone before all of them are treated as stale. */
  const GONE_LIMIT = 0.6;
  const TEXT_LINE_MAX = 300;
  const VALUE_MAX = 200;
  /** How long the outline stays after a click, and while the person is asked to confirm one. */
  const OUTLINE_MS = 900;
  const OUTLINE_WAITING_MS = 15_000;
  const OUTLINE_KEY = '__deweeBrowserOutline';

  /** What an element was when a snapshot last showed its ref. */
  interface Fingerprint {
    role: string;
    name: string;
    sensitive: boolean;
    editable: boolean;
    frameOrigin: string;
  }
  interface RefEntry {
    el: WeakRef<Element>;
    seen: Fingerprint;
    /** A landmark: its ref names a `scope` and takes no input. */
    container: boolean;
  }
  interface RefState {
    generation: number;
    next: number;
    refs: Map<string, RefEntry>;
    ids: WeakMap<Element, string>;
    /** What the next `delta` snapshot is compared with. */
    baseline?: Baseline;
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
    const state: RefState = { generation, next: 1, refs: new Map(), ids: new WeakMap() };
    holder[STATE_KEY] = state;
    return state;
  }

  const fingerprint = (el: Element, name: string): Fingerprint => ({ role: roleOf(el), name, sensitive: isSensitive(el), editable: isEditable(el), frameOrigin: pageOrigin(el.ownerDocument) });

  /**
   * The ref an element is printed with, new or known. Reading the page hands these out and
   * promises nothing: a ref stands for an element only once `show` ran for it.
   */
  function refFor(state: RefState, el: Element): string {
    const ref = state.ids.get(el) ?? `e${state.next++}`;
    state.ids.set(el, ref);
    return ref;
  }

  /**
   * The returned text prints the ref on a line of its own: from here on it stands for the element
   * as it is now. A snapshot that reads an element without printing it (a mode without refs, off
   * screen, cut for length) must not call this, or a ref the agent got for one thing would
   * quietly come to mean whatever the page put in its place.
   */
  function show(state: RefState, ref: string, el: Element, name: string, container = false): void {
    state.refs.set(ref, { el: new WeakRef(el), seen: fingerprint(el, name), container });
  }

  const gone = (entry: RefEntry): boolean => entry.el.deref()?.isConnected !== true;

  /** Most elements the refs point at are gone: the page was rebuilt, and the refs go stale together. */
  function mostlyGone(state: RefState): boolean {
    let missing = 0;
    for (const entry of state.refs.values()) if (gone(entry)) missing += 1;
    return state.refs.size > 0 && missing / state.refs.size > GONE_LIMIT;
  }

  /** The state a snapshot of this generation reads into, or null when its refs went stale and a new generation must begin. */
  function stateFor(generation: number): RefState | null {
    const existing = currentState();
    if (!existing || existing.generation !== generation) return freshState(generation);
    return mostlyGone(existing) ? null : existing;
  }

  /** After a whole-page snapshot: refs whose elements are gone are dropped, so the next count starts from what was shown. */
  function forgetGone(state: RefState): void {
    for (const [ref, entry] of state.refs) if (gone(entry)) state.refs.delete(ref);
  }

  function snapshot(generation: number, maxChars: number): PageResponse {
    const state = stateFor(generation);
    if (!state) return { ok: false, code: 'stale_ref' };
    const lines: string[] = [];
    let used = 0;
    let full = false;
    const budget = Math.max(64, maxChars) - 32;

    /** True when the line went into the text. */
    const push = (line: string): boolean => {
      if (full) return false;
      if (used + line.length + 1 > budget) {
        full = true;
        lines.push('… (truncated)');
        return false;
      }
      lines.push(line);
      used += line.length + 1;
      return true;
    };
    const pushRef = (el: Element, name: string, line: (ref: string) => string) => {
      const ref = refFor(state, el);
      if (push(line(ref))) show(state, ref, el, name);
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
          const name = clip(nameOf(el), TEXT_LINE_MAX);
          if (hasArea(el)) pushRef(el, name, (ref) => `${indent}[${ref}] ${INTERACTIVE_ROLES.has(role) ? role : 'textbox'} ${JSON.stringify(name)} value=[redacted]${isDisabled(el) ? ' disabled' : ''}`);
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
          pushRef(el, name, (ref) => `${indent}[${ref}] ${role} ${JSON.stringify(name)}${type}${valueOf(el, role)}${isDisabled(el) ? ' disabled' : ''}`);
          continue;
        }
        walk(el, indent);
        const shadow = (el as HTMLElement).shadowRoot;
        if (shadow) walk(shadow as unknown as Element, indent);
      }
    };

    if (document.body) walk(document.body, '');
    forgetGone(state);
    return { ok: true, op: 'snapshot', text: lines.join('\n'), url: document.location.href, title: collapse(document.title) };
  }

  /** How page-walk.ts reads this page: the helpers above, and where the refs it hands out are kept. */
  function walkContext(ref: WalkContext['refFor'], knownRef: WalkContext['knownRef']): WalkContext {
    return { origins: request.origins, roleOf, nameOf, valueOf, isVisible, hasArea, isDisabled, isSensitive, isTextEntry, textOf, holdsSecret, pageOrigin, refFor: ref, knownRef, interactiveRoles: INTERACTIVE_ROLES, skipTags: SKIP_TAGS };
  }

  /** The interactive outline of the whole page, with the hints that tell look-alike controls apart. */
  function controlsNow(ref: WalkContext['refFor'], knownRef: WalkContext['knownRef']): OutlineItem[] {
    const items = document.body ? collectItems(walkContext(ref, knownRef), { root: document.body, scoped: false, text: false, measureText: false }) : [];
    addHints(items);
    return items;
  }

  /** The one control a recipe step's locator names, with a ref of this generation. */
  function locateStep(generation: number, locator: Locator): PageResponse {
    const state = stateFor(generation);
    if (!state) return { ok: false, code: 'stale_ref' };
    const read = new Map<string, { el: Element; name: string }>();
    const items = controlsNow(
      (el, name) => {
        const ref = refFor(state, el);
        read.set(ref, { el, name });
        return ref;
      },
      (el) => state.ids.get(el),
    );
    const located = locate(items, locator);
    if (!located.ok) {
      if ('refused' in located) return { ok: false, code: located.refused === 'sensitive' ? 'sensitive_field' : 'element_not_interactable' };
      return { ok: true, op: 'locateControl', found: false, drift: located.drift, candidates: located.candidates };
    }
    const ref = located.item.ref;
    const found = ref === undefined ? undefined : read.get(ref);
    if (ref === undefined || !found) return { ok: false, code: 'internal' };
    // Only this one control was named to the caller: its ref now stands for it, the others for nothing new.
    show(state, ref, found.el, found.name);
    return { ok: true, op: 'locateControl', found: true, ref, role: located.item.role, name: located.item.name, state: located.item.state };
  }

  /** Roles whose control shows a value: when only its own content would name it, that name is a value. */
  const VALUE_ROLES = new Set(['combobox', 'listbox', 'searchbox', 'spinbutton', 'slider']);
  /** How far above what was clicked the control it belongs to is looked for (an icon inside a button). */
  const CONTROL_DEPTH = 6;

  /** The locator of the control the person just used, for the workflow recorder. Refs are not touched. */
  function recordTarget(target: Element): RecordResponse {
    const skip = (skipped: 'sensitive' | 'not_control' | 'unnamed'): RecordResponse => ({ ok: false, op: 'locatorOf', skipped });
    // Asked before anything else is read about the element.
    if (isSensitiveToRead(target)) return skip('sensitive');
    let control: Element | null = null;
    for (let node: Element | null = target, depth = 0; node && depth < CONTROL_DEPTH; node = node.parentElement ?? ((node.getRootNode() as ShadowRoot).host as Element | undefined) ?? null, depth += 1) {
      if (INTERACTIVE_ROLES.has(roleOf(node)) && hasArea(node)) {
        control = node;
        break;
      }
    }
    if (!control || !request.origins.includes(pageOrigin(control.ownerDocument))) return skip('not_control');
    if (isSensitiveToRead(control) || holdsSecret(control)) return skip('sensitive');
    const role = roleOf(control);
    const tag = tagOf(control);
    // A widget built from other elements that shows what was chosen is named by that choice unless it has a label of its own.
    if (VALUE_ROLES.has(role) && tag !== 'INPUT' && tag !== 'SELECT' && !collapse(attr(control, 'aria-label'))) return skip('unnamed');
    const seen = new Map<Element, string>();
    const items = controlsNow(
      (el) => {
        const ref = seen.get(el) ?? `r${seen.size + 1}`;
        seen.set(el, ref);
        return ref;
      },
      (el) => seen.get(el),
    );
    const ref = seen.get(control);
    const item = ref === undefined ? undefined : items.find((entry) => entry.kind === 'control' && entry.ref === ref);
    if (!item) return skip('not_control');
    if (item.sensitive) return skip('sensitive');
    const locator = locatorFor(items, item);
    if (!locator) return skip('unnamed');
    return { ok: true, op: 'locatorOf', locator, role, tag, editable: isEditable(control), field: clip(collapse(attr(control, 'name')) || collapse(attr(control, 'id')), 64) };
  }

  /** A snapshot in one of the modes of relay contract 2 (see outline/render.ts). */
  function modeSnapshot(generation: number, maxChars: number, mode: OutlineMode, scope: string | undefined, viewportOnly: boolean): PageResponse {
    const state = stateFor(generation);
    if (!state) return { ok: false, code: 'stale_ref' };
    let root: Element | null = document.body;
    if (scope !== undefined) {
      root = state.refs.get(scope)?.el.deref() ?? null;
      if (!root?.isConnected) return { ok: false, code: 'element_not_found' };
      if (!request.origins.includes(pageOrigin(root.ownerDocument))) return { ok: false, code: 'origin_not_granted' };
    }
    /** What the walk read, by the ref it gave out; only the refs the text prints are shown. */
    const read = new Map<string, { el: Element; name: string; container: boolean }>();
    const ctx = walkContext(
      (el, name, container) => {
        const ref = refFor(state, el);
        read.set(ref, { el, name, container });
        return ref;
      },
      (el) => state.ids.get(el),
    );
    const items = root ? collectItems(ctx, { root, scoped: scope !== undefined, text: mode === 'full' || mode === 'read' || mode === 'outline', measureText: viewportOnly }) : [];
    const url = document.location.href;
    const title = collapse(document.title);
    const written = render(items, state.baseline, { mode, maxChars, viewportOnly, scope, url, title });
    state.baseline = written.baseline;
    for (const ref of written.shown) {
      const found = read.get(ref);
      if (found) show(state, ref, found.el, found.name, found.container);
    }
    if (scope === undefined) forgetGone(state);
    return { ok: true, op: 'snapshot', text: written.text, url, title, mode: written.mode, ...(written.deltaFallback ? { deltaFallback: true } : {}) };
  }

  /**
   * A structured observation (observation.ts): the controls of the whole page as typed elements,
   * read like an interactive snapshot. The elements returned are what the agent is shown, so only
   * their refs are bound to their elements (`show`); a control left out by the limits gets no
   * binding, as a line cut from a snapshot gets none. What a later `delta` compares with is not
   * touched.
   */
  function observeControls(generation: number, maxElements: number): PageResponse {
    const state = stateFor(generation);
    if (!state) return { ok: false, code: 'stale_ref' };
    const read = new Map<string, { el: Element; name: string; container: boolean }>();
    const ctx = walkContext(
      (el, name, container) => {
        const ref = refFor(state, el);
        read.set(ref, { el, name, container });
        return ref;
      },
      (el) => state.ids.get(el),
    );
    const items = document.body ? collectItems(ctx, { root: document.body, scoped: false, text: false, measureText: false }) : [];
    const observed = observeItems(
      items,
      (item) => {
        const el = item.ref === undefined ? undefined : read.get(item.ref)?.el;
        if (!el) return { editable: false, highRisk: true };
        return { editable: isEditable(el), highRisk: isHighRiskTarget(riskRole(tagOf(el), attr(el, 'href'), item.role), item.name) };
      },
      maxElements,
    );
    for (const element of observed.elements) {
      const found = read.get(element.ref);
      if (found) show(state, element.ref, found.el, found.name, found.container);
    }
    forgetGone(state);
    return { ok: true, op: 'observe', ...observed, url: document.location.href, title: collapse(document.title) };
  }

  /** Shown on the page: neither it nor anything around it is hidden, and it has a box. */
  function shown(el: Element): boolean {
    for (let node: Element | null = el; node; node = node.parentElement) {
      if (!isVisible(node)) return false;
    }
    return hasArea(el);
  }

  /** The element is still what the snapshot showed. A landmark is printed with its label alone, so its name is not compared. */
  function sameAsShown(entry: RefEntry, el: Element): boolean {
    const now = fingerprint(el, entry.container ? entry.seen.name : clip(nameOf(el), TEXT_LINE_MAX));
    const seen = entry.seen;
    return now.role === seen.role && now.name === seen.name && now.sensitive === seen.sensitive && now.editable === seen.editable && now.frameOrigin === seen.frameOrigin;
  }

  /**
   * The element a ref of this generation names, when it is still what the snapshot showed. A ref
   * whose element was rebuilt into something else (another role or name, now sensitive or no
   * longer editable, in a frame from another origin) is refused by itself; the other refs hold.
   *
   * `act`: the element is about to get input, so it must be shown and enabled. `point`: the pointer
   * goes over it without input (hover); shown is enough. Both refuse a landmark's ref, which only
   * names a region. `read`: reading it or scrolling it; shown is enough, and a landmark's ref names
   * the region to read or scroll.
   */
  function resolve(ref: string, generation: number, need: Need = 'act'): Resolved {
    const state = currentState();
    if (!state || state.generation !== generation || mostlyGone(state)) return { ok: false, code: 'stale_ref' };
    const entry = state.refs.get(ref);
    const el = entry?.el.deref();
    if (!entry || !el || !el.isConnected) return { ok: false, code: 'element_not_found' };
    if (!request.origins.includes(pageOrigin(el.ownerDocument))) return { ok: false, code: 'origin_not_granted' };
    // Refused before the fingerprint is compared: whatever the page made of a landmark since, it takes no input.
    if (entry.container && need !== 'read') return { ok: false, code: 'element_not_interactable' };
    if (!sameAsShown(entry, el)) return { ok: false, code: 'stale_ref', refOnly: true };
    if (!shown(el)) return { ok: false, code: 'element_not_visible' };
    if (need === 'act' && isDisabled(el)) return { ok: false, code: 'element_disabled' };
    return { ok: true, el };
  }

  /**
   * Where a ref of this generation stands now, for a wait. An element that is gone, left the
   * grant or is no longer what the snapshot showed counts as gone: the ref no longer names it.
   */
  function presence(ref: string, generation: number): RefPresence {
    const state = currentState();
    const entry = state && state.generation === generation ? state.refs.get(ref) : undefined;
    if (!entry) return 'stale';
    const el = entry.el.deref();
    if (!el || !el.isConnected || !request.origins.includes(pageOrigin(el.ownerDocument)) || !sameAsShown(entry, el)) return 'gone';
    return shown(el) ? 'visible' : 'hidden';
  }

  /** Scrolls the element into view and checks that a click at its centre would land on it, or says what is in the way. */
  function reachable(el: Element): Reach {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hit = el.ownerDocument.elementFromPoint(x, y);
    // Nothing is at its centre: it lies outside what the window shows, even after scrolling.
    if (!hit) return { ok: false, code: 'element_not_visible' };
    if (hit === el || el.contains(hit)) return { ok: true, x, y };
    // A label wrapping or naming the control receives the click on its behalf.
    const labels = (el as HTMLInputElement).labels;
    if (labels && [...labels].some((label) => label === hit || label.contains(hit))) return { ok: true, x, y };
    return blocked(kit, el, hit);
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

  function key(target: Element, name: string, type: 'keydown' | 'keyup', modifiers: readonly PressModifier[] = []): boolean {
    const view = target.ownerDocument.defaultView ?? window;
    const init = { key: name, code: name === 'a' ? 'KeyA' : name, bubbles: true, cancelable: true, composed: true, shiftKey: modifiers.includes('Shift'), ctrlKey: modifiers.includes('Control'), metaKey: modifiers.includes('Meta') };
    return target.dispatchEvent(new view.KeyboardEvent(type, init));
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

  /** The element's box in the top page's viewport (an element of a same-origin frame is measured from that frame's corner). */
  function viewportBox(el: Element): Box {
    const rect = el.getBoundingClientRect();
    let x = rect.left;
    let y = rect.top;
    try {
      for (let frame = el.ownerDocument.defaultView?.frameElement, depth = 0; frame && depth < 16; frame = frame.ownerDocument.defaultView?.frameElement, depth += 1) {
        const outer = frame.getBoundingClientRect();
        x += outer.left + frame.clientLeft;
        y += outer.top + frame.clientTop;
      }
    } catch {
      // A frame this script cannot look out of: the box is left as measured.
    }
    return { x, y, width: rect.width, height: rect.height };
  }

  /** A click on the element would open a new tab or window, which the navigation fence cannot hold (new-context.ts). */
  function opensNewContext(el: Element): boolean {
    return clickOpensNewContext(domActivationView(request.origins), el);
  }

  /** Presses the element where a pointer at its centre lands on it. Marks `acted` before the first event. */
  function press(el: Element): PageFailure | null {
    if (opensNewContext(el)) return { ok: false, code: 'origin_not_granted' };
    const point = reachable(el);
    if (!point.ok) return point;
    // The outline goes up first and stays a moment after the click, so the person sees what was pressed.
    outline(el, OUTLINE_MS);
    acted = true;
    pointer(el, point.x, point.y);
    (el as HTMLElement).focus?.({ preventScroll: true });
    (el as HTMLElement).click();
    return null;
  }

  /** The element a ref names, without the checks an action needs: a check may ask about a hidden or disabled one. */
  function lookup(ref: string, generation: number): { found: RefFound; el?: Element } {
    const state = currentState();
    if (!state || state.generation !== generation) return { found: 'stale' };
    const entry = state.refs.get(ref);
    if (!entry) return { found: 'unknown' };
    const el = entry.el.deref();
    if (!el || !el.isConnected) return { found: 'gone' };
    if (!request.origins.includes(pageOrigin(el.ownerDocument))) return { found: 'foreign' };
    return { found: 'yes', el };
  }

  /**
   * What `root` shows, as text and as a hash: visible text and the role and state of what can be
   * used. The value of a sensitive field and the text of a secret editable are never read; they
   * count as one fixed marker. Bounded, so a huge page costs a fixed amount. Only what is below
   * `root` is judged: the caller never passes a root that is, or is inside, a secret field.
   */
  function scan(root: Element): { text: string; hash: number } {
    let text = '';
    let hash = fnv1a('');
    let nodes = 0;
    const add = (part: string) => {
      hash = fnv1a(part, hash);
    };
    const walk = (node: Element | ShadowRoot) => {
      for (const child of [...node.childNodes]) {
        if (nodes >= OBSERVE_NODES_MAX || text.length >= OBSERVE_TEXT_MAX) return;
        nodes += 1;
        if (child.nodeType === Node.TEXT_NODE) {
          const part = collapse(child.textContent);
          if (part) {
            text += `${part} `;
            add(part);
          }
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        const el = child as Element;
        if (SKIP_TAGS.has(el.tagName) || SKIP_TAGS.has(tagOf(el)) || !isVisible(el)) continue;
        if (isSensitive(el)) {
          add('|secret|');
          continue;
        }
        const role = roleOf(el);
        if (INTERACTIVE_ROLES.has(role)) add(`|${role}${valueOf(el, role)}${isDisabled(el) ? ' disabled' : ''} ${attr(el, 'aria-expanded') ?? ''} ${attr(el, 'aria-selected') ?? ''} ${attr(el, 'aria-pressed') ?? ''}|`);
        if (isFrameOwner(el)) continue;
        walk(el);
        const shadow = (el as HTMLElement).shadowRoot;
        if (shadow) walk(shadow);
      }
    };
    walk(root);
    return { text: collapse(text), hash };
  }

  function observe(item: ObserveItem, generation: number): Observation {
    if (item.kind === 'text' || item.kind === 'digest') {
      let root: Element | null = document.body;
      if (item.scope !== undefined) root = lookup(item.scope, generation).el ?? null;
      if (!root) return item.kind === 'text' ? { kind: 'text', found: null } : { kind: 'digest', digest: null };
      // Before anything is read: `scan` leaves out the secrets below its root, not a root that is one.
      // Text found, or a digest that moved, under a secret field would tell a guess from a miss.
      if (item.scope !== undefined && (isSensitive(root) || secretsNear(root).some((secret) => secret === root || secret.contains(root)))) {
        return item.kind === 'text' ? { kind: 'text', found: null, sensitive: true } : { kind: 'digest', digest: null, sensitive: true };
      }
      const seen = scan(root);
      return item.kind === 'text' ? { kind: 'text', found: seen.text.includes(collapse(item.text)) } : { kind: 'digest', digest: hex8(seen.hash) };
    }
    const { found, el } = lookup(item.ref, generation);
    if (!el) return { kind: item.kind, found };
    if (item.kind === 'value') {
      // Before anything is read: a sensitive field has no value as far as a check is concerned.
      if (isSensitive(el) || holdsSecret(el)) return { kind: 'value', found, sensitive: true };
      const tag = tagOf(el);
      let value: string | undefined;
      if (tag === 'SELECT') value = [...(el as HTMLSelectElement).selectedOptions].map((option) => collapse(option.textContent)).join(', ');
      else if (tag === 'INPUT' || tag === 'TEXTAREA') value = ['button', 'submit', 'reset', 'image', 'file', 'checkbox', 'radio'].includes(inputType(el)) ? undefined : (el as HTMLInputElement).value;
      else if (isEditable(el)) value = editorText(el);
      if (value === undefined) return { kind: 'value', found };
      const chars = Array.from(value);
      return { kind: 'value', found, value: chars.length > OBSERVED_VALUE_MAX ? chars.slice(0, OBSERVED_VALUE_MAX).join('') : value };
    }
    let visible = hasArea(el);
    for (let node: Element | null = el; node && visible; node = node.parentElement) visible = isVisible(node);
    const role = roleOf(el);
    const flag = (name: string): boolean | null => (attr(el, name) === 'true' ? true : attr(el, name) === 'false' ? false : null);
    const checked = tagOf(el) === 'INPUT' && ['checkbox', 'radio'].includes(inputType(el)) ? (el as HTMLInputElement).checked : ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role) ? flag('aria-checked') : null;
    const expanded = tagOf(el) === 'SUMMARY' ? ((el.parentElement as HTMLDetailsElement | null)?.open ?? null) : flag('aria-expanded');
    return { kind: 'target', found, visible, enabled: !isDisabled(el), checked, expanded };
  }

  /** What the primitives in the page-*.ts modules use of this call: its grant, its refs and its rules. */
  const kit: PageKit = {
    origins: request.origins,
    roleOf,
    nameOf,
    isVisible,
    isShown: shown,
    isDisabled,
    isEditable,
    skipped: (el) => SKIP_TAGS.has(el.tagName) || SKIP_TAGS.has(tagOf(el)),
    pageOrigin,
    resolve,
    presence,
    reachable,
    outline: (el) => outline(el, OUTLINE_MS),
    acting: () => {
      acted = true;
    },
    acted: () => acted,
    click: press,
  };

  try {
    if (!topGranted()) return request.op === 'locatorOf' ? { ok: false, op: 'locatorOf', skipped: 'not_control' } : { ok: false, code: 'origin_not_granted' };
    // Focus this step moves into a same-site frame is the agent's, not the person taking the tab back.
    if (['click', 'clickOrDescribe', 'type', 'press', 'select', 'hover'].includes(request.op)) markAgentInput();
    switch (request.op) {
      case 'locateControl':
        return locateStep(request.generation, request.locator);
      case 'locatorOf':
        return recordTarget(request.target);
      case 'observe':
        return observeControls(request.generation, request.maxElements);
      case 'snapshot':
        if (request.mode === undefined) return snapshot(request.generation, request.maxChars);
        return modeSnapshot(request.generation, request.maxChars, request.mode, request.scope, request.viewportOnly === true);
      case 'probe':
        return { ok: true, op: 'probe', webmcp: hasModelContext(document) };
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
        // Refused before the person is asked: approving it would not make the new tab the agent's.
        if (opensNewContext(el)) return { ok: false, code: 'origin_not_granted' };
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
        outline(found.el, Math.min(Math.max(request.ms ?? OUTLINE_MS, 0), OUTLINE_WAITING_MS));
        return { ok: true, op: 'highlight', box: viewportBox(found.el) };
      }
      case 'type': {
        const found = resolve(request.ref, request.generation);
        if (!found.ok) return found;
        const el = found.el;
        if (isSensitive(el)) return { ok: false, code: 'sensitive_field' };
        if (!isEditable(el)) return { ok: false, code: 'element_not_interactable' };
        // A submit that would open a new tab or window is refused before anything is typed.
        if (request.submit && submitOpensNewContext(domActivationView(request.origins), el)) return { ok: false, code: 'origin_not_granted' };
        const reach = reachable(el);
        if (!reach.ok) return reach;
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
        const modifiers = request.modifiers ?? [];
        // The schema already refused anything else; this holds even against a request built another way.
        if (!isAllowedKeyPress(request.key, modifiers)) return { ok: false, code: 'internal' };
        // Select all only makes sense, and is only allowed, in a field the agent may type into.
        if (isSelectAll(request.key, modifiers) && !isEditable(target)) return { ok: false, code: 'element_not_interactable' };
        acted = true;
        const proceed = key(target, request.key, 'keydown', modifiers);
        // Synthetic key events have no default action, so the harmless ones are applied here. Enter and
        // Escape are only dispatched: activating a focused control could skip the high-risk confirmation.
        if (proceed && modifiers.length > 0) {
          comboDefault(target, request.key, modifiers, focusables(doc));
        } else if (proceed) {
          const plain = request.key as PressKey;
          const editing = isEditable(target);
          const page = window.innerHeight * 0.9;
          if (plain === 'Tab') {
            const list = focusables(doc);
            const next = list[(list.indexOf(target as HTMLElement) + 1) % Math.max(1, list.length)];
            next?.focus();
          } else if (plain === 'Backspace' && editing && (tagOf(target) === 'INPUT' || tagOf(target) === 'TEXTAREA')) {
            if (!isSensitive(target)) setValue(target, (target as HTMLInputElement).value.slice(0, -1));
          } else if (plain === 'Backspace' && editing) {
            // Rich editors (contenteditable) delete through their own input handling.
            if (typeof target.ownerDocument.execCommand === 'function') target.ownerDocument.execCommand('delete');
          } else if (!editing) {
            const delta: Partial<Record<PressKey, number>> = { PageDown: page, PageUp: -page, ArrowDown: 40, ArrowUp: -40, ArrowRight: 0, ArrowLeft: 0 };
            if (plain === 'Home') window.scrollTo({ top: 0 });
            else if (plain === 'End') window.scrollTo({ top: doc.documentElement.scrollHeight });
            else if (delta[plain]) window.scrollBy({ top: delta[plain] });
          }
        }
        key(target, request.key, 'keyup', modifiers);
        return { ok: true, op: 'press' };
      }
      case 'scroll':
        return scrollElement(kit, request);
      case 'hover':
        return hover(kit, request);
      case 'select':
        return selectOption(kit, request);
      case 'extract':
        return extract(kit, request);
      case 'waitFor':
        return waitFor(kit, request);
      case 'waitCancel':
        return waitCancel(request);
      case 'qgpObserve':
        return {
          ok: true,
          op: 'qgpObserve',
          url: document.location.href,
          layout: hex8(fnv1a(`${Math.round(window.scrollX)}:${Math.round(window.scrollY)}:${window.innerWidth}x${window.innerHeight}`)),
          observations: request.items.map((item) => observe(item, request.generation)),
        };
      case 'watch': {
        watchInput(request.origins, byPerson);
        return { ok: true, op: 'watch' };
      }
    }
  } catch {
    return acted ? { ok: false, code: 'internal', effect: 'maybe' } : { ok: false, code: 'internal' };
  }
}
