import { fenceRules, NavigationFence, originFilter, type FenceApi, type FenceRule } from '@/browser/navigation-fence';

const SHOP = 'https://shop.example.test';
const DOCS = 'https://docs.example.test:8443';

/** Chrome's session rules, kept in memory; `fail` makes the next change fail as Chrome would. */
function chromeRules(initial: FenceRule[] = []) {
  let rules = [...initial];
  let failNext = false;
  const api: FenceApi & { getSessionRules: ReturnType<typeof vi.fn>; updateSessionRules: ReturnType<typeof vi.fn> } = {
    getSessionRules: vi.fn(async () => [...rules]),
    updateSessionRules: vi.fn(async ({ removeRuleIds, addRules }: { removeRuleIds: number[]; addRules: FenceRule[] }) => {
      if (failNext) {
        failNext = false;
        throw new Error('Chrome refused the rules');
      }
      rules = [...rules.filter((rule) => !removeRuleIds.includes(rule.id)), ...addRules];
    }),
  };
  return { api, rules: () => rules, fail: () => (failNext = true) };
}

/** What Chrome would do with a document request in a tab under these rules: the highest priority rule wins. */
function verdict(rules: FenceRule[], tabId: number, url: string, type = 'main_frame'): 'block' | 'allow' | 'none' {
  const matching = rules.filter((rule) => {
    const { tabIds, resourceTypes, urlFilter } = rule.condition;
    if (!tabIds.includes(tabId) || !resourceTypes.includes(type)) return false;
    // The only filter form the fence writes: `|` anchors at the start of the URL, the rest is literal.
    return urlFilter === undefined || url.startsWith(urlFilter.slice(1));
  });
  return matching.sort((a, b) => b.priority - a.priority)[0]?.action.type ?? 'none';
}

describe('originFilter', () => {
  it('anchors an exact origin at the start of the URL and closes it with the path', () => {
    expect(originFilter(SHOP)).toBe('|https://shop.example.test/');
    expect(originFilter(DOCS)).toBe('|https://docs.example.test:8443/');
    expect(originFilter('http://127.0.0.1:5173')).toBe('|http://127.0.0.1:5173/');
  });

  it('refuses anything that is not a plain origin', () => {
    for (const value of ['https://*.example.test', 'https://shop.example.test/', 'https://shop.example.test/path', 'https://a.test^', 'https://a.test|', 'HTTPS://A.TEST', 'ftp://a.test', 'https://user@a.test', 'https://a.test:443', '', 'shop.example.test']) {
      expect(originFilter(value), value).toBeNull();
    }
  });
});

describe('fenceRules', () => {
  it('writes no rule when no tab is fenced', () => {
    expect(fenceRules(new Map())).toEqual([]);
  });

  it('blocks documents and pings in the fenced tabs and allows each granted origin for the tabs whose grant holds it', () => {
    const rules = fenceRules(
      new Map([
        [7, [SHOP]],
        [3, [SHOP, DOCS]],
      ]),
    );
    expect(rules).toEqual([
      { id: 1, priority: 1, action: { type: 'block' }, condition: { tabIds: [3, 7], resourceTypes: ['main_frame', 'sub_frame', 'ping'] } },
      { id: 2, priority: 2, action: { type: 'allow' }, condition: { urlFilter: '|https://docs.example.test:8443/', tabIds: [3], resourceTypes: ['main_frame', 'sub_frame', 'ping'] } },
      { id: 3, priority: 2, action: { type: 'allow' }, condition: { urlFilter: '|https://shop.example.test/', tabIds: [3, 7], resourceTypes: ['main_frame', 'sub_frame', 'ping'] } },
    ]);
  });

  it('lets a tab load its granted origins and nothing else, in the top frame and in frames', () => {
    const rules = fenceRules(
      new Map([
        [3, [SHOP, DOCS]],
        [7, [SHOP]],
      ]),
    );
    expect(verdict(rules, 7, `${SHOP}/cart?x=1`)).toBe('allow');
    expect(verdict(rules, 7, `${SHOP}/frame`, 'sub_frame')).toBe('allow');
    expect(verdict(rules, 3, `${DOCS}/`)).toBe('allow');
    // A redirect target, a look-alike host, a subdomain, another port, another scheme, another tab's origin.
    for (const url of [
      'https://attacker.example.test/collect?d=secret',
      'https://shop.example.test.attacker.test/',
      'https://www.shop.example.test/',
      'https://shop.example.test:8443/',
      'http://shop.example.test/',
      'https://shop.example.test@attacker.test/',
      `${DOCS}/`,
    ]) {
      expect(verdict(rules, 7, url), url).toBe('block');
      expect(verdict(rules, 7, url, 'sub_frame'), url).toBe('block');
    }
    // A hyperlink-auditing ping (or a beacon) to a granted origin goes out; anywhere else it is blocked.
    expect(verdict(rules, 7, `${SHOP}/track`, 'ping')).toBe('allow');
    expect(verdict(rules, 7, 'https://attacker.example.test/ping?d=secret', 'ping')).toBe('block');
    expect(verdict(rules, 7, 'https://shop.example.test.attacker.test/ping', 'ping')).toBe('block');
    expect(verdict(rules, 8, 'https://attacker.example.test/ping', 'ping')).toBe('none');
    // Subresources of a granted page and every other tab are not touched.
    expect(verdict(rules, 7, 'https://cdn.example.test/app.js', 'script')).toBe('none');
    expect(verdict(rules, 8, 'https://attacker.example.test/')).toBe('none');
  });

  it('leaves an origin it cannot write as an exact filter blocked', () => {
    const rules = fenceRules(new Map([[7, ['https://*.example.test', SHOP]]]));
    expect(rules.map((rule) => rule.condition.urlFilter)).toEqual([undefined, '|https://shop.example.test/']);
    expect(verdict(rules, 7, 'https://a.example.test/')).toBe('block');
  });

  it('gives the same rules for the same tabs whatever their order', () => {
    const a = fenceRules(new Map([[7, [SHOP, DOCS]], [3, [DOCS]]]));
    const b = fenceRules(new Map([[3, [DOCS]], [7, [DOCS, SHOP, SHOP]]]));
    expect(a).toEqual(b);
  });
});

describe('NavigationFence', () => {
  it('replaces the whole rule set in one change', async () => {
    const chrome = chromeRules();
    let wanted = new Map<number, string[]>([[7, [SHOP]]]);
    const fence = new NavigationFence(chrome.api, () => wanted);
    await fence.sync();
    expect(chrome.rules()).toEqual(fenceRules(wanted));

    wanted = new Map([[9, [DOCS]]]);
    await fence.sync();
    expect(chrome.rules()).toEqual(fenceRules(wanted));
    expect(chrome.api.updateSessionRules).toHaveBeenLastCalledWith({ removeRuleIds: [1, 2], addRules: fenceRules(wanted) });

    wanted = new Map();
    await fence.sync();
    expect(chrome.rules()).toEqual([]);
  });

  it('asks Chrome nothing when the rules already match', async () => {
    const chrome = chromeRules();
    const fence = new NavigationFence(chrome.api, () => new Map([[7, [SHOP]]]));
    await fence.sync();
    await fence.sync();
    await fence.hold(7, [SHOP]);
    expect(chrome.api.updateSessionRules).toHaveBeenCalledTimes(1);
    expect(chrome.api.getSessionRules).toHaveBeenCalledTimes(1);
  });

  it('removes the rules a worker that restarted left behind, so no tab stays trapped', async () => {
    const stale = fenceRules(new Map([[41, [SHOP]], [42, [DOCS]]]));
    const chrome = chromeRules(stale);
    const fence = new NavigationFence(chrome.api, () => new Map());
    await fence.sync();
    expect(chrome.rules()).toEqual([]);
    expect(chrome.api.updateSessionRules).toHaveBeenCalledWith({ removeRuleIds: [1, 2, 3], addRules: [] });
  });

  it('holds a tab only when Chrome has the rules for exactly its origins', async () => {
    const chrome = chromeRules();
    const fence = new NavigationFence(chrome.api, () => new Map([[7, [SHOP, DOCS]]]));
    await expect(fence.hold(7, [DOCS, SHOP])).resolves.toBeUndefined();
    await expect(fence.hold(7, [SHOP])).rejects.toThrow(/not fenced/);
    await expect(fence.hold(8, [SHOP])).rejects.toThrow(/not fenced/);
  });

  it('never holds a tab whose grant has an origin without an exact filter', async () => {
    const origins = ['https://*.example.test'];
    const fence = new NavigationFence(chromeRules().api, () => new Map([[7, origins]]));
    await expect(fence.hold(7, origins)).rejects.toThrow(/not fenced/);
  });

  it('holds nothing after Chrome refused a change, and recovers on the next one', async () => {
    const chrome = chromeRules();
    let wanted = new Map<number, string[]>([[7, [SHOP]]]);
    const fence = new NavigationFence(chrome.api, () => wanted);
    await fence.sync();

    wanted = new Map([[7, [SHOP]], [9, [DOCS]]]);
    chrome.fail();
    await expect(fence.hold(9, [DOCS])).rejects.toThrow(/Chrome refused/);
    chrome.fail();
    // Tab 7's rules may still be there, but nothing is taken as held until Chrome confirms again.
    await expect(fence.hold(7, [SHOP])).rejects.toThrow(/Chrome refused/);

    await expect(fence.hold(9, [DOCS])).resolves.toBeUndefined();
    expect(chrome.rules()).toEqual(fenceRules(wanted));
  });

  it('applies changes one at a time, each from the state when its turn comes', async () => {
    const chrome = chromeRules();
    let wanted = new Map<number, string[]>([[7, [SHOP]]]);
    const fence = new NavigationFence(chrome.api, () => wanted);
    const first = fence.sync();
    wanted = new Map([[7, [SHOP]], [9, [DOCS]]]);
    const second = fence.hold(9, [DOCS]);
    wanted = new Map();
    const third = fence.sync();
    await Promise.all([first, third]);
    await expect(second).rejects.toThrow(/not fenced/);
    expect(chrome.rules()).toEqual([]);
  });
});
