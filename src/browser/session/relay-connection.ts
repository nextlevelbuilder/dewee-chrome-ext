/**
 * The relay connection of the active profile: one `RelayTransport`, the device registered on it,
 * and attach. A self-hosted profile connects with its personal API key, a Dewee Cloud profile with
 * a relay ticket. Attach announces what is usable now and negotiates the shared-tab and WebMCP
 * contracts, relay contract 2 and (Advanced build) the visual contract, falling back for a Gateway
 * that rejects the newer fields. Commands
 * are admitted only from the socket whose attach finished and reconciled the Gateway's grants.
 */
import { browser } from 'wxt/browser';
import { apiKeyFor } from '@/background/token-manager';
import type { BackgroundResponse } from '@/protocol/messages';
import { deviceCapabilities } from '@/shared/build-profile';
import type { Profile } from '@/shared/settings';
import { deviceNameFor, platformOs } from '../device-name';
import type { PanelState } from '../panel-state';
import { BATCH_CONTRACT, commandCancelSchema, deviceRevokedSchema, grantRevokedSchema, isValidDeviceName, OBSERVATION_CONTRACT, RECIPE_CONTRACT, RELAY_CONTRACT, RELAY_EVENTS, VISUAL_CONTRACT, type EventFrame, type MethodParams } from '../protocol';
import { QGP_CONTRACT } from '../qgp/contract';
import { RelayError, RelayTransport, relayUrl, type TransportState } from '../transport';
import { controlKey, deviceKey, grantsKey, type SessionContext } from './context';

/** Transport stop codes that a retry cannot fix: wait for a new credential or another workspace. */
const REFUSED_CODES = new Set(['permission_denied', 'unauthenticated', 'browser_forbidden', 'admin_required', 'browser_scope_required', 'workspace_unavailable', 'membership_suspended']);
/** The Gateway's answer (lowercased) while the workspace has connected browsing turned off. */
export const FEATURE_DISABLED = 'failed_precondition';
/** The contracts attach offers on top of the device and its capabilities, newest last. */
type AttachContracts = Pick<MethodParams<'browser.device.attach'>, 'shared_tab_contract' | 'webmcp_contract' | 'relay_contract' | 'recipe_contract' | 'qgp_contract' | 'visual_contract' | 'observation_contract' | 'batch_contract'>;
type AttachContract = keyof AttachContracts;

/**
 * The attach field a Gateway said it does not know. It decodes the params strictly and names the
 * first field it has no place for, in exactly these words.
 */
function unknownAttachField(error: unknown): AttachContract | undefined {
  if (!(error instanceof RelayError) || error.code.toLowerCase() !== 'invalid_request') return undefined;
  const fields: AttachContract[] = ['batch_contract', 'observation_contract', 'visual_contract', 'qgp_contract', 'recipe_contract', 'relay_contract', 'webmcp_contract', 'shared_tab_contract'];
  return fields.find((field) => error.message === `params must be an object with only the documented fields: json: unknown field "${field}"`);
}

function connectionOf(state: TransportState): PanelState['connection'] {
  if (state === 'connected') return 'connected';
  if (state === 'connecting') return 'connecting';
  if (state === 'reconnecting') return 'reconnecting';
  return 'offline';
}

export class RelayConnection {
  transport: RelayTransport | null = null;
  connection: PanelState['connection'] = 'offline';
  error: string | undefined;
  /** The Gateway refused the key; retried only after the credential changes. */
  refused = false;
  /** The transport whose socket finished `browser.device.attach` (or has no device to attach). */
  attachedTransport: RelayTransport | null = null;
  /** False from the start of attach until every active remote shared grant is reconciled. */
  commandAdmission = false;
  /** Fences overlapping initial/capability attaches; only the newest attempt may install or admit. */
  attachGeneration = 0;
  /** The relay contract the Gateway agreed to in the attach that admitted commands: 1 until it accepts a newer one. */
  relayContract = 1;
  /** The Gateway agreed to the WebMCP contract in that attach. */
  webmcpContract = false;
  /** The Gateway agreed to the visual contract in that attach (capture geometry, `resolve_visual`). */
  visualContract = false;
  /** The Gateway agreed to postcondition checks (QGP) in that attach. Never true while the person has them off. */
  qgpContract = false;
  /** Whether the attach that admitted commands offered QGP: a change of the person's setting attaches again. */
  private qgpOffered = false;
  /** The Gateway agreed to the recipe contract in that attach: only then does a `recipe_run` run. */
  recipeContract = false;
  /** The Gateway agreed to structured observations in that attach. Never true while the person has them off. */
  observationContract = false;
  /** The Gateway agreed to micro-batches in that attach. Never true while the person has them off. */
  batchContract = false;
  /** Whether the attach that admitted commands offered them: a change of the person's setting attaches again. */
  private adaptiveOffered = false;

  constructor(private readonly s: SessionContext) {}

  /** Opens the socket for a profile whose stored state was just loaded under `epoch`. */
  open(profile: Profile, epoch: number): void {
    const profileId = profile.id;
    const cloud = profile.kind === 'cloud';
    const transport: RelayTransport = new RelayTransport({
      url: cloud ? () => this.s.ticket.wsUrl() : relayUrl(profile.origin),
      token: cloud ? async () => this.s.ticket.takeKey() : () => (this.s.deps.token ?? apiKeyFor)(profileId),
      prepare: cloud ? () => this.s.ticket.fetch(profileId, epoch) : undefined,
      version: browser.runtime.getManifest().version,
      onReady: () => this.attach(transport, epoch),
      heartbeat: () => {
        const device = this.s.device;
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
          this.s.ticket.scheduleRenew(transport);
        }
        // A dropped link stops the commands it carried: their results could not be reported anyway.
        if (state !== 'connected') {
          this.relayContract = 1;
          this.webmcpContract = false;
          this.visualContract = false;
          // A capture is resolved on the connection it was taken on.
          this.s.captures.clear();
          this.qgpContract = false;
          this.recipeContract = false;
          this.observationContract = false;
          this.batchContract = false;
          this.s.ticket.cancelRenew();
          if (this.attachedTransport === transport) this.attachedTransport = null;
          this.commandAdmission = false;
          this.s.runner.cancelAll();
          this.s.approvals.denyAll();
          void this.s.router.detachAll();
        }
        this.s.panel.broadcast();
      },
      createSocket: this.s.deps.createSocket,
      random: this.s.deps.random,
    });
    this.transport = transport;
    transport.start();
  }

  async attach(transport: RelayTransport, epoch: number, generation = ++this.attachGeneration): Promise<void> {
    this.commandAdmission = false;
    const device = this.s.device;
    if (!device) {
      this.s.grants.set([]);
      if (epoch === this.s.epoch && this.transport === transport && generation === this.attachGeneration) {
        this.attachedTransport = transport;
        this.commandAdmission = true;
      }
      return;
    }
    try {
      const offered = this.s.qgp.activation === 'on';
      const adaptive = this.s.adaptive;
      const { attached, relayContract, webmcpContract, recipeContract, visualContract, qgpContract, observationContract, batchContract } = await this.requestDeviceAttach(transport, device.device_id, offered, adaptive);
      const reconciled = await this.s.grants.reconcileAttached(transport, epoch, attached.grants);
      if (epoch !== this.s.epoch || this.transport !== transport || generation !== this.attachGeneration) return;
      this.s.grants.set(reconciled);
      this.relayContract = relayContract;
      this.webmcpContract = webmcpContract;
      this.visualContract = visualContract;
      this.qgpContract = qgpContract;
      this.qgpOffered = offered;
      this.recipeContract = recipeContract;
      this.observationContract = observationContract;
      this.batchContract = batchContract;
      this.adaptiveOffered = adaptive;
      this.attachedTransport = transport;
      this.commandAdmission = true;
      // Re-send the person's own Pause/Stop/Resume: the Gateway may hold an older state, or none
      // after its own restart. Without a stored choice nothing is sent, so `active` never
      // replaces a pause the extension does not know about.
      if (this.s.control.chosen) void transport.request('browser.control.state', { device_id: device.device_id, state: this.s.control.state }).catch(() => undefined);
    } catch (error) {
      // The device was revoked or belongs to someone else: forget it; the person can register again.
      if (error instanceof RelayError && error.code.toLowerCase() === 'not_found') {
        await this.forgetDevice();
        return;
      }
      // The workspace has connected browsing turned off: say so. The reconnect backoff keeps
      // retrying, so the device attaches by itself once an admin turns it on.
      if (error instanceof RelayError && error.code.toLowerCase() === FEATURE_DISABLED && epoch === this.s.epoch) {
        this.error = FEATURE_DISABLED;
        this.s.panel.broadcast();
      }
      throw error;
    }
  }

  /**
   * Attaches with every contract this extension knows and drops what the Gateway says it does not
   * know, one field at a time. Relay contract 2, the recipe contract, the visual contract and QGP
   * are newer than any Gateway in service, so leaving them out is allowed on Dewee Cloud too; the
   * older fields are dropped only for a self-hosted Gateway. The recipe and visual contracts build
   * on relay contract 2: a Gateway that does not know that one does not know them either, so they
   * go with it in the same retry. The visual contract is offered only while screenshots can be
   * taken (`advanced` is announced). QGP is offered only while the person has action checks on:
   * with them off the attach is exactly what it was before QGP existed. It is dropped by itself,
   * and kept when one of the others is dropped. Structured observations and micro-batches are
   * offered only while the person has them on, each dropped by itself, and with relay contract 2,
   * whose refs and errors they use.
   */
  private async requestDeviceAttach(transport: RelayTransport, deviceId: string, offerQgp: boolean, offerAdaptive: boolean) {
    const params = { device_id: deviceId, capabilities: this.liveCapabilities() };
    let contracts: AttachContracts = {
      shared_tab_contract: 1,
      webmcp_contract: 1,
      relay_contract: RELAY_CONTRACT,
      recipe_contract: RECIPE_CONTRACT,
      ...(offerQgp ? { qgp_contract: QGP_CONTRACT } : {}),
      ...(offerAdaptive ? { observation_contract: OBSERVATION_CONTRACT, batch_contract: BATCH_CONTRACT } : {}),
      ...(params.capabilities.length > 1 ? { visual_contract: VISUAL_CONTRACT } : {}),
    };
    const without = (...dropped: AttachContract[]): AttachContracts => Object.fromEntries(Object.entries(contracts).filter(([field]) => !dropped.includes(field as AttachContract)));
    for (;;) {
      try {
        const attached = await transport.request('browser.device.attach', { ...params, ...contracts });
        // Accepting the field is agreeing to it; a Gateway that answers with a version settles on that one.
        const relayContract = contracts.relay_contract === undefined ? 1 : Math.max(1, Math.min(RELAY_CONTRACT, attached.relay_contract ?? RELAY_CONTRACT));
        // QGP has one version: a Gateway that answers with another one did not agree to this one.
        const qgpContract = contracts.qgp_contract !== undefined && (attached.qgp_contract ?? QGP_CONTRACT) === QGP_CONTRACT;
        // The same for the recipe field.
        const recipeContract = contracts.recipe_contract !== undefined && (attached.recipe_contract ?? RECIPE_CONTRACT) === RECIPE_CONTRACT;
        // One version each: a Gateway that answers with another did not agree to this one. Both build
        // on relay contract 2, so a Gateway that settles on contract 1 gets neither.
        const observationContract = relayContract >= 2 && contracts.observation_contract !== undefined && (attached.observation_contract ?? OBSERVATION_CONTRACT) === OBSERVATION_CONTRACT;
        const batchContract = relayContract >= 2 && contracts.batch_contract !== undefined && (attached.batch_contract ?? BATCH_CONTRACT) === BATCH_CONTRACT;
        return { attached, relayContract, webmcpContract: contracts.webmcp_contract !== undefined, recipeContract, visualContract: contracts.visual_contract !== undefined, qgpContract, observationContract, batchContract };
      } catch (error) {
        const unknown = unknownAttachField(error);
        if (unknown === undefined || contracts[unknown] === undefined) throw error;
        // The newest fields are dropped one at a time, each keeping the others.
        if (unknown === 'recipe_contract' || unknown === 'qgp_contract' || unknown === 'visual_contract' || unknown === 'observation_contract' || unknown === 'batch_contract') contracts = without(unknown);
        // A Gateway without relay contract 2 has no recipes, no visual contract, no observations and no batches either.
        else if (unknown === 'relay_contract') contracts = without('relay_contract', 'recipe_contract', 'visual_contract', 'observation_contract', 'batch_contract');
        else if (this.s.kind !== 'gateway') throw error;
        else contracts = unknown === 'webmcp_contract' ? { shared_tab_contract: 1 } : {};
      }
    }
  }

  /**
   * The person changed their action-check or relay-extension setting: what was offered at attach
   * no longer matches. The socket is renewed, so the running commands end and the next attach
   * negotiates from the settings as they are now (turning one off takes effect before any further command).
   */
  offerChanged(): void {
    const transport = this.transport;
    if (!transport || this.attachedTransport !== transport || !this.s.device) return;
    if ((this.s.qgp.activation === 'on') === this.qgpOffered && this.s.adaptive === this.adaptiveOffered) return;
    this.commandAdmission = false;
    this.qgpContract = false;
    this.observationContract = false;
    this.batchContract = false;
    transport.renew();
  }

  /** What the Gateway may ask of this browser right now: `advanced` only while the person has the debugger on. */
  private liveCapabilities() {
    return deviceCapabilities(this.s.router.advancedAvailable, this.s.cdp.prefs.enabled);
  }

  /** Registers this browser; an empty name becomes the platform default ("Chrome on Windows"). */
  async enroll(transport: RelayTransport, requestedName: string): Promise<BackgroundResponse> {
    if (this.attachedTransport !== transport) return { ok: false, code: 'device_offline' };
    const os = await platformOs();
    const name = requestedName.trim() || deviceNameFor(os);
    if (!isValidDeviceName(name)) return { ok: false, code: 'invalid_device_name' };
    // What this build can do; attach then announces what is turned on right now.
    const capabilities = deviceCapabilities(this.s.router.advancedAvailable, true);
    const { device_id } = await transport.request('browser.device.enroll', { name, platform: os, capabilities });
    const scope = this.s.scope;
    if (!scope || this.transport !== transport) return { ok: false, code: 'device_offline' };
    this.s.device = { device_id, name };
    await browser.storage.local.set({ [deviceKey(scope)]: this.s.device });
    // A Pause/Stop the person set before registering applies to the new device too.
    if (this.s.control.chosen || this.s.control.state !== 'active') {
      this.s.control.chosen = true;
      await this.s.control.persist();
    }
    await this.attach(transport, this.s.epoch);
    this.s.panel.broadcast();
    return { ok: true };
  }

  async forgetDevice(): Promise<void> {
    const scope = this.s.scope;
    this.s.device = null;
    this.s.runner.cancelAll();
    this.s.approvals.denyAll();
    void this.s.router.detachAll();
    this.s.grants.set([]);
    this.s.tabs.clear();
    this.s.captures.clear();
    this.s.persistTabs();
    this.s.grants.own = [];
    this.commandAdmission = false;
    // The choice belonged to the removed device; keep it in memory only (a new device is enrolled
    // from this state and the person still sees it).
    this.s.control.chosen = false;
    if (scope) await browser.storage.local.remove([deviceKey(scope), grantsKey(scope), controlKey(scope)]).catch(() => undefined);
    this.s.panel.broadcast();
  }

  private onEvent(frame: EventFrame): void {
    switch (frame.event) {
      case RELAY_EVENTS.command:
        if (this.commandAdmission) void this.s.runner.handle(frame.payload);
        return;
      case RELAY_EVENTS.cancel: {
        const parsed = commandCancelSchema.safeParse(frame.payload);
        if (parsed.success) this.s.runner.cancel(parsed.data.command_id);
        return;
      }
      case RELAY_EVENTS.grantRevoked: {
        const parsed = grantRevokedSchema.safeParse(frame.payload);
        if (parsed.success) this.s.grants.drop(parsed.data.grant_id);
        return;
      }
      case RELAY_EVENTS.deviceRevoked: {
        const parsed = deviceRevokedSchema.safeParse(frame.payload);
        if (parsed.success && parsed.data.device_id === this.s.device?.device_id) void this.forgetDevice();
        return;
      }
    }
  }
}
