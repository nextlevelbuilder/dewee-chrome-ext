import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { Agent } from '../../../src/api/schemas';
import { emptyPanelState, type PanelState } from '../../../src/browser/panel-state';
import type { BackgroundResponse, BrowserRequest } from '../../../src/protocol/messages';
import { BrowserActivity } from '../../../src/sidepanel/browser/BrowserActivity';
import { BrowserControlDrawer } from '../../../src/sidepanel/browser/BrowserControlDrawer';
import { ShareTabChip } from '../../../src/sidepanel/browser/CloudBrowser';
import { GrantForm } from '../../../src/sidepanel/browser/GrantForm';
import { shareableOrigin, useActiveTab } from '../../../src/sidepanel/browser/use-active-tab';

const AGENT_ID = '33333333-3333-4333-8333-333333333333';
const agent: Agent = { id: AGENT_ID, key: 'researcher', name: 'Researcher', status: 'active', model: undefined, provider: undefined, is_super: true };
const ORIGIN = 'https://shop.example.test';
const LATER = new Date(Date.now() + 3_600_000).toISOString();

const ready = (patch: Partial<PanelState> = {}): PanelState => ({
  ...emptyPanelState(),
  mode: 'ready',
  kind: 'gateway',
  connection: 'connected',
  device: { device_id: 'd1', name: 'Chrome' },
  ...patch,
});

function calls(response: BackgroundResponse = { ok: true }) {
  const call = vi.fn(async (request: BrowserRequest): Promise<BackgroundResponse> => {
    void request;
    return response;
  });
  return call;
}

/** The tab in front, as `chrome.tabs.query` reports it; returns the query spy. */
function frontTab(tab: { id: number; url?: string } | null) {
  return vi.spyOn(fakeBrowser.tabs, 'query').mockImplementation(async () => (tab ? [tab] : []) as never);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useActiveTab', () => {
  it('reads the front tab once and again only when it navigates, finishes loading or another tab comes forward', async () => {
    const query = frontTab({ id: 5, url: `${ORIGIN}/cart` });
    const { result } = renderHook(() => useActiveTab());
    await waitFor(() => expect(result.current).toEqual({ id: 5, url: `${ORIGIN}/cart` }));
    expect(query).toHaveBeenCalledTimes(1);

    // Background tabs change title, icon and audio state all the time: nothing is asked.
    await act(async () => {
      await fakeBrowser.tabs.onUpdated.trigger(9, { title: 'New mail (3)' }, {} as never);
      await fakeBrowser.tabs.onUpdated.trigger(9, { favIconUrl: 'https://mail.example.test/icon.png' }, {} as never);
      await fakeBrowser.tabs.onUpdated.trigger(9, { status: 'complete' }, {} as never);
      await fakeBrowser.tabs.onUpdated.trigger(9, { url: 'https://mail.example.test/inbox' }, {} as never);
      // The front tab's own title or loading spinner does not change where it is either.
      await fakeBrowser.tabs.onUpdated.trigger(5, { title: 'Cart (2)' }, {} as never);
      await fakeBrowser.tabs.onUpdated.trigger(5, { status: 'loading' }, {} as never);
    });
    expect(query).toHaveBeenCalledTimes(1);

    await act(async () => {
      await fakeBrowser.tabs.onUpdated.trigger(5, { url: `${ORIGIN}/checkout` }, {} as never);
    });
    expect(query).toHaveBeenCalledTimes(2);
    await act(async () => {
      await fakeBrowser.tabs.onUpdated.trigger(5, { status: 'complete' }, {} as never);
    });
    expect(query).toHaveBeenCalledTimes(3);
    await act(async () => {
      await fakeBrowser.tabs.onActivated.trigger({ tabId: 9, windowId: 1 });
    });
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('stops listening when the panel part goes away', async () => {
    const query = frontTab({ id: 5, url: `${ORIGIN}/` });
    const view = renderHook(() => useActiveTab());
    await waitFor(() => expect(query).toHaveBeenCalledTimes(1));
    view.unmount();
    await fakeBrowser.tabs.onActivated.trigger({ tabId: 9, windowId: 1 });
    await fakeBrowser.tabs.onUpdated.trigger(5, { url: `${ORIGIN}/x` }, {} as never);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('knows which front tabs can be shared', () => {
    expect(shareableOrigin({ id: 1, url: `${ORIGIN}/cart?x=1` })).toBe(ORIGIN);
    expect(shareableOrigin({ id: 1, url: 'chrome://settings' })).toBeNull();
    expect(shareableOrigin({ id: 1, url: 'https://chromewebstore.google.com/detail/x' })).toBeNull();
    expect(shareableOrigin({ id: 1 })).toBeNull();
    expect(shareableOrigin(null)).toBeNull();
  });
});

describe('GrantForm "Add current page"', () => {
  const sites = () => screen.getByLabelText(/Sites, one per line/) as HTMLTextAreaElement;
  const add = () => screen.getByTestId('grant-add-current') as HTMLButtonElement;

  it('adds the exact origin of the front tab, once, without its path', async () => {
    frontTab({ id: 5, url: `${ORIGIN}/cart?item=1#top` });
    render(<GrantForm agents={[agent]} call={calls()} />);
    await waitFor(() => expect(add().disabled).toBe(false));
    fireEvent.click(add());
    expect(sites().value).toBe(ORIGIN);
    expect(add().disabled).toBe(true);
  });

  it('adds it on a new line after what is already listed', async () => {
    frontTab({ id: 5, url: `${ORIGIN}/` });
    render(<GrantForm agents={[agent]} call={calls()} />);
    fireEvent.change(sites(), { target: { value: 'https://docs.example.test\n' } });
    await waitFor(() => expect(add().disabled).toBe(false));
    fireEvent.click(add());
    expect(sites().value).toBe(`https://docs.example.test\n${ORIGIN}`);
  });

  it('stays off for a browser page and when the front tab is unknown', async () => {
    const query = frontTab({ id: 5, url: 'chrome://extensions' });
    const view = render(<GrantForm agents={[agent]} call={calls()} />);
    await waitFor(() => expect(query).toHaveBeenCalled());
    expect(add().disabled).toBe(true);
    view.unmount();

    frontTab({ id: 5 });
    render(<GrantForm agents={[agent]} call={calls()} />);
    expect(add().disabled).toBe(true);
  });
});

describe('BrowserControlDrawer', () => {
  const props = { agents: [agent], agent, profileId: 'p1', onClose: vi.fn() };

  it('lets a self-hosted profile turn browser control on in the drawer, in one click', () => {
    frontTab(null);
    const onTurnOn = vi.fn();
    render(<BrowserControlDrawer {...props} state={null} cloudProfile={false} call={calls()} onTurnOn={onTurnOn} onTurnOff={vi.fn()} />);
    const off = screen.getByTestId('browser-off');
    expect(off.textContent).toContain('sites you choose');
    fireEvent.click(screen.getByRole('button', { name: 'Turn on browser use' }));
    expect(onTurnOn).toHaveBeenCalledTimes(1);
  });

  it('offers the same switch to a Dewee Cloud profile, with its own words', () => {
    frontTab(null);
    render(<BrowserControlDrawer {...props} state={{ ...emptyPanelState(), kind: 'cloud' }} cloudProfile call={calls()} onTurnOn={vi.fn()} onTurnOff={vi.fn()} />);
    expect(screen.getByTestId('browser-off').textContent).toContain('a tab you choose');
  });

  it('lets either kind of profile turn it off again', () => {
    frontTab(null);
    const onTurnOff = vi.fn();
    render(<BrowserControlDrawer {...props} state={ready()} cloudProfile={false} call={calls()} onTurnOn={vi.fn()} onTurnOff={onTurnOff} />);
    fireEvent.click(screen.getByTestId('browser-turn-off'));
    expect(onTurnOff).toHaveBeenCalledTimes(1);
  });

  it('extends a grant by an hour, and offers that for neither an expired grant nor a shared tab', async () => {
    frontTab(null);
    const call = calls();
    const grants = [
      { grant_id: 'g_live', device_id: 'd1', agent_ids: [AGENT_ID], origins: [ORIGIN], capabilities: ['browser.read' as const], expires_at: LATER },
      { grant_id: 'g_old', device_id: 'd1', agent_ids: [AGENT_ID], origins: ['https://old.example.test'], capabilities: ['browser.read' as const], expires_at: new Date(Date.now() - 1000).toISOString() },
      { grant_id: 'g_tab', device_id: 'd1', agent_ids: [AGENT_ID], origins: ['https://tab.example.test'], capabilities: ['browser.read' as const], expires_at: LATER, tab: 't1' },
    ];
    render(<BrowserControlDrawer {...props} state={ready({ grants })} cloudProfile={false} call={call} onTurnOn={vi.fn()} onTurnOff={vi.fn()} />);
    const buttons = screen.getAllByTestId('grant-extend');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.textContent).toBe('+1 hour');
    fireEvent.click(buttons[0]!);
    await waitFor(() => expect(call).toHaveBeenCalledWith({ type: 'browser.grant.extend', grantId: 'g_live' }));
  });

  it('opens the tab an agent controls when its line is clicked', () => {
    frontTab(null);
    const call = calls();
    const tabs = [{ handle: 't1', tabId: 40, agentName: 'Researcher', domain: 'shop.example.test', expiresAt: LATER }];
    render(<BrowserControlDrawer {...props} state={ready({ tabs })} cloudProfile={false} call={call} onTurnOn={vi.fn()} onTurnOff={vi.fn()} />);
    const link = screen.getByRole('button', { name: 'Go to the shop.example.test tab' });
    fireEvent.click(link);
    expect(call).toHaveBeenCalledWith({ type: 'browser.tab.focus', tabId: 40 });
  });

  it('offers a Dewee Cloud profile its device and the access it gave', () => {
    frontTab(null);
    const grants = [{ grant_id: 'g_live', device_id: 'd1', agent_ids: [AGENT_ID], origins: [ORIGIN], capabilities: ['browser.read' as const], expires_at: LATER }];
    render(<BrowserControlDrawer {...props} state={ready({ kind: 'cloud', grants })} cloudProfile call={calls()} onTurnOn={vi.fn()} onTurnOff={vi.fn()} />);
    expect(screen.getByTestId('browser-grants').textContent).toContain(ORIGIN);
    // The debugger choice exists only in the Advanced build.
    expect(screen.queryByTestId('browser-advanced')).toBeNull();
  });
});

describe('BrowserActivity strip', () => {
  const activity = (id: string, agentName: string, tabId: number | null, domain: string): PanelState['activities'][number] => ({
    id,
    agentName,
    channel: '',
    domain,
    action: 'click',
    tabId,
    origins: [`https://${domain}`],
    expiresAt: LATER,
  });

  it('shows one line per running agent, each leading to its own tab', () => {
    const call = calls();
    const activities = [activity('c1', 'Researcher', 40, 'shop.example.test'), activity('c2', 'Shopper', 41, 'docs.example.test'), activity('c3', 'Planner', null, 'new.example.test')];
    render(<BrowserActivity state={ready({ activities })} call={call} />);
    const lines = screen.getByTestId('browser-activities').querySelectorAll('li');
    expect(lines).toHaveLength(3);
    expect(lines[0]?.textContent).toContain('Researcher');
    expect(lines[1]?.textContent).toContain('Shopper');
    const links = screen.getAllByTestId('browser-tab-link');
    // A command that has no tab yet is text only.
    expect(links).toHaveLength(2);
    fireEvent.click(links[1]!);
    expect(call).toHaveBeenCalledWith({ type: 'browser.tab.focus', tabId: 41 });
    expect(screen.getByRole('button', { name: /Pause/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Stop/ })).toBeTruthy();
  });

  it('asks the person to do a step the agent cannot: open the tab, then continue', async () => {
    const call = calls();
    const onHandoffDone = vi.fn();
    const handoffs: PanelState['handoffs'] = [{ id: 'h1', tabId: 40, agentName: 'Researcher', domain: 'shop.example.test', reason: 'sensitive_field' }];
    render(<BrowserActivity state={ready({ handoffs })} call={call} onHandoffDone={onHandoffDone} />);
    const card = screen.getByTestId('browser-handoff');
    expect(card.getAttribute('role')).toBe('alert');
    expect(card.textContent).toContain('Researcher reached a password, payment or code field on shop.example.test');

    fireEvent.click(screen.getByRole('button', { name: 'Open tab' }));
    expect(call).toHaveBeenLastCalledWith({ type: 'browser.tab.focus', tabId: 40 });
    fireEvent.click(screen.getByRole('button', { name: 'I’m done — Continue' }));
    expect(call).toHaveBeenLastCalledWith({ type: 'browser.handoff.done', id: 'h1' });
    await waitFor(() => expect(onHandoffDone).toHaveBeenCalledTimes(1));
  });

  it('words a sign-in or CAPTCHA step differently, and reports nothing when "done" was refused', async () => {
    const call = calls({ ok: false, code: 'not_found' });
    const onHandoffDone = vi.fn();
    const handoffs: PanelState['handoffs'] = [{ id: 'h1', tabId: 40, agentName: '', domain: 'shop.example.test', reason: 'human_step_required' }];
    render(<BrowserActivity state={ready({ handoffs })} call={call} onHandoffDone={onHandoffDone} />);
    expect(screen.getByTestId('browser-handoff').textContent).toContain('Agent needs you to finish a step on shop.example.test');
    fireEvent.click(screen.getByRole('button', { name: 'I’m done — Continue' }));
    await waitFor(() => expect(call).toHaveBeenCalled());
    expect(onHandoffDone).not.toHaveBeenCalled();
  });

  it('stays hidden while nothing runs and nothing waits', () => {
    const { container } = render(<BrowserActivity state={ready()} call={calls()} />);
    expect(container.firstChild).toBeNull();
  });
});

describe('ShareTabChip', () => {
  beforeEach(() => {
    vi.spyOn(fakeBrowser.permissions, 'request').mockResolvedValue(true as never);
  });

  it('shares the front tab with the agent of the chat in one click', async () => {
    frontTab({ id: 5, url: `${ORIGIN}/cart` });
    const call = calls();
    render(<ShareTabChip state={ready()} agent={agent} call={call} />);
    const chip = await screen.findByTestId('share-chip');
    expect(chip.textContent).toContain('Share shop.example.test with the agent');
    fireEvent.click(chip);
    await waitFor(() => expect(call).toHaveBeenCalledWith({ type: 'browser.share.start', tabId: 5, agentId: AGENT_ID, agentName: 'Researcher' }));
    expect(fakeBrowser.permissions.request).toHaveBeenCalledWith({ origins: [`${ORIGIN}/*`] });
  });

  it('shares nothing when Chrome was not given access to the site', async () => {
    vi.spyOn(fakeBrowser.permissions, 'request').mockResolvedValue(false as never);
    frontTab({ id: 5, url: `${ORIGIN}/cart` });
    const call = calls();
    render(<ShareTabChip state={ready()} agent={agent} call={call} />);
    fireEvent.click(await screen.findByTestId('share-chip'));
    expect((await screen.findByRole('alert')).textContent).toContain('Chrome has no access');
    expect(call).not.toHaveBeenCalled();
  });

  it('is absent for a page that cannot be shared, a tab already shared, and a chat without an agent id', async () => {
    const query = frontTab({ id: 5, url: 'chrome://settings' });
    const restricted = render(<ShareTabChip state={ready()} agent={agent} call={calls()} />);
    await waitFor(() => expect(query).toHaveBeenCalled());
    expect(screen.queryByTestId('share-chip')).toBeNull();
    restricted.unmount();

    frontTab({ id: 5, url: `${ORIGIN}/cart` });
    const shares = [{ grantId: 'g1', tabId: 5, agentName: 'Researcher', domain: 'shop.example.test', expiresAt: LATER }];
    const shared = render(<ShareTabChip state={ready({ shares })} agent={agent} call={calls()} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('share-chip')).toBeNull();
    shared.unmount();

    render(<ShareTabChip state={ready()} agent={{ ...agent, id: undefined }} call={calls()} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('share-chip')).toBeNull();
  });
});
