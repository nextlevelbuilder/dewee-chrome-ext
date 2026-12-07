import { fakeBrowser } from 'wxt/testing/fake-browser';
import { onRuntimeMessage } from '@/background/service-worker';
import { BrowserSession } from '@/browser/session';

const tab = { id: 7, windowId: 3, url: 'https://shop.example.test/cart' } as chrome.tabs.Tab;
const pageSender = (patch: Partial<chrome.runtime.MessageSender> = {}): chrome.runtime.MessageSender => ({ id: fakeBrowser.runtime.id, tab, frameId: 0, url: tab.url, ...patch });
const panelSender = (): chrome.runtime.MessageSender => ({ id: fakeBrowser.runtime.id, url: fakeBrowser.runtime.getURL('/sidepanel.html') });

beforeEach(() => {
  vi.stubGlobal('chrome', { sidePanel: { open: vi.fn(async () => undefined) } });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('runtime message routing', () => {
  it('never lets a web page reach the browser control handlers', async () => {
    const handled = vi.spyOn(BrowserSession.prototype, 'handleRequest').mockResolvedValue({ ok: true });
    const sendResponse = vi.fn();
    for (const message of [
      { type: 'browser.control', state: 'active' },
      { type: 'browser.approval', id: '11111111-1111-4111-8111-111111111111', approve: true },
      { type: 'browser.grant.create', agentIds: [], origins: ['https://shop.example.test'], capabilities: ['browser.control'], ttlSeconds: 3600 },
    ]) {
      expect(onRuntimeMessage(message, pageSender(), sendResponse)).toBe(false);
    }
    expect(handled).not.toHaveBeenCalled();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('answers forbidden to a web subframe', async () => {
    const handled = vi.spyOn(BrowserSession.prototype, 'handleRequest').mockResolvedValue({ ok: true });
    const sendResponse = vi.fn();
    expect(onRuntimeMessage({ type: 'browser.control', state: 'active' }, pageSender({ frameId: 4, url: 'https://ads.example.net/frame' }), sendResponse)).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ ok: false, code: 'forbidden' }));
    expect(handled).not.toHaveBeenCalled();
  });

  it('passes the input notice from an owned tab to the session only', () => {
    const input = vi.spyOn(BrowserSession.prototype, 'onUserInput').mockImplementation(() => undefined);
    const handled = vi.spyOn(BrowserSession.prototype, 'handleRequest');
    expect(onRuntimeMessage({ type: 'browser.userInput' }, pageSender(), vi.fn())).toBe(false);
    expect(input).toHaveBeenCalledWith(7);
    expect(handled).not.toHaveBeenCalled();
  });

  it('passes the input notice from a child frame of the tab too, and nothing else from it', async () => {
    const input = vi.spyOn(BrowserSession.prototype, 'onUserInput').mockImplementation(() => undefined);
    const stop = vi.spyOn(BrowserSession.prototype, 'onPageStop').mockImplementation(() => undefined);
    const frame = pageSender({ frameId: 4, url: 'https://pay.example.net/card' });
    expect(onRuntimeMessage({ type: 'browser.userInput' }, frame, vi.fn())).toBe(false);
    expect(input).toHaveBeenCalledWith(7);

    // The notice has no fields: anything added to it is not a notice.
    input.mockClear();
    const sendResponse = vi.fn();
    expect(onRuntimeMessage({ type: 'browser.userInput', text: 'typed' }, frame, sendResponse)).toBe(true);
    expect(onRuntimeMessage({ type: 'browser.pageStop' }, frame, sendResponse)).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledTimes(2));
    expect(sendResponse).toHaveBeenCalledWith({ ok: false, code: 'forbidden' });
    expect(input).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it('takes no input notice from an extension page or another extension', async () => {
    const input = vi.spyOn(BrowserSession.prototype, 'onUserInput').mockImplementation(() => undefined);
    onRuntimeMessage({ type: 'browser.userInput' }, panelSender(), vi.fn());
    onRuntimeMessage({ type: 'browser.userInput' }, pageSender({ id: 'another-extension' }), vi.fn());
    expect(input).not.toHaveBeenCalled();
  });

  it('passes Stop from the in-page frame of a tab to the session only', () => {
    const stop = vi.spyOn(BrowserSession.prototype, 'onPageStop').mockImplementation(() => undefined);
    const handled = vi.spyOn(BrowserSession.prototype, 'handleRequest');
    expect(onRuntimeMessage({ type: 'browser.pageStop' }, pageSender(), vi.fn())).toBe(false);
    expect(stop).toHaveBeenCalledWith(7);
    expect(handled).not.toHaveBeenCalled();
  });

  it('passes Pause from the in-page indicator of a tab to the session only', () => {
    const pause = vi.spyOn(BrowserSession.prototype, 'onPagePause').mockImplementation(() => undefined);
    const handled = vi.spyOn(BrowserSession.prototype, 'handleRequest');
    const sendResponse = vi.fn();
    expect(onRuntimeMessage({ type: 'browser.pagePause' }, pageSender(), sendResponse)).toBe(false);
    expect(pause).toHaveBeenCalledWith(7);
    // Nothing that could resume or widen control is accepted from a page.
    for (const message of [{ type: 'browser.pagePause', state: 'active' }, { type: 'browser.pageResume' }, { type: 'browser.pageStop', tabId: 9 }]) {
      expect(onRuntimeMessage(message, pageSender(), sendResponse)).toBe(false);
    }
    expect(pause).toHaveBeenCalledTimes(1);
    expect(handled).not.toHaveBeenCalled();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('tells an in-page indicator whether its own tab is still controlled, and nothing else', async () => {
    const controls = vi.spyOn(BrowserSession.prototype, 'controls').mockImplementation(async (tabId) => tabId === 7);
    const yes = vi.fn();
    expect(onRuntimeMessage({ type: 'browser.pageCheck' }, pageSender(), yes)).toBe(true);
    await vi.waitFor(() => expect(yes).toHaveBeenCalledWith({ controlled: true }));
    // The tab asked about is the sender's own: a page cannot ask about another one.
    expect(controls).toHaveBeenCalledWith(7);

    const no = vi.fn();
    expect(onRuntimeMessage({ type: 'browser.pageCheck' }, pageSender({ tab: { ...tab, id: 8 } }), no)).toBe(true);
    await vi.waitFor(() => expect(no).toHaveBeenCalledWith({ controlled: false }));

    controls.mockRejectedValue(new Error('not ready'));
    const failed = vi.fn();
    expect(onRuntimeMessage({ type: 'browser.pageCheck' }, pageSender(), failed)).toBe(true);
    await vi.waitFor(() => expect(failed).toHaveBeenCalled());
    // An answer the worker could not work out never removes a live indicator.
    expect(failed).not.toHaveBeenCalledWith({ controlled: false });
  });

  it('routes browser requests from the side panel', async () => {
    const handled = vi.spyOn(BrowserSession.prototype, 'handleRequest').mockResolvedValue({ ok: true });
    const sendResponse = vi.fn();
    expect(onRuntimeMessage({ type: 'browser.control', state: 'paused' }, panelSender(), sendResponse)).toBe(true);
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ ok: true }));
    expect(handled).toHaveBeenCalledWith({ type: 'browser.control', state: 'paused' });
  });

  it("answers a web page's quick-action list request, and only that page", async () => {
    const handled = vi.spyOn(BrowserSession.prototype, 'handleRequest');
    const sendResponse = vi.fn();
    expect(onRuntimeMessage({ type: 'ask.actions.list' }, pageSender(), sendResponse)).toBe(true);
    // The feature is off in this worker, so the page learns nothing.
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalledWith({ askInEditable: false, locale: 'en', actions: [] }));
    expect(handled).not.toHaveBeenCalled();

    const fromPanel = vi.fn();
    expect(onRuntimeMessage({ type: 'ask.actions.list' }, panelSender(), fromPanel)).toBe(true);
    await vi.waitFor(() => expect(fromPanel).toHaveBeenCalledWith({ ok: false, code: 'invalid_request' }));
  });

  it('lets a web page open the side panel or Settings, and reach nothing else through those', () => {
    const handled = vi.spyOn(BrowserSession.prototype, 'handleRequest');
    const openOptions = vi.spyOn(fakeBrowser.runtime, 'openOptionsPage').mockResolvedValue(undefined as never);
    const sendResponse = vi.fn();
    expect(onRuntimeMessage({ type: 'ask.openSidePanelWithContext' }, pageSender(), sendResponse)).toBe(false);
    expect(chrome.sidePanel.open).toHaveBeenCalledWith({ windowId: 3 });
    expect(onRuntimeMessage({ type: 'ask.openOptions' }, pageSender(), sendResponse)).toBe(false);
    expect(openOptions).toHaveBeenCalledTimes(1);
    // The same messages from a subframe are refused like any other.
    expect(onRuntimeMessage({ type: 'ask.openOptions' }, pageSender({ frameId: 4, url: 'https://ads.example.net/frame' }), vi.fn())).toBe(true);
    expect(openOptions).toHaveBeenCalledTimes(1);
    expect(handled).not.toHaveBeenCalled();
    expect(sendResponse).not.toHaveBeenCalled();
  });
});
