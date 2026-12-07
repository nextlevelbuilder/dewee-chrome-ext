import { dispatchRuntime, isRuntimeMissing, registerRuntime, RUNTIME_FILES, RUNTIME_SLOT } from '@/browser/page-runtime';
import type { PageRequest } from '@/browser/snapshot';
import pageRuntime from '@/entrypoints/page-runtime';
import webmcpRuntime from '@/entrypoints/webmcp-runtime';

const holder = globalThis as unknown as Record<string, unknown>;

beforeEach(() => {
  delete holder[RUNTIME_SLOT];
  delete holder.__deweeBrowserControl;
  document.body.innerHTML = '';
  // jsdom has no layout: give every element a box.
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('dispatchRuntime', () => {
  it('answers "missing" and runs nothing until the document loaded that runtime', () => {
    const missing = dispatchRuntime(RUNTIME_SLOT, 'page', { op: 'watch', origins: [location.origin] });
    expect(missing).toEqual({ runtimeMissing: true });
    expect(isRuntimeMissing(missing)).toBe(true);
    // One runtime being loaded does not stand in for another.
    registerRuntime('webmcp', () => 'webmcp ran');
    expect(isRuntimeMissing(dispatchRuntime(RUNTIME_SLOT, 'page', {}))).toBe(true);
    expect(dispatchRuntime(RUNTIME_SLOT, 'webmcp', {})).toBe('webmcp ran');
  });

  it('is self-contained: executeScript serializes its source, so it may use its arguments only', () => {
    // Rebuilt from its source alone, as Chrome does, it still finds the registered runtime.
    const source = dispatchRuntime.toString();
    for (const name of ['RUNTIME_SLOT', 'RUNTIME_FILES', 'isRuntimeMissing', 'registerRuntime']) expect(source).not.toContain(name);
    registerRuntime('page', (request: { n: number }) => request.n + 1);
    expect(dispatchRuntime(RUNTIME_SLOT, 'page', { n: 41 })).toBe(42);
  });

  it('does not take a page result for the "missing" answer', () => {
    for (const value of [undefined, null, 'runtimeMissing', { ok: false, code: 'internal' }, { runtimeMissing: false }]) expect(isRuntimeMissing(value)).toBe(false);
  });
});

describe('bundled page scripts', () => {
  it('names one extension file per runtime', () => {
    expect(RUNTIME_FILES).toEqual({ page: 'page-runtime.js', webmcp: 'webmcp-runtime.js', context: 'page-context-runtime.js', overlay: 'overlay-runtime.js' });
  });

  it('page-runtime registers the page script, reached through the dispatcher', () => {
    document.body.innerHTML = '<button>Save</button><input type="password" name="pw" value="hunter2" />';
    void pageRuntime.main();
    const request: PageRequest = { op: 'snapshot', origins: [location.origin], generation: 1, maxChars: 2_000 };
    const response = dispatchRuntime(RUNTIME_SLOT, 'page', request) as { ok: boolean; text?: string };
    expect(response.ok).toBe(true);
    expect(response.text).toContain('value=[redacted]');
    expect(response.text).not.toContain('hunter2');
  });

  it('webmcp-runtime registers the WebMCP runner, which still checks the grant origin itself', async () => {
    void webmcpRuntime.main();
    const denied = await dispatchRuntime(RUNTIME_SLOT, 'webmcp', { op: 'webmcpDiscover', origins: ['https://other.example'] });
    expect(denied).toEqual({ ok: false, code: 'origin_not_granted', message: 'The page origin is not in the grant' });
    const absent = await dispatchRuntime(RUNTIME_SLOT, 'webmcp', { op: 'webmcpDiscover', origins: [location.origin] });
    expect(absent).toMatchObject({ ok: true, op: 'webmcpDiscover', available: false, tools: [] });
  });
});
