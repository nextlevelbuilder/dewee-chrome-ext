/**
 * Shows, outside the side panel, which tabs an agent controls:
 * - tabs an agent opened are gathered in one purple "Dewee AI" tab group per window;
 * - every controlled tab (opened or shared) gets the in-page indicator (`indicator/overlay.ts`): a
 *   frame, the state (Active / Paused / You took over), the agent, the current action, Pause and Stop.
 *
 * A tab the person shared stays where they put it (it is their tab), so it only gets the indicator.
 * The indicator follows the session: it is redrawn when the state, the action or a preference
 * changes and after each page load, and removed when the agent lets go. Only tabs with a live grant
 * are passed in, and it is drawn only while the tab shows a site of that grant and where the person
 * granted site access; a refused injection (no access, restricted page, closed tab) is ignored.
 */
import { lockLocalStorage } from '@/background/ask-selection';
import { callRuntime } from './chrome-api';
import { buildView, stoppedText, type IndicatorPrefs } from './indicator/indicator-text';
import type { Box, OverlayRequest } from './indicator/overlay-view';
import { isRestrictedUrl, urlOrigin, type ControlState } from './policy';

export interface PresenceTab {
  agentName: string;
  /** The person shared this tab; the agent did not open it. */
  shared: boolean;
  /** The sites of the grant the tab is controlled under. */
  origins: string[];
  /** The command running in the tab now. */
  action?: { name: string; target?: string };
}

/** What every indicator shares: the device's Pause/Stop state and the person's preferences. */
export interface PresenceEnv {
  control: ControlState;
  /** Control is paused because the person used an agent's tab. */
  takeover: boolean;
  prefs: IndicatorPrefs;
}

export interface PresenceApi {
  windowOf(tabId: number): Promise<number | null>;
  /** Adds tabs to groupId, or to a new group when groupId is undefined; returns the group id. */
  group(tabIds: number[], groupId?: number): Promise<number>;
  styleGroup(groupId: number, title: string): Promise<void>;
  ungroup(tabIds: number[]): Promise<void>;
  /** The tab's address, when Chrome shows it to the extension. */
  url(tabId: number): Promise<string | undefined>;
  /** Calls the bundled indicator script in the tab's isolated world. */
  overlay(tabId: number, request: OverlayRequest): Promise<unknown>;
}

export const GROUP_TITLE = 'Dewee AI';

/** A drawn view (JSON) as it would be without its action line. */
function withoutAction(drawn: string): string {
  const view = JSON.parse(drawn) as Record<string, unknown>;
  delete view.action;
  return JSON.stringify(view);
}

/** How long a finished action stays on the indicator, so back-to-back steps do not flicker. */
export const ACTION_LINGER_MS = 350;

const DEFAULT_ENV: PresenceEnv = { control: 'active', takeover: false, prefs: { mode: 'minimal', cursor: true, highlightMs: 600, theme: 'system' } };

export class TabPresence {
  private readonly tabs = new Map<number, PresenceTab>();
  private env = DEFAULT_ENV;
  /** Per tab: the view last sent to its page, as JSON. */
  private readonly drawn = new Map<number, string>();
  private readonly linger = new Map<number, ReturnType<typeof setTimeout>>();
  /** Per tab: the calls into its page, one after another, so an older view never lands last. */
  private readonly queue = new Map<number, Promise<unknown>>();
  /** Tabs this class put in a group, so only those are ungrouped later. */
  private readonly grouped = new Set<number>();
  private readonly groups = new Map<number, number>();

  constructor(
    private readonly api: PresenceApi,
    private readonly vietnamese: () => boolean,
  ) {}

  /** Makes the controlled set exactly `next`, shown under `env`. */
  sync(next: Map<number, PresenceTab>, env: PresenceEnv = this.env): void {
    this.env = env;
    for (const tabId of [...this.tabs.keys()]) if (!next.has(tabId)) this.release(tabId);
    for (const [tabId, tab] of next) {
      this.tabs.set(tabId, tab);
      this.push(tabId);
      if (!tab.shared && !this.grouped.has(tabId)) void this.addToGroup(tabId).catch(() => undefined);
    }
  }

  /** A controlled tab finished loading a page: the old indicator went with the old document. */
  onPageLoaded(tabId: number): void {
    this.push(tabId, true);
  }

  /** Leads the eye to the target the agent is about to act on (Watch mode); without `cursor` the status only moves out of its way. */
  point(tabId: number, box: Box, ms: number, cursor = true): void {
    if (this.tabs.has(tabId)) void this.call(tabId, { op: 'point', box, ms, ...(cursor ? {} : { cursor: false }) });
  }

  /** Hides the indicator while a screenshot is taken, so it is never part of what the agent receives. */
  async conceal(tabId: number, on: boolean): Promise<void> {
    if (this.tabs.has(tabId) || !on) await this.call(tabId, { op: 'conceal', on });
  }

  private push(tabId: number, force = false): void {
    const tab = this.tabs.get(tabId);
    // Stop removes every tab before it gets here, so the state is active or paused.
    if (!tab || this.env.control === 'stopped') return;
    const view = buildView({ agentName: tab.agentName, control: this.env.control, takeover: this.env.takeover, action: tab.action, prefs: this.env.prefs, vi: this.vietnamese() });
    const key = JSON.stringify(view);
    const before = this.drawn.get(tabId);
    clearTimeout(this.linger.get(tabId));
    this.linger.delete(tabId);
    if (!force && before === key) return;
    if (!force && before !== undefined && view.action === undefined && withoutAction(before) === key) {
      // Only the action ended: the next step usually starts right away and replaces it.
      this.linger.set(tabId, setTimeout(() => this.push(tabId, true), ACTION_LINGER_MS));
      return;
    }
    this.drawn.set(tabId, key);
    void this.call(tabId, { op: 'sync', view }, tab.origins);
  }

  private release(tabId: number): void {
    this.tabs.delete(tabId);
    this.drawn.delete(tabId);
    clearTimeout(this.linger.get(tabId));
    this.linger.delete(tabId);
    const farewell = this.env.control === 'stopped' ? { farewell: stoppedText(this.vietnamese()) } : {};
    void this.call(tabId, { op: 'sync', view: null, ...farewell }).finally(() => {
      if (!this.tabs.has(tabId)) this.queue.delete(tabId);
    });
    if (this.grouped.delete(tabId)) void this.api.ungroup([tabId]).catch(() => undefined);
  }

  /**
   * One call into the tab's page, after the ones before it. With `origins`, the indicator is drawn
   * only while the tab shows one of them; on any other page it is taken away instead.
   */
  private call(tabId: number, request: OverlayRequest, origins?: string[]): Promise<unknown> {
    const run = async () => {
      let send = request;
      if (origins) {
        const url = await this.api.url(tabId);
        const origin = url && !isRestrictedUrl(url) ? urlOrigin(url) : null;
        if (!origin || !origins.includes(origin)) send = { op: 'sync', view: null };
      }
      await this.api.overlay(tabId, send);
    };
    const next = (this.queue.get(tabId) ?? Promise.resolve()).then(run).catch(() => {
      // Not drawn (no site access, a restricted page, a closed tab): the next change tries again.
      if (request.op === 'sync' && request.view) this.drawn.delete(tabId);
    });
    this.queue.set(tabId, next);
    return next;
  }

  private async addToGroup(tabId: number): Promise<void> {
    const windowId = await this.api.windowOf(tabId);
    if (windowId === null || !this.tabs.has(tabId)) return;
    const existing = this.groups.get(windowId);
    let groupId: number;
    try {
      groupId = await this.api.group([tabId], existing);
    } catch {
      // The group was closed or emptied by the person: start a new one.
      if (existing === undefined) throw new Error('group failed');
      groupId = await this.api.group([tabId]);
    }
    this.grouped.add(tabId);
    if (groupId !== existing) {
      this.groups.set(windowId, groupId);
      await this.api.styleGroup(groupId, GROUP_TITLE);
    }
    // Released while the group call was in flight.
    if (!this.tabs.has(tabId) && this.grouped.delete(tabId)) await this.api.ungroup([tabId]);
  }
}

/** The Chrome side of TabPresence; null outside Chrome (unit tests pass their own). */
export function chromePresenceApi(): PresenceApi | null {
  if (typeof chrome === 'undefined' || !chrome.tabs?.group || !chrome.tabGroups?.update || !chrome.scripting?.executeScript) return null;
  return {
    async windowOf(tabId) {
      try {
        return (await chrome.tabs.get(tabId)).windowId;
      } catch {
        return null;
      }
    },
    group: (tabIds, groupId) => {
      const ids = tabIds as [number, ...number[]];
      return chrome.tabs.group(groupId === undefined ? { tabIds: ids } : { tabIds: ids, groupId });
    },
    async styleGroup(groupId, title) {
      await chrome.tabGroups.update(groupId, { title, color: 'purple' });
    },
    ungroup: (tabIds) => chrome.tabs.ungroup(tabIds as [number, ...number[]]),
    async url(tabId) {
      try {
        return (await chrome.tabs.get(tabId)).url;
      } catch {
        return undefined;
      }
    },
    async overlay(tabId, request) {
      // The script runs in a content-script world: `storage.local` must be closed to it first.
      if (!(await lockLocalStorage())) throw new Error('storage.local is not locked');
      // Only drawing loads the script; a page without it has nothing to remove, hide or point with.
      return callRuntime(tabId, 'overlay', request, request.op === 'sync' && request.view !== null);
    },
  };
}
