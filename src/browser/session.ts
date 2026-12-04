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
 * Shared tabs: the person can share the tab they have open with one agent (a shared-tab grant: that
   * tab, its one origin, at most an hour). The share ends here immediately when the tab closes,
   * leaves that origin, the grant expires, or the person presses Stop; attach reconciles any
   * uncertain Gateway revoke from its authoritative active-grant set before admitting commands.
 *
 * Kept in storage: the server-generated device id and name per profile, the ids of grants the
   * person created here, the person's last Pause/Stop/Resume and, for Cloud, when the person accepted
   * the browser-use policy (`storage.local`, not secrets), and,
 * for a worker restart, the owned-tab handles and the debugger opt-in (`storage.session`). Never
 * kept: page content, snapshots, screenshots, typed text, the API key, the Cloud relay ticket.
 *
 * In the Advanced build the session also owns the debugger opt-in: it answers the CDP adapter's
 * policy check before every debugger command and detaches on Pause, Stop, revoke, expiry,
 * disconnect and opt-in off. Enroll announces what the build can do; each attach announces what
 * is usable now (`advanced` only while the opt-in is on).
 *
 * Grants are not taken on the Gateway's word: one is used only if this browser created it, it
 * names this device, and every origin in it is an exact origin.
 */
import { browser } from 'wxt/browser';
import { z } from 'zod';
import { isApiError } from '@/api/errors';
import type { RelayTicket } from '@/api/schemas';
import { readCredential } from '@/auth/credential-store';
import { apiKeyFor } from '@/background/token-manager';
import type { BackgroundResponse, BrowserRequest } from '@/protocol/messages';
import { ADVANCED_BUILD, deviceCapabilities } from '@/shared/build-profile';
import { checkOrigin } from '@/shared/origin';
import { activeProfile, loadSettings, type LocalePref, type Profile } from '@/shared/settings';
import { createCdpAdapter, type CdpAdapterOptions } from './adapters/cdp';
import type { DriverErrorCode } from './adapters/page-driver';
import { ApprovalBroker } from './approvals';
import { chromeBrowserApi, type BrowserApi } from './chrome-api';
import { cloudRelayApi, type CloudRelayApi } from './cloud-relay';
import { CommandRunner } from './command-runner';
import { deviceNameFor, platformOs } from './device-name';
import { EngineRouter, type AdvancedEngine, type DebuggerPrefs } from './engine-router';
import { Executor, type Activity } from './executor';
import type { CheckPhase } from './adapters/cdp/cdp-client';
import { grantExpired, isRestrictedUrl, LocalGuard, urlOrigin, type ControlState } from './policy';
import { commandCancelSchema, deviceRevokedSchema, grantRevokedSchema, isExactOrigin, isValidDeviceName, RELAY_EVENTS, SHARED_TAB_TTL_MAX, type EventFrame, type Grant } from './protocol';
import { BROWSER_PORT, type PanelState } from './panel-state';
import { prefersVietnamese, TabMarker, type ActionApi } from './tab-marker';
import { chromePresenceApi, type PresenceApi, type PresenceTab, TabPresence } from './tab-presence';
import { TabRegistry } from './tabs';
import { RelayError, RelayTransport, relayUrl, type SocketFactory, type TransportState } from './transport';

export const BROWSER_ALARM = 'browser-relay';
export const deviceKey = (profileId: string) => `browserDevice:${profileId}`;
export const controlKey = (profileId: string) => `browserControl:${profileId}`;
export const tabsKey = (profileId: string) => `browserTabs:${profileId}`;
/** Ids of the grants the person created in this browser (not secret). Grants are honoured only from this list. */
export const grantsKey = (profileId: string) => `browserGrants:${profileId}`;
/** The person's debugger choice (Advanced build). `storage.session`: it ends with the browser session. */
export const debuggerKey = (profileId: string) => `browserDebugger:${profileId}`;
/** Cloud: when the person accepted the browser-use policy on this profile (not secret). */
export const policyKey = (profileId: string) => `browserPolicy:${profileId}`;
/** Cloud: fetch a fresh relay ticket this long before the current one expires. */
export const TICKET_RENEW_MARGIN_MS = 60_000;
/** Cloud: a running command may delay the ticket renewal until this long before expiry. */
const TICKET_LAST_CALL_MS = 10_000;
const TICKET_BUSY_RETRY_MS = 5_000;
/** Never renew sooner than this after a ticket arrived (clock skew, very short tickets), nor retry a failed renewal sooner. */
export const TICKET_MIN_RENEW_MS = 30_000;
/** How long a sign-out or profile switch waits for the Gateway to confirm shared tabs were revoked. */
const SHARE_REVOKE_WAIT_MS = 2_000;
/** Transport stop codes that a retry cannot fix: wait for a new credential. */
const REFUSED_CODES = new Set(['permission_denied', 'unauthenticated', 'browser_forbidden', 'admin_required', 'browser_scope_required']);
const OWN_GRANTS_MAX = 200;
const TIMELINE_MAX = 20;
/** Longest single wait of the grant-expiry timer; it re-arms after. */
const EXPIRY_TIMER_MAX_MS = 60 * 60_000;
/** The Gateway's answer (lowercased) while the workspace has connected browsing turned off. */
export const FEATURE_DISABLED = 'failed_precondition';
const LEGACY_ATTACH_REJECTION = 'params must be an object with only the documented fields: json: unknown field "shared_tab_contract"';
const LEGACY_WEBMCP_ATTACH_REJECTION = 'params must be an object with only the documented fields: json: unknown field "webmcp_contract"';

const deviceRecord = z.object({ device_id: z.uuid(), name: z.string() });
const ownGrantsRecord = z.array(z.string().min(1)).max(OWN_GRANTS_MAX);
/** The person's last Pause/Stop/Resume for the device (not secret). */
const controlRecord = z.object({ device_id: z.uuid().nullable(), state: z.enum(['active', 'paused', 'stopped']) }).strict();
const debuggerRecord = z.object({ enabled: z.boolean(), fallback: z.boolean() }).strict();
const policyRecord = z.object({ accepted_at: z.number() });
const agentId = z.uuid();

export interface SessionDeps {
  api?: BrowserApi;
  /** Builds the Advanced adapter. Defaults to the debugger adapter in the Advanced build, none otherwise. */
  cdp?: ((options: CdpAdapterOptions) => AdvancedEngine) | null;
  /** The toolbar action, for the badge on agent-controlled tabs; null leaves tabs unmarked. */
  action?: ActionApi | null;
  /** Tab group and in-page frame for agent-controlled tabs; null shows neither. */
  presence?: PresenceApi | null;
  createSocket?: SocketFactory;
  token?(profileId: string): Promise<string>;
  /** Dewee Cloud BFF calls (relay ticket, workspace switch). */
  cloud?: CloudRelayApi;
  random?(): number;
  now?(): number;
}

/** `chrome.action`, when the worker has it (not in unit tests). */
function chromeAction(): ActionApi | null {
  if (typeof chrome === 'undefined' || !chrome.action?.setBadgeText) return null;
  return {
    // `null` resets a tab to the global badge; the typings only list strings.
    setBadgeText: (details) => chrome.action.setBadgeText(details as chrome.action.BadgeTextDetails),
    setBadgeBackgroundColor: (details) => chrome.action.setBadgeBackgroundColor(details),
    setTitle: (details) => chrome.action.setTitle(details),
  };
}

export interface PanelPort {
  name: string;
  postMessage(message: unknown): void;
  onDisconnect: { addListener(callback: () => void): void };
}

function connectionOf(state: TransportState): PanelState['connection'] {
  if (state === 'connected') return 'connected';
  if (state === 'connecting') return 'connecting';
  if (state === 'reconnecting') return 'reconnecting';
  return 'offline';
}

function errorCode(error: unknown): string {
  if (error instanceof RelayError) return error.code.toLowerCase();
  if (error instanceof z.ZodError) return 'invalid_request';
  if (isApiError(error)) return error.code;
  return 'internal_error';
}

function revokeIsSettled(error: unknown): boolean {
  return error instanceof RelayError && error.code.toLowerCase() === 'not_found';
}

/** Same members, ignoring order (the lists hold no repeats). */
const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((item) => b.includes(item));

const tabOf = (params: object): string | undefined => ('tab' in params && typeof params.tab === 'string' ? params.tab : undefined);

/** A failed ticket request as a transport error: fatal when only a new credential or an admin can fix it. */
function ticketError(error: unknown): RelayError {
  if (isApiError(error)) {
    if (['browser_disabled', 'admin_required', 'browser_scope_required', 'workspace_required'].includes(error.code)) return new RelayError(error.code, error.message, true);
    if (error.status === 401) return new RelayError('unauthenticated', error.message, true);
    // The ticket also needs permission to chat in the workspace.
    if (error.status === 403) return new RelayError('browser_forbidden', error.message, true);
    // 503 `runtime_unavailable` (no public relay URL yet), network errors: retried with backoff.
    return new RelayError(error.code, error.message);
  }
  return new RelayError('internal', 'The relay ticket could not be fetched');
}

function hostOf(origin: string | undefined): string {
  try {
    return origin ? new URL(origin).host : '';
  } catch {
    return '';
  }
}

function withTimeout(task: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void task.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export class BrowserSession {
  private profileId: string | null = null;
  private origin: string | null = null;
  private kind: Profile['kind'] | null = null;
  /** Cloud: the workspace the side panel chats in; the relay ticket is minted for it. */
  private workspaceId: string | null = null;
  /** Cloud: the relay ticket fetched for the next `connect`, cleared as soon as the key is sent. Memory only. */
  private ticket: { key: string; wsUrl: string } | null = null;
  private ticketExpiresAt: number | null = null;
  /** Local time at which to renew, measured from when the ticket arrived. */
  private ticketRenewAt: number | null = null;
  private renewTimer: ReturnType<typeof setTimeout> | null = null;
  private epoch = 0;
  private transport: RelayTransport | null = null;
  private mode: PanelState['mode'] = 'off';
  private connection: PanelState['connection'] = 'offline';
  private error: string | undefined;
  /** The Gateway refused the key; retried only after the credential changes. */
  private refused = false;
  private device: z.infer<typeof deviceRecord> | null = null;
  private readonly grants = new Map<string, Grant>();
  /** Grant ids created from this browser for the current profile. */
  private ownGrants: string[] = [];
  private control: ControlState = 'active';
  /** True when `control` is the person's own stored choice, which is re-sent after attach. */
  private controlChosen = false;
  /** The transport whose socket finished `browser.device.attach` (or has no device to attach). */
  private attachedTransport: RelayTransport | null = null;
  /** False from the start of attach until every active remote shared grant is reconciled. */
  private commandAdmission = false;
  /** Fences overlapping initial/capability attaches; only the newest attempt may install or admit. */
  private attachGeneration = 0;
  private debuggerChanges: Promise<void> = Promise.resolve();
  private readonly tabs = new TabRegistry();
  private readonly activities = new Map<string, Activity>();
  /** Activities that just ended, kept until the runner reports their outcome (timeline). */
  private readonly ended = new Map<string, Activity>();
  /** Per owned tab: the agent and site of its last command, for the panel's tab list. */
  private readonly tabMeta = new Map<string, { agentName: string; domain: string }>();
  private timeline: PanelState['timeline'] = [];
  private pauseReason: PanelState['pauseReason'];
  /** Advanced build: off by default, for this browser session only. */
  private debuggerPrefs: DebuggerPrefs = { enabled: false, fallback: true };
  private debuggerDesired: DebuggerPrefs = { enabled: false, fallback: true };
  /** Per tab: the origin whose Chrome site permission the last debugger attach confirmed. */
  private readonly cdpPermitted = new Map<number, string>();
  private locale: LocalePref = 'auto';
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly ports = new Set<PanelPort>();
  private readonly approvals = new ApprovalBroker(() => this.broadcast());
  private readonly router: EngineRouter;
  private readonly api: BrowserApi;
  private readonly guard: LocalGuard;
  private readonly marker: TabMarker | null;
  private readonly presence: TabPresence | null;
  private readonly runner: CommandRunner;
  private readonly now: () => number;
  private syncing: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: SessionDeps = {}) {
    this.now = deps.now ?? Date.now;
    // The constant keeps the debugger adapter out of Standard bundles.
    const factory = deps.cdp === undefined ? (ADVANCED_BUILD ? createCdpAdapter : null) : deps.cdp;
    const cdp = factory?.({
      check: (tabId, phase) => this.cdpCheck(tabId, phase),
      onDetached: (tabId, reason) => this.onDebuggerDetached(tabId, reason),
      onChange: () => this.broadcast(),
    });
    this.router = new EngineRouter(deps.api ?? chromeBrowserApi, () => this.debuggerPrefs, cdp);
    this.api = this.router;
    const action = deps.action === undefined ? chromeAction() : deps.action;
    this.marker = action ? new TabMarker(action, 'Open Dewee', () => prefersVietnamese(this.locale)) : null;
    const presence = deps.presence === undefined ? chromePresenceApi() : deps.presence;
    this.presence = presence ? new TabPresence(presence, () => prefersVietnamese(this.locale)) : null;
    this.guard = new LocalGuard(this.tabs, {
      hasHostPermission: (origin) => this.api.hasHostPermission(origin),
      tabUrl: async (tabId) => {
        const info = await this.api.getTab(tabId);
        return info === null ? null : info.url;
      },
      now: this.now,
    });
    const executor = new Executor({
      api: this.api,
      tabs: this.tabs,
      guard: this.guard,
      approvals: this.approvals,
      grant: (grantId) => this.grants.get(grantId),
      control: () => this.control,
      screenshots: () => this.router.advancedAvailable && this.debuggerPrefs.enabled,
      onActivity: (activity, running) => {
        if (running) {
          this.activities.set(activity.commandId, { ...activity });
          if (activity.tab) this.tabMeta.set(activity.tab, { agentName: activity.agentName, domain: activity.domain });
        } else {
          this.activities.delete(activity.commandId);
          this.ended.set(activity.commandId, { ...activity });
          if (this.ended.size > 50) this.ended.delete(this.ended.keys().next().value as string);
        }
        this.broadcast();
      },
      onTabsChanged: () => this.persistTabs(),
      now: this.now,
    });
    this.runner = new CommandRunner({
      ack: (params) => this.transport?.request('browser.command.ack', params) ?? Promise.reject(new RelayError('device_offline', 'offline')),
      result: (params) => this.transport?.request('browser.command.result', params) ?? Promise.reject(new RelayError('device_offline', 'offline')),
      execute: (command, signal, context) => executor.execute(command, signal, context) as Promise<Record<string, unknown>>,
      deviceId: () => this.device?.device_id ?? null,
      onFinished: (command, outcome) => {
        const activity = this.ended.get(command.command_id);
        this.ended.delete(command.command_id);
        this.timeline = [
          {
            id: command.command_id,
            at: this.now(),
            agentName: activity?.agentName ?? command.agent_name ?? '',
            action: command.action,
            domain: activity?.domain ?? '',
            ok: outcome.ok,
            ...(outcome.ok ? {} : { code: outcome.code }),
          },
          ...this.timeline,
        ].slice(0, TIMELINE_MAX);
        this.broadcast();
      },
      now: this.now,
    });
  }

  /** Brings the connection in line with the preference, the active profile and its credential. One run at a time. */
  sync(options: { credentialChanged?: boolean } = {}): Promise<void> {
    const run = this.syncing.then(() => this.syncNow(options.credentialChanged ?? false));
    this.syncing = run.catch(() => undefined);
    return run;
  }

  private async syncNow(credentialChanged: boolean): Promise<void> {
    if (credentialChanged) this.refused = false;
    const settings = await loadSettings();
    this.locale = settings.prefs.locale;
    const profile = activeProfile(settings);
    this.kind = profile?.kind ?? null;
    const workspace = profile?.kind === 'cloud' ? (settings.selections[profile.id]?.workspaceId ?? null) : null;
    if (!settings.prefs.connectedBrowser || !profile) this.mode = 'off';
    else if (profile.kind === 'cloud') {
      if ((await readCredential(profile.id))?.kind !== 'oauth') this.mode = 'signed_out';
      else this.mode = (await this.policyAccepted(profile.id)) ? 'ready' : 'policy';
    } else this.mode = (await readCredential(profile.id))?.kind === 'api_key' ? 'ready' : 'signed_out';

    if (this.mode !== 'ready' || !profile) {
      await this.stop();
    } else if (this.profileId !== profile.id || this.origin !== profile.origin || this.workspaceId !== workspace) {
      await this.stop();
      await this.start(profile, workspace);
    } else if (this.transport && this.transport.currentState === 'stopped' && !this.refused) {
      this.transport.start();
    } else if (this.transport?.isReady && this.device) {
      void this.refreshGrants();
    }
    this.broadcast();
  }

  private async start(profile: Profile, workspace: string | null): Promise<void> {
    const epoch = ++this.epoch;
    this.profileId = profile.id;
    this.origin = profile.origin;
    this.workspaceId = workspace;
    this.refused = false;
    const [local, session, storedControl] = await Promise.all([
      browser.storage.local.get([deviceKey(profile.id), grantsKey(profile.id)]),
      browser.storage.session.get([tabsKey(profile.id), debuggerKey(profile.id)]),
      browser.storage.local.get(controlKey(profile.id)).then(
        (items) => ({ read: true as const, value: items[controlKey(profile.id)] }),
        () => ({ read: false as const, value: undefined }),
      ),
    ]);
    if (epoch !== this.epoch) return;
    this.device = deviceRecord.safeParse(local[deviceKey(profile.id)]).data ?? null;
    this.ownGrants = ownGrantsRecord.safeParse(local[grantsKey(profile.id)]).data ?? [];
    this.restoreControl(storedControl);
    this.tabs.restore(session[tabsKey(profile.id)]);
    // Shares do not survive a worker restart. Attach returns the authoritative active grants, so
    // every returned shared grant without a live local match is revoked before commands are admitted.
    for (const tab of this.tabs.all()) {
      if (!tab.shared) continue;
      this.tabs.releaseGrant(tab.grantId);
      this.ownGrants = this.ownGrants.filter((id) => id !== tab.grantId);
    }
    const storedDebugger = debuggerRecord.safeParse(session[debuggerKey(profile.id)]).data;
    this.debuggerPrefs = this.router.advancedAvailable && storedDebugger ? storedDebugger : { enabled: false, fallback: true };
    this.debuggerDesired = this.debuggerPrefs;
    // A worker that restarted may have left the debugger attached to an agent's tab: let it go.
    for (const tab of this.tabs.all()) void this.router.forceDetach(tab.tabId).catch(() => undefined);
    this.markTabs();
    const profileId = profile.id;
    const cloud = profile.kind === 'cloud';
    const transport: RelayTransport = new RelayTransport({
      url: cloud ? () => this.ticket?.wsUrl ?? '' : relayUrl(profile.origin),
      token: cloud ? async () => this.takeTicketKey() : () => (this.deps.token ?? apiKeyFor)(profileId),
      prepare: cloud ? () => this.fetchTicket(profileId, epoch) : undefined,
      version: browser.runtime.getManifest().version,
      onReady: () => this.attach(transport, epoch),
      heartbeat: () => {
        const device = this.device;
        return device ? transport.request('browser.device.heartbeat', { device_id: device.device_id }).then(() => undefined) : undefined;
      },
      onEvent: (frame) => {
        if (this.transport === transport) this.onEvent(frame);
      },
      onState: (state, detail) => {
        if (this.transport !== transport) return;
        this.connection = connectionOf(state);
        if (detail?.code) {
          this.error = detail.code;
          // `browser_disabled` is not a refusal: the next sync (alarm, or an admin turning it on) tries again.
          this.refused = REFUSED_CODES.has(detail.code);
        } else if (state === 'connected') {
          this.error = undefined;
          this.scheduleRenew(transport);
        }
        // A dropped link stops the commands it carried: their results could not be reported anyway.
        if (state !== 'connected') {
          if (this.attachedTransport === transport) this.attachedTransport = null;
          this.commandAdmission = false;
          this.runner.cancelAll();
          this.approvals.denyAll();
          void this.router.detachAll();
        }
        this.broadcast();
      },
      createSocket: this.deps.createSocket,
      random: this.deps.random,
    });
    this.transport = transport;
    transport.start();
  }

  private async policyAccepted(profileId: string): Promise<boolean> {
    const items = await browser.storage.local.get(policyKey(profileId)).catch(() => ({}) as Record<string, unknown>);
    return policyRecord.safeParse(items[policyKey(profileId)]).success;
  }

  /** Cloud: a fresh relay ticket before every socket. Kept in memory only, for the `connect` frame. */
  private async fetchTicket(profileId: string, epoch: number): Promise<void> {
    // A renewal already fetched the next ticket.
    if (this.ticket) return;
    let ticket: RelayTicket;
    try {
      ticket = await (this.deps.cloud ?? cloudRelayApi).ticket(profileId);
    } catch (error) {
      throw ticketError(error);
    }
    if (epoch !== this.epoch) throw new RelayError('cancelled', 'The profile changed');
    this.storeTicket(ticket);
  }

  /**
   * Keeps a ticket for the next `connect`. The renewal time is measured from receipt on the local
   * clock: the remaining lifetime as the server states it, minus the margin, but never less than half
   * of it or `TICKET_MIN_RENEW_MS`, so clock skew or a very short ticket cannot cause a reconnect loop.
   */
  private storeTicket(ticket: RelayTicket): void {
    const now = this.now();
    const expiresAt = Date.parse(ticket.expires_at);
    const lifetime = Math.max(0, expiresAt - now);
    this.ticket = { key: ticket.key, wsUrl: ticket.ws_url };
    this.ticketExpiresAt = expiresAt;
    this.ticketRenewAt = now + Math.max(TICKET_MIN_RENEW_MS, lifetime / 2, lifetime - TICKET_RENEW_MARGIN_MS);
  }

  /** The ticket key, once: it is forgotten as soon as it goes into the `connect` frame. */
  private takeTicketKey(): string {
    const key = this.ticket?.key;
    this.ticket = null;
    if (!key) throw new RelayError('internal', 'No relay ticket');
    return key;
  }

  /** Cloud: reconnect with a fresh ticket shortly before the current one expires. */
  private scheduleRenew(transport: RelayTransport): void {
    this.clearRenewTimer();
    if (this.kind !== 'cloud' || this.ticketRenewAt === null) return;
    const delay = Math.max(TICKET_MIN_RENEW_MS, this.ticketRenewAt - this.now());
    this.renewTimer = setTimeout(() => void this.renewTicket(transport), delay);
  }

  /**
   * Fetches the next ticket first and reconnects only with one that expires later than the current
   * key; a failed or stale answer keeps the current socket and tries again after `TICKET_MIN_RENEW_MS`.
   */
  private async renewTicket(transport: RelayTransport): Promise<void> {
    this.renewTimer = null;
    const profileId = this.profileId;
    if (this.transport !== transport || !profileId) return;
    const retry = (ms: number) => {
      if (this.transport === transport) this.renewTimer = setTimeout(() => void this.renewTicket(transport), ms);
    };
    // A reconnect cancels running commands: let one finish first while the key still has time left.
    if (this.runner.size > 0 && this.ticketExpiresAt !== null && this.now() < this.ticketExpiresAt - TICKET_LAST_CALL_MS) {
      retry(TICKET_BUSY_RETRY_MS);
      return;
    }
    const previous = this.ticketExpiresAt;
    let ticket: RelayTicket;
    try {
      ticket = await (this.deps.cloud ?? cloudRelayApi).ticket(profileId);
    } catch {
      retry(TICKET_MIN_RENEW_MS);
      return;
    }
    if (this.transport !== transport) return;
    if (previous !== null && !(Date.parse(ticket.expires_at) > previous)) {
      retry(TICKET_MIN_RENEW_MS);
      return;
    }
    this.storeTicket(ticket);
    transport.renew();
  }

  private clearRenewTimer(): void {
    if (this.renewTimer !== null) clearTimeout(this.renewTimer);
    this.renewTimer = null;
  }

  /** Fences the old profile locally, then makes a bounded attempt to revoke its shared tabs. */
  private async stop(): Promise<void> {
    const profileId = this.profileId;
    if (!profileId) return;
    const shared = this.sharedGrantIds();
    const live = this.transport;
    const liveReady = live?.isReady ?? false;
    // The old context loses all local authority before any network wait.
    this.epoch += 1;
    this.attachGeneration += 1;
    this.commandAdmission = false;
    this.attachedTransport = null;
    this.transport = null;
    this.runner.cancelAll();
    this.approvals.denyAll();
    for (const grantId of shared) this.forgetGrantId(grantId);
    for (const tab of this.tabs.all()) void this.router.forget(tab.tabId);
    void this.router.detachAll();
    this.grants.clear();
    this.ownGrants = [];
    this.tabs.clear();
    this.markTabs();
    this.broadcast();
    if (shared.length && live && liveReady) {
      await withTimeout(Promise.allSettled(shared.map((grantId) => live.request('browser.grant.revoke', { grant_id: grantId }))), SHARE_REVOKE_WAIT_MS);
    }
    this.profileId = this.origin = this.workspaceId = null;
    live?.stop();
    this.device = null;
    this.activities.clear();
    this.ended.clear();
    this.tabMeta.clear();
    this.timeline = [];
    this.pauseReason = undefined;
    this.debuggerPrefs = { enabled: false, fallback: true };
    this.debuggerDesired = this.debuggerPrefs;
    this.cdpPermitted.clear();
    this.clearExpiryTimer();
    this.clearRenewTimer();
    this.ticket = null;
    this.ticketExpiresAt = null;
    this.ticketRenewAt = null;
    this.connection = 'offline';
    this.error = undefined;
    // The person's Pause/Stop stays in storage.local for when this profile comes back.
    this.control = 'active';
    this.controlChosen = false;
    await browser.storage.session.remove([tabsKey(profileId)]).catch(() => undefined);
  }

  /**
   * Pause/Stop survives a Chrome restart and a profile switch. Three cases:
   * - a record for this device: the person's last choice, used locally and re-sent after attach;
   * - no record (never chose, or a new device): `active` locally, nothing sent, the Gateway keeps its state;
   * - the record cannot be read or is damaged: `paused` locally and nothing sent, so a Pause is never
   *   lifted by accident; the person sees Paused and can Resume.
   */
  private restoreControl(stored: { read: boolean; value: unknown }): void {
    this.controlChosen = false;
    this.control = 'active';
    if (!stored.read) {
      this.control = 'paused';
      return;
    }
    if (stored.value === undefined) return;
    const parsed = controlRecord.safeParse(stored.value);
    if (!parsed.success) {
      this.control = 'paused';
      return;
    }
    if (parsed.data.device_id !== (this.device?.device_id ?? null)) return;
    this.control = parsed.data.state;
    this.controlChosen = true;
  }

  private async persistControl(): Promise<void> {
    const profileId = this.profileId;
    if (!profileId) return;
    await browser.storage.local.set({ [controlKey(profileId)]: { device_id: this.device?.device_id ?? null, state: this.control } }).catch(() => undefined);
  }

  private async attach(transport: RelayTransport, epoch: number, generation = ++this.attachGeneration): Promise<void> {
    this.commandAdmission = false;
    const device = this.device;
    if (!device) {
      this.setGrants([]);
      if (epoch === this.epoch && this.transport === transport && generation === this.attachGeneration) {
        this.attachedTransport = transport;
        this.commandAdmission = true;
      }
      return;
    }
    try {
      const attached = await this.requestDeviceAttach(transport, device.device_id);
      const reconciled = await this.reconcileAttachedGrants(transport, epoch, attached.grants);
      if (epoch !== this.epoch || this.transport !== transport || generation !== this.attachGeneration) return;
      this.setGrants(reconciled);
      this.attachedTransport = transport;
      this.commandAdmission = true;
      // Re-send the person's own Pause/Stop/Resume: the Gateway may hold an older state, or none
      // after its own restart. Without a stored choice nothing is sent, so `active` never
      // replaces a pause the extension does not know about.
      if (this.controlChosen) void transport.request('browser.control.state', { device_id: device.device_id, state: this.control }).catch(() => undefined);
    } catch (error) {
      // The device was revoked or belongs to someone else: forget it; the person can register again.
      if (error instanceof RelayError && error.code.toLowerCase() === 'not_found') {
        await this.forgetDevice();
        return;
      }
      // The workspace has connected browsing turned off: say so. The reconnect backoff keeps
      // retrying, so the device attaches by itself once an admin turns it on.
      if (error instanceof RelayError && error.code.toLowerCase() === FEATURE_DISABLED && epoch === this.epoch) {
        this.error = FEATURE_DISABLED;
        this.broadcast();
      }
      throw error;
    }
  }

  private async requestDeviceAttach(transport: RelayTransport, deviceId: string) {
    const params = { device_id: deviceId, capabilities: this.liveCapabilities() };
    try {
      return await transport.request('browser.device.attach', { ...params, shared_tab_contract: 1, webmcp_contract: 1 });
    } catch (error) {
      if (this.kind !== 'gateway' || !(error instanceof RelayError) || error.code.toLowerCase() !== 'invalid_request') throw error;
      if (error.message === LEGACY_WEBMCP_ATTACH_REJECTION) {
        try {
          return await transport.request('browser.device.attach', { ...params, shared_tab_contract: 1 });
        } catch (nested) {
          if (!(nested instanceof RelayError) || nested.code.toLowerCase() !== 'invalid_request' || nested.message !== LEGACY_ATTACH_REJECTION) throw nested;
          return transport.request('browser.device.attach', params);
        }
      }
      if (error.message === LEGACY_ATTACH_REJECTION) {
        return transport.request('browser.device.attach', params);
      }
      throw error;
    }
  }

  /** What the Gateway may ask of this browser right now: `advanced` only while the person has the debugger on. */
  private liveCapabilities() {
    return deviceCapabilities(this.router.advancedAvailable, this.debuggerPrefs.enabled);
  }

  /** A remote shared grant survives attach only when its exact local tab is still live on its one origin. */
  private async isLiveLocalShare(grant: Grant): Promise<boolean> {
    if (!grant.tab || grant.origins.length !== 1 || !isExactOrigin(grant.origins[0]!)) return false;
    if (!this.ownGrants.includes(grant.grant_id)) return false;
    const tab = this.tabs.get(grant.tab);
    if (!tab?.shared || tab.closed || tab.grantId !== grant.grant_id) return false;
    if (grant.agent_ids.length !== 1 || grant.agent_ids[0] !== tab.agentId) return false;
    const current = await this.api.getTab(tab.tabId);
    if (!current?.url || isRestrictedUrl(current.url)) return false;
    return urlOrigin(current.url) === grant.origins[0];
  }

  /** Reconciles the Gateway's complete active set before any command from this attach is admitted. */
  private async reconcileAttachedGrants(transport: RelayTransport, epoch: number, remote: Grant[]): Promise<Grant[]> {
    const survivors: Grant[] = [];
    for (const grant of remote) {
      if (epoch !== this.epoch || this.transport !== transport) throw new RelayError('cancelled', 'The relay context changed');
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
    if (epoch !== this.epoch || this.transport !== transport) throw new RelayError('cancelled', 'The relay context changed');
    return survivors;
  }

  private async forgetDevice(): Promise<void> {
    const profileId = this.profileId;
    this.device = null;
    this.runner.cancelAll();
    this.approvals.denyAll();
    void this.router.detachAll();
    this.setGrants([]);
    this.tabs.clear();
    this.persistTabs();
    this.ownGrants = [];
    this.commandAdmission = false;
    // The choice belonged to the removed device; keep it in memory only (a new device is enrolled
    // from this state and the person still sees it).
    this.controlChosen = false;
    if (profileId) await browser.storage.local.remove([deviceKey(profileId), grantsKey(profileId), controlKey(profileId)]).catch(() => undefined);
    this.broadcast();
  }

  /** A grant this browser created, for this device, over exact origins only. */
  private acceptable(grant: Grant): boolean {
    const device = this.device;
    return (
      !grant.revoked_at &&
      this.ownGrants.includes(grant.grant_id) &&
      device !== null &&
      grant.device_id === device.device_id &&
      grant.origins.length > 0 &&
      grant.origins.every(isExactOrigin) &&
      (!grant.tab || this.sharesTab(grant))
    );
  }

  /** A shared-tab grant is used only for the tab this browser shared under it, on one origin. */
  private sharesTab(grant: Grant): boolean {
    const tab = grant.tab ? this.tabs.get(grant.tab) : undefined;
    return tab !== undefined && tab.shared === true && !tab.closed && tab.grantId === grant.grant_id && grant.origins.length === 1;
  }

  private sharedGrantIds(): string[] {
    return [...this.grants.values()].filter((grant) => grant.tab).map((grant) => grant.grant_id);
  }

  /** Ends a shared tab here at once; an uncertain live revoke forces attach reconciliation. */
  private async endShare(grantId: string): Promise<void> {
    if (!this.grants.has(grantId) && !this.ownGrants.includes(grantId)) return;
    const transport = this.transport;
    this.dropGrant(grantId);
    if (transport?.isReady) await this.revokeEndedShare(transport, grantId);
  }

  private async revokeEndedShare(transport: RelayTransport, grantId: string): Promise<void> {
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
    if (!settled && this.transport === transport && transport.isReady) transport.renew();
  }

  /** The shared tab must still show its granted origin; anything else (another site, a hidden URL, gone) ends the share. */
  private async checkShareOrigin(tabId: number, url?: string): Promise<void> {
    const tab = this.tabs.byTabId(tabId);
    if (!tab?.shared) return;
    const grantId = tab.grantId;
    const grant = this.grants.get(grantId);
    const current = url ?? (await this.api.getTab(tabId))?.url;
    const origin = current && !isRestrictedUrl(current) ? urlOrigin(current) : null;
    if (!grant || !origin || !grant.origins.includes(origin)) await this.endShare(grantId);
  }

  private async rememberGrant(grantId: string): Promise<void> {
    const profileId = this.profileId;
    if (!profileId) return;
    this.ownGrants = [...this.ownGrants.filter((id) => id !== grantId), grantId].slice(-OWN_GRANTS_MAX);
    await browser.storage.local.set({ [grantsKey(profileId)]: this.ownGrants });
  }

  private forgetGrantId(grantId: string): void {
    const profileId = this.profileId;
    if (!profileId || !this.ownGrants.includes(grantId)) return;
    this.ownGrants = this.ownGrants.filter((id) => id !== grantId);
    void browser.storage.local.set({ [grantsKey(profileId)]: this.ownGrants }).catch(() => undefined);
  }

  private setGrants(list: Grant[]): void {
    this.grants.clear();
    for (const grant of list) if (this.acceptable(grant)) this.grants.set(grant.grant_id, grant);
    // A grant the Gateway no longer lists is gone: stop what runs under it, approvals included.
    this.runner.cancelWhere((command) => !this.grants.has(command.grant_id), 'grant_revoked');
    for (const tab of this.tabs.all()) if (!this.grants.has(tab.grantId)) this.releaseTabs(tab.grantId);
    this.scheduleExpiry();
    this.persistTabs();
    this.broadcast();
  }

  private dropGrant(grantId: string): void {
    this.grants.delete(grantId);
    this.forgetGrantId(grantId);
    this.runner.cancelWhere((command) => command.grant_id === grantId, 'grant_revoked');
    this.releaseTabs(grantId);
    this.scheduleExpiry();
    this.persistTabs();
    this.broadcast();
  }

  /** The agent loses the grant's tabs (they stay open for the person); the debugger lets go of them at once. */
  private releaseTabs(grantId: string): void {
    for (const tab of this.tabs.releaseGrant(grantId)) {
      this.tabMeta.delete(tab.handle);
      void this.router.forget(tab.tabId);
    }
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== null) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
  }

  /**
   * Fires when the next grant expires: commands under it stop (`grant_expired`) and the debugger
   * detaches from its tabs right then, not at the next command.
   */
  private scheduleExpiry(): void {
    this.clearExpiryTimer();
    const now = this.now();
    const next = Math.min(...[...this.grants.values()].map((grant) => Date.parse(grant.expires_at)).filter((at) => Number.isFinite(at) && at > now));
    if (!Number.isFinite(next)) return;
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.expireGrants();
    }, Math.min(next - now + 50, EXPIRY_TIMER_MAX_MS));
  }

  private expireGrants(): void {
    const now = this.now();
    const expired = new Set([...this.grants.values()].filter((grant) => grantExpired(grant, now)).map((grant) => grant.grant_id));
    if (expired.size) {
      this.runner.cancelWhere((command) => expired.has(command.grant_id), 'grant_expired');
      // A shared tab is given back to the person when its time is up.
      for (const grantId of expired) if (this.grants.get(grantId)?.tab) this.dropGrant(grantId);
      for (const tab of this.tabs.all()) if (expired.has(tab.grantId)) void this.router.forget(tab.tabId);
      this.markTabs();
      this.broadcast();
    }
    this.scheduleExpiry();
  }

  private async refreshGrants(): Promise<void> {
    const transport = this.transport;
    const device = this.device;
    if (!transport?.isReady || !device) return;
    try {
      const { grants } = await transport.request('browser.grant.list', { device_id: device.device_id });
      if (this.transport === transport) this.setGrants(grants);
    } catch {
      // Keep the grants seen so far; the guard still checks expiry before every command.
    }
  }

  private onEvent(frame: EventFrame): void {
    switch (frame.event) {
      case RELAY_EVENTS.command:
        if (this.commandAdmission) void this.runner.handle(frame.payload);
        return;
      case RELAY_EVENTS.cancel: {
        const parsed = commandCancelSchema.safeParse(frame.payload);
        if (parsed.success) this.runner.cancel(parsed.data.command_id);
        return;
      }
      case RELAY_EVENTS.grantRevoked: {
        const parsed = grantRevokedSchema.safeParse(frame.payload);
        if (parsed.success) this.dropGrant(parsed.data.grant_id);
        return;
      }
      case RELAY_EVENTS.deviceRevoked: {
        const parsed = deviceRevokedSchema.safeParse(frame.payload);
        if (parsed.success && parsed.data.device_id === this.device?.device_id) void this.forgetDevice();
        return;
      }
    }
  }

  // ---------- Browser events ----------

  onTabRemoved(tabId: number): void {
    this.cdpPermitted.delete(tabId);
    const tab = this.tabs.markClosed(tabId);
    if (!tab) return;
    this.runner.cancelWhere((command) => tabOf(command.params) === tab.handle, 'tab_closed');
    this.tabMeta.delete(tab.handle);
    void this.router.forget(tabId);
    this.persistTabs();
    if (tab.shared) void this.endShare(tab.grantId);
  }

  /**
   * A navigation or reload in an owned tab: refs from earlier snapshots are stale. In a shared tab,
   * leaving the shared origin ends the share (Chrome hides the URL of a site without access, which
   * counts as leaving).
   */
  onTabUpdated(tabId: number, change: { status?: string; url?: string }): void {
    if (change.status === 'complete') this.presence?.onPageLoaded(tabId);
    if (change.status !== 'loading' && change.url === undefined) return;
    const tab = this.tabs.byTabId(tabId);
    if (!tab) return;
    this.tabs.bump(tabId);
    this.persistTabs();
    if (tab.shared) void this.checkShareOrigin(tabId, change.url);
  }

  /**
   * The person clicked or typed in an owned tab (trusted input, reported by the bundled watcher):
   * they take over. The command running there stops and browser control pauses on this device
   * until they press Resume. Input the debugger itself is sending right now is not theirs.
   */
  onUserInput(tabId: number): void {
    if (this.router.isDispatching(tabId)) return;
    const tab = this.tabs.noteUserInput(tabId, this.now());
    if (!tab) return;
    const cancelled = this.runner.cancelWhere((command) => tabOf(command.params) === tab.handle);
    // A shared tab is the person's own: using it pauses the agent only when it interrupts a command.
    if (this.control === 'active' && (!tab.shared || cancelled > 0)) void this.setControl('paused', 'takeover');
  }

  /**
   * The person pressed Stop on the in-page frame of a controlled tab: a shared tab stops being
   * shared; in a tab the agent opened, browser control stops on this device as with the panel's Stop.
   */
  onPageStop(tabId: number): void {
    const tab = this.tabs.byTabId(tabId);
    if (!tab) return;
    if (tab.shared) void this.endShare(tab.grantId);
    else void this.setControl('stopped');
  }

  // ---------- Debugger (Advanced build) ----------

  /**
   * Policy for every debugger command, from the live state (not the command's copy): the person's
   * opt-in, Pause/Stop, the tab is an agent's own tab under a live grant, and the page in it right
   * now is an allowed, granted origin with Chrome site access. The tab's URL is read before every
   * command; Chrome's site permission is read at attach (once per command) and reused for later
   * commands while the page stays on the same origin.
   */
  private async cdpCheck(tabId: number, phase: CheckPhase): Promise<DriverErrorCode | null> {
    const refused = await this.cdpRefusal(tabId, phase);
    if (refused) this.cdpPermitted.delete(tabId);
    return refused;
  }

  private async cdpRefusal(tabId: number, phase: CheckPhase): Promise<DriverErrorCode | null> {
    if (!this.debuggerPrefs.enabled) return 'debugger_unavailable';
    if (this.control !== 'active') return 'device_paused';
    const tab = this.tabs.byTabId(tabId);
    if (!tab) return 'tab_not_owned';
    const grant = this.grants.get(tab.grantId);
    if (!grant || grant.revoked_at) return 'grant_revoked';
    if (grantExpired(grant, this.now())) return 'grant_expired';
    const info = await this.api.getTab(tabId);
    if (!info) return 'tab_closed';
    if (info.url && isRestrictedUrl(info.url)) return 'restricted_page';
    const origin = urlOrigin(info.url);
    if (!origin || !grant.origins.includes(origin)) return 'origin_not_granted';
    if (phase === 'send' && this.cdpPermitted.get(tabId) === origin) return null;
    const page = await this.guard.checkUrl(info.url, grant);
    if (!page.ok) return page.code === 'restricted_page' ? 'restricted_page' : 'origin_not_granted';
    this.cdpPermitted.set(tabId, origin);
    return null;
  }

  /** Chrome ended a debugger session: when the person pressed Cancel on Chrome's bar, that is their "off". */
  private onDebuggerDetached(tabId: number, reason: string): void {
    const tab = this.tabs.byTabId(tabId);
    if (tab) this.runner.cancelWhere((command) => tabOf(command.params) === tab.handle, 'debugger_unavailable');
    if (reason === 'canceled_by_user' && this.debuggerPrefs.enabled) void this.setDebugger({ ...this.debuggerPrefs, enabled: false });
    else this.broadcast();
  }

  private setDebugger(prefs: DebuggerPrefs): Promise<void> {
    const epoch = this.epoch;
    const capabilityChanged = this.debuggerDesired.enabled !== prefs.enabled;
    this.debuggerDesired = prefs;
    const generation = capabilityChanged ? ++this.attachGeneration : this.attachGeneration;
    if (capabilityChanged && this.transport?.isReady && this.attachedTransport === this.transport) this.commandAdmission = false;
    const change = this.debuggerChanges.then(async () => {
      if (epoch !== this.epoch) return;
      await this.applyDebugger(prefs, generation);
    });
    this.debuggerChanges = change.catch(() => undefined);
    return change;
  }

  private async applyDebugger(prefs: DebuggerPrefs, generation: number): Promise<void> {
    const was = this.debuggerPrefs;
    this.debuggerPrefs = prefs;
    if (was.enabled && !prefs.enabled) {
      // Turning it off stops what runs with it and lets go of every tab now.
      const attached = new Set(this.router.attachedTabs);
      this.runner.cancelWhere((command) => {
        const handle = tabOf(command.params);
        const tab = handle ? this.tabs.get(handle) : undefined;
        return tab !== undefined && attached.has(tab.tabId);
      }, 'debugger_unavailable');
      await this.router.detachAll();
    }
    const profileId = this.profileId;
    if (profileId) await browser.storage.session.set({ [debuggerKey(profileId)]: prefs }).catch(() => undefined);
    // Tell the Gateway on the attached socket (attach again only updates capabilities).
    const device = this.device;
    const transport = this.transport;
    if (was.enabled !== prefs.enabled && device && transport?.isReady && this.attachedTransport === transport) {
      const epoch = this.epoch;
      this.commandAdmission = false;
      try {
        await this.attach(transport, epoch, generation);
      } catch {
        if (this.transport === transport && transport.isReady) transport.renew();
      }
    } else if (was.enabled !== prefs.enabled && device && transport?.isReady) {
      // A capability change raced the socket's initial attach. Its generation is now stale, so
      // reconnect and let onReady attach once with the latest desired capabilities.
      transport.renew();
    }
    this.broadcast();
  }

  // ---------- Side panel ----------

  connectPanel(port: PanelPort): void {
    if (port.name !== BROWSER_PORT) return;
    this.ports.add(port);
    this.approvals.panelOpened();
    port.onDisconnect.addListener(() => {
      this.ports.delete(port);
      this.approvals.panelClosed();
    });
    this.post(port);
  }

  state(): PanelState {
    const activity = [...this.activities.values()].at(-1);
    const activityGrant = activity ? this.grants.get(activity.grantId) : undefined;
    return {
      mode: this.mode,
      kind: this.kind,
      connection: this.mode === 'ready' ? this.connection : 'offline',
      error: this.error,
      device: this.device ? { ...this.device } : null,
      grants: [...this.grants.values()],
      control: this.control,
      ...(this.control === 'paused' && this.pauseReason ? { pauseReason: this.pauseReason } : {}),
      activity: activity
        ? {
            agentName: activity.agentName,
            channel: activity.channel,
            domain: activity.domain,
            action: activity.action,
            origins: activityGrant ? [...activityGrant.origins] : [],
            expiresAt: activityGrant?.expires_at ?? null,
          }
        : null,
      advanced: {
        available: this.router.advancedAvailable,
        enabled: this.debuggerPrefs.enabled,
        fallback: this.debuggerPrefs.fallback,
        attached: this.router.attachedTabs.length,
      },
      // Shared tabs are listed under shares.
      tabs: this.tabs
        .all()
        .filter((tab) => !tab.shared)
        .map((tab) => ({
        handle: tab.handle,
        agentName: this.tabMeta.get(tab.handle)?.agentName ?? '',
        domain: this.tabMeta.get(tab.handle)?.domain ?? '',
        expiresAt: this.grants.get(tab.grantId)?.expires_at ?? null,
      })),
      shares: this.tabs
        .all()
        .filter((tab) => tab.shared && this.grants.has(tab.grantId))
        .map((tab) => ({
          grantId: tab.grantId,
          tabId: tab.tabId,
          agentName: this.tabMeta.get(tab.handle)?.agentName ?? '',
          domain: this.tabMeta.get(tab.handle)?.domain || hostOf(this.grants.get(tab.grantId)?.origins[0]),
          expiresAt: this.grants.get(tab.grantId)?.expires_at ?? null,
        })),
      timeline: this.timeline.map((entry) => ({ ...entry })),
      approvals: this.approvals.pending,
    };
  }

  private broadcast(): void {
    for (const port of this.ports) this.post(port);
  }

  private post(port: PanelPort): void {
    try {
      port.postMessage({ type: 'browser.state', state: this.state() });
    } catch {
      this.ports.delete(port);
    }
  }

  async handleRequest(request: BrowserRequest): Promise<BackgroundResponse> {
    try {
      switch (request.type) {
        case 'browser.control':
          await this.setControl(request.state);
          return { ok: true };
        case 'browser.approval':
          this.approvals.answer(request.id, request.approve);
          return { ok: true };
        case 'browser.grant.refresh':
          await this.refreshGrants();
          return { ok: true };
        case 'browser.policy.accept': {
          const profileId = await this.cloudProfileId();
          if (!profileId) return { ok: false, code: 'invalid_request' };
          await browser.storage.local.set({ [policyKey(profileId)]: { accepted_at: this.now() } });
          await this.sync();
          return { ok: true };
        }
        case 'browser.workspace.status': {
          const profileId = await this.cloudProfileId();
          if (!profileId) return { ok: false, code: 'invalid_request' };
          const status = await (this.deps.cloud ?? cloudRelayApi).status(profileId);
          return { ok: true, workspace: { connected: status.connected, canEnable: status.can_enable } };
        }
        case 'browser.workspace.enable': {
          const profileId = await this.cloudProfileId();
          if (!profileId) return { ok: false, code: 'invalid_request' };
          const connected = await (this.deps.cloud ?? cloudRelayApi).enable(profileId);
          // Connect now instead of at the next alarm.
          if (connected && this.error === 'browser_disabled') this.error = undefined;
          await this.sync();
          return { ok: true, workspace: { connected, canEnable: true } };
        }
        case 'browser.share.stop':
          if (!this.grants.get(request.grantId)?.tab) return { ok: false, code: 'not_found' };
          await this.endShare(request.grantId);
          return { ok: true };
        case 'browser.advanced':
          if (!this.router.advancedAvailable) return { ok: false, code: 'unsupported_capability' };
          await this.setDebugger({ enabled: request.enabled, fallback: request.fallback });
          return { ok: true };
      }
      const transport = this.transport;
      if (this.mode !== 'ready' || !transport?.isReady) return { ok: false, code: 'device_offline' };
      switch (request.type) {
        case 'browser.enroll':
          return await this.enroll(transport, request.name);
        case 'browser.share.start':
          return await this.shareTab(transport, request);
        case 'browser.device.list':
          return { ok: true, devices: (await transport.request('browser.device.list', {})).devices };
        case 'browser.device.rename': {
          if (!isValidDeviceName(request.name.trim())) return { ok: false, code: 'invalid_device_name' };
          const { device } = await transport.request('browser.device.rename', { device_id: request.deviceId, name: request.name });
          if (this.device && this.profileId && device.device_id === this.device.device_id) {
            this.device = { device_id: this.device.device_id, name: device.name || request.name.trim() };
            await browser.storage.local.set({ [deviceKey(this.profileId)]: this.device });
            this.broadcast();
          }
          return { ok: true };
        }
        case 'browser.device.revoke':
          await transport.request('browser.device.revoke', { device_id: request.deviceId });
          if (request.deviceId === this.device?.device_id) await this.forgetDevice();
          return { ok: true };
        case 'browser.grant.create':
          return await this.createGrant(transport, request);
        case 'browser.grant.revoke':
          await transport.request('browser.grant.revoke', { grant_id: request.grantId });
          this.dropGrant(request.grantId);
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

  /** Registers this browser; an empty name becomes the platform default ("Chrome on Windows"). */
  private async enroll(transport: RelayTransport, requestedName: string): Promise<BackgroundResponse> {
    if (this.attachedTransport !== transport) return { ok: false, code: 'device_offline' };
    const os = await platformOs();
    const name = requestedName.trim() || deviceNameFor(os);
    if (!isValidDeviceName(name)) return { ok: false, code: 'invalid_device_name' };
    // What this build can do; attach then announces what is turned on right now.
    const capabilities = deviceCapabilities(this.router.advancedAvailable, true);
    const { device_id } = await transport.request('browser.device.enroll', { name, platform: os, capabilities });
    const profileId = this.profileId;
    if (!profileId || this.transport !== transport) return { ok: false, code: 'device_offline' };
    this.device = { device_id, name };
    await browser.storage.local.set({ [deviceKey(profileId)]: this.device });
    // A Pause/Stop the person set before registering applies to the new device too.
    if (this.controlChosen || this.control !== 'active') {
      this.controlChosen = true;
      await this.persistControl();
    }
    await this.attach(transport, this.epoch);
    this.broadcast();
    return { ok: true };
  }

  /** `browser.grant.create` refusals the person can act on; anything else is rethrown. */
  private async grantCreateRefusal(transport: RelayTransport, error: unknown): Promise<BackgroundResponse> {
    const code = errorCode(error);
    // The device was revoked elsewhere: forget it, so the person can register again.
    if (code === 'not_found') {
      if (this.transport === transport) await this.forgetDevice();
      return { ok: false, code: 'device_revoked' };
    }
    // An agent the person may not allow (shared by someone else), or a key without the right.
    if (code === 'unauthorized') return { ok: false, code: 'grant_unauthorized' };
    throw error;
  }

  /**
   * "Let the agent use this tab": one tab the person has open, its exact origin (Chrome site access
   * asked for in the panel's click), read and act, for an hour at most, for one agent. Registers
   * this browser first when needed, with the default name.
   */
  private async shareTab(transport: RelayTransport, request: Extract<BrowserRequest, { type: 'browser.share.start' }>): Promise<BackgroundResponse> {
    if (this.attachedTransport !== transport) return { ok: false, code: 'device_offline' };
    if (!agentId.safeParse(request.agentId).success) return { ok: false, code: 'agent_unavailable' };
    const info = await this.api.getTab(request.tabId);
    const origin = info?.url && !isRestrictedUrl(info.url) ? urlOrigin(info.url) : null;
    if (!origin || !isExactOrigin(origin)) return { ok: false, code: 'tab_not_shareable' };
    if (!(await this.api.hasHostPermission(origin))) return { ok: false, code: 'origin_permission_missing' };
    const existing = this.tabs.byTabId(request.tabId);
    // Already shared: the same agent is a no-op; another agent needs the current share stopped first.
    if (existing) return existing.shared && existing.agentId === request.agentId ? { ok: true } : { ok: false, code: 'tab_in_use' };
    if (!this.device) {
      const enrolled = await this.enroll(transport, '');
      if (!enrolled.ok) return enrolled;
    }
    const device = this.device;
    if (!device || this.attachedTransport !== transport) return { ok: false, code: 'device_offline' };
    const handle = this.tabs.sharedHandle();
    const capabilities: ['browser.read', 'browser.control'] = ['browser.read', 'browser.control'];
    let grant: Grant;
    try {
      ({ grant } = await transport.request('browser.grant.create', { device_id: device.device_id, agent_ids: [request.agentId], origins: [origin], capabilities, ttl_seconds: SHARED_TAB_TTL_MAX, tab: handle }));
    } catch (error) {
      return await this.grantCreateRefusal(transport, error);
    }
    if (this.transport !== transport) return { ok: false, code: 'device_offline' };
    await this.rememberGrant(grant.grant_id);
    // The person may have moved the tab to another site, or closed it, while the grant was created.
    const now = await this.api.getTab(request.tabId);
    const unchanged = now?.url !== undefined && urlOrigin(now.url) === origin && !this.tabs.byTabId(request.tabId);
    if (unchanged) this.tabs.add(request.tabId, grant.grant_id, request.agentId, { handle, shared: true });
    // The Gateway's copy must be exactly what the person shared.
    const exact = grant.tab === handle && sameSet(grant.origins, [origin]) && sameSet(grant.agent_ids, [request.agentId]) && sameSet(grant.capabilities, capabilities) && this.acceptable(grant);
    if (!unchanged || !exact) {
      this.tabs.releaseGrant(grant.grant_id);
      this.forgetGrantId(grant.grant_id);
      await this.revokeEndedShare(transport, grant.grant_id);
      return { ok: false, code: unchanged ? 'invalid_response' : 'tab_changed' };
    }
    this.tabMeta.set(handle, { agentName: request.agentName, domain: hostOf(origin) });
    this.grants.set(grant.grant_id, grant);
    this.scheduleExpiry();
    this.persistTabs();
    this.broadcast();
    // A navigation between the check above and registering the tab is not seen by onTabUpdated: look again.
    await this.checkShareOrigin(request.tabId);
    if (!this.grants.has(grant.grant_id)) return { ok: false, code: 'tab_changed' };
    return { ok: true };
  }

  private async createGrant(transport: RelayTransport, request: Extract<BrowserRequest, { type: 'browser.grant.create' }>): Promise<BackgroundResponse> {
    const device = this.device;
    if (!device) return { ok: false, code: 'not_enrolled' };
    // Only from a socket that finished attach: the Gateway accepts grant.create only there, and a
    // refusal from a socket still attaching must not be taken for a removed device.
    if (this.attachedTransport !== transport) return { ok: false, code: 'device_offline' };
    const origins: string[] = [];
    for (const input of request.origins) {
      const checked = checkOrigin(input);
      if (!checked.ok || isRestrictedUrl(checked.origin) || checked.origin !== input.trim().replace(/\/$/, '')) return { ok: false, code: 'invalid_origin' };
      // The panel asked Chrome for site access in the click; a grant Chrome cannot act on is useless.
      if (!(await this.api.hasHostPermission(checked.origin))) return { ok: false, code: 'origin_permission_missing' };
      if (!origins.includes(checked.origin)) origins.push(checked.origin);
    }
    const capabilities: ['browser.read'] | ['browser.read', 'browser.control'] = request.capabilities.includes('browser.control') ? ['browser.read', 'browser.control'] : ['browser.read'];
    let grant: Grant;
    try {
      ({ grant } = await transport.request('browser.grant.create', { device_id: device.device_id, agent_ids: request.agentIds, origins, capabilities, ttl_seconds: request.ttlSeconds }));
    } catch (error) {
      return await this.grantCreateRefusal(transport, error);
    }
    if (this.transport !== transport) return { ok: false, code: 'device_offline' };
    await this.rememberGrant(grant.grant_id);
    // The Gateway's copy must be exactly what the person approved: sites, agents and capabilities.
    if (!sameSet(grant.origins, origins) || !sameSet(grant.agent_ids, request.agentIds) || !sameSet(grant.capabilities, capabilities) || !this.acceptable(grant)) {
      this.forgetGrantId(grant.grant_id);
      // It exists on the Gateway, so withdraw it there as well (best effort).
      void transport.request('browser.grant.revoke', { grant_id: grant.grant_id }).catch(() => undefined);
      return { ok: false, code: 'invalid_response' };
    }
    this.grants.set(grant.grant_id, grant);
    this.scheduleExpiry();
    this.broadcast();
    return { ok: true };
  }

  private async setControl(state: ControlState, reason?: PanelState['pauseReason']): Promise<void> {
    this.control = state;
    this.controlChosen = true;
    this.pauseReason = state === 'paused' ? reason : undefined;
    if (state !== 'active') {
      this.runner.cancelAll();
      this.approvals.denyAll();
      void this.router.detachAll();
    }
    await this.persistControl();
    // Stop also ends the agent's hold on its tabs; they stay open for the person. Shared tabs end on the Gateway too.
    if (state === 'stopped') {
      await Promise.all(this.sharedGrantIds().map((grantId) => this.endShare(grantId)));
      for (const tab of this.tabs.all()) void this.router.forget(tab.tabId);
      this.tabs.clear();
      this.tabMeta.clear();
      this.persistTabs();
    }
    // Not yet attached: attach re-sends the stored choice once it completes.
    const device = this.device;
    const transport = this.transport;
    if (device && transport?.isReady && this.attachedTransport === transport) await transport.request('browser.control.state', { device_id: device.device_id, state }).catch(() => undefined);
    this.broadcast();
  }

  private persistTabs(): void {
    this.markTabs();
    if (!this.profileId) return;
    void browser.storage.session.set({ [tabsKey(this.profileId)]: this.tabs.serialize() }).catch(() => undefined);
  }

  /** The toolbar badge on every tab an agent controls under a live grant. */
  private markTabs(): void {
    const now = this.now();
    const marked = new Map<number, string>();
    const present = new Map<number, PresenceTab>();
    for (const tab of this.tabs.all()) {
      const grant = this.grants.get(tab.grantId);
      if (!grant || grantExpired(grant, now)) continue;
      const agentName = this.tabMeta.get(tab.handle)?.agentName ?? '';
      marked.set(tab.tabId, agentName);
      present.set(tab.tabId, { agentName, shared: Boolean(tab.shared) });
    }
    this.marker?.sync(marked);
    this.presence?.sync(present);
  }
}
