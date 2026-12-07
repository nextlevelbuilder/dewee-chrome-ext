/**
 * What the service worker tells the in-page indicator to show, and the few names both sides share.
 * Plain data only: the worker builds a view (state, copy, the current action) and the page script
 * (`overlay.ts`) draws it. Nothing here is read from the page, and nothing the page script answers
 * holds page content.
 */

/** The indicator's host element in the page. Its content sits in a closed shadow root. */
export const OVERLAY_HOST_ID = 'dewee-agent-presence';
/** Where the page script keeps its state, on the isolated world's global object (invisible to the page). */
export const OVERLAY_SLOT = '__deweeOverlay';

/** How much the person sees: `minimal` is the frame and the status; `watch` also names the target, holds the highlight longer and shows the agent pointer. */
export const INDICATOR_MODES = ['minimal', 'watch'] as const;
export type IndicatorMode = (typeof INDICATOR_MODES)[number];

/** How long the target stays highlighted before a click or typing in Watch mode, in milliseconds. */
export const HIGHLIGHT_MS_MIN = 300;
export const HIGHLIGHT_MS_MAX = 1500;
export const HIGHLIGHT_MS_DEFAULT = 600;
export const HIGHLIGHT_MS_CHOICES = [400, 600, 800, 1200] as const;

/** `takeover`: the person used the tab, so the extension paused the agent by itself. */
export type IndicatorState = 'active' | 'paused' | 'takeover';

/** A rectangle in CSS pixels of the top page's viewport. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OverlayView {
  state: IndicatorState;
  mode: IndicatorMode;
  theme: 'system' | 'light' | 'dark';
  /** "Dewee · AI is controlling this tab". */
  title: string;
  /** The agent's name, as the person named it in Dewee. */
  agent: string;
  /** "Active", "Paused", "You took over". */
  status: string;
  /** What to do next while paused. */
  hint?: string;
  /** What the agent is doing now ("Clicking “Send”"); never typed text or page content. */
  action?: string;
  /** The Pause button's label; left out when there is nothing to pause. */
  pause?: string;
  stop: string;
  /** Show the agent pointer when a target is pointed at. */
  cursor: boolean;
  /** The pointer's tag, which tells it apart from the person's own pointer. */
  cursorLabel: string;
}

export type OverlayRequest =
  /** Draws the view; null removes the indicator, after showing `farewell` for a moment when given. */
  | { op: 'sync'; view: OverlayView | null; farewell?: string }
  /**
   * Moves the status out of the target's way and, with the pointer on, leads the eye to it for `ms`.
   * `cursor: false` only moves the status: nothing is drawn over a sensitive field.
   */
  | { op: 'point'; box: Box; ms: number; cursor?: boolean }
  /** Hides the indicator while a screenshot is taken, and shows it again. */
  | { op: 'conceal'; on: boolean }
  /** What is drawn right now (for checks; nothing from the page). */
  | { op: 'inspect' };

/** What `inspect` answers. */
export interface OverlayInspection {
  mounted: boolean;
  concealed: boolean;
  state: IndicatorState | null;
  mode: IndicatorMode | null;
  theme: OverlayView['theme'] | null;
  text: string;
  action: string;
  buttons: string[];
  dock: 'top' | 'bottom';
  cursor: { shown: boolean; x: number; y: number };
}

/** Messages the indicator sends to the service worker. Pause and Stop only ever reduce what an agent may do. */
export const PAGE_STOP = 'browser.pageStop';
export const PAGE_PAUSE = 'browser.pagePause';
/** Asks whether an agent still controls the tab; an indicator nobody controls removes itself. */
export const PAGE_CHECK = 'browser.pageCheck';
