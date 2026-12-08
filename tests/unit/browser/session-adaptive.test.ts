/**
 * Negotiating the relay extensions (structured observation, micro-batch) at attach: off by
 * default and then invisible on the wire, offered one field each when turned on, dropped one by
 * one for a server that does not know them (and with relay contract 2, which they build on), and
 * refused before their ack whenever they are not in force.
 */
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { writeCredential } from '@/auth/credential-store';
import type { DriverRequest, DriverResponse } from '@/browser/adapters/page-driver';
import type { BrowserApi } from '@/browser/chrome-api';
import { BrowserSession, deviceKey, grantsKey } from '@/browser/session';
import { defaultSettings, saveSettings, type Profile, type Settings } from '@/shared/settings';
import { DEVICE_ID, grant, GRANT_ID, NOW, ORIGIN, payload } from './fixtures';
import { FakeSocket, flush, type Frame } from './fake-socket';

const gw: Profile = { id: 'p_gw', name: 'Gateway', kind: 'gateway', origin: 'https://gw.example.test', remember: false };
const unknownField = (field: string) => `params must be an object with only the documented fields: json: unknown field "${field}"`;
/** What a Standard build offers at attach today, without the extensions. */
const V1_ATTACH = { device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1, webmcp_contract: 1, relay_contract: 2, recipe_contract: 1 };
const WITH_EXTENSIONS = { ...V1_ATTACH, observation_contract: 2, batch_contract: 1 };

function settings(adaptiveBrowser: boolean): Settings {
  const base = defaultSettings();
  return { ...base, profiles: [gw], activeProfileId: gw.id, prefs: { ...base.prefs, connectedBrowser: true, adaptiveBrowser } };
}

const api: BrowserApi = {
  history: async () => false,
  createTab: async () => 1,
  updateTab: async () => undefined,
  removeTab: async () => undefined,
  getTab: async () => null,
  run: async () => ({ ok: false, code: 'internal' }),
  hasHostPermission: async () => true,
};

function setup() {
  const sockets: FakeSocket[] = [];
  const session = new BrowserSession({
    api,
    action: null,
    cdp: null,
    token: async (profileId: string) => `key-for-${profileId}`,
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
    if (!current) throw new Error('no socket was created');
    return current;
  };
  const connect = async () => {
    socket().open();
    await flush();
    socket().reply(socket().last('connect'));
    await flush();
  };
  const attaches = (): Frame[] => socket().sent.filter((frame) => frame.method === 'browser.device.attach');
  const attached = async () => {
    socket().reply(socket().last('browser.device.attach'), { device_id: DEVICE_ID, grants: [grant()] });
    await flush();
  };
  /** Sends a command and returns the result the session reports for it. */
  const command = async (raw: Record<string, unknown>) => {
    socket().event('browser.command', raw);
    await flush();
    const results = socket().sent.filter((frame) => frame.method === 'browser.command.result' && frame.params.command_id === raw.command_id);
    return results.at(-1)?.params;
  };
  return { session, sockets, socket, connect, attaches, attached, command };
}

const observe = () => payload('observe', { tab: 't1' });
const batch = () => payload('batch', { tab: 't1', steps: [{ id: 'a', action: 'wait', params: { tab: 't1', ms: 1 } }] });

beforeEach(async () => {
  fakeBrowser.runtime.getManifest = (() => ({ manifest_version: 3, name: 'Dewee', version: '0.1.0' })) as typeof fakeBrowser.runtime.getManifest;
  await writeCredential(gw.id, { kind: 'api_key', apiKey: 'k1' }, false);
  await fakeBrowser.storage.local.set({ [deviceKey(gw.id)]: { device_id: DEVICE_ID, name: 'Chrome on Windows' }, [grantsKey(gw.id)]: [GRANT_ID] });
});

describe('relay extensions: turned off (the default)', () => {
  it('is off unless the person turns it on', () => {
    expect(defaultSettings().prefs.adaptiveBrowser).toBe(false);
  });

  it('attaches exactly as before and refuses observe and batch without running or acknowledging them', async () => {
    await saveSettings(settings(false));
    const t = setup();
    await t.session.sync();
    await t.connect();
    expect(t.attaches().map((frame) => frame.params)).toEqual([V1_ATTACH]);
    await t.attached();

    for (const raw of [observe(), batch()]) {
      expect(await t.command(raw)).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    }
    expect(t.socket().methods()).not.toContain('browser.command.ack');
  });
});

describe('relay extensions: turned on', () => {
  async function started() {
    await saveSettings(settings(true));
    const t = setup();
    await t.session.sync();
    await t.connect();
    return t;
  }

  it('offers each extension with its own field, after every older one', async () => {
    const t = await started();
    expect(t.attaches()).toHaveLength(1);
    expect(t.attaches()[0]?.params).toEqual(WITH_EXTENSIONS);
    expect(Object.keys(t.attaches()[0]?.params ?? {})).toEqual(['device_id', 'capabilities', 'shared_tab_contract', 'webmcp_contract', 'relay_contract', 'recipe_contract', 'observation_contract', 'batch_contract']);
  });

  it('accepts observe and batch once the server took the attach', async () => {
    const t = await started();
    await t.attached();
    // Past the capability gate: the command is acknowledged and then judged like any other (no tab t1 here).
    const result = await t.command(observe());
    expect(t.socket().methods()).toContain('browser.command.ack');
    expect(result).toBeUndefined();
    t.socket().reply(t.socket().last('browser.command.ack'));
    await flush();
    expect(t.socket().last('browser.command.result').params).toMatchObject({ ok: false, error: { code: 'tab_not_owned' } });
  });

  it('drops the one extension a server refuses and keeps the other', async () => {
    const t = await started();
    t.socket().refuse(t.attaches()[0]!, 'INVALID_REQUEST', unknownField('observation_contract'));
    await flush();
    expect(t.attaches()).toHaveLength(2);
    expect(t.attaches()[1]?.params).toEqual({ ...V1_ATTACH, batch_contract: 1 });
    await t.attached();
    expect(t.session.state().connection).toBe('connected');

    expect(await t.command(observe())).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    await t.command(batch());
    expect(t.socket().methods()).toContain('browser.command.ack');
  });

  it("falls back to today's attach for a Gateway that knows neither, and then refuses both actions", async () => {
    const t = await started();
    t.socket().refuse(t.attaches()[0]!, 'INVALID_REQUEST', unknownField('observation_contract'));
    await flush();
    t.socket().refuse(t.attaches()[1]!, 'INVALID_REQUEST', unknownField('batch_contract'));
    await flush();
    expect(t.attaches().map((frame) => frame.params)).toEqual([WITH_EXTENSIONS, { ...V1_ATTACH, batch_contract: 1 }, V1_ATTACH]);
    await t.attached();
    expect(t.session.state()).toMatchObject({ mode: 'ready', connection: 'connected' });

    for (const raw of [observe(), batch()]) expect(await t.command(raw)).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    expect(t.socket().methods()).not.toContain('browser.command.ack');
  });

  it('drops both with relay contract 2, which they build on, then follows the older fallbacks as before', async () => {
    const t = await started();
    t.socket().refuse(t.attaches()[0]!, 'INVALID_REQUEST', unknownField('relay_contract'));
    await flush();
    const contract1 = { device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1, webmcp_contract: 1 };
    expect(t.attaches()[1]?.params).toEqual(contract1);
    // A Gateway from before the WebMCP contract names that field next.
    t.socket().refuse(t.attaches()[1]!, 'INVALID_REQUEST', unknownField('webmcp_contract'));
    await flush();
    expect(t.attaches()[2]?.params).toEqual({ device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1 });
    await t.attached();
    expect(t.session.state().connection).toBe('connected');
    for (const raw of [observe(), batch()]) expect(await t.command(raw)).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });

  it('keeps an extension the Gateway answers with another version out of force', async () => {
    const t = await started();
    t.socket().reply(t.socket().last('browser.device.attach'), { device_id: DEVICE_ID, grants: [grant()], observation_contract: 3, batch_contract: 1 });
    await flush();
    expect(await t.command(observe())).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    await t.command(batch());
    expect(t.socket().methods()).toContain('browser.command.ack');
  });

  it('keeps both out of force when the Gateway accepts them but settles on relay contract 1', async () => {
    const t = await started();
    t.socket().reply(t.socket().last('browser.device.attach'), { device_id: DEVICE_ID, grants: [grant()], relay_contract: 1, observation_contract: 2, batch_contract: 1 });
    await flush();
    for (const raw of [observe(), batch()]) expect(await t.command(raw)).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    expect(t.socket().methods()).not.toContain('browser.command.ack');
  });

  it('does not retry a refusal that is not about the request', async () => {
    const t = await started();
    t.socket().refuse(t.attaches()[0]!, 'FAILED_PRECONDITION', 'connected browsing is not enabled');
    await flush();
    expect(t.attaches()).toHaveLength(1);
  });

  it('negotiates again on every connection: what one socket agreed says nothing about the next', async () => {
    vi.useFakeTimers();
    try {
      const t = await started();
      await t.attached();
      t.socket().drop();
      await vi.advanceTimersByTimeAsync(60_000);
      await t.connect();
      expect(t.sockets).toHaveLength(2);
      expect(t.attaches()[0]?.params).toEqual(WITH_EXTENSIONS);
      // Until this socket's attach is answered nothing is in force.
      t.socket().refuse(t.attaches()[0]!, 'INVALID_REQUEST', unknownField('observation_contract'));
      await flush();
      t.socket().refuse(t.attaches()[1]!, 'INVALID_REQUEST', unknownField('batch_contract'));
      await flush();
      await t.attached();
      expect(await t.command(batch())).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('turning it off is a kill switch: both actions are refused at once, and the browser attaches again without them', async () => {
    const t = await started();
    await t.attached();
    await saveSettings(settings(false));
    await t.session.sync();
    await flush();
    await t.connect();
    expect(t.sockets).toHaveLength(2);
    expect(t.attaches().map((frame) => frame.params)).toEqual([V1_ATTACH]);
    await t.attached();
    for (const raw of [observe(), batch()]) expect(await t.command(raw)).toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
  });

  it('turning it on connects again to offer them', async () => {
    await saveSettings(settings(false));
    const t = setup();
    await t.session.sync();
    await t.connect();
    await t.attached();
    await saveSettings(settings(true));
    await t.session.sync();
    await flush();
    await t.connect();
    expect(t.sockets).toHaveLength(2);
    expect(t.attaches()[0]?.params).toEqual(WITH_EXTENSIONS);
  });
});

describe('a batch that is running when the connection or the switch changes', () => {
  /** What the page was asked to do, in order. */
  let ops: string[] = [];
  const page: Pick<BrowserApi, 'getTab' | 'run'> = {
    getTab: async () => ({ url: `${ORIGIN}/cart`, title: 'Cart', status: 'complete', active: false }),
    run: async (_tabId: number, request: DriverRequest): Promise<DriverResponse> => {
      ops.push(request.op);
      // The text the batch waits for never appears, so its first step stays busy.
      if (request.op === 'waitFor') return { ok: true, op: 'waitFor', met: false };
      if (request.op === 'describe' || request.op === 'clickOrDescribe') return { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false };
      return { ok: true, op: request.op } as DriverResponse;
    },
  };
  const original = { getTab: api.getTab, run: api.run };

  beforeEach(() => {
    ops = [];
    Object.assign(api, page);
  });
  afterEach(() => {
    Object.assign(api, original);
  });

  /** An attached session with an agent tab `t1` and a batch waiting in its first step, a click queued behind it. */
  async function waitingBatch() {
    await saveSettings(settings(true));
    const t = setup();
    await t.session.sync();
    await t.connect();
    await t.attached();
    const open = payload('open', { url: `${ORIGIN}/cart` });
    t.socket().event('browser.command', open);
    await flush();
    t.socket().reply(t.socket().last('browser.command.ack'));
    await vi.waitFor(() => expect(t.socket().last('browser.command.result').params).toMatchObject({ command_id: open.command_id, ok: true, result: { tab: 't1' } }), { timeout: 5_000 });

    const steps = [
      { id: 'wait', action: 'wait', params: { tab: 't1', text: 'Order placed' } },
      { id: 'go', action: 'click', params: { tab: 't1', ref: 'e1', generation: 1 } },
    ];
    const raw = payload('batch', { tab: 't1', steps });
    t.socket().event('browser.command', raw);
    await flush();
    t.socket().reply(t.socket().last('browser.command.ack'));
    await vi.waitFor(() => expect(ops).toContain('waitFor'), { timeout: 5_000 });
    return { t, raw };
  }

  const pressed = () => ops.filter((op) => op === 'click' || op === 'clickOrDescribe' || op === 'type' || op === 'press');

  it('turning the switch off stops it before its next step, and it is never run again', async () => {
    const { t, raw } = await waitingBatch();
    const first = t.socket();
    await saveSettings(settings(false));
    await t.session.sync();
    await flush();
    expect(first.closed).toBe(true);
    await t.connect();
    await t.attached();
    expect(t.sockets).toHaveLength(2);
    expect(t.attaches().map((frame) => frame.params)).toEqual([V1_ATTACH]);

    // The same command again (a Gateway retry) is neither acknowledged nor run.
    t.socket().event('browser.command', raw);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(t.socket().methods()).not.toContain('browser.command.ack');
    expect(pressed()).toEqual([]);
  });

  it('a dropped connection stops it, and the reconnect neither resumes nor replays it', async () => {
    const { t, raw } = await waitingBatch();
    t.socket().drop();
    await vi.waitFor(() => expect(t.sockets).toHaveLength(2), { timeout: 10_000 });
    await t.connect();
    await t.attached();
    const asked = ops.length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    // Nothing of the batch goes on after the reconnect: no more page calls, no click, no result on the new socket.
    expect(ops).toHaveLength(asked);
    expect(pressed()).toEqual([]);
    expect(t.socket().methods()).not.toContain('browser.command.result');

    t.socket().event('browser.command', raw);
    await flush();
    expect(t.socket().methods()).not.toContain('browser.command.ack');
    expect(pressed()).toEqual([]);
  }, 20_000);
});
