import type { IndicatorPrefs } from '../../../src/browser/indicator/indicator-text';
import type { OverlayRequest, OverlayView } from '../../../src/browser/indicator/overlay-view';
import { ACTION_LINGER_MS, GROUP_TITLE, TabPresence, type PresenceApi, type PresenceEnv, type PresenceTab } from '../../../src/browser/tab-presence';

const SITE = 'https://shop.example';

function fakeApi(urls: Record<number, string | undefined> = {}) {
  let nextGroup = 100;
  const calls: string[] = [];
  const views: Array<{ tabId: number; request: OverlayRequest }> = [];
  const api: PresenceApi = {
    windowOf: vi.fn(async (tabId: number) => (tabId >= 50 ? 2 : 1)),
    group: vi.fn(async (tabIds: number[], groupId?: number) => {
      calls.push(`group ${tabIds.join(',')} ${groupId ?? 'new'}`);
      return groupId ?? nextGroup++;
    }),
    styleGroup: vi.fn(async (groupId: number, title: string) => void calls.push(`style ${groupId} ${title}`)),
    ungroup: vi.fn(async (tabIds: number[]) => void calls.push(`ungroup ${tabIds.join(',')}`)),
    url: vi.fn(async (tabId: number) => (tabId in urls ? urls[tabId] : `${SITE}/page`)),
    overlay: vi.fn(async (tabId: number, request: OverlayRequest) => {
      views.push({ tabId, request });
      if (request.op === 'sync') calls.push(`draw ${tabId} ${request.view ? `${request.view.agent} | ${request.view.title}` : request.farewell ? `bye ${request.farewell}` : 'off'}`);
      else calls.push(`${request.op} ${tabId}`);
    }),
  };
  /** The views drawn in a tab, oldest first (null: the indicator was taken away). */
  const drawn = (tabId: number): Array<OverlayView | null> => views.flatMap((v) => (v.tabId === tabId && v.request.op === 'sync' ? [v.request.view] : []));
  return { api, calls, views, drawn };
}

const tab = (agentName: string, shared = false, more: Partial<PresenceTab> = {}): PresenceTab => ({ agentName, shared, origins: [SITE], ...more });
const tabs = (entries: [number, PresenceTab][]) => new Map(entries);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const prefs = (more: Partial<IndicatorPrefs> = {}): IndicatorPrefs => ({ mode: 'minimal', cursor: true, highlightMs: 600, theme: 'system', ...more });
const env = (more: Partial<PresenceEnv> = {}): PresenceEnv => ({ control: 'active', takeover: false, prefs: prefs(), ...more });

describe('TabPresence', () => {
  it('groups agent-opened tabs per window, draws the indicator in every controlled tab, and leaves a shared tab in place', async () => {
    const { api, calls } = fakeApi();
    const presence = new TabPresence(api, () => false);
    presence.sync(tabs([[1, tab('Super Agent')], [2, tab('Super Agent', true)]]));
    await flush();
    expect(calls).toContain('draw 1 Super Agent | Dewee · AI is controlling this tab');
    expect(calls).toContain('draw 2 Super Agent | Dewee · AI is controlling this tab');
    expect(calls).toContain('group 1 new');
    expect(calls).toContain(`style 100 ${GROUP_TITLE}`);
    expect(calls.some((c) => c.startsWith('group 2'))).toBe(false);

    presence.sync(tabs([[1, tab('Super Agent')], [2, tab('Super Agent', true)], [3, tab('Super Agent')]]));
    await flush();
    expect(calls).toContain('group 3 100');
  });

  it('removes the indicator and ungroups only tabs it grouped when the agent lets go', async () => {
    const { api, calls } = fakeApi();
    const presence = new TabPresence(api, () => false);
    presence.sync(tabs([[1, tab('A')], [2, tab('A', true)]]));
    await flush();
    presence.sync(new Map());
    await flush();
    expect(calls).toContain('draw 1 off');
    expect(calls).toContain('draw 2 off');
    expect(calls).toContain('ungroup 1');
    expect(calls).not.toContain('ungroup 2');
  });

  it('redraws the indicator after a page load in a controlled tab only', async () => {
    const { api, calls } = fakeApi();
    const presence = new TabPresence(api, () => true);
    presence.sync(tabs([[1, tab('Trợ lý')]]));
    await flush();
    calls.length = 0;
    presence.onPageLoaded(1);
    presence.onPageLoaded(9);
    await flush();
    expect(calls).toEqual(['draw 1 Trợ lý | Dewee · AI đang điều khiển tab này']);
  });

  it('starts a new group when the person closed the old one', async () => {
    const { api, calls } = fakeApi();
    const presence = new TabPresence(api, () => false);
    presence.sync(tabs([[1, tab('A')]]));
    await flush();
    vi.mocked(api.group).mockRejectedValueOnce(new Error('No group with id'));
    presence.sync(tabs([[1, tab('A')], [4, tab('A')]]));
    await flush();
    await flush();
    expect(calls).toContain('group 4 new');
    expect(calls).toContain(`style 101 ${GROUP_TITLE}`);
  });

  it('names an unnamed agent', async () => {
    const { api, drawn } = fakeApi();
    new TabPresence(api, () => false).sync(tabs([[1, tab('')]]));
    await flush();
    expect(drawn(1)[0]?.agent).toBe('An agent');
  });

  it('sends a view only when what the person sees changed', async () => {
    const { api, drawn } = fakeApi();
    const presence = new TabPresence(api, () => false);
    presence.sync(tabs([[1, tab('A')]]), env());
    presence.sync(tabs([[1, tab('A')]]), env());
    presence.sync(tabs([[1, tab('A')]]), env());
    await flush();
    expect(drawn(1)).toHaveLength(1);
    expect(drawn(1)[0]).toMatchObject({ state: 'active', status: 'Active', pause: 'Pause', stop: 'Stop' });
  });

  it('shows Paused and "You took over" at once, with no Pause button and no action left on screen', async () => {
    const { api, drawn } = fakeApi();
    const presence = new TabPresence(api, () => false);
    const running = tabs([[1, tab('A', false, { action: { name: 'click' } })]]);
    presence.sync(running, env());
    presence.sync(running, env({ control: 'paused' }));
    await flush();
    expect(drawn(1).at(-1)).toMatchObject({ state: 'paused', status: 'Paused', hint: 'Resume in the Dewee side panel', stop: 'Stop' });
    expect(drawn(1).at(-1)).not.toHaveProperty('pause');
    expect(drawn(1).at(-1)).not.toHaveProperty('action');

    presence.sync(running, env({ control: 'paused', takeover: true }));
    await flush();
    expect(drawn(1).at(-1)).toMatchObject({ state: 'takeover', status: 'You took over' });
    // Resume is not offered inside the page in any state.
    for (const view of drawn(1)) expect(Object.keys(view as object).sort().filter((key) => !['action', 'hint', 'pause'].includes(key))).toEqual(['agent', 'cursor', 'cursorLabel', 'mode', 'state', 'status', 'stop', 'theme', 'title']);
  });

  it('follows the theme, the language and the Minimal / Watch choice', async () => {
    const { api, drawn } = fakeApi();
    let vi_ = false;
    const presence = new TabPresence(api, () => vi_);
    const one = tabs([[1, tab('A', false, { action: { name: 'click', target: 'Send' } })]]);
    presence.sync(one, env({ prefs: prefs({ theme: 'dark' }) }));
    await flush();
    // Minimal names the kind of action, never the target, and has no pointer.
    expect(drawn(1).at(-1)).toMatchObject({ mode: 'minimal', theme: 'dark', action: 'Clicking', cursor: false });
    presence.sync(one, env({ prefs: prefs({ mode: 'watch', theme: 'light' }) }));
    await flush();
    expect(drawn(1).at(-1)).toMatchObject({ mode: 'watch', theme: 'light', action: 'Clicking “Send”', cursor: true });
    presence.sync(one, env({ prefs: prefs({ mode: 'watch', cursor: false }) }));
    await flush();
    expect(drawn(1).at(-1)).toMatchObject({ cursor: false });
    vi_ = true;
    presence.sync(one, env({ prefs: prefs({ mode: 'watch' }) }));
    await flush();
    expect(drawn(1).at(-1)).toMatchObject({ title: 'Dewee · AI đang điều khiển tab này', status: 'Đang hoạt động', action: 'Đang bấm “Send”', pause: 'Tạm dừng', stop: 'Dừng' });
  });

  it('keeps a finished action for a moment, so back-to-back steps send one view each', async () => {
    vi.useFakeTimers();
    try {
      const { api, drawn } = fakeApi();
      const presence = new TabPresence(api, () => false);
      const idle = tabs([[1, tab('A')]]);
      const step = (name: string) => tabs([[1, tab('A', false, { action: { name } })]]);
      presence.sync(step('click'), env());
      presence.sync(idle, env());
      presence.sync(step('snapshot'), env());
      await vi.advanceTimersByTimeAsync(ACTION_LINGER_MS * 2);
      expect(drawn(1).map((view) => view?.action)).toEqual(['Clicking', 'Reading the page']);
      presence.sync(idle, env());
      await vi.advanceTimersByTimeAsync(ACTION_LINGER_MS - 1);
      expect(drawn(1)).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(2);
      expect(drawn(1).at(-1)).not.toHaveProperty('action');
    } finally {
      vi.useRealTimers();
    }
  });

  it('draws only while the tab shows a site of its grant, and takes the indicator away anywhere else', async () => {
    const urls: Record<number, string | undefined> = { 1: 'https://elsewhere.example/', 2: 'chrome://settings/', 3: undefined };
    const { api, drawn } = fakeApi(urls);
    const presence = new TabPresence(api, () => false);
    presence.sync(tabs([[1, tab('A')], [2, tab('A')], [3, tab('A')]]), env());
    await flush();
    for (const id of [1, 2, 3]) expect(drawn(id)).toEqual([null]);
    // Back on the granted site, the next load draws it.
    urls[1] = `${SITE}/cart`;
    presence.onPageLoaded(1);
    await flush();
    expect(drawn(1).at(-1)).toMatchObject({ state: 'active' });
  });

  it('says "Stopped" for a moment when the person stops control, and nothing when a grant just ends', async () => {
    const { api, calls } = fakeApi();
    const presence = new TabPresence(api, () => false);
    presence.sync(tabs([[1, tab('A')], [2, tab('A')]]), env());
    await flush();
    presence.sync(tabs([[2, tab('A')]]), env());
    presence.sync(new Map(), env({ control: 'stopped' }));
    await flush();
    expect(calls).toContain('draw 1 off');
    expect(calls).toContain('draw 2 bye Dewee · Stopped. The AI no longer controls this tab');
  });

  it('tries again after a draw Chrome refused', async () => {
    const { api, drawn } = fakeApi();
    vi.mocked(api.overlay).mockRejectedValueOnce(new Error('Cannot access contents of the page'));
    const presence = new TabPresence(api, () => false);
    presence.sync(tabs([[1, tab('A')]]), env());
    await flush();
    expect(drawn(1)).toHaveLength(0);
    presence.sync(tabs([[1, tab('A')]]), env());
    await flush();
    expect(drawn(1)).toHaveLength(1);
  });

  it('points and hides only in tabs an agent controls, in the order asked', async () => {
    const { api, calls } = fakeApi();
    const presence = new TabPresence(api, () => false);
    presence.sync(tabs([[1, tab('A')]]), env());
    presence.point(1, { x: 1, y: 2, width: 3, height: 4 }, 600);
    presence.point(9, { x: 1, y: 2, width: 3, height: 4 }, 600);
    await presence.conceal(1, true);
    await presence.conceal(9, true);
    await presence.conceal(1, false);
    expect(calls.filter((c) => !c.startsWith('group') && !c.startsWith('style'))).toEqual(['draw 1 A | Dewee · AI is controlling this tab', 'point 1', 'conceal 1', 'conceal 1']);
  });
});
