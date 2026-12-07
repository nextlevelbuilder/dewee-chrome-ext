/** Shared by the quick-runner tests: a page's port, a signed-in profile and a client that answers from a script. */
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { DeweeApiError } from '../../../src/api/errors';
import { forgetQuickRunSupport, forgetQuickTab, type QuickRunnerDeps } from '../../../src/background/ask-quick-runner';
import { syncAskScript } from '../../../src/background/ask-selection';
import type { ChatEvent } from '../../../src/protocol/chat-events';
import { PRESET_IDS } from '../../../src/protocol/quick-action-presets';
import { isQuickTerminal, QUICK_PORT, quickPortEventSchema, type QuickPortEvent } from '../../../src/protocol/quick-port';
import type { QuickRunEvent } from '../../../src/protocol/quick-run';
import { defaultSettings, saveSettings, type Settings } from '../../../src/shared/settings';

export const TOKEN = 'dw_secret_token_value';
const registered = new Set<string>();
const chromeStub = {
  storage: { local: { setAccessLevel: vi.fn(async () => {}) } },
  scripting: {
    getRegisteredContentScripts: vi.fn(async ({ ids }: { ids: string[] }) => ids.filter((id) => registered.has(id)).map((id) => ({ id }))),
    registerContentScripts: vi.fn(async (scripts: { id: string }[]) => scripts.forEach((s) => registered.add(s.id))),
    unregisterContentScripts: vi.fn(async ({ ids }: { ids: string[] }) => ids.forEach((id) => registered.delete(id))),
  },
};

export const TAB_ID = 7;
export const tab = { id: TAB_ID, windowId: 3, url: 'https://news.example.com/story?id=4', title: 'Story' } as chrome.tabs.Tab;
export const pageSender = (patch: Partial<chrome.runtime.MessageSender> = {}): chrome.runtime.MessageSender => ({ id: fakeBrowser.runtime.id, tab, frameId: 0, url: tab.url, ...patch });

/** Call in `beforeEach`: a fresh `chrome`, no remembered tab counters and no remembered server support. */
export function resetQuickRunner(): void {
  registered.clear();
  vi.clearAllMocks();
  vi.stubGlobal('chrome', chromeStub);
  forgetQuickTab(TAB_ID);
  forgetQuickRunSupport();
}

export function fakePort(name: string = QUICK_PORT, sender: chrome.runtime.MessageSender | null = pageSender()) {
  const messages: Array<(message: unknown) => void> = [];
  const disconnects: Array<() => void> = [];
  const events: QuickPortEvent[] = [];
  const raw: unknown[] = [];
  const port = {
    name,
    sender: sender ?? undefined,
    disconnect: vi.fn(),
    postMessage: vi.fn((event: unknown) => {
      raw.push(event);
      events.push(quickPortEventSchema.parse(event));
    }),
    onMessage: { addListener: (listener: (message: unknown) => void) => messages.push(listener) },
    onDisconnect: { addListener: (listener: () => void) => disconnects.push(listener) },
  };
  return {
    port: port as unknown as chrome.runtime.Port,
    disconnect: port.disconnect,
    events,
    raw,
    send: (message: unknown) => messages.forEach((listener) => listener(message)),
    close: () => disconnects.forEach((listener) => listener()),
    ended: (runId: string) => vi.waitFor(() => expect(events.some((event) => event.runId === runId && isQuickTerminal(event))).toBe(true)),
    of: (runId: string) => events.filter((event) => event.runId === runId),
  };
}

export interface FakeClient {
  agents: ReturnType<typeof vi.fn>;
  streamChat: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  quickRun: ReturnType<typeof vi.fn>;
}

export interface FakeClientOptions {
  hold?: boolean;
  fail?: unknown;
  /** What `quick/run` answers. Absent: the server has no such endpoint (404), as an older Gateway. */
  quick?: { events?: QuickRunEvent[]; fail?: unknown; hold?: boolean };
}

const untilAborted = (signal?: AbortSignal) => new Promise<void>((resolve) => (signal?.aborted ? resolve() : signal?.addEventListener('abort', () => resolve(), { once: true })));

/** A client whose chat stream yields `events`; with `hold` a stream then waits until the request is aborted. */
export function fakeClient(events: ChatEvent[], options: FakeClientOptions = {}): FakeClient {
  return {
    agents: vi.fn(async () => ({ super_agent_key: 'super', agents: [{ key: 'super', is_super: true }] })),
    abort: vi.fn(async () => true),
    streamChat: vi.fn(async function* (_workspace: string, _body: unknown, signal?: AbortSignal) {
      if (options.fail) throw options.fail;
      for (const event of events) yield event;
      if (options.hold) {
        await untilAborted(signal);
        throw new DeweeApiError(0, 'aborted', 'aborted');
      }
    }),
    quickRun: vi.fn(async function* (_workspace: string, _body: unknown, signal?: AbortSignal) {
      const quick = options.quick;
      if (!quick) throw new DeweeApiError(404, 'quick_run_unavailable', 'no quick/run');
      if (quick.fail) throw quick.fail;
      for (const event of quick.events ?? []) yield event;
      if (quick.hold) {
        await untilAborted(signal);
        throw new DeweeApiError(0, 'aborted', 'aborted');
      }
    }),
  };
}

export const deps = (client: FakeClient, now = () => Date.now()): QuickRunnerDeps & { createClient: ReturnType<typeof vi.fn> } => ({ createClient: vi.fn(() => client as never), now });

export const STREAM: ChatEvent[] = [
  { type: 'chat.started', runId: 'chat_run', sessionKey: 'sess_1' },
  { type: 'message.delta', delta: 'Xin ' },
  { type: 'message.delta', delta: 'chào' },
  { type: 'message.completed', content: 'Xin chào', media: [] },
];

export async function configure(patch: Partial<Settings> = {}, on = true) {
  vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(true as never);
  const settings = defaultSettings();
  await saveSettings({
    ...settings,
    profiles: [{ id: 'p_gw', name: 'Gateway', kind: 'gateway', origin: 'https://gw.example.test', remember: true }],
    activeProfileId: 'p_gw',
    selections: { p_gw: { workspaceId: 'ws_1', workspaces: { ws_1: { agentKey: 'writer', sessions: {} } } } },
    ...patch,
    prefs: { ...settings.prefs, locale: 'en', ...patch.prefs, askOnSelection: on },
  });
  expect(await syncAskScript()).toBe(on);
}

export const run = (runId: string, patch: Record<string, unknown> = {}) => ({ type: 'run', runId, actionId: PRESET_IDS.translate, context: { selection: 'Hello' }, ...patch });
