/**
 * Advanced page adapter: the semantic page actions over the Chrome DevTools Protocol, on an
 * agent-owned tab, while one command runs there. The executor has already applied the grant,
 * approvals and redaction rules; this adapter only carries the action out, through `CdpClient`
 * (whitelisted methods, policy check before every command).
 *
 * - snapshot: Chrome's accessibility tree, written in the Standard outline format (cdp-outline.ts),
 *   or in one of the modes of relay contract 2 (cdp-items.ts, outline/). Where things are on screen
 *   is measured only when a mode needs it (`viewport_only`, or an outline too long to send whole).
 * - refs: `eN` handles bound to a DOM backend node id, the frame it lives in, and the tab's
 *   snapshot generation. Navigation moves the generation; a node that no longer exists is
 *   `element_not_found`. Refs are never shared with the Standard adapter.
 * - click/type/press: trusted input (`Input.*`) after a hit test at the element's centre. Keys go
 *   only where focus is known to be: the main frame or a granted same-process frame, never a
 *   sensitive field (shadow roots included). A failure once input was sent is marked
 *   `effect: 'maybe'`, which the executor reports as `outcome_unknown`. What `type` reports back
 *   (the field's text, whether it was submitted) is read afterwards and left out when it cannot be
 *   read: a failed read never turns typing that happened into a failure.
 * - screenshot: the visible viewport only, sensitive fields and every frame that cannot be
 *   redacted field by field blacked out; the boxes are measured before and after the capture and
 *   must agree, otherwise no image is returned. On request it also reports its own geometry.
 * - locate: which element with a ref a box drawn on such a screenshot names. It reads and measures
 *   only; the box never becomes a place that is clicked.
 * - frames: in-process frames whose origin is in the grant are read and driven; out-of-process
 *   (cross-site) frames are left out and their elements cannot be targeted. A frame showing
 *   `about:blank` or `srcdoc` has no origin of its own in the frame tree: it is neither read nor
 *   driven, and only counts as part of the granted page when a key has no visible focus to go to
 *   (see `holdsNoUnseenFocus`).
 * - hover, scroll by ref, select, extract and a wait on a ref use the same methods: the pointer is
 *   moved or the wheel turned at the element's centre, an option is pressed or typed to, and
 *   `extract` reads the accessibility tree (cdp-read.ts). A landmark ref names a region: it can be
 *   read and scrolled, never pressed. Nothing is evaluated in the page.
 */
import { humanStepReason, obscuredByRole, type BlockerNode } from '../../blockers';
import { REDACTED, tidyLines, webAddress } from '../../extract-shape';
import type { Box } from '../../indicator/overlay-view';
import { isAllowedKeyPress, isSelectAll, type AnyPressKey, type PressModifier } from '../../keys';
import { EXTRACT_HREF_MAX, TYPED_VALUE_MAX } from '../../limits';
import { urlOrigin } from '../../policy';
import { OBSERVED_VALUE_MAX, type ObserveItem, type Observation } from '../../qgp/observe';
import { choiceNeedsApproval, isHighRiskName, isHighRiskTarget, riskRole } from '../../risk';
import type { PageErrorDetails, PageRequest } from '../../snapshot';
import type { DriverErrorCode, DriverRequest, DriverResponse, LocateRefusal, PageDriver } from '../page-driver';
import { CdpFailure, type CdpClient, type CdpMethod } from './cdp-client';
import { indexActivationView, keepsParentOrigin } from './cdp-activation';
import { clickOpensNewContext, enterOpensNewContext, pressOpensNewContext, submitOpensNewContext } from '../../new-context';
import { addHints } from '../../outline/hints';
import { overflows, type OutlineItem, type OutlineMode } from '../../outline/items';
import { locate, type Locator } from '../../recipes/locator';
import { render, type Baseline } from '../../outline/render';
import { collectAxItems } from './cdp-items';
import { observeAxItems } from './cdp-observe';
import { ariaOptions, axLinks, axTable, axText, indexAx, nativeOptions, pickOption, type AxIndex } from './cdp-read';
import { formatOutline, indexDom, isEditableNode, isSensitiveNode, isTextEntryNode, nameOf, property, roleOf, shownName, titleOf, type AXNode, type DomInfo, type DomNode } from './cdp-outline';
import { clipBox, cssToNormalized, isPlainViewport, measurePixelRatio, pickTarget, quadsBounds, sameViewport, type EdgeBox, type ViewportMetrics } from '../../visual/geometry';
import { bytesToBase64, fitScreenshotStep, quadsToRects, scaledRects, sha256Hex, type DecodedImage, type ImageCodec } from './screenshot';

/** How long trusted input from the debugger is not taken for the person's own input. */
export const DISPATCH_GRACE_MS = 600;
/** Frames read per snapshot (or per focus lookup) besides the main one. */
const MAX_FRAMES = 10;
/** Most boxes a screenshot blacks out; a page with more is refused rather than sent half redacted. */
export const MAX_REDACTIONS = 64;
/** Most outline items measured against the viewport for one snapshot; the rest count as off screen. */
export const MAX_MEASURED = 400;
/** Boxes of a screenshot, or items of a snapshot, measured at the same time. */
const QUAD_CONCURRENCY = 8;

interface RefTarget {
  backend: number;
  frame: string;
  /** A landmark: its ref names a snapshot `scope` and takes no input. */
  container?: boolean;
}

/** A ref looked up for an action, with whether its element sits in a child frame of the page. */
interface ActionTarget extends RefTarget {
  childFrame: boolean;
}

interface TabRefs {
  generation: number;
  next: number;
  byRef: Map<string, RefTarget>;
  byBackend: Map<number, string>;
  /** What the next `delta` snapshot is compared with. */
  baseline?: Baseline;
}

/** The snapshot modes of relay contract 2, as a request names them. */
interface ModeRequest {
  mode: OutlineMode;
  scope?: string;
  viewportOnly: boolean;
}

interface FrameTreeNode {
  /** `securityOrigin` is the origin of the frame's document, as Chrome enforces it (sandboxing and inheritance included). */
  frame: { id: string; url: string; urlFragment?: string; securityOrigin?: string };
  childFrames?: FrameTreeNode[];
}

interface Frames {
  main: string;
  mainUrl: string;
  origins: Map<string, string | null>;
  /** The frame each listed child frame sits in. */
  parents: Map<string, string>;
  /** Listed frames whose document is `about:blank` or `srcdoc`: they have no origin of their own here. */
  blank: Set<string>;
  /**
   * The security origin Chrome reports for each frame's document, null when it is opaque (a
   * sandboxed document), missing or not an http(s) origin. Not taken from the URL: a blank document
   * holds the origin of whoever put it there, and a document of a granted URL sandboxed by its parent
   * holds an opaque one. A frame with a URL of its own counts only when both agree.
   */
  securityOrigins: Map<string, string | null>;
  /** The address of each frame's document: what its relative links resolve against. */
  urls: Map<string, string>;
}

/** The command running on a tab: its cancellation, and whether input already went out. */
interface RunState {
  signal?: AbortSignal;
  effect: boolean;
}

interface Viewport {
  pageX: number;
  pageY: number;
  clientWidth: number;
  clientHeight: number;
  /** Pinch zoom. */
  scale?: number;
  /** Browser zoom of the tab. */
  zoom?: number;
}

/** What a screenshot blacks out, measured at one moment. `key` compares two measurements. */
interface Layout {
  key: string;
  quads: number[][];
  /** The nodes that are blacked out. */
  targets: number[];
  view: ViewportMetrics;
}

/** Where an element with a ref is in the viewport (CSS pixels, the part of it on screen). */
interface RefBox {
  ref: string;
  box: EdgeBox;
}

/** Chrome's modifier bits for input events. */
const MODIFIER_BITS: Record<PressModifier, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
/** How often a wait on a ref and an opened dropdown are looked at again. */
const POLL_MS = 150;
/** How long a custom dropdown gets to show its options after it was opened. */
const OPTIONS_WAIT_MS = 1_500;
/** Elements of a covering subtree looked at for a step only the person can do, and how many of them are measured. */
const BLOCKER_SCAN_MAX = 2_000;
const BLOCKER_MEASURE_MAX = 8;
/** The least a wheel step is measured against, so a small target still scrolls its list. */
const WHEEL_SPAN_MIN = 120;
const SELECT_VALUE_MAX = 200;
/** Most arrow presses spent stepping a native dropdown from where typing stopped to the wanted option. */
const SELECT_MAX_STEPS = 300;
/** Longer than Chrome's type-ahead window (1 s): the next key starts a new search. */
const TYPEAHEAD_RESET_MS = 1_100;

/**
 * A refusal that also says what is in the way (enumerated words only, never page content). The
 * client's own failure type is left as it is; this one only travels inside the adapter.
 */
class BlockedFailure extends CdpFailure {
  constructor(
    code: 'element_obscured' | 'human_step_required',
    readonly details: PageErrorDetails,
  ) {
    super(code, false);
  }
}

/**
 * What a ref is wanted for: `act` gets input and must be enabled; `point` gets the pointer only
 * (a disabled element still shows its tooltip); `read` reads or scrolls it, and also takes a
 * landmark ref, which names a region.
 */
type Need = 'act' | 'point' | 'read';

const KEYS: Record<AnyPressKey, { key: string; code: string; keyCode: number; text?: string }> = {
  a: { key: 'a', code: 'KeyA', keyCode: 65 },
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
};

/** Elements that may hold another document; `<object>`/`<embed>` can host a cross-site page too. */
const OWNER_TAGS = new Set(['IFRAME', 'FRAME', 'FENCEDFRAME', 'PORTAL', 'OBJECT', 'EMBED']);
/** Elements whose text starts on its own line: a space stands between them when an editor's text is read back. */
const BLOCK_TAGS = new Set(['P', 'DIV', 'BR', 'LI', 'TR', 'PRE', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const isFrameOwner = (info: DomInfo): boolean => OWNER_TAGS.has(info.tag) || info.childFrame !== undefined;

/** The reason given when no tree shows focus and a frame on the page may hold it unseen. */
export const FOCUS_MAY_BE_IN_FRAME =
  'Keys were not sent: focus may be inside a frame the grant does not cover (cross-site or unreadable). Click a field in the granted page first.';

/**
 * The owner holds a document Chrome returned here (same process, so its nodes are indexed too),
 * from a frame listed in the frame tree with the main page's origin, and that origin is granted.
 */
function ownsReadableFrame(info: DomInfo, frames: Frames, mainOrigin: string | null, origins: string[]): boolean {
  const origin = info.childFrame === undefined ? null : (frames.origins.get(info.childFrame) ?? null);
  return info.contentIndexed === true && origin !== null && origin === mainOrigin && origins.includes(origin);
}

/**
 * A press at the point would go into a document this session never read: what the hit test landed
 * on (or an element between it and the ref) owns a frame whose document is not indexed. Chrome's
 * hit test descends only into frames in this process, so over an out-of-process frame (cross-site,
 * or sandboxed when Chrome isolates sandboxed frames) it stops at the owner, while the trusted press
 * itself is routed into that frame, where a `target=_blank` link no check here can see would open
 * a new tab. `<object>`/`<embed>` without a document Chrome returned count too.
 */
function pressEntersUnreadDocument(index: Map<number, DomInfo>, hit: number, ref: number): boolean {
  for (let node: number | undefined = hit, depth = 0; node !== undefined && depth < 512; node = index.get(node)?.parent, depth += 1) {
    const info = index.get(node);
    // A node the document does not list cannot be shown to hold no frame.
    if (info === undefined) return true;
    if (isFrameOwner(info) && info.contentIndexed !== true) return true;
    if (node === ref) return false;
  }
  return false;
}

/** URLs of a document that takes its origin from the page that put it there (HTML's origin inheritance), not from the URL. */
const INHERITING_URLS = new Set(['about:blank', 'about:srcdoc']);
/** Blank frames nested inside each other that are followed up to a frame with an origin of its own. */
const MAX_BLANK_DEPTH = 16;

/**
 * The owner holds an `about:blank` or `srcdoc` document that counts as the granted main page's
 * own: Chrome returned the document here and lists its frame (same process), the owner neither
 * sandboxes it into another origin nor names a page to load, and every frame above it up to the
 * main one is either blank too or shows the main page's granted origin. A document that is missing (out of process), a frame
 * the tree does not list, or any other URL without an origin (`data:`, `blob:`, other `about:`
 * pages) does not.
 */
function ownsInheritedFrame(info: DomInfo, frames: Frames, mainOrigin: string | null, origins: string[]): boolean {
  if (info.contentIndexed !== true || info.childFrame === undefined || !frames.blank.has(info.childFrame) || !keepsParentOrigin(info)) return false;
  if (mainOrigin === null || !origins.includes(mainOrigin)) return false;
  // The blank frame and every frame above it must hold the main page's origin by Chrome's own
  // security origin: a blank document whose frame went to another origin and came back, or one
  // under a parent sandboxed into an opaque origin, does not, whatever the URLs and markup say.
  let frame: string | undefined = info.childFrame;
  for (let depth = 0; frame !== undefined && depth <= MAX_BLANK_DEPTH; depth += 1) {
    if (frames.securityOrigins.get(frame) !== mainOrigin) return false;
    if (!frames.blank.has(frame)) return frames.origins.get(frame) === mainOrigin;
    frame = frames.parents.get(frame);
  }
  return false;
}

/**
 * The frame's security origin, as `Frames.securityOrigins` keeps it: an exact http(s) origin, and
 * for a frame with a URL of its own, the origin of that URL too.
 */
function frameSecurityOrigin(frame: FrameTreeNode['frame'], inherits: boolean): string | null {
  const origin = frame.securityOrigin;
  if (origin === undefined || urlOrigin(origin) !== origin) return null;
  return inherits || urlOrigin(frame.url) === origin ? origin : null;
}

/**
 * Focus cannot sit unseen in the frame this owner holds: its document is one this session reads,
 * and it is the granted main page's own, by its URL and security origin, or (blank and `srcdoc`
 * frames) by the security origin it and every frame above it hold.
 */
function holdsNoUnseenFocus(info: DomInfo, frames: Frames, mainOrigin: string | null, origins: string[]): boolean {
  return ownsReadableFrame(info, frames, mainOrigin, origins) || ownsInheritedFrame(info, frames, mainOrigin, origins);
}

const fail = (code: DriverErrorCode): DriverResponse => ({ ok: false, code });
const flatten = (text: string): string => text.split(/\s+/).filter(Boolean).join(' ');
const cut = (text: string, max: number): string => (text.length > max ? text.slice(0, max - 1) + '…' : text);

/** Chrome's message for a node id that no longer resolves. */
const GONE = /No node|Could not find node|does not exist|not found/i;
/** Chrome's message for a node that is not rendered (it has no box to black out). */
const NO_BOX = /Could not compute (content )?quads|Could not compute box model/i;

const isFocused = (node: AXNode) => property(node, 'focused') === true;
const isDocumentNode = (node: AXNode) => {
  const role = roleOf(node);
  return role === 'RootWebArea' || role === 'WebArea';
};

export interface CdpAdapterDeps<I extends DecodedImage = DecodedImage> {
  client: CdpClient;
  codec: ImageCodec<I>;
  now?(): number;
  /**
   * Whether an arrow key on a closed dropdown opens its menu instead of moving the choice, as on
   * macOS. Read from the platform when not given.
   */
  arrowsOpenDropdown?: boolean;
}

/** On macOS an arrow key on a closed `<select>` opens the menu; elsewhere it moves the choice. */
const platformArrowsOpenDropdown = (): boolean => typeof navigator !== 'undefined' && /mac/i.test(navigator.platform ?? '');

export class CdpAdapter<I extends DecodedImage = DecodedImage> implements PageDriver {
  private readonly refs = new Map<number, TabRefs>();
  private readonly dispatching = new Map<number, number>();
  private readonly overlay = new Set<number>();
  /** One command per tab at a time (the executor leases the tab), so the run is kept per tab. */
  private readonly runs = new Map<number, RunState>();
  private readonly now: () => number;

  constructor(private readonly deps: CdpAdapterDeps<I>) {
    this.now = deps.now ?? Date.now;
  }

  get attachedTabs(): number[] {
    return this.deps.client.attachedTabs;
  }

  /** Attaches for the command about to run. Null when ready; otherwise why not (`debugger_unavailable` allows Standard to take over). */
  async prepare(tabId: number): Promise<DriverErrorCode | null> {
    try {
      await this.deps.client.attach(tabId);
      return null;
    } catch (error) {
      return error instanceof CdpFailure ? error.code : 'debugger_unavailable';
    }
  }

  /** The local policy for the tab right now (null when the debugger or Standard may act there). */
  policy(tabId: number): Promise<DriverErrorCode | null> {
    return this.deps.client.policy(tabId);
  }

  async release(tabId: number): Promise<void> {
    this.overlay.delete(tabId);
    await this.deps.client.detach(tabId);
  }

  /** The tab is gone (closed, or no longer owned): its refs go too. */
  forget(tabId: number): void {
    this.refs.delete(tabId);
    this.dispatching.delete(tabId);
    this.overlay.delete(tabId);
  }

  async detachAll(): Promise<void> {
    this.overlay.clear();
    await this.deps.client.detachAll();
  }

  /** Detaches a tab this worker may have attached before it restarted. */
  async forceDetach(tabId: number): Promise<void> {
    await this.deps.client.detach(tabId, true);
  }

  /** True while (and shortly after) the adapter sends trusted input to the tab. */
  isDispatching(tabId: number): boolean {
    return (this.dispatching.get(tabId) ?? 0) > this.now();
  }

  async run(tabId: number, request: DriverRequest, signal?: AbortSignal): Promise<DriverResponse> {
    const state: RunState = { signal, effect: false };
    this.runs.set(tabId, state);
    try {
      await this.deps.client.attach(tabId);
      const response = await this.perform(tabId, request);
      return !response.ok && state.effect ? { ...response, effect: 'maybe' } : response;
    } catch (error) {
      const code = error instanceof CdpFailure ? error.code : 'internal';
      // Once input went out, a failure does not mean nothing happened.
      if (state.effect) return { ok: false, code, effect: 'maybe' };
      const reason = error instanceof CdpFailure ? error.reason : undefined;
      const details = error instanceof BlockedFailure ? error.details : undefined;
      return { ok: false, code, ...(reason ? { message: reason } : {}), ...(details ? { details } : {}) };
    } finally {
      if (this.runs.get(tabId) === state) this.runs.delete(tabId);
    }
  }

  private async perform(tabId: number, request: DriverRequest): Promise<DriverResponse> {
    switch (request.op) {
      case 'snapshot':
        return this.snapshot(tabId, request.origins, request.generation, request.maxChars, request.mode === undefined ? undefined : { mode: request.mode, scope: request.scope, viewportOnly: request.viewportOnly === true });
      case 'locateControl':
        return this.locateControl(tabId, request.origins, request.generation, request.locator);
      case 'observe':
        return this.observeControls(tabId, request.origins, request.generation, request.maxElements);
      case 'describe': {
        const target = await this.target(tabId, request.origins, request.generation, request.ref);
        const { described } = await this.describe(tabId, target);
        return { ok: true, op: 'describe', ...described };
      }
      case 'clickOrDescribe': {
        const target = await this.target(tabId, request.origins, request.generation, request.ref);
        const { described, dom, index } = await this.describe(tabId, target);
        // Refused before the person is asked: approving it would not make the new tab the agent's.
        if (clickOpensNewContext(await this.activation(tabId, request.origins, index), target.backend)) return fail('origin_not_granted');
        // An element the document no longer lists cannot be judged: the person is asked.
        if (dom === undefined || isHighRiskTarget(riskRole(dom.tag, dom.attrs.get('href'), described.role), described.name)) {
          // Not clicked: outlined while the person decides (a page the outline fails on is still described).
          await this.highlight(tabId, target).catch((error: unknown) => {
            if (!(error instanceof CdpFailure) || error.code !== 'internal') throw error;
          });
          return { ok: true, op: 'clickOrDescribe', needApproval: true, ...described };
        }
        await this.click(tabId, target, request.origins);
        return { ok: true, op: 'clickOrDescribe', needApproval: false, ...described };
      }
      case 'highlight': {
        const target = await this.target(tabId, request.origins, request.generation, request.ref);
        await this.highlight(tabId, target);
        const box = await this.box(tabId, target);
        return { ok: true, op: 'highlight', ...(box ? { box } : {}) };
      }
      case 'click': {
        const target = await this.target(tabId, request.origins, request.generation, request.ref);
        await this.axNode(tabId, target);
        await this.click(tabId, target, request.origins);
        return { ok: true, op: 'click' };
      }
      case 'hover': {
        const target = await this.target(tabId, request.origins, request.generation, request.ref);
        await this.axNode(tabId, target, 'point');
        const point = await this.reachable(tabId, target);
        await this.hideHighlight(tabId);
        await this.dispatch(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
        return { ok: true, op: 'hover' };
      }
      case 'scroll':
        return this.scroll(tabId, request);
      case 'select':
        return this.select(tabId, request);
      case 'extract':
        return this.extract(tabId, request);
      case 'waitFor':
        return this.waitRef(tabId, request);
      case 'type': {
        const target = await this.target(tabId, request.origins, request.generation, request.ref);
        const ax = await this.axNode(tabId, target);
        const index = await this.domIndex(tabId, target);
        const dom = index.get(target.backend);
        if (dom === undefined || isSensitiveNode(dom, nameOf(ax))) return fail('sensitive_field');
        if (!isEditableNode(dom)) return fail('element_not_interactable');
        // Enter would submit into a new tab or window: refused before anything is typed.
        if (request.submit && submitOpensNewContext(await this.activation(tabId, request.origins, index), target.backend)) return fail('origin_not_granted');
        await this.reachable(tabId, target);
        // Focusing a field in a same-site frame moves focus out of the top document; the input
        // watcher must not take that for the person stepping into the frame.
        if (target.childFrame) this.dispatching.set(tabId, this.now() + DISPATCH_GRACE_MS);
        await this.send(tabId, 'DOM.focus', { backendNodeId: target.backend });
        // A focus handler may have moved focus (to a password field, say): type only into the element itself.
        await this.expectFocus(tabId, request.origins, target, dom);
        // Replace what is there, like the Standard adapter: select all, then insert (or delete).
        await this.key(tabId, { key: 'a', code: 'KeyA', keyCode: 65 }, ['selectAll']);
        if (request.text) await this.dispatch(tabId, 'Input.insertText', { text: request.text });
        else await this.key(tabId, { key: 'Delete', code: 'Delete', keyCode: 46 });
        if (request.submit) {
          await this.expectFocus(tabId, request.origins, target, dom);
          await this.key(tabId, KEYS.Enter);
        }
        return { ok: true, op: 'type', ...(await this.typed(tabId, target, dom, request, this.inForm(index, target.backend))) };
      }
      case 'press': {
        const modifiers = request.modifiers ?? [];
        // The schema already refused anything else; this holds even against a request built another way.
        if (!isAllowedKeyPress(request.key, modifiers)) return fail('internal');
        const frames = await this.frames(tabId);
        const focused = await this.keyTarget(tabId, request.origins, frames);
        if (request.key === 'Enter' && focused !== undefined) {
          // Enter activates a focused link or button and submits the form of any focused control but
          // a text area; with Shift it does so into a new window.
          const view = indexActivationView(await this.document(tabId, frames.main), { origins: request.origins, frameOrigins: frames.securityOrigins, blank: frames.blank });
          if (enterOpensNewContext(view, focused, modifiers.includes('Shift'))) return fail('origin_not_granted');
        }
        if (isSelectAll(request.key, modifiers)) {
          // Select all only in a field the agent may type into, through the editing command (the
          // same on every platform), never as a page shortcut.
          const info = focused === undefined ? undefined : (await this.document(tabId, frames.main)).get(focused);
          if (!isEditableNode(info)) return fail('element_not_interactable');
          await this.key(tabId, KEYS.a, ['selectAll'], modifiers);
        } else {
          await this.key(tabId, KEYS[request.key], undefined, modifiers);
        }
        return { ok: true, op: 'press' };
      }
      case 'screenshot':
        return this.screenshot(tabId, request.origins, request.generation);
      case 'locate':
        return this.locate(tabId, request.origins, request.generation, request.box, request.view);
      case 'qgpObserve':
        return this.observe(tabId, request.origins, request.generation, request.items);
      default:
        // Scrolling the window, waiting for text, the focused element and the input watcher stay with the page script.
        return fail('internal');
    }
  }

  // ---------- Sending ----------

  /** A read or a non-input step, cancelled with the command. */
  private send<T = Record<string, unknown>>(tabId: number, method: CdpMethod, params: Record<string, unknown> = {}): Promise<T> {
    return this.deps.client.send<T>(tabId, method, params, { signal: this.runs.get(tabId)?.signal });
  }

  /**
   * An input step: once it passed the policy check and goes to Chrome, the page may change. Only
   * while it is sent (and shortly after) is input on the tab taken for the adapter's own, so the
   * person's clicks and keys during the reads in between still take the tab back.
   */
  private async dispatch(tabId: number, method: CdpMethod, params: Record<string, unknown>): Promise<unknown> {
    const state = this.runs.get(tabId);
    let sent = false;
    try {
      return await this.deps.client.send(tabId, method, params, {
        signal: state?.signal,
        onDispatch: () => {
          sent = true;
          this.dispatching.set(tabId, Number.POSITIVE_INFINITY);
          if (state) state.effect = true;
        },
      });
    } finally {
      // A step refused or cancelled before it reached Chrome leaves the person's input alone.
      if (sent) this.dispatching.set(tabId, this.now() + DISPATCH_GRACE_MS);
    }
  }

  // ---------- Refs ----------

  private refsFor(tabId: number, generation: number): TabRefs {
    const existing = this.refs.get(tabId);
    if (existing && existing.generation === generation) return existing;
    const fresh: TabRefs = { generation, next: 1, byRef: new Map(), byBackend: new Map() };
    this.refs.set(tabId, fresh);
    return fresh;
  }

  /**
   * Resolves a ref of this generation and checks the page and the element's frame are in the grant.
   * Only `read` takes a landmark: input at a region's centre would land on whatever it holds there.
   */
  private async target(tabId: number, origins: string[], generation: number, ref: string, need: Need = 'act'): Promise<ActionTarget> {
    const state = this.refs.get(tabId);
    if (!state || state.generation !== generation) throw new CdpFailure('stale_ref', false);
    const target = state.byRef.get(ref);
    if (!target) throw new CdpFailure('element_not_found', false);
    // A landmark's ref names a region: a snapshot scope, something to read or scroll.
    if (target.container && need !== 'read') throw new CdpFailure('element_not_interactable', false);
    const frames = await this.frames(tabId);
    if (!origins.includes(frames.origins.get(frames.main) ?? '')) throw new CdpFailure('origin_not_granted', false);
    // The frame the element lives in must still exist and still show a granted origin.
    if (!origins.includes(frames.origins.get(target.frame) ?? '')) throw new CdpFailure('origin_not_granted', false);
    return { ...target, childFrame: target.frame !== frames.main };
  }

  private async frames(tabId: number): Promise<Frames> {
    const { frameTree } = await this.send<{ frameTree: FrameTreeNode }>(tabId, 'Page.getFrameTree');
    const origins = new Map<string, string | null>();
    const parents = new Map<string, string>();
    const blank = new Set<string>();
    const urls = new Map<string, string>();
    const securityOrigins = new Map<string, string | null>();
    const visit = (node: FrameTreeNode, parent?: string) => {
      origins.set(node.frame.id, urlOrigin(node.frame.url));
      urls.set(node.frame.id, node.frame.url);
      // Only a child frame inherits; a blank main page has no granted origin at all.
      const inherits = parent !== undefined && INHERITING_URLS.has(node.frame.url);
      securityOrigins.set(node.frame.id, frameSecurityOrigin(node.frame, inherits));
      if (parent !== undefined) {
        parents.set(node.frame.id, parent);
        if (inherits) blank.add(node.frame.id);
      }
      for (const child of node.childFrames ?? []) visit(child, node.frame.id);
    };
    visit(frameTree);
    return { main: frameTree.frame.id, mainUrl: frameTree.frame.url + (frameTree.frame.urlFragment ?? ''), origins, parents, blank, urls, securityOrigins };
  }

  private async document(tabId: number, mainFrame: string): Promise<Map<number, DomInfo>> {
    const { root } = await this.send<{ root: DomNode }>(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
    return indexDom(root, mainFrame);
  }

  /**
   * The element's accessibility node: it must still exist and be rendered and, for `act` (it is
   * about to get input), not be disabled.
   */
  private async axNode(tabId: number, target: RefTarget, need: Need = 'act'): Promise<AXNode> {
    let nodes: AXNode[];
    try {
      ({ nodes } = await this.send<{ nodes: AXNode[] }>(tabId, 'Accessibility.getPartialAXTree', { backendNodeId: target.backend, fetchRelatives: false }));
    } catch (error) {
      throw this.nodeError(error);
    }
    const node = nodes.find((n) => n.backendDOMNodeId === target.backend) ?? nodes[0];
    if (!node) throw new CdpFailure('element_not_found', false);
    if (node.ignored || property(node, 'hidden') === true) throw new CdpFailure('element_not_visible', false);
    if (need === 'act' && property(node, 'disabled') === true) throw new CdpFailure('element_disabled', false);
    return node;
  }

  /**
   * The document's index, read whole once the node is known to exist: an editable div is sensitive
   * by its label, its group or the editable it sits in, and any element can be named through text
   * that holds a secret, none of which the node alone shows. The element is missing from it when
   * the document does not list it.
   */
  private async domIndex(tabId: number, target: RefTarget): Promise<Map<number, DomInfo>> {
    try {
      await this.send<{ node: DomNode }>(tabId, 'DOM.describeNode', { backendNodeId: target.backend });
    } catch (error) {
      throw this.nodeError(error);
    }
    const frames = await this.frames(tabId);
    return this.document(tabId, frames.main);
  }

  /** What the executor (and the person, on an approval card) is told about the element. */
  private async describe(tabId: number, target: RefTarget): Promise<{ described: { role: string; name: string; sensitive: boolean; editable: boolean }; dom: DomInfo | undefined; index: Map<number, DomInfo> }> {
    const ax = await this.axNode(tabId, target);
    const index = await this.domIndex(tabId, target);
    const dom = index.get(target.backend);
    // An element the document no longer lists cannot be checked: it is treated like a secret field.
    const sensitive = dom === undefined || isSensitiveNode(dom, nameOf(ax));
    return { described: { role: roleOf(ax), name: shownName(ax, dom), sensitive, editable: isEditableNode(dom) }, dom, index };
  }

  private async highlight(tabId: number, target: RefTarget): Promise<void> {
    await this.send(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backend });
    if (!this.overlay.has(tabId)) {
      await this.send(tabId, 'DOM.enable');
      await this.send(tabId, 'Overlay.enable');
      this.overlay.add(tabId);
    }
    await this.send(tabId, 'Overlay.highlightNode', {
      backendNodeId: target.backend,
      highlightConfig: { showInfo: false, contentColor: { r: 124, g: 58, b: 237, a: 0.15 }, borderColor: { r: 124, g: 58, b: 237, a: 0.9 } },
    });
  }

  /** Where the element is in the viewport, for the indicator's pointer; undefined when it has no box. */
  private async box(tabId: number, target: RefTarget): Promise<Box | undefined> {
    let quads: number[][];
    try {
      ({ quads } = await this.send<{ quads: number[][] }>(tabId, 'DOM.getContentQuads', { backendNodeId: target.backend }));
    } catch (error) {
      if (error instanceof CdpFailure && error.code !== 'internal') throw error;
      return undefined;
    }
    const quad = quads.find((q) => q.length >= 8);
    if (!quad) return undefined;
    const xs = [quad[0], quad[2], quad[4], quad[6]] as number[];
    const ys = [quad[1], quad[3], quad[5], quad[7]] as number[];
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  }

  /**
   * A trusted click at the element's centre, after the hit test there. The press lands on what is at
   * the point (the element or something inside it), so that is what is checked: once before the
   * pointer arrives and again after, since a hover style can put something else under it. Every
   * event goes to the exact point that was hit-tested.
   */
  private async click(tabId: number, target: RefTarget, origins: readonly string[]): Promise<void> {
    const point = await this.reachable(tabId, target);
    if (await this.pressOpens(tabId, point.hit, target.backend, origins)) throw new CdpFailure('origin_not_granted', false);
    await this.hideHighlight(tabId);
    await this.dispatch(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    const hit = await this.hitAt(tabId, point.at);
    if (hit === undefined) throw new CdpFailure('element_not_visible', false);
    if (hit !== point.hit) {
      if (await this.pressOpens(tabId, hit, target.backend, origins)) throw new CdpFailure('origin_not_granted', false);
      const dom = await this.document(tabId, (await this.frames(tabId)).main);
      if (hit !== target.backend && !this.covers(dom, hit, target.backend)) throw await this.blocked(tabId, dom, hit, target.backend);
    }
    const base = { x: point.x, y: point.y, button: 'left', clickCount: 1 };
    await this.dispatch(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mousePressed', buttons: 1 });
    await this.dispatch(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 });
  }

  /**
   * A press on `hit` (for the ref `ref`), wherever its release lands, would open a new tab or window,
   * which the navigation fence cannot hold, or follow a link that pings outside the grant
   * (new-context.ts), or would go into a frame whose document was never read, so nothing could tell.
   */
  private async pressOpens(tabId: number, hit: number, ref: number, origins: readonly string[]): Promise<boolean> {
    const frames = await this.frames(tabId);
    const index = await this.document(tabId, frames.main);
    return pressEntersUnreadDocument(index, hit, ref) || pressOpensNewContext(indexActivationView(index, { origins, frameOrigins: frames.securityOrigins, blank: frames.blank }), hit);
  }

  /** The activation decision's view of a document index, with the grant and the origin of each frame now. */
  private async activation(tabId: number, origins: readonly string[], index: Map<number, DomInfo>) {
    const frames = await this.frames(tabId);
    return indexActivationView(index, { origins, frameOrigins: frames.securityOrigins, blank: frames.blank });
  }

  /**
   * The element sits in a form (inside a `<form>`, tied to one by its `form` attribute, or maybe
   * tied to one by the parser, which only the page could tell).
   */
  private inForm(index: Map<number, DomInfo>, backend: number): boolean {
    if (index.get(backend)?.attrs.has('form')) return true;
    if (indexActivationView(index, { origins: [], frameOrigins: new Map(), blank: new Set() }).parserFormOwners(backend).length > 0) return true;
    for (let node = index.get(backend)?.parent, depth = 0; node !== undefined && depth < 512; node = index.get(node)?.parent, depth += 1) {
      if (index.get(node)?.tag === 'FORM') return true;
    }
    return false;
  }

  /**
   * The element as it is now: its attributes over what the document read said about it (its hints,
   * the secret it sits in) and, with `deep`, the text below it.
   */
  private async current(tabId: number, target: RefTarget, known: DomInfo, deep = false): Promise<{ info: DomInfo; text: string }> {
    const { node } = await this.send<{ node: DomNode }>(tabId, 'DOM.describeNode', { backendNodeId: target.backend, ...(deep ? { depth: -1 } : {}) });
    const attrs = new Map<string, string>();
    const list = node.attributes ?? [];
    for (let i = 0; i + 1 < list.length; i += 2) attrs.set((list[i] as string).toLowerCase(), list[i + 1] as string);
    let text = '';
    const read = (child: DomNode) => {
      if (child.nodeType === 3) text += child.nodeValue ?? '';
      const block = BLOCK_TAGS.has(child.nodeName.toUpperCase());
      if (block) text += ' ';
      for (const inner of child.children ?? []) read(inner);
      if (block) text += ' ';
    };
    for (const child of node.children ?? []) read(child);
    return { info: { ...known, tag: node.nodeName.toUpperCase(), attrs }, text: text.replace(/\s+/g, ' ').trim() };
  }

  /**
   * What `type` reports once the text went in, read back from the element (never through script):
   *
   * - `value`: the text of an `<input>` or `<textarea>` as Chrome's accessibility tree gives it, the
   *   text nodes of any other editable; clipped by code points. Left out when the element is gone
   *   or can no longer be shown to hold no secret.
   * - `submitted`: false without `submit`. After Enter: true when the page cleared or removed the
   *   field; false when the field is in no form and kept its text. For a field in a form that kept
   *   its text it is left out: the debugger cannot ask the form whether it was valid, so the
   *   executor decides from whether a navigation began.
   *
   * Everything here runs after input reached the page, so a read that fails only leaves a field out.
   */
  private async typed(tabId: number, target: RefTarget, known: DomInfo, request: { text: string; submit: boolean }, inForm: boolean): Promise<{ value?: string; submitted?: boolean }> {
    let value: string | undefined;
    let gone = false;
    try {
      const control = known.tag === 'INPUT' || known.tag === 'TEXTAREA';
      const fresh = await this.current(tabId, target, known, !control);
      const { nodes } = await this.send<{ nodes: AXNode[] }>(tabId, 'Accessibility.getPartialAXTree', { backendNodeId: target.backend, fetchRelatives: false });
      const node = nodes.find((n) => n.backendDOMNodeId === target.backend);
      if (node && !node.ignored && fresh.info.tag === known.tag && !known.holdsSecret && !isSensitiveNode(fresh.info, nameOf(node))) {
        // Chrome leaves the value of an empty field out of the tree.
        const held = node.value?.value;
        const text = control ? (typeof held === 'string' ? held : held === undefined ? '' : undefined) : fresh.text;
        if (text !== undefined) {
          const chars = Array.from(text);
          value = chars.length > TYPED_VALUE_MAX ? chars.slice(0, TYPED_VALUE_MAX).join('') : text;
        }
      }
    } catch (error) {
      gone = error instanceof CdpFailure && error.code === 'internal' && GONE.test(error.detail);
    }
    const read = value !== undefined ? { value } : {};
    if (!request.submit) return { ...read, submitted: false };
    if (request.text.trim() !== '' && (gone || value?.trim() === '')) return { ...read, submitted: true };
    if (gone || value === undefined || inForm) return read;
    return { ...read, submitted: false };
  }

  /**
   * Postcondition checks on refs this adapter handed out: the element's state as the accessibility
   * tree gives it, and a field's text. Read only, with the methods the snapshot already uses. Text
   * and digest items are the page script's (see engine-router.ts) and are answered as unreadable.
   */
  private async observe(tabId: number, origins: string[], generation: number, items: ObserveItem[]): Promise<DriverResponse> {
    const frames = await this.frames(tabId);
    if (!origins.includes(frames.origins.get(frames.main) ?? '')) return fail('origin_not_granted');
    const held = this.refs.get(tabId);
    const state = held && held.generation === generation ? held : undefined;
    let index: Map<number, DomInfo> | undefined;
    const dom = async () => (index ??= await this.document(tabId, frames.main));
    const observations: Observation[] = [];
    for (const item of items) {
      if (item.kind === 'text') observations.push({ kind: 'text', found: null });
      else if (item.kind === 'digest') observations.push({ kind: 'digest', digest: null });
      else observations.push(await this.observeRef(tabId, item, state, frames, origins, dom));
    }
    return { ok: true, op: 'qgpObserve', url: frames.mainUrl, layout: '', observations };
  }

  private async observeRef(tabId: number, item: { kind: 'target' | 'value'; ref: string }, state: TabRefs | undefined, frames: Frames, origins: string[], dom: () => Promise<Map<number, DomInfo>>): Promise<Observation> {
    const { kind } = item;
    if (!state) return { kind, found: 'stale' };
    const target = state.byRef.get(item.ref);
    if (!target) return { kind, found: 'unknown' };
    if (!origins.includes(frames.origins.get(target.frame) ?? '')) return { kind, found: 'foreign' };
    let node: AXNode | undefined;
    try {
      const { nodes } = await this.send<{ nodes: AXNode[] }>(tabId, 'Accessibility.getPartialAXTree', { backendNodeId: target.backend, fetchRelatives: false });
      node = nodes.find((n) => n.backendDOMNodeId === target.backend);
    } catch (error) {
      if (error instanceof CdpFailure && error.code !== 'internal') throw error;
      return { kind, found: this.nodeError(error).code === 'element_not_found' ? 'gone' : 'unreadable' };
    }
    if (!node) return { kind, found: 'gone' };
    const ax = node;
    if (kind === 'target') {
      // Chrome still answers for a node the page took out of the document: the document says whether it is there.
      try {
        if (!(await dom()).has(target.backend)) return { kind, found: 'gone' };
      } catch (error) {
        if (error instanceof CdpFailure && error.code !== 'internal') throw error;
        return { kind, found: 'unreadable' };
      }
      const flag = (name: string): boolean | null => {
        const value = property(ax, name);
        return value === true || value === 'true' ? true : value === false || value === 'false' ? false : null;
      };
      return { kind, found: 'yes', visible: !ax.ignored && property(ax, 'hidden') !== true, enabled: property(ax, 'disabled') !== true, checked: flag('checked'), expanded: flag('expanded') };
    }
    try {
      const known = (await dom()).get(target.backend);
      // An element the document no longer lists cannot be shown to hold no secret.
      if (known === undefined || known.holdsSecret || isSensitiveNode(known, nameOf(ax))) return { kind, found: 'yes', sensitive: true };
      const control = known.tag === 'INPUT' || known.tag === 'TEXTAREA' || known.tag === 'SELECT';
      const fresh = await this.current(tabId, target, known, !control);
      if (fresh.info.tag !== known.tag || isSensitiveNode(fresh.info, nameOf(ax))) return { kind, found: 'yes', sensitive: true };
      const value = ax.value?.value;
      // Chrome leaves the value of an empty field out of the tree.
      const text = control ? (typeof value === 'string' ? value : value === undefined ? '' : undefined) : isEditableNode(known) ? fresh.text : undefined;
      if (text === undefined) return { kind, found: 'yes' };
      const chars = Array.from(text);
      return { kind, found: 'yes', value: chars.length > OBSERVED_VALUE_MAX ? chars.slice(0, OBSERVED_VALUE_MAX).join('') : text };
    } catch (error) {
      if (error instanceof CdpFailure && error.code !== 'internal') throw error;
      return { kind, found: 'unreadable' };
    }
  }

  private nodeError(error: unknown): CdpFailure {
    if (error instanceof CdpFailure && error.code !== 'internal') return error;
    const detail = error instanceof CdpFailure ? error.detail : '';
    return new CdpFailure(GONE.test(detail) ? 'element_not_found' : 'element_not_interactable', false);
  }

  /**
   * Scrolls the element into view (unless `scroll` is false) and checks that its centre is inside
   * the viewport and that a pointer there lands on the element itself (or a label for it), as the
   * Standard adapter does. Something else there is named (`blocked`).
   */
  /**
   * `hit`: the node a pointer at that point lands on, the element itself or one inside it. `at`: the
   * point of the document that was hit-tested; `x`/`y`: the same point in the viewport, where input
   * goes. Chrome's hit test takes whole pixels, so the centre is rounded there and not after: a
   * press half a pixel away could land on a sliver the hit test never saw.
   */
  private async reachable(tabId: number, target: RefTarget, scroll = true): Promise<{ x: number; y: number; at: { x: number; y: number }; hit: number }> {
    const { x, y, viewport } = await this.centre(tabId, target, scroll);
    // The quads are relative to the viewport; Chrome's hit test takes a point of the document, so the scroll offset is added.
    const pageX = viewport.pageX ?? 0;
    const pageY = viewport.pageY ?? 0;
    const at = { x: Math.round(x + pageX), y: Math.round(y + pageY) };
    const hit = await this.hitAt(tabId, at);
    // Nothing is at its centre: it lies outside what the window shows.
    if (hit === undefined) throw new CdpFailure('element_not_visible', false);
    if (hit !== target.backend) {
      const frames = await this.frames(tabId);
      const dom = await this.document(tabId, frames.main);
      if (!this.covers(dom, hit, target.backend)) throw await this.blocked(tabId, dom, hit, target.backend);
    }
    return { x: at.x - pageX, y: at.y - pageY, at, hit };
  }

  /** The node a pointer at this point of the document lands on; undefined when there is none. */
  private async hitAt(tabId: number, at: { x: number; y: number }): Promise<number | undefined> {
    try {
      const { backendNodeId } = await this.send<{ backendNodeId: number }>(tabId, 'DOM.getNodeForLocation', { ...at, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false });
      return backendNodeId;
    } catch (error) {
      if (error instanceof CdpFailure && error.code !== 'internal') throw error;
      return undefined;
    }
  }

  /** Scrolls the element into view (unless `scroll` is false) and returns the centre of its box, which must be inside the viewport. */
  private async centre(tabId: number, target: RefTarget, scroll = true): Promise<{ x: number; y: number; width: number; height: number; viewport: { clientWidth: number; clientHeight: number; pageX?: number; pageY?: number } }> {
    let quads: number[][];
    try {
      // Looking a box of a screenshot up must leave the page as that screenshot showed it.
      if (scroll) await this.send(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backend });
      ({ quads } = await this.send<{ quads: number[][] }>(tabId, 'DOM.getContentQuads', { backendNodeId: target.backend }));
    } catch (error) {
      throw this.nodeError(error);
    }
    const quad = quads.find((q) => q.length >= 8 && Math.abs((q[4] as number) - (q[0] as number)) * Math.abs((q[5] as number) - (q[1] as number)) >= 1);
    // No box: the element is not rendered.
    if (!quad) throw new CdpFailure('element_not_visible', false);
    const x = ((quad[0] as number) + (quad[2] as number) + (quad[4] as number) + (quad[6] as number)) / 4;
    const y = ((quad[1] as number) + (quad[3] as number) + (quad[5] as number) + (quad[7] as number)) / 4;
    const { cssLayoutViewport: viewport } = await this.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number; pageX?: number; pageY?: number } }>(tabId, 'Page.getLayoutMetrics');
    if (x < 0 || y < 0 || x > viewport.clientWidth || y > viewport.clientHeight) throw new CdpFailure('element_not_visible', false);
    return { x, y, width: Math.abs((quad[4] as number) - (quad[0] as number)), height: Math.abs((quad[5] as number) - (quad[1] as number)), viewport };
  }

  /**
   * Why a pointer at the element's centre lands on `hit` instead: what covers the element, or the
   * step only the person can do when what covers it shows one (blockers.ts). Only tag names and
   * attributes are read. A candidate for such a step counts only when Chrome gives it a box.
   */
  private async blocked(tabId: number, dom: Map<number, DomInfo>, hit: number, target: number): Promise<CdpFailure> {
    const above = new Set<number>();
    for (let node: number | undefined = target, depth = 0; node !== undefined && depth < 512; node = dom.get(node)?.parent, depth += 1) above.add(node);
    // The pointer lands on something around the element: the element itself takes no pointer input.
    if (above.has(hit)) return new CdpFailure('element_not_interactable', false);
    const chain: number[] = [];
    for (let node: number | undefined = hit, depth = 0; node !== undefined && !above.has(node) && depth < 512; node = dom.get(node)?.parent, depth += 1) chain.push(node);
    const nodeOf = (id: number): BlockerNode => {
      const info = dom.get(id);
      return { tag: info?.tag ?? '', attr: (name) => info?.attrs.get(name) ?? null };
    };
    // The covering subtree: everything below the highest node of the chain.
    const children = new Map<number, number[]>();
    for (const [id, info] of dom) {
      if (info.parent === undefined) continue;
      const list = children.get(info.parent);
      if (list) list.push(id);
      else children.set(info.parent, [id]);
    }
    const inside: number[] = [];
    for (let queue = [chain[chain.length - 1] as number]; queue.length > 0 && inside.length < BLOCKER_SCAN_MAX; ) {
      const id = queue.shift() as number;
      inside.push(id);
      queue.push(...(children.get(id) ?? []));
    }
    const shown: number[] = [];
    for (const id of inside.filter((node) => humanStepReason([nodeOf(node)]) !== undefined).slice(0, BLOCKER_MEASURE_MAX)) {
      try {
        const { quads } = await this.send<{ quads: number[][] }>(tabId, 'DOM.getContentQuads', { backendNodeId: id });
        if (quads.length > 0) shown.push(id);
      } catch (error) {
        // Not rendered, or gone: it is not what the person would have to deal with.
        if (!(error instanceof CdpFailure) || error.code !== 'internal') throw error;
      }
    }
    const reason = humanStepReason(shown.map(nodeOf));
    if (reason) return new BlockedFailure('human_step_required', { reason });
    return new BlockedFailure('element_obscured', { obscured_by_role: obscuredByRole(chain.map(nodeOf)) });
  }

  /** The node at the point is the element, inside it, or a label naming or wrapping it. */
  private covers(dom: Map<number, DomInfo>, hit: number, target: number): boolean {
    const ancestors = (id: number): number[] => {
      const list: number[] = [];
      for (let node: number | undefined = id, depth = 0; node !== undefined && depth < 512; node = dom.get(node)?.parent, depth += 1) list.push(node);
      return list;
    };
    const hitChain = ancestors(hit);
    if (hitChain.includes(target)) return true;
    const targetId = dom.get(target)?.attrs.get('id');
    const targetChain = ancestors(target);
    return hitChain.some((node) => {
      const info = dom.get(node);
      if (info?.tag !== 'LABEL') return false;
      return (targetId !== undefined && info.attrs.get('for') === targetId) || targetChain.includes(node);
    });
  }

  // ---------- Focus ----------

  /**
   * Where keyboard input would go now, from the `focused` state of the accessibility trees (they
   * see into shadow roots, open or closed): the focused node and its frame, a frame whose document
   * itself has focus, or the main document when no tree shows focus and no frame on the page could
   * hold it unseen. Null when a listed frame could not be read.
   */
  private async focus(tabId: number, origins: string[], frames: Frames): Promise<{ frame: string; node?: AXNode } | null> {
    const others = [...frames.origins.keys()].filter((id) => id !== frames.main);
    let documentFocus: string | null = null;
    let unread = others.length > MAX_FRAMES;
    for (const frame of [frames.main, ...others.slice(0, MAX_FRAMES)]) {
      let nodes: AXNode[];
      try {
        ({ nodes } = await this.send<{ nodes: AXNode[] }>(tabId, 'Accessibility.getFullAXTree', frame === frames.main ? {} : { frameId: frame }));
      } catch (error) {
        // A frame this session cannot read is skipped; if focus is there, nothing below finds it.
        if (frame === frames.main || !(error instanceof CdpFailure) || error.code !== 'internal') throw error;
        unread = true;
        continue;
      }
      const focused = nodes.filter(isFocused);
      const node = focused.find((n) => !isDocumentNode(n));
      if (node) return { frame, node };
      if (documentFocus === null && focused.length > 0) documentFocus = frame;
      // The main document itself has focus: no frame holds it.
      if (documentFocus === frames.main) return { frame: frames.main };
    }
    if (documentFocus !== null) return { frame: documentFocus };
    if (unread) return null;
    // No tree shows focus. In a tab that is not active (agent tabs open in the background) Chrome
    // does not mark the page itself focused, though a focused element is still marked. It also
    // shows nothing when focus is inside an out-of-process frame: such frames are missing from the frame tree and their trees cannot be read from here. The
    // DOM (closed shadow roots included) lists every frame owner, so the key goes to the main
    // document only when each one holds a same-process, same-origin, granted document. A blank or
    // `srcdoc` frame (an editor's iframe, an empty ad slot) is treated as same-origin with the frame
    // it sits in, as HTML has it inherit that origin.
    if (!this.framesAllReadable(await this.document(tabId, frames.main), frames, origins)) {
      throw new CdpFailure('origin_not_granted', false, '', FOCUS_MAY_BE_IN_FRAME);
    }
    return { frame: frames.main };
  }

  /**
   * Every frame owner on the page holds a document this session reads, same-origin with the granted
   * main page (blank and `srcdoc` frames through the frames they sit in).
   */
  private framesAllReadable(dom: Map<number, DomInfo>, frames: Frames, origins: string[]): boolean {
    const mainOrigin = frames.origins.get(frames.main) ?? null;
    for (const info of dom.values()) {
      if (isFrameOwner(info) && !holdsNoUnseenFocus(info, frames, mainOrigin, origins)) return false;
    }
    return true;
  }

  /**
   * Checks that keys may go where focus is: a granted page, focus in the main frame or a granted
   * same-process frame, not a sensitive field. Returns the focused node (undefined for a document
   * with no focused element); throws the refusal otherwise.
   */
  private async keyTarget(tabId: number, origins: string[], frames: Frames): Promise<number | undefined> {
    if (!origins.includes(frames.origins.get(frames.main) ?? '')) throw new CdpFailure('origin_not_granted', false);
    const focus = await this.focus(tabId, origins, frames);
    if (!focus) throw new CdpFailure('origin_not_granted', false, '', FOCUS_MAY_BE_IN_FRAME);
    if (!origins.includes(frames.origins.get(focus.frame) ?? '')) throw new CdpFailure('origin_not_granted', false);
    if (!focus.node) return undefined;
    const backend = focus.node.backendDOMNodeId;
    const info = backend === undefined ? undefined : (await this.document(tabId, frames.main)).get(backend);
    // A focused node the DOM read cannot place is treated like a secret field.
    if (info === undefined || isSensitiveNode(info, nameOf(focus.node))) throw new CdpFailure('sensitive_field', false);
    // Focus on a frame element means keys go into a document no tree here showed.
    if (isFrameOwner(info)) throw new CdpFailure('origin_not_granted', false, '', FOCUS_MAY_BE_IN_FRAME);
    return backend;
  }

  /**
   * Focus is on the element being typed into (and it is still allowed to receive keys). An element
   * of the main document is asked directly: Chrome marks it focused only while it is that
   * document's focused element, and it must still be no secret field and no frame, on a page still
   * in the grant. Anything else (an element in a frame, focus elsewhere, a read that failed) goes
   * through the full lookup over every frame, which refuses whatever it cannot place.
   */
  private async expectFocus(tabId: number, origins: string[], target: RefTarget, known: DomInfo): Promise<void> {
    const frames = await this.frames(tabId);
    if (target.frame === frames.main && origins.includes(frames.origins.get(frames.main) ?? '') && (await this.holdsFocus(tabId, target, known))) return;
    const focused = await this.keyTarget(tabId, origins, frames);
    if (focused !== target.backend) throw new CdpFailure('element_not_interactable', false);
  }

  /** The element's own accessibility node says it has focus, and it may still take keys. False when that cannot be shown. */
  private async holdsFocus(tabId: number, target: RefTarget, known: DomInfo): Promise<boolean> {
    try {
      const { nodes } = await this.send<{ nodes: AXNode[] }>(tabId, 'Accessibility.getPartialAXTree', { backendNodeId: target.backend, fetchRelatives: false });
      const node = nodes.find((n) => n.backendDOMNodeId === target.backend);
      if (!node || node.ignored || !isFocused(node)) return false;
      const { info } = await this.current(tabId, target, known);
      return !isSensitiveNode(info, nameOf(node)) && !isFrameOwner(info);
    } catch (error) {
      // A refusal, a timeout or a cancellation ends the command; a node Chrome cannot read is looked up the long way.
      if (error instanceof CdpFailure && error.code !== 'internal') throw error;
      return false;
    }
  }

  // ---------- Input ----------

  private async key(tabId: number, key: { key: string; code: string; keyCode: number; text?: string }, commands?: string[], modifiers: readonly PressModifier[] = []): Promise<void> {
    const bits = modifiers.reduce((sum, modifier) => sum | MODIFIER_BITS[modifier], 0);
    const base = { key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, nativeVirtualKeyCode: key.keyCode, ...(bits ? { modifiers: bits } : {}) };
    await this.dispatch(tabId, 'Input.dispatchKeyEvent', { ...base, type: key.text ? 'keyDown' : 'rawKeyDown', ...(key.text ? { text: key.text, unmodifiedText: key.text } : {}), ...(commands ? { commands } : {}) });
    await this.dispatch(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }

  private async hideHighlight(tabId: number): Promise<void> {
    if (this.overlay.has(tabId)) await this.send(tabId, 'Overlay.hideHighlight').catch(() => undefined);
  }

  // ---------- Scroll, select, extract, wait ----------

  /**
   * Turns the wheel at the element's centre, so the list or panel it sits in scrolls (a landmark
   * ref scrolls its region); `into_view` only brings it into view.
   */
  private async scroll(tabId: number, request: Extract<PageRequest, { op: 'scroll' }>): Promise<DriverResponse> {
    // Scrolling the window is the page script's.
    if (request.ref === undefined || request.generation === undefined) return fail('internal');
    const target = await this.target(tabId, request.origins, request.generation, request.ref, 'read');
    await this.axNode(tabId, target, 'read');
    if (request.direction === 'into_view') {
      try {
        await this.send(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: target.backend });
      } catch (error) {
        throw this.nodeError(error);
      }
      return { ok: true, op: 'scroll' };
    }
    const at = await this.centre(tabId, target);
    const share = request.amount === 'half' ? 0.5 : 0.9;
    const sign = request.direction === 'down' || request.direction === 'right' ? 1 : -1;
    const sideways = request.direction === 'left' || request.direction === 'right';
    // The scrolling container's size is not known here: a step never exceeds the target's own
    // size (the window's at most), so content is not skipped.
    const span = Math.max(WHEEL_SPAN_MIN, Math.min(sideways ? at.width : at.height, sideways ? at.viewport.clientWidth : at.viewport.clientHeight));
    const delta = Math.round(span * share * sign);
    await this.dispatch(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: sideways ? delta : 0, deltaY: sideways ? 0 : delta });
    return { ok: true, op: 'scroll' };
  }

  /** The accessibility tree of one frame, indexed. */
  private async tree(tabId: number, frame: string, frames: Frames): Promise<AxIndex> {
    const { nodes } = await this.send<{ nodes: AXNode[] }>(tabId, 'Accessibility.getFullAXTree', frame === frames.main ? {} : { frameId: frame });
    return indexAx(nodes);
  }

  private async extract(tabId: number, request: Extract<PageRequest, { op: 'extract' }>): Promise<DriverResponse> {
    const target = await this.target(tabId, request.origins, request.generation, request.ref, 'read');
    const shown = await this.axNode(tabId, target, 'read');
    const dom = await this.domIndex(tabId, target);
    const frames = await this.frames(tabId);
    const info = dom.get(target.backend);
    const ax = await this.tree(tabId, target.frame, frames);
    const node = ax.byBackend.get(target.backend);
    if (info === undefined || node === undefined) return fail('element_not_found');
    const mainRoot = target.frame === frames.main ? ax.root : (await this.tree(tabId, frames.main, frames)).root;
    const base = { ok: true as const, op: 'extract' as const, kind: request.kind, url: frames.mainUrl, title: nameOf({ name: mainRoot?.name }) };
    const maxChars = Math.max(1, request.maxChars);
    const secret = isSensitiveNode(info, nameOf(shown));
    const frameUrl = frames.urls.get(target.frame) ?? frames.mainUrl;
    let response: DriverResponse;
    switch (request.kind) {
      case 'text':
        response = secret ? { ...base, text: REDACTED, truncated: false } : { ...base, ...tidyLines(axText(ax, node, dom, true), maxChars) };
        break;
      case 'table': {
        // A field in a cell answers for the table it sits in (its own cell reads as redacted); a
        // table inside a secret editable is part of that field's value.
        const table = info.secretEditable ? { rows: [], truncated: false } : axTable(ax, node, dom, maxChars);
        // No table here: the same answer as for an element that is not there.
        if (!table) return fail('element_not_found');
        response = { ...base, ...table };
        break;
      }
      case 'links':
        response = secret ? { ...base, links: [], truncated: false } : { ...base, ...axLinks(ax, node, dom, frameUrl, maxChars) };
        break;
      case 'attr': {
        // The schema pairs `attr` with this kind; anything else is a request built another way.
        if (!request.attr) return fail('internal');
        const raw = info.attrs.get(request.attr);
        if (request.attr === 'href') {
          response = { ...base, value: webAddress(raw, frameUrl), truncated: false };
          break;
        }
        const value = raw === undefined ? null : flatten(raw);
        const limit = Math.min(maxChars, EXTRACT_HREF_MAX);
        response = { ...base, value: value === null ? null : cut(value, limit), truncated: value !== null && value.length > limit };
        break;
      }
    }
    // The page must not have moved to another site while it was read.
    const after = await this.frames(tabId);
    if (after.main !== frames.main || !request.origins.includes(after.origins.get(after.main) ?? '')) return fail('origin_not_granted');
    return response;
  }

  private async select(tabId: number, request: Extract<PageRequest, { op: 'select' }>): Promise<DriverResponse> {
    const target = await this.target(tabId, request.origins, request.generation, request.ref);
    const ax = await this.axNode(tabId, target);
    const index = await this.domIndex(tabId, target);
    const dom = index.get(target.backend);
    if (dom === undefined || isSensitiveNode(dom, nameOf(ax))) return fail('sensitive_field');
    if (dom.tag === 'SELECT') return this.selectNative(tabId, request, target, dom);
    const role = roleOf(ax);
    if (role !== 'combobox' && role !== 'listbox') return fail('element_not_interactable');
    const frames = await this.frames(tabId);
    const look = async () => {
      const tree = await this.tree(tabId, target.frame, frames);
      const node = tree.byBackend.get(target.backend);
      return node ? ariaOptions(tree, node, dom, await this.document(tabId, frames.main)) : [];
    };
    let options = await look();
    const opened = options.length === 0;
    if (opened) {
      // Opening is a click on the dropdown: where every choice here waits for the person, so does that.
      if (request.confirm === true && request.approved === undefined) return { ok: true, op: 'select', needApproval: true };
      // Closed: open it the way a person does, then give its options a moment to appear.
      await this.click(tabId, target, request.origins);
      for (const until = this.now() + OPTIONS_WAIT_MS; ; ) {
        options = await look();
        if (pickOption(options, request) || this.now() >= until) break;
        await this.pause(tabId, POLL_MS);
      }
    }
    const option = pickOption(options, request);
    if (!option) return fail('element_not_found');
    if (option.disabled) return fail('element_disabled');
    const value = cut(option.label, SELECT_VALUE_MAX);
    // Not pressed: the person is asked about the label the option really carries.
    if (choiceNeedsApproval(option.label, value, request)) return { ok: true, op: 'select', needApproval: true, label: value, ...(opened ? { opened } : {}) };
    await this.click(tabId, { backend: option.backend, frame: target.frame }, request.origins);
    return { ok: true, op: 'select', value };
  }

  /**
   * A native `<select>`. A list box shows its options, so the option is clicked. A dropdown draws
   * its options outside the page, where no pointer event reaches: the option's label is typed
   * while the dropdown has focus, which is how a person jumps to an option. Where typing stops on
   * another option (one label starts like another), the arrow keys step from there to the wanted
   * one; where an arrow key would open the menu instead (macOS), the first letter is pressed again
   * after the type-ahead window, which moves to the next option starting with it. The value Chrome reports afterwards must be that option, or the outcome is reported as
   * unknown. Chrome reports the label only, so an option whose label another option shares
   * cannot be told apart and is refused before any key.
   *
   * The keys choose every option they stop on, and the page hears each as a change. So a
   * dropdown that holds another option named like a high-risk action is refused before any key:
   * the person was asked about the wanted option only. The wanted option itself is judged by its
   * own label before any click or key, however the agent named it.
   */
  private async selectNative(tabId: number, request: Extract<PageRequest, { op: 'select' }>, target: ActionTarget, dom: DomInfo): Promise<DriverResponse> {
    let subtree: DomNode;
    try {
      ({ node: subtree } = await this.send<{ node: DomNode }>(tabId, 'DOM.describeNode', { backendNodeId: target.backend, depth: -1 }));
    } catch (error) {
      throw this.nodeError(error);
    }
    const options = nativeOptions(subtree);
    const option = pickOption(options, request);
    if (!option) return fail('element_not_found');
    if (option.disabled) return fail('element_disabled');
    const value = cut(option.label, SELECT_VALUE_MAX);
    const waits = choiceNeedsApproval(option.label, value, request);
    if (dom.attrs.has('multiple') || Number(dom.attrs.get('size') ?? 0) > 1) {
      if (waits) return { ok: true, op: 'select', needApproval: true, label: value };
      await this.click(tabId, { backend: option.backend, frame: target.frame }, request.origins);
      return { ok: true, op: 'select', value };
    }
    const chosen = async (): Promise<string | undefined> => {
      const { nodes } = await this.send<{ nodes: AXNode[] }>(tabId, 'Accessibility.getPartialAXTree', { backendNodeId: target.backend, fetchRelatives: false });
      const held = nodes.find((n) => n.backendDOMNodeId === target.backend)?.value?.value;
      return typeof held === 'string' ? flatten(held) : undefined;
    };
    // The keys skip disabled options, as they do for a person.
    const steps = options.filter((item) => !item.disabled);
    const stepOf = (label: string | undefined) => {
      const at = steps.findIndex((item) => item.label === label);
      return at >= 0 && steps.findIndex((item, i) => i !== at && item.label === label) < 0 ? at : -1;
    };
    const wanted = stepOf(option.label);
    if (wanted < 0 || steps[wanted] !== option) {
      throw new CdpFailure('element_not_interactable', false, '', 'Another option of this dropdown has the same label, so the debugger cannot tell which one is chosen');
    }
    if ((await chosen()) === option.label) return { ok: true, op: 'select', value };
    if (waits) return { ok: true, op: 'select', needApproval: true, label: value };
    if (steps.some((item) => item !== option && isHighRiskName(item.label))) {
      throw new CdpFailure('element_not_interactable', false, '', 'The keyboard would pass an option of this dropdown that needs the person’s confirmation; ask the person to choose');
    }
    await this.reachable(tabId, target);
    // Focusing a dropdown in a same-site frame moves focus out of the top document; the input
    // watcher must not take that for the person stepping into the frame.
    if (target.childFrame) this.dispatching.set(tabId, this.now() + DISPATCH_GRACE_MS);
    await this.send(tabId, 'DOM.focus', { backendNodeId: target.backend });
    for (const char of Array.from(option.label)) {
      // Every key goes to the dropdown itself, or not at all.
      await this.expectFocus(tabId, request.origins, target, dom);
      await this.dispatch(tabId, 'Input.dispatchKeyEvent', { type: 'char', text: char, unmodifiedText: char });
    }
    // Another option may share the start of this label: only the value Chrome reports counts.
    let held = await chosen();
    const first = Array.from(option.label)[0];
    const arrowsOpen = this.deps.arrowsOpenDropdown ?? platformArrowsOpenDropdown();
    if (held !== option.label && arrowsOpen && first !== undefined) {
      // Typing stopped on another option starting the same way; repeating the first letter
      // cycles through the options that start with it.
      const sharing = steps.filter((item) => item.label.toLowerCase().startsWith(first.toLowerCase())).length;
      await this.pause(tabId, TYPEAHEAD_RESET_MS);
      for (let press = 0; press < sharing && held !== option.label; press += 1) {
        await this.expectFocus(tabId, request.origins, target, dom);
        await this.dispatch(tabId, 'Input.dispatchKeyEvent', { type: 'char', text: first, unmodifiedText: first });
        held = await chosen();
      }
    }
    if (held !== option.label && !arrowsOpen) {
      const from = stepOf(held);
      if (from < 0 || Math.abs(wanted - from) > SELECT_MAX_STEPS) throw new CdpFailure('internal', false, 'the dropdown did not settle on the option');
      const arrow = wanted > from ? KEYS.ArrowDown : KEYS.ArrowUp;
      for (let step = Math.abs(wanted - from); step > 0; step -= 1) {
        await this.expectFocus(tabId, request.origins, target, dom);
        await this.key(tabId, arrow);
      }
      held = await chosen();
    }
    if (held !== option.label) throw new CdpFailure('internal', false, 'the dropdown did not settle on the option');
    return { ok: true, op: 'select', value };
  }

  /**
   * Waits for an element of a debugger snapshot to become visible or to go away, by asking Chrome
   * for its accessibility node again until the time is up. The text and quiet-page conditions are
   * the page script's.
   */
  private async waitRef(tabId: number, request: Extract<PageRequest, { op: 'waitFor' }>): Promise<DriverResponse> {
    if (request.ref === undefined || request.generation === undefined || (request.until !== 'ref_visible' && request.until !== 'ref_gone')) return fail('internal');
    const until = this.now() + request.timeoutMs;
    for (;;) {
      const target = await this.target(tabId, request.origins, request.generation, request.ref, 'read');
      let visible: boolean;
      try {
        const { nodes } = await this.send<{ nodes: AXNode[] }>(tabId, 'Accessibility.getPartialAXTree', { backendNodeId: target.backend, fetchRelatives: false });
        const node = nodes.find((n) => n.backendDOMNodeId === target.backend);
        visible = node !== undefined && !node.ignored && property(node, 'hidden') !== true;
      } catch (error) {
        // A refusal, a timeout or a cancellation ends the wait; a node Chrome no longer knows is gone.
        if (!(error instanceof CdpFailure) || error.code !== 'internal') throw error;
        visible = false;
      }
      if (visible === (request.until === 'ref_visible')) return { ok: true, op: 'waitFor', met: true };
      if (this.now() >= until) return { ok: true, op: 'waitFor', met: false };
      await this.pause(tabId, Math.min(POLL_MS, Math.max(0, until - this.now())));
    }
  }

  /** A short wait between two looks at the page, ended at once when the command is cancelled. */
  private pause(tabId: number, ms: number): Promise<void> {
    const signal = this.runs.get(tabId)?.signal;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new CdpFailure('timeout', false, 'command aborted'));
      const onAbort = () => {
        clearTimeout(timer);
        reject(new CdpFailure('timeout', false, 'command aborted'));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ---------- Snapshot ----------

  /**
   * The page as one read gives it: its frames, its document, and the accessibility tree of the main
   * frame and of every granted frame Chrome can read here. Null when the page is not in the grant.
   */
  private async pageTrees(tabId: number, origins: string[], generation: number) {
    const frames = await this.frames(tabId);
    if (!origins.includes(frames.origins.get(frames.main) ?? '')) return null;
    // The two reads do not depend on each other: both go out at once.
    const [dom, mainTree] = await Promise.all([this.document(tabId, frames.main), this.send<{ nodes: AXNode[] }>(tabId, 'Accessibility.getFullAXTree')]);
    const trees = new Map<string, AXNode[]>();
    trees.set(frames.main, mainTree.nodes);
    const granted = new Set([...frames.origins].filter(([, origin]) => origin !== null && origins.includes(origin)).map(([id]) => id));
    for (const frame of granted) {
      if (frame === frames.main || trees.size > MAX_FRAMES) continue;
      try {
        trees.set(frame, (await this.send<{ nodes: AXNode[] }>(tabId, 'Accessibility.getFullAXTree', { frameId: frame })).nodes);
      } catch (error) {
        // An out-of-process frame cannot be read through this tab's session: it is left out.
        if (error instanceof CdpFailure && error.code !== 'internal') throw error;
      }
    }
    const state = this.refsFor(tabId, generation);
    const refFor = (backend: number, frame: string, container = false): string => {
      const known = state.byBackend.get(backend);
      if (known) return known;
      const ref = `e${state.next++}`;
      state.byBackend.set(backend, ref);
      state.byRef.set(ref, { backend, frame, ...(container ? { container: true } : {}) });
      return ref;
    };
    return { frames, dom, trees, granted, state, refFor };
  }

  /**
   * The one control a recipe step's locator names (recipes/locator.ts), with its ref. The same
   * reads as a snapshot and the same rules about what may be read; no text is written.
   */
  private async locateControl(tabId: number, origins: string[], generation: number, locator: Locator): Promise<DriverResponse> {
    const page = await this.pageTrees(tabId, origins, generation);
    if (!page) return fail('origin_not_granted');
    const { frames, dom, trees, granted, state, refFor } = page;
    const items = collectAxItems({
      trees,
      mainFrame: frames.main,
      dom,
      grantedFrames: granted,
      baseUrl: frames.mainUrl,
      text: false,
      refFor,
      landmarkRef: (backend) => {
        const ref = state.byBackend.get(backend);
        return ref !== undefined && state.byRef.get(ref)?.container ? ref : undefined;
      },
    });
    addHints(items);
    const located = locate(items, locator);
    // The page must not have moved to another site while it was read.
    const after = await this.frames(tabId);
    if (!origins.includes(after.origins.get(after.main) ?? '')) return fail('origin_not_granted');
    if (!located.ok) {
      if ('refused' in located) return fail(located.refused === 'sensitive' ? 'sensitive_field' : 'element_not_interactable');
      return { ok: true, op: 'locateControl', found: false, drift: located.drift, candidates: located.candidates };
    }
    const { ref, role, name, state: shown } = located.item;
    if (ref === undefined) return fail('internal');
    return { ok: true, op: 'locateControl', found: true, ref, role, name, state: shown };
  }

  /**
   * A structured observation (observation.ts): the same reads and items as an interactive
   * snapshot, its controls as typed elements. Refs are handed out exactly as a snapshot hands
   * them out; what a later `delta` compares with is not touched.
   */
  private async observeControls(tabId: number, origins: string[], generation: number, maxElements: number): Promise<DriverResponse> {
    const page = await this.pageTrees(tabId, origins, generation);
    if (!page) return fail('origin_not_granted');
    const { frames, dom, trees, granted, state, refFor } = page;
    const items = collectAxItems({
      trees,
      mainFrame: frames.main,
      dom,
      grantedFrames: granted,
      baseUrl: frames.mainUrl,
      text: false,
      refFor,
      landmarkRef: (backend) => {
        const ref = state.byBackend.get(backend);
        return ref !== undefined && state.byRef.get(ref)?.container ? ref : undefined;
      },
    });
    const observed = observeAxItems(items, dom, maxElements);
    // The page must not have moved to another site while it was read.
    const after = await this.frames(tabId);
    if (!origins.includes(after.origins.get(after.main) ?? '')) return fail('origin_not_granted');
    return { ok: true, op: 'observe', ...observed, url: frames.mainUrl, title: titleOf(trees, frames.main) };
  }

  private async snapshot(tabId: number, origins: string[], generation: number, maxChars: number, modes?: ModeRequest): Promise<DriverResponse> {
    const page = await this.pageTrees(tabId, origins, generation);
    if (!page) return fail('origin_not_granted');
    const { frames, dom, trees, granted, state, refFor } = page;
    let written: { text: string; title: string; mode?: OutlineMode; deltaFallback?: true };
    if (modes === undefined) {
      written = formatOutline({ trees, mainFrame: frames.main, dom, grantedFrames: granted, maxChars, refFor });
    } else {
      const scope = modes.scope === undefined ? undefined : state.byRef.get(modes.scope);
      // A scope must be a ref of this generation, in a frame that is still granted and readable here.
      if (modes.scope !== undefined && (!scope || !trees.has(scope.frame) || !dom.has(scope.backend))) return fail('element_not_found');
      const items = collectAxItems({
        trees,
        mainFrame: frames.main,
        dom,
        grantedFrames: granted,
        baseUrl: frames.mainUrl,
        text: modes.mode === 'full' || modes.mode === 'read' || modes.mode === 'outline',
        scope,
        refFor,
        landmarkRef: (backend) => {
          const ref = state.byBackend.get(backend);
          return ref !== undefined && state.byRef.get(ref)?.container ? ref : undefined;
        },
      });
      const lines = modes.mode === 'full' ? 'full' : modes.mode === 'read' || modes.mode === 'outline' ? undefined : 'interactive';
      // Measuring is one call per item, so it happens only when the result depends on it.
      if (lines !== undefined && (modes.viewportOnly || overflows(items, lines, maxChars))) await this.measure(tabId, items);
      const title = titleOf(trees, frames.main);
      const result = render(items, state.baseline, { mode: modes.mode, maxChars, viewportOnly: modes.viewportOnly, scope: modes.scope, url: frames.mainUrl, title });
      state.baseline = result.baseline;
      written = { text: result.text, title, mode: result.mode, ...(result.deltaFallback ? { deltaFallback: true } : {}) };
    }
    // The page must not have moved to another site while it was read.
    const after = await this.frames(tabId);
    if (!origins.includes(after.origins.get(after.main) ?? '')) return fail('origin_not_granted');
    return {
      ok: true,
      op: 'snapshot',
      text: written.text,
      url: frames.mainUrl,
      title: written.title,
      ...(written.mode !== undefined ? { mode: written.mode } : {}),
      ...(written.deltaFallback ? { deltaFallback: true } : {}),
    };
  }

  /**
   * Marks the items that are on screen right now, a few at a time and at most `MAX_MEASURED` of
   * them (the rest count as off screen). An item that is not rendered, or is gone by now, is off
   * screen; a refusal, a timeout or a cancellation ends the snapshot.
   */
  private async measure(tabId: number, items: OutlineItem[]): Promise<void> {
    const targets = items.filter((item) => item.node !== undefined).slice(0, MAX_MEASURED);
    if (targets.length === 0) return;
    const { cssVisualViewport: view } = await this.send<{ cssVisualViewport: Viewport }>(tabId, 'Page.getLayoutMetrics');
    let next = 0;
    const measureNext = async () => {
      while (next < targets.length) {
        const item = targets[next++] as OutlineItem;
        try {
          const { quads } = await this.send<{ quads: number[][] }>(tabId, 'DOM.getContentQuads', { backendNodeId: item.node });
          item.inViewport = quads.some((quad) => {
            if (quad.length < 8) return false;
            const xs = [quad[0], quad[2], quad[4], quad[6]] as number[];
            const ys = [quad[1], quad[3], quad[5], quad[7]] as number[];
            return Math.max(...xs) > 0 && Math.max(...ys) > 0 && Math.min(...xs) < view.clientWidth && Math.min(...ys) < view.clientHeight;
          });
        } catch (error) {
          if (!(error instanceof CdpFailure) || error.code !== 'internal') throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(QUAD_CONCURRENCY, targets.length) }, measureNext));
  }

  // ---------- Screenshot ----------

  /**
   * Measures what to black out, captures, measures again. The two measurements must match (same
   * scroll position, viewport, fields and boxes, every box found); otherwise it tries once more and
   * then refuses, so an image is never returned with boxes taken from a different layout.
   */
  private async screenshot(tabId: number, origins: string[], generation?: number): Promise<DriverResponse> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const frames = await this.frames(tabId);
      if (!origins.includes(frames.origins.get(frames.main) ?? '')) return fail('origin_not_granted');
      const before = await this.layout(tabId, frames, origins);
      const { data } = await this.send<{ data: string }>(tabId, 'Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
      // A navigation while capturing could have put another site in the picture.
      const after = await this.frames(tabId);
      if (after.main !== frames.main || !origins.includes(after.origins.get(after.main) ?? '')) return fail('origin_not_granted');
      // Geometry was asked for: where the refs are, measured between the capture and the second
      // layout, so they belong to the layout the two measurements agree on.
      const refs = generation === undefined || !before ? undefined : await this.refBoxes(tabId, this.refs.get(tabId), generation, after, origins, new Set(before.targets), before.view);
      const again = await this.layout(tabId, after, origins);
      if (before && again && before.key === again.key) return this.encode(data, again, generation === undefined ? undefined : { refs: refs ?? null });
    }
    return fail('internal');
  }

  /**
   * Blacks the boxes out and encodes. With `wanted`, the capture's geometry comes along, but only
   * what was measured: no geometry at all when the pixel ratio cannot be shown or the viewport is
   * pinch-zoomed, and no ref boxes when the page has more refs than are measured.
   */
  private async encode(data: string, layout: Layout, wanted?: { refs: RefBox[] | null }): Promise<DriverResponse> {
    const image = await this.deps.codec.decode(data);
    try {
      const source = { width: image.width, height: image.height };
      const measured = measurePixelRatio(source, layout.view);
      // Without a measured ratio the boxes go where the image's width over the viewport's puts them.
      const redact = quadsToRects(layout.quads, measured ?? (layout.view.width > 0 ? image.width / layout.view.width : 1), image);
      const fitted = await fitScreenshotStep(this.deps.codec, image, redact);
      if (!fitted) return fail('internal');
      const shot = { ok: true, op: 'screenshot', data: bytesToBase64(fitted.bytes) } as const;
      if (!wanted || !measured || !isPlainViewport(layout.view)) return shot;
      const size = { width: fitted.width, height: fitted.height };
      const refs = wanted.refs?.flatMap(({ ref, box }) => {
        const normalized = cssToNormalized(box, source, measured);
        return normalized ? [{ ref, box: normalized }] : [];
      });
      return {
        ...shot,
        geometry: { digest: await sha256Hex(fitted.bytes), source, image: size, view: layout.view, pixelRatio: measured, masks: scaledRects(redact, fitted.scale, size), ...(refs ? { refs } : {}) },
      };
    } finally {
      image.close?.();
    }
  }

  /** The visible viewport right now, as Chrome reports it. */
  private async viewport(tabId: number): Promise<ViewportMetrics> {
    const { cssVisualViewport: css, visualViewport: device } = await this.send<{ cssVisualViewport: Viewport; visualViewport?: { clientWidth?: number; clientHeight?: number } }>(tabId, 'Page.getLayoutMetrics');
    return {
      width: css.clientWidth,
      height: css.clientHeight,
      scrollX: css.pageX,
      scrollY: css.pageY,
      ...(typeof css.scale === 'number' ? { pageScale: css.scale } : {}),
      ...(typeof css.zoom === 'number' ? { zoom: css.zoom } : {}),
      ...(typeof device?.clientWidth === 'number' && typeof device.clientHeight === 'number' ? { deviceWidth: device.clientWidth, deviceHeight: device.clientHeight } : {}),
    };
  }

  /**
   * Where the elements with a ref of this generation are on screen: only elements that take input
   * (no landmarks), in frames the grant covers, and none of the `hidden` nodes (what a screenshot
   * blacks out). An element that is not rendered, gone or off screen has no box. Null when the page
   * has more refs than are measured, so a missing box is never taken for a missing element.
   */
  private async refBoxes(tabId: number, state: TabRefs | undefined, generation: number, frames: Frames, origins: string[], hidden: ReadonlySet<number>, view: ViewportMetrics): Promise<RefBox[] | null> {
    if (!state || state.generation !== generation) return [];
    const targets = [...state.byRef].filter(([, target]) => !target.container && !hidden.has(target.backend) && origins.includes(frames.origins.get(target.frame) ?? ''));
    if (targets.length > MAX_MEASURED) return null;
    const boxes: Array<EdgeBox | null> = new Array<EdgeBox | null>(targets.length).fill(null);
    let next = 0;
    const measure = async () => {
      while (next < targets.length) {
        const at = next++;
        try {
          const { quads } = await this.send<{ quads: number[][] }>(tabId, 'DOM.getContentQuads', { backendNodeId: (targets[at] as [string, RefTarget])[1].backend });
          const bounds = quadsBounds(quads);
          boxes[at] = bounds && clipBox(bounds, view);
        } catch (error) {
          // Not rendered, or gone by now: no box. A refusal, a timeout or a cancellation ends the command.
          if (!(error instanceof CdpFailure) || error.code !== 'internal') throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(QUAD_CONCURRENCY, targets.length) }, measure));
    return targets.flatMap(([ref], at) => {
      const box = boxes[at];
      return box ? [{ ref, box }] : [];
    });
  }

  // ---------- Visual target ----------

  /**
   * Which element a box drawn on a screenshot names. The box is only compared with the boxes of
   * elements that already have a ref, measured now; it is never used as a place to click, and no
   * ref is made for it. The viewport must be the one the screenshot showed, before and after the
   * measuring. The one element the box fits (see `pickTarget`) must still exist, be enabled, be no
   * secret field, sit in a granted frame, and be what a pointer at its own centre would reach,
   * without scrolling. Anything else is a refusal that says why.
   */
  private async locate(tabId: number, origins: string[], generation: number, box: EdgeBox, view: ViewportMetrics): Promise<DriverResponse> {
    const refuse = (outcome: LocateRefusal): DriverResponse => ({ ok: true, op: 'locate', outcome });
    const frames = await this.frames(tabId);
    if (!origins.includes(frames.origins.get(frames.main) ?? '')) return fail('origin_not_granted');
    const state = this.refs.get(tabId);
    if (!state || state.generation !== generation) return refuse('stale_capture');
    const [dom, now] = await Promise.all([this.document(tabId, frames.main), this.viewport(tabId)]);
    if (!sameViewport(now, view)) return refuse('stale_capture');
    const boxes = await this.refBoxes(tabId, state, generation, frames, origins, new Set(this.redactionTargets(dom, frames, origins)), now);
    // More refs than are measured: that the box fits one element only cannot be shown.
    if (boxes === null) return refuse('ambiguous');
    const picked = pickTarget(box, boxes);
    if (picked.outcome !== 'resolved') return refuse(picked.outcome);
    const refused = (error: unknown, outcome: LocateRefusal): DriverResponse => {
      if (!(error instanceof CdpFailure)) throw error;
      if (error.code === 'element_not_interactable' || error.code === 'element_disabled' || error.code === 'element_not_visible' || error.code === 'element_obscured' || error.code === 'human_step_required') return refuse(outcome);
      if (error.code === 'element_not_found') return refuse('stale_capture');
      throw error;
    };
    let target: ActionTarget;
    let described: { role: string; name: string; sensitive: boolean };
    try {
      target = await this.target(tabId, origins, generation, picked.ref);
      ({ described } = await this.describe(tabId, target));
    } catch (error) {
      return refused(error, 'not_interactable');
    }
    if (described.sensitive) return refuse('masked');
    try {
      await this.reachable(tabId, target, false);
    } catch (error) {
      return refused(error, 'covered');
    }
    // The page must not have moved while it was measured.
    if (!sameViewport(await this.viewport(tabId), view)) return refuse('stale_capture');
    return { ok: true, op: 'locate', outcome: 'resolved', ref: picked.ref, role: described.role, name: described.name };
  }

  /** The boxes to black out right now, or null when one of them could not be measured. */
  private async layout(tabId: number, frames: Frames, origins: string[]): Promise<Layout | null> {
    const [dom, view] = await Promise.all([this.document(tabId, frames.main), this.viewport(tabId)]);
    const targets = this.redactionTargets(dom, frames, origins);
    if (targets.length > MAX_REDACTIONS) throw new CdpFailure('internal', false, 'too many areas to black out');
    // Measured a few at a time; the results keep the order of `targets`, which the two measurements are compared by.
    const measured: Array<number[][] | null> = new Array<number[][] | null>(targets.length).fill(null);
    let untrusted = false;
    let next = 0;
    const measure = async () => {
      while (next < targets.length && !untrusted) {
        const at = next++;
        try {
          measured[at] = (await this.send<{ quads: number[][] }>(tabId, 'DOM.getContentQuads', { backendNodeId: targets[at] })).quads;
        } catch (error) {
          // A refusal, a timeout or a cancellation ends the screenshot (and the other measurements).
          const ended = !(error instanceof CdpFailure) || error.code !== 'internal';
          // Not rendered: nothing to hide. Any other failure (the node went away, ...) means this measurement cannot be trusted.
          if (ended || !NO_BOX.test(error.detail)) untrusted = true;
          if (ended) throw error;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(QUAD_CONCURRENCY, targets.length) }, measure));
    if (untrusted) return null;
    const quads = measured.flatMap((found) => found ?? []);
    return { key: JSON.stringify([view.scrollX, view.scrollY, view.width, view.height, view.pageScale ?? null, view.zoom ?? null, targets, quads]), quads, targets, view };
  }

  /**
   * Every sensitive field, and every frame that cannot be redacted field by field: a frame is left
   * visible only when it shows the main frame's origin, that origin is granted, and Chrome returned
   * its document here (so its fields are in this list too). Cross-origin and out-of-process frames,
   * granted or not, are blacked out whole.
   */
  private redactionTargets(dom: Map<number, DomInfo>, frames: Frames, origins: string[]): number[] {
    const mainOrigin = frames.origins.get(frames.main) ?? null;
    const targets: number[] = [];
    for (const [backend, info] of dom) {
      const field = info.tag === 'INPUT' || info.tag === 'TEXTAREA' || info.tag === 'SELECT' || info.attrs.has('contenteditable') || isTextEntryNode(info);
      if (field && isSensitiveNode(info)) {
        targets.push(backend);
      } else if (isFrameOwner(info) && !ownsReadableFrame(info, frames, mainOrigin, origins)) {
        targets.push(backend);
      }
    }
    return targets;
  }
}
