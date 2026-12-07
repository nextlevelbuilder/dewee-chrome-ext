import { fakeBrowser } from 'wxt/testing/fake-browser';
import { AUTH_REUSE_MS, pageAuthAdapter } from '../../../src/api/client-factory';
import type { BackgroundResponse } from '../../../src/protocol/messages';

type Request = { type: string; profileId: string };

/** The service worker: answers each message from `reply`, and records what it was asked. */
function worker(reply: (request: Request) => BackgroundResponse | Promise<BackgroundResponse>) {
  const asked: Request[] = [];
  vi.spyOn(fakeBrowser.runtime, 'sendMessage').mockImplementation(async (message: unknown) => {
    asked.push(message as Request);
    return reply(message as Request);
  });
  return { asked, count: (type: string) => asked.filter((request) => request.type === type).length };
}

const header = (value: string): BackgroundResponse => ({ ok: true, authorization: value });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pageAuthAdapter request coalescing', () => {
  it('shares one worker round trip between requests made together', async () => {
    let release: (value: BackgroundResponse) => void = () => {};
    const w = worker(() => new Promise<BackgroundResponse>((resolve) => (release = resolve)));
    const auth = pageAuthAdapter('p1');
    const all = Promise.all([auth.authorization(), auth.authorization(), auth.authorization()]);
    await vi.waitFor(() => expect(w.count('auth.authorization')).toBe(1));
    release(header('Bearer one'));
    await expect(all).resolves.toEqual(['Bearer one', 'Bearer one', 'Bearer one']);
    expect(w.count('auth.authorization')).toBe(1);
  });

  it('reuses the value for a moment, then asks the worker again', async () => {
    let clock = 1_000;
    let n = 0;
    const w = worker(() => header(`Bearer ${++n}`));
    const auth = pageAuthAdapter('p1', () => clock);
    expect(await auth.authorization()).toBe('Bearer 1');
    clock += AUTH_REUSE_MS - 1;
    expect(await auth.authorization()).toBe('Bearer 1');
    expect(w.count('auth.authorization')).toBe(1);
    clock += 1;
    expect(await auth.authorization()).toBe('Bearer 2');
    expect(w.count('auth.authorization')).toBe(2);
  });

  it('forgets the value before renewing after a 401, so the refused header is never reused', async () => {
    let n = 0;
    const w = worker((request) => (request.type === 'auth.renew' ? { ok: true } : header(`Bearer ${++n}`)));
    const auth = pageAuthAdapter('p1', () => 1_000);
    expect(await auth.authorization()).toBe('Bearer 1');
    await expect(auth.renew!()).resolves.toBe(true);
    expect(await auth.authorization()).toBe('Bearer 2');
    expect(w.count('auth.authorization')).toBe(2);
  });

  it('does not reuse a failure: the next request asks again', async () => {
    let fail = true;
    const w = worker(() => (fail ? { ok: false, code: 'token_revoked', status: 401 } : header('Bearer ok')));
    const auth = pageAuthAdapter('p1', () => 1_000);
    const both = Promise.allSettled([auth.authorization(), auth.authorization()]);
    expect((await both).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(w.count('auth.authorization')).toBe(1);
    fail = false;
    expect(await auth.authorization()).toBe('Bearer ok');
    expect(w.count('auth.authorization')).toBe(2);
  });

  it('keeps each profile its own value', async () => {
    const w = worker((request) => header(`Bearer ${request.profileId}`));
    const one = pageAuthAdapter('p1', () => 1_000);
    const two = pageAuthAdapter('p2', () => 1_000);
    expect(await one.authorization()).toBe('Bearer p1');
    expect(await two.authorization()).toBe('Bearer p2');
    expect(await one.authorization()).toBe('Bearer p1');
    expect(w.asked.map((request) => request.profileId)).toEqual(['p1', 'p2']);
  });

  it('holds the value in memory only', async () => {
    worker(() => header('Bearer memory-only-value'));
    await pageAuthAdapter('p1').authorization();
    const dump = JSON.stringify([await fakeBrowser.storage.local.get(null), await fakeBrowser.storage.session.get(null), await fakeBrowser.storage.sync.get(null)]);
    expect(dump).not.toContain('memory-only-value');
  });
});
