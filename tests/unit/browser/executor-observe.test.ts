/**
 * The `observe` action in the executor: checked like a snapshot before the page is read and again
 * for the page that was read, bound to the command, and never trusted afterwards.
 */
import type { DriverRequest, DriverResponse } from '@/browser/adapters/page-driver';
import { OBSERVE_DEFAULT_ELEMENTS } from '@/browser/limits';
import { stateHash } from '@/browser/observation-result';
import { actionResultSchemas, type ActionResult, type BrowserCommand } from '@/browser/protocol';
import { opsOf, setup as baseSetup, type SetupOptions } from './executor-harness';
import { AGENT_ID, command, DEVICE_ID, grant, GRANT_ID, ORIGIN, OTHER_AGENT_ID } from './fixtures';

type ObserveCommand = Extract<BrowserCommand, { action: 'observe' }>;
type ObserveResult = ActionResult['observe'];
const observe = (params: Partial<ObserveCommand['params']> = {}, overrides: Partial<ObserveCommand> = {}) => command('observe', { tab: 't1', ...params }, overrides);
const ELEMENT = { ref: 'e1', role: 'button', name: 'Next', visible: true, enabled: true, editable: false, sensitive: false } as const;
const observed = (url = `${ORIGIN}/cart`): DriverResponse => ({ ok: true, op: 'observe', elements: [ELEMENT], truncated: false, frames: 0, url, title: 'Cart' });

/** A page that answers an observation, a lookup and a click. */
const page = (url?: string) => (request: DriverRequest): DriverResponse => {
  if (request.op === 'observe') return observed(url);
  if (request.op === 'describe') return { ok: true, op: 'describe', role: 'button', name: 'Next', sensitive: false, editable: false };
  return { ok: true, op: request.op } as DriverResponse;
};
/** Observations negotiated and turned on, unless the test says otherwise. */
const setup = (options: SetupOptions = {}) => baseSetup({ observation: true, page: page(), ...options });

async function result(run: { promise: Promise<unknown> }): Promise<ObserveResult> {
  return actionResultSchemas.observe.parse(await run.promise);
}

describe('observe', () => {
  it('answers with the typed elements, bound to the device, grant, agent and tab of the command', async () => {
    const t = setup();
    t.ownTab();
    const observation = await result(t.run(observe()));
    expect(observation).toMatchObject({
      schema: 'structured_observation_v2',
      binding: { device_id: DEVICE_ID, grant_id: GRANT_ID, agent_id: AGENT_ID, tab: 't1' },
      tab: 't1',
      url: `${ORIGIN}/cart`,
      origin: ORIGIN,
      title: 'Cart',
      engine: 'standard',
      elements: [ELEMENT],
      truncated: false,
      frames: 0,
    });
    expect(observation.generation).toBe(t.tabs.get('t1')?.generation);
    expect(observation.state_hash).toBe(await stateHash('standard', { url: `${ORIGIN}/cart`, title: 'Cart', elements: [ELEMENT], truncated: false, frames: 0 }));
    expect(t.pageCalls).toEqual([{ op: 'observe', origins: [ORIGIN], generation: observation.generation, maxElements: OBSERVE_DEFAULT_ELEMENTS }]);
  });

  it('passes the element limit it was asked for', async () => {
    const t = setup();
    t.ownTab();
    await result(t.run(observe({ max_elements: 20 })));
    expect(t.pageCalls[0]).toMatchObject({ op: 'observe', maxElements: 20 });
  });

  it('names the engine whose refs it hands out', async () => {
    const t = setup({ engine: 'cdp' });
    t.ownTab();
    expect((await result(t.run(observe()))).engine).toBe('advanced');
  });

  it('hands out refs of the generation a click then has to quote', async () => {
    const t = setup();
    t.ownTab();
    const observation = await result(t.run(observe()));
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: observation.generation })).promise).resolves.toMatchObject({ tab: 't1' });
    await expect(t.run(command('click', { tab: 't1', ref: 'e1', generation: observation.generation + 1 })).promise).rejects.toMatchObject({ code: 'stale_ref' });
  });

  it('starts a new generation and reads again when the page changed too much', async () => {
    let calls = 0;
    const t = setup({ page: () => ((calls += 1) === 1 ? { ok: false, code: 'stale_ref' } : observed()) });
    t.ownTab();
    const before = t.tabs.get('t1')?.generation as number;
    const observation = await result(t.run(observe()));
    expect(observation.generation).toBe(before + 1);
    expect(t.pageCalls.map((call) => (call as Extract<DriverRequest, { op: 'observe' }>).generation)).toEqual([before, before + 1]);
  });

  it.each([
    ['a paused device', (t: ReturnType<typeof setup>) => t.setControl('paused'), 'device_paused'],
    ['a stopped device', (t: ReturnType<typeof setup>) => t.setControl('stopped'), 'device_paused'],
    ['a revoked grant', (t: ReturnType<typeof setup>) => t.setGrant(grant({ revoked_at: new Date().toISOString() })), 'grant_revoked'],
    ['an expired grant', (t: ReturnType<typeof setup>) => t.setGrant(grant({ expires_at: '2020-01-01T00:00:00Z' })), 'grant_expired'],
    ['no grant', (t: ReturnType<typeof setup>) => t.setGrant(undefined), 'no_grant'],
    ['a grant without reading', (t: ReturnType<typeof setup>) => t.setGrant(grant({ capabilities: ['browser.control'] })), 'capability_not_granted'],
    ['a grant for another agent', (t: ReturnType<typeof setup>) => t.setGrant(grant({ agent_ids: [OTHER_AGENT_ID] })), 'no_grant'],
    ['a grant for another site', (t: ReturnType<typeof setup>) => t.setGrant(grant({ origins: ['https://other.example.test'] })), 'origin_not_granted'],
    ['a tab that left the grant', (t: ReturnType<typeof setup>) => void (t.browserTabs.get(7)!.url = 'https://evil.example.test/'), 'origin_not_granted'],
    ['a closed tab', (t: ReturnType<typeof setup>) => void t.browserTabs.delete(7), 'tab_closed'],
    ['a tab the person is using', (t: ReturnType<typeof setup>) => void t.tabs.lease('t1'), 'busy'],
  ])('reads nothing under %s', async (_what, change, code) => {
    const t = setup();
    t.ownTab();
    change(t);
    await expect(t.run(observe()).promise).rejects.toMatchObject({ code });
    expect(opsOf(t.pageCalls)).toEqual([]);
  });

  it('reads nothing from a tab of another grant', async () => {
    const t = setup();
    await expect(t.run(observe()).promise).rejects.toMatchObject({ code: 'tab_not_owned' });
    expect(opsOf(t.pageCalls)).toEqual([]);
  });

  it('does not report a page outside the grant, even when it was read (a redirect during the read)', async () => {
    const t = setup({ page: page('https://evil.example.test/login') });
    t.ownTab();
    await expect(t.run(observe()).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
  });

  it('reports a page-side refusal by its code', async () => {
    const t = setup({ page: () => ({ ok: false, code: 'origin_not_granted' }) });
    t.ownTab();
    await expect(t.run(observe()).promise).rejects.toMatchObject({ code: 'origin_not_granted' });
  });

  it('is a read: it never marks the command as having touched the page, and lets go of the tab', async () => {
    const t = setup();
    t.ownTab();
    const run = t.run(observe());
    await run.promise;
    expect(run.context.sideEffect).toBe(false);
    await expect(t.run(observe()).promise).resolves.toBeDefined();
  });

  it('runs only when the connection negotiated observations and the person has them on', async () => {
    const t = setup({ observation: false });
    t.ownTab();
    await expect(t.run(observe()).promise).rejects.toMatchObject({ code: 'unsupported_capability' });
    expect(opsOf(t.pageCalls)).toEqual([]);
  });

  it('under a shared-tab grant observes only that tab', async () => {
    const handle = 's_0123456789abcdefghijkl';
    const t = setup({ grant: grant({ tab: handle }) });
    t.browserTabs.set(7, { id: 7, url: `${ORIGIN}/cart`, title: 'Cart', status: 'complete', active: true });
    t.tabs.add(7, GRANT_ID, AGENT_ID, { handle, shared: true });
    await expect(t.run(observe({ tab: handle }, { grant_tab: handle, grant_origin: ORIGIN })).promise).resolves.toMatchObject({ tab: handle, binding: { tab: handle } });
    await expect(t.run(observe({ tab: 't1' }, { grant_tab: handle, grant_origin: ORIGIN })).promise).rejects.toMatchObject({ code: 'tab_not_owned' });
    await expect(t.run(observe({ tab: handle })).promise).rejects.toMatchObject({ code: 'tab_not_owned' });
  });
});
