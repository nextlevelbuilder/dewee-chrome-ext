/**
 * Walks a document into outline items (outline/items.ts) for the snapshot modes of relay contract
 * 2. It runs inside the bundled page script and reads the page with the same rules as the v1
 * outline in snapshot.ts, which hands it its helpers: hidden nodes are skipped, a sensitive field
 * is one redacted line whose text is never walked, a frame is entered only when it is same-origin
 * and its origin is in the grant.
 *
 * On top of v1 it notes where each item sits (landmarks, an open dialog, the main content, the
 * viewport), the state of controls, a link's address, and how to tell look-alike controls apart.
 */
import { contextHint, CONTEXT_MAX, iconFromClass, iconFromValue, ownHint, shortHref } from './outline/hints';
import { BLOCK_TAGS, BOILERPLATE, LANDMARK_ROLES, type OutlineItem } from './outline/items';

export interface WalkContext {
  origins: string[];
  roleOf(el: Element): string;
  nameOf(el: Element): string;
  /** ` value="..."`, ` checked`, ` value=[redacted]`: never the value of a sensitive field. */
  valueOf(el: Element, role: string): string;
  isVisible(el: Element): boolean;
  hasArea(el: Element): boolean;
  isDisabled(el: Element): boolean;
  isSensitive(el: Element): boolean;
  /** An editable element that is not a form control. */
  isTextEntry(el: Element): boolean;
  /** The element's text without the text of any secret editable in it. */
  textOf(el: Element): string;
  /** A secret editable sits inside the element. */
  holdsSecret(el: Element): boolean;
  pageOrigin(doc: Document): string;
  /**
   * The ref of an element, new or known. `name`: what the ref is checked against when it is
   * used, so it must be `nameOf` of a control. `container`: a landmark, which only names a scope.
   */
  refFor(el: Element, name: string, container: boolean): string;
  /** The ref an element already has, if any. */
  knownRef(el: Element): string | undefined;
  interactiveRoles: ReadonlySet<string>;
  skipTags: ReadonlySet<string>;
}

export interface WalkOptions {
  /** The element to read: the body, or the element a `scope` ref names (then it is read itself too). */
  root: Element;
  scoped: boolean;
  /** Collect text and images too (`full`, `read`, `outline`). */
  text: boolean;
  /** Measure each piece of text against the viewport (`viewport_only`). */
  measureText: boolean;
}

const TEXT_LINE_MAX = 300;
/** A `<header>` or `<footer>` inside one of these belongs to that section, not to the page. */
const SECTIONING = 'article, section, main, aside, nav';
const ROW_TAGS = new Set(['TR', 'LI', 'ARTICLE']);
const ROW_ROLES = new Set(['row', 'listitem', 'article']);
/** How far up a control looks for the row or card it sits in. */
const ROW_DEPTH = 10;

interface Env {
  depth: number;
  parents: readonly string[];
  inDialog: boolean;
  inMain: boolean;
  boilerplate: boolean;
  article: number;
  /** The frame the walk is in is itself on screen. */
  frameOnScreen: boolean;
}

const collapse = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const tagOf = (el: Element) => el.tagName.toUpperCase();
const attr = (el: Element, name: string) => el.getAttribute(name);
const firstRole = (el: Element) => collapse(attr(el, 'role')).toLowerCase().split(' ')[0] ?? '';

export function collectItems(ctx: WalkContext, options: WalkOptions): OutlineItem[] {
  const items: OutlineItem[] = [];
  let block = 0;
  let articles = 0;

  /** Text named by `aria-label` or `aria-labelledby`: what a landmark is called (never its content). */
  const labelOf = (el: Element): string => {
    const label = collapse(attr(el, 'aria-label'));
    if (label) return label;
    const ids = collapse(attr(el, 'aria-labelledby'));
    if (!ids) return '';
    const root = el.getRootNode() as Document | ShadowRoot;
    const found = ids.split(' ').map((id) => (typeof root.getElementById === 'function' ? root.getElementById(id) : null));
    return collapse(found.map((node) => (node ? ctx.textOf(node) : '')).join(' '));
  };

  const landmarkOf = (el: Element): string => {
    const explicit = firstRole(el);
    if (explicit) return LANDMARK_ROLES[explicit] ?? '';
    switch (tagOf(el)) {
      case 'NAV':
        return 'nav';
      case 'MAIN':
        return 'main';
      case 'DIALOG':
        return 'dialog';
      case 'FORM':
        return 'form';
      case 'ASIDE':
        return 'aside';
      case 'SECTION':
        return labelOf(el) ? 'region' : '';
      case 'HEADER':
        return el.parentElement?.closest(SECTIONING) ? '' : 'banner';
      case 'FOOTER':
        return el.parentElement?.closest(SECTIONING) ? '' : 'contentinfo';
      default:
        return '';
    }
  };

  const onScreen = (rect: { top: number; bottom: number; left: number; right: number; width: number; height: number }, view: Window | null): boolean => {
    if (!view || rect.width <= 0 || rect.height <= 0) return false;
    return rect.bottom > 0 && rect.right > 0 && rect.top < view.innerHeight && rect.left < view.innerWidth;
  };
  const elementOnScreen = (el: Element, env: Env) => env.frameOnScreen && onScreen(el.getBoundingClientRect(), el.ownerDocument.defaultView);
  const textOnScreen = (node: Node, parent: Element, env: Env): boolean => {
    if (!env.frameOnScreen) return false;
    const range = parent.ownerDocument.createRange();
    if (!options.measureText || typeof range.getBoundingClientRect !== 'function') return elementOnScreen(parent, env);
    range.selectNodeContents(node);
    return onScreen(range.getBoundingClientRect(), parent.ownerDocument.defaultView);
  };

  const place = (env: Env, inViewport: boolean) => ({
    depth: env.depth,
    parents: env.parents,
    inViewport,
    inDialog: env.inDialog,
    inMain: env.inMain,
    boilerplate: env.boilerplate,
    article: env.article,
    block,
  });

  /** The icon the control shows, by the class or attribute of what is drawn inside it. */
  const iconOf = (el: Element): string => {
    const drawn = [el, ...[...el.querySelectorAll('svg, use, i, span, img')].slice(0, 8)];
    for (const node of drawn) {
      const classes = attr(node, 'class') ?? '';
      const icon =
        iconFromClass(classes) ||
        iconFromValue(attr(node, 'data-icon')) ||
        iconFromValue(attr(node, 'data-lucide')) ||
        (tagOf(node) === 'USE' ? iconFromValue(attr(node, 'href') ?? attr(node, 'xlink:href')) : '') ||
        // Icon fonts written as ligatures carry the icon's name as their text.
        (/\bmaterial-(icons|symbols)/.test(classes) ? iconFromValue(node.textContent) : '');
      if (icon) return icon;
    }
    return '';
  };

  const describedBy = (el: Element): string => {
    const direct = collapse(attr(el, 'aria-description'));
    if (direct) return direct;
    const id = collapse(attr(el, 'aria-describedby')).split(' ')[0];
    const root = el.getRootNode() as Document | ShadowRoot;
    const node = id && typeof root.getElementById === 'function' ? root.getElementById(id) : null;
    return node ? ctx.textOf(node) : '';
  };

  const rowOf = (el: Element): Element | null => {
    for (let node = el.parentElement, depth = 0; node && depth < ROW_DEPTH; node = node.parentElement, depth += 1) {
      if (ROW_TAGS.has(tagOf(node)) || ROW_ROLES.has(firstRole(node))) return node;
      if (landmarkOf(node)) return null;
    }
    return null;
  };

  /**
   * What a row or card is called: its heading, else its first text that is not inside a control or
   * a field. Text typed into anything is never part of it.
   */
  const rowName = (row: Element): string => {
    const heading = row.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]');
    if (heading && ctx.isVisible(heading) && !ctx.isSensitive(heading)) {
      const text = ctx.textOf(heading);
      if (text) return text;
    }
    const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(), seen = 0; node && seen < 60; node = walker.nextNode(), seen += 1) {
      const text = collapse(node.textContent);
      const parent = node.parentElement;
      if (!text || !parent || !ctx.isVisible(parent) || ctx.isSensitive(parent)) continue;
      let inControl = false;
      for (let up: Element | null = parent; up && up !== row; up = up.parentElement) {
        if (ctx.interactiveRoles.has(ctx.roleOf(up)) || ctx.isTextEntry(up) || tagOf(up) === 'TEXTAREA') inControl = true;
      }
      if (!inControl) return clip(text, CONTEXT_MAX);
    }
    return '';
  };

  /** A `<dialog>` opened with `showModal()`. */
  const shownModal = (el: Element): boolean => {
    try {
      return tagOf(el) === 'DIALOG' && el.matches(':modal');
    } catch {
      // A browser without the selector: `aria-modal` is what is left to go by.
      return false;
    }
  };

  const stateOf = (el: Element, role: string): string => {
    let state = `${tagOf(el) === 'INPUT' && (attr(el, 'type') ?? '').toLowerCase() === 'password' ? ' type=password' : ''}${ctx.valueOf(el, role)}`;
    if (role === 'link') {
      const href = shortHref(attr(el, 'href'), el.ownerDocument.location.href);
      if (href) state += ` href=${JSON.stringify(href)}`;
    }
    const expanded = attr(el, 'aria-expanded');
    if (expanded === 'true') state += ' expanded';
    else if (expanded === 'false') state += ' collapsed';
    if (attr(el, 'aria-selected') === 'true' || (tagOf(el) === 'OPTION' && (el as HTMLOptionElement).selected)) state += ' selected';
    if ((el as HTMLInputElement).required === true || attr(el, 'aria-required') === 'true') state += ' required';
    if (ctx.isDisabled(el)) state += ' disabled';
    return state;
  };

  /** `seen`: the name the ref is checked against later, when it is not the name printed. */
  const control = (el: Element, role: string, name: string, state: string, env: Env, seen = name): OutlineItem => ({
    kind: 'control',
    ref: ctx.refFor(el, seen, false),
    role,
    name,
    state,
    ...place(env, elementOnScreen(el, env)),
    ...(role === 'link' ? { link: true } : {}),
    ...(ctx.isSensitive(el) ? { sensitive: true as const } : {}),
    own: () => ownHint({ icon: iconOf(el), description: describedBy(el), idents: [attr(el, 'data-testid'), attr(el, 'id'), attr(el, 'name')] }),
    context: () => {
      const row = rowOf(el);
      return row ? contextHint(rowName(row)) : '';
    },
  });

  /** Reads one element: its own line, or what is inside it. */
  const visit = (el: Element, env: Env): void => {
    if (ctx.skipTags.has(el.tagName) || ctx.skipTags.has(tagOf(el)) || !ctx.isVisible(el)) return;
    const tag = tagOf(el);
    if (BLOCK_TAGS.has(tag)) block += 1;
    if (tag === 'IFRAME' || tag === 'FRAME') {
      let inner: Document | null;
      try {
        inner = (el as HTMLIFrameElement).contentDocument;
      } catch {
        inner = null;
      }
      // Cross-origin frames are unreadable and omitted; same-origin ones only when the grant covers them.
      if (!inner?.body || !ctx.origins.includes(ctx.pageOrigin(inner))) return;
      const shown = elementOnScreen(el, env);
      items.push({ kind: 'frame', role: 'frame', name: clip(ctx.nameOf(el) || collapse(attr(el, 'title')), TEXT_LINE_MAX), state: '', ...place(env, shown) });
      walk(inner.body, { ...env, depth: env.depth + 1, frameOnScreen: shown });
      return;
    }
    const role = ctx.roleOf(el);
    if (ctx.isTextEntry(el) && ctx.isSensitive(el)) {
      // A secret editable is one redacted line whatever its role or size; its text is never walked.
      if (ctx.hasArea(el)) items.push(control(el, ctx.interactiveRoles.has(role) ? role : 'textbox', clip(ctx.nameOf(el), TEXT_LINE_MAX), ` value=[redacted]${ctx.isDisabled(el) ? ' disabled' : ''}`, env));
      return;
    }
    // An element with a secret editable inside it is walked, not summed up in one line, so the
    // field gets its own redacted line.
    const summed = !ctx.holdsSecret(el);
    if (summed && role === 'heading') {
      const level = /^H[1-6]$/.test(tag) ? Number(tag.slice(1)) : Number(attr(el, 'aria-level')) || undefined;
      items.push({ kind: 'heading', role, name: clip(ctx.nameOf(el), TEXT_LINE_MAX), state: level ? ` level=${level}` : '', ...(level ? { level } : {}), ...place(env, elementOnScreen(el, env)) });
      return;
    }
    if (role === 'img') {
      const alt = ctx.nameOf(el);
      if (alt && options.text) items.push({ kind: 'img', role, name: clip(alt, TEXT_LINE_MAX), state: '', ...place(env, elementOnScreen(el, env)) });
      return;
    }
    if (summed && ctx.interactiveRoles.has(role) && ctx.hasArea(el)) {
      // A list of options built from elements is read through, so each option can be picked;
      // a native `<select>` stays one line with its value.
      // Such a list is printed with its label alone, its options being lines of their own, but
      // its ref is still checked against its whole name, like the ref of any other control.
      const opened = role === 'listbox' && tag !== 'SELECT';
      const whole = clip(ctx.nameOf(el), TEXT_LINE_MAX);
      items.push(control(el, role, opened ? clip(labelOf(el), TEXT_LINE_MAX) : whole, stateOf(el, role), env, whole));
      if (opened) walk(el, { ...env, depth: env.depth + 1 });
      return;
    }
    const landmark = landmarkOf(el);
    let inside = env;
    if (landmark) {
      const name = clip(labelOf(el), TEXT_LINE_MAX);
      const ref = ctx.refFor(el, name, true);
      const modal = landmark === 'dialog' && (attr(el, 'aria-modal') === 'true' || shownModal(el));
      items.push({ kind: 'landmark', ref, role: landmark, name, state: modal ? ' modal' : '', ...place({ ...env, inDialog: env.inDialog || landmark === 'dialog' }, elementOnScreen(el, env)) });
      inside = {
        ...env,
        depth: env.depth + 1,
        parents: [...env.parents, ref],
        inDialog: env.inDialog || landmark === 'dialog',
        inMain: env.inMain || landmark === 'main',
        boilerplate: env.boilerplate || BOILERPLATE.has(landmark),
      };
    }
    if (tag === 'ARTICLE' || firstRole(el) === 'article') inside = { ...inside, article: inside.article || (articles += 1) };
    walk(el, inside);
    const shadow = (el as HTMLElement).shadowRoot;
    if (shadow) walk(shadow as unknown as Element, inside);
    if (BLOCK_TAGS.has(tag)) block += 1;
  };

  const walk = (node: Element, env: Env): void => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === Node.TEXT_NODE) {
        if (!options.text) continue;
        const text = collapse(child.textContent);
        // A shadow root has no element of its own to measure: its host stands in.
        const parent = node.nodeType === Node.ELEMENT_NODE ? node : ((node as unknown as ShadowRoot).host ?? null);
        if (text && parent) items.push({ kind: 'text', role: 'text', name: clip(text, TEXT_LINE_MAX), state: '', ...place(env, textOnScreen(child, parent, env)) });
        continue;
      }
      if (child.nodeType === Node.ELEMENT_NODE) visit(child as Element, env);
    }
  };

  /** Where a scoped walk starts: the landmarks around the scope that already have a ref, and what they say about it. */
  const startOf = (root: Element): Env => {
    const env: Env = { depth: 0, parents: [], inDialog: false, inMain: false, boilerplate: false, article: 0, frameOnScreen: true };
    if (!options.scoped) return env;
    const parents: string[] = [];
    for (let node = root.parentElement; node; node = node.parentElement) {
      const landmark = landmarkOf(node);
      if (landmark === 'dialog') env.inDialog = true;
      if (landmark === 'main') env.inMain = true;
      if (BOILERPLATE.has(landmark)) env.boilerplate = true;
      const ref = landmark ? ctx.knownRef(node) : undefined;
      if (ref) parents.unshift(ref);
    }
    return { ...env, parents };
  };

  const start = startOf(options.root);
  if (options.scoped) visit(options.root, start);
  else walk(options.root, start);
  return items;
}
