import { isHighRiskName, isHighRiskTarget, isRestrictedUrl, LocalGuard, type GuardDeps } from '@/browser/policy';
import { isNavigationLink, riskRole } from '@/browser/risk';
import { TabRegistry } from '@/browser/tabs';
import { command, grant, GRANT_ID, NOW, ORIGIN, OTHER_AGENT_ID, AGENT_ID } from './fixtures';

function setup(overrides: Partial<GuardDeps> = {}) {
  const tabs = new TabRegistry();
  const deps: GuardDeps = {
    hasHostPermission: vi.fn(async () => true),
    tabUrl: vi.fn(async () => `${ORIGIN}/cart`),
    now: () => NOW,
    ...overrides,
  };
  return { tabs, deps, guard: new LocalGuard(tabs, deps) };
}

const click = () => command('click', { tab: 't1', ref: 'e1', generation: 1 });
const snapshot = () => command('snapshot', { tab: 't1' });

describe('isRestrictedUrl', () => {
  it.each([
    'chrome://settings',
    'chrome-extension://abc/options.html',
    'https://chromewebstore.google.com/detail/x',
    'https://chrome.google.com/webstore/detail/x',
    'file:///C:/secret.txt',
    'data:text/html,<p>x</p>',
    'javascript:alert(1)',
    'about:blank',
    'about:config',
    'https://user:pass@example.com/',
    'not a url',
  ])('refuses %s', (url) => {
    expect(isRestrictedUrl(url)).toBe(true);
  });

  it('allows ordinary sites', () => {
    expect(isRestrictedUrl('https://example.com/a')).toBe(false);
    expect(isRestrictedUrl('https://chrome.google.com/search')).toBe(false);
  });
});

describe('isHighRiskName', () => {
  it.each(['Submit', 'Place order', 'Delete account', 'Pay now', 'Send', 'Xóa tài khoản', 'Thanh toán', 'Đặt hàng', 'Confirm transfer'])('flags %s', (name) => {
    expect(isHighRiskName(name)).toBe(true);
  });
  it.each(['Sign in', 'Log in', 'Đăng nhập', 'Next', 'Search', 'Postcode', 'Order history', ''])('does not flag %s', (name) => {
    expect(isHighRiskName(name)).toBe(false);
  });
});

describe('isHighRiskTarget', () => {
  it.each([
    ['link', 'Blog posts'],
    ['link', 'Order history'],
    ['link', 'Send feedback'],
    ['link', 'Latest post'],
    ['link', 'Submit a request'],
    ['link', 'Đăng bài viết'],
    ['link', 'Sign in'],
    ['button', 'Next'],
    ['', 'Search'],
  ])('lets %s "%s" through', (role, name) => {
    expect(isHighRiskTarget(role, name)).toBe(false);
  });

  it.each([
    ['button', 'Post'],
    ['button', 'Delete'],
    ['button', 'Submit'],
    ['menuitem', 'Publish'],
    ['menuitem', 'Archive'],
    ['link', 'Delete account'],
    ['link', 'Pay now'],
    ['link', 'Checkout'],
    ['link', 'Revoke access'],
    ['link', 'Xóa tài khoản'],
    ['link', 'Thanh toán'],
    ['link', 'Cancel subscription'],
    ['button', 'Revoke'],
    // Anything that is not exactly a link is judged by its name alone.
    ['', 'Latest post'],
    ['tab', 'Latest post'],
    ['Link', 'Latest post'],
    ['generic', 'Send feedback'],
  ])('asks before %s "%s"', (role, name) => {
    expect(isHighRiskTarget(role, name)).toBe(true);
  });

  it('counts only a native link that goes somewhere as a navigation link', () => {
    expect(isNavigationLink('A', '/blog', 'link')).toBe(true);
    expect(isNavigationLink('a', 'https://shop.example.test/blog#top', 'link')).toBe(true);
    // The role alone is the page's to set; a link without a real target acts like a button.
    for (const [tag, href, role] of [
      ['SPAN', null, 'link'],
      ['BUTTON', '/blog', 'link'],
      ['A', null, 'link'],
      ['A', '', 'link'],
      ['A', '#', 'link'],
      ['A', ' JavaScript:void(0)', 'link'],
      ['A', '/blog', 'button'],
    ] as const) {
      expect(isNavigationLink(tag, href, role)).toBe(false);
    }
    expect(riskRole('A', '/blog', 'link')).toBe('link');
    expect(riskRole('SPAN', undefined, 'link')).toBe('');
    expect(riskRole('A', '#', 'link')).toBe('');
    expect(riskRole('BUTTON', null, 'button')).toBe('button');
    expect(isHighRiskTarget(riskRole('SPAN', null, 'link'), 'Latest post')).toBe(true);
    expect(isHighRiskTarget(riskRole('A', '/blog/latest', 'link'), 'Latest post')).toBe(false);
  });
});

describe('LocalGuard.checkGrant', () => {
  const { guard } = setup();

  it('accepts a granted agent with the right capability', () => {
    expect(guard.checkGrant(click(), grant(), 'active')).toEqual({ ok: true });
  });

  it.each([
    ['paused', 'device_paused'],
    ['stopped', 'device_paused'],
  ] as const)('refuses while %s', (state, code) => {
    expect(guard.checkGrant(click(), grant(), state)).toMatchObject({ ok: false, code });
  });

  it('refuses a missing or revoked grant', () => {
    expect(guard.checkGrant(click(), undefined, 'active')).toMatchObject({ ok: false, code: 'no_grant' });
    expect(guard.checkGrant(click(), grant({ revoked_at: new Date(NOW).toISOString() }), 'active')).toMatchObject({ ok: false, code: 'grant_revoked' });
  });

  it('refuses an expired grant', () => {
    expect(guard.checkGrant(click(), grant({ expires_at: new Date(NOW).toISOString() }), 'active')).toMatchObject({ ok: false, code: 'grant_expired' });
  });

  it('refuses an agent outside the grant', () => {
    expect(guard.checkGrant(click(), grant({ agent_ids: [OTHER_AGENT_ID] }), 'active')).toMatchObject({ ok: false, code: 'no_grant' });
  });

  it('refuses interaction under a read-only grant but allows reading', () => {
    const readOnly = grant({ capabilities: ['browser.read'] });
    expect(guard.checkGrant(click(), readOnly, 'active')).toMatchObject({ ok: false, code: 'capability_not_granted' });
    expect(guard.checkGrant(snapshot(), readOnly, 'active')).toEqual({ ok: true });
  });

  it('refuses screenshots in the standard build', () => {
    expect(guard.checkGrant(command('screenshot', { tab: 't1' }), grant(), 'active')).toMatchObject({ ok: false, code: 'unsupported_capability' });
  });

  it('treats resolve_visual like a screenshot: debugger on, and a grant that allows reading', () => {
    const resolve = () => command('resolve_visual', { tab: 't1', capture_id: '66666666-6666-4666-8666-666666666666', box: { left: 0.1, top: 0.1, right: 0.2, bottom: 0.2 } });
    expect(guard.checkGrant(resolve(), grant(), 'active')).toMatchObject({ ok: false, code: 'unsupported_capability' });
    expect(guard.checkGrant(resolve(), grant(), 'active', true)).toEqual({ ok: true });
    // It names an element and touches nothing: a read-only grant is enough, as for the screenshot itself.
    expect(guard.checkGrant(resolve(), grant({ capabilities: ['browser.read'] }), 'active', true)).toEqual({ ok: true });
    expect(guard.checkGrant(resolve(), grant({ capabilities: ['browser.control'] }), 'active', true)).toMatchObject({ ok: false, code: 'capability_not_granted' });
    expect(guard.checkGrant(resolve(), grant(), 'paused', true)).toMatchObject({ ok: false, code: 'device_paused' });
    expect(guard.checkGrant(resolve(), grant({ agent_ids: [OTHER_AGENT_ID] }), 'active', true)).toMatchObject({ ok: false, code: 'no_grant' });
    expect(guard.checkGrant(resolve(), grant({ expires_at: new Date(NOW).toISOString() }), 'active', true)).toMatchObject({ ok: false, code: 'grant_expired' });
  });
});

describe('LocalGuard.checkUrl', () => {
  it('requires the exact granted origin', async () => {
    const { guard } = setup();
    expect(await guard.checkUrl(`${ORIGIN}/products?q=1`, grant())).toEqual({ ok: true });
    expect(await guard.checkUrl('https://evil.example.test/', grant())).toMatchObject({ ok: false, code: 'origin_not_granted' });
    expect(await guard.checkUrl('http://shop.example.test/', grant())).toMatchObject({ ok: false, code: 'origin_not_granted' });
    expect(await guard.checkUrl('https://shop.example.test:8443/', grant())).toMatchObject({ ok: false, code: 'origin_not_granted' });
    expect(await guard.checkUrl('https://sub.shop.example.test/', grant())).toMatchObject({ ok: false, code: 'origin_not_granted' });
  });

  it('refuses restricted pages before the origin check', async () => {
    const { guard } = setup();
    expect(await guard.checkUrl('chrome://settings', grant({ origins: ['chrome://settings'] }))).toMatchObject({ ok: false, code: 'restricted_page' });
    expect(await guard.checkUrl('about:blank', grant())).toMatchObject({ ok: false, code: 'restricted_page' });
  });

  it('refuses when Chrome has no host permission for the origin', async () => {
    const { guard } = setup({ hasHostPermission: async () => false });
    expect(await guard.checkUrl(`${ORIGIN}/`, grant())).toMatchObject({ ok: false, code: 'origin_not_granted' });
  });

  it('refuses an unknown page address', async () => {
    const { guard } = setup();
    expect(await guard.checkUrl(undefined, grant())).toMatchObject({ ok: false, code: 'origin_not_granted' });
  });
});

describe('LocalGuard.checkTab', () => {
  it('accepts an owned tab on a granted page', async () => {
    const { guard, tabs } = setup();
    tabs.add(7, GRANT_ID, AGENT_ID);
    expect(await guard.checkTab('t1', grant(), true)).toMatchObject({ ok: true, tab: { handle: 't1', tabId: 7 } });
  });

  it('refuses a tab that is not owned, or owned under another grant', async () => {
    const { guard, tabs } = setup();
    expect(await guard.checkTab('t1', grant(), true)).toMatchObject({ ok: false, code: 'tab_not_owned' });
    tabs.add(7, 'other-grant', AGENT_ID);
    expect(await guard.checkTab('t1', grant(), true)).toMatchObject({ ok: false, code: 'tab_not_owned' });
  });

  it('refuses a closed tab and notices a tab that disappeared', async () => {
    const { guard, tabs } = setup({ tabUrl: async () => null });
    tabs.add(7, GRANT_ID, AGENT_ID);
    expect(await guard.checkTab('t1', grant(), true)).toMatchObject({ ok: false, code: 'tab_closed' });
    expect(await guard.checkTab('t1', grant(), true)).toMatchObject({ ok: false, code: 'tab_closed' });
  });

  it('refuses when the tab now shows a page outside the grant or a hidden page', async () => {
    const away = setup({ tabUrl: async () => 'https://elsewhere.example.test/' });
    away.tabs.add(7, GRANT_ID, AGENT_ID);
    expect(await away.guard.checkTab('t1', grant(), true)).toMatchObject({ ok: false, code: 'origin_not_granted' });
    const hidden = setup({ tabUrl: async () => undefined });
    hidden.tabs.add(7, GRANT_ID, AGENT_ID);
    expect(await hidden.guard.checkTab('t1', grant(), true)).toMatchObject({ ok: false, code: 'origin_not_granted' });
    const restricted = setup({ tabUrl: async () => 'chrome://newtab/' });
    restricted.tabs.add(7, GRANT_ID, AGENT_ID);
    expect(await restricted.guard.checkTab('t1', grant(), true)).toMatchObject({ ok: false, code: 'restricted_page' });
  });

  it('skips the page check when asked (closing a tab)', async () => {
    const { guard, tabs } = setup({ tabUrl: async () => 'https://elsewhere.example.test/' });
    tabs.add(7, GRANT_ID, AGENT_ID);
    expect(await guard.checkTab('t1', grant(), false)).toMatchObject({ ok: true });
  });

  it('answers busy while the person is using the tab', async () => {
    const { guard, tabs } = setup();
    tabs.add(7, GRANT_ID, AGENT_ID);
    tabs.noteUserInput(7, NOW - 1_000);
    expect(await guard.checkTab('t1', grant(), true)).toMatchObject({ ok: false, code: 'busy' });
  });
});

describe('LocalGuard with a shared-tab grant', () => {
  const sharedGrant = () => grant({ tab: 't1' });

  it('runs a command on the shared tab only', () => {
    const { guard } = setup();
    expect(guard.checkGrant(command('snapshot', { tab: 't1' }, { grant_tab: 't1' }), sharedGrant(), 'active')).toEqual({ ok: true });
    expect(guard.checkGrant(command('snapshot', { tab: 't2' }, { grant_tab: 't1' }), sharedGrant(), 'active')).toMatchObject({ ok: false, code: 'tab_not_owned' });
  });

  it('never opens or closes a tab under it', () => {
    const { guard } = setup();
    expect(guard.checkGrant(command('open', { url: `${ORIGIN}/` }, { grant_tab: 't1' }), sharedGrant(), 'active')).toMatchObject({ ok: false, code: 'tab_not_owned' });
    expect(guard.checkGrant(command('close', { tab: 't1' }, { grant_tab: 't1' }), sharedGrant(), 'active')).toMatchObject({ ok: false, code: 'tab_not_owned' });
  });

  it('refuses a command whose grant_tab does not match its grant', () => {
    const { guard } = setup();
    expect(guard.checkGrant(command('snapshot', { tab: 't1' }), sharedGrant(), 'active')).toMatchObject({ ok: false, code: 'tab_not_owned' });
    expect(guard.checkGrant(command('snapshot', { tab: 't1' }, { grant_tab: 't1' }), grant(), 'active')).toMatchObject({ ok: false, code: 'tab_not_owned' });
  });

  it('refuses another origin in the shared tab', async () => {
    const { guard, tabs } = setup({ tabUrl: vi.fn(async () => 'https://elsewhere.example.test/') });
    tabs.add(5, GRANT_ID, AGENT_ID, { handle: 't1', shared: true });
    await expect(guard.checkTab('t1', sharedGrant(), true)).resolves.toMatchObject({ ok: false, code: 'origin_not_granted' });
  });
});
