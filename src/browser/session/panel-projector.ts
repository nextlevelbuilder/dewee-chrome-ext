/**
 * What the person sees of the session: the `PanelState` pushed to every open side panel, and the
 * toolbar badge, tab group and in-page indicator on tabs an agent controls. It holds no secret and no
 * page content: the current action, the tabs, a short timeline of finished actions.
 */
import type { Activity, IndicatorHooks } from '../executor';
import { BROWSER_PORT, HANDOFF_REASONS, type HandoffReason, type PanelState } from '../panel-state';
import { grantExpired } from '../policy';
import { ACTION_CLASS, type BrowserCommand, type BrowserErrorCode } from '../protocol';
import type { QgpReport } from '../qgp/contract';
import { resolveQgpPolicy } from '../qgp/policy';
import { prefersVietnamese, TabMarker, type ActionApi } from '../tab-marker';
import { chromePresenceApi, type PresenceTab, TabPresence } from '../tab-presence';
import { hostOf, type PanelPort, type SessionContext } from './context';

const TIMELINE_MAX = 20;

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

export class PanelProjector {
  private readonly ports = new Set<PanelPort>();
  private readonly activities = new Map<string, Activity>();
  /** Activities that just ended, kept until the runner reports their outcome (timeline). */
  private readonly ended = new Map<string, Activity>();
  /** Per owned tab: the agent and site of its last command, for the panel's tab list. */
  readonly tabMeta = new Map<string, { agentName: string; domain: string }>();
  private timeline: PanelState['timeline'] = [];
  /** Per owned tab: the step its agent could not do and left to the person. */
  private readonly handoffs = new Map<string, { id: string; agentName: string; domain: string; reason: HandoffReason }>();
  private readonly marker: TabMarker | null;
  private readonly presence: TabPresence | null;

  constructor(private readonly s: SessionContext) {
    const action = s.deps.action === undefined ? chromeAction() : s.deps.action;
    this.marker = action ? new TabMarker(action, 'Open Dewee', () => prefersVietnamese(this.s.locale)) : null;
    const presence = s.deps.presence === undefined ? chromePresenceApi() : s.deps.presence;
    this.presence = presence ? new TabPresence(presence, () => prefersVietnamese(this.s.locale)) : null;
  }

  connect(port: PanelPort): void {
    if (port.name !== BROWSER_PORT) return;
    this.ports.add(port);
    this.s.approvals.panelOpened();
    port.onDisconnect.addListener(() => {
      this.ports.delete(port);
      this.s.approvals.panelClosed();
    });
    this.post(port);
  }

  /** A command started or stopped running in a tab. */
  onActivity(activity: Activity, running: boolean): void {
    if (running) {
      this.activities.set(activity.commandId, { ...activity });
      if (activity.tab) this.tabMeta.set(activity.tab, { agentName: activity.agentName, domain: activity.domain });
    } else {
      this.activities.delete(activity.commandId);
      this.ended.set(activity.commandId, { ...activity });
      if (this.ended.size > 50) this.ended.delete(this.ended.keys().next().value as string);
    }
    this.broadcast();
  }

  /** The runner reported how a command ended: it goes on the timeline. */
  onFinished(command: BrowserCommand, outcome: { ok: true } | { ok: false; code: BrowserErrorCode }, report?: QgpReport): void {
    const activity = this.ended.get(command.command_id);
    this.ended.delete(command.command_id);
    const handle = activity?.tab;
    if (handle) {
      const reason = outcome.ok ? undefined : HANDOFF_REASONS.find((code) => code === (outcome.code as string));
      if (reason) this.handoffs.set(handle, { id: command.command_id, agentName: activity.agentName, domain: activity.domain, reason });
      // The agent acted in the tab again: the step is behind it.
      else if (outcome.ok && ACTION_CLASS[command.action] === 'interact') this.handoffs.delete(handle);
    }
    this.timeline = [
      {
        id: command.command_id,
        at: this.s.now(),
        agentName: activity?.agentName ?? command.agent_name ?? '',
        action: command.action,
        domain: activity?.domain ?? '',
        ok: outcome.ok,
        ...(outcome.ok ? {} : { code: outcome.code }),
        // Said apart from `ok`: an action that ran is not an action whose effect was confirmed.
        ...(report ? { check: { execution: report.execution, verdict: report.verdict } } : {}),
      },
      ...this.timeline,
    ].slice(0, TIMELINE_MAX);
    this.broadcast();
  }

  /** The agent no longer has this tab: nothing about it stays on screen. */
  forgetTab(handle: string): void {
    this.tabMeta.delete(handle);
    this.handoffs.delete(handle);
  }

  /** The person finished the step. */
  finishHandoff(id: string): boolean {
    for (const [handle, handoff] of this.handoffs) {
      if (handoff.id !== id) continue;
      this.handoffs.delete(handle);
      this.broadcast();
      return true;
    }
    return false;
  }

  onPageLoaded(tabId: number): void {
    this.presence?.onPageLoaded(tabId);
  }

  /** What running a command needs of the in-page indicator (Watch mode, hiding it for a screenshot). */
  readonly indicator: IndicatorHooks = {
    watch: () => (this.presence && this.s.indicator.mode === 'watch' ? { highlightMs: this.s.indicator.highlightMs } : null),
    point: (tabId, box, ms, cursor) => this.presence?.point(tabId, box, ms, cursor),
    conceal: (tabId, on) => this.presence?.conceal(tabId, on) ?? Promise.resolve(),
  };

  state(): PanelState {
    const { relay, grants, control, cdp, router, tabs } = this.s;
    return {
      mode: this.s.mode,
      kind: this.s.kind,
      connection: this.s.mode === 'ready' ? relay.connection : 'offline',
      error: relay.error,
      device: this.s.device ? { ...this.s.device } : null,
      grants: [...grants.live.values()],
      control: control.state,
      ...(control.state === 'paused' && control.pauseReason ? { pauseReason: control.pauseReason } : {}),
      activities: [...this.activities.values()].map((activity) => {
        const grant = grants.live.get(activity.grantId);
        const tab = activity.tab ? tabs.get(activity.tab) : undefined;
        return {
          id: activity.commandId,
          agentName: activity.agentName,
          channel: activity.channel,
          domain: activity.domain,
          action: activity.action,
          tabId: tab && !tab.closed ? tab.tabId : null,
          origins: grant ? [...grant.origins] : [],
          expiresAt: grant?.expires_at ?? null,
        };
      }),
      advanced: {
        available: router.advancedAvailable,
        enabled: cdp.prefs.enabled,
        fallback: cdp.prefs.fallback,
        attached: router.attachedTabs.length,
      },
      // Shared tabs are listed under shares.
      tabs: tabs
        .all()
        .filter((tab) => !tab.shared)
        .map((tab) => ({
          handle: tab.handle,
          tabId: tab.tabId,
          agentName: this.tabMeta.get(tab.handle)?.agentName ?? '',
          domain: this.tabMeta.get(tab.handle)?.domain ?? '',
          expiresAt: grants.live.get(tab.grantId)?.expires_at ?? null,
        })),
      shares: tabs
        .all()
        .filter((tab) => tab.shared && grants.live.has(tab.grantId))
        .map((tab) => ({
          grantId: tab.grantId,
          tabId: tab.tabId,
          agentName: this.tabMeta.get(tab.handle)?.agentName ?? '',
          domain: this.tabMeta.get(tab.handle)?.domain || hostOf(grants.live.get(tab.grantId)?.origins[0]),
          expiresAt: grants.live.get(tab.grantId)?.expires_at ?? null,
        })),
      timeline: this.timeline.map((entry) => ({ ...entry })),
      qgp: this.qgp(),
      handoffs: [...this.handoffs].flatMap(([handle, handoff]) => {
        const tab = tabs.get(handle);
        return tab && !tab.closed ? [{ ...handoff, tabId: tab.tabId }] : [];
      }),
      approvals: this.s.approvals.pending,
    };
  }

  private qgp(): PanelState['qgp'] {
    const { qgpLevels, qgpWorkspace, router, cdp, relay } = this.s;
    const level = (stored: { mode?: string; visual?: string } | undefined) => ({ mode: 'inherit', visual: 'inherit', ...stored }) as PanelState['qgp']['connection'];
    // Resolved again here so the note about Advanced mode follows the debugger switch at once.
    const policy = resolveQgpPolicy(qgpLevels, router.advancedAvailable && cdp.prefs.enabled);
    return {
      connection: level(qgpLevels.connection),
      workspace: qgpWorkspace ? level(qgpLevels.workspace) : null,
      activation: policy.activation,
      enforcement: policy.enforcement,
      strategy: policy.strategy,
      sources: policy.sources,
      notes: policy.notes,
      negotiated: relay.qgpContract && policy.activation === 'on',
    };
  }

  /** Something the person sees changed: every open side panel and every in-page indicator follows. */
  broadcast(): void {
    this.markTabs();
    for (const port of this.ports) this.post(port);
  }

  private post(port: PanelPort): void {
    try {
      port.postMessage({ type: 'browser.state', state: this.state() });
    } catch {
      this.ports.delete(port);
    }
  }

  /** The toolbar badge, the tab group and the in-page indicator on every tab an agent controls under a live grant. */
  markTabs(): void {
    const now = this.s.now();
    const marked = new Map<number, string>();
    const present = new Map<number, PresenceTab>();
    const running = new Map<string, Activity>();
    for (const activity of this.activities.values()) if (activity.tab) running.set(activity.tab, activity);
    for (const tab of this.s.tabs.all()) {
      const grant = this.s.grants.live.get(tab.grantId);
      if (!grant || grantExpired(grant, now)) continue;
      const agentName = this.tabMeta.get(tab.handle)?.agentName ?? '';
      const activity = running.get(tab.handle);
      marked.set(tab.tabId, agentName);
      present.set(tab.tabId, { agentName, shared: Boolean(tab.shared), origins: [...grant.origins], ...(activity ? { action: { name: activity.action, target: activity.target } } : {}) });
    }
    this.marker?.sync(marked);
    const { control } = this.s;
    this.presence?.sync(present, { control: control.state, takeover: control.state === 'paused' && control.pauseReason === 'takeover', prefs: this.s.indicator });
  }

  /** Nothing of the stopped profile stays on screen. */
  reset(): void {
    this.activities.clear();
    this.ended.clear();
    this.tabMeta.clear();
    this.handoffs.clear();
    this.timeline = [];
  }
}
