import { startAskDewee, type AskController, type AskRuntime } from '@/ask/ask-controller';
import { clearUndoStack } from '@/ask/input-writer';
import type { QuickPortLike } from '@/ask/quick-run-client';
import type { AskActionsResponse } from '@/protocol/ask-actions';
import { parseQuickPortRequest, QUICK_PORT, type QuickPortEvent } from '@/protocol/quick-port';
import { buttonNamed, byPerson, frame, pageAction, personClick, personKey, tick, trackShadowRoots } from './ask-test-helpers';

const RUNTIME_ID = 'dewee-extension-id';
const ACTIONS = [
  pageAction('slop', { name: 'Slop Detect', kind: 'policy_decision', output: 'badge', pinned: true, triggers: ['selection', 'element'], context: ['selection', 'elementSummary'] }),
  pageAction('translate', { name: 'Translate', order: 1, triggers: ['selection', 'element'], context: ['selection', 'elementSummary'], params: [{ key: 'lang', label: 'Language', options: ['Vietnamese', 'English'], default: 'Vietnamese' }] }),
  pageAction('grammar', { name: 'Fix grammar', order: 2, triggers: ['editable'], context: ['selection', 'inputField'], output: 'replace_input', autoReplace: true }),
  pageAction('memorize', { name: 'Memorize', order: 3, kind: 'memorize', output: 'toast', triggers: ['selection'] }),
  pageAction('panel', { name: 'Ask in side panel', order: 4, kind: 'agent', output: 'sidepanel', triggers: ['selection', 'element', 'page'] }),
];

interface Wire {
  name: string;
  sent: Array<Record<string, unknown>>;
  disconnected: boolean;
  receive(event: Omit<QuickPortEvent, 'runId'> & Record<string, unknown>): void;
}

function fakeRuntime(config: AskActionsResponse) {
  const messages: unknown[] = [];
  const wires: Wire[] = [];
  let listener: ((message: unknown, sender: { id?: string; tab?: unknown }) => void) | null = null;
  const runtime: AskRuntime = {
    id: RUNTIME_ID,
    async sendMessage(message) {
      messages.push(message);
      const { type } = message as { type: string };
      if (type === 'ask.position') return 'bottom';
      if (type === 'ask.actions.list') return config;
      return undefined;
    },
    connect(name) {
      const listeners: Array<(message: unknown) => void> = [];
      const wire: Wire = {
        name,
        sent: [],
        disconnected: false,
        receive: (event) => listeners.forEach((handle) => handle({ ...event, runId: wire.sent[0]!.runId })),
      };
      wires.push(wire);
      const port: QuickPortLike = {
        postMessage: (message) => void wire.sent.push(message as Record<string, unknown>),
        disconnect: () => void (wire.disconnected = true),
        onMessage: { addListener: (handle) => void listeners.push(handle) },
        onDisconnect: { addListener: () => undefined },
      };
      return port;
    },
    onMessage(handle) {
      listener = handle;
      return () => {
        listener = null;
      };
    },
  };
  return {
    runtime,
    messages,
    wires,
    fromWorker: (message: unknown, sender: { id?: string; tab?: unknown } = { id: RUNTIME_ID }) => listener?.(message, sender),
    listening: () => listener !== null,
    ofType: (type: string) => messages.filter((message) => (message as { type: string }).type === type),
  };
}

const PAGE = `
  <article id="post"><p id="text">Dewee runs agents.</p><img src="https://cdn.example/a.png" alt=""></article>
  <label for="field">Reply</label><input id="field" value="i has a apple">
  <form><input id="pw" type="password" value="hunter2"></form>`;

function select(node: Node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event('selectionchange'));
}
const release = (target: EventTarget = document) => target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, composed: true }));
const rightClick = (el: Element) => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, composed: true, detail: 1, clientX: 30, clientY: 40 }));

describe('Ask Dewee page script', () => {
  let shadows: ReturnType<typeof trackShadowRoots>;
  let controller: AskController | undefined;
  let host: ReturnType<typeof fakeRuntime>;

  async function boot(patch: Partial<AskActionsResponse> = {}) {
    host = fakeRuntime({ askInEditable: false, locale: 'en', actions: ACTIONS, ...patch });
    controller = startAskDewee(document, host.runtime, byPerson);
    await controller.refresh();
  }
  const pill = () => shadows.root('dewee-ask');
  /** The pill joins the page the first time it shows. */
  const pillShown = () => document.querySelector('dewee-ask') !== null && !(pill().querySelector('.pill') as HTMLElement).hidden;
  const pillRun = () => pill().querySelectorAll('button')[0] as HTMLButtonElement;
  const pillMore = () => pill().querySelectorAll('button')[1] as HTMLButtonElement;
  const menu = () => shadows.root('dewee-ask-menu');
  const menuItem = (name: string) => [...menu().querySelectorAll<HTMLButtonElement>('.item')].find((el) => el.querySelector('.name')!.textContent === name)!;
  const menuNames = () => [...menu().querySelectorAll('.item .name')].map((el) => el.textContent);
  const result = () => shadows.root('dewee-ask-result');
  const field = () => document.getElementById('field') as HTMLInputElement;

  async function selectText(id = 'text') {
    select(document.getElementById(id)!);
    release();
    await tick();
  }
  async function focusField() {
    field().focus();
    release(field());
    await tick();
  }

  beforeAll(() => {
    Range.prototype.getBoundingClientRect ??= () => new DOMRect(100, 100, 50, 20);
  });
  beforeEach(() => {
    document.body.innerHTML = PAGE;
    document.title = 'Docs';
    shadows = trackShadowRoots();
    clearUndoStack();
  });
  afterEach(() => {
    controller?.dispose();
    controller = undefined;
    document.getSelection()?.removeAllRanges();
    shadows.restore();
  });

  it('asks the worker for the placement and the actions, and nothing else, until the person acts', async () => {
    await boot();
    expect(host.messages).toEqual([{ type: 'ask.position' }, { type: 'ask.actions.list' }]);
    await selectText();
    expect(host.messages).toHaveLength(2);
    expect(host.wires).toEqual([]);
  });

  it('is the plain "Ask Dewee" until an action was used: the left half quotes the text in the side panel', async () => {
    await boot();
    await selectText();
    expect(pillRun().textContent).toBe('Ask Dewee');
    personClick(pillRun());
    expect(host.ofType('ask.selection')).toEqual([{ type: 'ask.selection', text: 'Dewee runs agents.', url: document.location.href, title: 'Docs' }]);
    expect(host.wires).toEqual([]);
  });

  it('opens the menu from the right half with the actions that fit a selection, sending nothing', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    // Pinned first, then the person's order; the text-field action is not offered for page text.
    expect(menuNames()).toEqual(['Slop Detect', 'Translate', 'Memorize', 'Ask in side panel']);
    expect(host.messages).toHaveLength(2);
    expect(host.wires).toEqual([]);
  });

  it('says so when the answer was cut at its length limit, instead of ending silently', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Translate'));
    const wire = host.wires[0]!;
    wire.receive({ type: 'quick.started', mode: 'quick_generate', transport: 'quick_run' });
    wire.receive({ type: 'message.completed', text: '**Lưu ý:** Đây là', truncated: true });
    await frame();
    expect(result().querySelector('.body')!.textContent).toContain('Lưu ý: Đây là');
    const notice = result().querySelector<HTMLElement>('.notice')!;
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain('cut off');
  });

  it('takes a follow-up question under the answer and keeps the earlier answer above', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Translate'));
    const first = host.wires[0]!;
    const ask = () => result().querySelector<HTMLElement>('.ask')!;
    first.receive({ type: 'quick.started', mode: 'quick_generate', transport: 'quick_run' });
    expect(ask().hidden).toBe(true);
    first.receive({ type: 'message.completed', text: 'Dewee chạy các agent.' });
    await frame();
    expect(ask().hidden).toBe(false);

    const input = ask().querySelector('input')!;
    input.value = 'Ngắn hơn?';
    personKey(input, 'Enter');
    expect(host.wires).toHaveLength(2);
    expect(host.wires[1]!.sent[0]).toMatchObject({ actionId: 'translate', context: { selection: 'Dewee runs agents.' }, followUp: { turns: ['Dewee chạy các agent.'], question: 'Ngắn hơn?' } });
    expect(result().querySelector('.earlier')!.textContent).toContain('Dewee chạy các agent.');
    expect(result().querySelector('.earlier .question')!.textContent).toBe('Ngắn hơn?');
    expect(ask().hidden).toBe(true);

    host.wires[1]!.receive({ type: 'message.completed', text: 'Dewee chạy agent.' });
    await frame();
    expect(result().querySelector('.current')!.textContent).toContain('Dewee chạy agent.');
    input.value = 'Ví dụ?';
    personKey(input, 'Enter');
    expect(host.wires[2]!.sent[0]).toMatchObject({ followUp: { turns: ['Dewee chạy các agent.', 'Ngắn hơn?', 'Dewee chạy agent.'], question: 'Ví dụ?' } });

    // Retry after a failed follow-up asks the same question again and keeps the conversation.
    host.wires[2]!.receive({ type: 'quick.error', code: 'run_failed' });
    await frame();
    personClick(buttonNamed(result(), 'Retry'));
    expect(host.wires[3]!.sent[0]).toMatchObject({ followUp: { question: 'Ví dụ?' } });
    expect(result().querySelector('.earlier')!.textContent).toContain('Ngắn hơn?');
  });

  it('offers no follow-up for an answer sent as a chat message', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Translate'));
    host.wires[0]!.receive({ type: 'quick.started', mode: 'quick_generate', transport: 'chat_stream' });
    host.wires[0]!.receive({ type: 'message.completed', text: 'ok' });
    await frame();
    expect(result().querySelector<HTMLElement>('.ask')!.hidden).toBe(true);
  });

  it('runs an action over the port and streams the answer into the popover', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Translate'));

    expect(host.wires).toHaveLength(1);
    const wire = host.wires[0]!;
    expect(wire.name).toBe(QUICK_PORT);
    expect(wire.sent).toEqual([{ type: 'run', runId: expect.any(String), actionId: 'translate', params: { lang: 'Vietnamese' }, context: { selection: 'Dewee runs agents.' } }]);
    expect(parseQuickPortRequest(wire.sent[0])).not.toBeNull();

    expect(result().querySelector('.title')!.textContent).toBe('Translate');
    wire.receive({ type: 'quick.started', mode: 'quick_generate', transport: 'chat_stream' });
    wire.receive({ type: 'message.delta', delta: 'Dewee chạy ' });
    wire.receive({ type: 'message.delta', delta: 'các agent.' });
    await frame();
    expect(result().querySelector('.body')!.textContent).toContain('Dewee chạy các agent.');
    wire.receive({ type: 'message.completed', text: 'Dewee chạy các **agent**.' });
    expect(result().querySelector('.body strong')!.textContent).toBe('agent');
    expect(result().querySelector('.notice')!.textContent).toContain('chat message');
    // The page text was not changed.
    expect(document.getElementById('text')!.textContent).toBe('Dewee runs agents.');
  });

  it('remembers the last action: the left half then names it and runs it in one click', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Translate'));
    host.wires[0]!.receive({ type: 'message.completed', text: 'ok' });

    await selectText();
    expect(pillRun().textContent).toBe('Translate');
    personClick(pillRun());
    expect(host.wires).toHaveLength(2);
    expect(host.wires[1]!.sent[0]).toMatchObject({ actionId: 'translate', context: { selection: 'Dewee runs agents.' } });
    expect(host.ofType('ask.selection')).toEqual([]);
  });

  it('stops a run from the popover and aborts it when the popover is closed', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Translate'));
    const wire = host.wires[0]!;
    personClick(buttonNamed(result(), 'Stop'));
    expect(wire.sent.at(-1)).toEqual({ type: 'stop', runId: wire.sent[0]!.runId });
    personClick(buttonNamed(result(), 'Close'));
    expect(wire.disconnected).toBe(true);
    expect(document.querySelector('dewee-ask-result')).toBeNull();
  });

  it('runs again on Retry, as a new run', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Translate'));
    host.wires[0]!.receive({ type: 'quick.error', code: 'network_error' });
    expect(result().querySelector('.error')!.textContent).toBe('Could not reach Dewee.');
    personClick(buttonNamed(result(), 'Retry'));
    expect(host.wires).toHaveLength(2);
    expect(host.wires[1]!.sent[0]!.runId).not.toBe(host.wires[0]!.sent[0]!.runId);
    expect(document.querySelectorAll('dewee-ask-result')).toHaveLength(1);
  });

  it('sends a typed prompt as a one-off action with the selection', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    const input = menu().querySelector('.prompt input') as HTMLInputElement;
    input.value = 'Make it shorter';
    personKey(input, 'Enter');
    expect(host.wires[0]!.sent[0]).toMatchObject({ type: 'run', customPrompt: 'Make it shorter', context: { selection: 'Dewee runs agents.' } });
    expect(host.wires[0]!.sent[0]).not.toHaveProperty('actionId');
    expect(result().querySelector('.title')!.textContent).toBe('Ask Dewee');
  });

  it('continues an agent action in the side panel instead of running it in the page', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Ask in side panel'));
    expect(host.ofType('ask.openSidePanelWithContext')).toEqual([{ type: 'ask.openSidePanelWithContext', text: 'Dewee runs agents.' }]);
    expect(host.wires).toEqual([]);
  });

  it('opens Settings from Customize', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(buttonNamed(menu(), 'Customize'));
    expect(host.ofType('ask.openOptions')).toEqual([{ type: 'ask.openOptions' }]);
    expect(document.querySelector('dewee-ask-menu')).toBeNull();
  });

  describe('verdict badge', () => {
    async function runSlop() {
      await boot();
      await selectText();
      personClick(pillMore());
      personClick(menuItem('Slop Detect'));
      return { wire: host.wires[0]!, badge: shadows.root('dewee-ask-badge') };
    }

    it('pins a loading badge and shows the verdict the worker sends', async () => {
      const { wire, badge } = await runSlop();
      expect(document.querySelector('dewee-ask-result')).toBeNull();
      expect(badge.querySelector('.main')!.textContent).toBe('Analyzing…');
      wire.receive({
        type: 'quick.verdict',
        ratioPercent: 64,
        verdict: { label: 'Likely AI Slop', icon: 'robot', tone: 'warning' },
        metricLabel: 'AI slop',
        confidence: 0.7,
        answeredRules: 1,
        totalRules: 1,
        breakdown: [{ id: 'r1', text: 'Generic hook', weight: 'high', probabilityPercent: 64, matched: true }],
      });
      expect(badge.querySelector('.main')!.textContent).toBe('64% Likely AI Slop');
    });

    it('makes no verdict up while the server cannot decide: the badge says why', async () => {
      const { wire, badge } = await runSlop();
      wire.receive({ type: 'quick.error', code: 'quick_run_unavailable' });
      expect(badge.querySelector('.main')!.textContent).toBe('No result');
      expect(badge.querySelector('.breakdown')!.textContent).toContain('needs Quick Actions on your Dewee server');
      expect(badge.querySelector('.breakdown')!.textContent).not.toMatch(/\d+%/);
    });

    it('shows an answer that came in words as text, in place of the badge', async () => {
      const { wire } = await runSlop();
      wire.receive({ type: 'message.completed', text: '- **is_ad**: 12%' });
      expect(document.querySelector('dewee-ask-badge')).toBeNull();
      expect(shadows.root('dewee-ask-result').querySelector('.body')!.textContent).toContain('is_ad: 12%');
    });

    it('cancels the run when the loading badge is dismissed', async () => {
      const { wire, badge } = await runSlop();
      personClick(buttonNamed(badge, 'Cancel'));
      expect(wire.disconnected).toBe(true);
      expect(document.querySelector('dewee-ask-badge')).toBeNull();
    });
  });

  it('confirms a memorize action with a short notice, and a failure with its reason', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Memorize'));
    expect(document.querySelector('dewee-ask-result')).toBeNull();
    host.wires[0]!.receive({ type: 'quick.memorized' });
    expect(shadows.root('dewee-ask-toast').querySelector('[role="status"]')!.textContent).toBe('Saved to memory.');

    await selectText();
    personClick(pillMore());
    personClick(menuItem('Memorize'));
    host.wires[1]!.receive({ type: 'quick.error', code: 'quick_run_unavailable' });
    expect(shadows.root('dewee-ask-toast').querySelector('[role="status"]')!.textContent).toContain('needs Quick Actions');
  });

  describe('in a text field', () => {
    it('stays out of text fields unless the person turned that on', async () => {
      await boot();
      await focusField();
      expect(pillShown()).toBe(false);
    });

    it('offers the pill for text selected in a field, and Replace writes over that text only', async () => {
      await boot();
      field().focus();
      field().setSelectionRange(6, 13);
      release(field());
      await tick();
      expect(pillShown()).toBe(true);
      personClick(pillMore());
      expect(menuNames()).toContain('Translate');
      expect(menuNames()).toContain('Fix grammar');
      personClick(menuItem('Translate'));
      expect(host.wires[0]!.sent[0]).toMatchObject({ context: { selection: 'a apple' } });
      host.wires[0]!.receive({ type: 'message.completed', text: 'an apple' });
      await frame();
      personClick(buttonNamed(result(), 'Replace selection'));
      expect(field().value).toBe('i has an apple');
    });

    async function runGrammar() {
      await boot({ askInEditable: true });
      await focusField();
      personClick(pillMore());
      expect(menuNames()).toEqual(['Fix grammar', 'Ask in side panel']);
      personClick(menuItem('Fix grammar'));
      return host.wires[0]!;
    }

    it('sends the field with its label only when an action runs', async () => {
      await boot({ askInEditable: true });
      await focusField();
      expect(host.messages).toHaveLength(2);
      personClick(pillMore());
      expect(host.wires).toEqual([]);
      personClick(menuItem('Fix grammar'));
      expect(host.wires[0]!.sent[0]).toMatchObject({ actionId: 'grammar', context: { input: { value: 'i has a apple', label: 'Reply' } } });
    });

    it('shows a preview instead of replacing when no guard cleared the content', async () => {
      const wire = await runGrammar();
      wire.receive({ type: 'quick.started', mode: 'quick_generate', transport: 'chat_stream' });
      wire.receive({ type: 'message.completed', text: 'I have an apple.' });
      expect(field().value).toBe('i has a apple');
      expect(result().querySelector('.notice')!.textContent).toBe('Review the result before it changes your text.');
      expect(document.querySelector('dewee-ask-toast')).toBeNull();

      personClick(buttonNamed(result(), 'Replace all'));
      expect(field().value).toBe('I have an apple.');
      personClick(buttonNamed(result(), 'Undo'));
      expect(field().value).toBe('i has a apple');
    });

    it('replaces without a preview only when the guard answered clean, and offers Undo for it', async () => {
      const wire = await runGrammar();
      wire.receive({ type: 'quick.guard', status: 'clean', confirmationRequired: false });
      wire.receive({ type: 'message.completed', text: 'I have an apple.' });
      expect(field().value).toBe('I have an apple.');
      const toast = shadows.root('dewee-ask-toast');
      expect(toast.querySelector('[role="status"]')!.textContent).toContain('Text replaced.');
      personClick(buttonNamed(toast, 'Undo'));
      expect(field().value).toBe('i has a apple');
    });

    it('never replaces flagged content or a field the person edited meanwhile', async () => {
      const flagged = await runGrammar();
      flagged.receive({ type: 'quick.guard', status: 'suspicious', confirmationRequired: false });
      flagged.receive({ type: 'message.completed', text: 'I have an apple.' });
      expect(field().value).toBe('i has a apple');
      expect(result().querySelector('.banner')!.textContent).toContain('may contain instructions');
      controller!.dispose();

      const edited = await runGrammar();
      edited.receive({ type: 'quick.guard', status: 'clean', confirmationRequired: false });
      field().value = 'i has a apple!';
      field().dispatchEvent(new Event('input', { bubbles: true }));
      edited.receive({ type: 'message.completed', text: 'I have an apple.' });
      expect(field().value).toBe('i has a apple!');
    });

    it('asks before continuing past a warning that needs it, then runs with the override', async () => {
      const wire = await runGrammar();
      wire.receive({ type: 'quick.guard', status: 'malicious', confirmationRequired: true });
      personClick(buttonNamed(result(), 'Continue anyway'));
      expect(host.wires).toHaveLength(2);
      expect(host.wires[1]!.sent[0]).toMatchObject({ actionId: 'grammar', confirmedInjectionOverride: true });
      expect(wire.sent[0]).not.toHaveProperty('confirmedInjectionOverride');
    });

    it('never offers the pill or a menu in a password field', async () => {
      await boot({ askInEditable: true });
      const password = document.getElementById('pw') as HTMLInputElement;
      password.focus();
      release(password);
      await tick();
      expect(pillShown()).toBe(false);
      rightClick(password);
      host.fromWorker({ type: 'ask.openAtContextTarget' });
      expect(document.querySelector('dewee-ask-menu')).toBeNull();
      expect(host.wires).toEqual([]);
    });
  });

  describe("Chrome's right-click entry", () => {
    it('opens the menu for the post that was right-clicked, with its media', async () => {
      await boot();
      rightClick(document.getElementById('text')!);
      host.fromWorker({ type: 'ask.openAtContextTarget' });
      expect(menu().querySelector('.target .name')!.textContent).toMatch(/^article · \d+ characters$/);
      expect(menuNames()).toEqual(['Slop Detect', 'Translate', 'Ask in side panel']);
      expect(buttonNamed(menu(), 'Media (1)')).toBeDefined();
      expect(document.querySelector('dewee-ask-target')).not.toBeNull();
      expect(host.wires).toEqual([]);

      personClick(menuItem('Translate'));
      const sent = host.wires[0]!.sent[0] as { context: { elementSummary: string; mediaUrls?: string[] } };
      expect(sent.context.elementSummary).toContain('Dewee runs agents.');
      // Translate does not ask for media addresses, so none are sent.
      expect(sent.context).not.toHaveProperty('mediaUrls');
      expect(document.querySelector('dewee-ask-target')).toBeNull();
    });

    it('offers Replace for text selected in a field, keeping the selection while focus moves to the menu', async () => {
      await boot();
      const input = field();
      input.focus();
      input.setSelectionRange(6, 13);
      const inputs: Event[] = [];
      input.addEventListener('input', (event) => inputs.push(event));
      rightClick(input);
      host.fromWorker({ type: 'ask.openAtContextTarget' });
      // Focus leaves the field for the menu; the selection kept when it opened still counts.
      (document.activeElement as HTMLElement | null)?.blur();
      input.setSelectionRange(0, 0);
      personClick(menuItem('Translate'));
      host.wires[0]!.receive({ type: 'message.completed', text: 'an apple' });
      await frame();
      const shown = [...result().querySelectorAll<HTMLButtonElement>('.actions button')].filter((el) => !el.hidden).map((el) => el.textContent);
      expect(shown).toEqual(['Replace', 'Copy', 'Retry', 'Continue in the side panel']);
      personClick(buttonNamed(result(), 'Replace'));
      expect(input.value).toBe('i has an apple');
      expect(inputs.length).toBeGreaterThan(0);
      expect(buttonNamed(result(), 'Undo').hidden).toBe(false);
    });

    it('offers no Replace when nothing is selected in the field', async () => {
      await boot();
      field().focus();
      field().setSelectionRange(3, 3);
      rightClick(field());
      host.fromWorker({ type: 'ask.openAtContextTarget' });
      personClick(menuItem('Translate'));
      host.wires[0]!.receive({ type: 'message.completed', text: 'x' });
      await frame();
      const shown = [...result().querySelectorAll<HTMLButtonElement>('.actions button')].filter((el) => !el.hidden).map((el) => el.textContent);
      expect(shown).not.toContain('Replace');
    });

    it('runs a pinned action straight from the entry', async () => {
      await boot();
      rightClick(document.getElementById('text')!);
      host.fromWorker({ type: 'ask.runAtContextTarget', actionId: 'slop' });
      expect(host.wires[0]!.sent[0]).toMatchObject({ actionId: 'slop' });
      expect(document.querySelector('dewee-ask-badge')).not.toBeNull();
    });

    it('prefers the selected text when there is one', async () => {
      await boot();
      select(document.getElementById('text')!);
      rightClick(document.getElementById('text')!);
      host.fromWorker({ type: 'ask.runAtContextTarget', actionId: 'translate' });
      expect(host.wires[0]!.sent[0]).toMatchObject({ context: { selection: 'Dewee runs agents.' } });
    });

    it('listens to the service worker only, and only for actions this page was offered', async () => {
      await boot();
      rightClick(document.getElementById('text')!);
      host.fromWorker({ type: 'ask.openAtContextTarget' }, { id: 'another-extension' });
      host.fromWorker({ type: 'ask.openAtContextTarget' }, { id: RUNTIME_ID, tab: { id: 4 } });
      host.fromWorker({ type: 'ask.openAtContextTarget', html: '<b>x</b>' });
      host.fromWorker({ type: 'ask.selection', text: 'x' });
      expect(document.querySelector('dewee-ask-menu')).toBeNull();
      host.fromWorker({ type: 'ask.runAtContextTarget', actionId: 'not-offered' });
      expect(host.wires).toEqual([]);
      expect(document.querySelector('dewee-ask-menu, dewee-ask-result, dewee-ask-badge')).toBeNull();
    });

    it('does nothing without a right-click from the person, and uses one only once', async () => {
      await boot();
      host.fromWorker({ type: 'ask.openAtContextTarget' });
      expect(document.querySelector('dewee-ask-menu')).toBeNull();
      // A contextmenu event made by page script names no target.
      document.getElementById('text')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      host.fromWorker({ type: 'ask.openAtContextTarget' });
      expect(document.querySelector('dewee-ask-menu')).toBeNull();

      rightClick(document.getElementById('text')!);
      host.fromWorker({ type: 'ask.openAtContextTarget' });
      personKey(menu().querySelector('input')!, 'Escape');
      host.fromWorker({ type: 'ask.openAtContextTarget' });
      expect(document.querySelector('dewee-ask-menu')).toBeNull();
    });
  });

  it('opens the menu for an element picked with the inspector shortcut', async () => {
    await boot();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'I', code: 'KeyI', altKey: true, shiftKey: true, bubbles: true, cancelable: true, detail: 1 }));
    expect(document.querySelector('dewee-inspector')).not.toBeNull();
    const post = document.getElementById('post')!;
    post.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, composed: true, detail: 1 }));
    post.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, cancelable: true, detail: 1 }));
    expect(document.querySelector('dewee-inspector')).toBeNull();
    expect(menu().querySelector('.target .name')!.textContent).toMatch(/^article · /);
  });

  it('follows a setting changed elsewhere on the next refresh', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    expect(menuNames()).toContain('Translate');
    personKey(menu().querySelector('input')!, 'Escape');

    const next = fakeRuntime({ askInEditable: false, locale: 'vi', actions: [ACTIONS[4]!] });
    host.runtime.sendMessage = next.runtime.sendMessage;
    await controller!.refresh();
    await selectText();
    expect(pillRun().textContent).toBe('Hỏi Dewee');
    personClick(pillMore());
    expect(menuNames()).toEqual(['Ask in side panel']);
  });

  it('offers nothing when the worker says the feature is off', async () => {
    host = fakeRuntime({ askInEditable: true, locale: 'en', actions: ACTIONS });
    host.runtime.sendMessage = async () => ({ unexpected: true });
    controller = startAskDewee(document, host.runtime, byPerson);
    await controller.refresh();
    await selectText();
    personClick(pillMore());
    expect(menuNames()).toEqual([]);
    await focusField();
    expect(pillShown()).toBe(false);
  });

  it('takes everything of its own off the page on dispose and aborts what was running', async () => {
    await boot();
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Translate'));
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Slop Detect'));
    await selectText();
    personClick(pillMore());
    personClick(menuItem('Memorize'));
    await selectText();
    personClick(pillMore());
    expect(document.querySelectorAll('dewee-ask-menu, dewee-ask-result, dewee-ask-badge, dewee-ask-toast')).toHaveLength(4);
    controller!.dispose();
    controller = undefined;
    expect(document.querySelector('dewee-ask, dewee-ask-menu, dewee-ask-result, dewee-ask-badge, dewee-ask-toast, dewee-ask-target, dewee-inspector')).toBeNull();
    expect(host.wires.every((wire) => wire.disconnected)).toBe(true);
    expect(host.listening()).toBe(false);
  });
});
