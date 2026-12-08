import { fakeBrowser } from 'wxt/testing/fake-browser';
import { writeCredential } from '@/auth/credential-store';
import type { DriverRequest, DriverResponse } from '@/browser/adapters/page-driver';
import type { BrowserApi, TabInfo } from '@/browser/chrome-api';
import { BrowserSession, deviceKey, grantsKey } from '@/browser/session';
import { defaultSettings, saveSettings, type Profile } from '@/shared/settings';
import { DEVICE_ID, grant, GRANT_ID, NOW, ORIGIN, payload } from './fixtures';
import { FakeSocket, flush } from './fake-socket';

const gw: Profile = { id: 'p_gw', name: 'Gateway', kind: 'gateway', origin: 'https://gw.example.test', remember: false };
const unknownField = (field: string) => `params must be an object with only the documented fields: json: unknown field "${field}"`;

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
    },
    removeTab: async (tabId) => void tabs.delete(tabId),
    getTab: async (tabId) => tabs.get(tabId) ?? null,
    run: async (_tabId, request) => {
      pageCalls.push(request);
      if (request.op === 'probe') return { ok: true, op: 'probe', webmcp: true };
      if (request.op === 'snapshot') return { ok: true, op: 'snapshot', text: request.mode ? '[e1] main' : '[e1] button "Next"', url: `${ORIGIN}/`, title: 'Shop', ...(request.mode ? { mode: 'interactive' as const } : {}) };
      return { ok: true, op: request.op } as DriverResponse;
    },
    hasHostPermission: async (origin) => origin === ORIGIN,
  };
  const sockets: FakeSocket[] = [];
  const session = new BrowserSession({
    api,
    action: null,
    cdp: null,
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
  /** Connects up to the first attach request, which the test answers. */
  const connect = async () => {
    await session.sync();
    socket().open();
    await flush();
    socket().reply(socket().last('connect'));
    await flush();
  };
  const attaches = () => socket().sent.filter((frame) => frame.method === 'browser.device.attach');
  const accept = async (extra: Record<string, unknown> = {}) => {
    socket().reply(socket().last('browser.device.attach'), { device_id: DEVICE_ID, grants: [grant()], ...extra });
    await flush();
  };
  const refuse = async (field: string) => {
    socket().refuse(socket().last('browser.device.attach'), 'INVALID_REQUEST', unknownField(field));
    await flush();
  };
  /** Sends one command, confirms its ack as the Gateway would and waits for the result frame. */
  const command = async (action: Parameters<typeof payload>[0], params: Record<string, unknown>) => {
    const frame = payload(action, params);
    const before = socket().methods().filter((m) => m === 'browser.command.result').length;
    socket().event('browser.command', frame);
    const ack = await vi.waitFor(() => {
      const found = socket().sent.find((f) => f.method === 'browser.command.ack' && f.params.command_id === frame.command_id);
      if (!found) throw new Error('no ack yet');
      return found;
    });
    socket().reply(ack);
    await vi.waitFor(() => expect(socket().methods().filter((m) => m === 'browser.command.result').length).toBe(before + 1), { timeout: 3000 });
    return socket().last('browser.command.result').params as { ok: boolean; result?: Record<string, unknown>; error?: { code: string } };
  };
  return { session, socket, connect, attaches, accept, refuse, command, pageCalls };
}

beforeEach(async () => {
  fakeBrowser.runtime.getManifest = (() => ({ manifest_version: 3, name: 'Dewee', version: '0.1.0' })) as typeof fakeBrowser.runtime.getManifest;
  await writeCredential(gw.id, { kind: 'api_key', apiKey: 'k1' }, false);
  await fakeBrowser.storage.local.set({ [deviceKey(gw.id)]: { device_id: DEVICE_ID, name: 'Chrome' }, [grantsKey(gw.id)]: [GRANT_ID] });
  const base = defaultSettings();
  await saveSettings({ ...base, profiles: [gw], activeProfileId: gw.id, prefs: { ...base.prefs, connectedBrowser: true } });
});

describe('BrowserSession: relay contract negotiation', () => {
  it('offers relay contract 2 after the fields an older Gateway already knows, and the recipe contract after it', async () => {
    const t = setup();
    await t.connect();
    expect(Object.keys(t.attaches()[0]?.params ?? {})).toEqual(['device_id', 'capabilities', 'shared_tab_contract', 'webmcp_contract', 'relay_contract', 'recipe_contract']);
    expect(t.attaches()[0]?.params.relay_contract).toBe(2);
  });

  it('keeps relay contract 2 with a Gateway that knows it but not recipes, and refuses recipe_run there', async () => {
    const t = setup();
    await t.connect();
    await t.refuse('recipe_contract');
    expect(t.attaches()).toHaveLength(2);
    expect(t.attaches()[1]?.params).toEqual({ device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1, webmcp_contract: 1, relay_contract: 2 });
    await t.accept();
    expect(t.session.state().connection).toBe('connected');

    await t.command('open', { url: `${ORIGIN}/` });
    await expect(t.command('snapshot', { tab: 't1', mode: 'interactive' })).resolves.toMatchObject({ ok: true, result: { mode: 'interactive' } });
    const refused = await t.command('recipe_run', { tab: 't1', recipe_id: 'r1', recipe_version: 1, origin: ORIGIN, steps: [{ action: 'wait', ms: 1 }] });
    expect(refused).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    expect(t.pageCalls.map((call) => call.op)).not.toContain('locateControl');
  });

  it('runs a recipe only on a connection that negotiated the recipe contract', async () => {
    const t = setup();
    await t.connect();
    await t.accept({ relay_contract: 2, recipe_contract: 1 });
    await t.command('open', { url: `${ORIGIN}/` });
    const ran = await t.command('recipe_run', { tab: 't1', recipe_id: 'r1', recipe_version: 4, origin: ORIGIN, steps: [{ action: 'wait', ms: 1 }] });
    expect(ran).toMatchObject({ ok: true, result: { recipe_id: 'r1', recipe_version: 4, status: 'completed', completed_count: 1 } });
  });

  it('drops the recipe contract together with relay contract 2 for a Gateway that knows neither', async () => {
    const t = setup();
    await t.connect();
    await t.refuse('relay_contract');
    expect(t.attaches()[1]?.params).toEqual({ device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1, webmcp_contract: 1 });
    await t.accept();
    await t.command('open', { url: `${ORIGIN}/` });
    await expect(t.command('recipe_run', { tab: 't1', recipe_id: 'r1', recipe_version: 1, origin: ORIGIN, steps: [{ action: 'wait', ms: 1 }] })).resolves.toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });

  it('does not take a recipe contract it does not know for its own', async () => {
    const t = setup();
    await t.connect();
    await t.accept({ recipe_contract: 2 });
    await t.command('open', { url: `${ORIGIN}/` });
    await expect(t.command('recipe_run', { tab: 't1', recipe_id: 'r1', recipe_version: 1, origin: ORIGIN, steps: [{ action: 'wait', ms: 1 }] })).resolves.toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });

  it('uses snapshot modes, inline snapshots and the WebMCP hint with a Gateway that accepts the field', async () => {
    const t = setup();
    await t.connect();
    await t.accept();
    expect(t.session.state().connection).toBe('connected');

    const opened = await t.command('open', { url: `${ORIGIN}/`, return_snapshot: 'interactive' });
    expect(opened).toMatchObject({ ok: true, result: { tab: 't1', webmcp_available: true, generation: 1, snapshot_text: '[e1] main', snapshot_mode: 'interactive' } });
    const read = await t.command('snapshot', { tab: 't1', mode: 'interactive' });
    expect(read).toMatchObject({ ok: true, result: { text: '[e1] main', mode: 'interactive' } });
  });

  it('falls back to contract 1 with today’s Gateway, which rejects the unknown field, and keeps working as before', async () => {
    const t = setup();
    await t.connect();
    await t.refuse('relay_contract');
    expect(t.attaches()).toHaveLength(2);
    expect(t.attaches()[1]?.params).toEqual({ device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1, webmcp_contract: 1 });
    await t.accept();
    expect(t.session.state().connection).toBe('connected');

    // v1 commands are answered exactly as before: no probe, no extra fields.
    const opened = await t.command('open', { url: `${ORIGIN}/` });
    expect(opened).toEqual(expect.objectContaining({ ok: true, result: { tab: 't1', url: `${ORIGIN}/`, title: 'Shop' } }));
    const read = await t.command('snapshot', { tab: 't1' });
    expect(read.result).toEqual({ tab: 't1', url: `${ORIGIN}/`, title: 'Shop', generation: 1, text: '[e1] button "Next"' });
    expect(t.pageCalls.map((call) => call.op)).not.toContain('probe');
    expect(t.pageCalls.find((call) => call.op === 'snapshot')).toEqual({ op: 'snapshot', origins: [ORIGIN], generation: 1, maxChars: 20_000 });

    // A v2 parameter that reaches a contract 1 connection is refused, not half-served.
    await expect(t.command('snapshot', { tab: 't1', mode: 'interactive' })).resolves.toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    await expect(t.command('click', { tab: 't1', ref: 'e1', generation: 1, return_snapshot: 'delta' })).resolves.toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });

  it('walks down one field at a time with older self-hosted Gateways', async () => {
    const t = setup();
    await t.connect();
    // A Gateway from before WebMCP names the first field it does not know.
    await t.refuse('webmcp_contract');
    expect(t.attaches()[1]?.params).toEqual({ device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1 });
    await t.refuse('shared_tab_contract');
    expect(t.attaches()[2]?.params).toEqual({ device_id: DEVICE_ID, capabilities: ['standard'] });
    await t.accept();
    expect(t.session.state().connection).toBe('connected');
    await t.command('open', { url: `${ORIGIN}/` });
    await expect(t.command('snapshot', { tab: 't1', mode: 'interactive' })).resolves.toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });

  it('settles on the version the Gateway answers with', async () => {
    const t = setup();
    await t.connect();
    await t.accept({ relay_contract: 1 });
    await t.command('open', { url: `${ORIGIN}/` });
    await expect(t.command('snapshot', { tab: 't1', mode: 'interactive' })).resolves.toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });

  it('never goes above the contract it knows', async () => {
    const t = setup();
    await t.connect();
    await t.accept({ relay_contract: 7 });
    await t.command('open', { url: `${ORIGIN}/` });
    await expect(t.command('snapshot', { tab: 't1', mode: 'interactive' })).resolves.toMatchObject({ ok: true, result: { mode: 'interactive' } });
  });

  it('does not retry twice for the same field, or for any other rejection', async () => {
    const t = setup();
    await t.connect();
    await t.refuse('relay_contract');
    await t.refuse('relay_contract');
    expect(t.attaches()).toHaveLength(2);
    expect(t.socket().closed).toBe(true);
  });

  it('negotiates again after a reconnect', async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      await t.connect();
      await t.accept();
      t.socket().drop();
      vi.advanceTimersByTime(750);
      t.socket().open();
      await flush();
      t.socket().reply(t.socket().last('connect'));
      await flush();
      expect(t.attaches()[0]?.params.relay_contract).toBe(2);
      await t.refuse('relay_contract');
      await t.accept();
      expect(t.session.state().connection).toBe('connected');
    } finally {
      vi.useRealTimers();
    }
    const t2 = setup();
    await t2.connect();
    await t2.refuse('relay_contract');
    await t2.accept();
    await t2.command('open', { url: `${ORIGIN}/` });
    await expect(t2.command('snapshot', { tab: 't1', mode: 'interactive' })).resolves.toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });
});
