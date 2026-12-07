/**
 * Grants as this browser accepts them. A grant is not taken on the Gateway's word: it is used only
 * if this browser created it, it names this device, and every origin in it is an exact origin. The
 * store also stops what runs under a grant the moment it is revoked or expires, and reconciles the
 * Gateway's active set on attach before any command is admitted.
 */
import { browser } from 'wxt/browser';
import { z } from 'zod';
import type { BackgroundResponse, BrowserRequest } from '@/protocol/messages';
import { checkOrigin } from '@/shared/origin';
import { grantExpired, isRestrictedUrl, urlOrigin } from '../policy';
import { isExactOrigin, type Grant } from '../protocol';
import { RelayError, type RelayTransport } from '../transport';
import { errorCode, grantsKey, revokeIsSettled, sameSet, type SessionContext } from './context';

const OWN_GRANTS_MAX = 200;
/** Longest single wait of the grant-expiry timer; it re-arms after. */
const EXPIRY_TIMER_MAX_MS = 60 * 60_000;

export const ownGrantsRecord = z.array(z.string().min(1)).max(OWN_GRANTS_MAX);

export class GrantStore {
  /** The grants in force here, by id. */
  readonly live = new Map<string, Grant>();
  /** Grant ids created from this browser for the current profile. */
  own: string[] = [];
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly s: SessionContext) {}

  /** A grant this browser created, for this device, over exact origins only. */
  acceptable(grant: Grant): boolean {
    const device = this.s.device;
    return (
      !grant.revoked_at &&
      this.own.includes(grant.grant_id) &&
      device !== null &&
      grant.device_id === device.device_id &&
      grant.origins.length > 0 &&
      grant.origins.every(isExactOrigin) &&
      (!grant.tab || this.sharesTab(grant))
    );
  }

  /** A shared-tab grant is used only for the tab this browser shared under it, on one origin. */
  private sharesTab(grant: Grant): boolean {
    const tab = grant.tab ? this.s.tabs.get(grant.tab) : undefined;
    return tab !== undefined && tab.shared === true && !tab.closed && tab.grantId === grant.grant_id && grant.origins.length === 1;
  }

  sharedIds(): string[] {
    return [...this.live.values()].filter((grant) => grant.tab).map((grant) => grant.grant_id);
  }

  async remember(grantId: string): Promise<void> {
    const profileId = this.s.profileId;
    if (!profileId) return;
    this.own = [...this.own.filter((id) => id !== grantId), grantId].slice(-OWN_GRANTS_MAX);
    await browser.storage.local.set({ [grantsKey(profileId)]: this.own });
  }

  forgetId(grantId: string): void {
    const profileId = this.s.profileId;
    if (!profileId || !this.own.includes(grantId)) return;
    this.own = this.own.filter((id) => id !== grantId);
    void browser.storage.local.set({ [grantsKey(profileId)]: this.own }).catch(() => undefined);
  }

  set(list: Grant[]): void {
    this.live.clear();
    for (const grant of list) if (this.acceptable(grant)) this.live.set(grant.grant_id, grant);
    // A grant the Gateway no longer lists is gone: stop what runs under it, approvals included.
    this.s.runner.cancelWhere((command) => !this.live.has(command.grant_id), 'grant_revoked');
    for (const tab of this.s.tabs.all()) if (!this.live.has(tab.grantId)) this.releaseTabs(tab.grantId);
    this.scheduleExpiry();
    this.s.persistTabs();
    this.s.panel.broadcast();
  }

  drop(grantId: string): void {
    this.live.delete(grantId);
    this.forgetId(grantId);
    this.s.runner.cancelWhere((command) => command.grant_id === grantId, 'grant_revoked');
    this.releaseTabs(grantId);
    this.scheduleExpiry();
    this.s.persistTabs();
    this.s.panel.broadcast();
  }

  /** The agent loses the grant's tabs (they stay open for the person); the debugger lets go of them at once. */
  private releaseTabs(grantId: string): void {
    for (const tab of this.s.tabs.releaseGrant(grantId)) {
      this.s.panel.tabMeta.delete(tab.handle);
      void this.s.router.forget(tab.tabId);
    }
  }

  clearExpiryTimer(): void {
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
  }

  /**
   * Fires when the next grant expires: commands under it stop (`grant_expired`) and the debugger
   * detaches from its tabs right then, not at the next command.
   */
  scheduleExpiry(): void {
    this.clearExpiryTimer();
    const now = this.s.now();
    const next = Math.min(...[...this.live.values()].map((grant) => Date.parse(grant.expires_at)).filter((at) => Number.isFinite(at) && at > now));
    if (!Number.isFinite(next)) return;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.expire();
    }, Math.min(next - now + 50, EXPIRY_TIMER_MAX_MS));
  }

  private expire(): void {
    const now = this.s.now();
    const expired = new Set([...this.live.values()].filter((grant) => grantExpired(grant, now)).map((grant) => grant.grant_id));
    if (expired.size) {
      this.s.runner.cancelWhere((command) => expired.has(command.grant_id), 'grant_expired');
      // A shared tab is given back to the person when its time is up.
      for (const grantId of expired) if (this.live.get(grantId)?.tab) this.drop(grantId);
      for (const tab of this.s.tabs.all()) if (expired.has(tab.grantId)) void this.s.router.forget(tab.tabId);
      this.s.panel.markTabs();
      this.s.panel.broadcast();
    }
    this.scheduleExpiry();
  }

  async refresh(): Promise<void> {
    const transport = this.s.relay.transport;
    const device = this.s.device;
    if (!transport?.isReady || !device) return;
    try {
      const { grants } = await transport.request('browser.grant.list', { device_id: device.device_id });
      if (this.s.relay.transport === transport) this.set(grants);
    } catch {
      // Keep the grants seen so far; the guard still checks expiry before every command.
    }
  }

  /** A remote shared grant survives attach only when its exact local tab is still live on its one origin. */
  private async isLiveLocalShare(grant: Grant): Promise<boolean> {
    if (!grant.tab || grant.origins.length !== 1 || !isExactOrigin(grant.origins[0]!)) return false;
    if (!this.own.includes(grant.grant_id)) return false;
    const tab = this.s.tabs.get(grant.tab);
    if (!tab?.shared || tab.closed || tab.grantId !== grant.grant_id) return false;
    if (grant.agent_ids.length !== 1 || grant.agent_ids[0] !== tab.agentId) return false;
    const current = await this.s.api.getTab(tab.tabId);
    if (!current?.url || isRestrictedUrl(current.url)) return false;
    return urlOrigin(current.url) === grant.origins[0];
  }

  /** Reconciles the Gateway's complete active set before any command from this attach is admitted. */
  async reconcileAttached(transport: RelayTransport, epoch: number, remote: Grant[]): Promise<Grant[]> {
    const survivors: Grant[] = [];
    for (const grant of remote) {
      if (epoch !== this.s.epoch || this.s.relay.transport !== transport) throw new RelayError('cancelled', 'The relay context changed');
      if (!grant.tab || (await this.isLiveLocalShare(grant))) {
        survivors.push(grant);
        continue;
      }
      try {
        await transport.request('browser.grant.revoke', { grant_id: grant.grant_id });
      } catch (error) {
        if (!revokeIsSettled(error)) throw error;
      }
    }
    if (epoch !== this.s.epoch || this.s.relay.transport !== transport) throw new RelayError('cancelled', 'The relay context changed');
    return survivors;
  }

  /** `browser.grant.create` refusals the person can act on; anything else is rethrown. */
  async createRefusal(transport: RelayTransport, error: unknown): Promise<BackgroundResponse> {
    const code = errorCode(error);
    // The device was revoked elsewhere: forget it, so the person can register again.
    if (code === 'not_found') {
      if (this.s.relay.transport === transport) await this.s.relay.forgetDevice();
      return { ok: false, code: 'device_revoked' };
    }
    // An agent the person may not allow (shared by someone else), or a key without the right.
    if (code === 'unauthorized') return { ok: false, code: 'grant_unauthorized' };
    throw error;
  }

  async create(transport: RelayTransport, request: Extract<BrowserRequest, { type: 'browser.grant.create' }>): Promise<BackgroundResponse> {
    const device = this.s.device;
    if (!device) return { ok: false, code: 'not_enrolled' };
    // Only from a socket that finished attach: the Gateway accepts grant.create only there, and a
    // refusal from a socket still attaching must not be taken for a removed device.
    if (this.s.relay.attachedTransport !== transport) return { ok: false, code: 'device_offline' };
    const origins: string[] = [];
    for (const input of request.origins) {
      const checked = checkOrigin(input);
      if (!checked.ok || isRestrictedUrl(checked.origin) || checked.origin !== input.trim().replace(/\/$/, '')) return { ok: false, code: 'invalid_origin' };
      // The panel asked Chrome for site access in the click; a grant Chrome cannot act on is useless.
      if (!(await this.s.api.hasHostPermission(checked.origin))) return { ok: false, code: 'origin_permission_missing' };
      if (!origins.includes(checked.origin)) origins.push(checked.origin);
    }
    const capabilities: ['browser.read'] | ['browser.read', 'browser.control'] = request.capabilities.includes('browser.control') ? ['browser.read', 'browser.control'] : ['browser.read'];
    let grant: Grant;
    try {
      ({ grant } = await transport.request('browser.grant.create', { device_id: device.device_id, agent_ids: request.agentIds, origins, capabilities, ttl_seconds: request.ttlSeconds }));
    } catch (error) {
      return await this.createRefusal(transport, error);
    }
    if (this.s.relay.transport !== transport) return { ok: false, code: 'device_offline' };
    await this.remember(grant.grant_id);
    // The Gateway's copy must be exactly what the person approved: sites, agents and capabilities.
    if (!sameSet(grant.origins, origins) || !sameSet(grant.agent_ids, request.agentIds) || !sameSet(grant.capabilities, capabilities) || !this.acceptable(grant)) {
      this.forgetId(grant.grant_id);
      // It exists on the Gateway, so withdraw it there as well (best effort).
      void transport.request('browser.grant.revoke', { grant_id: grant.grant_id }).catch(() => undefined);
      return { ok: false, code: 'invalid_response' };
    }
    this.live.set(grant.grant_id, grant);
    this.scheduleExpiry();
    this.s.panel.broadcast();
    return { ok: true };
  }
}
