/**
 * "Browser control" drawer: connection state, this browser's registration, the person's other
 * devices, the agents allowed to use this browser, and the form that allows one. Every change goes
 * through the service worker, which owns the relay connection; nothing here holds a secret.
 */
import { useEffect, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import type { Agent } from '@/api/schemas';
import type { PanelState } from '@/browser/panel-state';
import { deviceNameFor, platformOs } from '@/browser/device-name';
import type { Device, Grant } from '@/browser/protocol';
import type { BackgroundResponse, BrowserRequest } from '@/protocol/messages';
import { errorText, useI18n } from '@/shared/i18n';
import { IconClose } from '@/shared/icons';
import { ApprovalCards, ControlButtons, controlNotice, formatTime, HandoffCards } from './BrowserActivity';
import { PolicyScreen, SharedTabs, ShareTab, SignInAgain, TabLink, TurnOn, WorkspaceGate } from './CloudBrowser';
import { GrantForm } from './GrantForm';

type Call = (request: BrowserRequest) => Promise<BackgroundResponse>;

/** Default device name from the platform, e.g. "Chrome on Windows". */
const defaultDeviceName = async (): Promise<string> => deviceNameFor(await platformOs());

/** Current time, refreshed every 30 s so grant expiry labels stay honest while the drawer is open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function useRun(call: Call) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (request: BrowserRequest): Promise<BackgroundResponse | null> => {
    setBusy(true);
    setError(null);
    try {
      const response = await call(request);
      if (!response.ok) setError(response.code);
      return response;
    } catch {
      setError('internal_error');
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { error, busy, run };
}

function DeviceSection({ device, call }: { device: PanelState['device']; call: Call }) {
  const { t } = useI18n();
  const { error, busy, run } = useRun(call);
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [devices, setDevices] = useState<Device[] | null>(null);

  useEffect(() => {
    if (device) return;
    let live = true;
    void defaultDeviceName().then((value) => {
      if (live) setName((current) => current || value);
    });
    return () => {
      live = false;
    };
  }, [device]);

  const loadDevices = async () => {
    const response = await run({ type: 'browser.device.list' });
    if (response?.ok) setDevices(response.devices ?? []);
  };
  const revoke = async (deviceId: string) => {
    if (!window.confirm(t('browser.revokeDeviceConfirm'))) return;
    const response = await run({ type: 'browser.device.revoke', deviceId });
    if (response?.ok && devices) setDevices(devices.filter((item) => item.device_id !== deviceId));
  };

  return (
    <section className="browser-section" aria-label={t('browser.device')}>
      <span className="section-label">{t('browser.device')}</span>
      {device ? (
        renaming ? (
          <form
            className="browser-inline-form"
            onSubmit={(event) => {
              event.preventDefault();
              const next = name.trim();
              if (!next) return;
              void run({ type: 'browser.device.rename', deviceId: device.device_id, name: next }).then((response) => {
                if (response?.ok) setRenaming(false);
              });
            }}
          >
            <input className="input compact grow" aria-label={t('browser.deviceName')} value={name} maxLength={80} onChange={(event) => setName(event.target.value)} autoFocus />
            <button type="submit" className="btn small" disabled={busy || !name.trim()}>
              {t('browser.save')}
            </button>
          </form>
        ) : (
          <div className="browser-row">
            <span className="truncate grow" data-testid="browser-device-name">
              {device.name}
            </span>
            <button
              type="button"
              className="btn btn-ghost small"
              onClick={() => {
                setName(device.name);
                setRenaming(true);
              }}
            >
              {t('browser.rename')}
            </button>
            <button type="button" className="btn btn-ghost small text-danger" disabled={busy} onClick={() => void revoke(device.device_id)}>
              {t('browser.revokeDevice')}
            </button>
          </div>
        )
      ) : (
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            void run({ type: 'browser.enroll', name: name.trim() });
          }}
        >
          <label className="field">
            <span>{t('browser.deviceName')}</span>
            <input className="input compact" value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
          </label>
          <p className="muted small">{t('browser.enrollHint')}</p>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {t('browser.enroll')}
          </button>
        </form>
      )}
      {devices ? (
        <ul className="browser-list" aria-label={t('browser.devices')}>
          {devices
            .filter((item) => !item.revoked_at)
            .map((item) => (
              <li key={item.device_id} className="browser-row">
                <span className="truncate grow">
                  {item.name}
                  {item.device_id === device?.device_id ? <span className="badge">{t('browser.thisDevice')}</span> : null}
                </span>
                {item.online !== undefined ? <span className="muted small">{item.online ? t('browser.deviceOnline') : t('browser.deviceOffline')}</span> : null}
                <button type="button" className="btn btn-ghost small text-danger" disabled={busy} onClick={() => void revoke(item.device_id)}>
                  {t('browser.revokeDevice')}
                </button>
              </li>
            ))}
        </ul>
      ) : (
        <button type="button" className="link small browser-more" onClick={() => void loadDevices()}>
          {t('browser.showDevices')}
        </button>
      )}
      {error ? (
        <p className="field-error" role="alert">
          {errorText(t, error)}
        </p>
      ) : null}
    </section>
  );
}

function GrantList({ grants, agents, call }: { grants: Grant[]; agents: Agent[]; call: Call }) {
  const { t, locale } = useI18n();
  const { error, busy, run } = useRun(call);
  const now = useNow();
  const agentName = (id: string) => {
    const agent = agents.find((item) => item.id === id);
    return agent ? agent.name || agent.key : id;
  };
  const time = (iso: string) => formatTime(locale, iso);
  return (
    <section className="browser-section" aria-label={t('browser.grants')}>
      <span className="section-label">{t('browser.grants')}</span>
      {grants.length ? (
        <ul className="browser-list" data-testid="browser-grants">
          {grants.map((grant) => {
            const expired = Date.parse(grant.expires_at) <= now;
            return (
              <li key={grant.grant_id} className="browser-grant">
                <div className="browser-row">
                  <span className="grow truncate">{grant.agent_ids.map(agentName).join(', ')}</span>
                  {/* A shared tab is shared again instead; an expired grant cannot be extended. */}
                  {!grant.tab && !expired ? (
                    <button
                      type="button"
                      className="btn btn-ghost small"
                      disabled={busy}
                      title={t('browser.grant.extendHint')}
                      onClick={() => void run({ type: 'browser.grant.extend', grantId: grant.grant_id })}
                      data-testid="grant-extend"
                    >
                      {t('browser.grant.extend')}
                    </button>
                  ) : null}
                  <button type="button" className="btn btn-ghost small text-danger" disabled={busy} onClick={() => void run({ type: 'browser.grant.revoke', grantId: grant.grant_id })}>
                    {t('browser.grant.revoke')}
                  </button>
                </div>
                <span className="mono small browser-origins">{grant.origins.join(' ')}</span>
                <span className="muted small">
                  {grant.capabilities.includes('browser.control') ? t('browser.grant.control') : t('browser.grant.read')} ·{' '}
                  {expired ? t('browser.grant.expired') : t('browser.grant.until', { time: time(grant.expires_at) })}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="muted small">{t('browser.noGrants')}</p>
      )}
      {error ? (
        <p className="field-error" role="alert">
          {errorText(t, error)}
        </p>
      ) : null}
    </section>
  );
}

/** Advanced build only: the person's debugger opt-in for this browser session, and the Standard fallback. */
function AdvancedSection({ advanced, call }: { advanced: PanelState['advanced']; call: Call }) {
  const { t } = useI18n();
  const { error, busy, run } = useRun(call);
  if (!advanced.available) return null;
  const set = (next: { enabled: boolean; fallback: boolean }) => void run({ type: 'browser.advanced', ...next });
  return (
    <section className="browser-section" aria-label={t('browser.advanced.title')} data-testid="browser-advanced">
      <span className="section-label">{t('browser.advanced.title')}</span>
      <label className="browser-check">
        <input type="checkbox" checked={advanced.enabled} disabled={busy} onChange={(event) => set({ enabled: event.target.checked, fallback: advanced.fallback })} />
        <span>{t('browser.advanced.enable')}</span>
      </label>
      <p className="muted small">{t('browser.advanced.enableHint')}</p>
      <label className="browser-check">
        <input type="checkbox" checked={advanced.fallback} disabled={busy || !advanced.enabled} onChange={(event) => set({ enabled: advanced.enabled, fallback: event.target.checked })} />
        <span>{t('browser.advanced.fallback')}</span>
      </label>
      {advanced.enabled && advanced.attached > 0 ? (
        <p className="muted small" role="status" data-testid="browser-advanced-attached">
          {t('browser.advanced.attached', { count: advanced.attached })}
        </p>
      ) : null}
      {error ? (
        <p className="field-error" role="alert">
          {errorText(t, error)}
        </p>
      ) : null}
    </section>
  );
}

/** Tabs agents opened and still control: who, which site, until when. A click brings the tab to the front. */
function AgentTabs({ tabs, call }: { tabs: PanelState['tabs']; call: Call }) {
  const { t, locale } = useI18n();
  if (!tabs.length) return null;
  return (
    <section className="browser-section" aria-label={t('browser.tabs')}>
      <span className="section-label">{t('browser.tabs')}</span>
      <ul className="browser-list" data-testid="browser-tabs">
        {tabs.map((tab) => (
          <li key={tab.handle} className="browser-row small">
            <span className="browser-tab-marker" aria-hidden="true">
              AI
            </span>
            <TabLink tabId={tab.tabId} label={t('browser.tabs.open', { domain: tab.domain || tab.agentName || t('browser.tabs.agent') })} call={call}>
              {tab.agentName || t('browser.tabs.agent')}
              {tab.domain ? <span className="muted"> · {tab.domain}</span> : null}
            </TabLink>
            {tab.expiresAt ? <span className="muted">{t('browser.grant.until', { time: formatTime(locale, tab.expiresAt) })}</span> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Action checks (QGP): the person's choice for this connection and this workspace, and what the two
 * come to right now. Off by default; turning it on never loosens a grant, an approval or Pause/Stop.
 */
function ActionChecks({ qgp, advanced, call }: { qgp: PanelState['qgp']; advanced: PanelState['advanced']; call: Call }) {
  const { t } = useI18n();
  const { error, busy, run } = useRun(call);
  const levels = [
    { level: 'connection' as const, pref: qgp.connection },
    ...(qgp.workspace ? [{ level: 'workspace' as const, pref: qgp.workspace }] : []),
  ];
  return (
    <section className="browser-section" aria-label={t('browser.qgp.title')} data-testid="browser-qgp">
      <span className="section-label">{t('browser.qgp.title')}</span>
      <p className="muted small">{t('browser.qgp.intro')}</p>
      {levels.map(({ level, pref }) => {
        // A connection has nothing above it to inherit from: unset shows as Off.
        const modes = level === 'connection' ? (['off', 'observe', 'enforce'] as const) : (['inherit', 'off', 'observe', 'enforce'] as const);
        const visuals = level === 'connection' ? (['off', 'on'] as const) : (['inherit', 'off', 'on'] as const);
        const mode = level === 'connection' && pref.mode === 'inherit' ? 'off' : pref.mode;
        const visual = level === 'connection' && pref.visual === 'inherit' ? 'off' : pref.visual;
        return (
          <div key={level} className="stack" data-testid={`browser-qgp-${level}`}>
            <label className="field">
              <span className="small">{t(`browser.qgp.${level}`)}</span>
              <select className="input compact" value={mode} disabled={busy} data-testid={`browser-qgp-${level}-mode`} onChange={(event) => void run({ type: 'browser.qgp', level, mode: event.target.value as (typeof modes)[number] })}>
                {modes.map((value) => (
                  <option key={value} value={value}>
                    {t(`browser.qgp.mode.${value}`)}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="small">{t('browser.qgp.visual')}</span>
              <select className="input compact" value={visual} disabled={busy} data-testid={`browser-qgp-${level}-visual`} onChange={(event) => void run({ type: 'browser.qgp', level, visual: event.target.value as (typeof visuals)[number] })}>
                {visuals.map((value) => (
                  <option key={value} value={value}>
                    {t(`browser.qgp.visual.${value}`)}
                  </option>
                ))}
              </select>
            </label>
          </div>
        );
      })}
      {advanced.available ? <p className="muted small">{t('browser.qgp.visualHint')}</p> : null}
      <p className="small" role="status" data-testid="browser-qgp-now" data-activation={qgp.activation} data-enforcement={qgp.enforcement} data-strategy={qgp.strategy} data-negotiated={qgp.negotiated}>
        {qgp.activation === 'off' ? t('browser.qgp.now.off') : t(`browser.qgp.now.${qgp.enforcement}`)} ({t(`browser.qgp.source.${qgp.sources.activation}`)})
        {qgp.activation === 'on' ? ` ${qgp.strategy === 'dom_then_visual' ? t('browser.qgp.now.visual') : t('browser.qgp.now.dom')}` : ''}
      </p>
      {qgp.activation === 'on' && qgp.notes.includes('visual_needs_advanced') ? <p className="muted small">{t('browser.qgp.note.visual_needs_advanced')}</p> : null}
      {qgp.activation === 'on' && !qgp.negotiated ? (
        <p className="notice notice-warn" data-testid="browser-qgp-unsupported">
          {t('browser.qgp.unsupported')}
        </p>
      ) : null}
      {error ? (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** The last actions that ended in this browser, newest first. */
function Timeline({ timeline }: { timeline: PanelState['timeline'] }) {
  const { t, locale } = useI18n();
  if (!timeline.length) return null;
  const clock = (at: number) => {
    try {
      return new Intl.DateTimeFormat(locale, { timeStyle: 'medium' }).format(new Date(at));
    } catch {
      return '';
    }
  };
  return (
    <section className="browser-section" aria-label={t('browser.timeline')}>
      <span className="section-label">{t('browser.timeline')}</span>
      <ol className="browser-timeline" data-testid="browser-timeline">
        {timeline.map((entry) => (
          <li key={entry.id} className={entry.ok ? 'browser-timeline-item' : 'browser-timeline-item failed'}>
            <span className="muted mono">{clock(entry.at)}</span>
            <span className="grow truncate">
              {entry.agentName ? `${entry.agentName} · ` : ''}
              <span className="mono">{entry.action}</span>
              {entry.domain ? ` · ${entry.domain}` : ''}
            </span>
            {entry.check ? (
              // Two separate facts: whether the action ran, and whether its effect was confirmed.
              <>
                <span className={entry.ok ? 'muted' : 'text-danger'} data-testid="browser-timeline-executed">
                  {entry.ok ? t('browser.timeline.ran') : entry.check.execution === 'outcome_unknown' ? t('browser.timeline.unknown') : t('browser.timeline.failed', { code: entry.code ?? '' })}
                </span>
                <span className={entry.check.verdict === 'pass' ? 'muted' : 'text-danger'} data-testid="browser-timeline-verified" data-verdict={entry.check.verdict}>
                  {t(`browser.timeline.check.${entry.check.verdict}`)}
                </span>
              </>
            ) : (
              <span className={entry.ok ? 'muted' : 'text-danger'}>{entry.ok ? t('browser.timeline.ok') : t('browser.timeline.failed', { code: entry.code ?? '' })}</span>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

interface DrawerProps {
  /** Null until the service worker reported a state; the drawer then offers the switch, as it does while browser use is off. */
  state: PanelState | null;
  agents: Agent[];
  /** The agent of the current chat: the one a shared tab is shared with. */
  agent?: Agent;
  profileId: string;
  call: Call;
  onClose(): void;
  /** The active profile is a Dewee Cloud profile (known even while browser use is off and there is no state). */
  cloudProfile: boolean;
  onTurnOn(): void;
  onTurnOff(): void;
  /** The person finished a step an agent handed to them. */
  onHandoffDone?(): void;
}

/** Cloud errors that stop the relay until the person (or an admin) does something. */
function CloudBlocker({ error, profileId, call }: { error: string | undefined; profileId: string; call: Call }) {
  const { t } = useI18n();
  if (error === 'browser_disabled') return <WorkspaceGate call={call} />;
  if (error === 'browser_scope_required') return <SignInAgain profileId={profileId} />;
  if (error && ['browser_forbidden', 'workspace_required', 'admin_required', 'workspace_unavailable', 'membership_suspended', 'identity_unavailable'].includes(error))
    return (
      <p className="notice notice-error" role="alert">
        {errorText(t, error)}
      </p>
    );
  return null;
}

export function BrowserControlDrawer({ state, agents, agent, profileId, cloudProfile, call, onClose, onTurnOn, onTurnOff, onHandoffDone }: DrawerProps) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    panelRef.current?.querySelector<HTMLElement>('.browser-panel-head button')?.focus();
  }, []);

  const status = state ? t(`browser.status.${state.connection}`) : '';
  const cloud = state?.kind === 'cloud';
  return (
    <section ref={panelRef} className="browser-panel" aria-labelledby="browser-panel-title">
      <div className="session-list-head browser-panel-head">
        <span className="section-label" id="browser-panel-title">
          {t('browser.title')}
        </span>
        <button type="button" className="btn btn-ghost icon" aria-label={t('app.close')} title={`${t('app.close')} (Esc)`} onClick={onClose}>
          <IconClose />
        </button>
      </div>
      <div className="browser-scroll">
        {!state || state.mode === 'off' ? (
          <TurnOn cloud={cloudProfile} onTurnOn={onTurnOn} />
        ) : cloud && state.mode === 'policy' ? (
          <PolicyScreen call={call} onTurnOff={onTurnOff} />
        ) : state.mode === 'ready' ? (
          <>
            <div className="browser-row">
              <span className={`status-pill browser-status browser-status-${state.connection}`} role="status" data-testid="browser-status">
                {status}
              </span>
              <span className="grow" />
              <ControlButtons control={state.control} call={call} />
            </div>
            {state.error === 'permission_denied' || state.error === 'unauthorized' ? (
              <p className="notice notice-error" role="alert">
                {t('browser.refused')}
              </p>
            ) : null}
            {cloud ? <CloudBlocker error={state.error} profileId={profileId} call={call} /> : null}
            {state.error === 'failed_precondition' ? (
              <p className="notice notice-warn" role="alert">
                {t('error.failed_precondition')}
              </p>
            ) : null}
            {state.control !== 'active' ? (
              <p className="notice notice-warn" data-testid="browser-control-notice">
                {controlNotice(t, state)}
              </p>
            ) : null}
            <HandoffCards handoffs={state.handoffs} call={call} onDone={onHandoffDone} />
            <ApprovalCards approvals={state.approvals} call={call} />
            <SharedTabs shares={state.shares} call={call} />
            {/* One click for both modes: sharing registers this browser first when needed. */}
            {state.connection === 'connected' ? <ShareTab state={state} agent={agent} call={call} /> : null}
            <AgentTabs tabs={state.tabs} call={call} />
            <Timeline timeline={state.timeline} />
            {state.connection === 'connected' ? <ActionChecks qgp={state.qgp} advanced={state.advanced} call={call} /> : null}
            {state.connection === 'connected' && cloud ? (
              <>
                {state.device ? <DeviceSection device={state.device} call={call} /> : null}
                {/* Shown only in the Advanced build; the Gateway still decides what the workspace may use. */}
                {state.device ? <AdvancedSection advanced={state.advanced} call={call} /> : null}
                {state.device ? <GrantList grants={state.grants} agents={agents} call={call} /> : null}
              </>
            ) : null}
            {state.connection === 'connected' && !cloud ? (
              <>
                <DeviceSection device={state.device} call={call} />
                {state.device ? (
                  <>
                    <AdvancedSection advanced={state.advanced} call={call} />
                    <GrantList grants={state.grants} agents={agents} call={call} />
                    <GrantForm agents={agents} call={call} />
                  </>
                ) : null}
              </>
            ) : null}
            <button type="button" className="link small" onClick={onTurnOff} data-testid="browser-turn-off">
              {t('browser.cloud.turnOff')}
            </button>
          </>
        ) : (
          <div className="stack">
            <p className="notice">{cloud && state.mode === 'signed_out' ? t('browser.mode.signedOutCloud') : t(`browser.mode.${state.mode}`)}</p>
            {!cloud ? (
              <button type="button" className="btn" onClick={() => void browser.runtime.openOptionsPage()}>
                {t('browser.openSettings')}
              </button>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}
