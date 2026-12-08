/**
 * The panel conveniences of a connected browser: one more hour for a grant, bringing an agent's
 * tab to the front, the hand-off of a step only the person can do, and several agents at once.
 */
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { writeCredential } from '@/auth/credential-store';
import type { DriverRequest, DriverResponse } from '@/browser/adapters/page-driver';
import type { BrowserApi, TabInfo } from '@/browser/chrome-api';
import { fenceRules, type FenceRule } from '@/browser/navigation-fence';
import { panelStateSchema } from '@/browser/panel-state';
import { GRANT_TTL } from '@/browser/protocol';
import { BrowserSession, deviceKey, grantsKey } from '@/browser/session';
import { defaultSettings, saveSettings, type Profile, type Settings } from '@/shared/settings';
import { AGENT_ID, DEVICE_ID, grant, GRANT_ID, NOW, ORIGIN, payload } from './fixtures';
import { FakeSocket, flush } from './fake-socket';

const gw: Profile = { id: 'p_gw', name: 'Gateway', kind: 'gateway', origin: 'https://gw.example.test', remember: false };
const NEW_GRANT_ID = '66666666-6666-4666-8666-666666666666';

function settings(): Settings {
  const base = defaultSettings();
  return { ...base, profiles: [gw], activeProfileId: gw.id, prefs: { ...base.prefs, connectedBrowser: true } };
}

type Page = (request: DriverRequest) => DriverResponse | undefined | Promise<DriverResponse | undefined>;

function setup(options: { expiresInSeconds?: number } = {}) {
  const liveGrant = grant({ expires_at: new Date(NOW + (options.expiresInSeconds ?? 3600) * 1000).toISOString() });
  const tabs = new Map<number, TabInfo>();
  let next = 40;
  let page: Page = () => undefined;
  let permitted = true;
  const api: BrowserApi = {
    createTab: async () => {
      const id = next++;
      tabs.set(id, { url: 'about:blank', title: 'Shop', status: 'complete', active: false });
      return id;
    },
    updateTab: async (tabId, url) => {
      const tab = tabs.get(tabId);
      if (tab) tab.url = url;
    },
    removeTab: async (tabId) => {
      tabs.delete(tabId);
    },
    getTab: async (tabId) => tabs.get(tabId) ?? null,
    run: async (_tabId, request) => {
      const custom = await page(request);
      if (custom) return custom;
      if (request.op === 'snapshot') return { ok: true, op: 'snapshot', text: '[e1] textbox "Password"', url: `${ORIGIN}/`, title: 'Shop' };
      return { ok: true, op: request.op } as DriverResponse;
    },
    history: async () => false,
    hasHostPermission: async () => permitted,
  };
  const focused: number[] = [];
  const sockets: FakeSocket[] = [];
  const session = new BrowserSession({
    api,
    action: null,
    cdp: null,
    token: async () => 'key',
    random: () => 0.5,
    now: () => NOW,
    focusTab: async (tabId) => void focused.push(tabId),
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
    socket().reply(socket().last('browser.device.attach'), { device_id: DEVICE_ID, grants: [liveGrant] });
    await flush();
  };
  const results = () => socket().sent.filter((frame) => frame.method === 'browser.command.result');
  /** Sends a command and confirms its ack; the result is awaited separately. */
  const start = async (action: Parameters<typeof payload>[0], params: Record<string, unknown>, overrides: Record<string, unknown> = {}) => {
    const frame = payload(action, params, overrides);
    socket().event('browser.command', frame);
    const ack = await vi.waitFor(() => {
      const found = socket().sent.find((f) => f.method === 'browser.command.ack' && f.params.command_id === frame.command_id);
      if (!found) throw new Error('no ack yet');
      return found;
    });
    socket().reply(ack);
    return frame.command_id as string;
  };
  const resultOf = (commandId: string) =>
    vi.waitFor(
      () => {
        const found = results().find((frame) => frame.params.command_id === commandId);
        if (!found) throw new Error('no result yet');
        return found.params as { ok: boolean; result?: Record<string, unknown>; error?: { code: string } };
      },
      { timeout: 3000 },
    );
  const command = async (action: Parameters<typeof payload>[0], params: Record<string, unknown>, overrides: Record<string, unknown> = {}) => resultOf(await start(action, params, overrides));
  return {
    session,
    socket,
    ready,
    start,
    resultOf,
    command,
    focused,
    setPage: (handler: Page) => (page = handler),
    setPermitted: (value: boolean) => (permitted = value),
  };
}

const sensitive: Page = (request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'textbox', name: 'Password', sensitive: true, editable: true } : undefined);

beforeEach(async () => {
  fakeBrowser.runtime.getManifest = (() => ({ manifest_version: 3, name: 'Dewee', version: '0.1.0' })) as typeof fakeBrowser.runtime.getManifest;
  await writeCredential(gw.id, { kind: 'api_key', apiKey: 'k1' }, false);
  await fakeBrowser.storage.local.set({ [deviceKey(gw.id)]: { device_id: DEVICE_ID, name: 'Chrome' }, [grantsKey(gw.id)]: [GRANT_ID] });
  await saveSettings(settings());
});

describe('extending a grant', () => {
  it('replaces it with the same agents, sites and capabilities for the time left plus an hour', async () => {
    const t = setup({ expiresInSeconds: 600 });
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });

    const extended = t.session.handleRequest({ type: 'browser.grant.extend', grantId: GRANT_ID });
    await flush();
    const create = t.socket().last('browser.grant.create');
    expect(create.params).toEqual({ device_id: DEVICE_ID, agent_ids: [AGENT_ID], origins: [ORIGIN], capabilities: ['browser.read', 'browser.control'], ttl_seconds: 600 + 3600 });
    t.socket().reply(create, { grant: grant({ grant_id: NEW_GRANT_ID, expires_at: new Date(NOW + 4200 * 1000).toISOString() }) });
    await flush();
    const revoke = t.socket().last('browser.grant.revoke');
    expect(revoke.params).toEqual({ grant_id: GRANT_ID });
    t.socket().reply(revoke);
    await expect(extended).resolves.toEqual({ ok: true });

    const state = t.session.state();
    expect(state.grants.map((g) => g.grant_id)).toEqual([NEW_GRANT_ID]);
    // The agent's open tab continues under the new grant instead of being closed with the old one.
    expect(state.tabs).toMatchObject([{ handle: 't1', tabId: 40, expiresAt: new Date(NOW + 4200 * 1000).toISOString() }]);
    expect((await fakeBrowser.storage.local.get(grantsKey(gw.id)))[grantsKey(gw.id)]).toEqual([NEW_GRANT_ID]);
    expect(await t.command('snapshot', { tab: 't1' }, { grant_id: NEW_GRANT_ID })).toMatchObject({ ok: true });
  });

  it('never asks for more than the longest a grant may last', async () => {
    const t = setup({ expiresInSeconds: GRANT_TTL.max - 60 });
    await t.ready();
    void t.session.handleRequest({ type: 'browser.grant.extend', grantId: GRANT_ID });
    await flush();
    expect(t.socket().last('browser.grant.create').params.ttl_seconds).toBe(GRANT_TTL.max);
  });

  it('keeps the old grant when the Gateway refuses the new one', async () => {
    const t = setup();
    await t.ready();
    const extended = t.session.handleRequest({ type: 'browser.grant.extend', grantId: GRANT_ID });
    await flush();
    t.socket().refuse(t.socket().last('browser.grant.create'), 'PERMISSION_DENIED');
    await expect(extended).resolves.toMatchObject({ ok: false });
    expect(t.session.state().grants.map((g) => g.grant_id)).toEqual([GRANT_ID]);
    expect(t.socket().methods()).not.toContain('browser.grant.revoke');
  });

  it('refuses and withdraws a replacement that is wider than the grant it extends', async () => {
    const t = setup();
    await t.ready();
    const extended = t.session.handleRequest({ type: 'browser.grant.extend', grantId: GRANT_ID });
    await flush();
    t.socket().reply(t.socket().last('browser.grant.create'), { grant: grant({ grant_id: NEW_GRANT_ID, origins: [ORIGIN, 'https://bank.example.test'] }) });
    await expect(extended).resolves.toEqual({ ok: false, code: 'invalid_response' });
    expect(t.session.state().grants.map((g) => g.grant_id)).toEqual([GRANT_ID]);
    expect(t.socket().last('browser.grant.revoke').params).toEqual({ grant_id: NEW_GRANT_ID });
  });

  it('refuses an unknown grant, an expired one, and a site Chrome no longer has access to', async () => {
    const t = setup();
    await t.ready();
    await expect(t.session.handleRequest({ type: 'browser.grant.extend', grantId: NEW_GRANT_ID })).resolves.toEqual({ ok: false, code: 'not_found' });
    t.setPermitted(false);
    await expect(t.session.handleRequest({ type: 'browser.grant.extend', grantId: GRANT_ID })).resolves.toEqual({ ok: false, code: 'origin_permission_missing' });
    expect(t.socket().methods()).not.toContain('browser.grant.create');

    const expired = setup({ expiresInSeconds: -1 });
    await expired.ready();
    const response = await expired.session.handleRequest({ type: 'browser.grant.extend', grantId: GRANT_ID });
    expect(response.ok).toBe(false);
    expect(expired.socket().methods()).not.toContain('browser.grant.create');
  });
});

describe('bringing an agent tab to the front', () => {
  it('focuses a tab an agent controls and refuses every other tab', async () => {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });
    await expect(t.session.handleRequest({ type: 'browser.tab.focus', tabId: 40 })).resolves.toEqual({ ok: true });
    // The person's own tab: the panel cannot use this request to reach it.
    await expect(t.session.handleRequest({ type: 'browser.tab.focus', tabId: 7 })).resolves.toEqual({ ok: false, code: 'not_found' });
    expect(t.focused).toEqual([40]);
  });

  it('refuses once the agent no longer has the tab', async () => {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });
    t.socket().event('browser.grant.revoked', { grant_id: GRANT_ID });
    await flush();
    await expect(t.session.handleRequest({ type: 'browser.tab.focus', tabId: 40 })).resolves.toEqual({ ok: false, code: 'not_found' });
    expect(t.focused).toEqual([]);
  });
});

describe('handing a step to the person', () => {
  async function refusedPassword() {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });
    const snapshot = await t.command('snapshot', { tab: 't1' });
    const generation = snapshot.result?.generation as number;
    t.setPage(sensitive);
    const typed = await t.command('type', { tab: 't1', ref: 'e1', generation, text: 'hunter2-not-a-real-secret' });
    expect(typed).toMatchObject({ ok: false, error: { code: 'sensitive_field' } });
    return { t, generation };
  }

  it('shows a hand-off for the tab when the agent reached a password field, without the typed text', async () => {
    const { t } = await refusedPassword();
    const state = t.session.state();
    expect(state.handoffs).toEqual([{ id: expect.any(String), tabId: 40, agentName: 'Researcher', domain: 'shop.example.test', reason: 'sensitive_field' }]);
    expect(() => panelStateSchema.parse(state)).not.toThrow();
    expect(JSON.stringify(state)).not.toContain('hunter2');
  });

  it('ends when the person says they are done, and hands control back after a takeover pause', async () => {
    const { t } = await refusedPassword();
    const id = t.session.state().handoffs[0]!.id;
    // Typing the password in the agent's tab paused control.
    t.session.onUserInput(40);
    await flush();
    expect(t.session.state()).toMatchObject({ control: 'paused', pauseReason: 'takeover' });

    const done = t.session.handleRequest({ type: 'browser.handoff.done', id });
    await flush();
    const resumed = t.socket().last('browser.control.state');
    expect(resumed.params).toEqual({ device_id: DEVICE_ID, state: 'active' });
    t.socket().reply(resumed);
    await expect(done).resolves.toEqual({ ok: true });
    expect(t.session.state().handoffs).toEqual([]);
    expect(t.session.state().control).toBe('active');
    await expect(t.session.handleRequest({ type: 'browser.handoff.done', id })).resolves.toEqual({ ok: false, code: 'not_found' });
  });

  it('does not resume a pause the person chose themselves', async () => {
    const { t } = await refusedPassword();
    void t.session.handleRequest({ type: 'browser.control', state: 'paused' });
    await flush();
    await t.session.handleRequest({ type: 'browser.handoff.done', id: t.session.state().handoffs[0]!.id });
    expect(t.session.state().control).toBe('paused');
  });

  it('ends by itself once the agent acts in the tab again', async () => {
    const { t, generation } = await refusedPassword();
    t.setPage((request) => (request.op === 'describe' ? { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false } : undefined));
    // Reading the page is not acting: the step is still the person's.
    await t.command('snapshot', { tab: 't1' });
    expect(t.session.state().handoffs).toHaveLength(1);
    const clicked = await t.command('click', { tab: 't1', ref: 'e1', generation });
    expect(clicked.ok).toBe(true);
    expect(t.session.state().handoffs).toEqual([]);
  });

  it('ends when the agent no longer has the tab', async () => {
    const { t } = await refusedPassword();
    t.socket().event('browser.grant.revoked', { grant_id: GRANT_ID });
    await flush();
    expect(t.session.state().handoffs).toEqual([]);
  });
});

describe('several agents at once', () => {
  it('lists every running command with its own tab, oldest first', async () => {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/a` });
    await t.command('open', { url: `${ORIGIN}/b` });

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    t.setPage(async (request) => {
      if (request.op === 'snapshot') await gate;
      return undefined;
    });
    const first = await t.start('snapshot', { tab: 't1' }, { agent_name: 'Researcher', channel: 'telegram' });
    const second = await t.start('snapshot', { tab: 't2' }, { agent_name: 'Shopper', channel: '' });
    await vi.waitFor(() => expect(t.session.state().activities).toHaveLength(2));

    const state = t.session.state();
    expect(state.activities.map(({ agentName, action, tabId, domain }) => ({ agentName, action, tabId, domain }))).toEqual([
      { agentName: 'Researcher', action: 'snapshot', tabId: 40, domain: 'shop.example.test' },
      { agentName: 'Shopper', action: 'snapshot', tabId: 41, domain: 'shop.example.test' },
    ]);
    expect(state.activities[0]).toMatchObject({ origins: [ORIGIN], expiresAt: grant().expires_at });
    expect(() => panelStateSchema.parse(state)).not.toThrow();

    release();
    await t.resultOf(first);
    await t.resultOf(second);
    expect(t.session.state().activities).toEqual([]);
  });
});

describe('navigation fence', () => {
  /** The tabs Chrome blocks off-grant documents in, and the origins it lets them load. */
  const fenced = async () => {
    const rules = (await fakeBrowser.declarativeNetRequest.getSessionRules()) as unknown as FenceRule[];
    return { tabs: rules.find((rule) => rule.action.type === 'block')?.condition.tabIds ?? [], allowed: rules.filter((rule) => rule.action.type === 'allow').map((rule) => rule.condition.urlFilter) };
  };

  it('keeps a tab the agent opened inside its grant until the agent lets go of it', async () => {
    const t = setup();
    await t.ready();
    expect(await fenced()).toEqual({ tabs: [], allowed: [] });

    await expect(t.command('open', { url: `${ORIGIN}/` })).resolves.toMatchObject({ ok: true });
    expect(await fenced()).toEqual({ tabs: [40], allowed: [`|${ORIGIN}/`] });

    // Still fenced between commands: a page timer or a late redirect cannot leave the grant either.
    await expect(t.command('snapshot', { tab: 't1' })).resolves.toMatchObject({ ok: true });
    expect(await fenced()).toEqual({ tabs: [40], allowed: [`|${ORIGIN}/`] });

    t.session.onTabRemoved(40);
    await flush();
    expect(await fenced()).toEqual({ tabs: [], allowed: [] });
  });

  it('lifts the fence while the person has control, and puts it back on Resume', async () => {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });

    void t.session.handleRequest({ type: 'browser.control', state: 'paused' });
    await flush();
    expect(await fenced()).toEqual({ tabs: [], allowed: [] });

    void t.session.handleRequest({ type: 'browser.control', state: 'active' });
    await flush();
    expect(await fenced()).toEqual({ tabs: [40], allowed: [`|${ORIGIN}/`] });

    void t.session.handleRequest({ type: 'browser.control', state: 'stopped' });
    await flush();
    expect(await fenced()).toEqual({ tabs: [], allowed: [] });
  });

  it('lets the tab go when its grant is revoked', async () => {
    const t = setup();
    await t.ready();
    await t.command('open', { url: `${ORIGIN}/` });
    t.socket().event('browser.grant.revoked', { grant_id: GRANT_ID });
    await flush();
    expect(await fenced()).toEqual({ tabs: [], allowed: [] });
  });

  it('removes rules a worker that restarted left on tabs it no longer holds', async () => {
    await fakeBrowser.declarativeNetRequest.updateSessionRules({ addRules: fenceRules(new Map([[77, ['https://old.example.test']]])) as never });
    const t = setup();
    await t.ready();
    expect(await fenced()).toEqual({ tabs: [], allowed: [] });
  });

  it('refuses to open a tab when Chrome will not take the rules', async () => {
    const t = setup();
    await t.ready();
    fakeBrowser.declarativeNetRequest.updateSessionRules = (() => Promise.reject(new Error('refused'))) as never;
    await expect(t.command('open', { url: `${ORIGIN}/` })).resolves.toMatchObject({ ok: false, error: { code: 'internal' } });
    expect(t.session.state().tabs).toEqual([]);
  });
});
