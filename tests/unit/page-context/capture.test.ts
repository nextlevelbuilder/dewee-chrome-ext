import { RUNTIME_FILES, RUNTIME_SLOT } from '@/browser/page-runtime';
import type { PageContextResponse } from '@/page-context/extract';
import { REDACTED } from '@/page-context/redact';

const ORIGIN = 'https://shop.example';
const NOW = () => new Date('2026-11-08T07:00:00Z');

const page = (overrides: Partial<Extract<PageContextResponse, { ok: true }>> = {}): PageContextResponse => ({
  ok: true,
  url: `${ORIGIN}/products/blue-mug?ref=home#reviews`,
  title: 'Blue mug',
  description: 'Hand-made ceramic mug',
  selection: '',
  text: '# Blue mug\n\nPrice: 12 USD',
  truncated: false,
  ...overrides,
});

const executeScript = vi.fn();
const setAccessLevel = vi.fn(async () => undefined);
const storageSet = vi.fn();
const sendMessage = vi.fn();

/** A fresh module each time: the "storage is locked" flag is module state. */
async function load() {
  vi.resetModules();
  return (await import('@/page-context/capture')).capturePage;
}

function answer(...results: unknown[]) {
  executeScript.mockReset();
  for (const result of results) executeScript.mockImplementationOnce(async () => [{ result }]);
}

beforeEach(() => {
  executeScript.mockReset();
  setAccessLevel.mockReset();
  setAccessLevel.mockImplementation(async () => undefined);
  storageSet.mockReset();
  sendMessage.mockReset();
  vi.stubGlobal('chrome', {
    storage: { local: { setAccessLevel, set: storageSet }, session: { set: storageSet }, sync: { set: storageSet } },
    scripting: { executeScript },
    runtime: { sendMessage },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('capturePage', () => {
  it('reads the top frame of that one tab through the dispatcher and builds the envelope', async () => {
    const capturePage = await load();
    answer(page());
    const outcome = await capturePage(7, ORIGIN, NOW);
    expect(outcome).toEqual({
      kind: 'ready',
      envelope: {
        version: 1,
        url: `${ORIGIN}/products/blue-mug?ref=home`,
        title: 'Blue mug',
        description: 'Hand-made ceramic mug',
        captured_at: '2026-11-08T07:00:00.000Z',
        content: { format: 'markdown', text: '# Blue mug\n\nPrice: 12 USD', truncated: false },
        source: 'browser_active_tab',
        trust_level: 'untrusted',
      },
    });
    expect(executeScript).toHaveBeenCalledTimes(1);
    const call = executeScript.mock.calls[0]![0] as { target: unknown; func: unknown; args: unknown[]; world?: string };
    expect(call.target).toEqual({ tabId: 7, frameIds: [0] });
    expect(call.args.slice(0, 2)).toEqual([RUNTIME_SLOT, 'context']);
    expect(typeof call.func).toBe('function');
    // Never the page's own JavaScript world, never every frame.
    expect(call.world).toBeUndefined();
    expect(call.target).not.toHaveProperty('allFrames');
  });

  it('closes storage.local to page scripts before anything is injected', async () => {
    const capturePage = await load();
    const order: string[] = [];
    setAccessLevel.mockImplementation(async () => void order.push('lock'));
    executeScript.mockImplementation(async () => {
      order.push('inject');
      return [{ result: page() }];
    });
    await capturePage(7, ORIGIN, NOW);
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
    expect(order).toEqual(['lock', 'inject']);
  });

  it('injects nothing when storage.local cannot be closed', async () => {
    const capturePage = await load();
    setAccessLevel.mockRejectedValue(new Error('not supported'));
    expect(await capturePage(7, ORIGIN, NOW)).toEqual({ kind: 'failed' });
    expect(executeScript).not.toHaveBeenCalled();
  });

  it('loads the bundled runtime file once when the page does not have it, then asks again', async () => {
    const capturePage = await load();
    answer({ runtimeMissing: true }, undefined, page());
    const outcome = await capturePage(7, ORIGIN, NOW);
    expect(outcome.kind).toBe('ready');
    expect(executeScript).toHaveBeenCalledTimes(3);
    expect(executeScript.mock.calls[1]![0]).toEqual({ target: { tabId: 7, frameIds: [0] }, files: [RUNTIME_FILES.context] });
  });

  it('reports no access when Chrome refuses the tab', async () => {
    const capturePage = await load();
    executeScript.mockRejectedValue(new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.'));
    expect(await capturePage(7, ORIGIN, NOW)).toEqual({ kind: 'no_access' });
  });

  it('does not read out a document that is on another origin than the one decided about', async () => {
    const capturePage = await load();
    answer(page({ url: 'https://bank.example/accounts', text: 'Balance: 9,000 USD' }));
    expect(await capturePage(7, ORIGIN, NOW)).toEqual({ kind: 'failed' });
  });

  it('removes credentials from the address and credential-shaped text from every field', async () => {
    const capturePage = await load();
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
    answer(
      page({
        url: `${ORIGIN}/cb?token=query-secret-123456#access_token=fragment-secret`,
        title: `Key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789`,
        description: 'password: hunter2-secret',
        selection: `Card 4111 1111 1111 1111`,
        text: `Token ${jwt}\u200B\u202E`,
      }),
    );
    const outcome = await capturePage(7, ORIGIN, NOW);
    if (outcome.kind !== 'ready') throw new Error(outcome.kind);
    const sent = JSON.stringify(outcome.envelope);
    for (const secret of ['query-secret-123456', 'fragment-secret', 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789', 'hunter2-secret', '4111 1111 1111 1111', jwt, '\u200B', '\u202E']) {
      expect(sent).not.toContain(secret);
    }
    expect(outcome.envelope.content?.text).toBe(`Token ${REDACTED}`);
  });

  it.each([
    ['an unsupported document', { ok: false, code: 'unsupported' }, 'unreadable'],
    ['a page script failure', { ok: false, code: 'internal' }, 'failed'],
    ['an unknown failure code', { ok: false, code: 'whatever' }, 'failed'],
    ['nothing', undefined, 'failed'],
    ['a string', '<html>', 'failed'],
    ['a response with a non-string field', { ...page(), text: { toString: (): string => 'x' } }, 'failed'],
    ['a response without a field', { ok: true, url: `${ORIGIN}/`, title: 't' }, 'failed'],
    ['a page with no visible text', page({ text: '   ', selection: '' }), 'empty'],
  ])('answers %s with "%s"', async (_name, result, kind) => {
    const capturePage = await load();
    answer(result);
    expect((await capturePage(7, ORIGIN, NOW)).kind).toBe(kind);
  });

  it('ignores fields the page script was never asked for', async () => {
    const capturePage = await load();
    answer({ ...page(), html: '<b>raw</b>', cookies: 'sid=abc' });
    const outcome = await capturePage(7, ORIGIN, NOW);
    if (outcome.kind !== 'ready') throw new Error(outcome.kind);
    expect(JSON.stringify(outcome.envelope)).not.toMatch(/raw|sid=abc/);
  });

  it('cuts the page text to the envelope limit and marks it', async () => {
    const capturePage = await load();
    answer(page({ text: 'c'.repeat(12_900), truncated: false }));
    const outcome = await capturePage(7, ORIGIN, NOW);
    if (outcome.kind !== 'ready') throw new Error(outcome.kind);
    expect(outcome.envelope.content).toMatchObject({ truncated: true });
    expect(outcome.envelope.content?.text).toHaveLength(12_000);
  });

  it('writes nothing to extension storage and sends no extension message', async () => {
    const capturePage = await load();
    answer(page());
    await capturePage(7, ORIGIN, NOW);
    expect(storageSet).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
