import { fakeBrowser } from 'wxt/testing/fake-browser';
import { chromeBrowserApi } from '@/browser/chrome-api';
import { watchInput } from '@/browser/input-watch';
import { dispatchRuntime, RUNTIME_SLOT } from '@/browser/page-runtime';

const setAccessLevel = vi.fn(async () => undefined);
const executeScript = vi.fn(async (_injection: Record<string, unknown>): Promise<Array<{ result?: unknown }>> => [{ result: { ok: true, op: 'scroll' } }]);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('chrome', { storage: { local: { setAccessLevel } }, scripting: { executeScript } });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('chromeBrowserApi.hasHostPermission', () => {
  it('needs site access for that exact host, not a broad pattern held for another feature', async () => {
    const getAll = vi.spyOn(fakeBrowser.permissions, 'getAll');
    // The fake browser types `getAll` as returning nothing; Chrome returns the granted patterns.
    const granted = (origins: string[]) => ({ origins, permissions: [] }) as never;
    getAll.mockResolvedValue(granted(['https://*/*']));
    expect(await chromeBrowserApi.hasHostPermission('https://shop.example.test')).toBe(false);
    getAll.mockResolvedValue(granted(['https://*/*', 'https://shop.example.test/*']));
    expect(await chromeBrowserApi.hasHostPermission('https://shop.example.test')).toBe(true);
    expect(await chromeBrowserApi.hasHostPermission('https://bank.example.test')).toBe(false);
    getAll.mockRejectedValue(new Error('unavailable'));
    expect(await chromeBrowserApi.hasHostPermission('https://shop.example.test')).toBe(false);
  });
});

describe('chromeBrowserApi.run', () => {
  // Runs first: once storage.local is locked, the module remembers it.
  it('injects nothing until storage.local is closed to page scripts', async () => {
    setAccessLevel.mockRejectedValueOnce(new Error('unsupported'));
    expect(await chromeBrowserApi.run(7, { op: 'scroll', origins: ['https://shop.example.test'], direction: 'down', amount: 'page' })).toEqual({ ok: false, code: 'internal' });
    expect(executeScript).not.toHaveBeenCalled();

    expect(await chromeBrowserApi.run(7, { op: 'scroll', origins: ['https://shop.example.test'], direction: 'down', amount: 'page' })).toEqual({ ok: true, op: 'scroll' });
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 7, frameIds: [0] } }));
  });

  it('reports a refused injection as origin_not_granted', async () => {
    executeScript.mockRejectedValueOnce(new Error('Cannot access contents of the page'));
    expect(await chromeBrowserApi.run(7, { op: 'watch', origins: ['https://shop.example.test'] })).toEqual({ ok: false, code: 'origin_not_granted' });
  });

  it('marks a failed input step as possibly applied, since the script may have run', async () => {
    executeScript.mockRejectedValueOnce(new Error('Frame was removed'));
    expect(await chromeBrowserApi.run(7, { op: 'press', origins: ['https://shop.example.test'], key: 'Tab' })).toEqual({ ok: false, code: 'origin_not_granted', effect: 'maybe' });
    executeScript.mockResolvedValueOnce([]);
    expect(await chromeBrowserApi.run(7, { op: 'click', origins: ['https://shop.example.test'], generation: 1, ref: 'e1' })).toEqual({ ok: false, code: 'internal', effect: 'maybe' });
  });

  it('treats a lost answer of a click-or-describe as a click that may have happened', async () => {
    executeScript.mockRejectedValueOnce(new Error('Frame was removed'));
    expect(await chromeBrowserApi.run(7, { op: 'clickOrDescribe', origins: ['https://shop.example.test'], generation: 1, ref: 'e1' })).toEqual({ ok: false, code: 'origin_not_granted', effect: 'maybe' });
    executeScript.mockResolvedValueOnce([]);
    expect(await chromeBrowserApi.run(7, { op: 'clickOrDescribe', origins: ['https://shop.example.test'], generation: 1, ref: 'e1' })).toEqual({ ok: false, code: 'internal', effect: 'maybe' });
  });

  it('loads the bundled script file once for a document that does not have it, then calls it', async () => {
    const request = { op: 'scroll' as const, origins: ['https://shop.example.test'], direction: 'down' as const, amount: 'page' as const };
    executeScript.mockResolvedValueOnce([{ result: { runtimeMissing: true } }]).mockResolvedValueOnce([{}]);
    expect(await chromeBrowserApi.run(7, request)).toEqual({ ok: true, op: 'scroll' });
    const target = { tabId: 7, frameIds: [0] };
    const call = { target, func: dispatchRuntime, args: [RUNTIME_SLOT, 'page', request] };
    expect(executeScript.mock.calls.map(([injection]) => injection)).toEqual([call, { target, files: ['page-runtime.js'] }, call]);

    // A document that already has the script answers in one call.
    executeScript.mockClear();
    expect(await chromeBrowserApi.run(7, request)).toEqual({ ok: true, op: 'scroll' });
    expect(executeScript.mock.calls.map(([injection]) => injection)).toEqual([call]);
  });

  it('installs the input watcher in the top frame, then in the child frames of that tab only', async () => {
    const origins = ['https://shop.example.test'];
    executeScript.mockResolvedValueOnce([{ result: { ok: true, op: 'watch' } }]).mockResolvedValueOnce([{ result: true }, { result: false }]);
    expect(await chromeBrowserApi.run(7, { op: 'watch', origins })).toEqual({ ok: true, op: 'watch' });
    expect(executeScript.mock.calls.map(([injection]) => injection)).toEqual([
      { target: { tabId: 7, frameIds: [0] }, func: dispatchRuntime, args: [RUNTIME_SLOT, 'page', { op: 'watch', origins }] },
      { target: { tabId: 7, allFrames: true }, func: watchInput, args: [origins] },
    ]);

    // No other request reaches a child frame.
    executeScript.mockClear();
    await chromeBrowserApi.run(7, { op: 'findText', origins, text: 'x' });
    await chromeBrowserApi.run(7, { op: 'click', origins, generation: 1, ref: 'e1' });
    for (const [injection] of executeScript.mock.calls) expect(injection.target).toEqual({ tabId: 7, frameIds: [0] });
  });

  it('keeps the top-frame watcher when the child frames cannot be reached, and skips them when the top frame refused', async () => {
    const origins = ['https://shop.example.test'];
    executeScript.mockResolvedValueOnce([{ result: { ok: true, op: 'watch' } }]).mockRejectedValueOnce(new Error('Frame was removed'));
    expect(await chromeBrowserApi.run(7, { op: 'watch', origins })).toEqual({ ok: true, op: 'watch' });

    executeScript.mockClear();
    executeScript.mockResolvedValueOnce([{ result: { ok: false, code: 'origin_not_granted' } }]);
    expect(await chromeBrowserApi.run(7, { op: 'watch', origins })).toEqual({ ok: false, code: 'origin_not_granted' });
    expect(executeScript).toHaveBeenCalledTimes(1);
  });

  it('never injects code as a string or into the page world', async () => {
    executeScript.mockResolvedValueOnce([{ result: { runtimeMissing: true } }]).mockResolvedValueOnce([{}]);
    await chromeBrowserApi.run(7, { op: 'watch', origins: ['https://shop.example.test'] });
    for (const [injection] of executeScript.mock.calls) {
      expect(injection.world).toBeUndefined();
      expect(Object.keys(injection).sort()).toEqual('files' in injection ? ['files', 'target'] : ['args', 'func', 'target']);
    }
  });

  it('reports a request the document never received as not run', async () => {
    // The tab navigated between loading the script and calling it: the new document has no script.
    executeScript.mockResolvedValue([{ result: { runtimeMissing: true } }]);
    expect(await chromeBrowserApi.run(7, { op: 'click', origins: ['https://shop.example.test'], generation: 1, ref: 'e1' })).toEqual({ ok: false, code: 'internal' });
    expect(executeScript).toHaveBeenCalledTimes(3);
    executeScript.mockReset();
    executeScript.mockImplementation(async () => [{ result: { ok: true, op: 'scroll' } }]);
  });

  it('marks an input step as possibly applied when loading the script file fails', async () => {
    executeScript.mockResolvedValueOnce([{ result: { runtimeMissing: true } }]).mockRejectedValueOnce(new Error('Frame was removed'));
    expect(await chromeBrowserApi.run(7, { op: 'press', origins: ['https://shop.example.test'], key: 'Tab' })).toEqual({ ok: false, code: 'origin_not_granted', effect: 'maybe' });
  });
});

describe('chromeBrowserApi.onTabStatus', () => {
  it('reports the loading status of that tab only, until it is stopped', () => {
    const listeners = new Set<(tabId: number, change: { status?: string; url?: string }) => void>();
    vi.stubGlobal('chrome', { tabs: { onUpdated: { addListener: (l: never) => listeners.add(l), removeListener: (l: never) => listeners.delete(l) } } });
    const seen: string[] = [];
    const stop = chromeBrowserApi.onTabStatus?.(7, (status) => seen.push(status));
    const emit = (tabId: number, change: { status?: string; url?: string }) => listeners.forEach((listener) => listener(tabId, change));
    emit(7, { status: 'loading' });
    emit(8, { status: 'complete' });
    emit(7, { url: 'https://shop.example.test/next' });
    emit(7, { status: 'complete' });
    expect(seen).toEqual(['loading', 'complete']);
    stop?.();
    expect(listeners.size).toBe(0);
    emit(7, { status: 'loading' });
    expect(seen).toEqual(['loading', 'complete']);
  });
});
