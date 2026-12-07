/** The Cloud BFF calls of the connected browser: which workspace and person a relay ticket is asked for. */
import { writeCredential } from '@/auth/credential-store';
import { cloudRelayApi } from '@/browser/cloud-relay';
import { defaultSettings, saveSettings, type Profile } from '@/shared/settings';

const NOW = Date.parse('2026-10-14T08:00:00Z');
const cloud: Profile = { id: 'p_cloud', name: 'Cloud', kind: 'cloud', origin: 'https://app.example.test', remember: false };
const TICKET = { key: 'relay-key-secret-value', expires_at: '2026-10-14T08:10:00Z', ws_url: 'wss://relay.example.test/ws' };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function signIn(subject: string | undefined, scope = 'chat workspaces actions browser') {
  await writeCredential(cloud.id, { kind: 'oauth', accessToken: `access-${subject}`, accessExpiresAt: NOW + 3_600_000_000_000, refreshToken: 'r', scope, subject }, false);
}

function stubFetch(answer: (url: string) => Response | Promise<Response> = () => json(TICKET)) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => answer(String(input)));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

beforeEach(async () => {
  const base = defaultSettings();
  // The side panel has moved on to w2; the relay session was started for w1.
  await saveSettings({ ...base, profiles: [cloud], activeProfileId: cloud.id, selections: { [cloud.id]: { workspaceId: 'w2', workspaces: {} } } });
  await signIn('u_anna');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('cloudRelayApi.ticket', () => {
  it('asks for the workspace of the relay session, not the one selected meanwhile, with the token in the header only', async () => {
    const fetch = stubFetch();
    await expect(cloudRelayApi.ticket(cloud.id, 'w1', 'u_anna')).resolves.toEqual(TICKET);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('https://app.example.test/api/extension/v1/workspaces/w1/browser/ticket');
    expect(String(url)).not.toContain('access-');
    expect(init?.body).toBe('{}');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer access-u_anna');
  });

  it('asks nothing when someone else is signed in to the profile', async () => {
    const fetch = stubFetch();
    await expect(cloudRelayApi.ticket(cloud.id, 'w1', 'u_binh')).rejects.toMatchObject({ code: 'identity_changed' });
    await signIn(undefined);
    await expect(cloudRelayApi.ticket(cloud.id, 'w1', 'u_anna')).rejects.toMatchObject({ code: 'identity_changed' });
    await expect(cloudRelayApi.ticket(cloud.id, 'w1', null)).rejects.toMatchObject({ code: 'identity_changed' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('discards a ticket when another person signed in while it was minted', async () => {
    stubFetch(async () => {
      await signIn('u_binh');
      return json(TICKET);
    });
    await expect(cloudRelayApi.ticket(cloud.id, 'w1', 'u_anna')).rejects.toMatchObject({ code: 'identity_changed' });
  });

  it('needs a workspace and the browser scope before it asks', async () => {
    const fetch = stubFetch();
    await expect(cloudRelayApi.ticket(cloud.id, null, 'u_anna')).rejects.toMatchObject({ code: 'workspace_required' });
    await signIn('u_anna', 'chat workspaces actions');
    await expect(cloudRelayApi.ticket(cloud.id, 'w1', 'u_anna')).rejects.toMatchObject({ code: 'browser_scope_required' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('passes on the 404 `not_found` the BFF sends for a lost membership and for a missing runtime alike', async () => {
    stubFetch(() => json({ code: 'not_found', message: 'Not found, or you do not have access.' }, 404));
    await expect(cloudRelayApi.ticket(cloud.id, 'w1', 'u_anna')).rejects.toMatchObject({ status: 404, code: 'not_found' });
  });

  it.each([
    ['a socket URL that is not wss', { ...TICKET, ws_url: 'ws://relay.example.test/ws' }],
    ['a socket URL with credentials', { ...TICKET, ws_url: 'wss://user:pass@relay.example.test/ws' }],
    ['a web URL', { ...TICKET, ws_url: 'https://relay.example.test/ws' }],
    ['no socket URL', { key: TICKET.key, expires_at: TICKET.expires_at }],
    ['no key', { ...TICKET, key: '' }],
    ['an expiry that is not a time', { ...TICKET, expires_at: 'soon' }],
  ])('rejects an answer with %s', async (_name, body) => {
    stubFetch(() => json(body));
    await expect(cloudRelayApi.ticket(cloud.id, 'w1', 'u_anna')).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('cloudRelayApi.isMember', () => {
  const list = (...ids: string[]) => json({ workspaces: ids.map((id) => ({ id, name: id, role: 'member', status: 'active' })) });

  it('reads the workspace list of the signed-in person and looks for the session workspace by id', async () => {
    const fetch = stubFetch(() => list('w1', 'w2'));
    await expect(cloudRelayApi.isMember(cloud.id, 'w1', 'u_anna')).resolves.toBe(true);
    await expect(cloudRelayApi.isMember(cloud.id, 'w3', 'u_anna')).resolves.toBe(false);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe('https://app.example.test/api/extension/v1/workspaces');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer access-u_anna');
  });

  it('counts a listed workspace whatever its status, and works without the browser scope', async () => {
    await signIn('u_anna', 'chat workspaces actions');
    stubFetch(() => json({ workspaces: [{ id: 'w1', name: 'One', role: 'member', status: 'provisioning' }] }));
    await expect(cloudRelayApi.isMember(cloud.id, 'w1', 'u_anna')).resolves.toBe(true);
  });

  it('answers for nobody else: not before the request, nor when another person signed in during it', async () => {
    const fetch = stubFetch(() => list('w1'));
    await expect(cloudRelayApi.isMember(cloud.id, 'w1', 'u_binh')).rejects.toMatchObject({ code: 'identity_changed' });
    expect(fetch).not.toHaveBeenCalled();
    stubFetch(async () => {
      await signIn('u_binh');
      return list();
    });
    await expect(cloudRelayApi.isMember(cloud.id, 'w1', 'u_anna')).rejects.toMatchObject({ code: 'identity_changed' });
  });

  it('does not answer no from a list long enough to have been cut off', async () => {
    stubFetch(() => list(...Array.from({ length: 100 }, (_, index) => `other-${index}`)));
    await expect(cloudRelayApi.isMember(cloud.id, 'w1', 'u_anna')).resolves.toBe(true);
  });

  it('fails, instead of answering no, when the list cannot be read', async () => {
    stubFetch(() => json({ code: 'runtime_unavailable', message: 'later' }, 503));
    await expect(cloudRelayApi.isMember(cloud.id, 'w1', 'u_anna')).rejects.toMatchObject({ status: 503 });
  });
});

describe('cloudRelayApi workspace switch', () => {
  it('reads and turns on the workspace the side panel chats in', async () => {
    const fetch = stubFetch((url) => (url.endsWith('/status') ? json({ connected: false, can_enable: true }) : json({ connected: true })));
    await expect(cloudRelayApi.status(cloud.id)).resolves.toEqual({ connected: false, can_enable: true });
    await expect(cloudRelayApi.enable(cloud.id)).resolves.toBe(true);
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      'https://app.example.test/api/extension/v1/workspaces/w2/browser/status',
      'https://app.example.test/api/extension/v1/workspaces/w2/browser/enable',
    ]);
  });
});
