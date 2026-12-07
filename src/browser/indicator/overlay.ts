/**
 * The in-page indicator of a tab an agent controls: a thin frame around the viewport, a compact
 * status ("Dewee · AI is controlling this tab", the agent, Active / Paused / You took over, the
 * current action), Pause and Stop, and in Watch mode an illustrative agent pointer.
 *
 * It is a bundled file (`overlay-runtime.js`) loaded on demand into the top frame's isolated world
 * of a controlled tab, and it is a hint for the person, not a security boundary:
 * - Everything is drawn in a closed shadow root; the page can remove the host (it is put back) but
 *   cannot read or change what it shows or reach the buttons.
 * - It takes no pointer events except on its two buttons, never takes focus, and is `position:
 *   fixed`, so the page's layout, clicks, selection and typing are untouched. The status moves to
 *   the other edge instead of covering a field that gets focus or a target the agent points at.
 * - It reads nothing from the page beyond the box of the element in focus, and sends only Pause,
 *   Stop and "is this tab still controlled?". A trusted click is required, and both actions can
 *   only reduce what an agent may do; Resume lives in the side panel.
 * - It removes itself when the worker says the tab is no longer controlled or the extension is gone.
 */
import { OVERLAY_HOST_ID, OVERLAY_SLOT, PAGE_CHECK, PAGE_PAUSE, PAGE_STOP, type Box, type OverlayInspection, type OverlayRequest, type OverlayView } from './overlay-view';

const FAREWELL_MS = 1800;
/** A screenshot that never reported back (the worker stopped) does not leave the indicator hidden. */
const CONCEAL_MAX_MS = 5000;
const CHECK_EVERY_MS = 20_000;
const CURSOR_LINGER_MS = 700;
const DOCK_MARGIN = 8;

const STYLE = `
.root { --accent: #6d28d9; --bg: #ffffff; --fg: #1f1535; --muted: #57526b; --line: rgba(31, 21, 53, .16); --warn: #92400e; --on-accent: #ffffff;
  font: 500 12px/1.35 system-ui, -apple-system, 'Segoe UI', sans-serif; }
.root.t-dark { --accent: #a78bfa; --bg: #1c1730; --fg: #f5f3ff; --muted: #c9c4de; --line: rgba(245, 243, 255, .22); --warn: #fcd34d; --on-accent: #1c1730; }
@media (prefers-color-scheme: dark) {
  .root.t-system { --accent: #a78bfa; --bg: #1c1730; --fg: #f5f3ff; --muted: #c9c4de; --line: rgba(245, 243, 255, .22); --warn: #fcd34d; --on-accent: #1c1730; }
}
.frame { position: fixed; inset: 0; box-sizing: border-box; border: 2px solid var(--accent); border-radius: 4px; }
.root.watch .frame { border-width: 3px; box-shadow: inset 0 0 12px 1px color-mix(in srgb, var(--accent) 35%, transparent); }
.root.watch.busy .frame { animation: dewee-breathe 1.8s ease-in-out infinite; }
.root.paused .frame, .root.takeover .frame { border-style: dashed; border-color: var(--warn); box-shadow: none; animation: none; }
.root.bye .frame { border-style: solid; border-color: var(--muted); box-shadow: none; animation: none; opacity: .6; }
@keyframes dewee-breathe { 0%, 100% { opacity: .55 } 50% { opacity: 1 } }
.bar { position: fixed; top: 8px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 8px;
  box-sizing: border-box; max-width: calc(100vw - 24px); padding: 5px 6px 5px 10px; color: var(--fg); background: var(--bg);
  border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 2px 10px rgba(0, 0, 0, .22); }
.root.bottom .bar { top: auto; bottom: 8px; }
.dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); }
.root.paused .dot, .root.takeover .dot { background: var(--warn); border-radius: 2px; }
.root.bye .dot { background: var(--muted); }
.text { min-width: 0; display: flex; flex-direction: column; }
.title, .meta, .hint { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.title { font-weight: 650; }
.meta, .hint { font-size: 11px; color: var(--muted); }
.status { font-weight: 650; color: var(--accent); }
.root.paused .status, .root.takeover .status { color: var(--warn); }
button { all: unset; flex: none; box-sizing: border-box; min-height: 24px; padding: 3px 10px; border-radius: 999px; cursor: pointer;
  pointer-events: auto; font: inherit; font-weight: 650; text-align: center; }
.pause { color: var(--accent); border: 1px solid var(--accent); }
.stop { color: var(--on-accent); background: var(--accent); border: 1px solid var(--accent); }
button:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px; }
[hidden] { display: none !important; }
.cursor { position: fixed; left: 0; top: 0; display: flex; align-items: flex-start; opacity: 0; will-change: transform;
  transition: transform .35s cubic-bezier(.2, .8, .2, 1), opacity .2s linear; filter: drop-shadow(0 1px 2px rgba(0, 0, 0, .35)); }
.cursor.on { opacity: 1; }
.cursor svg { flex: none; width: 18px; height: 18px; }
.tag { margin: 12px 0 0 -2px; padding: 0 5px; border-radius: 6px; font-size: 10px; font-weight: 700; line-height: 14px;
  color: var(--on-accent); background: var(--accent); }
@media (prefers-reduced-motion: reduce) {
  .frame { animation: none !important; }
  .cursor { transition: opacity .01s linear; }
}
@media (forced-colors: active) { .frame { border-color: Highlight; } .bar { border-color: CanvasText; } }
`;

interface Mounted {
  host: HTMLElement;
  root: HTMLElement;
  bar: HTMLElement;
  title: HTMLElement;
  meta: HTMLElement;
  agent: HTMLElement;
  status: HTMLElement;
  action: HTMLElement;
  hint: HTMLElement;
  pause: HTMLButtonElement;
  stop: HTMLButtonElement;
  cursor: HTMLElement;
  tag: HTMLElement;
  observer: MutationObserver;
  view: OverlayView | null;
  dock: 'top' | 'bottom';
  point: { shown: boolean; x: number; y: number };
  concealed: boolean;
  timers: { bye?: ReturnType<typeof setTimeout>; cursor?: ReturnType<typeof setTimeout>; conceal?: ReturnType<typeof setTimeout>; check?: ReturnType<typeof setTimeout> };
  dispose(): void;
}

const scope = globalThis as unknown as Record<string, Mounted | undefined>;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent: Node): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  parent.appendChild(node);
  return node;
}

/** Tells the worker; a worker that is gone or does not answer is not an error here. */
function send(type: string): Promise<unknown> {
  try {
    return Promise.resolve(chrome.runtime.sendMessage({ type })).catch(() => undefined);
  } catch {
    return Promise.resolve(undefined);
  }
}

function extensionGone(): boolean {
  try {
    return !chrome.runtime?.id;
  } catch {
    return true;
  }
}

function unmount(): void {
  const mounted = scope[OVERLAY_SLOT];
  if (!mounted) return;
  scope[OVERLAY_SLOT] = undefined;
  mounted.dispose();
}

function mount(byPerson: ByPerson): Mounted {
  const host = document.createElement('div');
  host.id = OVERLAY_HOST_ID;
  // Above the page, never in the way of it: only the two buttons take pointer events.
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'closed' });
  el('style', '', shadow).textContent = STYLE;
  const root = el('div', 'root', shadow);
  el('div', 'frame', root).setAttribute('aria-hidden', 'true');
  const bar = el('div', 'bar', root);
  el('span', 'dot', bar).setAttribute('aria-hidden', 'true');
  const text = el('div', 'text', bar);
  // Announced when the state changes; the action changes with every step and stays quiet.
  text.setAttribute('role', 'status');
  const title = el('div', 'title', text);
  const meta = el('div', 'meta', text);
  const agent = el('span', 'agent', meta);
  meta.appendChild(document.createTextNode(' · '));
  const status = el('span', 'status', meta);
  const action = el('span', 'action', meta);
  action.setAttribute('aria-live', 'off');
  const hint = el('div', 'hint', text);
  const pause = el('button', 'pause', bar);
  const stop = el('button', 'stop', bar);
  for (const [button, type] of [[pause, PAGE_PAUSE], [stop, PAGE_STOP]] as const) {
    button.type = 'button';
    button.addEventListener('click', (event) => {
      // Only the person's own click counts, never one the page dispatches.
      if (byPerson(event)) void send(type);
    });
  }
  const cursor = el('div', 'cursor', root);
  cursor.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 18 18');
  const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  arrow.setAttribute('d', 'M2 1.5 15.5 8 9.6 9.9 7.4 16z');
  arrow.setAttribute('fill', 'var(--accent)');
  arrow.setAttribute('stroke', 'var(--bg)');
  arrow.setAttribute('stroke-width', '1.4');
  arrow.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(arrow);
  cursor.appendChild(svg);
  const tag = el('span', 'tag', cursor);

  // A page that removes the indicator gets it back.
  const observer = new MutationObserver(() => {
    if (!host.isConnected && scope[OVERLAY_SLOT]?.host === host) document.documentElement.appendChild(host);
  });
  observer.observe(document.documentElement, { childList: true });

  const onFocus = (event: Event) => {
    if (event.target instanceof Element && event.target !== host) avoid(event.target.getBoundingClientRect());
  };
  const onShown = () => {
    if (document.visibilityState === 'visible') void check();
  };
  window.addEventListener('focusin', onFocus, true);
  document.addEventListener('visibilitychange', onShown);
  window.addEventListener('pageshow', onShown);

  const mounted: Mounted = {
    host, root, bar, title, meta, agent, status, action, hint, pause, stop, cursor, tag, observer,
    view: null,
    dock: 'top',
    point: { shown: false, x: 0, y: 0 },
    concealed: false,
    timers: {},
    dispose() {
      observer.disconnect();
      window.removeEventListener('focusin', onFocus, true);
      document.removeEventListener('visibilitychange', onShown);
      window.removeEventListener('pageshow', onShown);
      for (const timer of Object.values(mounted.timers)) clearTimeout(timer);
      host.remove();
    },
  };
  scope[OVERLAY_SLOT] = mounted;
  document.documentElement.appendChild(host);
  scheduleCheck(mounted);
  return mounted;
}

/** Asks the worker whether the tab is still controlled, so nothing stays on screen after a restart or reload. */
async function check(): Promise<void> {
  const mounted = scope[OVERLAY_SLOT];
  if (!mounted) return;
  if (extensionGone()) return unmount();
  const answer = (await send(PAGE_CHECK)) as { controlled?: unknown } | undefined;
  if (scope[OVERLAY_SLOT] !== mounted) return;
  if (extensionGone() || answer?.controlled === false) unmount();
}

function scheduleCheck(mounted: Mounted): void {
  mounted.timers.check = setTimeout(() => {
    if (scope[OVERLAY_SLOT] !== mounted) return;
    scheduleCheck(mounted);
    if (document.visibilityState === 'visible') void check();
  }, CHECK_EVERY_MS);
}

/** Moves the status to the other edge when it would sit on `box` (a target, or the field in focus). */
function avoid(box: Box): void {
  const mounted = scope[OVERLAY_SLOT];
  if (!mounted || box.width <= 0 || box.height <= 0) return;
  const bar = mounted.bar.getBoundingClientRect();
  const apart = box.x > bar.right + DOCK_MARGIN || box.x + box.width < bar.left - DOCK_MARGIN || box.y > bar.bottom + DOCK_MARGIN || box.y + box.height < bar.top - DOCK_MARGIN;
  if (apart) return;
  mounted.dock = mounted.dock === 'top' ? 'bottom' : 'top';
  mounted.root.classList.toggle('bottom', mounted.dock === 'bottom');
}

function hideCursor(mounted: Mounted): void {
  clearTimeout(mounted.timers.cursor);
  mounted.point.shown = false;
  mounted.cursor.classList.remove('on');
}

function render(mounted: Mounted, view: OverlayView): void {
  clearTimeout(mounted.timers.bye);
  mounted.view = view;
  mounted.root.className = ['root', `t-${view.theme}`, view.mode, view.state, view.action ? 'busy' : '', mounted.dock === 'bottom' ? 'bottom' : ''].filter(Boolean).join(' ');
  const set = (node: HTMLElement, value: string) => {
    if (node.textContent !== value) node.textContent = value;
  };
  set(mounted.title, view.title);
  mounted.meta.hidden = false;
  set(mounted.agent, view.agent);
  set(mounted.status, view.status);
  set(mounted.action, view.action ? ` · ${view.action}` : '');
  set(mounted.hint, view.hint ?? '');
  mounted.hint.hidden = !view.hint;
  set(mounted.pause, view.pause ?? '');
  mounted.pause.hidden = !view.pause;
  set(mounted.stop, view.stop);
  mounted.stop.hidden = false;
  set(mounted.tag, view.cursorLabel);
  if (!view.cursor) hideCursor(mounted);
  if (!mounted.host.isConnected) document.documentElement.appendChild(mounted.host);
}

/** The agent let go: say so for a moment, then leave nothing behind. */
function farewell(mounted: Mounted, text: string): void {
  clearTimeout(mounted.timers.bye);
  mounted.view = null;
  hideCursor(mounted);
  mounted.root.className = ['root', mounted.root.classList.contains('t-dark') ? 't-dark' : mounted.root.classList.contains('t-light') ? 't-light' : 't-system', 'bye', mounted.dock === 'bottom' ? 'bottom' : ''].filter(Boolean).join(' ');
  mounted.title.textContent = text;
  for (const node of [mounted.meta, mounted.hint, mounted.pause, mounted.stop]) node.hidden = true;
  mounted.timers.bye = setTimeout(() => {
    if (scope[OVERLAY_SLOT] === mounted) unmount();
  }, FAREWELL_MS);
}

function pointAt(mounted: Mounted, box: Box, ms: number, cursor: boolean): void {
  avoid(box);
  if (!cursor) return hideCursor(mounted);
  if (!mounted.view?.cursor) return;
  clearTimeout(mounted.timers.cursor);
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  mounted.point = { shown: true, x, y };
  mounted.cursor.style.transform = `translate(${x}px, ${y}px)`;
  mounted.cursor.classList.add('on');
  mounted.timers.cursor = setTimeout(() => hideCursor(mounted), Math.max(0, ms) + CURSOR_LINGER_MS);
}

/** Resolves once the change is on screen, or shortly after in a tab that draws no frames (a background tab). */
function painted(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 80);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve();
      }),
    );
  });
}

function conceal(mounted: Mounted, on: boolean): Promise<void> {
  clearTimeout(mounted.timers.conceal);
  mounted.concealed = on;
  mounted.host.style.display = on ? 'none' : '';
  if (on) mounted.timers.conceal = setTimeout(() => void conceal(mounted, false), CONCEAL_MAX_MS);
  return painted();
}

function inspect(): OverlayInspection {
  const mounted = scope[OVERLAY_SLOT];
  if (!mounted) return { mounted: false, concealed: false, state: null, mode: null, theme: null, text: '', action: '', buttons: [], dock: 'top', cursor: { shown: false, x: 0, y: 0 } };
  const shown = (node: HTMLElement) => (node.hidden ? '' : (node.textContent ?? ''));
  return {
    mounted: mounted.host.isConnected,
    concealed: mounted.concealed,
    state: mounted.view?.state ?? null,
    mode: mounted.view?.mode ?? null,
    theme: mounted.view?.theme ?? null,
    text: [mounted.title.textContent ?? '', shown(mounted.meta) && `${mounted.agent.textContent ?? ''} · ${mounted.status.textContent ?? ''}`, shown(mounted.hint)].filter(Boolean).join(' | '),
    action: (mounted.action.textContent ?? '').replace(/^ · /, ''),
    buttons: [mounted.pause, mounted.stop].map(shown).filter(Boolean),
    dock: mounted.dock,
    cursor: { ...mounted.point },
  };
}

/** Whether the person made the event themselves; a page's own `dispatchEvent` never does. */
type ByPerson = (event: Event) => boolean;

export function overlayRun(request: OverlayRequest, byPerson: ByPerson = (event) => event.isTrusted): OverlayInspection | Promise<void> | undefined {
  const mounted = scope[OVERLAY_SLOT];
  switch (request.op) {
    case 'sync':
      if (request.view) render(mounted ?? mount(byPerson), request.view);
      else if (mounted && request.farewell) farewell(mounted, request.farewell);
      else unmount();
      return undefined;
    case 'point':
      if (mounted) pointAt(mounted, request.box, request.ms, request.cursor !== false);
      return undefined;
    case 'conceal':
      return mounted ? conceal(mounted, request.on) : undefined;
    case 'inspect':
      return inspect();
  }
}
