/**
 * Dewee Cloud: what the browser keeps is bound to the profile, the signed-in person and the
 * workspace, and the relay ticket is asked for exactly that person and workspace, one request at
 * a time, until an answer that asking again cannot change.
 */
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { DeweeApiError } from '@/api/errors';
import type { RelayTicket } from '@/api/schemas';
import { writeCredential } from '@/auth/credential-store';
import type { BrowserApi } from '@/browser/chrome-api';
import type { CloudRelayApi } from '@/browser/cloud-relay';
import { BrowserSession, cloudPersonScope, cloudScope, controlKey, deviceKey, grantsKey, IDENTITY_UNAVAILABLE, policyKey } from '@/browser/session';
import { defaultSettings, saveSettings, type Profile, type Settings } from '@/shared/settings';
import { DEVICE_ID, GRANT_ID, NOW } from './fixtures';
import { FakeSocket, flush } from './fake-socket';

const cloud: Profile = { id: 'p_cloud', name: 'Cloud', kind: 'cloud', origin: 'https://app.example.test', remember: false };
const ANNA = 'u_anna';
const BINH = 'u_binh';
const OTHER_DEVICE_ID = '77777777-7777-4777-8777-777777777777';
const KEY = 'relay-key-secret-value';
const WS_URL = 'wss://relay.example.test/ws';

function settings(workspaceId = 'w1'): Settings {
  const base = defaultSettings();
  return { ...base, profiles: [cloud], activeProfileId: cloud.id, selections: { [cloud.id]: { workspaceId, workspaces: {} } }, prefs: { ...base.prefs, connectedBrowser: true } };
}

function setup() {
  let clock = NOW;
  let serial = 0;
  const api: BrowserApi = {
    createTab: async () => 99,
    updateTab: async () => undefined,
    removeTab: async () => undefined,
    getTab: async () => null,
    run: async () => ({ ok: false, code: 'internal' }),
    history: async () => false,
    hasHostPermission: async () => true,
  };
  const ticket = vi.fn<CloudRelayApi['ticket']>(async (): Promise<RelayTicket> => {
    serial += 1;
    return { key: `${KEY}-${serial}`, expires_at: new Date(clock + 10 * 60_000).toISOString(), ws_url: WS_URL };
  });
  /** The person's workspace list, as `GET /workspaces` would answer it. */
  const isMember = vi.fn<CloudRelayApi['isMember']>(async () => true);
  const sockets: FakeSocket[] = [];
  const session = new BrowserSession({
    api,
    action: null,
    presence: null,
    cloud: { ticket, isMember, status: async () => ({ connected: true, can_enable: true }), enable: async () => true },
    random: () => 0.5,
    now: () => clock,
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
  /** Opens the newest socket and answers `connect`; a registered device then waits for its attach answer. */
  const connect = async () => {
    await flush();
    socket().open();
    await flush();
    socket().reply(socket().last('connect'));
    await flush();
  };
  const attach = async (deviceId = DEVICE_ID) => {
    socket().reply(socket().last('browser.device.attach'), { device_id: deviceId, grants: [] });
    await flush();
  };
  return { session, sockets, socket, connect, attach, ticket, isMember, setClock: (at: number) => (clock = at) };
}

async function signIn(user: string | undefined) {
  await writeCredential(cloud.id, { kind: 'oauth', accessToken: 'a', accessExpiresAt: NOW + 3_600_000, refreshToken: 'r', scope: 'chat workspaces actions browser', subject: user }, false);
}

const accepted = (user: string) => ({ [policyKey(cloudPersonScope(cloud.id, user))]: { accepted_at: NOW } });
const stored = async (key: string) => (await fakeBrowser.storage.local.get(key))[key] as unknown;

beforeEach(async () => {
  fakeBrowser.runtime.getManifest = (() => ({ manifest_version: 3, name: 'Dewee', version: '0.1.0' })) as typeof fakeBrowser.runtime.getManifest;
  await signIn(ANNA);
  await saveSettings(settings());
});

describe('Dewee Cloud records are bound to person and workspace', () => {
  it('keeps the device and the person’s Stop for each workspace apart', async () => {
    const w1 = cloudScope(cloud.id, ANNA, 'w1');
    await fakeBrowser.storage.local.set({ ...accepted(ANNA), [deviceKey(w1)]: { device_id: DEVICE_ID, name: 'Chrome on Windows' } });
    const t = setup();
    await t.session.sync();
    await t.connect();
    await t.attach();
    const stopping = t.session.handleRequest({ type: 'browser.control', state: 'stopped' });
    await flush();
    t.socket().reply(t.socket().last('browser.control.state'));
    await stopping;
    expect(t.session.state()).toMatchObject({ connection: 'connected', control: 'stopped', device: { device_id: DEVICE_ID } });

    // The other workspace starts clean: no device of w1 is offered to its Gateway, nothing is paused.
    await saveSettings(settings('w2'));
    await t.session.sync();
    await t.connect();
    expect(t.ticket).toHaveBeenLastCalledWith(cloud.id, 'w2', ANNA);
    expect(t.socket().methods()).not.toContain('browser.device.attach');
    expect(t.session.state()).toMatchObject({ connection: 'connected', control: 'active', device: null });

    // Back in w1 the device and the Stop are still there, and the Stop is sent again.
    await saveSettings(settings('w1'));
    await t.session.sync();
    await t.connect();
    expect(t.socket().last('browser.device.attach').params).toMatchObject({ device_id: DEVICE_ID });
    await t.attach();
    expect(t.session.state()).toMatchObject({ control: 'stopped', device: { device_id: DEVICE_ID } });
    expect(t.socket().last('browser.control.state').params).toEqual({ device_id: DEVICE_ID, state: 'stopped' });
  });

  it('keeps a workspace’s device when another workspace refuses a device of its own', async () => {
    const w1 = cloudScope(cloud.id, ANNA, 'w1');
    const w2 = cloudScope(cloud.id, ANNA, 'w2');
    await fakeBrowser.storage.local.set({
      ...accepted(ANNA),
      [deviceKey(w1)]: { device_id: DEVICE_ID, name: 'Chrome on Windows' },
      [grantsKey(w1)]: [GRANT_ID],
      [controlKey(w1)]: { device_id: DEVICE_ID, state: 'paused' },
      [deviceKey(w2)]: { device_id: OTHER_DEVICE_ID, name: 'Chrome on Windows' },
    });
    await saveSettings(settings('w2'));
    const t = setup();
    await t.session.sync();
    await t.connect();
    // The device was removed in w2: only w2 forgets it.
    t.socket().refuse(t.socket().last('browser.device.attach'), 'NOT_FOUND');
    await flush();
    expect(await stored(deviceKey(w2))).toBeUndefined();
    expect(await stored(deviceKey(w1))).toEqual({ device_id: DEVICE_ID, name: 'Chrome on Windows' });
    expect(await stored(grantsKey(w1))).toEqual([GRANT_ID]);
    expect(await stored(controlKey(w1))).toEqual({ device_id: DEVICE_ID, state: 'paused' });
  });

  it('asks the next person for the policy and never offers the previous person’s device', async () => {
    await fakeBrowser.storage.local.set({ ...accepted(ANNA), [deviceKey(cloudScope(cloud.id, ANNA, 'w1'))]: { device_id: DEVICE_ID, name: 'Chrome on Windows' } });
    const t = setup();
    await t.session.sync();
    await t.connect();
    await t.attach();
    const first = t.socket();

    // Someone else signs in to the same profile without a sign-out in between.
    await signIn(BINH);
    await t.session.sync({ credentialChanged: true });
    expect(first.closed).toBe(true);
    expect(t.session.state()).toMatchObject({ mode: 'policy', connection: 'offline', device: null, grants: [] });
    expect(t.ticket).toHaveBeenCalledTimes(1);

    await expect(t.session.handleRequest({ type: 'browser.policy.accept' })).resolves.toEqual({ ok: true });
    await t.connect();
    expect(t.ticket).toHaveBeenLastCalledWith(cloud.id, 'w1', BINH);
    expect(t.socket().methods()).not.toContain('browser.device.attach');
    expect(t.session.state()).toMatchObject({ mode: 'ready', connection: 'connected', device: null });

    // The first person comes back to what they left.
    await signIn(ANNA);
    await t.session.sync({ credentialChanged: true });
    await t.connect();
    expect(t.socket().last('browser.device.attach').params).toMatchObject({ device_id: DEVICE_ID });
  });

  it('does not connect, ask for a ticket or accept the policy while the signed-in person cannot be confirmed', async () => {
    await fakeBrowser.storage.local.set(accepted(ANNA));
    const identity = vi.fn(async (): Promise<string> => {
      throw new DeweeApiError(0, 'network_error', 'offline');
    });
    const t = setup();
    const session = new BrowserSession({ cloud: { ticket: t.ticket, isMember: t.isMember, status: async () => ({ connected: true, can_enable: true }), enable: async () => true }, identity, action: null, presence: null });
    await session.sync();
    await flush();
    expect(session.state()).toMatchObject({ mode: 'ready', connection: 'offline', error: IDENTITY_UNAVAILABLE });
    expect(t.ticket).not.toHaveBeenCalled();
    await expect(session.handleRequest({ type: 'browser.policy.accept' })).resolves.toEqual({ ok: false, code: IDENTITY_UNAVAILABLE });

    // The next sync (the alarm) asks again.
    identity.mockResolvedValue(ANNA);
    await session.sync();
    await flush();
    expect(t.ticket).toHaveBeenCalledWith(cloud.id, 'w1', ANNA);
    expect(session.state().error).toBeUndefined();
  });

  it('moves records kept by an earlier version to the current person and workspace, once', async () => {
    await fakeBrowser.storage.local.set({
      [policyKey(cloud.id)]: { accepted_at: NOW - 1 },
      [deviceKey(cloud.id)]: { device_id: DEVICE_ID, name: 'Chrome on Windows' },
      [grantsKey(cloud.id)]: [GRANT_ID],
      [controlKey(cloud.id)]: { device_id: DEVICE_ID, state: 'paused' },
    });
    const t = setup();
    await t.session.sync();
    await t.connect();
    expect(t.socket().last('browser.device.attach').params).toMatchObject({ device_id: DEVICE_ID });
    await t.attach();
    expect(t.session.state()).toMatchObject({ mode: 'ready', control: 'paused' });
    const scope = cloudScope(cloud.id, ANNA, 'w1');
    expect(await stored(policyKey(cloudPersonScope(cloud.id, ANNA)))).toEqual({ accepted_at: NOW - 1 });
    expect(await stored(deviceKey(scope))).toEqual({ device_id: DEVICE_ID, name: 'Chrome on Windows' });
    expect(await stored(grantsKey(scope))).toEqual([GRANT_ID]);
    for (const key of [policyKey(cloud.id), deviceKey(cloud.id), grantsKey(cloud.id), controlKey(cloud.id)]) expect(await stored(key)).toBeUndefined();

    // Nothing is left for the next person to inherit.
    await signIn(BINH);
    await t.session.sync({ credentialChanged: true });
    expect(t.session.state()).toMatchObject({ mode: 'policy', device: null });
  });
});

describe('Dewee Cloud relay ticket', () => {
  beforeEach(async () => {
    await fakeBrowser.storage.local.set(accepted(ANNA));
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('fetches a new ticket when the one a renewal fetched waited too long for a socket', async () => {
    const t = setup();
    await t.session.sync();
    await t.connect();
    // The renewal a minute before expiry fetches ticket 2 and reconnects.
    t.setClock(NOW + 9 * 60_000);
    vi.advanceTimersByTime(9 * 60_000);
    await flush();
    expect(t.ticket).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    // The network is down: the socket never opens, and ticket 2 goes past its own renewal time.
    t.socket().drop();
    t.setClock(NOW + 9 * 60_000 + 10 * 60_000);
    vi.advanceTimersByTime(1_000);
    await flush();
    expect(t.ticket).toHaveBeenCalledTimes(3);
    await t.connect();
    expect(t.socket().last('connect').params).toMatchObject({ token: `${KEY}-3` });
    expect(t.session.state().connection).toBe('connected');
  });

  it('shares one ticket request between a renewal and the reconnect of a dropped socket', async () => {
    const t = setup();
    await t.session.sync();
    await t.connect();
    let release: (ticket: RelayTicket) => void = () => undefined;
    t.ticket.mockImplementationOnce(() => new Promise<RelayTicket>((resolve) => (release = resolve)));
    t.setClock(NOW + 9 * 60_000);
    vi.advanceTimersByTime(9 * 60_000);
    await flush();
    expect(t.ticket).toHaveBeenCalledTimes(2);
    // The socket drops while the renewal still waits for the BFF: the reconnect joins that request.
    t.socket().drop();
    vi.advanceTimersByTime(1_000);
    await flush();
    expect(t.ticket).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(1);
    release({ key: `${KEY}-shared`, expires_at: new Date(NOW + 19 * 60_000).toISOString(), ws_url: WS_URL });
    await flush();
    // One new socket, opened by the reconnect; the renewal that lost its socket does not open another.
    expect(t.sockets).toHaveLength(2);
    await t.connect();
    expect(t.socket().last('connect').params).toMatchObject({ token: `${KEY}-shared` });
    expect(t.ticket).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
  });

  it('leaves a reconnect alone: the renewal of a dropped socket asks for nothing and opens nothing', async () => {
    const t = setup();
    await t.session.sync();
    await t.connect();
    t.socket().drop();
    vi.advanceTimersByTime(1_000);
    await flush();
    // The reconnect has its own ticket and a socket that is still opening.
    expect(t.ticket).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
    // The time the dropped socket's ticket was due for renewal passes.
    t.setClock(NOW + 9 * 60_000);
    vi.advanceTimersByTime(9 * 60_000);
    await flush();
    expect(t.ticket).toHaveBeenCalledTimes(2);
    expect(t.sockets).toHaveLength(2);
  });

  it.each([
    [404, 'not_found', 'workspace_unavailable'],
    [403, 'membership_suspended', 'membership_suspended'],
  ])('stops for good on %i %s, a 404 only with the workspace gone from the list, and tries again only for another workspace', async (status, code, shown) => {
    const t = setup();
    t.ticket.mockRejectedValue(new DeweeApiError(status, code, 'no access'));
    t.isMember.mockImplementation(async (_profile, workspaceId) => workspaceId !== 'w1');
    await t.session.sync();
    await flush();
    expect(t.session.state()).toMatchObject({ mode: 'ready', connection: 'offline', error: shown });
    // Neither the backoff nor the alarm asks again.
    vi.advanceTimersByTime(10 * 60_000);
    await t.session.sync();
    await flush();
    expect(t.ticket).toHaveBeenCalledTimes(1);
    expect(t.isMember).toHaveBeenCalledTimes(status === 404 ? 1 : 0);
    expect(t.sockets).toHaveLength(0);

    t.ticket.mockReset();
    t.ticket.mockResolvedValue({ key: KEY, expires_at: new Date(NOW + 10 * 60_000).toISOString(), ws_url: WS_URL });
    await saveSettings(settings('w2'));
    await t.session.sync();
    await t.connect();
    expect(t.ticket).toHaveBeenCalledWith(cloud.id, 'w2', ANNA);
    expect(t.session.state()).toMatchObject({ connection: 'connected', error: undefined });
  });

  // The BFF answers a missing runtime with the same 404 `not_found` as a lost membership.
  const listed = async () => true;
  const listUnreadable = async () => Promise.reject(new DeweeApiError(503, 'runtime_unavailable', 'not now'));
  const listNotFound = async () => Promise.reject(new DeweeApiError(404, 'not_found', 'no list'));
  it.each([
    [429, 'rate_limited', 'a readable workspace list', listed],
    [503, 'runtime_unavailable', 'a readable workspace list', listed],
    [404, 'not_found', 'the workspace still listed', listed],
    [404, 'not_found', 'a workspace list that cannot be read', listUnreadable],
    [404, 'not_found', 'a workspace list that answers 404 itself', listNotFound],
  ])('keeps retrying with backoff, never in a tight loop, on %i %s with %s', async (status, code, _list, isMember) => {
    const t = setup();
    t.ticket.mockRejectedValue(new DeweeApiError(status, code, 'not now'));
    t.isMember.mockImplementation(isMember);
    await t.session.sync();
    await flush();
    expect(t.ticket).toHaveBeenCalledTimes(1);
    expect(t.session.state().connection).toBe('reconnecting');
    // Backoff with random 0.5: 750 ms, 1.5 s, 3 s, ... capped at 22.5 s.
    for (let elapsed = 0; elapsed < 60_000; elapsed += 250) {
      vi.advanceTimersByTime(250);
      await flush(5);
    }
    expect(t.ticket.mock.calls.length).toBeGreaterThan(3);
    expect(t.ticket.mock.calls.length).toBeLessThanOrEqual(9);
    expect(t.sockets).toHaveLength(0);
    // A member is never told the workspace is gone, and the list is read once per refused ticket.
    expect(t.session.state()).toMatchObject({ connection: 'reconnecting', error: undefined });
    expect(t.isMember.mock.calls.length).toBe(status === 404 ? t.ticket.mock.calls.length : 0);
    if (status === 404) expect(t.isMember).toHaveBeenLastCalledWith(cloud.id, 'w1', ANNA);

    // The runtime answers: the relay connects without the person doing anything.
    t.ticket.mockReset();
    t.ticket.mockResolvedValue({ key: KEY, expires_at: new Date(NOW + 10 * 60_000).toISOString(), ws_url: WS_URL });
    vi.advanceTimersByTime(30_000);
    await t.connect();
    expect(t.session.state()).toMatchObject({ connection: 'connected', error: undefined });
  });

  it('reports a sign-in that ended while the workspace list was read, not a missing workspace', async () => {
    const t = setup();
    t.ticket.mockRejectedValue(new DeweeApiError(404, 'not_found', 'no access'));
    t.isMember.mockRejectedValue(new DeweeApiError(401, 'unauthenticated', 'signed out'));
    await t.session.sync();
    await flush();
    expect(t.session.state()).toMatchObject({ connection: 'offline', error: 'unauthenticated' });
    vi.advanceTimersByTime(10 * 60_000);
    await flush();
    expect(t.ticket).toHaveBeenCalledTimes(1);
  });

  it('does not connect with a ticket that claims an implausible lifetime', async () => {
    const t = setup();
    t.ticket.mockResolvedValueOnce({ key: `${KEY}-forever`, expires_at: new Date(NOW + 366 * 24 * 3_600_000).toISOString(), ws_url: WS_URL });
    await t.session.sync();
    await flush();
    expect(t.sockets).toHaveLength(0);
    expect(t.session.state().connection).toBe('reconnecting');
    vi.advanceTimersByTime(1_000);
    await t.connect();
    expect(t.socket().last('connect').params).toMatchObject({ token: `${KEY}-1` });
  });

  it('never leaves the relay key, the access token or the refresh token in storage or panel state', async () => {
    await writeCredential(cloud.id, { kind: 'oauth', accessToken: 'sentinel-access', accessExpiresAt: NOW + 3_600_000, refreshToken: 'sentinel-refresh', subject: ANNA }, false);
    const t = setup();
    await t.session.sync();
    await t.connect();
    const local = JSON.stringify(await fakeBrowser.storage.local.get(null));
    const panel = JSON.stringify(t.session.state());
    for (const secret of [KEY, 'sentinel-access', 'sentinel-refresh']) {
      expect(local).not.toContain(secret);
      expect(panel).not.toContain(secret);
    }
    // The only place a token may be is the credential record itself.
    const session = await fakeBrowser.storage.session.get(null);
    expect(Object.keys(session).filter((key) => JSON.stringify(session[key]).includes('sentinel-'))).toEqual([`credential:${cloud.id}`]);
    expect(JSON.stringify(session)).not.toContain(KEY);
    expect(t.sockets.every((socket) => !socket.url.includes(KEY))).toBe(true);
  });
});
