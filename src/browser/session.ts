/**
 * Connected browser session in the service worker: one relay connection for the active profile
 * while the "Connected browser" preference is on. A self-hosted profile connects with its personal
 * API key. A Dewee Cloud profile connects once the person signed in and accepted the browser-use
 * policy, with a short-lived relay ticket from the Cloud BFF: the ticket key lives only in this
 * worker's memory until the `connect` frame, and a fresh ticket is fetched before it expires and on
 * every reconnect. A profile switch, sign-out or turning the preference off revokes the tabs the
 * person shared, closes the socket, cancels running commands and forgets grants and owned tabs, so
 * nothing carries over to another profile.
 *
 * This file starts, stops and routes; the parts live in `session/`:
 * - `relay-connection.ts`: the transport, the enrolled device, attach and its legacy fallback;
 * - `cloud-ticket.ts`: the Cloud relay ticket (memory only) and its renewal;
 * - `grant-store.ts`: which grants are honoured, their expiry, attach reconciliation;
 * - `shared-tab-controller.ts`: tabs the person shared and the watch on their origin;
 * - `cdp-session-guard.ts`: the debugger opt-in and its per-command policy (Advanced build);
 * - `device-control.ts`: the person's Pause/Stop/Resume;
 * - `panel-projector.ts`: what the side panel and the tab markers show;
 * - `context.ts`: the state they share, read live.
 *
 * Kept in storage: the server-generated device id and name per profile, the ids of grants the
 * person created here, the person's last Pause/Stop/Resume and, for Cloud, when the person accepted
 * the browser-use policy (`storage.local`, not secrets), and,
 * for a worker restart, the owned-tab handles and the debugger opt-in (`storage.session`). Never
 * kept: page content, snapshots, screenshots, typed text, the API key, the Cloud relay ticket.
 */
import { browser } from 'wxt/browser';
import { z } from 'zod';
import { readCredential } from '@/auth/credential-store';
import type { BackgroundResponse, BrowserRequest } from '@/protocol/messages';
import { ADVANCED_BUILD } from '@/shared/build-profile';
import { activeProfile, loadSettings, type Profile } from '@/shared/settings';
import { createCdpAdapter } from './adapters/cdp';
import { ApprovalBroker } from './approvals';
import { chromeBrowserApi } from './chrome-api';
import { cloudRelayApi } from './cloud-relay';
import { CommandRunner } from './command-runner';
import { EngineRouter } from './engine-router';
import { Executor } from './executor';
import type { PanelState } from './panel-state';
import { LocalGuard } from './policy';
import { isValidDeviceName } from './protocol';
import { CdpSessionGuard } from './session/cdp-session-guard';
import { CloudTicket } from './session/cloud-ticket';
import {
  controlKey,
  debuggerKey,
  deviceKey,
  deviceRecord,
  errorCode,
  grantsKey,
  policyKey,
  SessionContext,
  SHARE_REVOKE_WAIT_MS,
  tabOf,
  tabsKey,
  withTimeout,
  type PanelPort,
  type SessionDeps,
} from './session/context';
import { DeviceControl } from './session/device-control';
import { GrantStore, ownGrantsRecord } from './session/grant-store';
import { PanelProjector } from './session/panel-projector';
import { RelayConnection } from './session/relay-connection';
import { SharedTabController } from './session/shared-tab-controller';
import { RelayError } from './transport';

export { TICKET_MIN_RENEW_MS, TICKET_RENEW_MARGIN_MS } from './session/cloud-ticket';
export { BROWSER_ALARM, controlKey, debuggerKey, deviceKey, grantsKey, policyKey, tabsKey, type PanelPort, type SessionDeps } from './session/context';
export { FEATURE_DISABLED } from './session/relay-connection';

const policyRecord = z.object({ accepted_at: z.number() });

export class BrowserSession {
  private readonly s: SessionContext;
  private readonly executor: Executor;
  private syncing: Promise<unknown> = Promise.resolve();

  constructor(deps: SessionDeps = {}) {
    const s = new SessionContext(deps, deps.now ?? Date.now);
    this.s = s;
    s.relay = new RelayConnection(s);
    s.ticket = new CloudTicket(s);
    s.grants = new GrantStore(s);
    s.shares = new SharedTabController(s);
    s.cdp = new CdpSessionGuard(s);
    s.control = new DeviceControl(s);
    s.approvals = new ApprovalBroker(() => s.panel.broadcast());
    // The constant keeps the debugger adapter out of Standard bundles.
    const factory = deps.cdp === undefined ? (ADVANCED_BUILD ? createCdpAdapter : null) : deps.cdp;
    const cdp = factory?.({
      check: (tabId, phase) => s.cdp.check(tabId, phase),
      onDetached: (tabId, reason) => s.cdp.onDetached(tabId, reason),
      onChange: () => s.panel.broadcast(),
    });
    s.router = new EngineRouter(deps.api ?? chromeBrowserApi, () => s.cdp.prefs, cdp);
    s.api = s.router;
    s.panel = new PanelProjector(s);
    s.guard = new LocalGuard(s.tabs, {
      hasHostPermission: (origin) => s.api.hasHostPermission(origin),
      tabUrl: async (tabId) => {
        const info = await s.api.getTab(tabId);
        return info === null ? null : info.url;
      },
      now: s.now,
    });
    const executor = (this.executor = new Executor({
      api: s.api,
      tabs: s.tabs,
      guard: s.guard,
      approvals: s.approvals,
      grant: (grantId) => s.grants.live.get(grantId),
      control: () => s.control.state,
      screenshots: () => s.router.advancedAvailable && s.cdp.prefs.enabled,
      onActivity: (activity, running) => s.panel.onActivity(activity, running),
      onTabsChanged: () => s.persistTabs(),
      now: s.now,
    }));
    s.runner = new CommandRunner({
      ack: (params) => s.relay.transport?.request('browser.command.ack', params) ?? Promise.reject(new RelayError('device_offline', 'offline')),
      result: (params) => s.relay.transport?.request('browser.command.result', params) ?? Promise.reject(new RelayError('device_offline', 'offline')),
      execute: (command, signal, context) => executor.execute(command, signal, context) as Promise<Record<string, unknown>>,
      deviceId: () => s.device?.device_id ?? null,
      onFinished: (command, outcome) => s.panel.onFinished(command, outcome),
      now: s.now,
    });
  }

  /** Brings the connection in line with the preference, the active profile and its credential. One run at a time. */
  sync(options: { credentialChanged?: boolean } = {}): Promise<void> {
    const run = this.syncing.then(() => this.syncNow(options.credentialChanged ?? false));
    this.syncing = run.catch(() => undefined);
    return run;
  }

  private async syncNow(credentialChanged: boolean): Promise<void> {
    const s = this.s;
    if (credentialChanged) s.relay.refused = false;
    const settings = await loadSettings();
    s.locale = settings.prefs.locale;
    const profile = activeProfile(settings);
    s.kind = profile?.kind ?? null;
    const workspace = profile?.kind === 'cloud' ? (settings.selections[profile.id]?.workspaceId ?? null) : null;
    if (!settings.prefs.connectedBrowser || !profile) s.mode = 'off';
    else if (profile.kind === 'cloud') {
      if ((await readCredential(profile.id))?.kind !== 'oauth') s.mode = 'signed_out';
      else s.mode = (await this.policyAccepted(profile.id)) ? 'ready' : 'policy';
    } else s.mode = (await readCredential(profile.id))?.kind === 'api_key' ? 'ready' : 'signed_out';

    const transport = s.relay.transport;
    if (s.mode !== 'ready' || !profile) {
      await this.stop();
    } else if (s.profileId !== profile.id || s.origin !== profile.origin || s.workspaceId !== workspace) {
      await this.stop();
      await this.start(profile, workspace);
    } else if (transport && transport.currentState === 'stopped' && !s.relay.refused) {
      transport.start();
    } else if (transport?.isReady && s.device) {
      void s.grants.refresh();
    }
    s.panel.broadcast();
  }

  private async start(profile: Profile, workspace: string | null): Promise<void> {
    const s = this.s;
    const epoch = ++s.epoch;
    s.profileId = profile.id;
    s.origin = profile.origin;
    s.workspaceId = workspace;
    s.relay.refused = false;
    const [local, session, storedControl] = await Promise.all([
      browser.storage.local.get([deviceKey(profile.id), grantsKey(profile.id)]),
      browser.storage.session.get([tabsKey(profile.id), debuggerKey(profile.id)]),
      browser.storage.local.get(controlKey(profile.id)).then(
        (items) => ({ read: true as const, value: items[controlKey(profile.id)] }),
        () => ({ read: false as const, value: undefined }),
      ),
    ]);
    if (epoch !== s.epoch) return;
    s.device = deviceRecord.safeParse(local[deviceKey(profile.id)]).data ?? null;
    s.grants.own = ownGrantsRecord.safeParse(local[grantsKey(profile.id)]).data ?? [];
    s.control.restore(storedControl);
    s.tabs.restore(session[tabsKey(profile.id)]);
    // Shares do not survive a worker restart. Attach returns the authoritative active grants, so
    // every returned shared grant without a live local match is revoked before commands are admitted.
    for (const tab of s.tabs.all()) {
      if (!tab.shared) continue;
      s.tabs.releaseGrant(tab.grantId);
      s.grants.own = s.grants.own.filter((id) => id !== tab.grantId);
    }
    s.cdp.restore(session[debuggerKey(profile.id)]);
    // A worker that restarted may have left the debugger attached to an agent's tab: let it go.
    for (const tab of s.tabs.all()) void s.router.forceDetach(tab.tabId).catch(() => undefined);
    s.panel.markTabs();
    s.relay.open(profile, epoch);
  }

  private async policyAccepted(profileId: string): Promise<boolean> {
    const items = await browser.storage.local.get(policyKey(profileId)).catch(() => ({}) as Record<string, unknown>);
    return policyRecord.safeParse(items[policyKey(profileId)]).success;
  }

  /** Fences the old profile locally, then makes a bounded attempt to revoke its shared tabs. */
  private async stop(): Promise<void> {
    const s = this.s;
    const profileId = s.profileId;
    if (!profileId) return;
    const shared = s.grants.sharedIds();
    const live = s.relay.transport;
    const liveReady = live?.isReady ?? false;
    // The old context loses all local authority before any network wait.
    s.epoch += 1;
    s.relay.attachGeneration += 1;
    s.relay.commandAdmission = false;
    s.relay.attachedTransport = null;
    s.relay.transport = null;
    s.runner.cancelAll();
    s.approvals.denyAll();
    for (const grantId of shared) s.grants.forgetId(grantId);
    for (const tab of s.tabs.all()) void s.router.forget(tab.tabId);
    void s.router.detachAll();
    s.grants.live.clear();
    s.grants.own = [];
    s.tabs.clear();
    s.panel.markTabs();
    s.panel.broadcast();
    if (shared.length && live && liveReady) {
      await withTimeout(Promise.allSettled(shared.map((grantId) => live.request('browser.grant.revoke', { grant_id: grantId }))), SHARE_REVOKE_WAIT_MS);
    }
    s.profileId = s.origin = s.workspaceId = null;
    live?.stop();
    s.device = null;
    s.panel.reset();
    s.cdp.reset();
    s.grants.clearExpiryTimer();
    s.ticket.reset();
    s.relay.connection = 'offline';
    s.relay.error = undefined;
    // The person's Pause/Stop stays in storage.local for when this profile comes back.
    s.control.reset();
    await browser.storage.session.remove([tabsKey(profileId)]).catch(() => undefined);
  }

  // ---------- Browser events ----------

  onTabRemoved(tabId: number): void {
    const s = this.s;
    s.cdp.forgetTab(tabId);
    const tab = s.tabs.markClosed(tabId);
    if (!tab) return;
    s.runner.cancelWhere((command) => tabOf(command.params) === tab.handle, 'tab_closed');
    s.panel.tabMeta.delete(tab.handle);
    void s.router.forget(tabId);
    s.persistTabs();
    if (tab.shared) void s.shares.end(tab.grantId);
  }

  /**
   * A navigation or reload in an owned tab: refs from earlier snapshots are stale. In a shared tab,
   * leaving the shared origin ends the share (Chrome hides the URL of a site without access, which
   * counts as leaving).
   */
  onTabUpdated(tabId: number, change: { status?: string; url?: string }): void {
    const s = this.s;
    // Whatever changed, the tab may hold a new document: the input watcher is installed again.
    if (change.status !== undefined || change.url !== undefined) this.executor.pageChanged(tabId);
    if (change.status === 'complete') s.panel.onPageLoaded(tabId);
    if (change.status !== 'loading' && change.url === undefined) return;
    const tab = s.tabs.byTabId(tabId);
    if (!tab) return;
    s.tabs.bump(tabId);
    s.persistTabs();
    if (tab.shared) void s.shares.checkOrigin(tabId, change.url);
  }

  /**
   * The person clicked or typed in an owned tab (trusted input, reported by the bundled watcher):
   * they take over. The command running there stops and browser control pauses on this device
   * until they press Resume. Input the debugger itself is sending right now is not theirs.
   */
  onUserInput(tabId: number): void {
    const s = this.s;
    if (s.router.isDispatching(tabId)) return;
    const tab = s.tabs.noteUserInput(tabId, s.now());
    if (!tab) return;
    const cancelled = s.runner.cancelWhere((command) => tabOf(command.params) === tab.handle);
    // A shared tab is the person's own: using it pauses the agent only when it interrupts a command.
    if (s.control.state === 'active' && (!tab.shared || cancelled > 0)) void s.control.set('paused', 'takeover');
  }

  /**
   * The person pressed Stop on the in-page frame of a controlled tab: a shared tab stops being
   * shared; in a tab the agent opened, browser control stops on this device as with the panel's Stop.
   */
  onPageStop(tabId: number): void {
    const tab = this.s.tabs.byTabId(tabId);
    if (!tab) return;
    if (tab.shared) void this.s.shares.end(tab.grantId);
    else void this.s.control.set('stopped');
  }

  // ---------- Side panel ----------

  connectPanel(port: PanelPort): void {
    this.s.panel.connect(port);
  }

  state(): PanelState {
    return this.s.panel.state();
  }

  async handleRequest(request: BrowserRequest): Promise<BackgroundResponse> {
    const s = this.s;
    try {
      switch (request.type) {
        case 'browser.control':
          await s.control.set(request.state);
          return { ok: true };
        case 'browser.approval':
          s.approvals.answer(request.id, request.approve);
          return { ok: true };
        case 'browser.grant.refresh':
          await s.grants.refresh();
          return { ok: true };
        case 'browser.policy.accept': {
          const profileId = await this.cloudProfileId();
          if (!profileId) return { ok: false, code: 'invalid_request' };
          await browser.storage.local.set({ [policyKey(profileId)]: { accepted_at: s.now() } });
          await this.sync();
          return { ok: true };
        }
        case 'browser.workspace.status': {
          const profileId = await this.cloudProfileId();
          if (!profileId) return { ok: false, code: 'invalid_request' };
          const status = await (s.deps.cloud ?? cloudRelayApi).status(profileId);
          return { ok: true, workspace: { connected: status.connected, canEnable: status.can_enable } };
        }
        case 'browser.workspace.enable': {
          const profileId = await this.cloudProfileId();
          if (!profileId) return { ok: false, code: 'invalid_request' };
          const connected = await (s.deps.cloud ?? cloudRelayApi).enable(profileId);
          // Connect now instead of at the next alarm.
          if (connected && s.relay.error === 'browser_disabled') s.relay.error = undefined;
          await this.sync();
          return { ok: true, workspace: { connected, canEnable: true } };
        }
        case 'browser.share.stop':
          if (!s.grants.live.get(request.grantId)?.tab) return { ok: false, code: 'not_found' };
          await s.shares.end(request.grantId);
          return { ok: true };
        case 'browser.advanced':
          if (!s.router.advancedAvailable) return { ok: false, code: 'unsupported_capability' };
          await s.cdp.set({ enabled: request.enabled, fallback: request.fallback });
          return { ok: true };
      }
      const transport = s.relay.transport;
      if (s.mode !== 'ready' || !transport?.isReady) return { ok: false, code: 'device_offline' };
      switch (request.type) {
        case 'browser.enroll':
          return await s.relay.enroll(transport, request.name);
        case 'browser.share.start':
          return await s.shares.share(transport, request);
        case 'browser.device.list':
          return { ok: true, devices: (await transport.request('browser.device.list', {})).devices };
        case 'browser.device.rename': {
          if (!isValidDeviceName(request.name.trim())) return { ok: false, code: 'invalid_device_name' };
          const { device } = await transport.request('browser.device.rename', { device_id: request.deviceId, name: request.name });
          if (s.device && s.profileId && device.device_id === s.device.device_id) {
            s.device = { device_id: s.device.device_id, name: device.name || request.name.trim() };
            await browser.storage.local.set({ [deviceKey(s.profileId)]: s.device });
            s.panel.broadcast();
          }
          return { ok: true };
        }
        case 'browser.device.revoke':
          await transport.request('browser.device.revoke', { device_id: request.deviceId });
          if (request.deviceId === s.device?.device_id) await s.relay.forgetDevice();
          return { ok: true };
        case 'browser.grant.create':
          return await s.grants.create(transport, request);
        case 'browser.grant.revoke':
          await transport.request('browser.grant.revoke', { grant_id: request.grantId });
          s.grants.drop(request.grantId);
          return { ok: true };
      }
    } catch (error) {
      return { ok: false, code: errorCode(error) };
    }
  }

  /** The active profile's id when it is a Dewee Cloud profile. */
  private async cloudProfileId(): Promise<string | null> {
    const profile = activeProfile(await loadSettings());
    return profile?.kind === 'cloud' ? profile.id : null;
  }
}
