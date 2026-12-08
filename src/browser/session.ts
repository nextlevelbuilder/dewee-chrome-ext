/**
 * Connected browser session in the service worker: one relay connection for the active profile
 * while the "Connected browser" preference is on. A self-hosted profile connects with its personal
 * API key. A Dewee Cloud profile connects once the person signed in and accepted the browser-use
 * policy, with a short-lived relay ticket from the Cloud BFF: the ticket key lives only in this
 * worker's memory until the `connect` frame, and a fresh ticket is fetched before it expires and on
 * every reconnect. A profile or workspace switch, sign-out, another person signing in or turning
 * the preference off revokes the tabs the person shared, closes the socket, cancels running
 * commands and forgets grants and owned tabs, so nothing carries over to another profile,
 * workspace or person.
 *
 * This file starts, stops and routes; the parts live in `session/`:
 * - `relay-connection.ts`: the transport, the enrolled device, attach and its legacy fallback;
 * - `cloud-ticket.ts`: the Cloud relay ticket (memory only) and its renewal;
 * - `grant-store.ts`: which grants are honoured, their expiry, attach reconciliation;
 * - `shared-tab-controller.ts`: tabs the person shared and the watch on their origin;
 * - `cdp-session-guard.ts`: the debugger opt-in and its per-command policy (Advanced build);
 * - `device-control.ts`: the person's Pause/Stop/Resume;
 * - `panel-projector.ts`: what the side panel and the tab markers show;
 * - `context.ts`: the state they share, read live, and which tabs the navigation fence holds.
 *
 * Kept in storage, per scope (a self-hosted profile; on Cloud the profile, the signed-in person and
 * the workspace, see `session/context.ts`): the server-generated device id and name, the ids of
 * grants the person created here, the person's last Pause/Stop/Resume and, for Cloud, when that
 * person accepted the browser-use policy (`storage.local`, not secrets), and, for a worker restart,
 * the owned-tab handles and the debugger opt-in (`storage.session`). Never kept: page content,
 * snapshots, screenshots, typed text, the API key, the Cloud relay ticket.
 */
import { browser } from 'wxt/browser';
import { z } from 'zod';
import { readCredential } from '@/auth/credential-store';
import { subjectFor } from '@/background/token-manager';
import type { BackgroundResponse, BrowserRequest } from '@/protocol/messages';
import { ADVANCED_BUILD } from '@/shared/build-profile';
import { activeProfile, loadSettings, updateSettings, withQgpPref, type Profile } from '@/shared/settings';
import { createCdpAdapter } from './adapters/cdp';
import { ApprovalBroker } from './approvals';
import { chromeBrowserApi, focusChromeTab } from './chrome-api';
import { cloudRelayApi } from './cloud-relay';
import { CommandRunner } from './command-runner';
import { EngineRouter } from './engine-router';
import { Executor } from './executor';
import type { PanelState } from './panel-state';
import { grantExpired, LocalGuard } from './policy';
import { isValidDeviceName } from './protocol';
import { QGP_OFF, resolveQgpPolicy } from './qgp/policy';
import { QgpVerifier } from './qgp/verifier';
import { CdpSessionGuard } from './session/cdp-session-guard';
import { CloudTicket } from './session/cloud-ticket';
import {
  cloudPersonScope,
  cloudScope,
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

export { TICKET_MAX_LIFETIME_MS, TICKET_MIN_RENEW_MS, TICKET_RENEW_MARGIN_MS } from './session/cloud-ticket';
export {
  BROWSER_ALARM,
  cloudPersonScope,
  cloudScope,
  controlKey,
  debuggerKey,
  deviceKey,
  grantsKey,
  policyKey,
  tabsKey,
  type PanelPort,
  type SessionDeps,
} from './session/context';
export { FEATURE_DISABLED } from './session/relay-connection';

const policyRecord = z.object({ accepted_at: z.number() });
/** Cloud: the person signed in could not be confirmed (offline); the next sync asks again. */
export const IDENTITY_UNAVAILABLE = 'identity_unavailable';

export class BrowserSession {
  private readonly s: SessionContext;
  private readonly executor: Executor;
  private readonly qgp: QgpVerifier;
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
    const screenshots = () => s.router.advancedAvailable && s.cdp.prefs.enabled;
    const qgp = (this.qgp = new QgpVerifier({
      api: s.api,
      guard: s.guard,
      tabs: s.tabs,
      grant: (grantId) => s.grants.live.get(grantId),
      control: () => s.control.state,
      screenshots,
      onTabsChanged: () => s.persistTabs(),
      now: s.now,
      sleep: (ms, signal) =>
        new Promise<void>((resolve, reject) => {
          const done = () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          };
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', done);
            resolve();
          }, ms);
          if (signal.aborted) done();
          else signal.addEventListener('abort', done, { once: true });
        }),
    }));
    const executor = (this.executor = new Executor({
      api: s.api,
      tabs: s.tabs,
      guard: s.guard,
      approvals: s.approvals,
      fence: { hold: (tabId, origins) => s.fence.hold(tabId, origins), settle: () => void s.fence.sync().catch(() => undefined) },
      grant: (grantId) => s.grants.live.get(grantId),
      control: () => s.control.state,
      screenshots,
      qgp,
      relayContract: () => s.relay.relayContract,
      webmcp: () => s.relay.webmcpContract,
      visual: () => s.relay.visualContract,
      captures: s.captures,
      recipes: () => s.relay.recipeContract,
      // Both must hold when the command runs: the Gateway agreed at attach, and the person still has them on.
      observation: () => s.relay.observationContract && s.adaptive,
      batch: () => s.relay.batchContract && s.adaptive,
      engineFor: (tabId, generation) => s.router.engineFor(tabId, generation),
      indicator: s.panel.indicator,
      onActivity: (activity, running) => s.panel.onActivity(activity, running),
      onTabsChanged: () => s.persistTabs(),
      now: s.now,
    }));
    s.runner = new CommandRunner({
      ack: (params) => s.relay.transport?.request('browser.command.ack', params) ?? Promise.reject(new RelayError('device_offline', 'offline')),
      result: (params) => s.relay.transport?.request('browser.command.result', params) ?? Promise.reject(new RelayError('device_offline', 'offline')),
      execute: (command, signal, context) => executor.execute(command, signal, context) as Promise<Record<string, unknown>>,
      deviceId: () => s.device?.device_id ?? null,
      onFinished: (command, outcome, report) => s.panel.onFinished(command, outcome, report),
      relayContract: () => s.relay.relayContract,
      // Both must hold when the command arrives: the Gateway agreed at attach, and the person still has checks on.
      qgp: () => (s.relay.qgpContract && s.qgp.activation === 'on' ? s.qgp : null),
      extensions: () => ({ observation: s.relay.observationContract && s.adaptive, batch: s.relay.batchContract && s.adaptive }),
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
    s.indicator = { mode: settings.prefs.browserIndicator, cursor: settings.prefs.browserAgentCursor, highlightMs: settings.prefs.browserHighlightMs, theme: settings.prefs.theme };
    const profile = activeProfile(settings);
    s.kind = profile?.kind ?? null;
    const workspace = profile?.kind === 'cloud' ? (settings.selections[profile.id]?.workspaceId ?? null) : null;
    // Action checks: the connection's choice, then the selected workspace's. Off unless one of them says otherwise.
    const selection = profile ? settings.selections[profile.id] : undefined;
    const selected = selection?.workspaceId;
    s.qgpLevels = { connection: selection?.qgp, workspace: selected === undefined ? undefined : selection?.workspaces[selected]?.qgp };
    s.qgpWorkspace = selected !== undefined;
    s.adaptive = settings.prefs.adaptiveBrowser;
    s.qgp = profile ? resolveQgpPolicy(s.qgpLevels, s.router.advancedAvailable && s.cdp.prefs.enabled) : QGP_OFF;
    let user: string | null = null;
    let unidentified = false;
    if (!settings.prefs.connectedBrowser || !profile) s.mode = 'off';
    else if (profile.kind === 'cloud') {
      if ((await readCredential(profile.id))?.kind !== 'oauth') s.mode = 'signed_out';
      else {
        user = await this.cloudUser(profile.id);
        // Without a confirmed person nothing stored may be used and no ticket is asked for.
        unidentified = user === null;
        if (user !== null) await this.adoptUnscopedRecords(profile.id, user, workspace);
        s.mode = user === null || (await this.policyAccepted(profile.id, user)) ? 'ready' : 'policy';
      }
    } else s.mode = (await readCredential(profile.id))?.kind === 'api_key' ? 'ready' : 'signed_out';

    const transport = s.relay.transport;
    if (s.mode !== 'ready' || !profile || unidentified) {
      await this.stop();
      s.relay.error = unidentified ? IDENTITY_UNAVAILABLE : undefined;
    } else if (s.profileId !== profile.id || s.origin !== profile.origin || s.workspaceId !== workspace || s.userId !== user) {
      await this.stop();
      await this.start(profile, workspace, user);
    } else if (transport && transport.currentState === 'stopped' && !s.relay.refused) {
      transport.start();
    } else if (transport?.isReady && s.device) {
      void s.grants.refresh();
    }
    // The setting changed under a live connection: attach again, so what was negotiated matches it.
    s.relay.offerChanged();
    s.panel.broadcast();
  }

  private async start(profile: Profile, workspace: string | null, user: string | null): Promise<void> {
    const s = this.s;
    const epoch = ++s.epoch;
    const scope = user === null ? profile.id : cloudScope(profile.id, user, workspace);
    s.profileId = profile.id;
    s.origin = profile.origin;
    s.workspaceId = workspace;
    s.userId = user;
    s.scope = scope;
    s.relay.refused = false;
    s.relay.error = undefined;
    const [local, session, storedControl] = await Promise.all([
      browser.storage.local.get([deviceKey(scope), grantsKey(scope)]),
      browser.storage.session.get([tabsKey(scope), debuggerKey(scope)]),
      browser.storage.local.get(controlKey(scope)).then(
        (items) => ({ read: true as const, value: items[controlKey(scope)] }),
        () => ({ read: false as const, value: undefined }),
      ),
    ]);
    if (epoch !== s.epoch) return;
    s.device = deviceRecord.safeParse(local[deviceKey(scope)]).data ?? null;
    s.grants.own = ownGrantsRecord.safeParse(local[grantsKey(scope)]).data ?? [];
    s.control.restore(storedControl);
    s.tabs.restore(session[tabsKey(scope)]);
    // Shares do not survive a worker restart. Attach returns the authoritative active grants, so
    // every returned shared grant without a live local match is revoked before commands are admitted.
    for (const tab of s.tabs.all()) {
      if (!tab.shared) continue;
      s.tabs.releaseGrant(tab.grantId);
      s.grants.own = s.grants.own.filter((id) => id !== tab.grantId);
    }
    s.cdp.restore(session[debuggerKey(scope)]);
    // A worker that restarted may have left the debugger attached to an agent's tab: let it go.
    for (const tab of s.tabs.all()) void s.router.forceDetach(tab.tabId).catch(() => undefined);
    // Also drops fence rules a worker that restarted left on tabs no longer held here.
    s.tabsChanged();
    s.relay.open(profile, epoch);
  }

  /** The person signed in to a Cloud profile, or null while that cannot be confirmed. */
  private async cloudUser(profileId: string): Promise<string | null> {
    try {
      return (await (this.s.deps.identity ?? subjectFor)(profileId)) || null;
    } catch {
      return null;
    }
  }

  private async policyAccepted(profileId: string, user: string): Promise<boolean> {
    const key = policyKey(cloudPersonScope(profileId, user));
    const items = await browser.storage.local.get(key).catch(() => ({}) as Record<string, unknown>);
    return policyRecord.safeParse(items[key]).success;
  }

  /**
   * Earlier versions kept a Cloud profile's records under the profile id alone. They are moved, once,
   * to the person signed in and the workspace selected now (those earlier versions already dropped
   * the device when another workspace refused it), and never read from the old place again.
   */
  private async adoptUnscopedRecords(profileId: string, user: string, workspace: string | null): Promise<void> {
    const person = cloudPersonScope(profileId, user);
    const scope = cloudScope(profileId, user, workspace);
    const moves: [from: string, to: string][] = [
      [policyKey(profileId), policyKey(person)],
      [deviceKey(profileId), deviceKey(scope)],
      [grantsKey(profileId), grantsKey(scope)],
      [controlKey(profileId), controlKey(scope)],
    ];
    try {
      const stored = await browser.storage.local.get(moves.flat());
      const found = moves.filter(([from]) => stored[from] !== undefined);
      if (!found.length) return;
      const adopted = Object.fromEntries(found.filter(([, to]) => stored[to] === undefined).map(([from, to]) => [to, stored[from]]));
      await browser.storage.local.set(adopted);
      await browser.storage.local.remove(found.map(([from]) => from));
      await browser.storage.session.remove([tabsKey(profileId), debuggerKey(profileId)]);
    } catch {
      // Left in place: the next sync tries again, and nothing reads the old keys meanwhile.
    }
  }

  /** Fences the old profile locally, then makes a bounded attempt to revoke its shared tabs. */
  private async stop(): Promise<void> {
    const s = this.s;
    const scope = s.scope;
    if (!s.profileId || !scope) return;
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
    s.captures.clear();
    s.tabsChanged();
    s.panel.broadcast();
    if (shared.length && live && liveReady) {
      await withTimeout(Promise.allSettled(shared.map((grantId) => live.request('browser.grant.revoke', { grant_id: grantId }))), SHARE_REVOKE_WAIT_MS);
    }
    s.profileId = s.origin = s.workspaceId = s.userId = s.scope = null;
    live?.stop();
    s.device = null;
    s.panel.reset();
    this.qgp.reset();
    s.cdp.reset();
    s.grants.clearExpiryTimer();
    s.ticket.reset();
    s.relay.connection = 'offline';
    s.relay.error = undefined;
    // The person's Pause/Stop stays in storage.local for when this scope comes back.
    s.control.reset();
    await browser.storage.session.remove([tabsKey(scope)]).catch(() => undefined);
  }

  // ---------- Browser events ----------

  onTabRemoved(tabId: number): void {
    const s = this.s;
    s.cdp.forgetTab(tabId);
    this.qgp.forgetTab(tabId);
    const tab = s.tabs.markClosed(tabId);
    if (!tab) return;
    s.runner.cancelWhere((command) => tabOf(command.params) === tab.handle, 'tab_closed');
    s.panel.forgetTab(tab.handle);
    void s.router.forget(tabId);
    s.captures.drop(tabId);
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
   * The person pressed Stop on the in-page indicator of a controlled tab: a shared tab stops being
   * shared; in a tab the agent opened, browser control stops on this device as with the panel's Stop.
   */
  onPageStop(tabId: number): void {
    const tab = this.s.tabs.byTabId(tabId);
    if (!tab) return;
    if (tab.shared) void this.s.shares.end(tab.grantId);
    else void this.s.control.set('stopped');
  }

  /**
   * The person pressed Pause on the in-page indicator of a controlled tab: the same Pause as the
   * side panel's, for this device. It never resumes anything (Resume is in the side panel only).
   */
  onPagePause(tabId: number): void {
    // Only a running agent is paused: a pause that is already there keeps its reason.
    if (!this.s.tabs.byTabId(tabId) || this.s.control.state !== 'active') return;
    void this.s.control.set('paused');
  }

  /**
   * Whether an agent controls the tab right now, asked by an in-page indicator that may have
   * outlived that (a worker restart, a share that ended while the worker slept). Answers once the
   * session knows its own state.
   */
  async controls(tabId: number): Promise<boolean> {
    await this.syncing;
    const tab = this.s.tabs.byTabId(tabId);
    const grant = tab ? this.s.grants.live.get(tab.grantId) : undefined;
    return this.s.control.state !== 'stopped' && grant !== undefined && !grantExpired(grant, this.s.now());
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
          // The acceptance is this person's: the next person on the profile is asked again.
          const user = await this.cloudUser(profileId);
          if (!user) return { ok: false, code: IDENTITY_UNAVAILABLE };
          await browser.storage.local.set({ [policyKey(cloudPersonScope(profileId, user))]: { accepted_at: s.now() } });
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
        case 'browser.tab.focus': {
          // Only a tab an agent controls right now; the panel cannot use this to reach any other tab.
          const tab = s.tabs.byTabId(request.tabId);
          if (!tab) return { ok: false, code: 'not_found' };
          await (s.deps.focusTab ?? focusChromeTab)(tab.tabId);
          return { ok: true };
        }
        case 'browser.handoff.done':
          if (!s.panel.finishHandoff(request.id)) return { ok: false, code: 'not_found' };
          // Doing the step in the agent's tab paused control (takeover); "done" hands it back.
          if (s.control.state === 'paused' && s.control.pauseReason === 'takeover') await s.control.set('active');
          return { ok: true };
        case 'browser.advanced':
          if (!s.router.advancedAvailable) return { ok: false, code: 'unsupported_capability' };
          await s.cdp.set({ enabled: request.enabled, fallback: request.fallback });
          return { ok: true };
        case 'browser.qgp': {
          const settings = await loadSettings();
          const profile = activeProfile(settings);
          const workspace = profile ? settings.selections[profile.id]?.workspaceId : undefined;
          if (!profile || (request.level === 'workspace' && workspace === undefined)) return { ok: false, code: 'invalid_request' };
          const patch = { ...(request.mode !== undefined ? { mode: request.mode } : {}), ...(request.visual !== undefined ? { visual: request.visual } : {}) };
          await updateSettings((current) => withQgpPref(current, profile.id, request.level === 'workspace' ? workspace : undefined, patch));
          await this.sync();
          return { ok: true };
        }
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
          if (s.device && s.scope && device.device_id === s.device.device_id) {
            s.device = { device_id: s.device.device_id, name: device.name || request.name.trim() };
            await browser.storage.local.set({ [deviceKey(s.scope)]: s.device });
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
        case 'browser.grant.extend':
          return await s.grants.extend(transport, request.grantId);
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
