/**
 * Runs one validated command: local policy first, then the semantic action with `chrome.tabs` and a
 * page adapter (the bundled page runtime, or the debugger in the Advanced build; see
 * engine-router.ts). Checks run again right before every side effect (the grant can be revoked,
 * Pause pressed or the tab navigated while a step was waiting). Results carry only what the
 * contract returns; page text, typed text, screenshots and DOM are never logged or stored. Of a
 * screenshot only its measurements are kept, in memory, to check a later `resolve_visual` against.
 */
import { MAX_SCREENSHOT_BYTES, type DriverRequest, type DriverResponse, type ScreenshotGeometry } from './adapters/page-driver';
import { approvalPreview, type ApprovalBroker, type ApprovalRequest } from './approvals';
import type { BrowserApi } from './chrome-api';
import { isSelectAll } from './keys';
import { runBatch, needsPage } from './batch';
import { EXTRACT_DEFAULT_CHARS, OBSERVE_DEFAULT_ELEMENTS } from './limits';
import { buildObservation } from './observation-result';
import { actionTarget } from './indicator/indicator-text';
import type { Box } from './indicator/overlay-view';
import { isHighRiskName, isRestrictedUrl, LocalGuard, urlOrigin, type ControlState, type GuardResult } from './policy';
import {
  commandClass,
  SNAPSHOT_DEFAULT_CHARS,
  usesRelayV2,
  usesVisual,
  wireErrorCode,
  VISUAL_MAX_MASKS,
  VISUAL_NAME_MAX,
  VISUAL_REFUSALS,
  WAIT_MAX_MS,
  type ActionParams,
  type ActionResult,
  type BrowserCommand,
  type BrowserErrorCode,
  type Capture,
  type ErrorDetails,
  type Grant,
  type ReturnSnapshotMode,
  type SnapshotMode,
  type VisualRefusal,
  type WaitUntil,
} from './protocol';
import { runRecipe, type ShownStep } from './recipes/recipe-runner';
import type { OwnedTab, TabRegistry } from './tabs';
import { CaptureStore, captureResult, type CaptureRecord } from './visual/capture-store';
import { CAPTURE_TTL_MS, imageToCss, isNormalizedBox, toImagePixels, touchesMask } from './visual/geometry';
import type { QgpState, QgpVerifier } from './qgp/verifier';
import { redactWebMcpArgsPreview } from './webmcp';

export class CommandError extends Error {
  constructor(
    readonly code: BrowserErrorCode,
    message: string = code,
    /** Contract 2 error details: enumerated values only (see `errorDetailsSchema`). */
    readonly details?: ErrorDetails,
  ) {
    super(message);
    this.name = 'CommandError';
  }
}

/** Shared between the runner and the executor: once true, an interrupted command may have had an effect. */
export interface ExecutionContext {
  sideEffect: boolean;
  /** Set by the runner when the command asked for its postconditions to be checked (qgp/). */
  qgp?: QgpState;
  /** A recipe step: the person already agreed to exactly this on the recipe's receipt (recipes/recipe-runner.ts). */
  approved?(shown: ShownStep): boolean;
}

export interface Activity {
  commandId: string;
  grantId: string;
  agentName: string;
  channel: string;
  domain: string;
  action: string;
  /** The owned tab's handle, once known. */
  tab?: string;
  /** Watch mode: the name of the control being acted on, for the in-page indicator only. Never a value or typed text. */
  target?: string;
}

/** The in-page indicator of a controlled tab (see `indicator/`), as far as running a command touches it. */
export interface IndicatorHooks {
  /** Watch mode is on: how long a target is shown before the agent acts on it. Null adds no step and no delay. */
  watch(): { highlightMs: number } | null;
  /** Leads the agent pointer to a box in the tab's viewport; without `cursor` (a sensitive field) the status only moves out of the way. */
  point(tabId: number, box: Box, ms: number, cursor: boolean): void;
  /** Hides the indicator while a screenshot is taken, and shows it again. */
  conceal(tabId: number, on: boolean): Promise<void>;
}

/** Keeps document loads in an agent's tab inside its grant (see navigation-fence.ts). */
export interface TabFence {
  /** Resolves only once Chrome holds the rules that keep this tab inside these origins. */
  hold(tabId: number, origins: readonly string[]): Promise<void>;
  /** A command stopped acting in a tab: the rules follow (a shared tab is let go). */
  settle(): void;
}

export interface ExecutorDeps {
  api: BrowserApi;
  fence: TabFence;
  tabs: TabRegistry;
  guard: LocalGuard;
  approvals: ApprovalBroker;
  grant(grantId: string): Grant | undefined;
  control(): ControlState;
  /** Screenshots can be taken (Advanced build, debugger turned on). */
  screenshots?(): boolean;
  /** The relay contract the Gateway agreed to at attach; 1 when it was not said. */
  relayContract?(): number;
  /** The Gateway agreed to the WebMCP contract at attach. */
  webmcp?(): boolean;
  /** The Gateway agreed to the visual contract at attach: screenshots carry their geometry and `resolve_visual` is served. */
  visual?(): boolean;
  /** The captures a box can be resolved against; the session clears it on Pause, Stop, a revoke or a dropped connection. */
  captures?: CaptureStore;
  /** The Gateway agreed to the recipe contract at attach. */
  recipes?(): boolean;
  /** The Gateway agreed to structured observations at attach, and the person has them turned on. */
  observation?(): boolean;
  /** The Gateway agreed to micro-batches at attach, and the person has them turned on. */
  batch?(): boolean;
  /** The page adapter that handed out a tab's refs of this generation (engine-router.ts); Standard when not said. */
  engineFor?(tabId: number, generation: number): 'standard' | 'cdp';
  indicator?: IndicatorHooks;
  /** Checks a command's postconditions after its action (qgp/verifier.ts). Reads only. */
  qgp?: QgpVerifier;
  onActivity(activity: Activity, running: boolean): void;
  onTabsChanged(): void;
  now?(): number;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

const LOAD_TIMEOUT_MS = 30_000;
/** How long a tab the extension just created blank is given to go idle before it is navigated. */
const BLANK_TAB_TIMEOUT_MS = 2_000;
/** How long a navigation the extension asked for (`open`, `navigate`) is given to show up as loading. */
const NAVIGATION_GRACE_MS = 100;
/** How long a click or a submit is given to start a navigation before the command answers. */
const SETTLE_GRACE_MS = 60;
/** While a page loads, the tab is read again this often in case a status event was missed. */
const LOAD_RECHECK_MS = 500;
/** After a page wait was cut short by a navigation, how long before it is set up again in the new document. */
const WAIT_REARM_MS = 250;
/** How often the tab's address is read while waiting for it to contain something. */
const WAIT_URL_POLL_MS = 200;
/** Longest one stretch of waiting inside the page before the grant, Pause/Stop and the tab are checked again. */
const WAIT_SLICE_MS = 2_000;
/** How many times one `select` may ask the person: to open a closed dropdown, then for the option found in it. */
const SELECT_MAX_ASKS = 2;

const WAIT_TIMEOUT_MESSAGE: Record<WaitUntil, string> = {
  text: 'The text did not appear in time',
  text_gone: 'The text did not go away in time',
  ref_visible: 'The element did not become visible in time',
  ref_gone: 'The element did not go away in time',
  url_contains: 'The address did not change to that in time',
  dom_idle: 'The page did not stop changing in time',
};
/** Watch mode: the outline outlasts the pause before the action by this much, so it is still there when the action lands. */
const PREVIEW_OUTLINE_EXTRA_MS = 400;

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new CommandError('cancelled'));
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CommandError('cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function ensure(result: GuardResult): asserts result is { ok: true; tab?: OwnedTab } {
  if (!result.ok) throw new CommandError(result.code, result.message);
}

function pageError(response: DriverResponse): never {
  throw new CommandError(response.ok ? 'internal' : response.code, response.ok ? undefined : response.message, response.ok ? undefined : response.details);
}

/** What an action adds to its result when it was asked to bring a snapshot back. */
interface InlineSnapshot {
  url?: string;
  title?: string;
  generation?: number;
  snapshot_text?: string;
  snapshot_mode?: 'delta' | 'interactive';
  delta_fallback?: boolean;
}

interface ReadOptions {
  maxChars: number;
  mode?: SnapshotMode;
  scope?: string;
  viewportOnly?: boolean;
}

type Described = Pick<Extract<DriverResponse, { op: 'describe' }>, 'role' | 'name' | 'sensitive' | 'editable'>;

/**
 * The loading status of one tab from the moment it is created, so a `complete` left over from the
 * page before is never taken for the end of a navigation that has not begun yet.
 */
interface LoadWatch {
  /** A load is under way: one began after the watch was created, or the tab was found loading. */
  loading: boolean;
  /** Chrome reported a load beginning after the watch was created. */
  began: boolean;
  /** That load finished. */
  complete: boolean;
  /** Resolves at the next status event (once per call). */
  next(): Promise<void>;
  stop(): void;
}

/** The element still looks the way it did when the person was asked. */
function sameTarget(before: Described, after: Described): boolean {
  return before.role === after.role && before.name === after.name && before.sensitive === after.sensitive && before.editable === after.editable;
}

function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
}

export class Executor {
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Tabs whose current document has the input watcher, with the generation it was installed under. */
  private readonly watchedTabs = new Map<number, number>();
  private readonly captures: CaptureStore;

  constructor(private readonly deps: ExecutorDeps) {
    this.captures = deps.captures ?? new CaptureStore();
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? abortableSleep;
  }

  async execute(command: BrowserCommand, signal: AbortSignal, context: ExecutionContext): Promise<ActionResult[BrowserCommand['action']]> {
    const grant = this.recheck(command, signal);
    // Snapshot modes and inline snapshots belong to relay contract 2: a Gateway that did not agree to it never gets them.
    if (usesRelayV2(command) && (this.deps.relayContract?.() ?? 1) < 2) throw new CommandError('unsupported_capability', 'This connection did not negotiate relay contract 2');
    // The same for the visual contract: without it no box is ever looked at.
    if (usesVisual(command) && !(this.deps.visual?.() ?? false)) throw new CommandError('unsupported_capability', 'This connection did not negotiate the visual contract');
    if (command.action === 'recipe_run' && !this.deps.recipes?.()) throw new CommandError('unsupported_capability', 'This connection did not negotiate the recipe contract');
    // Observations and batches are off unless negotiated and turned on; a batch is checked again per step below.
    if (command.action === 'observe' && !this.observing()) throw new CommandError('unsupported_capability', 'This connection did not negotiate structured observations');
    if (command.action === 'batch' && !(this.deps.batch?.() ?? false)) throw new CommandError('unsupported_capability', 'This connection did not negotiate micro-batches');
    await this.checkSharedOrigin(command, grant);
    const activity: Activity = { commandId: command.command_id, grantId: command.grant_id, agentName: command.agent_name ?? '', channel: command.channel ?? '', domain: '', action: command.action };
    this.deps.onActivity(activity, true);
    try {
      return await this.dispatch(command, grant, signal, context, activity);
    } finally {
      this.deps.onActivity(activity, false);
    }
  }

  private observing(): boolean {
    return this.deps.observation?.() ?? false;
  }

  /** Grant, agent, capability and local Pause/Stop, plus cancellation; run again before each side effect. */
  private recheck(command: BrowserCommand, signal: AbortSignal): Grant {
    if (signal.aborted) throw new CommandError('cancelled');
    const grant = this.deps.grant(command.grant_id);
    ensure(this.deps.guard.checkGrant(command, grant, this.deps.control(), this.deps.screenshots?.() ?? false));
    return grant as Grant;
  }

  /**
   * Under a shared-tab grant nothing runs unless the shared tab shows the granted origin right now
   * (and the Gateway's `grant_origin`, when sent, names the same one). The Gateway's own check of
   * the result is not relied on.
   */
  private async checkSharedOrigin(command: BrowserCommand, grant: Grant): Promise<void> {
    if (!grant.tab) return;
    const granted = grant.origins[0];
    if (grant.origins.length !== 1 || (command.grant_origin !== undefined && command.grant_origin !== granted)) throw new CommandError('origin_not_allowed', 'The command names another origin than its shared tab');
    const tab = this.deps.tabs.get(grant.tab);
    if (!tab || !tab.shared || tab.closed || tab.grantId !== grant.grant_id) throw new CommandError('tab_not_owned', 'The shared tab is gone');
    const url = (await this.deps.api.getTab(tab.tabId))?.url;
    if (!url || isRestrictedUrl(url) || urlOrigin(url) !== granted) throw new CommandError('origin_not_allowed', 'The shared tab shows another site');
  }

  private remaining(command: BrowserCommand, cap: number): number {
    return Math.max(0, Math.min(cap, Date.parse(command.deadline) - this.now()));
  }

  private async dispatch(command: BrowserCommand, grant: Grant, signal: AbortSignal, context: ExecutionContext, activity: Activity): Promise<ActionResult[BrowserCommand['action']]> {
    const { guard, tabs } = this.deps;
    if (command.action === 'tabs') return this.listTabs(grant);
    if (command.action === 'open') {
      activity.domain = hostOf(command.params.url);
      this.deps.onActivity(activity, true);
      ensure(await guard.checkUrl(command.params.url, grant));
      this.recheck(command, signal);
      context.sideEffect = true;
      // The tab starts blank: a tab created at the URL would send its request before any rule could name it.
      const tabId = await this.deps.api.createTab();
      if (signal.aborted) {
        // Cancelled while Chrome created the tab (Stop, revoke, a profile switch): never hand it to the agent.
        await this.deps.api.removeTab(tabId).catch(() => undefined);
        throw new CommandError('cancelled');
      }
      const owned = tabs.add(tabId, grant.grant_id, command.agent_id);
      activity.tab = owned.handle;
      this.deps.onActivity(activity, true);
      this.deps.onTabsChanged();
      // The tab this command opened is closed, not left to the agent, when it cannot be used.
      const discard = async () => {
        await this.deps.api.removeTab(tabId).catch(() => undefined);
        tabs.markClosed(tabId);
        this.deps.onTabsChanged();
      };
      let load: LoadWatch;
      try {
        // Idle first, so the blank page's own load is not taken for the navigation below.
        await this.waitForLoad(this.loadWatch(tabId), tabId, signal, BLANK_TAB_TIMEOUT_MS, 0);
        await this.fenced(tabId, grant);
        this.recheck(command, signal);
        load = this.loadWatch(tabId);
        await this.deps.api.updateTab(tabId, command.params.url).catch((error: unknown) => {
          load.stop();
          throw error;
        });
      } catch (error) {
        await discard();
        throw error;
      }
      await this.waitForLoad(load, tabId, signal, this.remaining(command, LOAD_TIMEOUT_MS), NAVIGATION_GRACE_MS);
      const info = await this.tabInfo(tabId);
      const landed = await guard.checkUrl(info.url, grant);
      if (!landed.ok) {
        // The page is not in the grant (Chrome blocked a redirect that left it, or the site is gone).
        await discard();
        throw new CommandError(landed.code, landed.message);
      }
      await this.watch(owned, grant);
      const opened = { tab: owned.handle, url: info.url ?? '', title: info.title ?? '', ...(await this.probe(owned, grant)) };
      return this.inline(command, grant, owned, signal, opened);
    }

    const handle = command.params.tab;
    // The page now in the tab must be in the grant too (navigate included); closing an owned tab and a plain delay are always allowed.
    const page = command.action !== 'close' && needsPage(command);
    const target = await guard.checkTab(handle, grant, page);
    ensure(target);
    const tab = target.tab as OwnedTab;
    // A command that can send input or navigate runs only with the tab fenced to its grant (a batch with any such step too).
    const acts = commandClass(command) === 'interact' && command.action !== 'close';
    if (!tabs.lease(handle, acts)) throw new CommandError('busy', 'Another command is using this tab');
    try {
      if (acts) await this.fenced(tab.tabId, grant);
      activity.domain = hostOf((await this.deps.api.getTab(tab.tabId))?.url);
      activity.tab = handle;
      this.deps.onActivity(activity, true);
      // What the checks compare with is read first, so the action's own checks stay the last thing before input.
      const verify = this.deps.qgp?.begin(command, context.qgp) ?? null;
      await verify?.before(tab, grant, signal);
      let result: ActionResult[BrowserCommand['action']];
      try {
        result = await this.onTab(command, grant, tab, signal, context, activity);
      } catch (error) {
        verify?.failed(tab, context.sideEffect);
        throw error;
      }
      // The action is over and its result stands: checking it only reads, and never changes that result.
      await verify?.after(tab, grant, signal, result as Record<string, unknown>);
      return result;
    } finally {
      // The debugger (Advanced) is held only while a command runs on the tab.
      await Promise.resolve(this.deps.api.release?.(tab.tabId)).catch(() => undefined);
      tabs.release(handle);
      if (acts) this.deps.fence.settle();
    }
  }

  /** Nothing is navigated or sent to a tab Chrome does not hold inside the grant. */
  private async fenced(tabId: number, grant: Grant): Promise<void> {
    await this.deps.fence.hold(tabId, grant.origins).catch(() => {
      throw new CommandError('internal', 'The tab could not be kept inside its grant');
    });
  }

  private async onTab(command: Exclude<BrowserCommand, { action: 'tabs' | 'open' }>, grant: Grant, tab: OwnedTab, signal: AbortSignal, context: ExecutionContext, activity: Activity): Promise<ActionResult[BrowserCommand['action']]> {
    const { guard, tabs, api } = this.deps;
    const origins = grant.origins;
    switch (command.action) {
      case 'navigate': {
        ensure(await guard.checkUrl(command.params.url, grant));
        this.recheck(command, signal);
        context.sideEffect = true;
        tabs.bump(tab.tabId);
        this.deps.onTabsChanged();
        // Listening starts before the navigation, so its `loading` is not missed.
        const load = this.loadWatch(tab.tabId);
        await api.updateTab(tab.tabId, command.params.url).catch((error: unknown) => {
          load.stop();
          throw error;
        });
        await this.waitForLoad(load, tab.tabId, signal, this.remaining(command, LOAD_TIMEOUT_MS), NAVIGATION_GRACE_MS);
        const page = await this.landed(tab, grant);
        return this.inline(command, grant, tab, signal, { ...page, ...(await this.probe(tab, grant)) });
      }
      case 'snapshot': {
        const { mode, scope, viewport_only: viewportOnly } = command.params;
        const response = await this.read(tab, grant, { maxChars: command.params.max_chars ?? SNAPSHOT_DEFAULT_CHARS, mode, scope, viewportOnly }, signal);
        return {
          tab: tab.handle,
          url: response.url,
          title: response.title,
          generation: tab.generation,
          text: response.text,
          ...(response.mode !== undefined ? { mode: response.mode } : {}),
          ...(response.deltaFallback ? { delta_fallback: true } : {}),
        };
      }
      case 'click': {
        const { ref, generation } = command.params;
        if (generation !== tab.generation) throw new CommandError('stale_ref', 'The page changed since that snapshot');
        await this.watch(tab, grant);
        await this.preview(tab, activity, origins, generation, ref, signal);
        // One call looks the element up and clicks it unless that needs the person's confirmation,
        // so everything a click is checked against runs before it.
        await this.beforeEffect(command, grant, tab, signal, generation);
        context.sideEffect = true;
        const load = this.loadWatch(tab.tabId);
        try {
          const first = await this.page(tab.tabId, { op: 'clickOrDescribe', origins, generation, ref }, signal);
          if (first.op !== 'clickOrDescribe') pageError(first);
          if (first.needApproval) {
            // Nothing was clicked: the element is outlined in the page while the person decides.
            context.sideEffect = false;
            await this.approve(command, tab, signal, { action: 'click', target: first.name, submit: false }, context);
            // The page may have changed while the person decided: act only on the element they approved.
            const again = await this.page(tab.tabId, { op: 'describe', origins, generation, ref }, signal);
            if (again.op !== 'describe' || !sameTarget(first, again)) throw new CommandError('stale_ref', 'The element changed while waiting for approval');
            await this.beforeEffect(command, grant, tab, signal, generation);
            context.sideEffect = true;
            await this.page(tab.tabId, { op: 'click', origins, generation, ref }, signal);
          }
          await this.waitForLoad(load, tab.tabId, signal, this.remaining(command, LOAD_TIMEOUT_MS), SETTLE_GRACE_MS);
        } finally {
          load.stop();
        }
        return this.inline(command, grant, tab, signal, await this.landed(tab, grant));
      }
      case 'type': {
        const { ref, generation } = command.params;
        if (generation !== tab.generation) throw new CommandError('stale_ref', 'The page changed since that snapshot');
        await this.watch(tab, grant);
        const described = await this.page(tab.tabId, { op: 'describe', origins, generation, ref }, signal);
        if (described.op !== 'describe') pageError(described);
        if (described.sensitive) throw new CommandError('sensitive_field', 'Typing into password or payment fields is not allowed');
        if (!described.editable) throw new CommandError('element_not_interactable', 'This element does not accept text');
        const submit = command.params.submit === true;
        if (submit || isHighRiskName(described.name)) {
          await this.approve(command, tab, signal, { action: 'type', target: described.name, submit, preview: submit ? approvalPreview(command.params.text) : undefined }, context);
          // The page may have changed while the person decided: act only on the element they approved.
          const again = await this.page(tab.tabId, { op: 'describe', origins, generation, ref }, signal);
          if (again.op !== 'describe' || !sameTarget(described, again)) throw new CommandError('stale_ref', 'The element changed while waiting for approval');
        }
        await this.preview(tab, activity, origins, generation, ref, signal, described);
        await this.beforeEffect(command, grant, tab, signal, generation);
        context.sideEffect = true;
        const load = this.loadWatch(tab.tabId);
        let done: Extract<DriverResponse, { ok: true }>;
        try {
          done = await this.page(tab.tabId, { op: 'type', origins, generation, ref, text: command.params.text, submit }, signal);
          // Only a submit can start a navigation; plain typing answers at once.
          if (submit) await this.waitForLoad(load, tab.tabId, signal, this.remaining(command, LOAD_TIMEOUT_MS), SETTLE_GRACE_MS);
        } finally {
          load.stop();
        }
        const page = await this.landed(tab, grant);
        // The adapter reports what the field holds now, so the agent can check its text without
        // another snapshot, and whether a form submit actually happened. Where the adapter could not
        // tell (the debugger cannot ask a form whether it is valid), a navigation that began says so.
        if (done.op !== 'type') return this.inline(command, grant, tab, signal, page);
        const submitted = done.submitted ?? (submit && load.began ? true : undefined);
        return this.inline(command, grant, tab, signal, {
          ...page,
          ...(done.value !== undefined ? { value: done.value } : {}),
          ...(submitted !== undefined ? { submitted } : {}),
        });
      }
      case 'press': {
        await this.watch(tab, grant);
        // Keys go to whatever has focus: never a password or payment field, never a frame the grant
        // does not cover (the adapters check again right before sending).
        const focused = await this.page(tab.tabId, { op: 'focused', origins }, signal);
        if (focused.op !== 'describe') pageError(focused);
        if (focused.sensitive) throw new CommandError('sensitive_field', 'Keys are not sent to password or payment fields');
        const { key } = command.params;
        const modifiers = command.params.modifiers ?? [];
        // Select all is for a field the agent may type into, nothing else (not the whole page).
        if (isSelectAll(key, modifiers) && !focused.editable) throw new CommandError('element_not_interactable', 'Select all needs a text field under focus');
        // With Shift too: a chat box may send on any Enter.
        if (key === 'Enter') {
          // Enter submits forms and sends messages in chat boxes: the same confirmation as `type` with submit.
          await this.approve(command, tab, signal, { action: 'press', target: focused.name, submit: true });
          const again = await this.page(tab.tabId, { op: 'focused', origins }, signal);
          if (again.op !== 'describe' || !sameTarget(focused, again)) throw new CommandError('stale_ref', 'The focused element changed while waiting for approval');
          ensure(await guard.checkTab(tab.handle, grant, true));
        }
        this.recheck(command, signal);
        context.sideEffect = true;
        await this.page(tab.tabId, { op: 'press', origins, key, ...(modifiers.length > 0 ? { modifiers } : {}) }, signal);
        return this.inline(command, grant, tab, signal, { tab: tab.handle });
      }
      case 'scroll': {
        const { ref, generation, direction } = command.params;
        const amount = command.params.amount ?? 'page';
        if (ref === undefined || generation === undefined) {
          await this.page(tab.tabId, { op: 'scroll', origins, direction, amount }, signal);
          return { tab: tab.handle };
        }
        if (generation !== tab.generation) throw new CommandError('stale_ref', 'The page changed since that snapshot');
        await this.page(tab.tabId, { op: 'scroll', origins, direction, amount, ref, generation }, signal);
        return { tab: tab.handle };
      }
      case 'hover': {
        const { ref, generation } = command.params;
        if (generation !== tab.generation) throw new CommandError('stale_ref', 'The page changed since that snapshot');
        await this.watch(tab, grant);
        await this.preview(tab, activity, origins, generation, ref, signal);
        await this.beforeEffect(command, grant, tab, signal, generation);
        // The page's hover handlers run: a menu may open, a request may go out.
        context.sideEffect = true;
        await this.page(tab.tabId, { op: 'hover', origins, generation, ref }, signal);
        // The page it is on must still be in the grant, or nothing about it is returned.
        return this.inline(command, grant, tab, signal, await this.landed(tab, grant));
      }
      case 'select': {
        const { ref, generation, value, label } = command.params;
        if (generation !== tab.generation) throw new CommandError('stale_ref', 'The page changed since that snapshot');
        await this.watch(tab, grant);
        const described = await this.page(tab.tabId, { op: 'describe', origins, generation, ref }, signal);
        if (described.op !== 'describe') pageError(described);
        if (described.sensitive) throw new CommandError('sensitive_field', 'Choosing in password or payment fields is not allowed');
        const wanted = label ?? value ?? '';
        // The field's name and the agent's own words can call for a confirmation here; the option's
        // real label is the adapter's to judge, since a `value` says nothing about what it does.
        const confirm = isHighRiskName(described.name) || isHighRiskName(wanted);
        await this.preview(tab, activity, origins, generation, ref, signal, described);
        const load = this.loadWatch(tab.tabId);
        let done: Extract<DriverResponse, { ok: true }>;
        let approved: string | undefined;
        let opened = false;
        try {
          for (let asked = 0; ; asked += 1) {
            await this.beforeEffect(command, grant, tab, signal, generation);
            context.sideEffect = true;
            done = await this.page(
              tab.tabId,
              { op: 'select', origins, generation, ref, ...(value !== undefined ? { value } : { label }), ...(confirm ? { confirm } : {}), ...(approved !== undefined ? { approved } : {}) },
              signal,
            );
            if (done.op !== 'select' || !('needApproval' in done)) break;
            // Nothing was chosen. Unless the dropdown had to be opened to find the option, nothing happened at all.
            opened ||= done.opened === true;
            context.sideEffect = opened;
            // One confirmation to open a closed dropdown, one for the option found in it: a third
            // means the option keeps changing under the person.
            if (asked >= SELECT_MAX_ASKS) throw new CommandError('stale_ref', 'The option changed while waiting for approval');
            // The person reads the label the option really carries; before a closed dropdown is opened, only the agent's words are known.
            const shown = done.label ?? wanted;
            await this.approve(command, tab, signal, { action: 'select', target: described.name, submit: false, preview: approvalPreview(shown) }, context);
            // The page may have changed while the person decided: act only on the element they approved.
            // The adapter then chooses the option only if its label is still the one they accepted.
            const again = await this.page(tab.tabId, { op: 'describe', origins, generation, ref }, signal);
            if (again.op !== 'describe' || !sameTarget(described, again)) throw new CommandError('stale_ref', 'The element changed while waiting for approval');
            approved = shown;
          }
          // A choice can navigate (a jump menu, a form that submits on change).
          await this.waitForLoad(load, tab.tabId, signal, this.remaining(command, LOAD_TIMEOUT_MS), SETTLE_GRACE_MS);
        } finally {
          load.stop();
        }
        const page = await this.landed(tab, grant);
        return this.inline(command, grant, tab, signal, done.op === 'select' && !('needApproval' in done) ? { ...page, value: done.value } : page);
      }
      case 'extract': {
        const { ref, generation, kind, attr } = command.params;
        if (generation !== tab.generation) throw new CommandError('stale_ref', 'The page changed since that snapshot');
        const maxChars = command.params.max_chars ?? EXTRACT_DEFAULT_CHARS;
        const read = await this.page(tab.tabId, { op: 'extract', origins, generation, ref, kind, ...(attr !== undefined ? { attr } : {}), maxChars }, signal);
        if (read.op !== 'extract') pageError(read);
        // Like a snapshot: nothing read from a page outside the grant is returned.
        ensure(await guard.checkUrl(read.url, grant));
        return {
          tab: tab.handle,
          url: read.url,
          title: read.title,
          kind: read.kind,
          ...(read.text !== undefined ? { text: read.text } : {}),
          ...(read.rows !== undefined ? { rows: read.rows } : {}),
          ...(read.links !== undefined ? { links: read.links } : {}),
          // An attribute the element does not have (or an address that is not a web one) comes back as no value.
          ...(read.value !== undefined && read.value !== null ? { value: read.value } : {}),
          truncated: read.truncated,
        };
      }
      case 'history': {
        this.recheck(command, signal);
        const { op } = command.params;
        // A shared tab is the person's own: its history may hold any site, and a page restored from
        // the back-forward cache loads without a request the navigation fence could refuse.
        if (tab.shared && op !== 'reload') throw new CommandError('origin_not_allowed', 'Going back or forward is not allowed in a shared tab');
        context.sideEffect = true;
        const go = async (direction: typeof op) => {
          // Listening starts before the navigation, so its `loading` is not missed.
          const load = this.loadWatch(tab.tabId);
          try {
            const moved = await api.history(tab.tabId, direction).catch(() => false);
            if (moved) {
              tabs.bump(tab.tabId);
              this.deps.onTabsChanged();
              await this.waitForLoad(load, tab.tabId, signal, this.remaining(command, LOAD_TIMEOUT_MS), NAVIGATION_GRACE_MS);
            }
            return moved;
          } finally {
            load.stop();
          }
        };
        if (!(await go(op))) {
          // Chrome refused before anything changed: the tab is gone, or there is no page that way.
          context.sideEffect = false;
          await this.tabInfo(tab.tabId);
          throw new CommandError('invalid_params', 'There is no page to go to in that direction');
        }
        const info = await this.tabInfo(tab.tabId);
        const checked = await guard.checkUrl(info.url, grant);
        if (!checked.ok) {
          // The history entry was outside the grant (a back-forward cache restore sends no request
          // the fence could refuse): step back the other way into the grant, and return nothing about it.
          const undo = op === 'back' ? 'forward' : 'back';
          if (op !== 'reload') await go(undo).catch(() => false);
          throw new CommandError(checked.code, 'That page is outside the grant; the tab was taken back');
        }
        return this.inline(command, grant, tab, signal, { tab: tab.handle, url: info.url ?? '', title: info.title ?? '' });
      }
      case 'wait': {
        if ('ms' in command.params) {
          await this.sleep(command.params.ms, signal);
          return { tab: tab.handle };
        }
        await this.waitUntil(command, command.params, grant, tab, signal);
        return { tab: tab.handle };
      }
      case 'close': {
        this.recheck(command, signal);
        context.sideEffect = true;
        await api.removeTab(tab.tabId).catch(() => undefined);
        tabs.markClosed(tab.tabId);
        this.watchedTabs.delete(tab.tabId);
        this.captures.drop(tab.tabId);
        this.deps.onTabsChanged();
        return {};
      }
      case 'screenshot': {
        this.recheck(command, signal);
        // Taken as evidence for a check: only for the view that check looked at.
        await this.deps.qgp?.checkVisual(command, context.qgp, tab, grant, signal);
        // The indicator is for the person: it is taken off the page while the picture is made.
        await this.deps.indicator?.conceal(tab.tabId, true).catch(() => undefined);
        // Under the visual contract the capture also measures itself, against the refs of this generation.
        const visual = this.deps.visual?.() ?? false;
        const generation = tab.generation;
        let shot: Extract<DriverResponse, { ok: true }>;
        try {
          shot = await this.page(tab.tabId, { op: 'screenshot', origins, ...(visual ? { generation } : {}) }, signal);
        } finally {
          await this.deps.indicator?.conceal(tab.tabId, false).catch(() => undefined);
        }
        if (shot.op !== 'screenshot') pageError(shot);
        // The adapter keeps it within the Gateway's limit; check again rather than send an oversized frame.
        if (Math.floor((shot.data.length * 3) / 4) > MAX_SCREENSHOT_BYTES + 2) throw new CommandError('internal', 'The screenshot is too large');
        const landed = await this.landed(tab, grant);
        const result = { tab: tab.handle, url: landed.url, mime: 'image/jpeg' as const, data_base64: shot.data };
        const capture = visual ? this.bindCapture(command, tab, generation, landed.url, shot.geometry) : undefined;
        return capture ? { ...result, capture } : result;
      }
      case 'resolve_visual':
        return this.resolveVisual(command, grant, tab, signal);
      case 'webmcp_discover': {
        this.recheck(command, signal);
        const discovered = await this.page(tab.tabId, { op: 'webmcpDiscover', origins }, signal);
        if (discovered.op !== 'webmcpDiscover') pageError(discovered);
        ensure(await guard.checkUrl(discovered.url, grant));
        return {
          tab: tab.handle,
          url: discovered.url,
          title: discovered.title,
          generation: tab.generation,
          available: discovered.available,
          tools: discovered.tools,
        };
      }
      case 'webmcp_invoke': {
        const { tool, schema_hash, generation, arguments: toolArgs } = command.params;
        if (generation !== tab.generation) throw new CommandError('stale_ref', 'The page changed since WebMCP discovery');
        await this.watch(tab, grant);
        // Verify the tool still exists with the exact schema_hash before asking the person to confirm.
        const before = await this.page(tab.tabId, { op: 'webmcpDiscover', origins }, signal);
        if (before.op !== 'webmcpDiscover') pageError(before);
        ensure(await guard.checkUrl(before.url, grant));
        const approvedOrigin = urlOrigin(before.url);
        if (!approvedOrigin) throw new CommandError('origin_not_granted', 'The page origin is not available for approval');
        if (!before.available) throw new CommandError('unsupported_capability', 'This browser does not expose document.modelContext');
        const liveTool = before.tools.find((t) => t.name === tool);
        if (!liveTool || liveTool.schema_hash !== schema_hash) {
          throw new CommandError('stale_ref', 'The WebMCP tool changed or unregistered since discovery');
        }
        // Every connected WebMCP tool invocation requires explicit per-action confirmation in the
        // side panel (denied automatically when no panel is open or when the panel closes).
        await this.approve(command, tab, signal, {
          action: 'webmcp_invoke',
          target: tool,
          submit: true,
          preview: redactWebMcpArgsPreview(toolArgs),
        });
        // Re-check every security boundary after waiting for the person's decision, pinning the
        // exact origin the person approved even under a multi-origin grant.
        this.recheck(command, signal);
        await this.checkSharedOrigin(command, grant);
        ensure(await guard.checkTab(tab.handle, grant, true));
        const afterInfo = await this.tabInfo(tab.tabId);
        if (urlOrigin(afterInfo.url) !== approvedOrigin) {
          throw new CommandError('origin_not_granted', 'The tab navigated to another origin while waiting for approval');
        }
        if (tab.generation !== generation) throw new CommandError('stale_ref', 'The page changed while waiting for approval');
        context.sideEffect = true;
        const invoked = await this.page(
          tab.tabId,
          { op: 'webmcpInvoke', origins: [approvedOrigin], tool, schemaHash: schema_hash, arguments: toolArgs },
          signal,
        );
        if (invoked.op !== 'webmcpInvoke') pageError(invoked);
        const landed = await this.landed(tab, grant);
        return {
          tab: tab.handle,
          url: landed.url,
          title: landed.title,
          output: invoked.output,
          is_error: invoked.isError,
        };
      }
      case 'observe':
        return this.observe(command, grant, tab, signal);
      case 'batch': {
        // The grant as it stood when the running step was checked: a narrowed grant applies from the next step on.
        let live = grant;
        try {
          return await runBatch(
            command,
            {
              // Each step is checked as the single command it stands for, from the live state, before it starts.
              check: async (step) => {
                // The indicator and the panel show the step that runs, not the batch.
                activity.action = step.action;
                this.deps.onActivity(activity, true);
                live = this.recheck(step, signal);
                if (usesRelayV2(step) && (this.deps.relayContract?.() ?? 1) < 2) throw new CommandError('unsupported_capability', 'This connection did not negotiate relay contract 2');
                if (step.action === 'observe' && !this.observing()) throw new CommandError('unsupported_capability', 'This connection did not negotiate structured observations');
                await this.checkSharedOrigin(step, live);
                ensure(await guard.checkTab(tab.handle, live, needsPage(step)));
                // A step that acts runs only with the tab fenced to the grant as it is now.
                if (commandClass(step) === 'interact') await this.fenced(tab.tabId, live);
              },
              // The step runs as the single action it names, with every check that action has, against the live grant.
              run: (step, stepContext) => this.onTab(step, live, tab, signal, stepContext, activity),
              page: async () => {
                const now = this.recheck(command, signal);
                ensure(await guard.checkTab(tab.handle, now, true));
                return this.landed(tab, now);
              },
              fail: (code, message) => new CommandError(code, message),
              // Step receipts carry the code: a contract 1 Gateway is never sent one it does not know.
              codeOf: (error) => (error instanceof CommandError ? wireErrorCode(error.code, this.deps.relayContract?.() ?? 1) : 'internal'),
              messageOf: (error) => (error instanceof CommandError ? error.message : 'internal'),
              detailsOf: (error) => (error instanceof CommandError ? error.details : undefined),
            },
            signal,
            context,
          );
        } finally {
          // What is reported once the command ends is the batch, not its last step.
          activity.action = command.action;
        }
      }
      case 'recipe_run': {
        // Every page operation of the run is told the recipe's one origin, not the whole grant.
        const pinned: Grant = { ...grant, origins: [command.params.origin] };
        return runRecipe(
          command.params,
          grant,
          {
            check: async (onRecipeOrigin) => {
              const within = onRecipeOrigin ? pinned : grant;
              this.recheck(command, signal);
              await this.checkSharedOrigin(command, grant);
              ensure(await guard.checkTab(tab.handle, within, true));
              return (await this.tabInfo(tab.tabId)).url ?? '';
            },
            locate: async (locator) => {
              const located = await this.page(tab.tabId, { op: 'locateControl', origins: pinned.origins, generation: tab.generation, locator }, signal);
              if (located.op !== 'locateControl') pageError(located);
              return located;
            },
            // The step runs as the single action it names, with every check that action has.
            run: (step, stepContext) => {
              const { action, ...rest } = step;
              const single = { ...command, action, params: { tab: tab.handle, ...rest } } as Exclude<BrowserCommand, { action: 'tabs' | 'open' | 'recipe_run' }>;
              return this.onTab(single, pinned, tab, signal, stepContext, activity);
            },
            receipt: async (recipe, waiting) =>
              this.deps.approvals.request({ agentName: command.agent_name ?? '', channel: command.channel ?? '', domain: hostOf(command.params.origin), action: 'recipe_run', target: recipe.name, submit: true, recipe }, waiting),
            page: () => this.landed(tab, grant),
            generation: () => tab.generation,
            fail: (code, message) => new CommandError(code, message),
            // Step reports carry the code: a contract 1 Gateway is never sent one it does not know.
            codeOf: (error) => (error instanceof CommandError ? wireErrorCode(error.code, this.deps.relayContract?.() ?? 1) : 'internal'),
            now: this.now,
            sleep: this.sleep,
          },
          signal,
          context,
        );
      }
    }
  }

  /**
   * A structured observation: the controls of the page as typed elements, with the refs a snapshot
   * of this generation hands out. Like a snapshot, a page whose refs went stale is read once more
   * under a new generation, and nothing read from a page outside the grant is returned.
   */
  private async observe(command: Extract<BrowserCommand, { action: 'observe' }>, grant: Grant, tab: OwnedTab, signal: AbortSignal): Promise<ActionResult['observe']> {
    const { api, tabs, guard } = this.deps;
    const maxElements = command.params.max_elements ?? OBSERVE_DEFAULT_ELEMENTS;
    const request = (): DriverRequest => ({ op: 'observe', origins: grant.origins, generation: tab.generation, maxElements });
    let response = await api.run(tab.tabId, request(), signal);
    if (!response.ok && response.code === 'stale_ref') {
      tabs.bump(tab.tabId);
      this.deps.onTabsChanged();
      response = await api.run(tab.tabId, request(), signal);
    }
    if (!response.ok || response.op !== 'observe') pageError(response);
    ensure(await guard.checkUrl(response.url, grant));
    const engine = this.deps.engineFor?.(tab.tabId, tab.generation) === 'cdp' ? 'advanced' : 'standard';
    return buildObservation({ command, tab: tab.handle, generation: tab.generation, origin: urlOrigin(response.url) ?? '', engine, page: response });
  }

  /**
   * Waits for a condition of the page. The page script waits inside the document (see page-wait.ts)
   * and answers when the condition holds; a navigation ends that document, so the wait is set up
   * again in the next one, after the grant, Pause/Stop and the page now shown were checked again.
   * The tab's address is read here, not in the page.
   */
  private async waitUntil(command: BrowserCommand, params: Exclude<ActionParams['wait'], { ms: number }>, grant: Grant, tab: OwnedTab, signal: AbortSignal): Promise<void> {
    const { api, guard } = this.deps;
    const origins = grant.origins;
    const until: WaitUntil = 'until' in params ? params.until : 'text';
    const budget = this.remaining(command, ('timeout_ms' in params ? params.timeout_ms : undefined) ?? WAIT_MAX_MS);
    const started = this.now();
    // Time the page and the sleeps were asked to take counts too, so the wait ends even if the clock stands still.
    let asked = 0;
    const leftNow = () => budget - Math.max(this.now() - started, asked);
    const timedOut = () => new CommandError('timeout', WAIT_TIMEOUT_MESSAGE[until]);
    const id = command.command_id;
    // Cancel, Pause, revoke and the deadline end the wait in the page too.
    const cancel = () => void api.run(tab.tabId, { op: 'waitCancel', origins, id }).catch(() => undefined);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        const left = leftNow();
        if ('ref' in params && params.generation !== tab.generation) {
          // The document the ref came from is gone, and the element with it.
          if (until === 'ref_gone') return;
          throw new CommandError('stale_ref', 'The page changed since that snapshot');
        }
        if ('url_substring' in params) {
          const info = await this.tabInfo(tab.tabId);
          ensure(await guard.checkUrl(info.url, grant));
          if ((info.url ?? '').includes(params.url_substring)) return;
          if (left <= 0) throw timedOut();
          asked += Math.min(WAIT_URL_POLL_MS, left);
          await this.sleep(Math.min(WAIT_URL_POLL_MS, left), signal);
        } else {
          const slice = Math.max(0, Math.min(left, WAIT_SLICE_MS));
          const response = await api.run(
            tab.tabId,
            {
              op: 'waitFor',
              origins,
              id,
              until: until as Exclude<WaitUntil, 'url_contains'>,
              ...('text' in params ? { text: params.text } : {}),
              ...('ref' in params ? { ref: params.ref, generation: params.generation } : {}),
              ...('idle_ms' in params && params.idle_ms !== undefined ? { idleMs: params.idle_ms } : {}),
              timeoutMs: slice,
            },
            signal,
          );
          if (signal.aborted) throw new CommandError('cancelled');
          if (response.ok) {
            // Nothing is said about the page, not even that the condition holds, once the grant is
            // gone, Pause was pressed or the tab left the grant.
            this.recheck(command, signal);
            ensure(await guard.checkTab(tab.handle, grant, true));
            if (response.op === 'waitFor' && response.met) return;
            // The page waits a whole slice before it says the condition does not hold.
            asked += Math.max(slice, 1);
            if (leftNow() <= 0) throw timedOut();
            continue;
          }
          // Refused for a reason that waiting does not change.
          if (response.code !== 'internal' && response.code !== 'origin_not_granted') pageError(response);
          // The document went away under the wait (a navigation): look again in the next one.
          if (left <= 0) throw timedOut();
          asked += Math.min(WAIT_REARM_MS, left);
          await this.sleep(Math.min(WAIT_REARM_MS, left), signal);
        }
        // The grant can expire or be revoked, or Pause pressed, while waiting; the page may have left the grant.
        this.recheck(command, signal);
        ensure(await guard.checkTab(tab.handle, grant, true));
      }
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  /**
   * Remembers what a screenshot measured, bound to the tab, grant, agent, generation and origin it
   * was taken under, and returns it for the result. The picture just taken replaces the tab's
   * earlier capture either way. Nothing is returned (the result is the contract 1 one) when the
   * geometry was not measured or the page moved on while it was captured.
   */
  private bindCapture(command: BrowserCommand, tab: OwnedTab, generation: number, url: string, geometry: ScreenshotGeometry | undefined): Capture | undefined {
    this.captures.drop(tab.tabId);
    const origin = urlOrigin(url);
    if (!geometry || !origin || tab.generation !== generation || geometry.masks.length > VISUAL_MAX_MASKS) return undefined;
    const { source, image, view, pixelRatio, masks } = geometry;
    const record: CaptureRecord = { id: crypto.randomUUID(), tabId: tab.tabId, grantId: command.grant_id, agentId: command.agent_id, generation, origin, capturedAt: this.now(), geometry: { source, image, view, pixelRatio, masks } };
    this.captures.put(record);
    return captureResult(record, geometry);
  }

  /**
   * Which element a box on a capture names. The box is a hint from outside (a vision model saw the
   * picture): it is checked, turned into pixels with the numbers measured for that exact capture,
   * and compared with elements a snapshot already named. The answer is one of those refs or a
   * refusal; this command never clicks, types, scrolls or makes a ref, and the `click` that may
   * follow is checked like any other (grant, generation, origin, approval for a risky target).
   *
   * The capture must be the tab's latest, taken under the same grant, agent, generation and origin,
   * and recent. That is checked again once the element was looked up, together with Pause/Stop, the
   * grant and the tab, so nothing is named after any of them changed.
   */
  private async resolveVisual(command: Extract<BrowserCommand, { action: 'resolve_visual' }>, grant: Grant, tab: OwnedTab, signal: AbortSignal): Promise<ActionResult['resolve_visual']> {
    const { capture_id: captureId, box } = command.params;
    if (!isNormalizedBox(box)) throw new CommandError('invalid_params', 'The box is not inside the image');
    this.recheck(command, signal);
    const page = await this.landed(tab, grant);
    const record = this.captures.get(tab.tabId);
    const current = (at: { url: string }): boolean => {
      const age = record ? this.now() - record.capturedAt : -1;
      return (
        record !== undefined &&
        this.captures.get(tab.tabId) === record &&
        record.id === captureId &&
        record.grantId === grant.grant_id &&
        record.agentId === command.agent_id &&
        record.generation === tab.generation &&
        record.origin === urlOrigin(at.url) &&
        age >= 0 &&
        age <= CAPTURE_TTL_MS
      );
    };
    const refuse = (at: { url: string; title: string }, refusal: VisualRefusal): ActionResult['resolve_visual'] => ({
      tab: tab.handle,
      url: at.url,
      title: at.title,
      generation: tab.generation,
      capture_id: captureId,
      resolved: false,
      refusal,
      // A new snapshot gives refs to what has none yet; a new screenshot replaces a stale capture.
      resnapshot: refusal === 'stale_capture' || refusal === 'no_target',
    });
    if (!record || !current(page)) return refuse(page, 'stale_capture');
    const { image, source, pixelRatio, masks, view } = record.geometry;
    const pixels = toImagePixels(box, image);
    // What was blacked out was never seen: a box there cannot name anything.
    if (touchesMask(pixels, masks)) return refuse(page, 'masked');
    const located = await this.page(tab.tabId, { op: 'locate', origins: grant.origins, generation: record.generation, box: imageToCss(pixels, image, source, pixelRatio), view }, signal);
    if (located.op !== 'locate') pageError(located);
    // Paused, stopped, revoked, navigated or captured again while the element was looked up: nothing is named.
    this.recheck(command, signal);
    ensure(await this.deps.guard.checkTab(tab.handle, grant, true));
    const after = await this.landed(tab, grant);
    if (!current(after)) return refuse(after, 'stale_capture');
    if (located.outcome !== 'resolved') return refuse(after, VISUAL_REFUSALS.includes(located.outcome) ? located.outcome : 'stale_capture');
    const clip = (text: string, max: number) => Array.from(text).slice(0, max).join('');
    return { tab: tab.handle, url: after.url, title: after.title, generation: tab.generation, capture_id: captureId, resolved: true, ref: located.ref, role: clip(located.role, 64), name: clip(located.name, VISUAL_NAME_MAX) };
  }

  /**
   * Watch mode only: names the target on the indicator, outlines it, leads the agent pointer to it
   * and gives the person a moment to look. It is an illustration: nothing is clicked or typed, and
   * a step that fails here changes nothing, because the action that follows runs every check
   * itself and reports its own error. Without Watch mode it does nothing and takes no time.
   */
  private async preview(tab: OwnedTab, activity: Activity, origins: string[], generation: number, ref: string, signal: AbortSignal, known?: Described): Promise<void> {
    const indicator = this.deps.indicator;
    const watch = indicator?.watch();
    if (!indicator || !watch) return;
    try {
      let described = known;
      if (!described) {
        const answer = await this.deps.api.run(tab.tabId, { op: 'describe', origins, generation, ref }, signal);
        if (!answer.ok || answer.op !== 'describe') return;
        described = answer;
      }
      activity.target = actionTarget(described);
      this.deps.onActivity(activity, true);
      const shown = await this.deps.api.run(tab.tabId, { op: 'highlight', origins, generation, ref, ms: watch.highlightMs + PREVIEW_OUTLINE_EXTRA_MS }, signal);
      if (!shown.ok || shown.op !== 'highlight') return;
      // Nothing is drawn over a password, payment or one-time-code field.
      if (shown.box) indicator.point(tab.tabId, shown.box, watch.highlightMs, !described.sensitive);
    } catch {
      return;
    }
    await this.sleep(watch.highlightMs, signal);
  }

  /**
   * Everything checked again right before input goes to the page: the grant, Pause/Stop and
   * cancellation, the tab and the page it shows now, and the generation the ref came from.
   */
  private async beforeEffect(command: BrowserCommand, grant: Grant, tab: OwnedTab, signal: AbortSignal, generation: number): Promise<void> {
    this.recheck(command, signal);
    ensure(await this.deps.guard.checkTab(tab.handle, grant, true));
    if (tab.generation !== generation) throw new CommandError('stale_ref', 'The page changed since that snapshot');
  }

  /**
   * One snapshot of the tab. When the page script says its refs went stale (most of what they
   * pointed at is gone), a new generation begins and the page is read again. The address the text
   * was read from must be in the grant, or nothing is returned.
   */
  private async read(tab: OwnedTab, grant: Grant, options: ReadOptions, signal: AbortSignal): Promise<Extract<DriverResponse, { op: 'snapshot' }>> {
    const { api, tabs, guard } = this.deps;
    const request = (): DriverRequest => ({
      op: 'snapshot',
      origins: grant.origins,
      generation: tab.generation,
      maxChars: options.maxChars,
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      ...(options.viewportOnly ? { viewportOnly: true } : {}),
    });
    let response = await api.run(tab.tabId, request(), signal);
    if (!response.ok && response.code === 'stale_ref') {
      tabs.bump(tab.tabId);
      this.deps.onTabsChanged();
      // A scope is a ref of the generation that just ended: the agent has to look again first.
      if (options.scope !== undefined) throw new CommandError('stale_ref', 'The page changed since that snapshot');
      response = await api.run(tab.tabId, request(), signal);
    }
    if (!response.ok || response.op !== 'snapshot') pageError(response);
    ensure(await guard.checkUrl(response.url, grant));
    return response;
  }

  /**
   * Adds the snapshot an action asked for (`return_snapshot`) to its result. The action is over by
   * now, so reading is best effort: without `browser.read`, after Pause, Stop or a revoke, on a page
   * outside the grant or when the read fails, the result goes back without a snapshot (and without
   * any page text) and the agent takes one itself.
   */
  private async inline<R extends object>(command: BrowserCommand, grant: Grant, tab: OwnedTab, signal: AbortSignal, result: R): Promise<R & InlineSnapshot> {
    const wanted = (command.params as { return_snapshot?: ReturnSnapshotMode }).return_snapshot;
    if (wanted === undefined || wanted === 'none') return result;
    try {
      if (!grant.capabilities.includes('browser.read')) return result;
      this.recheck(command, signal);
      ensure(await this.deps.guard.checkTab(tab.handle, grant, true));
      const shot = await this.read(tab, grant, { maxChars: SNAPSHOT_DEFAULT_CHARS, mode: wanted }, signal);
      return {
        ...result,
        url: shot.url,
        title: shot.title,
        generation: tab.generation,
        snapshot_text: shot.text,
        snapshot_mode: shot.mode === 'delta' ? 'delta' : 'interactive',
        ...(shot.deltaFallback ? { delta_fallback: true } : {}),
      };
    } catch {
      return result;
    }
  }

  /** After `open` and `navigate`: whether the page offers WebMCP tools, so the agent can ask for them before reading the DOM. */
  private async probe(tab: OwnedTab, grant: Grant): Promise<{ webmcp_available?: boolean }> {
    if ((this.deps.relayContract?.() ?? 1) < 2 || !this.deps.webmcp?.()) return {};
    const probed = await this.deps.api.run(tab.tabId, { op: 'probe', origins: grant.origins }).catch(() => null);
    return probed?.ok && probed.op === 'probe' ? { webmcp_available: probed.webmcp } : {};
  }

  /** Waits for the person's "Allow once"; anything else (deny, no panel, panel closed, cancel) refuses. */
  private async approve(command: BrowserCommand, tab: OwnedTab, signal: AbortSignal, details: Pick<ApprovalRequest, 'action' | 'target' | 'submit' | 'preview'>, context?: ExecutionContext): Promise<void> {
    // A recipe step the person already saw on the recipe's receipt, on a target with exactly that name.
    if ((details.action === 'click' || details.action === 'type') && context?.approved?.({ action: details.action, target: details.target, submit: details.submit })) return;
    const domain = hostOf((await this.deps.api.getTab(tab.tabId))?.url);
    const approved = await this.deps.approvals.request({ agentName: command.agent_name ?? '', channel: command.channel ?? '', domain, ...details }, signal);
    if (!approved) throw new CommandError('approval_denied', 'The person did not approve this action');
  }

  private async listTabs(grant: Grant): Promise<ActionResult['tabs']> {
    const list: ActionResult['tabs']['tabs'] = [];
    for (const tab of this.deps.tabs.ownedBy(grant.grant_id)) {
      const info = await this.deps.api.getTab(tab.tabId);
      if (!info) {
        this.deps.tabs.markClosed(tab.tabId);
        continue;
      }
      // A tab that left the grant is listed without its address or title.
      const visible = info.url && !isRestrictedUrl(info.url) && grant.origins.includes(urlOrigin(info.url) ?? '');
      list.push({ tab: tab.handle, url: visible ? (info.url ?? '') : '', title: visible ? (info.title ?? '') : '', active: info.active });
    }
    this.deps.onTabsChanged();
    return { tabs: list };
  }

  private async page(tabId: number, request: DriverRequest, signal: AbortSignal): Promise<Extract<DriverResponse, { ok: true }>> {
    const response = await this.deps.api.run(tabId, request, signal);
    if (!response.ok) {
      // Input may already have reached the page (a click pressed, text inserted): the agent must
      // look before trying again, whatever stopped the rest of the step.
      if (response.effect === 'maybe') throw new CommandError('outcome_unknown');
      // Only this ref is out of date (its element is no longer what the snapshot showed): the rest of the generation holds.
      if (response.code === 'stale_ref' && response.refOnly) throw new CommandError('stale_ref', 'That element changed since the snapshot');
      if (response.code === 'stale_ref') {
        // The page was rebuilt: move the generation so the next snapshot hands out fresh refs.
        this.deps.tabs.bump(tabId);
        this.deps.onTabsChanged();
      }
      pageError(response);
    }
    return response;
  }

  /**
   * Watches for the person's own clicks and key presses in the tab (best effort). The watcher is
   * installed once per document: a tab is asked again after its generation moved or its page
   * changed (see `pageChanged`), and whenever the last attempt did not confirm it.
   */
  private async watch(tab: OwnedTab, grant: Grant): Promise<void> {
    const generation = tab.generation;
    if (this.watchedTabs.get(tab.tabId) === generation) return;
    const installed = await this.deps.api.run(tab.tabId, { op: 'watch', origins: grant.origins }).catch(() => null);
    if (installed?.ok) this.watchedTabs.set(tab.tabId, generation);
    else this.watchedTabs.delete(tab.tabId);
  }

  /** The tab started loading, changed address or finished loading: its document may be a new one, without the watcher. */
  pageChanged(tabId: number): void {
    this.watchedTabs.delete(tabId);
    // A capture shows the document that was there before.
    this.captures.drop(tabId);
  }

  private async tabInfo(tabId: number) {
    const info = await this.deps.api.getTab(tabId);
    if (!info) {
      this.deps.tabs.markClosed(tabId);
      this.watchedTabs.delete(tabId);
      this.captures.drop(tabId);
      this.deps.onTabsChanged();
      throw new CommandError('tab_closed', 'The tab was closed');
    }
    return info;
  }

  /** The page an action ended on must still be in the grant (a click or redirect may have left it). */
  private async landed(tab: OwnedTab, grant: Grant): Promise<ActionResult['click']> {
    const info = await this.tabInfo(tab.tabId);
    ensure(await this.deps.guard.checkUrl(info.url, grant));
    return { tab: tab.handle, url: info.url ?? '', title: info.title ?? '' };
  }

  /** Starts listening to the tab's loading status. Create it before the step that may navigate. */
  private loadWatch(tabId: number): LoadWatch {
    let wake: (() => void) | undefined;
    const watch: LoadWatch = {
      loading: false,
      began: false,
      complete: false,
      next: () => new Promise<void>((resolve) => (wake = resolve)),
      stop: () => undefined,
    };
    watch.stop =
      this.deps.api.onTabStatus?.(tabId, (status) => {
        if (status === 'loading') {
          watch.loading = true;
          watch.began = true;
          watch.complete = false;
        } else if (status === 'complete' && watch.loading) {
          watch.complete = true;
        }
        wake?.();
      }) ?? (() => undefined);
    return watch;
  }

  /**
   * Waits for a navigation that may have begun since `load` was created: `graceMs` for it to show
   * up as loading, then until it completes (or `timeoutMs` passes; the caller checks where the tab
   * ended up either way). Driven by the tab's status events, with a timer underneath in case one
   * was missed. Returns at once after the grace when nothing started loading. Stops `load`.
   */
  private async waitForLoad(load: LoadWatch, tabId: number, signal: AbortSignal, timeoutMs: number, graceMs: number): Promise<void> {
    const until = this.now() + timeoutMs;
    let graceOver = false;
    try {
      for (;;) {
        if (load.complete) return;
        const info = await this.tabInfo(tabId);
        if (info.status === 'loading') load.loading = true;
        // Without a load seen since the watch began, `complete` may still describe the page before.
        else if (info.status === 'complete' && (load.loading || graceOver)) return;
        if (this.now() >= until) return;
        const changed = load.next();
        const waited = load.loading ? Math.min(LOAD_RECHECK_MS, Math.max(0, until - this.now())) : graceMs;
        await Promise.race([changed, this.sleep(waited, signal).then(() => (graceOver = true))]);
        if (signal.aborted) throw new CommandError('cancelled');
      }
    } finally {
      load.stop();
    }
  }
}
