/**
 * Building blocks of the in-page Ask Dewee UI. Every piece lives in a closed shadow root, is built
 * with DOM calls (no markup from the page, an action or a model) and acts only on a press the
 * person made.
 */
import { closedHost } from './dom-utils';

export type Rect = { top: number; bottom: number; left: number; right: number };
export type ByPerson = (event: Event) => boolean;
export const trusted: ByPerson = (event) => event.isTrusted;

export const GAP = 8;
const SVG = 'http://www.w3.org/2000/svg';

/** Colours and type shared by every piece; dark follows the system setting. */
export const BASE_CSS = `
:host { all: initial; }
.ui {
  --bg: #ffffff; --fg: #1b1840; --muted: #6a6788; --line: rgb(27 24 64 / 0.14); --soft: rgb(27 24 64 / 0.06);
  --accent: #5b47e0; --on-accent: #ffffff; --danger: #c62f3b; --warning: #a86400; --success: #1f7a45;
  position: fixed; z-index: 2147483647; box-sizing: border-box; color: var(--fg);
  font: 400 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; letter-spacing: 0; text-align: left;
}
@media (prefers-color-scheme: dark) {
  .ui { --bg: #1b1840; --fg: #f4f2ff; --muted: #b3aed6; --line: rgb(255 255 255 / 0.16); --soft: rgb(255 255 255 / 0.08);
    --accent: #8f7cff; --on-accent: #14122e; --danger: #ff8a93; --warning: #ffc266; --success: #7fe0a6; }
}
.card { background: var(--bg); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 10px 30px rgb(15 12 40 / 0.28); }
button, input, select { font: inherit; color: inherit; letter-spacing: 0; }
button { cursor: pointer; border: 1px solid var(--line); border-radius: 6px; background: transparent; padding: 4px 9px; }
button:hover { background: var(--soft); }
button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
button.icon { padding: 3px 5px; border-color: transparent; display: inline-flex; align-items: center; }
button[disabled] { opacity: 0.5; cursor: default; }
svg { width: 14px; height: 14px; flex: none; }
[hidden] { display: none !important; }
.muted { color: var(--muted); }
.row { display: flex; align-items: center; gap: 6px; }
`;

export const ICONS = {
  close: 'M6 6l12 12M18 6 6 18',
  chevron: 'm6 9 6 6 6-6',
  up: 'm6 15 6-6 6 6',
  target: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 1v4M12 19v4M1 12h4M19 12h4',
  image: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM3 16l5-5 4 4 3-3 6 6M9 9h.01',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3.9a7 7 0 0 0-2-1.2L14.2 3h-4l-.4 2.6a7 7 0 0 0-2 1.2l-2.3-.9-2 3.4 2 1.5a7 7 0 0 0 0 2.4l-2 1.5 2 3.4 2.3-.9a7 7 0 0 0 2 1.2l.4 2.6h4l.4-2.6a7 7 0 0 0 2-1.2l2.3.9 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z',
  hourglass: 'M6 3h12M6 21h12M7 3c0 5 5 5 5 9s-5 4-5 9M17 3c0 5-5 5-5 9s5 4 5 9',
} as const;

/** One element with a class and text. Text always goes in as a text node. */
export function h<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

/** A 24×24 stroke icon from path data of this extension's own fixed sets. */
export function icon(doc: Document, path: string): SVGSVGElement {
  const svg = doc.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const shape = doc.createElementNS(SVG, 'path');
  shape.setAttribute('d', path);
  svg.appendChild(shape);
  return svg;
}

export function button(doc: Document, label: string, className = '', iconPath?: string): HTMLButtonElement {
  const el = h(doc, 'button', className);
  el.type = 'button';
  if (iconPath) {
    el.appendChild(icon(doc, iconPath));
    el.setAttribute('aria-label', label);
    el.title = label;
    if (!className.includes('icon')) el.appendChild(doc.createTextNode(` ${label}`));
  } else el.textContent = label;
  return el;
}

/** Runs `handler` for a click the person made; a click made by page script does nothing. */
export function onPress(el: Element, byPerson: ByPerson, handler: (event: MouseEvent) => void): void {
  el.addEventListener('click', (event) => {
    if (byPerson(event)) handler(event as MouseEvent);
  });
}

export const viewOf = (doc: Document): { width: number; height: number } => ({ width: doc.defaultView?.innerWidth ?? 1024, height: doc.defaultView?.innerHeight ?? 768 });

/** Top-left for a box of this size near a point, kept inside the viewport. */
export function clampBox(at: { top: number; left: number }, size: { width: number; height: number }, view: { width: number; height: number }): { top: number; left: number } {
  const clamp = (value: number, max: number) => Math.round(Math.min(Math.max(GAP, value), Math.max(GAP, max)));
  return { top: clamp(at.top, view.height - size.height - GAP), left: clamp(at.left, view.width - size.width - GAP) };
}

/** A mounted, empty piece: its host is on the page, its content goes in `box`. */
export function mountUi(doc: Document, tag: string, css: string, className = 'ui'): { host: HTMLElement; root: ShadowRoot; box: HTMLDivElement } {
  const { host, root } = closedHost(doc, tag, BASE_CSS + css);
  const box = h(doc, 'div', className);
  root.appendChild(box);
  // Keys typed into this UI are not the page's shortcuts.
  for (const type of ['keydown', 'keyup', 'keypress']) box.addEventListener(type, (event) => event.stopPropagation());
  doc.documentElement.appendChild(host);
  return { host, root, box };
}

/** Places `box` (already in the page, so it has a size) near `at` and inside the viewport. */
export function placeBox(doc: Document, box: HTMLElement, at: { top: number; left: number }): void {
  const size = box.getBoundingClientRect();
  const place = clampBox(at, { width: size.width, height: size.height }, viewOf(doc));
  box.style.top = `${place.top}px`;
  box.style.left = `${place.left}px`;
}
