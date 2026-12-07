/**
 * What the parts of the connected browser session share: the active profile, the fences every
 * async step re-checks (`epoch`), the enrolled device and the collaborators built once by
 * `BrowserSession`. Parts read these live on every use and never keep a copy, so a profile switch
 * or a newer socket is seen by all of them at the same moment.
 */
import { browser } from 'wxt/browser';
import { z } from 'zod';
import { isApiError } from '@/api/errors';
import type { LocalePref, Profile } from '@/shared/settings';
import type { CdpAdapterOptions } from '../adapters/cdp';
import type { ApprovalBroker } from '../approvals';
import type { BrowserApi } from '../chrome-api';
import type { CloudRelayApi } from '../cloud-relay';
import type { CommandRunner } from '../command-runner';
import type { AdvancedEngine, EngineRouter } from '../engine-router';
import type { PanelState } from '../panel-state';
import type { LocalGuard } from '../policy';
import type { ActionApi } from '../tab-marker';
import type { PresenceApi } from '../tab-presence';
import { TabRegistry } from '../tabs';
import { RelayError, type SocketFactory } from '../transport';
import type { CdpSessionGuard } from './cdp-session-guard';
import type { CloudTicket } from './cloud-ticket';
import type { DeviceControl } from './device-control';
import type { GrantStore } from './grant-store';
import type { PanelProjector } from './panel-projector';
import type { RelayConnection } from './relay-connection';
import type { SharedTabController } from './shared-tab-controller';

export const BROWSER_ALARM = 'browser-relay';
/**
 * Stored browser-control records are kept per scope. A self-hosted profile is its own scope (the
 * profile id): its API key names one person on one Gateway. A Dewee Cloud profile can hold several
 * people over time and several workspaces, each with its own devices and grants on the Gateway, so
 * its scope is `cloudScope(profile, person, workspace)` and the policy acceptance is per
 * `cloudPersonScope(profile, person)`. Nothing kept for one scope is read under another.
 */
export const cloudPersonScope = (profileId: string, userId: string) => `${profileId}:${encodeURIComponent(userId)}`;
export const cloudScope = (profileId: string, userId: string, workspaceId: string | null) => `${cloudPersonScope(profileId, userId)}:${encodeURIComponent(workspaceId ?? '')}`;
export const deviceKey = (scope: string) => `browserDevice:${scope}`;
export const controlKey = (scope: string) => `browserControl:${scope}`;
export const tabsKey = (scope: string) => `browserTabs:${scope}`;
/** Ids of the grants the person created in this browser (not secret). Grants are honoured only from this list. */
export const grantsKey = (scope: string) => `browserGrants:${scope}`;
/** The person's debugger choice (Advanced build). `storage.session`: it ends with the browser session. */
export const debuggerKey = (scope: string) => `browserDebugger:${scope}`;
/** Cloud: when this person accepted the browser-use policy on this profile (not secret). */
export const policyKey = (personScope: string) => `browserPolicy:${personScope}`;
/** How long a sign-out or profile switch waits for the Gateway to confirm shared tabs were revoked. */
export const SHARE_REVOKE_WAIT_MS = 2_000;

export const deviceRecord = z.object({ device_id: z.uuid(), name: z.string() });

export interface SessionDeps {
  api?: BrowserApi;
  /** Builds the Advanced adapter. Defaults to the debugger adapter in the Advanced build, none otherwise. */
  cdp?: ((options: CdpAdapterOptions) => AdvancedEngine) | null;
  /** The toolbar action, for the badge on agent-controlled tabs; null leaves tabs unmarked. */
  action?: ActionApi | null;
  /** Tab group and in-page frame for agent-controlled tabs; null shows neither. */
  presence?: PresenceApi | null;
  /** Brings a controlled tab to the front when the person asks for it in the panel. */
  focusTab?(tabId: number): Promise<void>;
  createSocket?: SocketFactory;
  token?(profileId: string): Promise<string>;
  /** Dewee Cloud: the id of the person signed in to the profile. */
  identity?(profileId: string): Promise<string>;
  /** Dewee Cloud BFF calls (relay ticket, workspace switch). */
  cloud?: CloudRelayApi;
  random?(): number;
  now?(): number;
}

export interface PanelPort {
  name: string;
  postMessage(message: unknown): void;
  onDisconnect: { addListener(callback: () => void): void };
}

export function errorCode(error: unknown): string {
  if (error instanceof RelayError) return error.code.toLowerCase();
  if (error instanceof z.ZodError) return 'invalid_request';
  if (isApiError(error)) return error.code;
  return 'internal_error';
}

export function revokeIsSettled(error: unknown): boolean {
  return error instanceof RelayError && error.code.toLowerCase() === 'not_found';
}

/** Same members, ignoring order (the lists hold no repeats). */
export const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((item) => b.includes(item));

export const tabOf = (params: object): string | undefined => ('tab' in params && typeof params.tab === 'string' ? params.tab : undefined);

export function hostOf(origin: string | undefined): string {
  try {
    return origin ? new URL(origin).host : '';
  } catch {
    return '';
  }
}

export function withTimeout(task: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void task.finally(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export class SessionContext {
  profileId: string | null = null;
  origin: string | null = null;
  kind: Profile['kind'] | null = null;
  /** Cloud: the workspace the side panel chats in; the relay ticket is minted for it. */
  workspaceId: string | null = null;
  /** Cloud: the person the session was started for; a ticket is used only while they are still signed in. */
  userId: string | null = null;
  /** Where this session's records are stored (see `cloudScope`); null while stopped. */
  scope: string | null = null;
  /** Moves on every start and stop: an async step that began under an older value must not act. */
  epoch = 0;
  mode: PanelState['mode'] = 'off';
  device: z.infer<typeof deviceRecord> | null = null;
  locale: LocalePref = 'auto';
  readonly tabs = new TabRegistry();

  // Built once by `BrowserSession`, before anything can call into them.
  router!: EngineRouter;
  api!: BrowserApi;
  guard!: LocalGuard;
  runner!: CommandRunner;
  approvals!: ApprovalBroker;
  relay!: RelayConnection;
  ticket!: CloudTicket;
  grants!: GrantStore;
  shares!: SharedTabController;
  cdp!: CdpSessionGuard;
  control!: DeviceControl;
  panel!: PanelProjector;

  constructor(
    readonly deps: SessionDeps,
    readonly now: () => number,
  ) {}

  persistTabs(): void {
    this.panel.markTabs();
    if (!this.scope) return;
    void browser.storage.session.set({ [tabsKey(this.scope)]: this.tabs.serialize() }).catch(() => undefined);
  }
}
