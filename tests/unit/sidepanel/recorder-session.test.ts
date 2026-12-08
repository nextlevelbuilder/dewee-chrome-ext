import { RECIPE_MAX_STEPS } from '@/browser/protocol';
import { RECORDER_FILE, RECORDER_PORT, type RecorderMessage } from '@/browser/recipes/recorder-port';
import { draftOf, paramName, parseRecorderMessage, withStep } from '@/sidepanel/recipes/recorded-steps';
import { chromeRecorderApi, RecorderSession, type RecorderApi, type RecorderEnd, type RecorderPort } from '@/sidepanel/recipes/recorder-session';
import type { RecordedStep } from '@/protocol/browser-recipes';
import { flush } from '../browser/fake-socket';

const ORIGIN = 'https://shop.example.test';
const locator = (name: string) => ({ role: 'textbox', name, exact: true });

class FakePort implements RecorderPort {
  sent: unknown[] = [];
  disconnected = false;
  private messages: Array<(message: unknown) => void> = [];
  private closes: Array<() => void> = [];
  postMessage = (message: unknown) => void this.sent.push(message);
  disconnect = () => void (this.disconnected = true);
  onMessage = { addListener: (listener: (message: unknown) => void) => void this.messages.push(listener) };
  onDisconnect = { addListener: (listener: () => void) => void this.closes.push(listener) };
  receive(message: unknown) {
    for (const listener of this.messages) listener(message);
  }
  /** The document went away. */
  drop() {
    for (const listener of this.closes) listener();
  }
}

function setup(options: { lock?: boolean; inject?: () => Promise<void> } = {}) {
  let url: string | undefined = `${ORIGIN}/cart`;
  const ports: FakePort[] = [];
  const updated = new Set<(tabId: number, change: { url?: string; status?: string }) => void>();
  const removed = new Set<(tabId: number) => void>();
  const injected: number[] = [];
  const api: RecorderApi = {
    lock: async () => options.lock ?? true,
    inject: async (tabId) => {
      await options.inject?.();
      injected.push(tabId);
    },
    connect: () => {
      const port = new FakePort();
      ports.push(port);
      return port;
    },
    tabUrl: async () => url,
    onTabUpdated: (listener) => {
      updated.add(listener);
      return () => updated.delete(listener);
    },
    onTabRemoved: (listener) => {
      removed.add(listener);
      return () => removed.delete(listener);
    },
  };
  const steps: unknown[] = [];
  const skipped: string[] = [];
  const ended: RecorderEnd[] = [];
  const session = new RecorderSession(7, ORIGIN, { step: (step) => steps.push(step), skipped: (reason) => skipped.push(reason), ended: (reason) => ended.push(reason) }, api);
  return {
    session,
    ports,
    injected,
    steps,
    skipped,
    ended,
    listeners: () => updated.size + removed.size,
    setUrl: (next: string | undefined) => (url = next),
    tabUpdated: async (tabId: number, change: { url?: string; status?: string }) => {
      for (const listener of [...updated]) listener(tabId, change);
      await flush();
    },
    tabRemoved: (tabId: number) => {
      for (const listener of [...removed]) listener(tabId);
    },
  };
}

describe('RecorderSession', () => {
  it('loads the page script into the top frame, connects and names the origin', async () => {
    const t = setup();
    expect(await t.session.start()).toBe(true);
    expect(t.injected).toEqual([7]);
    expect(t.ports).toHaveLength(1);
    expect(t.ports[0]?.sent).toEqual([{ type: 'start', origin: ORIGIN }]);
    expect(t.ended).toEqual([]);
  });

  it('hands on checked steps and skip reasons, and drops anything else a page could send', async () => {
    const t = setup();
    await t.session.start();
    const port = t.ports[0] as FakePort;
    port.receive({ type: 'ready' });
    port.receive({ type: 'step', step: { action: 'click', locator: { role: 'button', name: 'Continue', exact: true } } });
    port.receive({ type: 'skipped', reason: 'sensitive' });
    port.receive({ type: 'step', step: { action: 'type', locator: locator('Email'), field: 'email', submit: false, value: 'ada@example.test' } });
    port.receive({ type: 'step', step: { action: 'click', selector: '#buy' } });
    port.receive({ type: 'skipped', reason: 'whatever', text: 'x' });
    port.receive('step');
    expect(t.steps).toEqual([{ action: 'click', locator: { role: 'button', name: 'Continue', exact: true } }]);
    expect(t.skipped).toEqual(['sensitive']);
  });

  it('goes on in the new document after a same-site navigation', async () => {
    const t = setup();
    await t.session.start();
    (t.ports[0] as FakePort).drop();
    t.setUrl(`${ORIGIN}/checkout`);
    await t.tabUpdated(7, { status: 'complete' });
    expect(t.injected).toEqual([7, 7]);
    expect(t.ports).toHaveLength(2);
    expect(t.ports[1]?.sent).toEqual([{ type: 'start', origin: ORIGIN }]);
    // A message from the document that is gone is not taken.
    (t.ports[0] as FakePort).receive({ type: 'skipped', reason: 'unnamed' });
    expect(t.skipped).toEqual([]);
    expect(t.ended).toEqual([]);
  });

  it('does not load the script twice while the page it has is still there', async () => {
    const t = setup();
    await t.session.start();
    await t.tabUpdated(7, { status: 'complete' });
    await t.tabUpdated(8, { status: 'complete' });
    await t.tabUpdated(7, { status: 'loading' });
    expect(t.injected).toEqual([7]);
  });

  it('ends when the tab leaves the site, and loads nothing into the other site', async () => {
    const t = setup();
    await t.session.start();
    t.setUrl('https://other.example.test/');
    await t.tabUpdated(7, { url: 'https://other.example.test/' });
    expect(t.ended).toEqual(['left_site']);
    expect(t.ports[0]?.disconnected).toBe(true);
    expect(t.injected).toEqual([7]);
    expect(t.listeners()).toBe(0);
  });

  it('ends when the tab closes, when the page refuses, and when the person stops it, once', async () => {
    const closed = setup();
    await closed.session.start();
    closed.tabRemoved(8);
    expect(closed.ended).toEqual([]);
    closed.tabRemoved(7);
    closed.session.stop();
    expect(closed.ended).toEqual(['tab_closed']);

    const refused = setup();
    await refused.session.start();
    (refused.ports[0] as FakePort).receive({ type: 'refused' });
    expect(refused.ended).toEqual(['left_site']);

    const stopped = setup();
    await stopped.session.start();
    stopped.session.stop();
    (stopped.ports[0] as FakePort).receive({ type: 'step', step: { action: 'click', locator: { role: 'button', name: 'Late', exact: true } } });
    expect(stopped.ended).toEqual(['stopped']);
    expect(stopped.steps).toEqual([]);
    expect(stopped.ports[0]?.disconnected).toBe(true);
  });

  it('records nothing when the tab is not on the site, storage cannot be closed to pages, or Chrome refuses the script', async () => {
    const elsewhere = setup();
    elsewhere.setUrl(undefined);
    expect(await elsewhere.session.start()).toBe(false);
    expect(elsewhere.ended).toEqual(['left_site']);

    const unlocked = setup({ lock: false });
    expect(await unlocked.session.start()).toBe(false);
    expect(unlocked.ended).toEqual(['no_access']);

    const blocked = setup({ inject: () => Promise.reject(new Error('Cannot access contents of the page')) });
    expect(await blocked.session.start()).toBe(false);
    expect(blocked.ended).toEqual(['no_access']);

    for (const t of [elsewhere, unlocked, blocked]) {
      expect(t.ports).toEqual([]);
      expect(t.listeners()).toBe(0);
    }
    expect(elsewhere.injected).toEqual([]);
    expect(unlocked.injected).toEqual([]);
  });

  it('asks Chrome for exactly one file in the top frame and one named port', async () => {
    const executeScript = vi.fn(async () => []);
    const connect = vi.fn(() => new FakePort());
    vi.stubGlobal('chrome', { scripting: { executeScript }, tabs: { connect } });
    try {
      await chromeRecorderApi.inject(7);
      chromeRecorderApi.connect(7);
      expect(executeScript).toHaveBeenCalledWith({ target: { tabId: 7, frameIds: [0] }, files: [RECORDER_FILE] });
      expect(connect).toHaveBeenCalledWith(7, { name: RECORDER_PORT, frameId: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('recorded steps', () => {
  const click = (name: string): Extract<RecorderMessage, { type: 'step' }>['step'] => ({ action: 'click', locator: { role: 'button', name, exact: true } });
  const typed = (name: string, field: string, submit = false): Extract<RecorderMessage, { type: 'step' }>['step'] => ({ action: 'type', locator: locator(name), field, submit });

  it('accepts only the messages the page script sends, exactly', () => {
    expect(parseRecorderMessage({ type: 'ready' })).toEqual({ type: 'ready' });
    expect(parseRecorderMessage({ type: 'step', step: typed('Email', 'email') })).toEqual({ type: 'step', step: typed('Email', 'email') });
    expect(parseRecorderMessage({ type: 'step', step: { ...typed('Email', 'email'), value: 'x' } })).toBeNull();
    expect(parseRecorderMessage({ type: 'step', step: { action: 'navigate', url: 'https://shop.example.test/' } })).toBeNull();
    expect(parseRecorderMessage({ type: 'ready', extra: 1 })).toBeNull();
    expect(parseRecorderMessage(null)).toBeNull();
  });

  it('names a parameter from the field attribute, uniquely, and falls back when it has none', () => {
    expect(paramName('email', new Set())).toBe('email');
    expect(paramName('Billing[First Name]', new Set())).toBe('billing_first_name');
    expect(paramName('123', new Set())).toBe('value');
    expect(paramName('', new Set(['value']))).toBe('value_2');
    expect(paramName('email', new Set(['email', 'email_2']))).toBe('email_3');
  });

  it('builds the recording: a field filled twice in a row is one step, and Enter marks it', () => {
    let steps: RecordedStep[] = [];
    for (const step of [click('Sign in'), typed('Email', 'email'), typed('Email', 'email'), typed('Email', 'email', true), typed('Name', 'email'), click('Continue')]) steps = withStep(steps, step) ?? steps;
    expect(steps).toEqual([
      { action: 'click', locator: { role: 'button', name: 'Sign in', exact: true } },
      { action: 'type', locator: locator('Email'), param: 'email', submit: true },
      { action: 'type', locator: locator('Name'), param: 'email_2' },
      { action: 'click', locator: { role: 'button', name: 'Continue', exact: true } },
    ]);
  });

  it('holds at most the steps a recipe may have', () => {
    let steps: RecordedStep[] = [];
    for (let index = 0; index < RECIPE_MAX_STEPS; index += 1) steps = withStep(steps, click(`Step ${index}`)) ?? steps;
    expect(steps).toHaveLength(RECIPE_MAX_STEPS);
    expect(withStep(steps, click('One more'))).toBeNull();
    expect(withStep(steps, typed('Email', 'email'))).toBeNull();
  });

  it('turns a reviewed recording into the draft, or says what is still wrong', () => {
    const steps: RecordedStep[] = [{ action: 'type', locator: locator('Email'), param: 'email', submit: true }];
    expect(draftOf({ name: '  Sign in ', shortcut: 'sign-in', origin: ORIGIN, steps })).toEqual({ ok: true, draft: { recipe_contract: 1, name: 'Sign in', shortcut: 'sign-in', origin: ORIGIN, steps } });
    expect(draftOf({ name: ' ', shortcut: 'sign-in', origin: ORIGIN, steps })).toEqual({ ok: false, problem: 'name' });
    expect(draftOf({ name: 'Sign in', shortcut: 'Sign In', origin: ORIGIN, steps })).toEqual({ ok: false, problem: 'shortcut' });
    expect(draftOf({ name: 'Sign in', shortcut: 'sign-in', origin: ORIGIN, steps: [] })).toEqual({ ok: false, problem: 'steps' });
    expect(draftOf({ name: 'Sign in', shortcut: 'sign-in', origin: ORIGIN, steps: [{ action: 'type', locator: locator('Email'), param: 'E mail' }] })).toEqual({ ok: false, problem: 'param' });
  });
});
