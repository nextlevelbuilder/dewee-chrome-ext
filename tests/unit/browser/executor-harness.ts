/**
 * The executor wired to fakes of Chrome, the page and the person, as the executor tests use it.
 * Shared by the tests of single actions, structured observations and batches.
 */
import { ApprovalBroker } from '@/browser/approvals';
import type { BrowserApi, TabInfo } from '@/browser/chrome-api';
import { Executor, type ExecutionContext, type IndicatorHooks } from '@/browser/executor';
import { isHighRiskTarget, LocalGuard, type ControlState } from '@/browser/policy';
import type { DriverRequest, DriverResponse } from '@/browser/adapters/page-driver';
import type { BrowserCommand, Grant, HistoryOp } from '@/browser/protocol';
import { TabRegistry } from '@/browser/tabs';
import { CaptureStore } from '@/browser/visual/capture-store';

import { AGENT_ID, grant, GRANT_ID, NOW, ORIGIN } from './fixtures';

export interface FakeTab extends TabInfo {
  id: number;
}

/** The id of the oldest approval waiting for the person. */
export function pendingId(approvals: ApprovalBroker): string {
  const first = approvals.pending[0];
  if (!first) throw new Error('no approval is pending');
  return first.id;
}

export interface SetupOptions {
  grant?: Grant;
  page?: (request: DriverRequest) => DriverResponse | Promise<DriverResponse>;
  redirect?: string;
  screenshots?: boolean;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The relay contract the Gateway agreed to; 1 when left out. */
  relayContract?: number;
  webmcp?: boolean;
  visual?: boolean;
  recipes?: boolean;
  /** The Gateway agreed to structured observations, and the person has them on. */
  observation?: boolean;
  /** The Gateway agreed to micro-batches, and the person has them on. */
  batch?: boolean;
  /** Which adapter handed out a tab's refs; Standard when left out. */
  engine?: 'standard' | 'cdp';
  fence?: () => Promise<void>;
  indicator?: IndicatorHooks;
  /** What `chrome.tabs.goBack` and its siblings do: false when Chrome has no page that way. */
  history?: (op: HistoryOp, tab: FakeTab) => boolean;
}

export function setup(options: SetupOptions = {}) {
  const clock = { now: NOW };
  const captures = new CaptureStore();
  const browserTabs = new Map<number, FakeTab>();
  let nextTabId = 100;
  const pageCalls: DriverRequest[] = [];
  /** How often the page pressed an element, whichever operation did it. */
  let clicks = 0;
  const sleeps: number[] = [];
  const statusListeners = new Map<number, Set<(status: string) => void>>();
  const historyCalls: HistoryOp[] = [];
  /** Tabs `open` created that were not navigated yet. */
  const opened = new Set<number>();
  /** Fence and navigation calls, in the order they happened. */
  const events: string[] = [];
  const fence = {
    hold: vi.fn(async (tabId: number, origins: readonly string[]) => {
      await options.fence?.();
      events.push(`hold:${tabId}:${origins.join(',')}`);
    }),
    settle: vi.fn(() => void events.push('settle')),
  };
  const answer = (request: DriverRequest): DriverResponse | Promise<DriverResponse> => {
    if (options.page) return options.page(request);
    if (request.op === 'describe') return { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false } as const;
    if (request.op === 'focused') return { ok: true, op: 'describe', role: 'textbox', name: 'Message', sensitive: false, editable: true } as const;
    if (request.op === 'snapshot') return { ok: true, op: 'snapshot', text: '[e1] button "Next"', url: `${ORIGIN}/`, title: 'Shop' } as const;
    if (request.op === 'waitFor') return { ok: true, op: 'waitFor', met: true } as const;
    if (request.op === 'select') return { ok: true, op: 'select', value: 'Viet Nam' } as const;
    if (request.op === 'extract') return { ok: true, op: 'extract', kind: request.kind, url: `${ORIGIN}/cart`, title: 'Cart', text: 'Order 1042', truncated: false } as const;
    if (request.op === 'screenshot') return { ok: true, op: 'screenshot', data: '/9j/AAAA' } as const;
    return { ok: true, op: request.op } as DriverResponse;
  };
  const api: BrowserApi & { release: ReturnType<typeof vi.fn> } = {
    release: vi.fn(async () => undefined),
    createTab: vi.fn(async () => {
      const id = nextTabId++;
      browserTabs.set(id, { id, url: 'about:blank', title: 'Shop', status: 'complete', active: false });
      opened.add(id);
      return id;
    }),
    updateTab: vi.fn(async (tabId: number, url: string) => {
      const tab = browserTabs.get(tabId);
      // `redirect`: where the first navigation of a tab the agent opened ends up.
      if (tab) tab.url = opened.delete(tabId) ? (options.redirect ?? url) : url;
      events.push(`navigate:${tabId}`);
    }),
    removeTab: vi.fn(async (tabId: number) => {
      browserTabs.delete(tabId);
    }),
    getTab: async (tabId) => {
      const tab = browserTabs.get(tabId);
      return tab ? { ...tab } : null;
    },
    run: vi.fn(async (_tabId: number, request: DriverRequest): Promise<DriverResponse> => {
      pageCalls.push(request);
      if (request.op !== 'clickOrDescribe') {
        const response = await answer(request);
        if (request.op === 'click' && response.ok) clicks += 1;
        return response;
      }
      // As both adapters do it: the element is looked up, and pressed only when that needs no
      // confirmation. What it looks like and what a click does come from the test's `describe` and `click` answers.
      const described = await answer({ ...request, op: 'describe' });
      if (!described.ok || described.op !== 'describe') return described;
      const { role, name, sensitive, editable } = described;
      if (isHighRiskTarget(role, name)) return { ok: true, op: 'clickOrDescribe', needApproval: true, role, name, sensitive, editable };
      const clicked = await answer({ ...request, op: 'click' });
      if (!clicked.ok) return clicked;
      clicks += 1;
      return { ok: true, op: 'clickOrDescribe', needApproval: false, role, name, sensitive, editable };
    }),
    onTabStatus: (tabId, listener) => {
      const listeners = statusListeners.get(tabId) ?? new Set();
      statusListeners.set(tabId, listeners.add(listener));
      return () => listeners.delete(listener);
    },
    history: vi.fn(async (tabId: number, op: HistoryOp) => {
      historyCalls.push(op);
      const tab = browserTabs.get(tabId);
      return tab ? (options.history?.(op, tab) ?? true) : false;
    }),
    hasHostPermission: vi.fn(async (origin: string) => origin === ORIGIN),
  };
  const tabs = new TabRegistry();
  let control: ControlState = 'active';
  let current: Grant | undefined = options.grant ?? grant();
  const approvals = new ApprovalBroker(() => undefined);
  const guard = new LocalGuard(tabs, {
    hasHostPermission: (origin) => api.hasHostPermission(origin),
    tabUrl: async (tabId) => {
      const info = await api.getTab(tabId);
      return info === null ? null : info.url;
    },
    now: () => clock.now,
  });
  const activities: string[] = [];
  /** What the indicator was given to name, in order. */
  const targets: (string | undefined)[] = [];
  const executor = new Executor({
    api,
    tabs,
    guard,
    approvals,
    fence,
    grant: (id) => (current?.grant_id === id ? current : undefined),
    control: () => control,
    screenshots: () => options.screenshots ?? false,
    relayContract: () => options.relayContract ?? 1,
    webmcp: () => options.webmcp ?? false,
    visual: () => options.visual ?? false,
    captures,
    recipes: () => options.recipes ?? false,
    observation: () => options.observation ?? false,
    batch: () => options.batch ?? false,
    engineFor: () => options.engine ?? 'standard',
    indicator: options.indicator,
    onActivity: (activity, running) => {
      activities.push(`${running ? 'start' : 'end'}:${activity.action}`);
      if (running) targets.push(activity.target);
    },
    onTabsChanged: () => undefined,
    now: () => clock.now,
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      if (signal.aborted) throw signal.reason;
      await options.sleep?.(ms, signal);
    },
  });
  /** Chrome reports a new loading status of the tab, as `chrome.tabs.onUpdated` would. */
  const tabStatus = (tabId: number, status: 'loading' | 'complete') => {
    const tab = browserTabs.get(tabId);
    if (tab) tab.status = status;
    for (const listener of [...(statusListeners.get(tabId) ?? [])]) listener(status);
  };
  /** An owned tab `t1` on the granted origin. */
  const ownTab = (url = `${ORIGIN}/cart`) => {
    browserTabs.set(7, { id: 7, url, title: 'Cart', status: 'complete', active: true });
    return tabs.add(7, GRANT_ID, AGENT_ID);
  };
  const run = (cmd: BrowserCommand, signal = new AbortController().signal) => {
    const context: ExecutionContext = { sideEffect: false };
    return { promise: executor.execute(cmd, signal, context), context };
  };
  return {
    api,
    executor,
    tabs,
    approvals,
    fence,
    events,
    browserTabs,
    pageCalls,
    historyCalls,
    clicks: () => clicks,
    sleeps,
    tabStatus,
    listening: (tabId: number) => statusListeners.get(tabId)?.size ?? 0,
    activities,
    targets,
    ownTab,
    run,
    setControl: (state: ControlState) => (control = state),
    setGrant: (value: Grant | undefined) => (current = value),
    clock,
    captures,
  };
}

export const opsOf = (calls: DriverRequest[]) => calls.map((c) => c.op);
