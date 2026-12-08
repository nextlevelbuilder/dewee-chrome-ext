/**
 * The semantic page actions the executor asks for, whatever drives the page. Two adapters
 * implement them:
 *
 * - Standard (`chrome-api.ts`): the bundled page scripts (`pageRun`, `webmcpRun`) loaded with
 *   `chrome.scripting` into the tab's isolated world.
 * - Advanced (`adapters/cdp/`): the Chrome DevTools Protocol through `chrome.debugger`, on the
 *   agent's own tab only, after the person turned it on.
 *
 * Policy (grant, origin, approvals, redaction rules, Pause/Stop) is decided once, in the executor
 * and the local guard, before either adapter is called. Adapters only carry out an action that
 * was already allowed, and refuse rather than guess.
 */
import type { BrowserErrorCode } from '../protocol';
import type { PageErrorDetails, PageRequest, PageResponse } from '../snapshot';
import type { EdgeBox, PixelRect, Size, ViewportMetrics } from '../visual/geometry';
import type { WebMcpDriverRequest, WebMcpDriverResponse } from '../webmcp';

/**
 * What a screenshot measured about itself (see visual/geometry.ts): enough to map a point of the
 * image back to the page, and nothing of the page's content.
 */
export interface ScreenshotGeometry {
  /** SHA-256 of the JPEG, hex. */
  digest: string;
  /** The image Chrome captured, in pixels. */
  source: Size;
  /** The JPEG that is sent, in pixels. */
  image: Size;
  view: ViewportMetrics;
  /** Captured pixels per CSS pixel. */
  pixelRatio: { x: number; y: number };
  /** The blacked-out rectangles, in pixels of the JPEG. */
  masks: PixelRect[];
  /** Where the elements the last snapshot named are, as fractions of the image. Left out when they could not all be measured. */
  refs?: Array<{ ref: string; box: EdgeBox }>;
}

/** Why a box on a screenshot names no element (see `resolve_visual` in the relay contract). */
export type LocateRefusal = 'stale_capture' | 'no_target' | 'ambiguous' | 'covered' | 'not_interactable' | 'masked';

export type DriverRequest =
  | PageRequest
  | WebMcpDriverRequest
  /** `generation`: also measure the capture's geometry, with the refs of that snapshot generation. */
  | { op: 'screenshot'; origins: string[]; generation?: number }
  /**
   * Which element with a ref of this generation a box names. `box`: CSS pixels of the viewport,
   * already checked by the executor. `view`: the viewport the box was drawn on; when the page shows
   * another one now, the answer is `stale_capture`. Nothing is scrolled, focused or clicked.
   */
  | { op: 'locate'; origins: string[]; generation: number; box: EdgeBox; view: ViewportMetrics };

/** Codes an adapter may answer with; all of them are relay error codes. */
export type DriverErrorCode = Extract<
  BrowserErrorCode,
  | 'stale_ref'
  | 'element_not_found'
  | 'element_not_interactable'
  | 'element_obscured'
  | 'element_disabled'
  | 'element_not_visible'
  | 'human_step_required'
  | 'sensitive_field'
  | 'origin_not_granted'
  | 'restricted_page'
  | 'debugger_unavailable'
  | 'unsupported_capability'
  | 'device_paused'
  | 'no_grant'
  | 'grant_expired'
  | 'grant_revoked'
  | 'tab_not_owned'
  | 'tab_closed'
  | 'timeout'
  | 'cancelled'
  | 'internal'
>;

export type DriverResponse =
  | Exclude<PageResponse, { ok: false }>
  | Exclude<WebMcpDriverResponse, { ok: false }>
  /** A JPEG of the visible viewport, base64, at most `MAX_SCREENSHOT_BYTES` once decoded. */
  /** `geometry`: present only when it was asked for and everything in it was measured. */
  | { ok: true; op: 'screenshot'; data: string; geometry?: ScreenshotGeometry }
  | { ok: true; op: 'locate'; outcome: 'resolved'; ref: string; role: string; name: string }
  | { ok: true; op: 'locate'; outcome: LocateRefusal }
  /**
   * `effect: 'maybe'`: the failure came after input may already have reached the page (a click
   * pressed but not released, text inserted but not submitted). The executor then reports
   * `outcome_unknown` instead of the code, so the agent does not simply repeat the action.
   * `message`: a fixed explanation written by the adapter (never page content or Chrome's text).
   * `refOnly`: with `stale_ref`, only the ref that was used is out of date; the generation stays.
   * `details`: enumerated words about what is in the way (never page content either).
   */
  | { ok: false; code: DriverErrorCode; effect?: 'maybe'; message?: string; refOnly?: true; details?: PageErrorDetails };

export interface PageDriver {
  /** `signal` ends the work between steps once the command is cancelled or reaches its deadline. */
  run(tabId: number, request: DriverRequest, signal?: AbortSignal): Promise<DriverResponse>;
  /** The command that used the tab is over: let go of anything held for it (the debugger). */
  release?(tabId: number): Promise<void>;
}

/** Gateway limit for a screenshot, in decoded bytes (1.5 MiB). */
export const MAX_SCREENSHOT_BYTES = 1536 * 1024;
