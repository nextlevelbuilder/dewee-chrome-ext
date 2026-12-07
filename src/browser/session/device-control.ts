/**
 * The person's Pause/Stop/Resume for this device. It survives a Chrome restart and a profile or
 * workspace switch (`storage.local`, not a secret, kept per scope) and is re-sent to the Gateway
 * after every attach.
 */
import { browser } from 'wxt/browser';
import { z } from 'zod';
import type { PanelState } from '../panel-state';
import type { ControlState } from '../policy';
import { controlKey, type SessionContext } from './context';

/** The person's last Pause/Stop/Resume for the device (not secret). */
const controlRecord = z.object({ device_id: z.uuid().nullable(), state: z.enum(['active', 'paused', 'stopped']) }).strict();

export class DeviceControl {
  state: ControlState = 'active';
  /** True when `state` is the person's own stored choice, which is re-sent after attach. */
  chosen = false;
  pauseReason: PanelState['pauseReason'];

  constructor(private readonly s: SessionContext) {}

  /**
   * Pause/Stop survives a Chrome restart and a profile switch. Three cases:
   * - a record for this device: the person's last choice, used locally and re-sent after attach;
   * - no record (never chose, or a new device): `active` locally, nothing sent, the Gateway keeps its state;
   * - the record cannot be read or is damaged: `paused` locally and nothing sent, so a Pause is never
   *   lifted by accident; the person sees Paused and can Resume.
   */
  restore(stored: { read: boolean; value: unknown }): void {
    this.chosen = false;
    this.state = 'active';
    if (!stored.read) {
      this.state = 'paused';
      return;
    }
    if (stored.value === undefined) return;
    const parsed = controlRecord.safeParse(stored.value);
    if (!parsed.success) {
      this.state = 'paused';
      return;
    }
    if (parsed.data.device_id !== (this.s.device?.device_id ?? null)) return;
    this.state = parsed.data.state;
    this.chosen = true;
  }

  async persist(): Promise<void> {
    const scope = this.s.scope;
    if (!scope) return;
    await browser.storage.local.set({ [controlKey(scope)]: { device_id: this.s.device?.device_id ?? null, state: this.state } }).catch(() => undefined);
  }

  async set(state: ControlState, reason?: PanelState['pauseReason']): Promise<void> {
    this.state = state;
    this.chosen = true;
    this.pauseReason = state === 'paused' ? reason : undefined;
    if (state !== 'active') {
      this.s.runner.cancelAll();
      this.s.approvals.denyAll();
      void this.s.router.detachAll();
      // The person has the page now: no screenshot taken before applies when control comes back.
      this.s.captures.clear();
    }
    // Paused or stopped, no agent acts: its tabs are the person's to take anywhere. Resumed, they are fenced again.
    // The tab's own indicator shows the new state at once, not when the Gateway has answered (Stop redraws below, once the tabs are let go).
    if (state === 'stopped') void this.s.fence.sync().catch(() => undefined);
    else this.s.tabsChanged();
    await this.persist();
    // Stop also ends the agent's hold on its tabs; they stay open for the person. Shared tabs end on the Gateway too.
    if (state === 'stopped') {
      await Promise.all(this.s.grants.sharedIds().map((grantId) => this.s.shares.end(grantId)));
      for (const tab of this.s.tabs.all()) void this.s.router.forget(tab.tabId);
      this.s.tabs.clear();
      this.s.panel.tabMeta.clear();
      this.s.persistTabs();
    }
    // Not yet attached: attach re-sends the stored choice once it completes.
    const device = this.s.device;
    const transport = this.s.relay.transport;
    if (device && transport?.isReady && this.s.relay.attachedTransport === transport) await transport.request('browser.control.state', { device_id: device.device_id, state }).catch(() => undefined);
    this.s.panel.broadcast();
  }

  /** Back to the default for the next scope; the stored choice stays in `storage.local`. */
  reset(): void {
    this.pauseReason = undefined;
    this.state = 'active';
    this.chosen = false;
  }
}
