import { fakeBrowser } from 'wxt/testing/fake-browser';
import { ASK_MENU_OPEN, ASK_MENU_PINNED_MAX, ASK_MENU_ROOT, askMenuMessage, onAskMenuClicked, syncAskMenu } from '../../../src/background/ask-context-menu';
import { syncAskScript } from '../../../src/background/ask-selection';
import { PRESET_IDS } from '../../../src/protocol/quick-action-presets';
import { customActionSchema } from '../../../src/protocol/quick-actions';
import { askMenuMessageSchema } from '../../../src/protocol/quick-port';
import { defaultSettings, saveSettings, type Settings } from '../../../src/shared/settings';

type Item = chrome.contextMenus.CreateProperties;
let items: Item[];
const registered = new Set<string>();
const chromeStub = {
  runtime: { lastError: undefined as unknown },
  storage: { local: { setAccessLevel: vi.fn(async () => {}) } },
  sidePanel: { open: vi.fn(async () => {}) },
  scripting: {
    getRegisteredContentScripts: vi.fn(async ({ ids }: { ids: string[] }) => ids.filter((id) => registered.has(id)).map((id) => ({ id }))),
    registerContentScripts: vi.fn(async (scripts: { id: string }[]) => scripts.forEach((s) => registered.add(s.id))),
    unregisterContentScripts: vi.fn(async ({ ids }: { ids: string[] }) => ids.forEach((id) => registered.delete(id))),
  },
  contextMenus: {
    removeAll: vi.fn(async () => {
      items = [];
    }),
    create: vi.fn((properties: Item, done?: () => void) => {
      items.push(properties);
      done?.();
    }),
  },
};

async function configure(on: boolean, patch: Partial<Settings> = {}) {
  vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(true as never);
  const settings = defaultSettings();
  await saveSettings({ ...settings, ...patch, prefs: { ...settings.prefs, locale: 'en', ...patch.prefs, askOnSelection: on } });
  expect(await syncAskScript()).toBe(on);
}

const pinned = (id: string, patch: Record<string, unknown> = {}) =>
  customActionSchema.parse({ id, name: `Action ${id}`, pinned: true, triggers: ['selection'], output: 'popover', execution: { kind: 'quick_generate', promptTemplate: 'SECRET PROMPT' }, ...patch });

const tab = { id: 7, windowId: 3, url: 'https://example.com/' } as chrome.tabs.Tab;

beforeEach(() => {
  items = [];
  registered.clear();
  vi.clearAllMocks();
  vi.stubGlobal('chrome', chromeStub);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('syncAskMenu', () => {
  it('adds one entry with the menu and the pinned actions, on https pages only', async () => {
    await configure(true);
    await syncAskMenu();
    expect(chromeStub.contextMenus.removeAll).toHaveBeenCalledTimes(1);
    expect(items[0]).toMatchObject({ id: ASK_MENU_ROOT, title: 'Ask Dewee' });
    expect(items[1]).toMatchObject({ id: ASK_MENU_OPEN, parentId: ASK_MENU_ROOT, title: 'Open actions…' });
    // The built-in slop check is pinned.
    expect(items.slice(2).map((item) => item.id)).toEqual([`ask-dewee:run:${PRESET_IDS.slopDetect}`]);
    for (const item of items) {
      expect(item.documentUrlPatterns).toEqual(['https://*/*']);
      expect(item.contexts).toEqual(['selection', 'page', 'image', 'video', 'audio', 'editable']);
    }
  });

  it('lists at most a few pinned, enabled actions and nothing of their prompts', async () => {
    const actions = [...Array.from({ length: ASK_MENU_PINNED_MAX + 3 }, (_, i) => pinned(`c_${i}`)), pinned('c_off', { enabled: false })];
    await configure(true, { quickActions: actions });
    await syncAskMenu();
    const listed = items.slice(2);
    expect(listed).toHaveLength(ASK_MENU_PINNED_MAX);
    expect(listed.every((item) => item.parentId === ASK_MENU_ROOT)).toBe(true);
    expect(listed.map((item) => item.id)).not.toContain('ask-dewee:run:c_off');
    expect(JSON.stringify(items)).not.toContain('SECRET PROMPT');
  });

  it('marks actions that continue in the side panel, so the panel can open on the click', async () => {
    await configure(true, { quickActions: [pinned('c_panel', { output: 'sidepanel' }), pinned('c_agent', { execution: { kind: 'agent', promptTemplate: 'Go', openSidePanel: true } }), pinned('c_run')] });
    await syncAskMenu();
    const ids = items.map((item) => item.id);
    expect(ids).toContain('ask-dewee:panel:c_panel');
    expect(ids).toContain('ask-dewee:panel:c_agent');
    expect(ids).toContain('ask-dewee:run:c_run');
  });

  it('uses the chosen language', async () => {
    await configure(true, { prefs: { ...defaultSettings().prefs, locale: 'vi' } });
    await syncAskMenu();
    expect(items[0]!.title).toBe('Hỏi Dewee');
    expect(items[1]!.title).toBe('Mở menu hành động…');
  });

  it('removes the entry when the feature is off', async () => {
    await configure(true);
    await syncAskMenu();
    expect(items.length).toBeGreaterThan(0);
    const created = chromeStub.contextMenus.create.mock.calls.length;
    await configure(false);
    await syncAskMenu();
    expect(items).toEqual([]);
    expect(chromeStub.contextMenus.create).toHaveBeenCalledTimes(created);
  });

  it('rebuilds one at a time, so two changes never leave doubled items', async () => {
    await configure(true);
    await Promise.all([syncAskMenu(), syncAskMenu(), syncAskMenu()]);
    expect(items.map((item) => item.id)).toEqual([ASK_MENU_ROOT, ASK_MENU_OPEN, `ask-dewee:run:${PRESET_IDS.slopDetect}`]);
  });
});

describe('askMenuMessage', () => {
  it('names the chosen item and nothing else', () => {
    expect(askMenuMessage(ASK_MENU_OPEN)).toEqual({ type: 'ask.openAtContextTarget' });
    expect(askMenuMessage('ask-dewee:run:preset.translate')).toEqual({ type: 'ask.runAtContextTarget', actionId: 'preset.translate' });
    expect(askMenuMessage('ask-dewee:panel:preset.side-panel')).toEqual({ type: 'ask.runAtContextTarget', actionId: 'preset.side-panel' });
    for (const other of [ASK_MENU_ROOT, 'someone-elses-item', 12]) expect(askMenuMessage(other)).toBeNull();
  });
});

describe('onAskMenuClicked', () => {
  const info = (menuItemId: string | number) => ({ menuItemId, selectionText: 'PAGE SECRET', linkUrl: 'https://example.com/private?token=abc', srcUrl: 'https://example.com/a.png', pageUrl: 'https://example.com/' }) as chrome.contextMenus.OnClickData;

  it('tells the top frame of that tab which item was chosen, and nothing Chrome reported about the click', async () => {
    await configure(true);
    const send = vi.spyOn(fakeBrowser.tabs, 'sendMessage').mockResolvedValue(undefined as never);
    onAskMenuClicked(info('ask-dewee:run:preset.translate'), tab);
    expect(send).toHaveBeenCalledTimes(1);
    const [tabId, message, options] = send.mock.calls[0] as unknown as [number, unknown, unknown];
    expect(tabId).toBe(7);
    expect(options).toEqual({ frameId: 0 });
    expect(askMenuMessageSchema.parse(message)).toEqual({ type: 'ask.runAtContextTarget', actionId: 'preset.translate' });
    expect(JSON.stringify(message)).not.toMatch(/PAGE SECRET|token=abc|a\.png/);
    expect(chromeStub.sidePanel.open).not.toHaveBeenCalled();
  });

  it('opens the side panel at once for an action that continues there', async () => {
    await configure(true);
    const send = vi.spyOn(fakeBrowser.tabs, 'sendMessage').mockResolvedValue(undefined as never);
    onAskMenuClicked(info('ask-dewee:panel:preset.side-panel'), tab);
    expect(chromeStub.sidePanel.open).toHaveBeenCalledWith({ windowId: 3 });
    expect(send).toHaveBeenCalledWith(7, { type: 'ask.runAtContextTarget', actionId: 'preset.side-panel' }, { frameId: 0 });
  });

  it('does nothing for another item, a click without a tab, or once the feature is off', async () => {
    await configure(true);
    const send = vi.spyOn(fakeBrowser.tabs, 'sendMessage').mockResolvedValue(undefined as never);
    onAskMenuClicked(info('someone-elses-item'), tab);
    onAskMenuClicked(info(ASK_MENU_OPEN), undefined);
    onAskMenuClicked(info(ASK_MENU_OPEN), { ...tab, id: undefined } as chrome.tabs.Tab);
    await configure(false);
    onAskMenuClicked(info(ASK_MENU_OPEN), tab);
    expect(send).not.toHaveBeenCalled();
    expect(chromeStub.sidePanel.open).not.toHaveBeenCalled();
  });

  it('survives a tab that has no page script', async () => {
    await configure(true);
    vi.spyOn(fakeBrowser.tabs, 'sendMessage').mockRejectedValue(new Error('Receiving end does not exist'));
    expect(() => onAskMenuClicked(info(ASK_MENU_OPEN), tab)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
