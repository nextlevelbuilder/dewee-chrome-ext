/**
 * The debugger opt-in (Advanced build). It answers the CDP adapter's policy check before every
 * debugger command from the live state, never the command's copy, and lets go of tabs when the
 * person turns the debugger off or presses Cancel on Chrome's bar. Off by default, for this
 * browser session only.
 */
import { browser } from 'wxt/browser';
import { z } from 'zod';
import type { CheckPhase } from '../adapters/cdp/cdp-client';
import type { DriverErrorCode } from '../adapters/page-driver';
import type { DebuggerPrefs } from '../engine-router';
import { grantExpired, isRestrictedUrl, urlOrigin } from '../policy';
import { debuggerKey, tabOf, type SessionContext } from './context';

const debuggerRecord = z.object({ enabled: z.boolean(), fallback: z.boolean() }).strict();

export class CdpSessionGuard {
  prefs: DebuggerPrefs = { enabled: false, fallback: true };
  private desired: DebuggerPrefs = { enabled: false, fallback: true };
  private changes: Promise<void> = Promise.resolve();
  /** Per tab: the origin whose Chrome site permission the last debugger attach confirmed. */
  private readonly permitted = new Map<number, string>();

  constructor(private readonly s: SessionContext) {}

  /** The choice kept for this browser session, when the build has the debugger at all. */
  restore(stored: unknown): void {
    const storedDebugger = debuggerRecord.safeParse(stored).data;
    this.prefs = this.s.router.advancedAvailable && storedDebugger ? storedDebugger : { enabled: false, fallback: true };
    this.desired = this.prefs;
  }

  reset(): void {
    this.prefs = { enabled: false, fallback: true };
    this.desired = this.prefs;
    this.permitted.clear();
  }

  forgetTab(tabId: number): void {
    this.permitted.delete(tabId);
  }

  /**
   * Policy for every debugger command, from the live state (not the command's copy): the person's
   * opt-in, Pause/Stop, the tab is an agent's own tab under a live grant, and the page in it right
   * now is an allowed, granted origin with Chrome site access. The tab's URL is read before every
   * command; Chrome's site permission is read at attach (once per command) and reused for later
   * commands while the page stays on the same origin.
   */
  async check(tabId: number, phase: CheckPhase): Promise<DriverErrorCode | null> {
    const refused = await this.refusal(tabId, phase);
    if (refused) this.permitted.delete(tabId);
    return refused;
  }

  private async refusal(tabId: number, phase: CheckPhase): Promise<DriverErrorCode | null> {
    if (!this.prefs.enabled) return 'debugger_unavailable';
    if (this.s.control.state !== 'active') return 'device_paused';
    const tab = this.s.tabs.byTabId(tabId);
    if (!tab) return 'tab_not_owned';
    const grant = this.s.grants.live.get(tab.grantId);
    if (!grant || grant.revoked_at) return 'grant_revoked';
    if (grantExpired(grant, this.s.now())) return 'grant_expired';
    const info = await this.s.api.getTab(tabId);
    if (!info) return 'tab_closed';
    if (info.url && isRestrictedUrl(info.url)) return 'restricted_page';
    const origin = urlOrigin(info.url);
    if (!origin || !grant.origins.includes(origin)) return 'origin_not_granted';
    if (phase === 'send' && this.permitted.get(tabId) === origin) return null;
    const page = await this.s.guard.checkUrl(info.url, grant);
    if (!page.ok) return page.code === 'restricted_page' ? 'restricted_page' : 'origin_not_granted';
    this.permitted.set(tabId, origin);
    return null;
  }

  /** Chrome ended a debugger session: when the person pressed Cancel on Chrome's bar, that is their "off". */
  onDetached(tabId: number, reason: string): void {
    const tab = this.s.tabs.byTabId(tabId);
    if (tab) this.s.runner.cancelWhere((command) => tabOf(command.params) === tab.handle, 'debugger_unavailable');
    if (reason === 'canceled_by_user' && this.prefs.enabled) void this.set({ ...this.prefs, enabled: false });
    else this.s.panel.broadcast();
  }

  set(prefs: DebuggerPrefs): Promise<void> {
    const relay = this.s.relay;
    const epoch = this.s.epoch;
    const capabilityChanged = this.desired.enabled !== prefs.enabled;
    this.desired = prefs;
    const generation = capabilityChanged ? ++relay.attachGeneration : relay.attachGeneration;
    if (capabilityChanged && relay.transport?.isReady && relay.attachedTransport === relay.transport) relay.commandAdmission = false;
    const change = this.changes.then(async () => {
      if (epoch !== this.s.epoch) return;
      await this.apply(prefs, generation);
    });
    this.changes = change.catch(() => undefined);
    return change;
  }

  private async apply(prefs: DebuggerPrefs, generation: number): Promise<void> {
    const relay = this.s.relay;
    const was = this.prefs;
    this.prefs = prefs;
    if (was.enabled && !prefs.enabled) {
      // Turning it off stops what runs with it and lets go of every tab now.
      const attached = new Set(this.s.router.attachedTabs);
      this.s.runner.cancelWhere((command) => {
        const handle = tabOf(command.params);
        const tab = handle ? this.s.tabs.get(handle) : undefined;
        return tab !== undefined && attached.has(tab.tabId);
      }, 'debugger_unavailable');
      await this.s.router.detachAll();
    }
    const profileId = this.s.profileId;
    if (profileId) await browser.storage.session.set({ [debuggerKey(profileId)]: prefs }).catch(() => undefined);
    // Tell the Gateway on the attached socket (attach again only updates capabilities).
    const device = this.s.device;
    const transport = relay.transport;
    if (was.enabled !== prefs.enabled && device && transport?.isReady && relay.attachedTransport === transport) {
      const epoch = this.s.epoch;
      relay.commandAdmission = false;
      try {
        await relay.attach(transport, epoch, generation);
      } catch {
        if (relay.transport === transport && transport.isReady) transport.renew();
      }
    } else if (was.enabled !== prefs.enabled && device && transport?.isReady) {
      // A capability change raced the socket's initial attach. Its generation is now stale, so
      // reconnect and let onReady attach once with the latest desired capabilities.
      transport.renew();
    }
    this.s.panel.broadcast();
  }
}
