import type { DriverErrorCode, DriverRequest, DriverResponse } from '@/browser/adapters/page-driver';
import type { BrowserApi } from '@/browser/chrome-api';
import { EngineRouter, type AdvancedEngine, type DebuggerPrefs } from '@/browser/engine-router';
import { ORIGIN } from './fixtures';

const origins = [ORIGIN];

function setup(options: { prefs?: DebuggerPrefs; attach?: DriverErrorCode | null; withCdp?: boolean } = {}) {
  const log: string[] = [];
  const answer = (engine: string, request: DriverRequest): DriverResponse => {
    log.push(`${engine}:${request.op}`);
    if (request.op === 'snapshot') return { ok: true, op: 'snapshot', text: engine, url: `${ORIGIN}/`, title: '' };
    if (request.op === 'screenshot') return engine === 'cdp' ? { ok: true, op: 'screenshot', data: 'x' } : { ok: false, code: 'unsupported_capability' };
    return { ok: true, op: request.op } as DriverResponse;
  };
  const standard: BrowserApi = {
    createTab: async () => 1,
    updateTab: async () => undefined,
    removeTab: async () => undefined,
    getTab: async () => null,
    hasHostPermission: async () => true,
    history: vi.fn(async () => true),
    run: async (_tabId, request) => answer('standard', request),
  };
  let attach: DriverErrorCode | null = options.attach ?? null;
  let policy: DriverErrorCode | null = null;
  const cdp: AdvancedEngine = {
    attachedTabs: [],
    prepare: vi.fn(async () => attach),
    policy: vi.fn(async () => policy),
    run: vi.fn(async (_tabId: number, request: DriverRequest) => (attach ? { ok: false, code: attach } : answer('cdp', request)) as DriverResponse),
    release: vi.fn(async () => undefined),
    forget: vi.fn(),
    forceDetach: vi.fn(async () => undefined),
    detachAll: vi.fn(async () => undefined),
    isDispatching: () => false,
  };
  let prefs: DebuggerPrefs = options.prefs ?? { enabled: true, fallback: true };
  const router = new EngineRouter(standard, () => prefs, options.withCdp === false ? undefined : cdp);
  return {
    router,
    standard,
    log,
    cdp,
    setPrefs: (next: DebuggerPrefs) => (prefs = next),
    setAttach: (code: DriverErrorCode | null) => (attach = code),
    setPolicy: (code: DriverErrorCode | null) => (policy = code),
  };
}

describe('EngineRouter', () => {
  it('uses Standard for everything when the debugger is off, and never screenshots', async () => {
    const t = setup({ prefs: { enabled: false, fallback: true } });
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    await t.router.run(1, { op: 'click', origins, generation: 1, ref: 'e1' });
    await expect(t.router.run(1, { op: 'screenshot', origins })).resolves.toEqual({ ok: false, code: 'unsupported_capability' });
    expect(t.log).toEqual(['standard:snapshot', 'standard:click']);
    expect(t.cdp.prepare).not.toHaveBeenCalled();
  });

  it('has no Advanced engine in a Standard build', async () => {
    const t = setup({ withCdp: false });
    expect(t.router.advancedAvailable).toBe(false);
    await expect(t.router.run(1, { op: 'screenshot', origins })).resolves.toEqual({ ok: false, code: 'unsupported_capability' });
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    expect(t.log).toEqual(['standard:snapshot']);
  });

  it('sends ref actions to the engine whose snapshot handed out the refs', async () => {
    const t = setup();
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    await t.router.run(1, { op: 'click', origins, generation: 1, ref: 'e1' });
    // Scrolling the window and waiting for text or a quiet page stay with the page script.
    await t.router.run(1, { op: 'scroll', origins, direction: 'down', amount: 'page' });
    await t.router.run(1, { op: 'waitFor', origins, id: 'w1', until: 'text', text: 'x', timeoutMs: 100 });
    await t.router.run(1, { op: 'waitFor', origins, id: 'w2', until: 'dom_idle', timeoutMs: 100 });
    await t.router.run(1, { op: 'waitCancel', origins, id: 'w1' });
    expect(t.log).toEqual(['cdp:snapshot', 'cdp:click', 'standard:scroll', 'standard:waitFor', 'standard:waitFor', 'standard:waitCancel']);
  });

  it('sends hover, select, extract and a scroll or wait that names a ref to the engine of that ref', async () => {
    const refRequests = (): DriverRequest[] => [
      { op: 'hover', origins, generation: 1, ref: 'e1' },
      { op: 'select', origins, generation: 1, ref: 'e1', label: 'Viet Nam' },
      { op: 'extract', origins, generation: 1, ref: 'e1', kind: 'text', maxChars: 100 },
      { op: 'scroll', origins, direction: 'down', amount: 'page', ref: 'e1', generation: 1 },
      { op: 'waitFor', origins, id: 'w1', until: 'ref_visible', ref: 'e1', generation: 1, timeoutMs: 100 },
    ];
    const advanced = setup();
    await advanced.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    for (const request of refRequests()) await advanced.router.run(1, request);
    expect(advanced.log).toEqual(['cdp:snapshot', 'cdp:hover', 'cdp:select', 'cdp:extract', 'cdp:scroll', 'cdp:waitFor']);

    const standard = setup({ prefs: { enabled: false, fallback: true } });
    await standard.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    for (const request of refRequests()) await standard.router.run(1, request);
    expect(standard.log).toEqual(['standard:snapshot', 'standard:hover', 'standard:select', 'standard:extract', 'standard:scroll', 'standard:waitFor']);
  });

  it('makes debugger refs stale for the new ref actions once the debugger is turned off', async () => {
    const t = setup();
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    t.setPrefs({ enabled: false, fallback: true });
    await expect(t.router.run(1, { op: 'hover', origins, generation: 1, ref: 'e1' })).resolves.toEqual({ ok: false, code: 'stale_ref' });
    await expect(t.router.run(1, { op: 'extract', origins, generation: 1, ref: 'e1', kind: 'links', maxChars: 100 })).resolves.toEqual({ ok: false, code: 'stale_ref' });
    await expect(t.router.run(1, { op: 'scroll', origins, direction: 'into_view', amount: 'page', ref: 'e1', generation: 1 })).resolves.toEqual({ ok: false, code: 'stale_ref' });
    expect(t.log).toEqual(['cdp:snapshot']);
  });

  it('moves through history with Chrome, whichever engine is on', async () => {
    const t = setup();
    await expect(t.router.history(1, 'back')).resolves.toBe(true);
    expect(t.standard.history).toHaveBeenCalledWith(1, 'back');
  });

  it('makes refs stale when the engine changes within a generation', async () => {
    const t = setup({ prefs: { enabled: false, fallback: true } });
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    t.setPrefs({ enabled: true, fallback: true });
    await expect(t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 })).resolves.toEqual({ ok: false, code: 'stale_ref' });
    await expect(t.router.run(1, { op: 'snapshot', origins, generation: 2, maxChars: 100 })).resolves.toMatchObject({ ok: true, text: 'cdp' });
    // Turned off again: debugger refs are not resolved by the page script.
    t.setPrefs({ enabled: false, fallback: true });
    await expect(t.router.run(1, { op: 'click', origins, generation: 2, ref: 'e1' })).resolves.toEqual({ ok: false, code: 'stale_ref' });
    expect(t.log).not.toContain('standard:click');
  });

  it('falls back to Standard when the debugger cannot attach and fallback is allowed', async () => {
    const t = setup({ attach: 'debugger_unavailable' });
    await expect(t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 })).resolves.toMatchObject({ ok: true, text: 'standard' });
    await t.router.run(1, { op: 'press', origins, key: 'Tab' });
    expect(t.log).toEqual(['standard:snapshot', 'standard:press']);
  });

  it('answers debugger_unavailable without fallback, and for screenshots always', async () => {
    const t = setup({ prefs: { enabled: true, fallback: false }, attach: 'debugger_unavailable' });
    await expect(t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 })).resolves.toEqual({ ok: false, code: 'debugger_unavailable' });
    await expect(t.router.run(1, { op: 'press', origins, key: 'Tab' })).resolves.toEqual({ ok: false, code: 'debugger_unavailable' });
    t.setPrefs({ enabled: true, fallback: true });
    await expect(t.router.run(1, { op: 'screenshot', origins })).resolves.toEqual({ ok: false, code: 'debugger_unavailable' });
    expect(t.log).toEqual([]);
  });

  it('asks for a new snapshot when the debugger is lost before a click on its refs', async () => {
    const t = setup();
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    t.setAttach('debugger_unavailable');
    await expect(t.router.run(1, { op: 'describe', origins, generation: 1, ref: 'e1' })).resolves.toEqual({ ok: false, code: 'stale_ref' });
  });

  it('sends a click-or-describe to the engine of its refs, and asks for a new snapshot only while nothing was clicked', async () => {
    const t = setup();
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    await t.router.run(1, { op: 'clickOrDescribe', origins, generation: 1, ref: 'e1' });
    expect(t.log).toEqual(['cdp:snapshot', 'cdp:clickOrDescribe']);
    // The debugger is lost before any input: Standard refs after a new snapshot.
    t.setAttach('debugger_unavailable');
    await expect(t.router.run(1, { op: 'clickOrDescribe', origins, generation: 1, ref: 'e1' })).resolves.toEqual({ ok: false, code: 'stale_ref' });
    // Lost after the mouse went down: the click may have happened, which a new snapshot must not hide.
    vi.mocked(t.cdp.run).mockResolvedValueOnce({ ok: false, code: 'debugger_unavailable', effect: 'maybe' });
    await expect(t.router.run(1, { op: 'clickOrDescribe', origins, generation: 1, ref: 'e1' })).resolves.toEqual({ ok: false, code: 'debugger_unavailable', effect: 'maybe' });
    // Refs the page script handed out never reach the debugger.
    const standard = setup({ prefs: { enabled: false, fallback: true } });
    await standard.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    await standard.router.run(1, { op: 'clickOrDescribe', origins, generation: 1, ref: 'e1' });
    expect(standard.log).toEqual(['standard:snapshot', 'standard:clickOrDescribe']);
  });

  it('passes tab status listening on to the browser, and does without it when there is none', () => {
    const stop = vi.fn();
    const onTabStatus = vi.fn(() => stop);
    const listener = vi.fn();
    const withEvents = new EngineRouter({ ...setup().standard, onTabStatus }, () => ({ enabled: false, fallback: false }));
    withEvents.onTabStatus(4, listener)();
    expect(onTabStatus).toHaveBeenCalledWith(4, listener);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(() => setup().router.onTabStatus(4, listener)()).not.toThrow();
  });

  it('does not fall back once the command was cancelled or the policy now refuses', async () => {
    const t = setup({ attach: 'debugger_unavailable' });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(t.router.run(1, { op: 'press', origins, key: 'Enter' }, cancelled.signal)).resolves.toEqual({ ok: false, code: 'cancelled' });
    await expect(t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 }, cancelled.signal)).resolves.toEqual({ ok: false, code: 'cancelled' });
    for (const code of ['device_paused', 'grant_revoked', 'grant_expired'] as const) {
      t.setPolicy(code);
      await expect(t.router.run(1, { op: 'press', origins, key: 'Enter' })).resolves.toEqual({ ok: false, code });
      await expect(t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 })).resolves.toEqual({ ok: false, code });
    }
    expect(t.log).toEqual([]);
    // A real conflict under a still-valid policy does fall back.
    t.setPolicy(null);
    await t.router.run(1, { op: 'press', origins, key: 'Tab' }, new AbortController().signal);
    expect(t.log).toEqual(['standard:press']);
  });

  it('never falls back on a policy refusal', async () => {
    const t = setup({ attach: 'grant_revoked' });
    await expect(t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 })).resolves.toEqual({ ok: false, code: 'grant_revoked' });
    expect(t.log).toEqual([]);
  });

  it('reads text and digests for a postcondition check with the page script, and never attaches for Standard refs', async () => {
    const t = setup({ prefs: { enabled: false, fallback: true } });
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    t.setPrefs({ enabled: true, fallback: true });
    await t.router.run(1, { op: 'qgpObserve', origins, generation: 1, items: [{ kind: 'target', ref: 'e1' }, { kind: 'digest' }] });
    expect(t.log).toEqual(['standard:snapshot', 'standard:qgpObserve']);
    expect(t.cdp.run).not.toHaveBeenCalled();
    expect(t.cdp.prepare).not.toHaveBeenCalled();
  });

  it('reads the state of a debugger ref through the debugger, and text through the page script', async () => {
    const t = setup();
    const seen = { standard: [{ kind: 'target', found: 'stale' }, { kind: 'text', found: true }, { kind: 'value', found: 'stale' }], cdp: [{ kind: 'target', found: 'yes', visible: true, enabled: false, checked: null, expanded: null }, { kind: 'text', found: null }, { kind: 'value', found: 'yes', value: 'Ada' }] };
    t.standard.run = async (_tabId, request) => (request.op === 'qgpObserve' ? { ok: true, op: 'qgpObserve', url: `${ORIGIN}/`, layout: '0a1b2c3d', observations: seen.standard } : { ok: true, op: request.op }) as never;
    (t.cdp.run as ReturnType<typeof vi.fn>).mockImplementation(async (_tabId: number, request: { op: string }) => (request.op === 'qgpObserve' ? { ok: true, op: 'qgpObserve', url: `${ORIGIN}/`, layout: '', observations: seen.cdp } : { ok: true, op: 'snapshot', text: 'cdp', url: `${ORIGIN}/`, title: '' }));
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    const items = [{ kind: 'target' as const, ref: 'e1' }, { kind: 'text' as const, text: 'Saved' }, { kind: 'value' as const, ref: 'e2' }];
    await expect(t.router.run(1, { op: 'qgpObserve', origins, generation: 1, items })).resolves.toEqual({ ok: true, op: 'qgpObserve', url: `${ORIGIN}/`, layout: '0a1b2c3d', observations: [seen.cdp[0], seen.standard[1], seen.cdp[2]] });

    // The debugger cannot answer (DevTools took it): the ref is unreadable, never guessed from the page script.
    (t.cdp.run as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ ok: false, code: 'debugger_unavailable' }));
    await expect(t.router.run(1, { op: 'qgpObserve', origins, generation: 1, items })).resolves.toMatchObject({ observations: [{ kind: 'target', found: 'unreadable' }, seen.standard[1], { kind: 'value', found: 'unreadable' }] });

    // Turned off since: the debugger is not used for a check either, and the page script does not know its refs.
    t.setPrefs({ enabled: false, fallback: true });
    (t.cdp.run as ReturnType<typeof vi.fn>).mockClear();
    await expect(t.router.run(1, { op: 'qgpObserve', origins, generation: 1, items })).resolves.toMatchObject({ observations: seen.standard });
    expect(t.cdp.run).not.toHaveBeenCalled();
  });

  it('forgets a tab and lets the debugger go', async () => {
    const t = setup();
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    await t.router.forget(1);
    expect(t.cdp.forget).toHaveBeenCalledWith(1);
    expect(t.cdp.release).toHaveBeenCalledWith(1);
    expect(t.router.engineFor(1, 1)).toBe('standard');
  });
});

describe('EngineRouter: what a box on a screenshot names', () => {
  const locate = { op: 'locate', origins, generation: 1, box: { left: 10, top: 140, right: 110, bottom: 150 }, view: { width: 800, height: 600, scrollX: 0, scrollY: 0 } } as const;

  it('is looked up by the debugger, for refs its own snapshot handed out', async () => {
    const t = setup();
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    await t.router.run(1, locate);
    expect(t.log).toEqual(['cdp:snapshot', 'cdp:locate']);
  });

  it('is never looked up without the debugger, and never by the page script', async () => {
    const off = setup({ prefs: { enabled: false, fallback: true } });
    await off.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    await expect(off.router.run(1, locate)).resolves.toEqual({ ok: false, code: 'unsupported_capability' });
    expect(off.log).toEqual(['standard:snapshot']);

    const standard = setup({ withCdp: false });
    await expect(standard.router.run(1, locate)).resolves.toEqual({ ok: false, code: 'unsupported_capability' });
    expect(standard.log).toEqual([]);
  });

  it('answers stale when the refs of that generation came from the page script, or from no snapshot at all', async () => {
    const t = setup({ attach: 'debugger_unavailable' });
    // The debugger could not attach: the snapshot fell back to Standard refs.
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    t.setAttach(null);
    await expect(t.router.run(1, locate)).resolves.toEqual({ ok: true, op: 'locate', outcome: 'stale_capture' });
    await expect(t.router.run(1, { ...locate, generation: 2 })).resolves.toEqual({ ok: true, op: 'locate', outcome: 'stale_capture' });
    expect(t.log).toEqual(['standard:snapshot']);

    const fresh = setup();
    await expect(fresh.router.run(1, locate)).resolves.toEqual({ ok: true, op: 'locate', outcome: 'stale_capture' });
    expect(fresh.log).toEqual([]);
  });

  it('passes on the debugger refusing, without falling back', async () => {
    const t = setup();
    await t.router.run(1, { op: 'snapshot', origins, generation: 1, maxChars: 100 });
    t.setAttach('debugger_unavailable');
    await expect(t.router.run(1, locate)).resolves.toEqual({ ok: false, code: 'debugger_unavailable' });
    expect(t.log).not.toContain('standard:locate');
  });
});
