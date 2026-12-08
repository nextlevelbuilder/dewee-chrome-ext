/**
 * The in-page indicator as the session drives it: what it shows for Active, Paused, a takeover and
 * Stop, its Pause and Stop, and that none of it changes what an agent may do.
 */
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { writeCredential } from '@/auth/credential-store';
import type { DriverRequest, DriverResponse } from '@/browser/adapters/page-driver';
import type { BrowserApi, TabInfo } from '@/browser/chrome-api';
import type { OverlayRequest, OverlayView } from '@/browser/indicator/overlay-view';
import { BrowserSession, deviceKey, grantsKey } from '@/browser/session';
import type { PresenceApi } from '@/browser/tab-presence';
import { defaultSettings, saveSettings, type Profile, type Settings } from '@/shared/settings';
import { DEVICE_ID, grant, GRANT_ID, NOW, ORIGIN, payload } from './fixtures';
import { FakeSocket, flush } from './fake-socket';

const gw: Profile = { id: 'p_gw', name: 'Gateway', kind: 'gateway', origin: 'https://gw.example.test', remember: false };

function settings(prefs: Partial<Settings['prefs']> = {}): Settings {
  const base = defaultSettings();
  return { ...base, profiles: [gw], activeProfileId: gw.id, prefs: { ...base.prefs, connectedBrowser: true, ...prefs } };
}

function setup() {
  const tabs = new Map<number, TabInfo>();
  let next = 40;
  const pageCalls: DriverRequest[] = [];
  const api: BrowserApi = {
    history: async () => false,
    createTab: async () => {
      const id = next++;
      tabs.set(id, { url: 'about:blank', title: 'Shop', status: 'complete', active: false });
      return id;
    },
    updateTab: async (tabId, url) => {
      const tab = tabs.get(tabId);
      if (tab) tab.url = url;
      // A tab is opened blank and navigated: Chrome reports the load, and the indicator is drawn on the new page.
      session.onTabUpdated(tabId, { status: 'complete' });
    },
    removeTab: async (tabId) => void tabs.delete(tabId),
    getTab: async (tabId) => tabs.get(tabId) ?? null,
    run: async (_tabId, request) => {
      pageCalls.push(request);
      if (request.op === 'snapshot') return { ok: true, op: 'snapshot', text: '[e1] button "Next"', url: `${ORIGIN}/`, title: 'Shop' };
      if (request.op === 'describe') return { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false };
      if (request.op === 'clickOrDescribe') return { ok: true, op: 'clickOrDescribe', needApproval: false, role: 'button', name: 'Next', sensitive: false, editable: false };
      if (request.op === 'highlight') return { ok: true, op: 'highlight', box: { x: 10, y: 20, width: 80, height: 24 } };
      return { ok: true, op: request.op } as DriverResponse;
    },
    hasHostPermission: async () => true,
  };
  /** Every request the indicator of a tab got, in order. */
  const overlay: { tabId: number; request: OverlayRequest }[] = [];
  const presence: PresenceApi = {
    windowOf: async () => 1,
    group: async () => 100,
    styleGroup: async () => undefined,
    ungroup: async () => undefined,
    url: async (tabId) => tabs.get(tabId)?.url,
    overlay: async (tabId, request) => void overlay.push({ tabId, request }),
  };
  const sockets: FakeSocket[] = [];
  const session = new BrowserSession({
    api,
    action: null,
    cdp: null,
    presence,
    token: async () => 'key',
    random: () => 0.5,
    now: () => NOW,
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
  });
  const socket = (): FakeSocket => {
    const current = sockets.at(-1);
    if (!current) throw new Error('no socket');
    return current;
  };
  const ready = async () => {
    await session.sync();
    socket().open();
    await flush();
    socket().reply(socket().last('connect'));
    await flush();
    socket().reply(socket().last('browser.device.attach'), { device_id: DEVICE_ID, grants: [grant({ expires_at: new Date(NOW + 3600_000).toISOString() })] });
    await flush();
  };
  const command = async (action: Parameters<typeof payload>[0], params: Record<string, unknown>) => {
    const frame = payload(action, params);
    socket().event('browser.command', frame);
    const ack = await vi.waitFor(() => {
      const found = socket().sent.find((f) => f.method === 'browser.command.ack' && f.params.command_id === frame.command_id);
      if (!found) throw new Error('no ack yet');
      return found;
    });
    socket().reply(ack);
    return vi.waitFor(() => {
      const found = socket().sent.find((f) => f.method === 'browser.command.result' && f.params.command_id === frame.command_id);
      if (!found) throw new Error('no result yet');
      return found.params as { ok: boolean; result?: Record<string, unknown>; error?: { code: string } };
    });
  };
  const syncs = (tabId: number) => overlay.flatMap((call) => (call.tabId === tabId && call.request.op === 'sync' ? [call.request] : []));
  const views = (tabId: number) => syncs(tabId).flatMap((request) => (request.view ? [request.view] : []));
  const shown = (tabId: number): OverlayView | null | undefined => syncs(tabId).at(-1)?.view;
  return { session, socket, ready, command, overlay, pageCalls, syncs, views, shown };
}

beforeEach(async () => {
  fakeBrowser.runtime.getManifest = (() => ({ manifest_version: 3, name: 'Dewee', version: '0.1.0' })) as typeof fakeBrowser.runtime.getManifest;
  await writeCredential(gw.id, { kind: 'api_key', apiKey: 'k1' }, false);
  await fakeBrowser.storage.local.set({ [deviceKey(gw.id)]: { device_id: DEVICE_ID, name: 'Chrome' }, [grantsKey(gw.id)]: [GRANT_ID] });
  await saveSettings(settings());
});

describe('the in-page indicator of a controlled tab', () => {
  it('shows who controls the tab and the running step, in Minimal mode without the target and without extra page calls', async () => {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });
    await flush();
    expect(t.shown(40)).toMatchObject({ state: 'active', mode: 'minimal', agent: 'Researcher', status: 'Active', pause: 'Pause', stop: 'Stop', cursor: false });

    const snapshot = await t.command('snapshot', { tab: 't1' });
    const clicked = await t.command('click', { tab: 't1', ref: 'e1', generation: snapshot.result?.generation });
    expect(clicked.ok).toBe(true);
    await flush();
    const actions = t.views(40).map((view) => view.action);
    expect(actions).toContain('Reading the page');
    expect(actions).toContain('Clicking');
    expect(JSON.stringify(t.views(40))).not.toContain('Next');
    expect(t.pageCalls.map((call) => call.op)).not.toContain('highlight');
    expect(t.overlay.some((call) => call.request.op === 'point')).toBe(false);
  });

  it('names the target, holds the highlight and points at it in Watch mode', async () => {
    await saveSettings(settings({ browserIndicator: 'watch', browserHighlightMs: 400, theme: 'dark' }));
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });
    const snapshot = await t.command('snapshot', { tab: 't1' });
    const clicked = await t.command('click', { tab: 't1', ref: 'e1', generation: snapshot.result?.generation });
    expect(clicked.ok).toBe(true);
    await flush();
    expect(t.shown(40)).toMatchObject({ mode: 'watch', theme: 'dark', cursor: true });
    expect(t.views(40).map((view) => view.action)).toContain('Clicking “Next”');
    expect(t.pageCalls.find((call) => call.op === 'highlight')).toMatchObject({ ms: 800 });
    expect(t.overlay).toContainEqual({ tabId: 40, request: { op: 'point', box: { x: 10, y: 20, width: 80, height: 24 }, ms: 400 } });
  });

  it('pauses from the page like the side panel does, and never resumes or widens anything', async () => {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });
    // A tab no agent controls has no say.
    t.session.onPagePause(999);
    await flush();
    expect(t.session.state().control).toBe('active');

    t.session.onPagePause(40);
    await flush();
    expect(t.socket().last('browser.control.state').params).toEqual({ device_id: DEVICE_ID, state: 'paused' });
    expect(t.session.state()).toMatchObject({ control: 'paused' });
    expect(t.session.state().pauseReason).toBeUndefined();
    expect(t.shown(40)).toMatchObject({ state: 'paused', status: 'Paused', hint: 'Resume in the Dewee side panel', stop: 'Stop' });
    expect(t.shown(40)).not.toHaveProperty('pause');
    // The agent is refused while paused, as with the panel's Pause.
    await expect(t.command('snapshot', { tab: 't1' })).resolves.toMatchObject({ ok: false, error: { code: 'device_paused' } });
    // Pause again changes nothing; in particular it does not resume.
    const sent = t.socket().sent.length;
    t.session.onPagePause(40);
    await flush();
    expect(t.socket().sent).toHaveLength(sent);
    expect(t.session.state().control).toBe('paused');
  });

  it('shows a takeover as such, and Pause from the page does not relabel it', async () => {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });
    t.session.onUserInput(40);
    await flush();
    expect(t.shown(40)).toMatchObject({ state: 'takeover', status: 'You took over' });
    t.session.onPagePause(40);
    await flush();
    expect(t.session.state()).toMatchObject({ control: 'paused', pauseReason: 'takeover' });
  });

  it('says Stopped once and then is gone when the person stops from the page', async () => {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });
    await flush();
    await expect(t.session.controls(40)).resolves.toBe(true);
    t.session.onPageStop(40);
    await flush();
    expect(t.session.state().control).toBe('stopped');
    expect(t.syncs(40).at(-1)).toEqual({ op: 'sync', view: null, farewell: 'Dewee · Stopped. The AI no longer controls this tab' });
    await expect(t.session.controls(40)).resolves.toBe(false);
  });

  it('answers an indicator only for a tab an agent controls under a live grant', async () => {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });
    await expect(t.session.controls(40)).resolves.toBe(true);
    await expect(t.session.controls(41)).resolves.toBe(false);
    t.socket().event('browser.grant.revoked', { grant_id: GRANT_ID });
    await flush();
    await expect(t.session.controls(40)).resolves.toBe(false);
    // The revoke takes the indicator off the page.
    expect(t.shown(40)).toBeNull();
  });
});
