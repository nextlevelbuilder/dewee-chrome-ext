/**
 * Picks the adapter for each page request. Standard (the bundled page script) is always there;
 * Advanced (the debugger) only in the Advanced build and only while the person has it turned on.
 *
 * - Refs belong to the adapter whose snapshot handed them out (per tab and generation). A ref is
 *   never resolved by the other adapter: when the engine changes, the executor gets `stale_ref`,
 *   moves the generation and snapshots again.
 * - When Chrome refuses to attach (DevTools or another debugger holds the tab), snapshot and press
 *   use Standard if the person allowed fallback, the command is not cancelled and the local policy
 *   still allows it. An attach ended by Pause, Stop, revoke, expiry or opt-out never falls back. A `describe` of a debugger ref then answers
 *   `stale_ref`, and so does `clickOrDescribe` while no input has gone out; the executor starts
 *   every click and type with one of them, so the agent snapshots again and gets Standard refs. A
 *   later step of the same command that cannot attach (highlight, click, type) ends with
 *   `debugger_unavailable`, as does any command without fallback. Screenshots never fall back,
 *   and neither does looking up what a box on a screenshot names (`locate`).
 * - `locateControl` (a recipe step's target) and `observe` (a structured observation) are routed
 *   like a snapshot: they hand out refs, so those refs belong to the adapter that answered.
 * - Hover, select, extract, and a scroll or wait that names a ref follow the ref's adapter the same way.
 * - Scrolling the window, waiting for text or a quiet page, the focused element and the input watcher
 *   always use Standard.
 * - Postcondition checks (`qgpObserve`) read text and digests with Standard and the state of a
 *   debugger ref with the debugger. They never attach a debugger for refs Standard handed out.
 */
import type { BrowserApi } from './chrome-api';
import type { DriverErrorCode, DriverRequest, DriverResponse, PageDriver } from './adapters/page-driver';
import type { HistoryOp } from './protocol';

export interface DebuggerPrefs {
  /** The person turned the debugger on for this device session. */
  enabled: boolean;
  /** Use Standard for snapshot and press when the debugger cannot attach (ref actions then re-snapshot). */
  fallback: boolean;
}

/** The Advanced adapter as the router sees it (see adapters/cdp/cdp-adapter.ts). */
export interface AdvancedEngine extends PageDriver {
  prepare(tabId: number): Promise<DriverErrorCode | null>;
  /** The local policy for the tab right now: null when allowed, otherwise the refusal. */
  policy(tabId: number): Promise<DriverErrorCode | null>;
  release(tabId: number): Promise<void>;
  forget(tabId: number): void;
  forceDetach(tabId: number): Promise<void>;
  detachAll(): Promise<void>;
  isDispatching(tabId: number): boolean;
  /** Tabs the debugger is attached to right now. */
  readonly attachedTabs: number[];
}

type Engine = 'standard' | 'cdp';

const fail = (code: DriverErrorCode): DriverResponse => ({ ok: false, code });

export class EngineRouter implements BrowserApi {
  private readonly issued = new Map<number, { generation: number; engine: Engine }>();

  constructor(
    private readonly standard: BrowserApi,
    private readonly prefs: () => DebuggerPrefs,
    private readonly cdp?: AdvancedEngine,
  ) {}

  get advancedAvailable(): boolean {
    return this.cdp !== undefined;
  }

  get attachedTabs(): number[] {
    return this.cdp?.attachedTabs ?? [];
  }

  createTab(): Promise<number> {
    return this.standard.createTab();
  }

  updateTab(tabId: number, url: string): Promise<void> {
    return this.standard.updateTab(tabId, url);
  }

  removeTab(tabId: number): Promise<void> {
    return this.standard.removeTab(tabId);
  }

  getTab(tabId: number) {
    return this.standard.getTab(tabId);
  }

  onTabStatus(tabId: number, listener: (status: string) => void): () => void {
    return this.standard.onTabStatus?.(tabId, listener) ?? (() => undefined);
  }

  history(tabId: number, op: HistoryOp): Promise<boolean> {
    return this.standard.history(tabId, op);
  }

  hasHostPermission(origin: string): Promise<boolean> {
    return this.standard.hasHostPermission(origin);
  }

  /** Engine that handed out the refs of this generation; Standard when none did. */
  engineFor(tabId: number, generation: number): Engine {
    const issued = this.issued.get(tabId);
    return issued && issued.generation === generation ? issued.engine : 'standard';
  }

  async run(tabId: number, request: DriverRequest, signal?: AbortSignal): Promise<DriverResponse> {
    const cdp = this.cdp;
    const prefs = this.prefs();
    switch (request.op) {
      case 'screenshot':
        if (!cdp || !prefs.enabled) return fail('unsupported_capability');
        return cdp.run(tabId, request, signal);
      case 'locate':
        // A box of a screenshot is matched against debugger refs only; both exist only with the debugger on.
        if (!cdp || !prefs.enabled) return fail('unsupported_capability');
        // The refs of this generation came from the page script: the agent snapshots and captures again.
        if (this.engineFor(tabId, request.generation) !== 'cdp') return { ok: true, op: 'locate', outcome: 'stale_capture' };
        return cdp.run(tabId, request, signal);
      // A recipe step's `locateControl` and a structured observation hand out refs like a snapshot
      // does, so they pick the adapter the same way.
      case 'snapshot':
      case 'locateControl':
      case 'observe': {
        const engine = await this.choose(tabId, prefs, signal);
        if (typeof engine !== 'string') return engine;
        // Refs of this generation came from the other adapter: start a new generation instead.
        const issued = this.issued.get(tabId);
        if (issued && issued.generation === request.generation && issued.engine !== engine) return fail('stale_ref');
        const response = engine === 'cdp' && cdp ? await cdp.run(tabId, request, signal) : await this.standard.run(tabId, request, signal);
        if (response.ok) this.issued.set(tabId, { generation: request.generation, engine });
        return response;
      }
      case 'press': {
        const engine = await this.choose(tabId, prefs, signal);
        if (typeof engine !== 'string') return engine;
        return engine === 'cdp' && cdp ? cdp.run(tabId, request, signal) : this.standard.run(tabId, request, signal);
      }
      case 'scroll':
      case 'waitFor':
        // Without a ref these do not depend on who handed the refs out: Standard.
        if (request.ref === undefined || request.generation === undefined) return this.standard.run(tabId, request, signal);
        return this.byRef(tabId, request, request.generation, prefs, signal);
      case 'hover':
      case 'select':
      case 'extract':
        return this.byRef(tabId, request, request.generation, prefs, signal);
      case 'describe':
      case 'clickOrDescribe':
      case 'highlight':
      case 'click':
      case 'type': {
        if (this.engineFor(tabId, request.generation) === 'standard') return this.standard.run(tabId, request, signal);
        // Refs from a debugger snapshot, but the person turned the debugger off since: snapshot again.
        if (!cdp || !prefs.enabled) return fail('stale_ref');
        const response = await cdp.run(tabId, request, signal);
        // The debugger could not attach for this command (nothing reached the page yet): with fallback
        // allowed, the agent snapshots again and gets Standard refs.
        // `clickOrDescribe` looks before it clicks: only a failure before any input went out counts.
        if (!response.ok && response.code === 'debugger_unavailable' && prefs.fallback && (request.op === 'describe' || (request.op === 'clickOrDescribe' && response.effect !== 'maybe'))) return fail('stale_ref');
        return response;
      }
      case 'qgpObserve': {
        // Text and digests are read by the page script, whatever engine the refs came from.
        const page = await this.standard.run(tabId, request, signal);
        if (!page.ok || page.op !== 'qgpObserve' || this.engineFor(tabId, request.generation) === 'standard') return page;
        // Debugger refs: their state is read through the debugger, and only while it is still on.
        // Otherwise the page script's answer stands (it does not know them: `stale`).
        if (!cdp || !prefs.enabled) return page;
        const refs = await cdp.run(tabId, request, signal);
        const observations = page.observations.map((seen, index) => {
          if (seen.kind !== 'target' && seen.kind !== 'value') return seen;
          const fromDebugger = refs.ok && refs.op === 'qgpObserve' ? refs.observations[index] : undefined;
          return fromDebugger?.kind === seen.kind ? fromDebugger : { kind: seen.kind, found: 'unreadable' as const };
        });
        return { ...page, observations };
      }
      default:
        return this.standard.run(tabId, request, signal);
    }
  }

  /** A request that names a ref goes to the adapter whose snapshot handed that ref out. */
  private async byRef(tabId: number, request: DriverRequest, generation: number, prefs: DebuggerPrefs, signal?: AbortSignal): Promise<DriverResponse> {
    if (this.engineFor(tabId, generation) === 'standard') return this.standard.run(tabId, request, signal);
    // Refs from a debugger snapshot, but the person turned the debugger off since: snapshot again.
    if (!this.cdp || !prefs.enabled) return fail('stale_ref');
    return this.cdp.run(tabId, request, signal);
  }

  /** The command using the tab is over: detach. */
  async release(tabId: number): Promise<void> {
    await this.cdp?.release(tabId);
  }

  /** The tab closed or left the agent: drop what is held for it. */
  async forget(tabId: number): Promise<void> {
    this.issued.delete(tabId);
    this.cdp?.forget(tabId);
    await this.cdp?.release(tabId);
  }

  async detachAll(): Promise<void> {
    await this.cdp?.detachAll();
  }

  /** Detaches a tab the worker may have held before it restarted. */
  async forceDetach(tabId: number): Promise<void> {
    await this.cdp?.forceDetach(tabId);
  }

  isDispatching(tabId: number): boolean {
    return this.cdp?.isDispatching(tabId) ?? false;
  }

  /**
   * Debugger when it is on and attaches; Standard when it is off, or when another debugger holds the
   * tab and fallback is allowed. The fallback is only for that conflict: not once the command was
   * cancelled, and not when the policy (Pause, Stop, grant, opt-in, page origin) now refuses.
   */
  private async choose(tabId: number, prefs: DebuggerPrefs, signal?: AbortSignal): Promise<Engine | DriverResponse> {
    if (!this.cdp || !prefs.enabled) return 'standard';
    const refused = await this.cdp.prepare(tabId);
    if (!refused) return 'cdp';
    if (refused !== 'debugger_unavailable' || !prefs.fallback) return fail(refused);
    if (signal?.aborted) return fail('cancelled');
    const policy = await this.cdp.policy(tabId);
    if (policy) return fail(policy);
    if (signal?.aborted) return fail('cancelled');
    return 'standard';
  }
}
