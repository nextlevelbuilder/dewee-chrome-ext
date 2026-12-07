import { fakeBrowser } from 'wxt/testing/fake-browser';
import { handleAskActionsList, handleAskOpenOptions, handleAskOpenSidePanel, handleAskPosition, handleAskSelection, isFromExtensionPage, isFromWebPage, syncAskScript } from '../../../src/background/ask-selection';
import { askActionsResponseSchema, type AskActionsResponse } from '../../../src/protocol/ask-actions';
import { ASK_DRAFT_KEY } from '../../../src/protocol/ask-selection';
import { builtInQuickActions, PRESET_IDS } from '../../../src/protocol/quick-action-presets';
import { customActionSchema } from '../../../src/protocol/quick-actions';
import { saveSettings, defaultSettings, type Settings } from '../../../src/shared/settings';

const registered = new Set<string>();
const setAccessLevel = vi.fn(async () => {});
const chromeStub = {
  storage: { local: { setAccessLevel } },
  sidePanel: { open: vi.fn(async () => {}) },
  scripting: {
    getRegisteredContentScripts: vi.fn(async ({ ids }: { ids: string[] }) => ids.filter((id) => registered.has(id)).map((id) => ({ id }))),
    registerContentScripts: vi.fn(async (scripts: { id: string }[]) => scripts.forEach((s) => registered.add(s.id))),
    unregisterContentScripts: vi.fn(async ({ ids }: { ids: string[] }) => ids.forEach((id) => registered.delete(id))),
  },
};

async function setAsk(on: boolean) {
  const settings = defaultSettings();
  await saveSettings({ ...settings, prefs: { ...settings.prefs, askOnSelection: on } });
}

const tab = { id: 7, windowId: 3, url: 'https://example.com/page?token=abc' } as chrome.tabs.Tab;
const pageSender = (patch: Partial<chrome.runtime.MessageSender> = {}): chrome.runtime.MessageSender => ({ id: fakeBrowser.runtime.id, tab, frameId: 0, url: tab.url, ...patch });
const message = { type: 'ask.selection', text: 'Selected words', url: 'https://example.com/page', title: 'Example' };

beforeEach(() => {
  registered.clear();
  vi.clearAllMocks();
  vi.stubGlobal('chrome', chromeStub);
});
afterEach(() => vi.unstubAllGlobals());

describe('isFromWebPage', () => {
  it('accepts only this extension’s content script in a top-level web page', () => {
    expect(isFromWebPage(pageSender())).toBe(true);
    expect(isFromWebPage(pageSender({ id: 'other-extension' }))).toBe(false);
    expect(isFromWebPage(pageSender({ frameId: 2 }))).toBe(false);
    expect(isFromWebPage(pageSender({ tab: undefined }))).toBe(false);
    expect(isFromWebPage(pageSender({ url: fakeBrowser.runtime.getURL('/options.html') }))).toBe(false);
    // Chrome's frame type wins over the id, which stays non-zero for an activated prerendered page.
    expect(isFromWebPage(pageSender({ frameId: 5, frameType: 'outermost_frame' } as Partial<chrome.runtime.MessageSender>))).toBe(true);
    expect(isFromWebPage(pageSender({ frameId: 0, frameType: 'sub_frame' } as Partial<chrome.runtime.MessageSender>))).toBe(false);
  });
});

describe('isFromExtensionPage', () => {
  it('accepts only this extension’s own pages, never a content script in a web page or frame', () => {
    expect(isFromExtensionPage({ id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL('/sidepanel.html') })).toBe(true);
    expect(isFromExtensionPage(pageSender())).toBe(false);
    expect(isFromExtensionPage(pageSender({ frameId: 3, url: 'https://ads.example.net/frame' }))).toBe(false);
    expect(isFromExtensionPage({ id: 'other-extension', url: fakeBrowser.runtime.getURL('/sidepanel.html') })).toBe(false);
  });
});

describe('handleAskSelection', () => {
  it('opens the side panel before awaiting anything, then stores the draft for that window', async () => {
    await setAsk(true);
    expect(handleAskSelection(message, pageSender())).toBe(true);
    expect(chromeStub.sidePanel.open).toHaveBeenCalledWith({ windowId: 3 });

    await vi.waitFor(async () => expect((await fakeBrowser.storage.session.get(ASK_DRAFT_KEY))[ASK_DRAFT_KEY]).toBeDefined());
    const draft = (await fakeBrowser.storage.session.get(ASK_DRAFT_KEY))[ASK_DRAFT_KEY] as { text: string; windowId: number };
    expect(draft.windowId).toBe(3);
    expect(draft.text).toBe('> Selected words\n\nSource: Example — https://example.com/page\n\n');
  });

  it('opens nothing and stores nothing for an invalid message or an extension page', async () => {
    await setAsk(true);
    expect(handleAskSelection({ ...message, type: 'auth.signOut' }, pageSender())).toBe(false);
    expect(handleAskSelection(message, pageSender({ url: fakeBrowser.runtime.getURL('/sidepanel.html') }))).toBe(false);
    expect(chromeStub.sidePanel.open).not.toHaveBeenCalled();
  });

  it('stores no draft once the feature is turned off, even from a page that still has the script', async () => {
    await setAsk(false);
    handleAskSelection(message, pageSender());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await fakeBrowser.storage.session.get(ASK_DRAFT_KEY)).toEqual({});
  });
});

describe('syncAskScript', () => {
  // Runs first: once storage.local is locked, the module remembers it.
  it('keeps the page script off while storage.local cannot be limited to extension pages', async () => {
    vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(true as never);
    await setAsk(true);
    setAccessLevel.mockRejectedValueOnce(new Error('unsupported'));
    expect(await syncAskScript()).toBe(false);
    expect(registered.size).toBe(0);
    expect(await syncAskScript()).toBe(true);
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
  });

  it('registers the page script only when the preference is on and site access is granted', async () => {
    const contains = vi.spyOn(fakeBrowser.permissions, 'contains');
    await setAsk(true);
    contains.mockResolvedValue(false as never);
    expect(await syncAskScript()).toBe(false);
    expect(registered.size).toBe(0);

    contains.mockResolvedValue(true as never);
    expect(await syncAskScript()).toBe(true);
    expect(chromeStub.scripting.registerContentScripts).toHaveBeenCalledWith([expect.objectContaining({ id: 'ask-dewee', matches: ['https://*/*'], allFrames: false, persistAcrossSessions: false })]);

    await setAsk(false);
    expect(await syncAskScript()).toBe(false);
    expect(registered.size).toBe(0);
  });
});

describe('a page script left over after the feature is turned off', () => {
  it('opens no panel once the worker knows the script is off', async () => {
    vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(true as never);
    await setAsk(false);
    expect(await syncAskScript()).toBe(false);
    expect(handleAskSelection(message, pageSender())).toBe(false);
    expect(chromeStub.sidePanel.open).not.toHaveBeenCalled();
  });
});
describe('handleAskPosition', () => {
  it('answers a top-level page with the button placement only', async () => {
    const settings = defaultSettings();
    await saveSettings({ ...settings, prefs: { ...settings.prefs, askButtonPosition: 'left' } });
    const answer = await new Promise<unknown>((resolve) => expect(handleAskPosition({ type: 'ask.position' }, pageSender(), resolve)).toBe(true));
    expect(answer).toBe('left');
  });
  it('ignores other senders and messages', () => {
    const reply = vi.fn();
    expect(handleAskPosition({ type: 'ask.position' }, pageSender({ frameId: 2 }), reply)).toBe(false);
    expect(handleAskPosition({ type: 'settings' }, pageSender(), reply)).toBe(false);
    expect(reply).not.toHaveBeenCalled();
  });
});

describe('handleAskActionsList', () => {
  const request = { type: 'ask.actions.list' };
  const ask = (sender = pageSender()) => new Promise<AskActionsResponse>((resolve) => expect(handleAskActionsList(request, sender, resolve)).toBe(true));
  const custom = (id: string, patch: Record<string, unknown> = {}) =>
    customActionSchema.parse({ id, name: id, triggers: ['selection'], output: 'popover', execution: { kind: 'quick_generate', promptTemplate: 'SECRET PROMPT', systemHint: 'SECRET HINT' }, ...patch });

  async function turnOn(patch: Partial<Settings> = {}) {
    vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(true as never);
    const settings = defaultSettings();
    await saveSettings({ ...settings, ...patch, prefs: { ...settings.prefs, locale: 'en', ...patch.prefs, askOnSelection: true } });
    expect(await syncAskScript()).toBe(true);
  }

  it('answers a top-level page with the built-in actions and nothing else about the settings', async () => {
    await turnOn({ profiles: [{ id: 'p_gw', name: 'Gateway', kind: 'gateway', origin: 'https://gw.example.test', remember: true }], activeProfileId: 'p_gw' });
    const answer = await ask();
    expect(Object.keys(answer).sort()).toEqual(['actions', 'askInEditable', 'locale']);
    expect(answer.askInEditable).toBe(false);
    expect(answer.actions.map((action) => action.id)).toEqual(Object.values(PRESET_IDS));
    expect(askActionsResponseSchema.safeParse(answer).success).toBe(true);
    expect(JSON.stringify(answer)).not.toMatch(/gw\.example\.test|p_gw|profile|authorization|credential/i);
  });

  it('sends a menu\'s worth of each action: no prompt, policy, site list or agent key', async () => {
    await turnOn({
      prefs: { ...defaultSettings().prefs, askInEditable: true },
      quickActions: [
        custom('qa_gen', { order: 20, siteFilter: { mode: 'only', hosts: ['example.com', 'intranet.corp.test'] }, context: { selection: true, pageMeta: true, mediaUrls: false } }),
        custom('qa_agent', { order: 21, execution: { kind: 'agent', agentKey: 'secret-agent', promptTemplate: 'SECRET PROMPT' }, output: 'sidepanel' }),
      ],
    });
    const answer = await ask();
    expect(answer.askInEditable).toBe(true);
    const generated = answer.actions.find((action) => action.id === 'qa_gen')!;
    expect(Object.keys(generated).sort()).toEqual(['autoReplace', 'context', 'icon', 'id', 'kind', 'name', 'order', 'output', 'params', 'pinned', 'triggers']);
    expect(generated).toMatchObject({ kind: 'quick_generate', context: ['selection', 'pageMeta'], params: [] });
    expect(answer.actions.find((action) => action.id === PRESET_IDS.translate)!.params).toEqual([expect.objectContaining({ key: 'lang', default: 'English' })]);
    const wire = JSON.stringify(answer);
    for (const hidden of ['SECRET', 'secret-agent', 'intranet.corp.test', 'siteFilter', 'promptTemplate', 'rules', 'verdicts', 'Opens with a generic']) expect(wire).not.toContain(hidden);
  });

  it('applies the site filter for the tab it came from and leaves out disabled actions', async () => {
    await turnOn({
      quickActions: [
        custom('qa_only_fb', { order: 20, siteFilter: { mode: 'only', hosts: ['*.facebook.com'] } }),
        custom('qa_not_here', { order: 21, siteFilter: { mode: 'exclude', hosts: ['example.com'] } }),
        custom('qa_off', { order: 22, enabled: false }),
        { ...builtInQuickActions('en')[1]!, enabled: false },
      ],
    });
    const here = (await ask()).actions.map((action) => action.id);
    expect(here).not.toContain('qa_only_fb');
    expect(here).not.toContain('qa_not_here');
    expect(here).not.toContain('qa_off');
    expect(here).not.toContain(PRESET_IDS.translate);
    expect(here).toContain(PRESET_IDS.slopDetect);

    const facebook = { ...tab, url: 'https://www.facebook.com/feed' } as chrome.tabs.Tab;
    const there = (await ask(pageSender({ tab: facebook, url: facebook.url }))).actions.map((action) => action.id);
    expect(there).toEqual(expect.arrayContaining(['qa_only_fb', 'qa_not_here']));
  });

  it('answers in the interface language', async () => {
    await turnOn({ prefs: { ...defaultSettings().prefs, locale: 'vi' } });
    expect((await ask()).actions.find((action) => action.id === PRESET_IDS.translate)!.name).toBe('Dịch');
  });

  it('ignores other senders and messages', () => {
    const reply = vi.fn();
    expect(handleAskActionsList(request, pageSender({ frameId: 2 }), reply)).toBe(false);
    expect(handleAskActionsList(request, { id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL('/options.html') }, reply)).toBe(false);
    expect(handleAskActionsList({ ...request, extra: true }, pageSender(), reply)).toBe(false);
    expect(handleAskActionsList({ type: 'ask.position' }, pageSender(), reply)).toBe(false);
    expect(reply).not.toHaveBeenCalled();
  });

  it('gives an empty list once the feature is off, even to a page that still has the script', async () => {
    await turnOn();
    await setAsk(false);
    expect(await ask()).toEqual({ askInEditable: false, locale: 'en', actions: [] });
    expect(await syncAskScript()).toBe(false);
    expect(await ask()).toEqual({ askInEditable: false, locale: 'en', actions: [] });
  });
});

describe('handleAskOpenSidePanel', () => {
  const open = { type: 'ask.openSidePanelWithContext', text: 'Quoted words' };
  const draft = async () => (await fakeBrowser.storage.session.get(ASK_DRAFT_KEY))[ASK_DRAFT_KEY] as { text: string; windowId: number } | undefined;
  const titled = () => pageSender({ tab: { ...tab, title: 'Tab title' } as chrome.tabs.Tab });

  beforeEach(async () => {
    await fakeBrowser.storage.session.remove(ASK_DRAFT_KEY);
    vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(true as never);
    await setAsk(true);
    await syncAskScript();
  });

  it('opens the panel before awaiting anything and quotes the text with the title and address of the tab', async () => {
    expect(handleAskOpenSidePanel(open, titled())).toBe(true);
    expect(chromeStub.sidePanel.open).toHaveBeenCalledWith({ windowId: 3 });
    await vi.waitFor(async () => expect(await draft()).toBeDefined());
    const kept = (await draft())!;
    expect(kept.windowId).toBe(3);
    expect(kept.text).toContain('> Quoted words');
    expect(kept.text).toContain('Tab title');
    expect(kept.text).toContain('https://example.com/page');
    // The address is the tab's, cleaned of its query; a page cannot name another one.
    expect(kept.text).not.toContain('token=abc');
  });

  it('just opens the panel when there is nothing to quote', async () => {
    expect(handleAskOpenSidePanel({ type: 'ask.openSidePanelWithContext' }, titled())).toBe(true);
    expect(chromeStub.sidePanel.open).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await draft()).toBeUndefined();
  });

  it('takes no address or title from the message, and nothing from another sender', async () => {
    expect(handleAskOpenSidePanel({ ...open, url: 'https://evil.example/' }, titled())).toBe(false);
    expect(handleAskOpenSidePanel({ ...open, title: 'Fake' }, titled())).toBe(false);
    expect(handleAskOpenSidePanel(open, pageSender({ frameId: 2 }))).toBe(false);
    expect(handleAskOpenSidePanel(open, pageSender({ id: 'other-extension' }))).toBe(false);
    expect(handleAskOpenSidePanel(open, { id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL('/sidepanel.html') })).toBe(false);
    expect(handleAskOpenSidePanel({ type: 'ask.selection', text: 'x', url: 'https://example.com/', title: 'T' }, titled())).toBe(false);
    expect(chromeStub.sidePanel.open).not.toHaveBeenCalled();
  });

  it('opens nothing for a page whose script outlived the feature', async () => {
    await setAsk(false);
    expect(await syncAskScript()).toBe(false);
    expect(handleAskOpenSidePanel(open, titled())).toBe(true);
    expect(chromeStub.sidePanel.open).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await draft()).toBeUndefined();
  });
});

describe('handleAskOpenOptions', () => {
  beforeEach(async () => {
    vi.spyOn(fakeBrowser.permissions, 'contains').mockResolvedValue(true as never);
    await setAsk(true);
    await syncAskScript();
  });
  afterEach(() => vi.restoreAllMocks());

  it('opens Settings for the page script of a top-level page only', () => {
    const openOptions = vi.spyOn(fakeBrowser.runtime, 'openOptionsPage').mockResolvedValue(undefined as never);
    expect(handleAskOpenOptions({ type: 'ask.openOptions' }, pageSender())).toBe(true);
    expect(openOptions).toHaveBeenCalledTimes(1);
    expect(handleAskOpenOptions({ type: 'ask.openOptions', section: 'credentials' }, pageSender())).toBe(false);
    expect(handleAskOpenOptions({ type: 'ask.openOptions' }, pageSender({ frameId: 2 }))).toBe(false);
    expect(handleAskOpenOptions({ type: 'ask.position' }, pageSender())).toBe(false);
    expect(openOptions).toHaveBeenCalledTimes(1);
  });

  it('opens nothing once the feature is off', async () => {
    const openOptions = vi.spyOn(fakeBrowser.runtime, 'openOptionsPage').mockResolvedValue(undefined as never);
    await setAsk(false);
    expect(await syncAskScript()).toBe(false);
    expect(handleAskOpenOptions({ type: 'ask.openOptions' }, pageSender())).toBe(true);
    expect(openOptions).not.toHaveBeenCalled();
  });
});
