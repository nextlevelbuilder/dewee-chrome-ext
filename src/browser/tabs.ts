/**
 * Tabs the agent opened under a grant ("owned tabs"). Agents see only opaque handles (`t1`, `t2`,
 * ...); raw `chrome.tabs` ids never leave the extension. Each tab has a single-writer lease, a
 * snapshot generation that moves on every navigation, and a short hold after the person uses it.
 * A shared tab is one the person already had open and shared with an agent; it is owned the same way
 * but stays the person's tab (it is never closed by the agent).
 */
import { z } from 'zod';

/** How long an owned tab stays off-limits to the agent after the person clicked or typed in it. */
export const USER_INPUT_HOLD_MS = 5_000;
const MAX_CLOSED_KEPT = 100;

export interface OwnedTab {
  handle: string;
  tabId: number;
  grantId: string;
  agentId: string;
  /** Bound to the tab's current document; bumped on navigation, reload and large DOM changes. */
  generation: number;
  closed: boolean;
  /** The person shared this tab (a shared-tab grant); the agent did not open it. */
  shared?: boolean;
}

const storedSchema = z.object({
  next: z.number().int().positive(),
  tabs: z.array(
    z.object({ handle: z.string(), tabId: z.number().int(), grantId: z.string(), agentId: z.string(), generation: z.number().int().nonnegative(), closed: z.boolean(), shared: z.boolean().optional() }),
  ),
});
export type StoredTabs = z.infer<typeof storedSchema>;

export class TabRegistry {
  private next = 1;
  private readonly tabs = new Map<string, OwnedTab>();
  private readonly leases = new Set<string>();
  /** Leased tabs whose command can send input or navigate. */
  private readonly acting = new Set<string>();
  private readonly heldUntil = new Map<number, number>();

  add(tabId: number, grantId: string, agentId: string, options: { handle?: string; shared?: boolean } = {}): OwnedTab {
    const existing = this.byTabId(tabId);
    if (existing) this.tabs.delete(existing.handle);
    const tab: OwnedTab = { handle: options.handle ?? this.reserveHandle(), tabId, grantId, agentId, generation: 1, closed: false, ...(options.shared ? { shared: true } : {}) };
    this.tabs.set(tab.handle, tab);
    return tab;
  }

  /** A fresh counter handle (`t1`, `t2`...) for a tab an agent opens. */
  reserveHandle(): string {
    return `t${this.next++}`;
  }

  /**
   * A shared tab's handle: 128 random bits, not derived from the Chrome tab id or a counter, so it
   * cannot be guessed and is never reused.
   */
  sharedHandle(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `s_${encoded}`;
  }

  get(handle: string): OwnedTab | undefined {
    return this.tabs.get(handle);
  }

  byTabId(tabId: number): OwnedTab | undefined {
    for (const tab of this.tabs.values()) if (tab.tabId === tabId && !tab.closed) return tab;
    return undefined;
  }

  /** Open tabs owned under one grant, in the order they were opened. */
  ownedBy(grantId: string): OwnedTab[] {
    return [...this.tabs.values()].filter((tab) => tab.grantId === grantId && !tab.closed);
  }

  all(): OwnedTab[] {
    return [...this.tabs.values()].filter((tab) => !tab.closed);
  }

  /** Keeps the handle so later commands get `tab_closed` instead of `tab_not_owned`. */
  markClosed(tabId: number): OwnedTab | undefined {
    const tab = this.byTabId(tabId);
    if (!tab) return undefined;
    tab.closed = true;
    this.release(tab.handle);
    this.heldUntil.delete(tabId);
    const closed = [...this.tabs.values()].filter((t) => t.closed);
    for (const old of closed.slice(0, Math.max(0, closed.length - MAX_CLOSED_KEPT))) this.tabs.delete(old.handle);
    return tab;
  }

  /** A navigation or reload started (or the page changed a lot): refs from older snapshots become stale. */
  bump(tabId: number): void {
    const tab = this.byTabId(tabId);
    if (tab) tab.generation += 1;
  }

  /** Drops tabs owned under a grant (revoked or expired). The tabs stay open for the person. */
  releaseGrant(grantId: string): OwnedTab[] {
    const released = [...this.tabs.values()].filter((tab) => tab.grantId === grantId);
    for (const tab of released) {
      this.tabs.delete(tab.handle);
      this.release(tab.handle);
    }
    return released;
  }

  /** Open tabs of one grant continue under the grant that replaced it (an extension the person asked for). */
  moveGrant(from: string, to: string): void {
    for (const tab of this.tabs.values()) if (tab.grantId === from && !tab.closed) tab.grantId = to;
  }

  /** Forgets every owned tab. Handles are never reused, so an old handle cannot point at a new tab. */
  clear(): void {
    this.tabs.clear();
    this.leases.clear();
    this.acting.clear();
    this.heldUntil.clear();
  }

  /**
   * Single writer per tab: false when another command holds the tab. `acts` marks a command that
   * can send input or navigate, as opposed to one that only reads.
   */
  lease(handle: string, acts = false): boolean {
    if (this.leases.has(handle)) return false;
    this.leases.add(handle);
    if (acts) this.acting.add(handle);
    return true;
  }

  release(handle: string): void {
    this.leases.delete(handle);
    this.acting.delete(handle);
  }

  /** A command that can send input or navigate holds the tab right now. */
  isActing(handle: string): boolean {
    return this.acting.has(handle);
  }

  noteUserInput(tabId: number, now: number): OwnedTab | undefined {
    const tab = this.byTabId(tabId);
    if (tab) this.heldUntil.set(tabId, now + USER_INPUT_HOLD_MS);
    return tab;
  }

  /** True while the person recently used the tab; the agent waits (`busy`). */
  isHeldByUser(tabId: number, now: number): boolean {
    return (this.heldUntil.get(tabId) ?? 0) > now;
  }

  serialize(): StoredTabs {
    return { next: this.next, tabs: [...this.tabs.values()].map((tab) => ({ ...tab })) };
  }

  restore(value: unknown): void {
    const parsed = storedSchema.safeParse(value);
    if (!parsed.success) return;
    this.clear();
    this.next = parsed.data.next;
    for (const tab of parsed.data.tabs) this.tabs.set(tab.handle, { ...tab });
  }
}
