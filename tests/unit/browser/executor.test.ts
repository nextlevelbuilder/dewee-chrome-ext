import { ApprovalBroker } from '@/browser/approvals';
import type { BrowserApi, TabInfo } from '@/browser/chrome-api';
import { CommandError, Executor, type ExecutionContext, type IndicatorHooks } from '@/browser/executor';
import { isHighRiskTarget, LocalGuard, type ControlState } from '@/browser/policy';
import { choiceNeedsApproval } from '@/browser/risk';
import type { DriverRequest, DriverResponse, ScreenshotGeometry } from '@/browser/adapters/page-driver';
import { actionParamsSchemas, actionResultSchemas, type BrowserCommand, type Grant, type HistoryOp } from '@/browser/protocol';
import { TabRegistry } from '@/browser/tabs';
import { CaptureStore } from '@/browser/visual/capture-store';
import { CAPTURE_TTL_MS } from '@/browser/visual/geometry';

type PageRequest = DriverRequest;
type PageResponse = DriverResponse;
import { AGENT_ID, command, grant, GRANT_ID, NOW, ORIGIN, OTHER_AGENT_ID } from './fixtures';
import { flush } from './fake-socket';

interface FakeTab extends TabInfo {
  id: number;
}

/** The id of the oldest approval waiting for the person. */
function pendingId(approvals: ApprovalBroker): string {
  const first = approvals.pending[0];
  if (!first) throw new Error('no approval is pending');
  return first.id;
}

interface SetupOptions {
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
  fence?: () => Promise<void>;
  indicator?: IndicatorHooks;
  /** What `chrome.tabs.goBack` and its siblings do: false when Chrome has no page that way. */
  history?: (op: HistoryOp, tab: FakeTab) => boolean;
}

function setup(options: SetupOptions = {}) {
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

const opsOf = (calls: PageRequest[]) => calls.map((c) => c.op);

type Description = { role: string; name: string; sensitive?: boolean; editable?: boolean };

/** A page whose `describe` (and `focused`) answers come from `next()`, called once per lookup. */
function describing(next: () => Description): (request: PageRequest) => PageResponse {
  return (request) => {
    if (request.op === 'describe' || request.op === 'focused') {
      const d = next();
      return { ok: true, op: 'describe', role: d.role, name: d.name, sensitive: d.sensitive ?? false, editable: d.editable ?? false };
    }
    return { ok: true, op: request.op } as PageResponse;
  };
}

describe('Executor: open', () => {
  it('opens a granted site in a new owned tab', async () => {
    const t = setup();
    const { promise, context } = t.run(command('open', { url: `${ORIGIN}/products` }));
    await expect(promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/products`, title: 'Shop' });
    expect(context.sideEffect).toBe(true);
    expect(t.tabs.get('t1')).toMatchObject({ tabId: 100, grantId: GRANT_ID });
    expect(t.activities).toEqual(['start:open', 'start:open', 'start:open', 'end:open']);
  });

  it('refuses a site outside the grant without opening anything', async () => {
    const t = setup();
    await expect(t.run(command('open', { url: 'https://evil.example.test/' })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    expect(t.api.createTab).not.toHaveBeenCalled();
  });

  it('refuses restricted pages', async () => {
    const t = setup();
    await expect(t.run(command('open', { url: 'chrome://settings' })).promise).rejects.toMatchObject({ code: 'restricted_page' });
    await expect(t.run(command('open', { url: 'file:///etc/passwd' })).promise).rejects.toMatchObject({ code: 'restricted_page' });
  });

  it('closes the tab when a redirect leaves the grant', async () => {
    const t = setup({ redirect: 'https://login.other.test/' });
    await expect(t.run(command('open', { url: `${ORIGIN}/` })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    expect(t.api.removeTab).toHaveBeenCalledWith(100);
    expect(t.tabs.get('t1')?.closed).toBe(true);
  });
});

describe('Executor: navigation fence', () => {
  it('opens a blank tab and navigates it only after Chrome holds it inside the grant', async () => {
    const t = setup();
    await t.run(command('open', { url: `${ORIGIN}/products` })).promise;
    expect(t.api.createTab).toHaveBeenCalledWith();
    expect(t.events).toEqual([`hold:100:${ORIGIN}`, 'navigate:100']);
    expect(t.api.updateTab).toHaveBeenCalledWith(100, `${ORIGIN}/products`);
  });

  it('closes the new tab without navigating when it cannot be fenced', async () => {
    const t = setup({ fence: () => Promise.reject(new Error('Chrome refused the rules')) });
    await expect(t.run(command('open', { url: `${ORIGIN}/products` })).promise).rejects.toMatchObject({ code: 'internal' });
    expect(t.api.updateTab).not.toHaveBeenCalled();
    expect(t.api.removeTab).toHaveBeenCalledWith(100);
    expect(t.tabs.get('t1')?.closed).toBe(true);
  });

  it('does not navigate a new tab when the grant was revoked while it was being fenced', async () => {
    const t = setup({ fence: async () => void t.setGrant(grant({ revoked_at: new Date(NOW).toISOString() })) });
    await expect(t.run(command('open', { url: `${ORIGIN}/products` })).promise).rejects.toMatchObject({ code: 'grant_revoked' });
    expect(t.api.updateTab).not.toHaveBeenCalled();
    expect(t.api.removeTab).toHaveBeenCalledWith(100);
  });

  it.each([
    ['navigate', { tab: 't1', url: `${ORIGIN}/orders` }],
    ['click', { tab: 't1', ref: 'e1', generation: 1 }],
    ['type', { tab: 't1', ref: 'e1', generation: 1, text: 'hello' }],
    ['press', { tab: 't1', key: 'Tab' }],
  ] as const)('holds the tab inside the grant before %s, and lets the rules follow after', async (action, params) => {
    const t = setup({ page: describing(() => ({ role: 'textbox', name: 'Search', editable: true })) });
    t.ownTab();
    await t.run(command(action, params as never)).promise;
    expect(t.events[0]).toBe(`hold:7:${ORIGIN}`);
    expect(t.events.at(-1)).toBe('settle');
    // Held before anything reached the page or the tab.
    expect(t.fence.hold.mock.invocationCallOrder[0]).toBeLessThan(Math.min(...vi.mocked(t.api.run).mock.invocationCallOrder, ...vi.mocked(t.api.updateTab).mock.invocationCallOrder));
  });

  it.each(['navigate', 'click', 'type', 'press'] as const)('refuses %s, with nothing sent, when the tab cannot be fenced', async (action) => {
    const t = setup({ fence: () => Promise.reject(new Error('Chrome refused the rules')) });
    t.ownTab();
    const params = { navigate: { tab: 't1', url: `${ORIGIN}/orders` }, click: { tab: 't1', ref: 'e1', generation: 1 }, type: { tab: 't1', ref: 'e1', generation: 1, text: 'hello' }, press: { tab: 't1', key: 'Tab' } }[action];
    const { promise, context } = t.run(command(action, params as never));
    await expect(promise).rejects.toMatchObject({ code: 'internal' });
    expect(context.sideEffect).toBe(false);
    expect(t.api.run).not.toHaveBeenCalled();
    expect(t.api.updateTab).not.toHaveBeenCalled();
    // The tab is free again for the next command.
    expect(t.tabs.lease('t1')).toBe(true);
  });

  it('marks the tab as acted in only while such a command runs', async () => {
    let during: boolean | undefined;
    const t = setup({ fence: async () => void (during = t.tabs.isActing('t1')) });
    t.ownTab();
    await t.run(command('press', { tab: 't1', key: 'Tab' })).promise;
    expect(during).toBe(true);
    expect(t.tabs.isActing('t1')).toBe(false);
  });

  it('asks for no fence to read, wait, scroll or close', async () => {
    const t = setup();
    t.ownTab();
    await t.run(command('snapshot', { tab: 't1' })).promise;
    await t.run(command('scroll', { tab: 't1', direction: 'down' })).promise;
    await t.run(command('wait', { tab: 't1', ms: 10 })).promise;
    await t.run(command('tabs', {})).promise;
    await t.run(command('close', { tab: 't1' })).promise;
    expect(t.fence.hold).not.toHaveBeenCalled();
    expect(t.fence.settle).not.toHaveBeenCalled();
  });
});

describe('Executor: local policy', () => {
  it('refuses while paused, and when the grant was revoked', async () => {
    const t = setup();
    t.ownTab();
    t.setControl('paused');
    await expect(t.run(command('snapshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'device_paused' });
    t.setControl('active');
    t.setGrant(undefined);
    await expect(t.run(command('snapshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'no_grant' });
  });

  it('refuses a tab it does not own and a tab that now shows another site', async () => {
    const t = setup();
    await expect(t.run(command('snapshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'tab_not_owned' });
    t.ownTab('https://elsewhere.example.test/');
    await expect(t.run(command('snapshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    await expect(t.run(command('navigate', { tab: 't1', url: `${ORIGIN}/` })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
  });

  it('refuses screenshots unless the debugger is on', async () => {
    const t = setup();
    t.ownTab();
    await expect(t.run(command('screenshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(opsOf(t.pageCalls)).toEqual([]);
  });

  it('takes a screenshot of a granted page and lets go of the tab after', async () => {
    const t = setup({ screenshots: true });
    t.ownTab();
    await expect(t.run(command('screenshot', { tab: 't1' })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, mime: 'image/jpeg', data_base64: '/9j/AAAA' });
    expect(t.api.release).toHaveBeenCalledWith(7);
  });

  it('refuses a screenshot of a page that left the grant, before taking it', async () => {
    const t = setup({ screenshots: true });
    t.ownTab('https://elsewhere.example.test/');
    await expect(t.run(command('screenshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    expect(opsOf(t.pageCalls)).toEqual([]);
  });

  it('passes on the adapter refusing a screenshot (debugger busy)', async () => {
    const t = setup({ screenshots: true, page: () => ({ ok: false, code: 'debugger_unavailable' }) });
    t.ownTab();
    await expect(t.run(command('screenshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'debugger_unavailable' });
    expect(t.api.release).toHaveBeenCalledWith(7);
  });

  it('refuses a screenshot above the Gateway limit', async () => {
    const t = setup({ screenshots: true, page: () => ({ ok: true, op: 'screenshot', data: 'A'.repeat(1536 * 1024 * 2) }) });
    t.ownTab();
    await expect(t.run(command('screenshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'internal' });
  });

  it('allows one command per tab at a time', async () => {
    let release: (value: PageResponse) => void = () => undefined;
    const t = setup({
      page: (request) => ({ ok: true, op: request.op }) as PageResponse,
    });
    t.ownTab();
    t.api.run = vi.fn(() => new Promise<PageResponse>((resolve) => (release = resolve)));
    const first = t.run(command('scroll', { tab: 't1', direction: 'down' }));
    await flush();
    await expect(t.run(command('scroll', { tab: 't1', direction: 'up' })).promise).rejects.toMatchObject({ code: 'busy' });
    release({ ok: true, op: 'scroll' });
    await expect(first.promise).resolves.toEqual({ tab: 't1' });
  });
});

describe('Executor: click and type', () => {
  it('rejects a ref from an older generation before touching the page', async () => {
    const t = setup();
    t.ownTab();
    t.tabs.bump(7);
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(opsOf(t.pageCalls)).toEqual([]);
  });

  it('clicks a low-risk element without asking', async () => {
    const t = setup();
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart' });
    // One page call looks the element up, outlines it and clicks it; the watcher goes in once per document.
    expect(opsOf(t.pageCalls)).toEqual(['watch', 'clickOrDescribe']);
    expect(t.clicks()).toBe(1);
    expect(t.api.release).toHaveBeenCalledWith(7);
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).resolves.toMatchObject({ tab: 't1' });
    expect(opsOf(t.pageCalls)).toEqual(['watch', 'clickOrDescribe', 'clickOrDescribe']);
    expect(t.clicks()).toBe(2);
  });

  it('never sleeps a fixed time around a click, and not at all after typing without submit', async () => {
    const t = setup({ page: (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'textbox', name: 'Search', sensitive: false, editable: true } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).resolves.toMatchObject({ tab: 't1' });
    // Only the short wait for a navigation to begin.
    expect(t.sleeps).toEqual([60]);
    await expect(t.run(command('type', { tab: 't1', ref: 'e1', generation: 1, text: 'shoes' })).promise).resolves.toMatchObject({ tab: 't1' });
    expect(t.sleeps).toEqual([60]);
    expect(opsOf(t.pageCalls)).toEqual(['watch', 'clickOrDescribe', 'describe', 'type']);
    expect(t.listening(7)).toBe(0);
  });

  it('installs the input watcher again after the page changed, the generation moved or an attempt failed', async () => {
    let refuseWatch = true;
    const t = setup({
      page: (request) => {
        if (request.op === 'watch' && refuseWatch) return { ok: false, code: 'origin_not_granted' };
        if (request.op === 'describe') return { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false };
        return { ok: true, op: request.op } as PageResponse;
      },
    });
    t.ownTab();
    const click = (generation: number) => t.run(command('click', { tab: 't1', ref: 'e1', generation })).promise;
    const watches = () => opsOf(t.pageCalls).filter((op) => op === 'watch').length;
    // A watcher that could not be installed is not remembered as installed.
    await click(1);
    refuseWatch = false;
    await click(1);
    expect(watches()).toBe(2);
    await click(1);
    expect(watches()).toBe(2);
    // A navigation, a reload or a load that finished may have put a new document in the tab.
    t.executor.pageChanged(7);
    await click(1);
    expect(watches()).toBe(3);
    // A new generation (a large DOM change) asks again too.
    t.tabs.bump(7);
    await click(2);
    expect(watches()).toBe(4);
  });

  it('denies a high-risk click when no side panel is open', async () => {
    const t = setup({ page: (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'button', name: 'Place order', sensitive: false, editable: false } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).rejects.toMatchObject({ code: 'approval_denied' });
    expect(t.clicks()).toBe(0);
    expect(opsOf(t.pageCalls)).not.toContain('click');
  });

  it('asks the side panel and follows the answer', async () => {
    const t = setup({ page: (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'button', name: 'Delete account', sensitive: false, editable: false } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    t.approvals.panelOpened();

    const denied = t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 }));
    await flush();
    expect(t.approvals.pending).toMatchObject([{ action: 'click', target: 'Delete account', domain: 'shop.example.test', agentName: 'Researcher', channel: 'telegram' }]);
    t.approvals.answer(pendingId(t.approvals), false);
    await expect(denied.promise).rejects.toMatchObject({ code: 'approval_denied' });
    expect(t.clicks()).toBe(0);
    expect(denied.context.sideEffect).toBe(false);

    const approved = t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 }));
    await flush();
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(approved.promise).resolves.toMatchObject({ tab: 't1' });
    // Described again after the answer, then clicked with the plain click.
    expect(opsOf(t.pageCalls).slice(-3)).toEqual(['clickOrDescribe', 'describe', 'click']);
    expect(t.clicks()).toBe(1);
    expect(approved.context.sideEffect).toBe(true);
  });

  it('denies a pending approval when the panel closes', async () => {
    const t = setup({ page: (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'button', name: 'Pay now', sensitive: false, editable: false } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    t.approvals.panelOpened();
    const run = t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 }));
    await flush();
    t.approvals.panelClosed();
    await expect(run.promise).rejects.toMatchObject({ code: 'approval_denied' });
  });

  it('re-checks Pause after the approval and before the click', async () => {
    const t = setup({ page: (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'button', name: 'Submit', sensitive: false, editable: false } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    t.approvals.panelOpened();
    const run = t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 }));
    await flush();
    t.setControl('paused');
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(run.promise).rejects.toMatchObject({ code: 'device_paused' });
    expect(t.clicks()).toBe(0);
    expect(opsOf(t.pageCalls)).not.toContain('click');
  });

  it('refuses typing into a sensitive field', async () => {
    const t = setup({ page: (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'textbox', name: 'Password', sensitive: true, editable: true } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    await expect(t.run(command('type', { tab: 't1', ref: 'e2', generation: 1, text: 'hunter2' })).promise).rejects.toMatchObject({ code: 'sensitive_field' });
    expect(opsOf(t.pageCalls)).not.toContain('type');
  });

  it('asks before typing with submit', async () => {
    const t = setup({ page: (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'textbox', name: 'Search', sensitive: false, editable: true } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    await expect(t.run(command('type', { tab: 't1', ref: 'e2', generation: 1, text: 'shoes', submit: true })).promise).rejects.toMatchObject({ code: 'approval_denied' });
    await expect(t.run(command('type', { tab: 't1', ref: 'e2', generation: 1, text: 'shoes' })).promise).resolves.toMatchObject({ tab: 't1' });
  });

  it('reports outcome_unknown when the adapter failed after input may have reached the page', async () => {
    for (const action of ['click', 'type', 'press'] as const) {
      const t = setup({
        page: (request) => {
          if (request.op === action) return { ok: false, code: 'debugger_unavailable', effect: 'maybe' };
          if (request.op === 'describe' || request.op === 'focused') return { ok: true, op: 'describe', role: 'textbox', name: 'Search', sensitive: false, editable: true };
          return { ok: true, op: request.op } as PageResponse;
        },
      });
      t.ownTab();
      const params = action === 'press' ? { tab: 't1', key: 'Tab' as const } : action === 'type' ? { tab: 't1', ref: 'e1', generation: 1, text: 'shoes' } : { tab: 't1', ref: 'e1', generation: 1 };
      await expect(t.run(command(action, params)).promise).rejects.toMatchObject({ code: 'outcome_unknown' });
    }
  });

  it('keeps the specific code when the adapter refused before any input', async () => {
    const t = setup({ page: (request) => (request.op === 'click' ? { ok: false, code: 'origin_not_granted' } : request.op === 'describe' ? { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
  });

  it('marks a side effect only once the page action starts', async () => {
    const t = setup();
    t.ownTab();
    const controller = new AbortController();
    controller.abort();
    const run = t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 }), controller.signal);
    await expect(run.promise).rejects.toMatchObject({ code: 'cancelled' });
    expect(run.context.sideEffect).toBe(false);
  });
});

describe('Executor: approvals', () => {
  it('asks before Enter, naming the focused element', async () => {
    const t = setup();
    t.ownTab();
    // No side panel: refused, nothing pressed.
    await expect(t.run(command('press', { tab: 't1', key: 'Enter' })).promise).rejects.toMatchObject({ code: 'approval_denied' });
    expect(opsOf(t.pageCalls)).not.toContain('press');

    t.approvals.panelOpened();
    const denied = t.run(command('press', { tab: 't1', key: 'Enter' }));
    await flush();
    expect(t.approvals.pending).toMatchObject([{ action: 'press', target: 'Message', submit: true, domain: 'shop.example.test' }]);
    t.approvals.answer(pendingId(t.approvals), false);
    await expect(denied.promise).rejects.toMatchObject({ code: 'approval_denied' });
    expect(opsOf(t.pageCalls)).not.toContain('press');

    const approved = t.run(command('press', { tab: 't1', key: 'Enter' }));
    await flush();
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(approved.promise).resolves.toEqual({ tab: 't1' });
    expect(opsOf(t.pageCalls)).toContain('press');
  });

  it('presses other keys without asking', async () => {
    const t = setup();
    t.ownTab();
    await expect(t.run(command('press', { tab: 't1', key: 'Tab' })).promise).resolves.toEqual({ tab: 't1' });
    expect(opsOf(t.pageCalls)).toEqual(['watch', 'focused', 'press']);
  });

  it('sends no key at all to a password field', async () => {
    const t = setup({ page: describing(() => ({ role: 'textbox', name: 'Password', sensitive: true, editable: true })) });
    t.ownTab();
    await expect(t.run(command('press', { tab: 't1', key: 'Backspace' })).promise).rejects.toMatchObject({ code: 'sensitive_field' });
    await expect(t.run(command('press', { tab: 't1', key: 'Tab' })).promise).rejects.toMatchObject({ code: 'sensitive_field' });
    expect(opsOf(t.pageCalls)).not.toContain('press');
  });

  it('sends no key when focus is in a frame the grant does not cover', async () => {
    const t = setup({ page: (request) => (request.op === 'focused' ? { ok: false, code: 'origin_not_granted' } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    const run = t.run(command('press', { tab: 't1', key: 'ArrowDown' }));
    await expect(run.promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    expect(run.context.sideEffect).toBe(false);
    expect(opsOf(t.pageCalls)).not.toContain('press');
  });

  it('refuses Enter when focus moved while the person decided', async () => {
    const names = ['Search', 'Send payment'];
    const t = setup({ page: describing(() => ({ role: 'textbox', name: names.shift() ?? 'Send payment', editable: true })) });
    t.ownTab();
    t.approvals.panelOpened();
    const run = t.run(command('press', { tab: 't1', key: 'Enter' }));
    await flush();
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(run.promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(opsOf(t.pageCalls)).not.toContain('press');
  });

  it('refuses a click when the element changed while the person decided', async () => {
    const names = ['Delete draft', 'Delete account'];
    const t = setup({ page: describing(() => ({ role: 'button', name: names.shift() ?? 'Delete account' })) });
    t.ownTab();
    t.approvals.panelOpened();
    const run = t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 }));
    await flush();
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(run.promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(t.clicks()).toBe(0);
    expect(opsOf(t.pageCalls)).not.toContain('click');
  });

  it('shows a clipped preview of the text it would type and submit', async () => {
    const t = setup({ page: describing(() => ({ role: 'textbox', name: 'Message', editable: true })) });
    t.ownTab();
    t.approvals.panelOpened();
    const text = `Hello\n\n  there ${'x'.repeat(400)}`;
    const run = t.run(command('type', { tab: 't1', ref: 'e2', generation: 1, text, submit: true }));
    await flush();
    const [pending] = t.approvals.pending;
    expect(pending).toMatchObject({ action: 'type', target: 'Message', submit: true });
    expect(pending?.preview?.startsWith('Hello there x')).toBe(true);
    expect(pending?.preview?.length).toBe(160);
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(run.promise).resolves.toMatchObject({ tab: 't1' });
    expect(t.pageCalls.find((c) => c.op === 'type')).toMatchObject({ text, submit: true });
  });

  it('gives no preview for a high-risk click', async () => {
    const t = setup({ page: describing(() => ({ role: 'button', name: 'Pay now' })) });
    t.ownTab();
    t.approvals.panelOpened();
    const run = t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 }));
    await flush();
    expect(t.approvals.pending[0]?.preview).toBeUndefined();
    t.approvals.answer(pendingId(t.approvals), false);
    await expect(run.promise).rejects.toMatchObject({ code: 'approval_denied' });
  });
});

describe('Executor: waiting for a page to load', () => {
  /** A sleep that lets timers and tab events through, as real time would. */
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
  const button = (request: PageRequest): PageResponse =>
    request.op === 'describe' ? { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false } : ({ ok: true, op: request.op } as PageResponse);

  it('waits for a navigation a click started, until Chrome reports it complete', async () => {
    const t = setup({
      sleep: tick,
      page: (request) => {
        if (request.op === 'click') {
          t.tabStatus(7, 'loading');
          const tab = t.browserTabs.get(7);
          if (tab) tab.url = `${ORIGIN}/checkout`;
        }
        return button(request);
      },
    });
    t.ownTab();
    let settled = false;
    const click = t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise.finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    t.tabStatus(7, 'complete');
    await expect(click).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/checkout`, title: 'Cart' });
    expect(t.listening(7)).toBe(0);
  });

  it('answers a click that starts no navigation after the short grace only', async () => {
    const t = setup({ sleep: tick, page: button });
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).resolves.toMatchObject({ tab: 't1' });
    expect(t.sleeps).toEqual([60]);
  });

  it('does not take the old page being complete for the end of a navigation it just asked for', async () => {
    // Real waits here: the navigation shows up well inside the grace it is given.
    const t = setup({ sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)) });
    t.ownTab();
    vi.mocked(t.api.updateTab).mockImplementation(async (tabId, url) => {
      // Chrome answers before the navigation shows: the tab still says `complete` for the old page.
      setTimeout(() => {
        t.tabStatus(tabId, 'loading');
        const tab = t.browserTabs.get(tabId);
        if (tab) tab.url = url;
        setTimeout(() => t.tabStatus(tabId, 'complete'), 10);
      }, 5);
    });
    await expect(t.run(command('navigate', { tab: 't1', url: `${ORIGIN}/orders` })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/orders`, title: 'Cart' });
    expect(t.listening(7)).toBe(0);
  });

  it('gives a navigation that never shows as loading (same document) a bounded grace', async () => {
    const t = setup();
    t.ownTab();
    await expect(t.run(command('navigate', { tab: 't1', url: `${ORIGIN}/cart#items` })).promise).resolves.toMatchObject({ url: `${ORIGIN}/cart#items` });
    expect(t.sleeps).toEqual([100]);
  });

  it('still finds the page loaded when the status events are missed', async () => {
    const t = setup({ sleep: tick });
    t.ownTab();
    vi.mocked(t.api.updateTab).mockImplementation(async (tabId, url) => {
      const tab = t.browserTabs.get(tabId);
      if (!tab) return;
      tab.url = url;
      tab.status = 'loading';
      setTimeout(() => (tab.status = 'complete'), 10);
    });
    await expect(t.run(command('navigate', { tab: 't1', url: `${ORIGIN}/orders` })).promise).resolves.toMatchObject({ url: `${ORIGIN}/orders` });
  });

  it('stops listening when the command is cancelled while the page loads', async () => {
    const t = setup({
      sleep: tick,
      page: (request) => {
        if (request.op === 'click') t.tabStatus(7, 'loading');
        return button(request);
      },
    });
    t.ownTab();
    const controller = new AbortController();
    const click = t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 }), controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(new Error('stopped'));
    await expect(click.promise).rejects.toBeDefined();
    expect(click.context.sideEffect).toBe(true);
    expect(t.listening(7)).toBe(0);
  });

  it('reports a submit the adapter could not confirm when a navigation began, and leaves it out otherwise', async () => {
    const typed = (navigates: boolean, submitted?: boolean) => {
      const t = setup({
        sleep: tick,
        page: (request) => {
          if (request.op === 'describe') return { ok: true, op: 'describe', role: 'textbox', name: 'Search', sensitive: false, editable: true };
          if (request.op !== 'type') return { ok: true, op: request.op } as PageResponse;
          if (navigates) {
            t.tabStatus(7, 'loading');
            setTimeout(() => t.tabStatus(7, 'complete'), 5);
          }
          return { ok: true, op: 'type', value: 'shoes', ...(submitted !== undefined ? { submitted } : {}) };
        },
      });
      t.ownTab();
      t.approvals.panelOpened();
      const run = t.run(command('type', { tab: 't1', ref: 'e2', generation: 1, text: 'shoes', submit: true }));
      void flush().then(() => t.approvals.answer(pendingId(t.approvals), true));
      return run.promise;
    };
    await expect(typed(true)).resolves.toMatchObject({ value: 'shoes', submitted: true });
    await expect(typed(false)).resolves.not.toHaveProperty('submitted');
    // What the adapter did see is passed on as it is.
    await expect(typed(true, false)).resolves.toMatchObject({ submitted: false });
  });
});

describe('Executor: leaving the grant', () => {
  it('reports origin_not_granted when a click lands on another site', async () => {
    const t = setup();
    t.ownTab();
    const run = vi.mocked(t.api.run);
    const original = run.getMockImplementation();
    if (!original) throw new Error('the fake page has no implementation');
    run.mockImplementation(async (tabId, request) => {
      if (request.op === 'clickOrDescribe') {
        const tab = t.browserTabs.get(7);
        if (tab) tab.url = 'https://elsewhere.example.test/';
      }
      return original(tabId, request);
    });
    const click = t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 }));
    await expect(click.promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    expect(click.context.sideEffect).toBe(true);
  });

  it('refuses to navigate outside the grant, to restricted pages, or from a page that left the grant', async () => {
    const t = setup();
    t.ownTab();
    await expect(t.run(command('navigate', { tab: 't1', url: 'https://evil.example.test/' })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    await expect(t.run(command('navigate', { tab: 't1', url: 'chrome://settings' })).promise).rejects.toMatchObject({ code: 'restricted_page' });
    expect(t.api.updateTab).not.toHaveBeenCalled();
    const shown = t.browserTabs.get(7);
    if (shown) shown.url = 'https://elsewhere.example.test/';
    await expect(t.run(command('navigate', { tab: 't1', url: `${ORIGIN}/` })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    expect(t.api.updateTab).not.toHaveBeenCalled();
  });

  it('navigates within the grant', async () => {
    const t = setup();
    t.ownTab();
    await expect(t.run(command('navigate', { tab: 't1', url: `${ORIGIN}/orders` })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/orders`, title: 'Cart' });
  });

  it('refuses to open about:blank', async () => {
    const t = setup();
    await expect(t.run(command('open', { url: 'about:blank' })).promise).rejects.toMatchObject({ code: 'restricted_page' });
    expect(t.api.createTab).not.toHaveBeenCalled();
  });

  it('closes a tab created after the command was cancelled', async () => {
    const t = setup();
    const controller = new AbortController();
    vi.mocked(t.api.createTab).mockImplementationOnce(async () => {
      t.browserTabs.set(100, { id: 100, url: 'about:blank', title: 'Shop', status: 'complete', active: false });
      controller.abort();
      return 100;
    });
    await expect(t.run(command('open', { url: `${ORIGIN}/` }), controller.signal).promise).rejects.toMatchObject({ code: 'cancelled' });
    expect(t.api.removeTab).toHaveBeenCalledWith(100);
    expect(t.tabs.get('t1')).toBeUndefined();
  });
});

describe('Executor: wait', () => {
  type WaitFor = Extract<PageRequest, { op: 'waitFor' }>;
  /** A page where the condition never holds; `onLookup` runs on each slice. */
  function neverMet(onLookup: (count: number, request: WaitFor) => void = () => undefined) {
    let lookups = 0;
    return (request: PageRequest): PageResponse => {
      if (request.op !== 'waitFor') return { ok: true, op: request.op } as PageResponse;
      lookups += 1;
      onLookup(lookups, request);
      return { ok: true, op: 'waitFor', met: false };
    };
  }
  const waits = (calls: PageRequest[]) => calls.filter((call): call is WaitFor => call.op === 'waitFor');

  it('sleeps a fixed time without touching the page', async () => {
    const t = setup({ relayContract: 2 });
    t.ownTab();
    await expect(t.run(command('wait', { tab: 't1', ms: 500 })).promise).resolves.toEqual({ tab: 't1' });
    expect(t.sleeps).toEqual([500]);
    expect(t.pageCalls).toEqual([]);
  });

  it('waits for text inside the page, in the contract 1 shape and the contract 2 one', async () => {
    const t = setup({ relayContract: 2 });
    t.ownTab();
    await expect(t.run(command('wait', { tab: 't1', text: 'Order placed' })).promise).resolves.toEqual({ tab: 't1' });
    await expect(t.run(command('wait', { tab: 't1', until: 'text_gone', text: 'Loading' })).promise).resolves.toEqual({ tab: 't1' });
    expect(waits(t.pageCalls)).toMatchObject([
      { until: 'text', text: 'Order placed' },
      { until: 'text_gone', text: 'Loading' },
    ]);
    // The page waits; the worker does not poll.
    expect(t.sleeps).toEqual([]);
  });

  it('asks the page in slices no longer than two seconds and reports a timeout when the time is up', async () => {
    const t = setup({ relayContract: 2,  page: neverMet() });
    t.ownTab();
    await expect(t.run(command('wait', { tab: 't1', until: 'dom_idle' })).promise).rejects.toMatchObject({ code: 'timeout', message: 'The page did not stop changing in time' });
    const slices = waits(t.pageCalls).map((call) => call.timeoutMs);
    expect(slices.length).toBeGreaterThan(1);
    for (const slice of slices) expect(slice).toBeLessThanOrEqual(2_000);
    expect(slices.reduce((sum, slice) => sum + slice, 0)).toBe(10_000);
  });

  it('stops waiting when Pause is pressed, and says nothing about the page', async () => {
    let pause = () => undefined as unknown;
    const t = setup({ relayContract: 2,  page: neverMet((count) => count === 2 && pause()) });
    pause = () => t.setControl('paused');
    t.ownTab();
    await expect(t.run(command('wait', { tab: 't1', text: 'Order placed' })).promise).rejects.toMatchObject({ code: 'device_paused' });
    expect(waits(t.pageCalls)).toHaveLength(2);
  });

  it('stops waiting when the grant is revoked, even if the page then says the condition holds', async () => {
    const t = setup({ relayContract: 2, 
      page: (request) => {
        if (request.op !== 'waitFor') return { ok: true, op: request.op } as PageResponse;
        t.setGrant(undefined);
        return { ok: true, op: 'waitFor', met: true };
      },
    });
    t.ownTab();
    await expect(t.run(command('wait', { tab: 't1', until: 'text', text: 'Order placed' })).promise).rejects.toMatchObject({ code: 'no_grant' });
  });

  it('does not report a condition met on a page that left the grant', async () => {
    const t = setup({ relayContract: 2, 
      page: (request) => {
        if (request.op !== 'waitFor') return { ok: true, op: request.op } as PageResponse;
        const tab = t.browserTabs.get(7);
        if (tab) tab.url = 'https://elsewhere.example.test/';
        return { ok: true, op: 'waitFor', met: true };
      },
    });
    t.ownTab();
    await expect(t.run(command('wait', { tab: 't1', until: 'text', text: 'Welcome' })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
  });

  it('sets the wait up again in the next document after a navigation', async () => {
    let calls = 0;
    const t = setup({ relayContract: 2, 
      page: (request) => {
        if (request.op !== 'waitFor') return { ok: true, op: request.op } as PageResponse;
        calls += 1;
        // The document went away under the first wait.
        return calls === 1 ? { ok: false, code: 'internal' } : { ok: true, op: 'waitFor', met: true };
      },
    });
    t.ownTab();
    await expect(t.run(command('wait', { tab: 't1', until: 'text', text: 'Order placed' })).promise).resolves.toEqual({ tab: 't1' });
    expect(calls).toBe(2);
    expect(t.sleeps).toEqual([250]);
  });

  it('passes on a refusal that waiting does not change', async () => {
    const t = setup({ relayContract: 2,  page: (request) => (request.op === 'waitFor' ? { ok: false, code: 'stale_ref' } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    await expect(t.run(command('wait', { tab: 't1', until: 'ref_visible', ref: 'e3', generation: 1 })).promise).rejects.toMatchObject({ code: 'stale_ref' });
  });

  it('treats a ref of an older page as gone, and refuses to wait for it to show', async () => {
    const t = setup({ relayContract: 2 });
    t.ownTab();
    t.tabs.bump(7);
    await expect(t.run(command('wait', { tab: 't1', until: 'ref_gone', ref: 'e3', generation: 1 })).promise).resolves.toEqual({ tab: 't1' });
    await expect(t.run(command('wait', { tab: 't1', until: 'ref_visible', ref: 'e3', generation: 1 })).promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(t.pageCalls).toEqual([]);
    await expect(t.run(command('wait', { tab: 't1', until: 'ref_visible', ref: 'e3', generation: 2 })).promise).resolves.toEqual({ tab: 't1' });
    expect(waits(t.pageCalls)).toMatchObject([{ until: 'ref_visible', ref: 'e3', generation: 2 }]);
  });

  it('reads the address for url_contains from the tab, never from the page', async () => {
    const t = setup({ relayContract: 2, 
      sleep: async () => {
        const tab = t.browserTabs.get(7);
        if (tab) tab.url = `${ORIGIN}/checkout/done`;
      },
    });
    t.ownTab();
    await expect(t.run(command('wait', { tab: 't1', until: 'url_contains', text: '/checkout' })).promise).resolves.toEqual({ tab: 't1' });
    expect(t.pageCalls).toEqual([]);
    expect(t.sleeps).toEqual([200]);
  });

  it('refuses url_contains once the tab shows a site outside the grant, and times out when it never matches', async () => {
    const left = setup({ relayContract: 2, 
      sleep: async () => {
        const tab = left.browserTabs.get(7);
        if (tab) tab.url = 'https://elsewhere.example.test/checkout';
      },
    });
    left.ownTab();
    await expect(left.run(command('wait', { tab: 't1', until: 'url_contains', text: '/checkout' })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });

    const never = setup({ relayContract: 2 });
    never.ownTab();
    await expect(never.run(command('wait', { tab: 't1', until: 'url_contains', text: '/checkout' })).promise).rejects.toMatchObject({ code: 'timeout', message: "The address did not change to that in time" });
  });

  it('ends the wait in the page when the command is cancelled', async () => {
    let release: (value: PageResponse) => void = () => undefined;
    const t = setup({ relayContract: 2, 
      page: (request) => (request.op === 'waitFor' ? new Promise<PageResponse>((resolve) => (release = resolve)) : ({ ok: true, op: request.op } as PageResponse)),
    });
    t.ownTab();
    const controller = new AbortController();
    const wait = t.run(command('wait', { tab: 't1', until: 'dom_idle' }), controller.signal);
    await flush();
    controller.abort(new CommandError('cancelled'));
    await flush();
    const cancelled = t.pageCalls.find((call) => call.op === 'waitCancel');
    expect(cancelled).toMatchObject({ op: 'waitCancel', id: waits(t.pageCalls)[0]?.id });
    release({ ok: false, code: 'cancelled' });
    await expect(wait.promise).rejects.toMatchObject({ code: 'cancelled' });
    expect(wait.context.sideEffect).toBe(false);
  });
});

describe('Executor: contract 2 actions', () => {
  /**
   * A dropdown as an adapter answers for it: the option the request resolves to carries `option()`
   * as its label, and is chosen only once the rule the adapters share lets it through. A `closed`
   * one must be opened (a click) before its options are known.
   */
  const dropdown = (name: string, option: string | (() => string) = 'Viet Nam', closed = false) => {
    let open = !closed;
    return (request: PageRequest): PageResponse => {
      if (request.op === 'describe') return { ok: true, op: 'describe', role: 'combobox', name, sensitive: false, editable: false };
      if (request.op !== 'select') return { ok: true, op: request.op } as PageResponse;
      const opened = !open;
      if (opened && request.confirm === true && request.approved === undefined) return { ok: true, op: 'select', needApproval: true };
      open = true;
      const label = typeof option === 'string' ? option : option();
      if (choiceNeedsApproval(label, label, request)) return { ok: true, op: 'select', needApproval: true, label, ...(opened ? { opened } : {}) };
      return { ok: true, op: 'select', value: label };
    };
  };
  const selects = (calls: PageRequest[]) => calls.filter((call): call is Extract<PageRequest, { op: 'select' }> => call.op === 'select');

  it('hovers an element after the same checks as a click', async () => {
    const t = setup({ relayContract: 2 });
    t.ownTab();
    const hover = t.run(command('hover', { tab: 't1', ref: 'e7', generation: 1 }));
    await expect(hover.promise).resolves.toEqual({ tab: 't1' });
    expect(hover.context.sideEffect).toBe(true);
    expect(opsOf(t.pageCalls)).toEqual(['watch', 'hover']);
    expect(t.pageCalls.at(-1)).toMatchObject({ op: 'hover', ref: 'e7', generation: 1, origins: [ORIGIN] });
  });

  it('refuses a hover on an older snapshot, while paused, and passes on what covers the element', async () => {
    const t = setup({ relayContract: 2,  page: (request) => (request.op === 'hover' ? { ok: false, code: 'element_obscured', details: { obscured_by_role: 'dialog' } } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    await expect(t.run(command('hover', { tab: 't1', ref: 'e7', generation: 1 })).promise).rejects.toMatchObject({ code: 'element_obscured', details: { obscured_by_role: 'dialog' } });
    t.setControl('paused');
    await expect(t.run(command('hover', { tab: 't1', ref: 'e7', generation: 1 })).promise).rejects.toMatchObject({ code: 'device_paused' });
    t.setControl('active');
    t.tabs.bump(7);
    const before = t.pageCalls.length;
    await expect(t.run(command('hover', { tab: 't1', ref: 'e7', generation: 1 })).promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(t.pageCalls).toHaveLength(before);
  });

  it('chooses an option and reports the page and the choice', async () => {
    const t = setup({ relayContract: 2,  page: dropdown('Country') });
    t.ownTab();
    const select = t.run(command('select', { tab: 't1', ref: 'e4', generation: 1, label: 'Viet Nam' }));
    await expect(select.promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart', value: 'Viet Nam' });
    expect(select.context.sideEffect).toBe(true);
    expect(opsOf(t.pageCalls)).toEqual(['watch', 'describe', 'select']);
    expect(t.pageCalls.at(-1)).toEqual({ op: 'select', origins: [ORIGIN], generation: 1, ref: 'e4', label: 'Viet Nam' });
    await t.run(command('select', { tab: 't1', ref: 'e4', generation: 1, value: 'vn' })).promise;
    expect(t.pageCalls.at(-1)).toEqual({ op: 'select', origins: [ORIGIN], generation: 1, ref: 'e4', value: 'vn' });
  });

  it('never chooses in a sensitive field', async () => {
    const t = setup({ relayContract: 2,  page: (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'combobox', name: 'Card type', sensitive: true, editable: false } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    const select = t.run(command('select', { tab: 't1', ref: 'e4', generation: 1, label: 'Visa' }));
    await expect(select.promise).rejects.toMatchObject({ code: 'sensitive_field' });
    expect(select.context.sideEffect).toBe(false);
    expect(opsOf(t.pageCalls)).not.toContain('select');
  });

  it.each([
    ['a high-risk dropdown', 'Delete account', { label: 'Now' }, 'Now'],
    ['a high-risk option named by its label', 'Action', { label: 'delete account' }, 'Delete account'],
    ['a high-risk option named by its value', 'Action', { value: '2' }, 'Delete account'],
    ['an option the agent named in high-risk words', 'Action', { value: 'delete' }, 'Archive'],
  ])('asks the person before choosing %s, showing the label the option carries', async (_name, name, wanted, option) => {
    const t = setup({ relayContract: 2,  page: dropdown(name, option) });
    t.ownTab();
    const denied = t.run(command('select', { tab: 't1', ref: 'e4', generation: 1, ...wanted }));
    await expect(denied.promise).rejects.toMatchObject({ code: 'approval_denied' });
    // The adapter was asked what the request resolves to, and never told that anyone approved it.
    expect(selects(t.pageCalls).map((call) => call.approved)).toEqual([undefined]);
    expect(denied.context.sideEffect).toBe(false);

    t.approvals.panelOpened();
    const run = t.run(command('select', { tab: 't1', ref: 'e4', generation: 1, ...wanted }));
    await flush();
    expect(t.approvals.pending).toMatchObject([{ action: 'select', target: name, submit: false, preview: option }]);
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(run.promise).resolves.toMatchObject({ tab: 't1', value: option });
    expect(opsOf(t.pageCalls).slice(-3)).toEqual(['select', 'describe', 'select']);
    expect(t.pageCalls.at(-1)).toMatchObject({ op: 'select', ...wanted, approved: option });
  });

  it('asks before opening a closed high-risk dropdown, and again when the option found in it reads differently', async () => {
    const t = setup({ relayContract: 2,  page: dropdown('Delete account', 'Everything, forever', true) });
    t.ownTab();
    t.approvals.panelOpened();
    const run = t.run(command('select', { tab: 't1', ref: 'e4', generation: 1, value: 'all' }));
    await flush();
    // Nothing was opened yet: only the agent's own words are known.
    expect(t.approvals.pending).toMatchObject([{ action: 'select', target: 'Delete account', preview: 'all' }]);
    expect(run.context.sideEffect).toBe(false);
    t.approvals.answer(pendingId(t.approvals), true);
    await flush();
    expect(t.approvals.pending).toMatchObject([{ action: 'select', target: 'Delete account', preview: 'Everything, forever' }]);
    // The dropdown is open now: a refusal no longer means nothing happened.
    expect(run.context.sideEffect).toBe(true);
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(run.promise).resolves.toMatchObject({ value: 'Everything, forever' });
    expect(selects(t.pageCalls).map((call) => call.approved)).toEqual([undefined, 'all', 'Everything, forever']);
  });

  it('asks once for a closed high-risk dropdown whose option reads exactly as the person was shown', async () => {
    const t = setup({ relayContract: 2,  page: dropdown('Delete account', 'Now', true) });
    t.ownTab();
    t.approvals.panelOpened();
    const run = t.run(command('select', { tab: 't1', ref: 'e4', generation: 1, label: 'Now' }));
    await flush();
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(run.promise).resolves.toMatchObject({ value: 'Now' });
    expect(selects(t.pageCalls).map((call) => call.approved)).toEqual([undefined, 'Now']);
  });

  it('asks again with the new label when the option changed while the person decided, and gives up when it keeps changing', async () => {
    const labels = ['Delete draft', 'Delete account', 'Delete everything'];
    const t = setup({ relayContract: 2,  page: dropdown('Action', () => labels.shift() ?? 'Delete everything') });
    t.ownTab();
    t.approvals.panelOpened();
    const run = t.run(command('select', { tab: 't1', ref: 'e4', generation: 1, value: '2' }));
    await flush();
    expect(t.approvals.pending).toMatchObject([{ preview: 'Delete draft' }]);
    t.approvals.answer(pendingId(t.approvals), true);
    await flush();
    // What the person accepted is not what the option reads now: they are shown the new label.
    expect(t.approvals.pending).toMatchObject([{ preview: 'Delete account' }]);
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(run.promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(run.context.sideEffect).toBe(false);
    expect(selects(t.pageCalls).map((call) => call.approved)).toEqual([undefined, 'Delete draft', 'Delete account']);
  });

  it('refuses the choice when the dropdown changed while the person decided', async () => {
    const names = ['Delete draft', 'Delete account'];
    const asks = dropdown('Delete draft', 'Now');
    const t = setup({ relayContract: 2,  page: (request) => (request.op === 'describe' ? describing(() => ({ role: 'combobox', name: names.shift() ?? 'Delete account' }))(request) : asks(request)) });
    t.ownTab();
    t.approvals.panelOpened();
    const run = t.run(command('select', { tab: 't1', ref: 'e4', generation: 1, label: 'Now' }));
    await flush();
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(run.promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(selects(t.pageCalls).map((call) => call.approved)).toEqual([undefined]);
  });

  it('reports a choice that landed on another site as outside the grant', async () => {
    const t = setup({ relayContract: 2, 
      page: (request) => {
        if (request.op === 'select') {
          const tab = t.browserTabs.get(7);
          if (tab) tab.url = 'https://elsewhere.example.test/';
        }
        return dropdown('Go to')(request);
      },
    });
    t.ownTab();
    const select = t.run(command('select', { tab: 't1', ref: 'e4', generation: 1, label: 'Partner site' }));
    await expect(select.promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    expect(select.context.sideEffect).toBe(true);
  });

  it('reads one element and returns it with the page it came from', async () => {
    const t = setup({ relayContract: 2 });
    t.ownTab();
    const extract = t.run(command('extract', { tab: 't1', ref: 'e9', generation: 1, kind: 'text' }));
    await expect(extract.promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart', generation: 1, kind: 'text', text: 'Order 1042', truncated: false });
    expect(extract.context.sideEffect).toBe(false);
    expect(t.pageCalls).toEqual([{ op: 'extract', origins: [ORIGIN], generation: 1, ref: 'e9', kind: 'text', maxChars: 20_000 }]);
    await t.run(command('extract', { tab: 't1', ref: 'e9', generation: 1, kind: 'attr', attr: 'href', max_chars: 500 })).promise;
    expect(t.pageCalls.at(-1)).toEqual({ op: 'extract', origins: [ORIGIN], generation: 1, ref: 'e9', kind: 'attr', attr: 'href', maxChars: 500 });
  });

  it('returns nothing read from a page outside the grant, and nothing for an older snapshot', async () => {
    const t = setup({ relayContract: 2,  page: (request) => (request.op === 'extract' ? { ok: true, op: 'extract', kind: 'text', url: 'https://elsewhere.example.test/', title: 'Elsewhere', text: 'private', truncated: false } : ({ ok: true, op: request.op } as PageResponse)) });
    t.ownTab();
    await expect(t.run(command('extract', { tab: 't1', ref: 'e9', generation: 1, kind: 'text' })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    t.tabs.bump(7);
    const before = t.pageCalls.length;
    await expect(t.run(command('extract', { tab: 't1', ref: 'e9', generation: 1, kind: 'text' })).promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(t.pageCalls).toHaveLength(before);
  });

  it('scrolls a container by ref and refuses a ref of an older snapshot', async () => {
    const t = setup({ relayContract: 2 });
    t.ownTab();
    await expect(t.run(command('scroll', { tab: 't1', ref: 'e12', generation: 1, direction: 'down', amount: 'half' })).promise).resolves.toEqual({ tab: 't1' });
    expect(t.pageCalls.at(-1)).toEqual({ op: 'scroll', origins: [ORIGIN], direction: 'down', amount: 'half', ref: 'e12', generation: 1 });
    await t.run(command('scroll', { tab: 't1', ref: 'e12', generation: 1, direction: 'into_view' })).promise;
    expect(t.pageCalls.at(-1)).toMatchObject({ direction: 'into_view', amount: 'page', ref: 'e12' });
    await t.run(command('scroll', { tab: 't1', direction: 'right' })).promise;
    expect(t.pageCalls.at(-1)).toEqual({ op: 'scroll', origins: [ORIGIN], direction: 'right', amount: 'page' });
    t.tabs.bump(7);
    await expect(t.run(command('scroll', { tab: 't1', ref: 'e12', generation: 1, direction: 'down' })).promise).rejects.toMatchObject({ code: 'stale_ref' });
  });

  it('sends an allowed key combination, and select-all only to a field the agent may type into', async () => {
    const t = setup({ relayContract: 2 });
    t.ownTab();
    await expect(t.run(command('press', { tab: 't1', key: 'Tab', modifiers: ['Shift'] })).promise).resolves.toEqual({ tab: 't1' });
    expect(t.pageCalls.at(-1)).toEqual({ op: 'press', origins: [ORIGIN], key: 'Tab', modifiers: ['Shift'] });
    await expect(t.run(command('press', { tab: 't1', key: 'a', modifiers: ['Control'] })).promise).resolves.toEqual({ tab: 't1' });
    expect(t.pageCalls.at(-1)).toEqual({ op: 'press', origins: [ORIGIN], key: 'a', modifiers: ['Control'] });
    // A plain key goes out as before, without the field.
    await t.run(command('press', { tab: 't1', key: 'Tab' })).promise;
    expect(t.pageCalls.at(-1)).toEqual({ op: 'press', origins: [ORIGIN], key: 'Tab' });

    const onButton = setup({ relayContract: 2,  page: describing(() => ({ role: 'button', name: 'Menu', editable: false })) });
    onButton.ownTab();
    const refused = onButton.run(command('press', { tab: 't1', key: 'a', modifiers: ['Meta'] }));
    await expect(refused.promise).rejects.toMatchObject({ code: 'element_not_interactable' });
    expect(refused.context.sideEffect).toBe(false);
    expect(opsOf(onButton.pageCalls)).not.toContain('press');
  });

  it('sends no combination to a secret field and asks before Shift+Enter like before Enter', async () => {
    const secret = setup({ relayContract: 2,  page: describing(() => ({ role: 'textbox', name: 'Password', sensitive: true, editable: true })) });
    secret.ownTab();
    await expect(secret.run(command('press', { tab: 't1', key: 'a', modifiers: ['Control'] })).promise).rejects.toMatchObject({ code: 'sensitive_field' });
    await expect(secret.run(command('press', { tab: 't1', key: 'Tab', modifiers: ['Shift'] })).promise).rejects.toMatchObject({ code: 'sensitive_field' });
    expect(opsOf(secret.pageCalls)).not.toContain('press');

    const t = setup({ relayContract: 2 });
    t.ownTab();
    await expect(t.run(command('press', { tab: 't1', key: 'Enter', modifiers: ['Shift'] })).promise).rejects.toMatchObject({ code: 'approval_denied' });
    expect(opsOf(t.pageCalls)).not.toContain('press');
    t.approvals.panelOpened();
    const run = t.run(command('press', { tab: 't1', key: 'Enter', modifiers: ['Shift'] }));
    await flush();
    expect(t.approvals.pending).toMatchObject([{ action: 'press', target: 'Message', submit: true }]);
    t.approvals.answer(pendingId(t.approvals), true);
    await expect(run.promise).resolves.toEqual({ tab: 't1' });
    expect(t.pageCalls.at(-1)).toEqual({ op: 'press', origins: [ORIGIN], key: 'Enter', modifiers: ['Shift'] });
  });
});

describe('Executor: history', () => {
  it.each(['back', 'forward', 'reload'] as const)('goes %s, starts a new generation and reports the page it landed on', async (op) => {
    const t = setup({ relayContract: 2, 
      history: (_op, tab) => {
        tab.url = `${ORIGIN}/orders`;
        tab.title = 'Orders';
        return true;
      },
    });
    t.ownTab();
    const history = t.run(command('history', { tab: 't1', op }));
    await expect(history.promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/orders`, title: 'Orders' });
    expect(t.historyCalls).toEqual([op]);
    expect(history.context.sideEffect).toBe(true);
    expect(t.tabs.get('t1')?.generation).toBe(2);
    // Refs of the page before are stale now.
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(t.listening(7)).toBe(0);
  });

  it('returns nothing about a page outside the grant it went back to', async () => {
    const t = setup({ relayContract: 2, 
      history: (_op, tab) => {
        tab.url = 'https://elsewhere.example.test/private';
        tab.title = 'Private';
        return true;
      },
    });
    t.ownTab();
    const history = t.run(command('history', { tab: 't1', op: 'back' }));
    const failure = await history.promise.then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ code: 'origin_not_granted' });
    expect(JSON.stringify(failure)).not.toContain('elsewhere');
    expect(history.context.sideEffect).toBe(true);
    // The tab stays refused until it shows a granted page again.
    await expect(t.run(command('snapshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
  });

  it('refuses a restricted page it landed on', async () => {
    const t = setup({ relayContract: 2, 
      history: (_op, tab) => {
        tab.url = 'chrome://newtab/';
        return true;
      },
    });
    t.ownTab();
    await expect(t.run(command('history', { tab: 't1', op: 'back' })).promise).rejects.toMatchObject({ code: expect.stringMatching(/^(restricted_page|origin_not_granted)$/) });
  });

  it('says so when there is no page that way, without a side effect or a new generation', async () => {
    const t = setup({ relayContract: 2,  history: () => false });
    t.ownTab();
    const history = t.run(command('history', { tab: 't1', op: 'forward' }));
    await expect(history.promise).rejects.toMatchObject({ code: 'invalid_params', message: 'There is no page to go to in that direction' });
    expect(history.context.sideEffect).toBe(false);
    expect(t.tabs.get('t1')?.generation).toBe(1);
    expect(t.listening(7)).toBe(0);
  });

  it('touches nothing while paused, on a tab it does not own, or from a page that left the grant', async () => {
    const t = setup({ relayContract: 2 });
    await expect(t.run(command('history', { tab: 't1', op: 'back' })).promise).rejects.toMatchObject({ code: 'tab_not_owned' });
    t.ownTab('https://elsewhere.example.test/');
    await expect(t.run(command('history', { tab: 't1', op: 'reload' })).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
    const paused = setup({ relayContract: 2 });
    paused.ownTab();
    paused.setControl('paused');
    await expect(paused.run(command('history', { tab: 't1', op: 'back' })).promise).rejects.toMatchObject({ code: 'device_paused' });
    expect(t.historyCalls).toEqual([]);
    expect(paused.historyCalls).toEqual([]);
  });

  it('waits for the page it went to until Chrome reports it loaded', async () => {
    const t = setup({ relayContract: 2, 
      // Real waits here: the navigation shows up well inside the grace it is given.
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      history: (_op, tab) => {
        setTimeout(() => {
          t.tabStatus(7, 'loading');
          tab.url = `${ORIGIN}/orders`;
        }, 3);
        return true;
      },
    });
    t.ownTab();
    let settled = false;
    const history = t.run(command('history', { tab: 't1', op: 'back' })).promise.finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);
    t.tabStatus(7, 'complete');
    await expect(history).resolves.toMatchObject({ url: `${ORIGIN}/orders` });
  });
});

describe('Executor: tabs', () => {
  it('lists owned tabs and hides the address of one that left the grant', async () => {
    const t = setup();
    t.ownTab();
    t.browserTabs.set(8, { id: 8, url: 'https://elsewhere.example.test/', title: 'Elsewhere', status: 'complete', active: false });
    t.tabs.add(8, GRANT_ID, AGENT_ID);
    await expect(t.run(command('tabs', {})).promise).resolves.toEqual({
      tabs: [
        { tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart', active: true },
        { tab: 't2', url: '', title: '', active: false },
      ],
    });
  });

  it('closes an owned tab', async () => {
    const t = setup();
    t.ownTab();
    await expect(t.run(command('close', { tab: 't1' })).promise).resolves.toEqual({});
    expect(t.browserTabs.has(7)).toBe(false);
    await expect(t.run(command('snapshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'tab_closed' });
  });
});

describe('Executor: shared-tab grant', () => {
  const SHARED = 's_AAAAAAAAAAAAAAAAAAAAAA';
  function sharedSetup(url = `${ORIGIN}/cart`) {
    const t = setup({ grant: grant({ tab: SHARED }) });
    t.browserTabs.set(7, { id: 7, url, title: 'Cart', status: 'complete', active: true });
    t.tabs.add(7, GRANT_ID, AGENT_ID, { handle: SHARED, shared: true });
    return t;
  }

  it('runs on the shared tab while it shows the granted origin', async () => {
    const t = sharedSetup();
    await expect(t.run(command('snapshot', { tab: SHARED }, { grant_tab: SHARED, grant_origin: ORIGIN })).promise).resolves.toMatchObject({ tab: SHARED });
  });

  it.each([
    ['snapshot', { tab: SHARED }],
    ['click', { tab: SHARED, ref: 'e1', generation: 1 }],
    ['scroll', { tab: SHARED, direction: 'down' }],
    ['press', { tab: SHARED, key: 'Tab' }],
  ] as const)('refuses %s once the shared tab shows another origin, before touching the page', async (action, params) => {
    const t = sharedSetup('https://elsewhere.example.test/');
    await expect(t.run(command(action as 'snapshot', params as never, { grant_tab: SHARED })).promise).rejects.toMatchObject({ code: 'origin_not_allowed' });
    expect(t.pageCalls).toEqual([]);
  });

  it('refuses a grant_origin that is not the grant origin', async () => {
    const t = sharedSetup();
    await expect(t.run(command('snapshot', { tab: SHARED }, { grant_tab: SHARED, grant_origin: 'https://elsewhere.example.test' })).promise).rejects.toMatchObject({ code: 'origin_not_allowed' });
  });

  it('lists only the shared tab for `tabs`, without a tab param', async () => {
    const t = sharedSetup();
    t.browserTabs.set(9, { id: 9, url: `${ORIGIN}/other`, title: 'Other', status: 'complete', active: false });
    await expect(t.run(command('tabs', {}, { grant_tab: SHARED })).promise).resolves.toEqual({ tabs: [{ tab: SHARED, url: `${ORIGIN}/cart`, title: 'Cart', active: true }] });
  });

  it('accepts `tabs` naming the shared tab, as the Gateway sends it, and refuses another tab', async () => {
    expect(actionParamsSchemas.tabs.safeParse({ tab: SHARED }).success).toBe(true);
    const t = sharedSetup();
    await expect(t.run(command('tabs', { tab: SHARED }, { grant_tab: SHARED })).promise).resolves.toEqual({ tabs: [{ tab: SHARED, url: `${ORIGIN}/cart`, title: 'Cart', active: true }] });
    await expect(t.run(command('tabs', { tab: 't1' }, { grant_tab: SHARED })).promise).rejects.toMatchObject({ code: 'tab_not_owned' });
  });
});

describe('Executor: relay contract 2', () => {
  /** A page that answers a mode snapshot as the adapters do. */
  const modePage = (overrides: (request: DriverRequest) => DriverResponse | undefined = () => undefined) => (request: DriverRequest): DriverResponse => {
    const custom = overrides(request);
    if (custom) return custom;
    if (request.op === 'describe') return { ok: true, op: 'describe', role: 'textbox', name: 'Search', sensitive: false, editable: true };
    if (request.op === 'focused') return { ok: true, op: 'describe', role: 'textbox', name: 'Message', sensitive: false, editable: true };
    if (request.op === 'probe') return { ok: true, op: 'probe', webmcp: true };
    if (request.op === 'type') return { ok: true, op: 'type', value: 'shoes', submitted: false } as DriverResponse;
    if (request.op === 'snapshot') {
      if (request.mode === undefined) return { ok: true, op: 'snapshot', text: '[e1] button "Next"', url: `${ORIGIN}/cart`, title: 'Cart' };
      if (request.mode === 'delta') return { ok: true, op: 'snapshot', text: '+ [e9] button "Undo"', url: `${ORIGIN}/cart`, title: 'Cart', mode: 'delta' };
      return { ok: true, op: 'snapshot', text: '[e1] main', url: `${ORIGIN}/cart`, title: 'Cart', mode: request.mode };
    }
    return { ok: true, op: request.op } as DriverResponse;
  };

  it('refuses snapshot modes and inline snapshots on a connection that did not negotiate them, before touching the page', async () => {
    const t = setup({ page: modePage() });
    t.ownTab();
    const cases: BrowserCommand[] = [
      command('snapshot', { tab: 't1', mode: 'interactive' }),
      command('snapshot', { tab: 't1', scope: 'e1' }),
      command('snapshot', { tab: 't1', viewport_only: true }),
      command('click', { tab: 't1', ref: 'e1', generation: 1, return_snapshot: 'delta' }),
      command('type', { tab: 't1', ref: 'e1', generation: 1, text: 'shoes', return_snapshot: 'interactive' }),
      command('press', { tab: 't1', key: 'Tab', return_snapshot: 'none' }),
      command('navigate', { tab: 't1', url: `${ORIGIN}/a`, return_snapshot: 'interactive' }),
      command('open', { url: `${ORIGIN}/a`, return_snapshot: 'interactive' }),
      command('select', { tab: 't1', ref: 'e1', generation: 1, label: 'Large' }),
      command('hover', { tab: 't1', ref: 'e1', generation: 1 }),
      command('history', { tab: 't1', op: 'back' }),
      command('extract', { tab: 't1', ref: 'e1', generation: 1, kind: 'text' }),
      command('scroll', { tab: 't1', direction: 'left' }),
      command('scroll', { tab: 't1', ref: 'e1', generation: 1, direction: 'down' }),
      command('press', { tab: 't1', key: 'a', modifiers: ['Control'] }),
      command('wait', { tab: 't1', until: 'url_contains', text: '/done' }),
    ];
    for (const cmd of cases) {
      const { promise, context } = t.run(cmd);
      await expect(promise, cmd.action).rejects.toMatchObject({ code: 'unsupported_capability' });
      expect(context.sideEffect).toBe(false);
    }
    expect(t.pageCalls).toEqual([]);
    expect(t.api.createTab).not.toHaveBeenCalled();
  });

  it('answers a v1 snapshot exactly as before on a contract 2 connection, and never probes on contract 1', async () => {
    const v2 = setup({ page: modePage(), relayContract: 2, webmcp: true });
    v2.ownTab();
    await expect(v2.run(command('snapshot', { tab: 't1' })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart', generation: 1, text: '[e1] button "Next"' });
    expect(v2.pageCalls).toEqual([{ op: 'snapshot', origins: [ORIGIN], generation: 1, maxChars: 20_000 }]);

    const v1 = setup({ page: modePage(), webmcp: true });
    await expect(v1.run(command('open', { url: `${ORIGIN}/products` })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/products`, title: 'Shop' });
    expect(opsOf(v1.pageCalls)).not.toContain('probe');
  });

  it('passes mode, scope and viewport_only to the page and reports the mode it answered in', async () => {
    const t = setup({ page: modePage(), relayContract: 2 });
    t.ownTab();
    await expect(t.run(command('snapshot', { tab: 't1', mode: 'interactive', scope: 'e3', viewport_only: true, max_chars: 4000 })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart', generation: 1, text: '[e1] main', mode: 'interactive' });
    expect(t.pageCalls).toEqual([{ op: 'snapshot', origins: [ORIGIN], generation: 1, maxChars: 4000, mode: 'interactive', scope: 'e3', viewportOnly: true }]);
  });

  it('reports a delta that fell back to the whole outline', async () => {
    const t = setup({ relayContract: 2, page: modePage((request) => (request.op === 'snapshot' ? { ok: true, op: 'snapshot', text: '[e1] main', url: `${ORIGIN}/cart`, title: 'Cart', mode: 'interactive', deltaFallback: true } : undefined)) });
    t.ownTab();
    await expect(t.run(command('snapshot', { tab: 't1', mode: 'delta' })).promise).resolves.toMatchObject({ mode: 'interactive', delta_fallback: true });
  });

  it('starts a new generation when the refs went stale, but not for a scoped snapshot', async () => {
    let stale = true;
    const t = setup({ relayContract: 2, page: modePage((request) => (request.op === 'snapshot' && stale ? ((stale = false), { ok: false, code: 'stale_ref' }) : undefined)) });
    t.ownTab();
    await expect(t.run(command('snapshot', { tab: 't1', mode: 'interactive' })).promise).resolves.toMatchObject({ generation: 2, mode: 'interactive' });

    stale = true;
    await expect(t.run(command('snapshot', { tab: 't1', mode: 'interactive', scope: 'e3' })).promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(t.tabs.get('t1')?.generation).toBe(3);
  });

  it('brings a snapshot back with click, type, press and navigate in the same result', async () => {
    const t = setup({ page: modePage(), relayContract: 2 });
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1, return_snapshot: 'delta' })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart', generation: 1, snapshot_text: '+ [e9] button "Undo"', snapshot_mode: 'delta' });
    expect(t.pageCalls.at(-1)).toEqual({ op: 'snapshot', origins: [ORIGIN], generation: 1, maxChars: 20_000, mode: 'delta' });

    await expect(t.run(command('type', { tab: 't1', ref: 'e1', generation: 1, text: 'shoes', return_snapshot: 'interactive' })).promise).resolves.toMatchObject({ value: 'shoes', generation: 1, snapshot_text: '[e1] main', snapshot_mode: 'interactive' });

    // A key press alone returns no address; with a snapshot it comes along so the Gateway can check it.
    await expect(t.run(command('press', { tab: 't1', key: 'Tab' })).promise).resolves.toEqual({ tab: 't1' });
    await expect(t.run(command('press', { tab: 't1', key: 'Tab', return_snapshot: 'interactive' })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart', generation: 1, snapshot_text: '[e1] main', snapshot_mode: 'interactive' });

    const navigated = await t.run(command('navigate', { tab: 't1', url: `${ORIGIN}/orders`, return_snapshot: 'interactive' })).promise;
    expect(navigated).toMatchObject({ tab: 't1', snapshot_text: '[e1] main', snapshot_mode: 'interactive' });
    expect((navigated as { generation: number }).generation).toBe(t.tabs.get('t1')?.generation);
  });

  it('brings no snapshot back for none, and says so when a delta fell back', async () => {
    const t = setup({ relayContract: 2, page: modePage((request) => (request.op === 'snapshot' && request.mode === 'delta' ? { ok: true, op: 'snapshot', text: '[e1] main', url: `${ORIGIN}/cart`, title: 'Cart', mode: 'interactive', deltaFallback: true } : undefined)) });
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1, return_snapshot: 'none' })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart' });
    expect(opsOf(t.pageCalls)).not.toContain('snapshot');
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1, return_snapshot: 'delta' })).promise).resolves.toMatchObject({ snapshot_mode: 'interactive', delta_fallback: true });
  });

  it('returns the action without any page text when the page it reads is outside the grant', async () => {
    const elsewhere = 'https://elsewhere.example.test/landing';
    const t = setup({ relayContract: 2, page: modePage((request) => (request.op === 'snapshot' ? { ok: true, op: 'snapshot', text: 'heading "Secret of another site"', url: elsewhere, title: 'Elsewhere', mode: 'interactive' } : undefined)) });
    t.ownTab();
    const result = await t.run(command('press', { tab: 't1', key: 'Tab', return_snapshot: 'interactive' })).promise;
    expect(result).toEqual({ tab: 't1' });
    expect(JSON.stringify(result)).not.toContain('Secret');
  });

  it('returns the action without a snapshot when the grant cannot read, or the read fails', async () => {
    const controlOnly = setup({ relayContract: 2, page: modePage(), grant: grant({ capabilities: ['browser.control'] }) });
    controlOnly.ownTab();
    await expect(controlOnly.run(command('press', { tab: 't1', key: 'Tab', return_snapshot: 'interactive' })).promise).resolves.toEqual({ tab: 't1' });
    expect(opsOf(controlOnly.pageCalls)).not.toContain('snapshot');

    const failing = setup({ relayContract: 2, page: modePage((request) => (request.op === 'snapshot' ? { ok: false, code: 'internal' } : undefined)) });
    failing.ownTab();
    const { promise, context } = failing.run(command('press', { tab: 't1', key: 'Tab', return_snapshot: 'delta' }));
    await expect(promise).resolves.toEqual({ tab: 't1' });
    expect(context.sideEffect).toBe(true);
  });

  it('returns the action without a snapshot once the person paused', async () => {
    const t = setup({ relayContract: 2, page: modePage((request) => (request.op === 'press' ? (t.setControl('paused'), undefined) : undefined)) });
    t.ownTab();
    await expect(t.run(command('press', { tab: 't1', key: 'Tab', return_snapshot: 'interactive' })).promise).resolves.toEqual({ tab: 't1' });
    expect(opsOf(t.pageCalls)).not.toContain('snapshot');
  });

  it('says whether the page offers WebMCP tools after open and navigate, only when both contracts were agreed', async () => {
    const t = setup({ page: modePage(), relayContract: 2, webmcp: true });
    await expect(t.run(command('open', { url: `${ORIGIN}/products` })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/products`, title: 'Shop', webmcp_available: true });
    await expect(t.run(command('navigate', { tab: 't1', url: `${ORIGIN}/orders` })).promise).resolves.toMatchObject({ webmcp_available: true });
    expect(t.pageCalls.filter((call) => call.op === 'probe')).toEqual([{ op: 'probe', origins: [ORIGIN] }, { op: 'probe', origins: [ORIGIN] }]);

    const noWebmcp = setup({ page: modePage(), relayContract: 2 });
    await expect(noWebmcp.run(command('open', { url: `${ORIGIN}/products` })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/products`, title: 'Shop' });
    expect(opsOf(noWebmcp.pageCalls)).not.toContain('probe');

    const failing = setup({ relayContract: 2, webmcp: true, page: modePage((request) => (request.op === 'probe' ? { ok: false, code: 'internal' } : undefined)) });
    await expect(failing.run(command('open', { url: `${ORIGIN}/products` })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/products`, title: 'Shop' });
  });

  it('keeps the generation when only one ref is out of date', async () => {
    const t = setup({ relayContract: 2, page: modePage((request) => (request.op === 'clickOrDescribe' || request.op === 'describe' ? { ok: false, code: 'stale_ref', refOnly: true } : undefined)) });
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(t.tabs.get('t1')?.generation).toBe(1);

    const rebuilt = setup({ page: (request) => (request.op === 'clickOrDescribe' || request.op === 'describe' ? { ok: false, code: 'stale_ref' } : ({ ok: true, op: request.op } as DriverResponse)) });
    rebuilt.ownTab();
    await expect(rebuilt.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(rebuilt.tabs.get('t1')?.generation).toBe(2);
  });

  it('accepts every result it returns', async () => {
    const t = setup({ page: modePage(), relayContract: 2, webmcp: true });
    t.ownTab();
    const cases: BrowserCommand[] = [
      command('snapshot', { tab: 't1', mode: 'delta' }),
      command('click', { tab: 't1', ref: 'e1', generation: 1, return_snapshot: 'delta' }),
      command('type', { tab: 't1', ref: 'e1', generation: 1, text: 'shoes', return_snapshot: 'interactive' }),
      command('press', { tab: 't1', key: 'Tab', return_snapshot: 'interactive' }),
      command('navigate', { tab: 't1', url: `${ORIGIN}/orders`, return_snapshot: 'interactive' }),
      command('open', { url: `${ORIGIN}/a`, return_snapshot: 'delta' }),
    ];
    for (const cmd of cases) {
      expect(actionParamsSchemas[cmd.action].safeParse(cmd.params).success, cmd.action).toBe(true);
      const result = await t.run(cmd).promise;
      expect(actionResultSchemas[cmd.action].safeParse(result), cmd.action).toMatchObject({ success: true });
    }
  });
});

describe('Executor and the in-page indicator', () => {
  const BOX = { x: 10, y: 20, width: 80, height: 24 };
  function watching(highlightMs: number | null = 600) {
    const points: unknown[] = [];
    const conceals: string[] = [];
    const hooks: IndicatorHooks = {
      watch: () => (highlightMs === null ? null : { highlightMs }),
      point: (tabId, box, ms, cursor) => void points.push({ tabId, box, ms, cursor }),
      conceal: async (tabId, on) => void conceals.push(`${tabId}:${on}`),
    };
    return { hooks, points, conceals };
  }
  const page = (request: DriverRequest): DriverResponse => {
    if (request.op === 'describe') return { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false };
    if (request.op === 'highlight') return { ok: true, op: 'highlight', box: BOX };
    return { ok: true, op: request.op } as DriverResponse;
  };

  it('adds no page call, no wait and no target name in Minimal mode', async () => {
    const w = watching(null);
    const t = setup({ indicator: w.hooks });
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).resolves.toMatchObject({ tab: 't1' });
    expect(opsOf(t.pageCalls)).toEqual(['watch', 'clickOrDescribe']);
    expect(t.sleeps).toEqual([60]);
    expect(w.points).toEqual([]);
    expect(t.targets.every((target) => target === undefined)).toBe(true);
  });

  it('names, outlines and points at the target, then waits, before a click in Watch mode', async () => {
    const w = watching(800);
    const t = setup({ indicator: w.hooks, page });
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart' });
    expect(opsOf(t.pageCalls)).toEqual(['watch', 'describe', 'highlight', 'clickOrDescribe']);
    // The outline outlasts the wait, so it is still there when the click lands.
    expect(t.pageCalls.find((call) => call.op === 'highlight')).toMatchObject({ ref: 'e1', generation: 1, ms: 1200 });
    expect(w.points).toEqual([{ tabId: 7, box: BOX, ms: 800, cursor: true }]);
    expect(t.sleeps).toEqual([800, 60]);
    expect(t.targets).toContain('Next');
    expect(t.clicks()).toBe(1);
  });

  it('shows the field, never the text, before typing in Watch mode', async () => {
    const w = watching();
    const t = setup({ indicator: w.hooks, page: (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'textbox', name: 'Search', sensitive: false, editable: true } : page(request)) });
    t.ownTab();
    await expect(t.run(command('type', { tab: 't1', ref: 'e1', generation: 1, text: 'my secret words' })).promise).resolves.toMatchObject({ tab: 't1' });
    // The field was already looked up for the type checks: it is not looked up again.
    expect(opsOf(t.pageCalls)).toEqual(['watch', 'describe', 'highlight', 'type']);
    expect(t.targets).toContain('Search');
    expect(JSON.stringify(t.targets)).not.toContain('secret');
    expect(JSON.stringify(w.points)).not.toContain('secret');
    expect(t.sleeps).toEqual([600]);
  });

  it('never names a sensitive field and draws no pointer over it', async () => {
    const w = watching();
    const t = setup({ indicator: w.hooks, page: (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'textbox', name: 'Card number', sensitive: true, editable: true } : page(request)) });
    t.ownTab();
    await t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise.catch(() => undefined);
    expect(t.targets.every((target) => target === undefined)).toBe(true);
    // The status still moves out of the field's way.
    expect(w.points).toEqual([{ tabId: 7, box: BOX, ms: 600, cursor: false }]);
  });

  it('lets the click run and report its own result when the illustration fails', async () => {
    const w = watching();
    const failing = setup({ indicator: w.hooks, page: (request) => (request.op === 'highlight' ? { ok: false, code: 'stale_ref' } : page(request)) });
    failing.ownTab();
    await expect(failing.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).resolves.toMatchObject({ tab: 't1' });
    expect(failing.clicks()).toBe(1);
    expect(w.points).toEqual([]);
    // Nothing to look at: no wait either.
    expect(failing.sleeps).toEqual([60]);

    const gone = setup({ indicator: w.hooks, page: (request) => (request.op === 'describe' || request.op === 'click' ? { ok: false, code: 'stale_ref' } : page(request)) });
    gone.ownTab();
    await expect(gone.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).rejects.toMatchObject({ code: 'stale_ref' });
    expect(opsOf(gone.pageCalls)).toEqual(['watch', 'describe', 'clickOrDescribe']);
  });

  it('does not click when the person pauses during the wait', async () => {
    const w = watching();
    const t = setup({ indicator: w.hooks, page, sleep: async (ms) => void (ms === 600 && t.setControl('paused')) });
    t.ownTab();
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: 1 })).promise).rejects.toMatchObject({ code: 'device_paused' });
    expect(t.clicks()).toBe(0);
    expect(opsOf(t.pageCalls)).not.toContain('clickOrDescribe');
  });

  it('takes the indicator off the page for a screenshot and puts it back, also when the screenshot fails', async () => {
    const w = watching();
    const order: string[] = [];
    const t = setup({ screenshots: true, indicator: { ...w.hooks, conceal: async (tabId, on) => void order.push(`conceal:${tabId}:${on}`) }, page: (request) => {
      order.push(request.op);
      return request.op === 'screenshot' ? { ok: true, op: 'screenshot', data: '/9j/AAAA' } : page(request);
    } });
    t.ownTab();
    await expect(t.run(command('screenshot', { tab: 't1' })).promise).resolves.toMatchObject({ data_base64: '/9j/AAAA' });
    expect(order).toEqual(['conceal:7:true', 'screenshot', 'conceal:7:false']);

    const failing = setup({ screenshots: true, indicator: w.hooks, page: () => ({ ok: false, code: 'debugger_unavailable' }) });
    failing.ownTab();
    await expect(failing.run(command('screenshot', { tab: 't1' })).promise).rejects.toMatchObject({ code: 'debugger_unavailable' });
    expect(w.conceals).toEqual(['7:true', '7:false']);

    // An indicator that cannot be reached does not stop the screenshot.
    const broken = setup({ screenshots: true, indicator: { ...w.hooks, conceal: async () => Promise.reject(new Error('no tab')) } });
    broken.ownTab();
    await expect(broken.run(command('screenshot', { tab: 't1' })).promise).resolves.toMatchObject({ mime: 'image/jpeg' });
  });
});

describe('Executor: capture geometry and resolve_visual', () => {
  const OTHER_ORIGIN = 'https://pay.example.test';
  const UNKNOWN_CAPTURE = '99999999-9999-4999-8999-999999999999';
  /** What the adapter measured: a half-size JPEG of a density 2 capture, the password field blacked out. */
  const GEOMETRY: ScreenshotGeometry = {
    digest: 'd'.repeat(64),
    source: { width: 1600, height: 1200 },
    image: { width: 800, height: 600 },
    view: { width: 800, height: 600, scrollX: 0, scrollY: 0, pageScale: 1, zoom: 1, deviceWidth: 1600, deviceHeight: 1200 },
    pixelRatio: { x: 2, y: 2 },
    masks: [{ x: 8, y: 118, width: 104, height: 14 }],
    refs: [{ ref: 'e3', box: { left: 0.0125, top: 0.2333, right: 0.1375, bottom: 0.25 } }],
  };
  /** The Next button, as fractions of the picture. */
  const NEXT = { left: 0.0125, top: 0.2333, right: 0.1375, bottom: 0.25 };
  type Locate = Extract<DriverResponse, { op: 'locate' }>;
  const RESOLVED: Locate = { ok: true, op: 'locate', outcome: 'resolved', ref: 'e3', role: 'button', name: 'Next' };

  function visual(options: { visual?: boolean; geometry?: ScreenshotGeometry | null; locate?: (t: ReturnType<typeof setup>) => DriverResponse; grant?: Grant } = {}) {
    const t: ReturnType<typeof setup> = setup({
      screenshots: true,
      visual: options.visual ?? true,
      grant: options.grant,
      page: (request) => {
        if (request.op === 'snapshot') return { ok: true, op: 'snapshot', text: '[e3] button "Next"', url: `${ORIGIN}/cart`, title: 'Cart' };
        if (request.op === 'screenshot') return { ok: true, op: 'screenshot', data: '/9j/AAAA', ...(options.geometry === null ? {} : { geometry: options.geometry ?? GEOMETRY }) };
        if (request.op === 'locate') return options.locate ? options.locate(t) : RESOLVED;
        return { ok: true, op: request.op } as DriverResponse;
      },
    });
    t.ownTab();
    return t;
  }
  /** Snapshots (generation 1) and takes a screenshot; answers the capture of the result. */
  async function captured(t: ReturnType<typeof setup>) {
    await t.run(command('snapshot', { tab: 't1' })).promise;
    const shot = await t.run(command('screenshot', { tab: 't1' })).promise;
    const capture = (shot as { capture?: { id: string } }).capture;
    if (!capture) throw new Error('the screenshot carried no capture');
    return capture.id;
  }
  const resolve = (t: ReturnType<typeof setup>, captureId: string, box = NEXT, overrides: Partial<BrowserCommand> = {}) => t.run(command('resolve_visual', { tab: 't1', capture_id: captureId, box }, overrides));
  const locates = (t: ReturnType<typeof setup>) => t.pageCalls.filter((call) => call.op === 'locate');
  const refusal = (refused: string, resnapshot: boolean, id: string) => ({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart', generation: 1, capture_id: id, resolved: false, refusal: refused, resnapshot });

  it('answers a screenshot exactly as before on a connection without the visual contract', async () => {
    const t = visual({ visual: false });
    await t.run(command('snapshot', { tab: 't1' })).promise;
    await expect(t.run(command('screenshot', { tab: 't1' })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, mime: 'image/jpeg', data_base64: '/9j/AAAA' });
    // The adapter is not even asked to measure, and nothing is remembered.
    expect(t.pageCalls.find((call) => call.op === 'screenshot')).toEqual({ op: 'screenshot', origins: [ORIGIN] });
    expect(t.captures.get(7)).toBeUndefined();
  });

  it('refuses resolve_visual on a connection without the visual contract, before anything is looked at', async () => {
    const t = visual({ visual: false });
    await expect(resolve(t, UNKNOWN_CAPTURE).promise).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(t.pageCalls).toEqual([]);
  });

  it('refuses resolve_visual without the debugger, like a screenshot', async () => {
    const t = setup({ visual: true });
    t.ownTab();
    await expect(resolve(t, UNKNOWN_CAPTURE).promise).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(t.pageCalls).toEqual([]);
  });

  it('adds the measured capture to a screenshot, bound to the grant, generation and origin', async () => {
    const t = visual();
    await t.run(command('snapshot', { tab: 't1' })).promise;
    const result = await t.run(command('screenshot', { tab: 't1' })).promise;
    expect(t.pageCalls.find((call) => call.op === 'screenshot')).toEqual({ op: 'screenshot', origins: [ORIGIN], generation: 1 });
    expect(actionResultSchemas.screenshot.safeParse(result).success).toBe(true);
    expect(result).toEqual({
      tab: 't1',
      url: `${ORIGIN}/cart`,
      mime: 'image/jpeg',
      data_base64: '/9j/AAAA',
      capture: {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        digest: 'd'.repeat(64),
        captured_at: new Date(NOW).toISOString(),
        grant_id: GRANT_ID,
        generation: 1,
        origin: ORIGIN,
        source: { width: 1600, height: 1200 },
        image: { width: 800, height: 600 },
        scale: { x: 0.5, y: 0.5 },
        viewport: { width: 800, height: 600 },
        scroll: { x: 0, y: 0 },
        pixel_ratio: { x: 2, y: 2 },
        page_scale: 1,
        zoom: 1,
        masks: [{ x: 8, y: 118, width: 104, height: 14 }],
        refs: [{ ref: 'e3', box: NEXT }],
      },
    });
  });

  it('remembers measurements only: no image, no digest, no ref boxes, no names', async () => {
    const t = visual();
    const id = await captured(t);
    const record = t.captures.get(7);
    expect(record).toMatchObject({ id, tabId: 7, grantId: GRANT_ID, agentId: AGENT_ID, generation: 1, origin: ORIGIN, capturedAt: NOW });
    expect(Object.keys(record ?? {}).sort()).toEqual(['agentId', 'capturedAt', 'generation', 'geometry', 'grantId', 'id', 'origin', 'tabId']);
    expect(Object.keys(record?.geometry ?? {}).sort()).toEqual(['image', 'masks', 'pixelRatio', 'source', 'view']);
    expect(JSON.stringify(record)).not.toContain('/9j/AAAA');
  });

  it('sends the plain screenshot when the geometry was not measured, and forgets the earlier capture', async () => {
    let measured = true;
    const t: ReturnType<typeof setup> = setup({
      screenshots: true,
      visual: true,
      page: (request) => (request.op === 'screenshot' ? { ok: true, op: 'screenshot', data: '/9j/AAAA', ...(measured ? { geometry: GEOMETRY } : {}) } : ({ ok: true, op: request.op } as DriverResponse)),
    });
    t.ownTab();
    const first = (await t.run(command('screenshot', { tab: 't1' })).promise) as { capture?: { id: string } };
    expect(first.capture).toBeDefined();
    measured = false;
    await expect(t.run(command('screenshot', { tab: 't1' })).promise).resolves.toEqual({ tab: 't1', url: `${ORIGIN}/cart`, mime: 'image/jpeg', data_base64: '/9j/AAAA' });
    // The picture the Gateway holds now is the unmeasured one: the old capture names nothing any more.
    expect(t.captures.get(7)).toBeUndefined();
    await expect(resolve(t, first.capture?.id ?? '').promise).resolves.toMatchObject({ resolved: false, refusal: 'stale_capture' });
  });

  it('sends the plain screenshot when there are more masks than a capture lists', async () => {
    const t = visual({ geometry: { ...GEOMETRY, masks: Array.from({ length: 1025 }, (_, i) => ({ x: i, y: 0, width: 1, height: 1 })) } });
    const result = await t.run(command('screenshot', { tab: 't1' })).promise;
    expect(result).not.toHaveProperty('capture');
    expect(t.captures.get(7)).toBeUndefined();
  });

  it('names the element a box fits, by its existing ref, and touches nothing', async () => {
    const t = visual();
    const id = await captured(t);
    const { promise, context } = resolve(t, id);
    const result = await promise;
    expect(result).toEqual({ tab: 't1', url: `${ORIGIN}/cart`, title: 'Cart', generation: 1, capture_id: id, resolved: true, ref: 'e3', role: 'button', name: 'Next' });
    expect(actionResultSchemas.resolve_visual.safeParse(result).success).toBe(true);
    // Read-class: no side effect, no click, no approval, and only one page call, the lookup.
    expect(context.sideEffect).toBe(false);
    expect(t.clicks()).toBe(0);
    expect(t.approvals.pending).toEqual([]);
    expect(opsOf(t.pageCalls)).toEqual(['snapshot', 'screenshot', 'locate']);
  });

  it('hands the adapter the box in CSS pixels of the captured viewport, undoing the downscale and the pixel ratio', async () => {
    const t = visual();
    const id = await captured(t);
    await resolve(t, id).promise;
    const [request] = locates(t) as Array<Extract<DriverRequest, { op: 'locate' }>>;
    expect(request).toMatchObject({ op: 'locate', origins: [ORIGIN], generation: 1, view: GEOMETRY.view });
    expect(request?.box.left).toBeCloseTo(10, 5);
    expect(request?.box.top).toBeCloseTo(139.98, 2);
    expect(request?.box.right).toBeCloseTo(110, 5);
    expect(request?.box.bottom).toBeCloseTo(150, 5);
  });

  it('the click that follows is an ordinary click: a risky target still waits for the person', async () => {
    const t = visual({ locate: () => ({ ok: true, op: 'locate', outcome: 'resolved', ref: 'e3', role: 'button', name: 'Pay now' }) });
    const id = await captured(t);
    await expect(resolve(t, id).promise).resolves.toMatchObject({ resolved: true, ref: 'e3', name: 'Pay now' });
    expect(t.approvals.pending).toEqual([]);
    expect(isHighRiskTarget('button', 'Pay now')).toBe(true);
  });

  it('refuses a box that is not inside the image', async () => {
    const t = visual();
    const id = await captured(t);
    for (const box of [
      { left: Number.NaN, top: 0, right: 1, bottom: 1 },
      { left: 0, top: 0, right: Number.POSITIVE_INFINITY, bottom: 1 },
      { left: -0.1, top: 0, right: 0.5, bottom: 0.5 },
      { left: 0, top: 0, right: 1.2, bottom: 0.5 },
      { left: 0.6, top: 0.1, right: 0.4, bottom: 0.5 },
    ]) {
      // Past the schema (as if it had been bypassed), the executor still refuses.
      await expect(resolve(t, id, box).promise).rejects.toMatchObject({ code: 'invalid_params' });
      expect(actionParamsSchemas.resolve_visual.safeParse({ tab: 't1', capture_id: id, box }).success).toBe(false);
    }
    expect(locates(t)).toEqual([]);
  });

  it('answers stale for a capture it does not know, without looking at the page', async () => {
    const t = visual();
    const id = await captured(t);
    await expect(resolve(t, UNKNOWN_CAPTURE).promise).resolves.toEqual(refusal('stale_capture', true, UNKNOWN_CAPTURE));
    // A tab that was never captured.
    const bare = visual();
    await bare.run(command('snapshot', { tab: 't1' })).promise;
    await expect(resolve(bare, id).promise).resolves.toEqual(refusal('stale_capture', true, id));
    expect([...locates(t), ...locates(bare)]).toEqual([]);
  });

  it('answers stale for the capture before the latest one', async () => {
    const t = visual();
    const first = await captured(t);
    const second = (await t.run(command('screenshot', { tab: 't1' })).promise) as { capture: { id: string } };
    expect(second.capture.id).not.toBe(first);
    await expect(resolve(t, first).promise).resolves.toMatchObject({ resolved: false, refusal: 'stale_capture' });
    await expect(resolve(t, second.capture.id).promise).resolves.toMatchObject({ resolved: true, ref: 'e3' });
  });

  it('answers stale once the capture is older than a minute', async () => {
    const t = visual();
    const id = await captured(t);
    t.clock.now = NOW + CAPTURE_TTL_MS;
    await expect(resolve(t, id).promise).resolves.toMatchObject({ resolved: true });
    t.clock.now = NOW + CAPTURE_TTL_MS + 1;
    await expect(resolve(t, id).promise).resolves.toEqual(refusal('stale_capture', true, id));
    expect(locates(t)).toHaveLength(1);
  });

  it('answers stale once the generation moved: the refs of the capture are from the one before', async () => {
    const t = visual();
    const id = await captured(t);
    // Another snapshot of the same page keeps the generation, and the capture with it.
    await t.run(command('snapshot', { tab: 't1' })).promise;
    await expect(resolve(t, id).promise).resolves.toMatchObject({ resolved: true });
    t.tabs.bump(7);
    await expect(resolve(t, id).promise).resolves.toEqual({ ...refusal('stale_capture', true, id), generation: 2 });
    expect(locates(t)).toHaveLength(1);
  });

  it('answers stale after the page changed or the tab moved to another granted origin', async () => {
    const t = visual();
    const id = await captured(t);
    t.executor.pageChanged(7);
    expect(t.captures.get(7)).toBeUndefined();
    await expect(resolve(t, id).promise).resolves.toMatchObject({ resolved: false, refusal: 'stale_capture' });

    const moved = visual({ grant: grant({ origins: [ORIGIN, OTHER_ORIGIN] }) });
    vi.mocked(moved.api.hasHostPermission).mockResolvedValue(true);
    const other = await captured(moved);
    const tab = moved.browserTabs.get(7);
    if (tab) tab.url = `${OTHER_ORIGIN}/checkout`;
    await expect(resolve(moved, other).promise).resolves.toMatchObject({ resolved: false, refusal: 'stale_capture', url: `${OTHER_ORIGIN}/checkout` });
    expect([...locates(t), ...locates(moved)]).toEqual([]);
  });

  it('answers stale for a capture another agent or another grant took', async () => {
    const t = visual({ grant: grant({ agent_ids: [AGENT_ID, OTHER_AGENT_ID] }) });
    const id = await captured(t);
    await expect(resolve(t, id, NEXT, { agent_id: OTHER_AGENT_ID }).promise).resolves.toMatchObject({ resolved: false, refusal: 'stale_capture' });

    const record = t.captures.get(7);
    if (record) record.grantId = '88888888-8888-4888-8888-888888888888';
    await expect(resolve(t, id).promise).resolves.toMatchObject({ resolved: false, refusal: 'stale_capture' });
    expect(locates(t)).toEqual([]);
  });

  it('forgets the capture when the tab is closed', async () => {
    const t = visual();
    await captured(t);
    await t.run(command('close', { tab: 't1' })).promise;
    expect(t.captures.get(7)).toBeUndefined();

    const gone = visual();
    const id = await captured(gone);
    gone.browserTabs.delete(7);
    await expect(resolve(gone, id).promise).rejects.toMatchObject({ code: 'tab_closed' });
    expect(locates(gone)).toEqual([]);
  });

  it('answers masked for a box that touches a blacked-out area, without looking at the page', async () => {
    const t = visual();
    const id = await captured(t);
    // The mask is at (8, 118) to (112, 132) of the 800 x 600 image.
    await expect(resolve(t, id, { left: 0.01, top: 0.19, right: 0.14, bottom: 0.23 }).promise).resolves.toEqual(refusal('masked', false, id));
    await expect(resolve(t, id, { left: 0.13, top: 0.21, right: 0.3, bottom: 0.3 }).promise).resolves.toMatchObject({ refusal: 'masked' });
    await expect(resolve(t, id, { left: 0, top: 0, right: 1, bottom: 1 }).promise).resolves.toMatchObject({ refusal: 'masked' });
    expect(locates(t)).toEqual([]);
  });

  it.each([
    ['no_target', true],
    ['ambiguous', false],
    ['covered', false],
    ['not_interactable', false],
    ['masked', false],
    ['stale_capture', true],
  ] as const)('passes on the adapter answering %s', async (outcome, resnapshot) => {
    const t = visual({ locate: () => ({ ok: true, op: 'locate', outcome }) });
    const id = await captured(t);
    const result = await resolve(t, id).promise;
    expect(result).toEqual(refusal(outcome, resnapshot, id));
    expect(actionResultSchemas.resolve_visual.safeParse(result).success).toBe(true);
  });

  it('names nothing when Pause, Stop or a revoke came while the element was looked up', async () => {
    const paused = visual({ locate: (t) => (t.setControl('paused'), RESOLVED) });
    await expect(resolve(paused, await captured(paused)).promise).rejects.toMatchObject({ code: 'device_paused' });

    const stopped = visual({ locate: (t) => (t.setControl('stopped'), RESOLVED) });
    await expect(resolve(stopped, await captured(stopped)).promise).rejects.toBeInstanceOf(Error);

    const revoked = visual({ locate: (t) => (t.setGrant(undefined), RESOLVED) });
    await expect(resolve(revoked, await captured(revoked)).promise).rejects.toMatchObject({ code: expect.stringMatching(/^(grant_revoked|no_grant)$/) });

    const controller = new AbortController();
    const cancelled = visual({ locate: () => (controller.abort(), RESOLVED) });
    const id = await captured(cancelled);
    await expect(cancelled.run(command('resolve_visual', { tab: 't1', capture_id: id, box: NEXT }), controller.signal).promise).rejects.toBeInstanceOf(Error);
  });

  it('names nothing when the page navigated, was captured again or snapshotted while the element was looked up', async () => {
    const navigated = visual({ locate: (t) => (t.executor.pageChanged(7), RESOLVED) });
    await expect(resolve(navigated, await captured(navigated)).promise).resolves.toMatchObject({ resolved: false, refusal: 'stale_capture', resnapshot: true });

    const recaptured = visual({
      locate: (t) => {
        const record = t.captures.get(7);
        if (record) t.captures.put({ ...record, id: UNKNOWN_CAPTURE });
        return RESOLVED;
      },
    });
    await expect(resolve(recaptured, await captured(recaptured)).promise).resolves.toMatchObject({ resolved: false, refusal: 'stale_capture' });

    const left = visual({
      locate: (t) => {
        const tab = t.browserTabs.get(7);
        if (tab) tab.url = 'https://elsewhere.example.test/';
        return RESOLVED;
      },
    });
    await expect(resolve(left, await captured(left)).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
  });

  it('passes on the adapter refusing (debugger busy) and never invents a target', async () => {
    const t = visual({ locate: () => ({ ok: false, code: 'debugger_unavailable' }) });
    await expect(resolve(t, await captured(t)).promise).rejects.toMatchObject({ code: 'debugger_unavailable' });

    const odd = visual({ locate: () => ({ ok: true, op: 'click' }) as DriverResponse });
    await expect(resolve(odd, await captured(odd)).promise).rejects.toBeInstanceOf(Error);
  });

  it('clips the role and name it returns', async () => {
    const t = visual({ locate: () => ({ ok: true, op: 'locate', outcome: 'resolved', ref: 'e3', role: 'r'.repeat(100), name: 'n'.repeat(500) }) });
    const result = (await resolve(t, await captured(t)).promise) as { role: string; name: string };
    expect(result.role).toHaveLength(64);
    expect(result.name).toHaveLength(200);
    expect(actionResultSchemas.resolve_visual.safeParse(result).success).toBe(true);
  });

  it('shows resolve_visual to the person as a read', async () => {
    const t = visual();
    await resolve(t, await captured(t)).promise;
    expect(t.activities.slice(-2)).toEqual(['start:resolve_visual', 'end:resolve_visual']);
  });
});

// ---------- Recipes ----------

const OTHER_ORIGIN = 'https://help.example.test';
type Control = { role: string; name: string; editable?: boolean; sensitive?: boolean; state?: string };
type RecipeParams = Extract<BrowserCommand, { action: 'recipe_run' }>['params'];

/** A real, short delay: while a receipt waits the runner looks at the grant and the tab again and again. */
const realSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, Math.min(ms, 5));
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });

/**
 * A page of named controls. `locate` finds one by role and name the way both adapters do (the
 * resolver itself is tested in recipe-locator.test.ts); every other operation answers for the ref.
 */
function recipePage(controls: Control[], extra: (request: PageRequest) => PageResponse | undefined = () => undefined): (request: PageRequest) => PageResponse {
  return (request) => {
    const special = extra(request);
    if (special) return special;
    if (request.op === 'locateControl') {
      const matches = controls.filter((control) => control.role === request.locator.role && (request.locator.exact ? control.name === request.locator.name : control.name.toLowerCase().includes(request.locator.name.toLowerCase())));
      const found = matches.length === 1 ? matches[0] : undefined;
      if (!found) {
        const from = matches.length ? matches : controls.filter((control) => control.role === request.locator.role);
        return { ok: true, op: 'locateControl', found: false, drift: matches.length ? 'ambiguous' : 'not_found', candidates: from.map((control) => ({ role: control.role, name: control.name, landmark: '', hint: '', disabled: false })) };
      }
      return { ok: true, op: 'locateControl', found: true, ref: `e${controls.indexOf(found) + 1}`, role: found.role, name: found.name, state: found.state ?? '' };
    }
    if (request.op === 'describe') {
      const control = controls[Number(request.ref.slice(1)) - 1];
      if (!control) return { ok: false, code: 'element_not_found' };
      return { ok: true, op: 'describe', role: control.role, name: control.name, sensitive: control.sensitive ?? false, editable: control.editable ?? false };
    }
    if (request.op === 'focused') return { ok: true, op: 'describe', role: 'textbox', name: 'Search', sensitive: false, editable: true };
    if (request.op === 'waitFor') return { ok: true, op: 'waitFor', met: true };
    return { ok: true, op: request.op } as PageResponse;
  };
}

const CONTROLS: Control[] = [
  { role: 'searchbox', name: 'Search invoices', editable: true },
  { role: 'textbox', name: 'Customer', editable: true },
  { role: 'button', name: 'Filter' },
  { role: 'link', name: 'Download', state: ' href="/invoices/1041.pdf"' },
  { role: 'button', name: 'Place order' },
];

const recipe = (steps: RecipeParams['steps'], more: Partial<RecipeParams> = {}): RecipeParams => ({ tab: 't1', recipe_id: 'rcp_1', recipe_version: 2, origin: ORIGIN, name: 'Export invoices', steps, ...more });

/** Starts a recipe and, when it shows its receipt, answers it. */
async function runRecipe(t: ReturnType<typeof setup>, params: RecipeParams, answer: boolean | 'none' = true) {
  const started = t.run(command('recipe_run', params));
  if (answer !== 'none') {
    await vi.waitFor(() => expect(t.approvals.pending).toHaveLength(1));
    t.approvals.answer(pendingId(t.approvals), answer);
  }
  return started;
}

describe('Executor: recipe_run', () => {
  const FIVE: RecipeParams['steps'] = [
    { action: 'navigate', url: `${ORIGIN}/invoices?month={{month}}` },
    { action: 'type', locator: { role: 'searchbox', name: 'Search invoices' }, param: 'query' },
    { action: 'click', locator: { role: 'button', name: 'Filter', exact: true } },
    { action: 'wait', text: 'Results' },
    { action: 'extract', locator: { role: 'link', name: 'Download' } },
  ];

  it('is refused on a connection that did not negotiate the recipe contract, before touching the page', async () => {
    const t = setup({ page: recipePage(CONTROLS) });
    t.ownTab();
    await expect(t.run(command('recipe_run', recipe(FIVE, { params: { month: '2026-11', query: 'acme' } }))).promise).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(t.pageCalls).toEqual([]);
  });

  it('runs five steps in one command after one receipt, with no second card, and reports each step', async () => {
    const t = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS), grant: grant({ origins: [ORIGIN, OTHER_ORIGIN] }) });
    t.ownTab();
    t.approvals.panelOpened();
    const started = t.run(command('recipe_run', recipe(FIVE, { params: { month: '2026/11', query: 'acme' } })));
    await vi.waitFor(() => expect(t.approvals.pending).toHaveLength(1));
    // Nothing ran yet: the receipt comes first, and says everything that will run.
    expect(opsOf(t.pageCalls)).toEqual([]);
    expect(t.approvals.pending[0]).toMatchObject({
      action: 'recipe_run',
      agentName: 'Researcher',
      domain: 'shop.example.test',
      target: 'Export invoices',
      recipe: {
        name: 'Export invoices',
        origin: ORIGIN,
        steps: [
          { action: 'navigate' },
          { action: 'type', role: 'searchbox', name: 'Search invoices', param: 'query', preview: 'acme' },
          { action: 'click', role: 'button', name: 'Filter' },
          { action: 'wait' },
          { action: 'extract', role: 'link', name: 'Download' },
        ],
      },
    });
    t.approvals.answer(pendingId(t.approvals), true);
    const result = await started.promise;

    expect(actionResultSchemas.recipe_run.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({ tab: 't1', recipe_id: 'rcp_1', recipe_version: 2, status: 'completed', completed_count: 5 });
    expect(result).not.toHaveProperty('stopped_reason');
    expect(result).not.toHaveProperty('drift');
    const report = (result as { steps: Array<Record<string, unknown>> }).steps;
    expect(report.map((step) => [step.step_index, step.action, step.status, step.postcondition_verdict])).toEqual([
      [0, 'navigate', 'ok', 'skipped'],
      [1, 'type', 'ok', 'skipped'],
      [2, 'click', 'ok', 'skipped'],
      [3, 'wait', 'ok', 'skipped'],
      [4, 'extract', 'ok', 'skipped'],
    ]);
    expect(report[4]?.extracted).toEqual({ role: 'link', name: 'Download', state: 'href="/invoices/1041.pdf"' });
    // The placeholder was filled URL-encoded, the text came from the parameter, and no further card was shown.
    expect(t.api.updateTab).toHaveBeenCalledWith(7, `${ORIGIN}/invoices?month=2026%2F11`);
    expect(t.pageCalls.find((call) => call.op === 'type')).toMatchObject({ text: 'acme', submit: false });
    expect(t.clicks()).toBe(1);
    expect(t.approvals.pending).toEqual([]);
    // Every page operation of the run was told the recipe's one origin, not the whole grant.
    for (const call of t.pageCalls) if ('origins' in call) expect({ op: call.op, origins: call.origins }).toEqual({ op: call.op, origins: [ORIGIN] });
    expect(started.context.sideEffect).toBe(true);
  });

  it('shows no receipt for a recipe that only reads', async () => {
    const t = setup({ recipes: true, page: recipePage(CONTROLS) });
    t.ownTab();
    const result = await t.run(command('recipe_run', recipe([{ action: 'wait', ms: 10 }, { action: 'extract', locator: { role: 'link', name: 'Download' } }]))).promise;
    expect(result).toMatchObject({ status: 'completed', completed_count: 2 });
    expect(t.approvals.pending).toEqual([]);
  });

  it('refuses the whole recipe before anything runs when it cannot run to its end', async () => {
    const t = setup({ recipes: true, page: recipePage(CONTROLS) });
    t.ownTab();
    t.approvals.panelOpened();
    const refused = async (params: RecipeParams, code: string) => {
      await expect(t.run(command('recipe_run', params)).promise).rejects.toMatchObject({ code });
    };
    await refused(recipe([{ action: 'click', locator: { role: 'button', name: 'Filter' } }, { action: 'select', locator: { role: 'combobox', name: 'Month' }, param: 'month' }], { params: { month: 'May' } }), 'unsupported_capability');
    await refused(recipe([{ action: 'type', locator: { role: 'textbox', name: 'Customer' }, param: 'customer' }]), 'invalid_params');
    await refused(recipe([{ action: 'navigate', url: `${ORIGIN}/invoices?month={{month}}` }]), 'invalid_params');
    await refused(recipe([{ action: 'navigate', url: `${OTHER_ORIGIN}/` }]), 'invalid_params');
    await refused(recipe([{ action: 'navigate', url: 'https://{{host}}/' }], { params: { host: 'evil.example.test' } }), 'invalid_params');
    await refused(recipe([{ action: 'wait', ms: 1 }], { origin: OTHER_ORIGIN }), 'origin_not_granted');
    expect(t.pageCalls).toEqual([]);
    expect(t.approvals.pending).toEqual([]);
    expect(t.api.updateTab).not.toHaveBeenCalled();

    const controlOnly = setup({ recipes: true, page: recipePage(CONTROLS), grant: grant({ capabilities: ['browser.control'] }) });
    controlOnly.ownTab();
    await expect(controlOnly.run(command('recipe_run', recipe([{ action: 'extract', locator: { role: 'link', name: 'Download' } }]))).promise).rejects.toMatchObject({ code: 'capability_not_granted' });
    expect(controlOnly.pageCalls).toEqual([]);
  });

  it('reports drift at the third step as drift, with what did run, not as an unknown outcome', async () => {
    const t = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS) });
    t.ownTab();
    t.approvals.panelOpened();
    const started = await runRecipe(
      t,
      recipe(
        [
          { action: 'type', locator: { role: 'searchbox', name: 'Search invoices' }, param: 'query' },
          { action: 'type', locator: { role: 'textbox', name: 'Customer' }, param: 'customer' },
          { action: 'click', locator: { role: 'button', name: 'Export' } },
          { action: 'click', locator: { role: 'button', name: 'Filter' } },
        ],
        { params: { query: 'acme', customer: 'Ada' } },
      ),
    );
    const result = await started.promise;
    expect(actionResultSchemas.recipe_run.safeParse(result).success).toBe(true);
    expect(result).toMatchObject({
      status: 'drift',
      completed_count: 2,
      stopped_reason: 'recipe_drift',
      drift: { step_index: 2, reason: 'not_found', role: 'button', candidates: [{ role: 'button', name: 'Filter' }, { role: 'button', name: 'Place order' }] },
    });
    expect(result).not.toHaveProperty('effect_unknown');
    expect((result as { steps: Array<{ status: string }> }).steps.map((step) => step.status)).toEqual(['ok', 'ok', 'drift']);
    // The step after the drift never ran.
    expect(t.clicks()).toBe(0);
    // The two typed steps did reach the page: the command had an effect, and still answers with a report.
    expect(started.context.sideEffect).toBe(true);
  });

  it('keeps drift candidates, which are page text, from a grant that may not read the page', async () => {
    const t = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS), grant: grant({ capabilities: ['browser.control'] }) });
    t.ownTab();
    t.approvals.panelOpened();
    const started = await runRecipe(t, recipe([{ action: 'click', locator: { role: 'button', name: 'Export' } }]));
    expect(await started.promise).toMatchObject({ status: 'drift', drift: { step_index: 0, reason: 'not_found', candidates: [] } });
  });

  it('says so when the step that failed may have changed the page, and only then', async () => {
    const after = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS, (request) => (request.op === 'clickOrDescribe' || request.op === 'click' ? { ok: false, code: 'internal', effect: 'maybe' } : undefined)) });
    after.ownTab();
    after.approvals.panelOpened();
    const unknown = await (await runRecipe(after, recipe([{ action: 'click', locator: { role: 'button', name: 'Filter' } }, { action: 'wait', ms: 1 }]))).promise;
    expect(unknown).toMatchObject({ status: 'failed', completed_count: 0, stopped_reason: 'outcome_unknown', effect_unknown: true, steps: [{ step_index: 0, action: 'click', status: 'failed', code: 'outcome_unknown' }] });
    expect(actionResultSchemas.recipe_run.safeParse(unknown).success).toBe(true);

    const before = setup({ recipes: true, sleep: realSleep, page: recipePage([{ role: 'textbox', name: 'Customer', editable: false }]) });
    before.ownTab();
    before.approvals.panelOpened();
    const refused = await (await runRecipe(before, recipe([{ action: 'type', locator: { role: 'textbox', name: 'Customer' }, param: 'customer' }], { params: { customer: 'Ada' } }))).promise;
    expect(refused).toMatchObject({ status: 'failed', completed_count: 0, stopped_reason: 'element_not_interactable', steps: [{ status: 'failed', code: 'element_not_interactable' }] });
    expect(refused).not.toHaveProperty('effect_unknown');
  });

  it('never types into a sensitive field a locator resolves to', async () => {
    const t = setup({ recipes: true, sleep: realSleep, page: recipePage([{ role: 'textbox', name: 'Card number', editable: true, sensitive: true }]) });
    t.ownTab();
    t.approvals.panelOpened();
    const result = await (await runRecipe(t, recipe([{ action: 'type', locator: { role: 'textbox', name: 'Card number' }, param: 'card' }], { params: { card: '4111111111111111' } }))).promise;
    expect(result).toMatchObject({ status: 'failed', stopped_reason: 'sensitive_field' });
    expect(opsOf(t.pageCalls)).not.toContain('type');
  });

  it('denies the receipt, and runs nothing, when no panel is open, the panel closes or the person says no', async () => {
    const params = recipe([{ action: 'click', locator: { role: 'button', name: 'Filter' } }]);
    const closed = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS) });
    closed.ownTab();
    await expect(closed.run(command('recipe_run', params)).promise).rejects.toMatchObject({ code: 'approval_denied' });

    const closing = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS) });
    closing.ownTab();
    closing.approvals.panelOpened();
    const waiting = closing.run(command('recipe_run', params));
    await vi.waitFor(() => expect(closing.approvals.pending).toHaveLength(1));
    closing.approvals.panelClosed();
    await expect(waiting.promise).rejects.toMatchObject({ code: 'approval_denied' });

    const denied = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS) });
    denied.ownTab();
    denied.approvals.panelOpened();
    await expect((await runRecipe(denied, params, false)).promise).rejects.toMatchObject({ code: 'approval_denied' });

    for (const t of [closed, closing, denied]) {
      expect(t.pageCalls).toEqual([]);
      expect(t.clicks()).toBe(0);
      expect(t.approvals.pending).toEqual([]);
    }
    expect(waiting.context.sideEffect).toBe(false);
  });

  it('takes the receipt down when Pause is pressed, the grant ends, the tab leaves the site or the command is cancelled while it waits', async () => {
    const params = recipe([{ action: 'click', locator: { role: 'button', name: 'Filter' } }]);
    const waitingOn = async (grantOf: Grant = grant()) => {
      const t = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS), grant: grantOf });
      t.ownTab();
      t.approvals.panelOpened();
      const abort = new AbortController();
      const started = t.run(command('recipe_run', params), abort.signal);
      await vi.waitFor(() => expect(t.approvals.pending).toHaveLength(1));
      return { t, started, abort };
    };
    const gone = async ({ t, started }: Awaited<ReturnType<typeof waitingOn>>, code: string) => {
      await expect(started.promise).rejects.toMatchObject({ code });
      expect(t.approvals.pending).toEqual([]);
      expect(t.pageCalls).toEqual([]);
      expect(started.context.sideEffect).toBe(false);
    };

    const paused = await waitingOn();
    paused.t.setControl('paused');
    await gone(paused, 'device_paused');

    const revoked = await waitingOn();
    revoked.t.setGrant(grant({ revoked_at: new Date(NOW).toISOString() }));
    await gone(revoked, 'grant_revoked');

    const removed = await waitingOn();
    removed.t.setGrant(undefined);
    await gone(removed, 'no_grant');

    // Another site of the same grant is still another site than the one the receipt named.
    const moved = await waitingOn(grant({ origins: [ORIGIN, OTHER_ORIGIN] }));
    vi.mocked(moved.t.api.hasHostPermission).mockResolvedValue(true);
    (moved.t.browserTabs.get(7) as FakeTab).url = `${OTHER_ORIGIN}/`;
    await gone(moved, 'origin_not_granted');

    const cancelled = await waitingOn();
    cancelled.abort.abort(new Error('cancelled'));
    await expect(cancelled.started.promise).rejects.toBeDefined();
    expect(cancelled.t.approvals.pending).toEqual([]);
    expect(cancelled.t.pageCalls).toEqual([]);
  });

  it('lets the receipt stand only for what it showed: another name still gets its own card', async () => {
    // "Order" is all the receipt said; the control it resolves to is called "Place order".
    const t = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS) });
    t.ownTab();
    t.approvals.panelOpened();
    const started = await runRecipe(t, recipe([{ action: 'click', locator: { role: 'button', name: 'Order' } }]));
    await vi.waitFor(() => expect(t.approvals.pending).toMatchObject([{ action: 'click', target: 'Place order' }]));
    expect(t.clicks()).toBe(0);
    t.approvals.answer(pendingId(t.approvals), false);
    expect(await started.promise).toMatchObject({ status: 'failed', stopped_reason: 'approval_denied', completed_count: 0 });
    expect(t.clicks()).toBe(0);

    // The same control named in full on the receipt needs no second card.
    const shown = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS) });
    shown.ownTab();
    shown.approvals.panelOpened();
    const result = await (await runRecipe(shown, recipe([{ action: 'click', locator: { role: 'button', name: 'Place order' } }]))).promise;
    expect(result).toMatchObject({ status: 'completed', completed_count: 1 });
    expect(shown.clicks()).toBe(1);
    expect(shown.approvals.pending).toEqual([]);
  });

  it('covers a submitting type step the receipt showed, and asks again for every Enter key', async () => {
    const t = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS) });
    t.ownTab();
    t.approvals.panelOpened();
    const started = t.run(
      command('recipe_run', recipe([{ action: 'type', locator: { role: 'searchbox', name: 'Search invoices', exact: true }, param: 'query', submit: true }, { action: 'press', key: 'Enter' }], { params: { query: 'acme' } })),
    );
    await vi.waitFor(() => expect(t.approvals.pending).toHaveLength(1));
    expect(t.approvals.pending[0]?.recipe?.steps).toEqual([{ action: 'type', role: 'searchbox', name: 'Search invoices', param: 'query', preview: 'acme', submit: true }, { action: 'press', key: 'Enter' }]);
    t.approvals.answer(pendingId(t.approvals), true);
    // The type step ran without a card of its own; Enter goes to whatever has focus, so it asks.
    await vi.waitFor(() => expect(t.approvals.pending).toMatchObject([{ action: 'press', target: 'Search' }]));
    expect(t.pageCalls.find((call) => call.op === 'type')).toMatchObject({ text: 'acme', submit: true });
    expect(opsOf(t.pageCalls)).not.toContain('press');
    t.approvals.answer(pendingId(t.approvals), true);
    expect(await started.promise).toMatchObject({ status: 'completed', completed_count: 2 });
    expect(opsOf(t.pageCalls)).toContain('press');
  });

  it('does not echo a parameter named like a secret on the receipt', async () => {
    const t = setup({ recipes: true, sleep: realSleep, page: recipePage(CONTROLS) });
    t.ownTab();
    t.approvals.panelOpened();
    const started = t.run(command('recipe_run', recipe([{ action: 'type', locator: { role: 'textbox', name: 'Customer' }, param: 'api_token' }], { params: { api_token: 'sk-live-SENTINEL' } })));
    await vi.waitFor(() => expect(t.approvals.pending).toHaveLength(1));
    expect(JSON.stringify(t.approvals.pending)).not.toContain('SENTINEL');
    t.approvals.answer(pendingId(t.approvals), false);
    await expect(started.promise).rejects.toMatchObject({ code: 'approval_denied' });
  });

  it('ends as every command does when Pause is pressed between steps: an unknown outcome once a step had an effect', async () => {
    const t: ReturnType<typeof setup> = setup({
      recipes: true,
      sleep: realSleep,
      page: recipePage(CONTROLS, (request) => {
        // Pause is pressed right after the first click went out.
        if (request.op === 'click') queueMicrotask(() => t.setControl('paused'));
        return undefined;
      }),
    });
    t.ownTab();
    t.approvals.panelOpened();
    const started = await runRecipe(t, recipe([{ action: 'click', locator: { role: 'button', name: 'Filter' } }, { action: 'click', locator: { role: 'link', name: 'Download' } }]));
    await expect(started.promise).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(t.clicks()).toBe(1);
    expect(started.context.sideEffect).toBe(true);
  });

  it('stops at a step when the tab left the recipe site, even for another site of the grant', async () => {
    const t: ReturnType<typeof setup> = setup({
      recipes: true,
      grant: grant({ origins: [ORIGIN, OTHER_ORIGIN] }),
      page: recipePage(CONTROLS, (request) => {
        if (request.op === 'waitFor') (t.browserTabs.get(7) as FakeTab).url = `${OTHER_ORIGIN}/`;
        return undefined;
      }),
    });
    t.ownTab();
    vi.mocked(t.api.hasHostPermission).mockResolvedValue(true);
    const result = await t.run(command('recipe_run', recipe([{ action: 'wait', text: 'Ready' }, { action: 'extract', locator: { role: 'link', name: 'Download' } }]))).promise;
    // The wait checks the tab is still on the recipe's site before it reports its condition met, so that step stops.
    expect(result).toMatchObject({ status: 'failed', completed_count: 0, stopped_reason: 'origin_not_granted', url: `${OTHER_ORIGIN}/` });
    expect(result).not.toHaveProperty('effect_unknown');
    expect(opsOf(t.pageCalls)).not.toContain('locateControl');
  });
});
