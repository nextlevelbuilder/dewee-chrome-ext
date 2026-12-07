/**
 * Shared tabs: the person shares the tab they have open with one agent (a shared-tab grant: that
 * tab, its one origin, at most an hour). The share ends here immediately when the tab closes,
 * leaves that origin, the grant expires, or the person presses Stop; an uncertain Gateway revoke
 * forces a reconnect so attach reconciles it before commands are admitted again.
 */
import { z } from 'zod';
import type { BackgroundResponse, BrowserRequest } from '@/protocol/messages';
import { isRestrictedUrl, urlOrigin } from '../policy';
import { isExactOrigin, SHARED_TAB_TTL_MAX, type Grant } from '../protocol';
import type { RelayTransport } from '../transport';
import { hostOf, revokeIsSettled, sameSet, SHARE_REVOKE_WAIT_MS, withTimeout, type SessionContext } from './context';

const agentId = z.uuid();

export class SharedTabController {
  constructor(private readonly s: SessionContext) {}

  /** Ends a shared tab here at once; an uncertain live revoke forces attach reconciliation. */
  async end(grantId: string): Promise<void> {
    if (!this.s.grants.live.has(grantId) && !this.s.grants.own.includes(grantId)) return;
    const transport = this.s.relay.transport;
    this.s.grants.drop(grantId);
    if (transport?.isReady) await this.revokeEnded(transport, grantId);
  }

  private async revokeEnded(transport: RelayTransport, grantId: string): Promise<void> {
    let settled = false;
    const attempt = transport.request('browser.grant.revoke', { grant_id: grantId }).then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = revokeIsSettled(error);
      },
    );
    await withTimeout(attempt, SHARE_REVOKE_WAIT_MS);
    if (!settled && this.s.relay.transport === transport && transport.isReady) transport.renew();
  }

  /** The shared tab must still show its granted origin; anything else (another site, a hidden URL, gone) ends the share. */
  async checkOrigin(tabId: number, url?: string): Promise<void> {
    const tab = this.s.tabs.byTabId(tabId);
    if (!tab?.shared) return;
    const grantId = tab.grantId;
    const grant = this.s.grants.live.get(grantId);
    const current = url ?? (await this.s.api.getTab(tabId))?.url;
    const origin = current && !isRestrictedUrl(current) ? urlOrigin(current) : null;
    if (!grant || !origin || !grant.origins.includes(origin)) await this.end(grantId);
  }

  /**
   * "Let the agent use this tab": one tab the person has open, its exact origin (Chrome site access
   * asked for in the panel's click), read and act, for an hour at most, for one agent. Registers
   * this browser first when needed, with the default name.
   */
  async share(transport: RelayTransport, request: Extract<BrowserRequest, { type: 'browser.share.start' }>): Promise<BackgroundResponse> {
    if (this.s.relay.attachedTransport !== transport) return { ok: false, code: 'device_offline' };
    if (!agentId.safeParse(request.agentId).success) return { ok: false, code: 'agent_unavailable' };
    const info = await this.s.api.getTab(request.tabId);
    const origin = info?.url && !isRestrictedUrl(info.url) ? urlOrigin(info.url) : null;
    if (!origin || !isExactOrigin(origin)) return { ok: false, code: 'tab_not_shareable' };
    if (!(await this.s.api.hasHostPermission(origin))) return { ok: false, code: 'origin_permission_missing' };
    const existing = this.s.tabs.byTabId(request.tabId);
    // Already shared: the same agent is a no-op; another agent needs the current share stopped first.
    if (existing) return existing.shared && existing.agentId === request.agentId ? { ok: true } : { ok: false, code: 'tab_in_use' };
    if (!this.s.device) {
      const enrolled = await this.s.relay.enroll(transport, '');
      if (!enrolled.ok) return enrolled;
    }
    const device = this.s.device;
    if (!device || this.s.relay.attachedTransport !== transport) return { ok: false, code: 'device_offline' };
    const handle = this.s.tabs.sharedHandle();
    const capabilities: ['browser.read', 'browser.control'] = ['browser.read', 'browser.control'];
    let grant: Grant;
    try {
      ({ grant } = await transport.request('browser.grant.create', { device_id: device.device_id, agent_ids: [request.agentId], origins: [origin], capabilities, ttl_seconds: SHARED_TAB_TTL_MAX, tab: handle }));
    } catch (error) {
      return await this.s.grants.createRefusal(transport, error);
    }
    if (this.s.relay.transport !== transport) return { ok: false, code: 'device_offline' };
    await this.s.grants.remember(grant.grant_id);
    // The person may have moved the tab to another site, or closed it, while the grant was created.
    const now = await this.s.api.getTab(request.tabId);
    const unchanged = now?.url !== undefined && urlOrigin(now.url) === origin && !this.s.tabs.byTabId(request.tabId);
    if (unchanged) this.s.tabs.add(request.tabId, grant.grant_id, request.agentId, { handle, shared: true });
    // The Gateway's copy must be exactly what the person shared.
    const exact = grant.tab === handle && sameSet(grant.origins, [origin]) && sameSet(grant.agent_ids, [request.agentId]) && sameSet(grant.capabilities, capabilities) && this.s.grants.acceptable(grant);
    if (!unchanged || !exact) {
      this.s.tabs.releaseGrant(grant.grant_id);
      this.s.grants.forgetId(grant.grant_id);
      await this.revokeEnded(transport, grant.grant_id);
      return { ok: false, code: unchanged ? 'invalid_response' : 'tab_changed' };
    }
    this.s.panel.tabMeta.set(handle, { agentName: request.agentName, domain: hostOf(origin) });
    this.s.grants.live.set(grant.grant_id, grant);
    this.s.grants.scheduleExpiry();
    this.s.persistTabs();
    this.s.panel.broadcast();
    // A navigation between the check above and registering the tab is not seen by onTabUpdated: look again.
    await this.checkOrigin(request.tabId);
    if (!this.s.grants.live.has(grant.grant_id)) return { ok: false, code: 'tab_changed' };
    return { ok: true };
  }
}
