import { act, renderHook, waitFor } from '@testing-library/react';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { CaptureOutcome } from '@/page-context/capture';
import type { PageContextEnvelope } from '@/protocol/page-context';
import { MAX_PAGE_CONTEXT_SITES, usePageContext, type PageContextOptions } from '@/sidepanel/use-page-context';

const capturePage = vi.hoisted(() => vi.fn<(tabId: number, origin: string) => Promise<CaptureOutcome>>());
vi.mock('@/page-context/capture', () => ({ capturePage }));

type Listener = (...args: never[]) => void;
function emitter() {
  const listeners = new Set<Listener>();
  return {
    addListener: (listener: Listener) => void listeners.add(listener),
    removeListener: (listener: Listener) => void listeners.delete(listener),
    emit: (...args: unknown[]) => listeners.forEach((listener) => (listener as (...a: unknown[]) => void)(...args)),
    count: () => listeners.size,
  };
}

const events = { activated: emitter(), updated: emitter(), removed: emitter(), permissionAdded: emitter(), permissionRemoved: emitter() };
let front: { id?: number; windowId?: number; url?: string } | undefined;
const query = vi.fn(async () => (front ? [front] : []));
const request = vi.fn(async (_permissions: { origins?: string[] }) => true);
const removePermission = vi.fn();

const envelope = (url: string, text = 'Page text'): PageContextEnvelope => ({ version: 1, url, content: { format: 'markdown', text, truncated: false } });
const ready = (url: string, text?: string): CaptureOutcome => ({ kind: 'ready', envelope: envelope(url, text) });

const SHOP = 'https://shop.example';
const DOCS = 'https://docs.example';

function mount(initial: Partial<PageContextOptions> = {}) {
  let sites: string[] = [...(initial.sites ?? [])];
  const setSites = vi.fn((change: (list: string[]) => string[]) => {
    sites = change(sites);
    hook.rerender({ ...props, sites });
  });
  const props: PageContextOptions = { enabled: true, supported: true, ...initial, sites, setSites };
  const hook = renderHook((p: PageContextOptions) => usePageContext(p), { initialProps: { ...props, sites } });
  return { ...hook, setSites, props: () => ({ ...props, sites }) };
}

const kind = (hook: { result: { current: { view: { kind: string } } } }) => hook.result.current.view.kind;
/** Lets the debounce timers of the hook (150 and 400 ms) run. */
const settle = (ms = 500) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

/** How long ago the side panel document loaded, as the hook sees it. */
let panelAge = 100;
const realNow = performance.now.bind(performance);

beforeEach(() => {
  panelAge = 100;
  const base = realNow();
  vi.spyOn(performance, 'now').mockImplementation(() => panelAge + realNow() - base);
  capturePage.mockReset();
  capturePage.mockImplementation(async (_tab, origin) => ready(`${origin}/`));
  query.mockClear();
  request.mockReset();
  request.mockImplementation(async () => true);
  removePermission.mockReset();
  front = { id: 1, windowId: 10, url: `${SHOP}/mug` };
  Object.assign(fakeBrowser.tabs, { query, onActivated: events.activated, onUpdated: events.updated, onRemoved: events.removed });
  Object.assign(fakeBrowser.permissions, { request, remove: removePermission, onAdded: events.permissionAdded, onRemoved: events.permissionRemoved });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('usePageContext: off by default and gated by the server', () => {
  it('looks at no tab while the preference is off', async () => {
    const hook = mount({ enabled: false });
    await settle();
    expect(kind(hook)).toBe('off');
    expect(query).not.toHaveBeenCalled();
    expect(capturePage).not.toHaveBeenCalled();
    expect(hook.result.current.take()).toBeUndefined();
    expect(events.activated.count() + events.updated.count() + events.permissionRemoved.count()).toBe(0);
  });

  it('looks at no tab when the server does not accept page context', async () => {
    const hook = mount({ supported: false, sites: [SHOP] });
    await settle();
    expect(kind(hook)).toBe('unsupported');
    expect(query).not.toHaveBeenCalled();
    expect(capturePage).not.toHaveBeenCalled();
    expect(hook.result.current.take()).toBeUndefined();
  });

  it('drops the capture at once when the preference is turned off', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    hook.rerender({ ...hook.props(), enabled: false });
    expect(hook.result.current.take()).toBeUndefined();
    await waitFor(() => expect(kind(hook)).toBe('off'));
  });

  it('drops the capture when the server stops listing the version', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    hook.rerender({ ...hook.props(), supported: false });
    expect(hook.result.current.take()).toBeUndefined();
    await waitFor(() => expect(kind(hook)).toBe('unsupported'));
  });
});

describe('usePageContext: which page may be read', () => {
  it('reads the tab the panel was opened on', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    expect(capturePage).toHaveBeenCalledWith(1, SHOP);
    expect(hook.result.current.take()).toEqual(envelope(`${SHOP}/`));
    expect(hook.result.current.view).toMatchObject({ host: 'shop.example', attached: true, siteAllowed: false, canAllowSite: true });
  });

  it('does not read a tab the person switched to, even when Chrome would allow it', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    capturePage.mockClear();

    front = { id: 2, windowId: 10, url: `${DOCS}/guide` };
    act(() => events.activated.emit({ tabId: 2, windowId: 10 }));
    expect(hook.result.current.take()).toBeUndefined();
    await waitFor(() => expect(kind(hook)).toBe('ask'));
    expect(hook.result.current.view).toMatchObject({ host: 'docs.example', canAllowSite: true });
    expect(capturePage).not.toHaveBeenCalled();
    expect(hook.result.current.take()).toBeUndefined();
  });

  it('reads that tab once the person presses "Use this page"', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    front = { id: 2, windowId: 10, url: `${DOCS}/guide` };
    act(() => events.activated.emit({ tabId: 2, windowId: 10 }));
    await waitFor(() => expect(kind(hook)).toBe('ask'));

    act(() => hook.result.current.choosePage());
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    expect(capturePage).toHaveBeenLastCalledWith(2, DOCS);
    expect(hook.result.current.take()?.url).toBe(`${DOCS}/`);
  });

  it('keeps a chosen tab chosen when the person comes back to it', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    front = { id: 2, windowId: 10, url: `${DOCS}/guide` };
    act(() => events.activated.emit({ tabId: 2, windowId: 10 }));
    await waitFor(() => expect(kind(hook)).toBe('ask'));
    front = { id: 1, windowId: 10, url: `${SHOP}/mug` };
    act(() => events.activated.emit({ tabId: 1, windowId: 10 }));
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    expect(hook.result.current.take()?.url).toBe(`${SHOP}/`);
  });

  it('ends the choice when the chosen tab leaves the origin it was chosen on', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    capturePage.mockClear();

    front = { id: 1, windowId: 10, url: 'https://bank.example/accounts' };
    act(() => events.updated.emit(1, { url: front!.url }));
    expect(hook.result.current.take()).toBeUndefined();
    await waitFor(() => expect(kind(hook)).toBe('ask'));
    expect(capturePage).not.toHaveBeenCalled();

    // Going back does not restore it either: the person chooses again.
    front = { id: 1, windowId: 10, url: `${SHOP}/mug` };
    act(() => events.updated.emit(1, { url: front!.url }));
    await settle();
    expect(kind(hook)).toBe('ask');
    expect(capturePage).not.toHaveBeenCalled();
  });

  it('reads any tab on a site the person allowed for this feature', async () => {
    front = { id: 5, windowId: 10, url: `${DOCS}/guide` };
    const hook = mount({ sites: [DOCS] });
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    front = { id: 6, windowId: 10, url: `${DOCS}/other` };
    act(() => events.activated.emit({ tabId: 6, windowId: 10 }));
    await waitFor(() => expect(capturePage).toHaveBeenLastCalledWith(6, DOCS));
    await waitFor(() => expect(hook.result.current.view).toMatchObject({ kind: 'ready', siteAllowed: true }));
  });

  it('does not count a chat view that mounts again later (reconnect, profile switch) as opening Dewee on the tab in front', async () => {
    panelAge = 60_000;
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ask'));
    expect(capturePage).not.toHaveBeenCalled();
    expect(hook.result.current.take()).toBeUndefined();
  });

  it('counts the panel opening for the first tab it looks at only', async () => {
    front = undefined;
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('no_access'));
    front = { id: 3, windowId: 10, url: `${SHOP}/mug` };
    act(() => events.activated.emit({ tabId: 3, windowId: 10 }));
    await waitFor(() => expect(kind(hook)).toBe('ask'));
    expect(capturePage).not.toHaveBeenCalled();
  });

  it('reads the tab in front when the feature is turned on by a click, however long the panel has been open', async () => {
    panelAge = 60_000;
    const hook = mount({ enabled: false });
    await settle(50);
    act(() => hook.result.current.arm());
    hook.rerender({ ...hook.props(), enabled: true });
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    expect(capturePage).toHaveBeenCalledWith(1, SHOP);
  });

  it.each([
    ['a browser page', 'chrome://settings/'],
    ['an extension page', 'chrome-extension://abcdefghijklmnop/options.html'],
    ['a local file', 'file:///C:/Users/ada/notes.html'],
    ['the Chrome Web Store', 'https://chromewebstore.google.com/detail/x'],
    ['an address with credentials', 'https://ada:pw@shop.example/'],
  ])('never reads %s', async (_name, url) => {
    front = { id: 1, windowId: 10, url };
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('blocked'));
    expect(capturePage).not.toHaveBeenCalled();
    expect(hook.result.current.take()).toBeUndefined();
  });

  it('reports no access when Chrome does not show the tab address', async () => {
    front = { id: 1, windowId: 10 };
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('no_access'));
    expect(capturePage).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'no_access' } as CaptureOutcome, 'no_access'],
    [{ kind: 'empty' } as CaptureOutcome, 'empty'],
    [{ kind: 'unreadable' } as CaptureOutcome, 'unreadable'],
    [{ kind: 'failed' } as CaptureOutcome, 'failed'],
  ])('shows %j as "%s" and attaches nothing', async (outcome, expected) => {
    capturePage.mockResolvedValue(outcome);
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe(expected));
    expect(hook.result.current.take()).toBeUndefined();
  });

  it('attaches nothing when the capture throws', async () => {
    capturePage.mockRejectedValue(new Error('boom'));
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('failed'));
    expect(hook.result.current.take()).toBeUndefined();
  });
});

describe('usePageContext: stale captures', () => {
  it('discards a capture that finishes after the person switched tabs', async () => {
    let finish: (outcome: CaptureOutcome) => void = () => {};
    capturePage.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const hook = mount();
    await waitFor(() => expect(capturePage).toHaveBeenCalledTimes(1));

    front = { id: 2, windowId: 10, url: `${DOCS}/guide` };
    act(() => events.activated.emit({ tabId: 2, windowId: 10 }));
    await act(async () => finish(ready(`${SHOP}/secret-page`, 'Old tab text')));
    await settle();

    expect(kind(hook)).toBe('ask');
    expect(hook.result.current.take()).toBeUndefined();
  });

  it('drops the capture the moment the tab navigates, before the new page is read', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    act(() => events.updated.emit(1, { status: 'loading' }));
    expect(hook.result.current.take()).toBeUndefined();
    expect(kind(hook)).toBe('checking');
  });

  it('reads a single-page navigation on the same origin again and replaces the capture', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    capturePage.mockImplementation(async () => ready(`${SHOP}/cart`, 'Cart page'));
    front = { id: 1, windowId: 10, url: `${SHOP}/cart` };
    act(() => events.updated.emit(1, { url: front!.url }));
    expect(hook.result.current.take()).toBeUndefined();
    await waitFor(() => expect(hook.result.current.take()?.content?.text).toBe('Cart page'));
  });

  it('reads the same document again when it finishes loading or changes its title', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    capturePage.mockClear();
    capturePage.mockImplementation(async () => ready(`${SHOP}/mug`, 'Loaded later'));
    act(() => events.updated.emit(1, { title: 'New title' }));
    // Until the new read lands, the earlier capture of this same document is still the one to send.
    expect(hook.result.current.take()?.content?.text).toBe('Page text');
    await waitFor(() => expect(hook.result.current.take()?.content?.text).toBe('Loaded later'));
  });

  it('ignores changes in other tabs and other windows', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    capturePage.mockClear();
    act(() => {
      events.updated.emit(99, { url: 'https://other.example/' });
      events.activated.emit({ tabId: 50, windowId: 77 });
      events.removed.emit(99);
    });
    await settle();
    expect(capturePage).not.toHaveBeenCalled();
    expect(hook.result.current.take()).toBeDefined();
  });

  it('drops the capture when the tab is closed', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    front = undefined;
    act(() => events.removed.emit(1));
    expect(hook.result.current.take()).toBeUndefined();
    await waitFor(() => expect(kind(hook)).toBe('no_access'));
  });

  it('drops the capture when site access is removed in Chrome', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    capturePage.mockResolvedValue({ kind: 'no_access' });
    act(() => events.permissionRemoved.emit({ origins: [`${SHOP}/*`] }));
    expect(hook.result.current.take()).toBeUndefined();
    await waitFor(() => expect(kind(hook)).toBe('no_access'));
  });

  it('keeps nothing and stops listening once the panel closes', async () => {
    let finish: (outcome: CaptureOutcome) => void = () => {};
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    const { take } = hook.result.current;
    capturePage.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    act(() => hook.result.current.refresh());
    await waitFor(() => expect(capturePage).toHaveBeenCalledTimes(2));

    hook.unmount();
    finish(ready(`${SHOP}/late`));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(take()).toBeUndefined();
    expect(events.activated.count() + events.updated.count() + events.removed.count() + events.permissionAdded.count() + events.permissionRemoved.count()).toBe(0);
  });
});

describe('usePageContext: the person in control', () => {
  it('takes the attachment off for this page and puts it back', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    act(() => hook.result.current.setAttached(false));
    expect(hook.result.current.take()).toBeUndefined();
    expect(hook.result.current.view).toMatchObject({ kind: 'ready', attached: false });

    // A new read of the same page does not put it back.
    act(() => hook.result.current.refresh());
    await settle();
    expect(hook.result.current.take()).toBeUndefined();

    act(() => hook.result.current.setAttached(true));
    expect(hook.result.current.take()).toBeDefined();
  });

  it('attaches again on another page after the attachment was taken off', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    act(() => hook.result.current.setAttached(false));
    capturePage.mockImplementation(async () => ready(`${SHOP}/cart`));
    front = { id: 1, windowId: 10, url: `${SHOP}/cart` };
    act(() => events.updated.emit(1, { url: front!.url }));
    await waitFor(() => expect(hook.result.current.view).toMatchObject({ kind: 'ready', attached: true }));
    expect(hook.result.current.take()?.url).toBe(`${SHOP}/cart`);
  });

  it('remembers a site only after Chrome granted access to exactly that origin', async () => {
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    let granted = false;
    await act(async () => {
      granted = await hook.result.current.allowSite();
    });
    expect(granted).toBe(true);
    expect(request).toHaveBeenCalledWith({ origins: [`${SHOP}/*`] });
    expect(hook.props().sites).toEqual([SHOP]);
    await waitFor(() => expect(hook.result.current.view).toMatchObject({ kind: 'ready', siteAllowed: true }));
  });

  it('remembers nothing when the person declines Chrome\'s prompt', async () => {
    request.mockResolvedValue(false);
    const hook = mount();
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    let granted = true;
    await act(async () => {
      granted = await hook.result.current.allowSite();
    });
    expect(granted).toBe(false);
    expect(hook.setSites).not.toHaveBeenCalled();
  });

  it('cannot remember a plain-HTTP site', async () => {
    front = { id: 1, windowId: 10, url: 'http://intranet.example/wiki' };
    const hook = mount();
    await waitFor(() => expect(hook.result.current.view).toMatchObject({ kind: 'ready', canAllowSite: false }));
    expect(await hook.result.current.allowSite()).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it('keeps at most a fixed number of sites', async () => {
    const many = Array.from({ length: MAX_PAGE_CONTEXT_SITES }, (_, i) => `https://s${i}.example`);
    const hook = mount({ sites: many });
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    await act(async () => {
      await hook.result.current.allowSite();
    });
    expect(hook.props().sites).toHaveLength(MAX_PAGE_CONTEXT_SITES);
    expect(hook.props().sites.at(-1)).toBe(SHOP);
  });

  it('forgets a site without touching Chrome\'s own site access, and stops reading it', async () => {
    front = { id: 5, windowId: 10, url: `${DOCS}/guide` };
    const hook = mount({ sites: [DOCS] });
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    capturePage.mockClear();

    act(() => hook.result.current.forgetSite());
    expect(hook.result.current.take()).toBeUndefined();
    expect(hook.props().sites).toEqual([]);
    expect(removePermission).not.toHaveBeenCalled();
    await waitFor(() => expect(kind(hook)).toBe('ask'));
    expect(capturePage).not.toHaveBeenCalled();
  });
});

describe('usePageContext: sending an earlier attachment again', () => {
  it('allows it only for a page the person still chose or a site still allowed', async () => {
    const hook = mount({ sites: [DOCS] });
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    const { mayReattach } = hook.result.current;
    expect(mayReattach(envelope(`${SHOP}/mug`))).toBe(true);
    expect(mayReattach(envelope(`${DOCS}/guide`))).toBe(true);
    expect(mayReattach(envelope('https://bank.example/accounts'))).toBe(false);
  });

  it('refuses once the preference is off, the server stopped accepting it, or the site was forgotten', async () => {
    const hook = mount({ sites: [DOCS] });
    await waitFor(() => expect(kind(hook)).toBe('ready'));
    hook.rerender({ ...hook.props(), sites: [] });
    expect(hook.result.current.mayReattach(envelope(`${DOCS}/guide`))).toBe(false);
    hook.rerender({ ...hook.props(), supported: false });
    expect(hook.result.current.mayReattach(envelope(`${SHOP}/mug`))).toBe(false);
    hook.rerender({ ...hook.props(), supported: true, enabled: false });
    expect(hook.result.current.mayReattach(envelope(`${SHOP}/mug`))).toBe(false);
  });
});
