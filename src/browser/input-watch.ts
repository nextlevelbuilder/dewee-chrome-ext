/**
 * The person-input watcher of an agent tab. It reports one fact to the service worker, "the person
 * used this tab" (`browser.userInput`, no payload), and reads nothing from the page.
 *
 * It runs in the top frame and in every child frame whose own origin the grant covers, so typing in
 * an embedded frame of a granted site is seen where it happens. A frame it may not run in (another
 * site's payment or sign-in frame, a sandboxed frame) is covered from outside: focus moving into a
 * child frame of a watched document counts as the person using the tab.
 */

type Holder = Record<string, unknown>;

/** When the page script last sent the agent's own input, kept on the top frame's global (isolated world only). */
const AGENT_INPUT_KEY = '__deweeBrowserAgentInput';

/** Called by the page script right before it acts, so focus it moves itself is not taken for the person's. */
export function markAgentInput(): void {
  (globalThis as unknown as Holder)[AGENT_INPUT_KEY] = Date.now();
}

/**
 * Installs the watcher in the current document, once. Returns false in a child frame the grant does
 * not cover, where nothing is installed.
 *
 * Also injected with `executeScript({ func })`, which serializes this function's source: it must
 * use its arguments only and nothing from this module's scope. `byPerson` tells the person's input
 * from a script's (tests replace it; Chrome's own answer is `isTrusted`).
 */
export function watchInput(origins: string[], byPerson: (event: Event) => boolean = (event) => event.isTrusted): boolean {
  const WATCH_KEY = '__deweeBrowserWatch';
  const AGENT_KEY = '__deweeBrowserAgentInput';
  /** Where the in-page indicator keeps its host (`OVERLAY_SLOT` in indicator/overlay-view.ts). */
  const OVERLAY_KEY = '__deweeOverlay';
  /** Focus the agent's own step moved (a field in a same-site frame) settles within this time. */
  const AGENT_FOCUS_MS = 600;
  const FRAME_POLL_MS = 250;
  const holder = globalThis as unknown as Record<string, unknown>;
  // `self.origin` is the origin the document really has: inherited for `about:blank` and `srcdoc`,
  // "null" for a sandboxed frame.
  if (window !== window.top && !origins.includes(self.origin)) return false;
  if (holder[WATCH_KEY]) return true;
  holder[WATCH_KEY] = true;
  let last = 0;
  const notify = () => {
    last = Date.now();
    void chrome.runtime.sendMessage({ type: 'browser.userInput' }).catch(() => undefined);
  };
  // Clicks and key presses made by the person (trusted events only; the page script's own events
  // are synthetic) stop the agent's current command in this tab. A burst of them is one notice.
  const onInput = (event: Event) => {
    if (!byPerson(event) || Date.now() - last < 500) return;
    // Pause and Stop on the extension's own indicator are the person's choice, not a takeover
    // (its host is compared by identity, which a page cannot imitate).
    const indicator = (holder[OVERLAY_KEY] as { host?: Element } | undefined)?.host;
    if (indicator && event.target === indicator) return;
    notify();
  };
  // The child frame of this document that holds focus, if one does. A document that lost focus to
  // another tab or window has none. Only which element is focused is looked at, never its content.
  const focusedFrame = (): Element | null => {
    if (!document.hasFocus()) return null;
    let active = document.activeElement;
    for (;;) {
      // A frame may sit in a shadow root, open or closed.
      const root: ShadowRoot | null = active instanceof HTMLElement ? (chrome.dom?.openOrClosedShadowRoot(active) ?? active.shadowRoot) : null;
      if (!root?.activeElement) break;
      active = root.activeElement;
    }
    return active && ['IFRAME', 'FRAME', 'OBJECT', 'EMBED'].includes(active.tagName.toUpperCase()) ? active : null;
  };
  // When the page script last acted. It runs in the top frame only and marks that frame's global,
  // while it also reaches into frames nested in frames: a watcher in a child frame finds the mark
  // on the windows around it. The climb ends at the first window this one cannot read, because the
  // page script cannot reach through a frame of another origin either.
  const agentInputAt = (): number => {
    let latest = Number(holder[AGENT_KEY] ?? 0);
    try {
      for (let w: Window = window; w !== w.parent; ) {
        w = w.parent;
        latest = Math.max(latest, Number((w as unknown as Record<string, unknown>)[AGENT_KEY] ?? 0));
      }
    } catch {
      // A window of another origin refuses the read.
    }
    return latest;
  };
  // Focus that was in a frame before the watcher came is not news.
  let lastFrame = focusedFrame();
  // Focus is now in a child frame it was not in before: the person is using a part of the tab this
  // watcher may not run in (another site's payment or sign-in frame). That includes coming back to
  // a tab whose focus sits in a frame, where their keys could not be seen.
  const frameCheck = () => {
    const frame = focusedFrame();
    if (frame === lastFrame) return;
    lastFrame = frame;
    if (!frame) return;
    // The page script only ever focuses into a frame whose document it can reach (a same-site one).
    // Focus in any other frame is the person's, however recently the agent acted.
    const reachable = !!(frame as Partial<HTMLIFrameElement>).contentDocument;
    if (reachable && Date.now() - agentInputAt() < AGENT_FOCUS_MS) return;
    notify();
  };
  window.addEventListener('pointerdown', onInput, true);
  window.addEventListener('keydown', onInput, true);
  // Focus leaving this window for one of its frames is seen at once.
  window.addEventListener('blur', frameCheck, true);
  // Chrome sends this document no event when focus goes from one of its frames to another, or
  // arrives from another window straight into a frame.
  setInterval(frameCheck, FRAME_POLL_MS);
  return true;
}
