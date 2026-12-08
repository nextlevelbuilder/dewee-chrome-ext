/**
 * The navigation fence: while an agent may act in a tab, Chrome itself refuses to load a document
 * from an origin outside the grant there, in the top frame or in any frame. The request is blocked
 * before it leaves the browser, so a redirect on a granted site, a link or a form that posts
 * elsewhere cannot carry page data to another site. The executor's check of where a tab landed
 * stays; it only sees a page after Chrome already asked for it.
 *
 * Built from `declarativeNetRequest` session rules scoped to tab ids (they need no host access to
 * the blocked site, never touch any other tab, and are gone when the browser closes):
 * - one `block` rule for documents (`main_frame`, `sub_frame`) and pings (`ping`) in the fenced tabs;
 * - one higher `allow` rule per granted origin, for the tabs whose grant holds it.
 *
 * The whole rule set is derived from the session's state each time and replaced in one atomic
 * call, so a rule can neither be left behind on a tab the agent let go of nor be missing on one it
 * holds. See docs/adr/adr-004-block-off-grant-navigation.md.
 */
import { browser } from 'wxt/browser';

/**
 * Document loads, and pings: Chrome sends the hyperlink-auditing ping of a followed `<a ping>` (and
 * `navigator.sendBeacon`) as resource type `ping`, which leaves when the agent clicks such a link
 * whether or not the navigation itself is allowed. Scripts, images and `fetch` of a granted page are
 * the page's own and stay untouched.
 */
export const FENCED_RESOURCE_TYPES = ['main_frame', 'sub_frame', 'ping'] as const;
const BLOCK_PRIORITY = 1;
const ALLOW_PRIORITY = 2;

export interface FenceRule {
  id: number;
  priority: number;
  action: { type: 'block' | 'allow' };
  condition: { urlFilter?: string; tabIds: number[]; resourceTypes: string[] };
}

/** The two `chrome.declarativeNetRequest` calls the fence makes. */
export interface FenceApi {
  getSessionRules(): Promise<{ id: number }[]>;
  /** Removes, then adds, as one atomic change. */
  updateSessionRules(change: { removeRuleIds: number[]; addRules: FenceRule[] }): Promise<void>;
}

/** Tabs to fence, each with the exact origins its grant allows. */
export type FencedTabs = ReadonlyMap<number, readonly string[]>;

/**
 * The `urlFilter` that matches every URL of one exact origin and nothing else: anchored at the
 * start of the URL and closed by the `/` that begins the path, so neither a subdomain, another
 * port, nor `granted.example.evil.test` matches. Null for anything that is not a plain origin.
 */
export function originFilter(origin: string): string | null {
  // `*`, `^` and `|` are filter syntax; an origin as `URL.origin` writes it has none of them.
  if (!/^https?:\/\/[a-z0-9.\-_~%[\]:]+$/.test(origin)) return null;
  try {
    if (new URL(origin).origin !== origin) return null;
  } catch {
    return null;
  }
  return `|${origin}/`;
}

/** The complete rule set for these tabs, in a stable order (same input, same rules). */
export function fenceRules(tabs: FencedTabs): FenceRule[] {
  const tabIds = [...tabs.keys()].sort((a, b) => a - b);
  if (tabIds.length === 0) return [];
  const resourceTypes = [...FENCED_RESOURCE_TYPES];
  const rules: FenceRule[] = [{ id: 1, priority: BLOCK_PRIORITY, action: { type: 'block' }, condition: { tabIds, resourceTypes } }];
  const byOrigin = new Map<string, number[]>();
  for (const tabId of tabIds) {
    for (const origin of new Set(tabs.get(tabId))) byOrigin.set(origin, [...(byOrigin.get(origin) ?? []), tabId]);
  }
  for (const origin of [...byOrigin.keys()].sort()) {
    const urlFilter = originFilter(origin);
    // An origin that cannot be written as an exact filter gets no allow rule: it stays blocked.
    if (urlFilter === null) continue;
    rules.push({ id: rules.length + 1, priority: ALLOW_PRIORITY, action: { type: 'allow' }, condition: { urlFilter, tabIds: byOrigin.get(origin) as number[], resourceTypes } });
  }
  return rules;
}

const sameOrigins = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((origin) => b.includes(origin));

export class NavigationFence {
  /** The rules Chrome holds, as far as this worker knows; null in a fresh worker or after a failed change. */
  private applied: { signature: string; ids: number[]; tabs: FencedTabs } | null = null;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly api: FenceApi,
    /** The tabs that must be fenced right now. Read when a sync's turn comes, never cached. */
    private readonly wanted: () => FencedTabs,
  ) {}

  /** Brings Chrome's rules in line with `wanted`, one change at a time. Rejects when Chrome refused. */
  sync(): Promise<void> {
    const run = this.queue.then(() => this.apply());
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Resolves only once Chrome holds the rules that keep this tab inside exactly these origins. */
  async hold(tabId: number, origins: readonly string[]): Promise<void> {
    await this.sync();
    const held = this.applied?.tabs.get(tabId);
    if (!held || !sameOrigins(held, origins) || origins.some((origin) => originFilter(origin) === null)) throw new Error('The tab is not fenced to its grant');
  }

  private async apply(): Promise<void> {
    const tabs = new Map([...this.wanted()].map(([tabId, origins]) => [tabId, [...origins]]));
    const addRules = fenceRules(tabs);
    const signature = JSON.stringify(addRules);
    if (this.applied?.signature === signature) return;
    const known = this.applied?.ids;
    // Until Chrome confirms, nothing is taken as held.
    this.applied = null;
    // Session rules outlive the worker: a fresh worker starts from what Chrome still has.
    const removeRuleIds = known ?? (await this.api.getSessionRules()).map((rule) => rule.id);
    await this.api.updateSessionRules({ removeRuleIds, addRules });
    this.applied = { signature, ids: addRules.map((rule) => rule.id), tabs };
  }
}

/** `chrome.declarativeNetRequest`; this extension has no other rules of its own. */
export const chromeFenceApi: FenceApi = {
  getSessionRules: () => browser.declarativeNetRequest.getSessionRules(),
  updateSessionRules: (change) => browser.declarativeNetRequest.updateSessionRules(change as Parameters<typeof browser.declarativeNetRequest.updateSessionRules>[0]),
};
