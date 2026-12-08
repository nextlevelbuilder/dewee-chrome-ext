/**
 * Action checks (QGP) through the whole session: negotiation at attach, the legacy fallback, a
 * command's verification, at-most-once, enforce, the read-only reconcile, visual evidence and what
 * the side panel is told.
 */
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { writeCredential } from '@/auth/credential-store';
import type { AdvancedEngine } from '@/browser/engine-router';
import type { DriverRequest, DriverResponse } from '@/browser/adapters/page-driver';
import type { BrowserApi, TabInfo } from '@/browser/chrome-api';
import type { ObserveItem, Observation } from '@/browser/qgp/observe';
import { qgpReportSchema, type QgpReport } from '@/browser/qgp/contract';
import { BrowserSession, deviceKey, grantsKey } from '@/browser/session';
import { defaultSettings, loadSettings, saveSettings, withQgpPref, withSelectedWorkspace, type Profile } from '@/shared/settings';
import { DEVICE_ID, grant, GRANT_ID, NOW, ORIGIN, payload } from './fixtures';
import { FakeSocket, flush } from './fake-socket';

const gw: Profile = { id: 'p_gw', name: 'Gateway', kind: 'gateway', origin: 'https://gw.example.test', remember: false };
const unknownField = (field: string) => `params must be an object with only the documented fields: json: unknown field "${field}"`;
const SECRET = 'Order #4821 for Ada Lovelace';

type Answer = { ok: boolean; result?: Record<string, unknown>; error?: { code: string }; qgp?: QgpReport };

/** A page whose state the test moves; `qgpObserve` answers from it, like the page script would. */
function setup(options: { advanced?: boolean; grantExpiresAt?: string } = {}) {
  const tabs = new Map<number, TabInfo>();
  let next = 40;
  /** The worker's clock; a test moves it to let a grant run out. */
  const clock = { now: NOW };
  const page = {
    text: `Checkout ${SECRET}`,
    digest: '0000aaaa',
    layout: '0a1b2c3d',
    /** What a ref check sees; the default is an enabled, visible element. */
    target: { kind: 'target', found: 'yes', visible: true, enabled: true, checked: null, expanded: null } as Observation,
    value: { kind: 'value', found: 'yes', value: '' } as Observation,
    /** Runs when the agent's click reaches the page. */
    onClick: () => undefined as void,
    /** Runs after every look, so a test can move the page between samples. */
    onLook: (_look: number) => undefined as void,
  };
  const calls: DriverRequest[] = [];
  let looks = 0;
  const observation = (item: ObserveItem): Observation => {
    if (item.kind === 'target') return page.target;
    if (item.kind === 'value') return page.value;
    if (item.kind === 'text') return { kind: 'text', found: page.text.includes(item.text) };
    return { kind: 'digest', digest: page.digest };
  };
  const run = async (tabId: number, request: DriverRequest): Promise<DriverResponse> => {
    calls.push(request);
    if (request.op === 'snapshot') return { ok: true, op: 'snapshot', text: '[e1] button "Save"', url: tabs.get(tabId)?.url ?? '', title: 'Shop', ...(request.mode ? { mode: 'interactive' as const } : {}) };
    if (request.op === 'clickOrDescribe' || request.op === 'click') page.onClick();
    if (request.op === 'qgpObserve') {
      const answer: DriverResponse = { ok: true, op: 'qgpObserve', url: tabs.get(tabId)?.url ?? '', layout: page.layout, observations: request.items.map(observation) };
      if (request.items.length) page.onLook((looks += 1));
      return answer;
    }
    if (request.op === 'screenshot') return { ok: true, op: 'screenshot', data: 'aGVsbG8=' } as DriverResponse;
    return { ok: true, op: request.op } as DriverResponse;
  };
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
    run,
    hasHostPermission: async (origin) => origin === ORIGIN,
  };
  const engine: AdvancedEngine = {
    attachedTabs: [],
    prepare: async () => null,
    policy: async () => null,
    run,
    release: async () => undefined,
    forget: () => undefined,
    forceDetach: async () => undefined,
    detachAll: async () => undefined,
    isDispatching: () => false,
  };
  const sockets: FakeSocket[] = [];
  const session = new BrowserSession({
    api,
    action: null,
    cdp: options.advanced ? () => engine : null,
    token: async () => 'key',
    random: () => 0.5,
    now: () => clock.now,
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
  const open = async () => {
    socket().open();
    await flush();
    socket().reply(socket().last('connect'));
    await flush();
  };
  const connect = async () => {
    await session.sync();
    await open();
  };
  const attaches = () => socket().sent.filter((frame) => frame.method === 'browser.device.attach');
  const accept = async (extra: Record<string, unknown> = {}, grants = [grant({ capabilities: ['browser.read', 'browser.control'], ...(options.grantExpiresAt ? { expires_at: options.grantExpiresAt } : {}) })]) => {
    socket().reply(socket().last('browser.device.attach'), { device_id: DEVICE_ID, grants, ...extra });
    await flush();
  };
  const refuse = async (field: string) => {
    socket().refuse(socket().last('browser.device.attach'), 'INVALID_REQUEST', unknownField(field));
    await flush();
  };
  /** Connects to a Gateway that agrees to everything offered. */
  const ready = async () => {
    await connect();
    await accept({ relay_contract: 2, qgp_contract: 1 });
    expect(session.state().connection).toBe('connected');
  };
  const send = (action: Parameters<typeof payload>[0], params: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const frame = { ...payload(action, params), ...extra };
    socket().event('browser.command', frame);
    return frame;
  };
  const results = () => socket().sent.filter((frame) => frame.method === 'browser.command.result');
  const answered = new Set<string>();
  const ackOf = (frame: Record<string, unknown>) => socket().sent.find((f) => f.method === 'browser.command.ack' && f.params.command_id === frame.command_id);
  /** Sends one command, confirms its ack as the Gateway would and waits for the result frame. */
  const command = async (action: Parameters<typeof payload>[0], params: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<Answer> => {
    const before = results().length;
    const frame = send(action, params, extra);
    await vi.waitFor(() => {
      if (results().length > before) return;
      const ack = ackOf(frame);
      if (!ack) throw new Error('no ack yet');
      if (!answered.has(ack.id)) {
        answered.add(ack.id);
        socket().reply(ack);
      }
      throw new Error('no result yet');
    }, { timeout: 8000 });
    const params_ = results().at(-1)?.params as Answer & { command_id: string };
    expect(params_.command_id).toBe(frame.command_id);
    return params_;
  };
  const clicks = () => calls.filter((call) => call.op === 'clickOrDescribe' || call.op === 'click').length;
  return { session, socket, page, calls, connect, open, attaches, accept, refuse, ready, send, command, results, ackOf, clicks, tabs, clock };
}

/** `qgp` on a click, answered at once (no settle time) unless the test asks for one. */
const check = (checks: Record<string, unknown>[], extra: Record<string, unknown> = {}) => ({ qgp: { contract: 1, generation: 1, settle_ms: 0, checks, ...extra } });
const disabled = { id: 'saved', kind: 'target', ref: 'e1', state: 'disabled' };
const click = { tab: 't1', ref: 'e1', generation: 1 };

async function prefer(patch: { mode?: 'inherit' | 'off' | 'observe' | 'enforce'; visual?: 'inherit' | 'off' | 'on' }, workspace?: string) {
  await saveSettings(withQgpPref(await loadSettings(), gw.id, workspace, patch));
}

beforeEach(async () => {
  fakeBrowser.runtime.getManifest = (() => ({ manifest_version: 3, name: 'Dewee', version: '0.1.0' })) as typeof fakeBrowser.runtime.getManifest;
  await writeCredential(gw.id, { kind: 'api_key', apiKey: 'k1' }, false);
  await fakeBrowser.storage.local.set({ [deviceKey(gw.id)]: { device_id: DEVICE_ID, name: 'Chrome' }, [grantsKey(gw.id)]: [GRANT_ID] });
  const base = defaultSettings();
  await saveSettings({ ...base, profiles: [gw], activeProfileId: gw.id, prefs: { ...base.prefs, connectedBrowser: true } });
});

describe('BrowserSession: action checks at attach', () => {
  it('is off by default: the attach is exactly what it was before action checks existed', async () => {
    const t = setup();
    await t.connect();
    expect(t.attaches()[0]?.params).toEqual({ device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1, webmcp_contract: 1, relay_contract: 2, recipe_contract: 1 });
    await t.accept({ relay_contract: 2, qgp_contract: 1 });
    // A Gateway that answers with the field anyway does not turn anything on.
    expect(t.session.state().qgp).toMatchObject({ activation: 'off', negotiated: false, notes: ['default_off'] });
    await t.command('open', { url: `${ORIGIN}/` });
    await expect(t.command('click', click, check([disabled]))).resolves.toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    expect(t.clicks()).toBe(0);
  });

  it('offers the contract last once the person turned checks on', async () => {
    await prefer({ mode: 'observe' });
    const t = setup();
    await t.connect();
    expect(Object.keys(t.attaches()[0]?.params ?? {})).toEqual(['device_id', 'capabilities', 'shared_tab_contract', 'webmcp_contract', 'relay_contract', 'recipe_contract', 'qgp_contract']);
    expect(t.attaches()[0]?.params.qgp_contract).toBe(1);
    await t.accept({ relay_contract: 2, qgp_contract: 1 });
    expect(t.session.state().qgp).toMatchObject({ activation: 'on', enforcement: 'observe', strategy: 'dom', negotiated: true, sources: { activation: 'connection' } });
  });

  it('falls back with today’s Gateway, one unknown field at a time, and then works as before', async () => {
    await prefer({ mode: 'enforce' });
    const t = setup();
    await t.connect();
    // A strict decoder names the first field it does not know: the older one first.
    await t.refuse('relay_contract');
    expect(t.attaches()[1]?.params).toEqual({ device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1, webmcp_contract: 1, qgp_contract: 1 });
    await t.refuse('qgp_contract');
    expect(t.attaches()[2]?.params).toEqual({ device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1, webmcp_contract: 1 });
    await t.accept();
    expect(t.session.state()).toMatchObject({ connection: 'connected', qgp: { activation: 'on', negotiated: false } });

    const opened = await t.command('open', { url: `${ORIGIN}/` });
    expect(opened).toEqual(expect.objectContaining({ ok: true, result: { tab: 't1', url: `${ORIGIN}/`, title: 'Shop' } }));
    const clicked = await t.command('click', click);
    expect(clicked).toMatchObject({ ok: true });
    expect(clicked).not.toHaveProperty('qgp');
    expect(t.calls.map((call) => call.op)).not.toContain('qgpObserve');
    // A command that carries `qgp` anyway is refused whole: it is not run unverified.
    await expect(t.command('click', click, check([disabled]))).resolves.toMatchObject({ ok: false, error: { code: 'unsupported_capability' } });
    expect(t.clicks()).toBe(1);
  });

  it('keeps relay contract 2 with a Gateway that knows it but not action checks', async () => {
    await prefer({ mode: 'observe' });
    const t = setup();
    await t.connect();
    await t.refuse('qgp_contract');
    expect(t.attaches()[1]?.params).toEqual({ device_id: DEVICE_ID, capabilities: ['standard'], shared_tab_contract: 1, webmcp_contract: 1, relay_contract: 2, recipe_contract: 1 });
    await t.accept({ relay_contract: 2 });
    expect(t.session.state().qgp.negotiated).toBe(false);
    await expect(t.command('open', { url: `${ORIGIN}/`, return_snapshot: 'interactive' })).resolves.toMatchObject({ ok: true, result: { snapshot_mode: 'interactive' } });
  });

  it('does not take another contract version for agreement', async () => {
    await prefer({ mode: 'observe' });
    const t = setup();
    await t.connect();
    await t.accept({ relay_contract: 2, qgp_contract: 2 });
    expect(t.session.state().qgp.negotiated).toBe(false);
  });

  it('attaches again when the person turns checks on or off, so nothing negotiated outlives the setting', async () => {
    const t = setup();
    await t.ready();
    const first = t.socket();
    await expect(t.session.handleRequest({ type: 'browser.qgp', level: 'connection', mode: 'observe' })).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(t.socket()).not.toBe(first));
    await t.open();
    expect(t.attaches()[0]?.params.qgp_contract).toBe(1);
    await t.accept({ relay_contract: 2, qgp_contract: 1 });
    expect(t.session.state().qgp).toMatchObject({ activation: 'on', negotiated: true });

    // Observe to enforce is the same contract: the connection stays.
    const second = t.socket();
    await t.session.handleRequest({ type: 'browser.qgp', level: 'connection', mode: 'enforce' });
    await flush();
    expect(t.socket()).toBe(second);
    expect(t.session.state().qgp.enforcement).toBe('enforce');

    // Off is the kill switch: commands that carry `qgp` are refused at once, before the new attach.
    await t.session.handleRequest({ type: 'browser.qgp', level: 'connection', mode: 'off' });
    expect(t.session.state().qgp).toMatchObject({ activation: 'off', negotiated: false, notes: ['explicit_off'] });
    await vi.waitFor(() => expect(t.socket()).not.toBe(second));
    await t.open();
    expect(t.attaches()[0]?.params).not.toHaveProperty('qgp_contract');
  });

  it('lets the selected workspace override the connection, and an explicit off stay off', async () => {
    await saveSettings(withSelectedWorkspace(await loadSettings(), gw.id, 'ws-1'));
    await prefer({ mode: 'enforce', visual: 'on' });
    await prefer({ mode: 'off' }, 'ws-1');
    const t = setup();
    await t.connect();
    expect(t.attaches()[0]?.params).not.toHaveProperty('qgp_contract');
    expect(t.session.state().qgp).toMatchObject({ activation: 'off', connection: { mode: 'enforce', visual: 'on' }, workspace: { mode: 'off', visual: 'inherit' }, sources: { activation: 'workspace' }, notes: ['explicit_off'] });
    await expect(t.session.handleRequest({ type: 'browser.qgp', level: 'workspace', mode: 'inherit' })).resolves.toEqual({ ok: true });
    expect(t.session.state().qgp).toMatchObject({ activation: 'on', enforcement: 'enforce', sources: { activation: 'connection' } });
  });

  it('has no workspace level without a selected workspace', async () => {
    const t = setup();
    await t.connect();
    expect(t.session.state().qgp.workspace).toBeNull();
    await expect(t.session.handleRequest({ type: 'browser.qgp', level: 'workspace', mode: 'observe' })).resolves.toEqual({ ok: false, code: 'invalid_request' });
  });
});

describe('BrowserSession: checking an action', () => {
  const started = async (mode: 'observe' | 'enforce' = 'observe', options: { advanced?: boolean; visual?: boolean; grantExpiresAt?: string } = {}) => {
    await prefer({ mode, ...(options.visual ? { visual: 'on' as const } : {}) });
    const t = setup(options);
    await t.ready();
    if (options.advanced) {
      // Turning the debugger on announces the new capabilities with another attach on the same socket.
      const done = t.session.handleRequest({ type: 'browser.advanced', enabled: true, fallback: true });
      await flush();
      await t.accept({ relay_contract: 2, qgp_contract: 1 });
      await expect(done).resolves.toEqual({ ok: true });
    }
    await t.command('open', { url: `${ORIGIN}/` });
    return t;
  };

  it('confirms an effect the page shows as state, and says so apart from the result', async () => {
    const t = await started();
    t.page.onClick = () => void (t.page.target = { ...t.page.target, enabled: false } as Observation);
    const answer = await t.command('click', click, check([disabled]));
    expect(answer).toMatchObject({
      ok: true,
      result: { tab: 't1' },
      qgp: {
        contract: 1,
        execution: 'succeeded',
        verdict: 'pass',
        reason: 'all_required_passed',
        enforcement: 'observe',
        strategy: 'dom',
        evidence_level: 'state',
        checks: [{ id: 'saved', kind: 'target', status: 'pass', reason: 'matched', evidence: 'dom_state' }],
        samples: 1,
        visual: { status: 'not_requested' },
        next: 'none',
        subject: { device_id: DEVICE_ID, grant_id: GRANT_ID, action: 'click', class: 'interact', tab: 't1', origin: ORIGIN },
      },
    });
    expect(qgpReportSchema.safeParse(answer.qgp).success).toBe(true);
    expect(t.clicks()).toBe(1);
  });

  it('reports a click that changed nothing as failed, without clicking again', async () => {
    const t = await started();
    const answer = await t.command('click', click, check([disabled, { id: 'moved', kind: 'changed' }]));
    // The action ran; that is all `ok` says.
    expect(answer).toMatchObject({ ok: true, qgp: { execution: 'succeeded', verdict: 'fail', reason: 'required_failed', next: 'human_review' } });
    expect(answer.qgp?.checks).toEqual([
      { id: 'saved', kind: 'target', status: 'fail', reason: 'not_matched', evidence: 'dom_state' },
      { id: 'moved', kind: 'changed', status: 'fail', reason: 'not_matched', evidence: 'dom_state' },
    ]);
    expect(t.clicks()).toBe(1);
  });

  it('does not take a success message for a saved change', async () => {
    const t = await started();
    t.page.onClick = () => void (t.page.text = 'Saved successfully');
    const answer = await t.command('click', click, check([{ id: 'toast', kind: 'text', text: 'Saved', present: true }]));
    expect(answer).toMatchObject({ ok: true, qgp: { verdict: 'inconclusive', reason: 'text_only_evidence', evidence_level: 'text', next: 'reconcile_read_only' } });
    // With state behind it the same message is fine.
    t.page.onClick = () => void (t.page.target = { ...t.page.target, enabled: false } as Observation);
    const backed = await t.command('click', { ...click, generation: answer.qgp?.subject.generation_after ?? 1 }, check([{ id: 'toast', kind: 'text', text: 'Saved', present: true }, disabled], { generation: answer.qgp?.subject.generation_after ?? 1 }));
    expect(backed.qgp).toMatchObject({ verdict: 'pass', evidence_level: 'state' });
  });

  it('waits for a page that updates a moment later, within the time the command gave', async () => {
    const t = await started();
    t.page.onLook = (look) => {
      // The first look is the one before the action; the page settles after two more.
      if (look === 3) t.page.target = { ...t.page.target, enabled: false } as Observation;
    };
    const answer = await t.command('click', click, check([disabled], { settle_ms: 2000 }));
    expect(answer.qgp).toMatchObject({ verdict: 'pass', samples: 3 });
    expect(t.clicks()).toBe(1);
  });

  it('stops looking after a bounded number of samples', async () => {
    const t = await started();
    const before = t.calls.filter((call) => call.op === 'qgpObserve').length;
    const answer = await t.command('click', click, check([disabled], { settle_ms: 5000 }));
    expect(answer.qgp).toMatchObject({ verdict: 'fail', samples: 12 });
    // One look before the action, twelve after it, one click.
    expect(t.calls.filter((call) => call.op === 'qgpObserve').length - before).toBe(13);
    expect(t.clicks()).toBe(1);
  }, 15_000);

  it('never reads past the command’s deadline', async () => {
    const t = await started();
    const answer = await t.command('click', click, { ...check([disabled], { settle_ms: 5000 }), deadline: new Date(NOW + 1_000).toISOString() });
    // Less than the margin is left: one look, no waiting.
    expect(answer).toMatchObject({ ok: true, qgp: { verdict: 'fail', samples: 1 } });
  });

  it('sees a missing target as it is: gone when it was there, unknown when it never was', async () => {
    const t = await started();
    t.page.onClick = () => void (t.page.target = { kind: 'target', found: 'gone' });
    const gone = await t.command('click', click, check([{ id: 'dialog', kind: 'target', ref: 'e1', state: 'absent' }]));
    expect(gone.qgp).toMatchObject({ verdict: 'pass' });

    t.page.onClick = () => undefined;
    t.page.target = { kind: 'target', found: 'unknown' };
    const generation = gone.qgp?.subject.generation_after ?? 1;
    const unknown = await t.command('click', { ...click, generation }, check([{ id: 'dialog', kind: 'target', ref: 'e9', state: 'absent' }], { generation }));
    expect(unknown.qgp).toMatchObject({ verdict: 'inconclusive', reason: 'coverage_missing', checks: [{ status: 'inconclusive', reason: 'unknown_ref' }] });
  });

  it('checks a navigation by where it landed', async () => {
    const t = await started();
    const answer = await t.command('navigate', { tab: 't1', url: `${ORIGIN}/orders/42` }, { qgp: { contract: 1, settle_ms: 0, checks: [{ id: 'landed', kind: 'url', origin: ORIGIN, path_prefix: '/orders/' }, { id: 'moved', kind: 'url', changed: true }] } });
    expect(answer).toMatchObject({ ok: true, qgp: { verdict: 'pass', evidence_level: 'state', checks: [{ status: 'pass', evidence: 'url' }, { status: 'pass', evidence: 'url' }] } });
    const elsewhere = await t.command('navigate', { tab: 't1', url: `${ORIGIN}/cart` }, { qgp: { contract: 1, settle_ms: 0, checks: [{ id: 'landed', kind: 'url', path: '/orders' }] } });
    expect(elsewhere.qgp).toMatchObject({ verdict: 'fail' });
  });

  it('skips a sensitive field instead of comparing against it', async () => {
    const t = await started();
    t.page.value = { kind: 'value', found: 'yes', sensitive: true };
    const answer = await t.command('click', click, check([{ id: 'pw', kind: 'value', ref: 'e1', equals: 'hunter2' }]));
    expect(answer.qgp).toMatchObject({ verdict: 'inconclusive', reason: 'coverage_missing', checks: [{ id: 'pw', status: 'skipped', reason: 'sensitive_field' }] });
    expect(JSON.stringify(answer.qgp)).not.toContain('hunter2');
  });

  it('puts nothing the page showed into the report', async () => {
    const t = await started();
    t.page.onClick = () => void (t.page.digest = '0000bbbb');
    const answer = await t.command('click', click, check([{ id: 'order', kind: 'text', text: '4821', present: true }, { id: 'moved', kind: 'changed' }]));
    expect(answer.qgp).toMatchObject({ verdict: 'pass' });
    const report = JSON.stringify(answer.qgp);
    for (const leak of ['4821', 'Ada', 'Checkout', '0000bbbb', `${ORIGIN}/`]) expect(report).not.toContain(leak);
    // Nothing about it is stored either.
    const stored = JSON.stringify([await fakeBrowser.storage.local.get(null), await fakeBrowser.storage.session.get(null)]);
    for (const leak of ['4821', 'verdict', 'evidence_level']) expect(stored).not.toContain(leak);
  });

  it('shows the person whether the action ran and whether its effect was confirmed, as two things', async () => {
    const t = await started();
    await t.command('click', click, check([disabled]));
    await t.command('snapshot', { tab: 't1' });
    const [read, clicked] = t.session.state().timeline;
    expect(clicked).toMatchObject({ action: 'click', ok: true, check: { execution: 'succeeded', verdict: 'fail' } });
    // A command that asked for no check says nothing about one.
    expect(read).toMatchObject({ action: 'snapshot', ok: true });
    expect(read).not.toHaveProperty('check');
  });

  it('observe changes nothing for the agent', async () => {
    const observed = await started('observe');
    const first = await observed.command('click', click, check([disabled]));
    expect(first.qgp).toMatchObject({ verdict: 'fail', enforcement: 'observe', subject: { generation_before: 1, generation_after: 1 } });
    await expect(observed.command('click', click)).resolves.toMatchObject({ ok: true });
  });

  it('enforce makes the agent look again after a check that did not pass', async () => {
    const enforced = await started('enforce');
    const failed = await enforced.command('click', click, check([disabled]));
    expect(failed).toMatchObject({ ok: true, qgp: { verdict: 'fail', enforcement: 'enforce', subject: { generation_before: 1, generation_after: 2 } } });
    // The old refs are stale: the next action needs a new snapshot. Nothing was clicked a second time.
    await expect(enforced.command('click', click)).resolves.toMatchObject({ ok: false, error: { code: 'stale_ref' } });
    expect(enforced.clicks()).toBe(1);
    const fresh = await enforced.command('snapshot', { tab: 't1' });
    await expect(enforced.command('click', { ...click, generation: fresh.result?.generation as number })).resolves.toMatchObject({ ok: true });
  });

  it('enforce leaves a passing action alone, and a workflow can ask for observe', async () => {
    const t = await started('enforce');
    t.page.target = { ...t.page.target, enabled: false } as Observation;
    await expect(t.command('click', click, check([disabled]))).resolves.toMatchObject({ qgp: { verdict: 'pass', subject: { generation_after: 1 } } });
    t.page.target = { ...t.page.target, enabled: true } as Observation;
    const narrowed = await t.command('click', click, check([disabled], { enforcement: 'observe' }));
    expect(narrowed.qgp).toMatchObject({ verdict: 'fail', enforcement: 'observe', subject: { generation_after: 1 } });
  });

  it('keeps every local guard: a paused device runs nothing and checks nothing', async () => {
    const t = await started('enforce');
    // The pause is local at once; telling the Gateway is not waited for.
    void t.session.handleRequest({ type: 'browser.control', state: 'paused' });
    await vi.waitFor(() => expect(t.session.state().control).toBe('paused'));
    const answer = await t.command('click', click, check([disabled]));
    expect(answer).toMatchObject({ ok: false, error: { code: 'device_paused' }, qgp: { execution: 'failed', verdict: 'skipped', reason: 'execution_failed', next: 'none' } });
    expect(t.clicks()).toBe(0);
  });

  it('reports a pause during checking as an unknown outcome and reads no further', async () => {
    const t = await started();
    t.page.onLook = (look) => {
      if (look === 2) void t.session.handleRequest({ type: 'browser.control', state: 'paused' });
    };
    const answer = await t.command('click', click, check([disabled], { settle_ms: 5000 }));
    expect(answer).toMatchObject({ ok: false, error: { code: 'outcome_unknown' }, qgp: { execution: 'outcome_unknown', verdict: 'inconclusive', next: 'reconcile_read_only' } });
    const looks = t.calls.filter((call) => call.op === 'qgpObserve').length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(t.calls.filter((call) => call.op === 'qgpObserve').length).toBe(looks);
    expect(t.clicks()).toBe(1);
  });

  /** Runs a checked click whose effect never shows, lets `interrupt` happen after the first look at the result, and counts what was read afterwards. */
  const interrupted = async (interrupt: (t: Awaited<ReturnType<typeof started>>) => void, options: { grantExpiresAt?: string } = {}) => {
    const t = await started('observe', options);
    t.page.onLook = (look) => {
      if (look === 2) interrupt(t);
    };
    const answer = await t.command('click', click, check([disabled, { id: 'toast', kind: 'text', text: 'Checkout', present: true, required: false }], { settle_ms: 5000 }));
    const looks = t.calls.filter((call) => call.op === 'qgpObserve').length;
    await new Promise((resolve) => setTimeout(resolve, 600));
    // Nothing is read after the stop, and nothing was clicked again.
    expect(t.calls.filter((call) => call.op === 'qgpObserve').length).toBe(looks);
    expect(looks).toBeLessThanOrEqual(3);
    expect(t.clicks()).toBe(1);
    return { t, answer };
  };

  it('stops checking when the page leaves the sites the grant covers, and reports nothing about the new page', async () => {
    const { answer } = await interrupted((t) => {
      const [tabId] = [...t.tabs.keys()];
      const tab = t.tabs.get(tabId as number);
      if (tab) tab.url = 'https://elsewhere.example.test/landing';
    });
    // The click ran; its effect was not judged. The look that passed the text check before is not reported.
    expect(answer).toMatchObject({ ok: true, qgp: { execution: 'succeeded', verdict: 'skipped', reason: 'origin_not_granted', evidence_level: 'none', checks: [], next: 'reconcile_read_only', visual: { status: 'not_requested' } } });
    // The origin in the report is the granted one that was checked, never where the page went.
    expect(JSON.stringify(answer.qgp)).not.toContain('elsewhere');
  });

  it('stops checking when the grant runs out', async () => {
    // The grant ends two seconds from now, inside the time the checks were given.
    const { answer } = await interrupted(
      (t) => {
        t.clock.now = NOW + 2_500;
      },
      { grantExpiresAt: new Date(NOW + 2_000).toISOString() },
    );
    expect(answer).toMatchObject({ ok: true, qgp: { execution: 'succeeded', verdict: 'skipped', reason: 'grant_expired', checks: [] } });
  });

  it('stops checking when the person revokes the grant: the effect is not claimed', async () => {
    const { answer } = await interrupted((t) => t.socket().event('browser.grant.revoked', { grant_id: GRANT_ID }));
    expect(answer).toMatchObject({ ok: false, error: { code: 'outcome_unknown' }, qgp: { execution: 'outcome_unknown', verdict: 'inconclusive', checks: [], next: 'reconcile_read_only' } });
  });

  it('stops checking when the person uses the tab, and hands control back to them', async () => {
    const { t, answer } = await interrupted((t) => t.session.onUserInput([...t.tabs.keys()][0] as number));
    expect(answer).toMatchObject({ ok: false, error: { code: 'outcome_unknown' }, qgp: { execution: 'outcome_unknown', verdict: 'inconclusive', checks: [], next: 'reconcile_read_only' } });
    await vi.waitFor(() => expect(t.session.state().control).toBe('paused'));
  });

  it('looks again after an unknown outcome with a read that sends no input', async () => {
    const t = await started();
    t.page.target = { ...t.page.target, enabled: false } as Observation;
    const before = t.calls.length;
    const subject = { command_id: '55555555-5555-4555-8555-999999999999' };
    const answer = await t.command('snapshot', { tab: 't1' }, check([disabled], { subject }));
    expect(answer).toMatchObject({
      ok: true,
      result: { tab: 't1', text: '[e1] button "Save"' },
      qgp: { execution: 'not_run', verdict: 'pass', next: 'none', subject: { action: 'snapshot', class: 'read', reconciles: subject.command_id }, visual: { status: 'not_requested' } },
    });
    expect(t.calls.slice(before).map((call) => call.op).filter((op) => !['qgpObserve', 'snapshot', 'watch'].includes(op))).toEqual([]);
    expect(t.clicks()).toBe(0);
    // A plain read without the command it looks at is not a reconcile.
    await expect(t.command('snapshot', { tab: 't1' }, check([disabled]))).resolves.toMatchObject({ ok: false, error: { code: 'invalid_params' } });
  });

  it('does not confirm an earlier action on page text alone when it looks again', async () => {
    const t = await started('enforce');
    // The page printed "Saved" and nothing else says the save happened.
    t.page.text = 'Saved successfully';
    const subject = { command_id: '55555555-5555-4555-8555-999999999999' };
    const toast = { id: 'toast', kind: 'text', text: 'Saved', present: true };
    const answer = await t.command('snapshot', { tab: 't1' }, check([toast], { subject }));
    expect(answer).toMatchObject({
      ok: true,
      qgp: { execution: 'not_run', verdict: 'inconclusive', reason: 'text_only_evidence', evidence_level: 'text', next: 'reconcile_read_only', checks: [{ id: 'toast', status: 'pass', evidence: 'page_text' }], subject: { reconciles: subject.command_id, generation_after: 1 } },
    });
    // With state behind it the same message is fine.
    t.page.target = { ...t.page.target, enabled: false } as Observation;
    const generation = (answer.result as { generation: number }).generation;
    const backed = await t.command('snapshot', { tab: 't1' }, check([toast, disabled], { subject, generation }));
    expect(backed.qgp).toMatchObject({ execution: 'not_run', verdict: 'pass', reason: 'all_required_passed', evidence_level: 'state', next: 'none' });
    // A read is never a reason to make the agent's refs stale, even under enforce: nothing was clicked.
    expect(t.clicks()).toBe(0);
  });

  it('offers no screenshot unless the person allowed one, and says why', async () => {
    const t = await started('observe', { advanced: true });
    const asked = check([{ id: 'toast', kind: 'text', text: 'Checkout', present: true }], { visual: 'if_inconclusive' });
    const answer = await t.command('click', click, asked);
    expect(answer.qgp).toMatchObject({ verdict: 'inconclusive', strategy: 'dom', visual: { status: 'unavailable', reason: 'consent_missing' } });
    await expect(t.command('screenshot', { tab: 't1' }, { qgp: { contract: 1, subject: { command_id: answer.qgp?.subject.command_id }, visual_ref: { generation: 1, layout: t.page.layout } } })).resolves.toMatchObject({ ok: false, error: { code: 'capability_not_granted' } });
    expect(t.calls.map((call) => call.op)).not.toContain('screenshot');
  });

  it('says a screenshot is unavailable while Advanced mode is off', async () => {
    const t = await started('observe', { visual: true });
    const answer = await t.command('click', click, check([{ id: 'toast', kind: 'text', text: 'Checkout', present: true }], { visual: 'if_inconclusive' }));
    expect(answer.qgp).toMatchObject({ strategy: 'dom_then_visual', visual: { status: 'unavailable', reason: 'advanced_unavailable' } });
    expect(t.session.state().qgp.notes).toEqual(['visual_needs_advanced']);
  });

  it('serves one screenshot for the view that was checked, with consent and Advanced mode on', async () => {
    const t = await started('observe', { advanced: true, visual: true });
    const asked = check([{ id: 'toast', kind: 'text', text: 'Checkout', present: true }], { visual: 'if_inconclusive' });
    const answer = await t.command('click', click, asked);
    expect(answer.qgp).toMatchObject({ verdict: 'inconclusive', strategy: 'dom_then_visual', visual: { status: 'available', ref: { generation: 1, layout: t.page.layout } } });
    // No screenshot was taken by the check itself.
    expect(t.calls.map((call) => call.op)).not.toContain('screenshot');
    const visual = { qgp: { contract: 1, subject: { command_id: answer.qgp?.subject.command_id }, visual_ref: { generation: 1, layout: t.page.layout } } };
    await expect(t.command('screenshot', { tab: 't1' }, visual)).resolves.toMatchObject({ ok: true });
    // The ref is used up.
    await expect(t.command('screenshot', { tab: 't1' }, visual)).resolves.toMatchObject({ ok: false, error: { code: 'stale_ref' } });
    expect(t.calls.filter((call) => call.op === 'screenshot')).toHaveLength(1);
  });

  it('refuses a screenshot of a view that moved since the check, or for another command', async () => {
    const t = await started('observe', { advanced: true, visual: true });
    const asked = check([{ id: 'toast', kind: 'text', text: 'Checkout', present: true }], { visual: 'if_inconclusive' });
    const first = await t.command('click', click, asked);
    await expect(t.command('screenshot', { tab: 't1' }, { qgp: { contract: 1, subject: { command_id: '55555555-5555-4555-8555-999999999999' }, visual_ref: { generation: 1, layout: t.page.layout } } })).resolves.toMatchObject({ ok: false, error: { code: 'stale_ref' } });

    const second = await t.command('click', click, asked);
    expect(second.qgp?.visual.status).toBe('available');
    const layout = t.page.layout;
    // The person, or the page, scrolled.
    t.page.layout = 'ffffffff';
    await expect(t.command('screenshot', { tab: 't1' }, { qgp: { contract: 1, subject: { command_id: second.qgp?.subject.command_id }, visual_ref: { generation: 1, layout } } })).resolves.toMatchObject({ ok: false, error: { code: 'stale_ref' } });
    expect(first.qgp?.visual.status).toBe('available');
    expect(t.calls.map((call) => call.op)).not.toContain('screenshot');
  });

  it('keeps nothing across a worker restart: no check is resumed, no action repeated, no evidence ref honoured', async () => {
    const t = await started('observe', { advanced: true, visual: true });
    const answer = await t.command('click', click, check([{ id: 'toast', kind: 'text', text: 'Checkout', present: true }], { visual: 'if_inconclusive' }));
    expect(answer.qgp).toMatchObject({ reason: 'text_only_evidence', visual: { status: 'available' } });
    const stored = JSON.stringify([await fakeBrowser.storage.local.get(null), await fakeBrowser.storage.session.get(null)]);
    // The person's two preferences are stored; nothing about a check, its report or its evidence ref is.
    for (const kept of [t.page.layout, 'text_only_evidence', 'inconclusive', 'toast', 'visual_ref', 'expires_at']) expect(stored, kept).not.toContain(kept);

    // A new worker over the same storage: it attaches and waits for commands.
    const next = setup({ advanced: true });
    await next.ready();
    expect(next.clicks()).toBe(0);
    expect(next.socket().sent.filter((frame) => frame.method.startsWith('browser.command.'))).toEqual([]);
    const visual = { qgp: { contract: 1, subject: { command_id: answer.qgp?.subject.command_id }, visual_ref: { generation: 1, layout: t.page.layout } } };
    await expect(next.command('screenshot', { tab: 't1' }, visual)).resolves.toMatchObject({ ok: false });
    expect(next.calls.map((call) => call.op)).not.toContain('screenshot');
  });

  it('takes a plain screenshot as before, with or without action checks', async () => {
    const t = await started('observe', { advanced: true });
    await expect(t.command('screenshot', { tab: 't1' })).resolves.toMatchObject({ ok: true });
  });
});
