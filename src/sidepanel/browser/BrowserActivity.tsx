/**
 * What agents are doing in this browser right now (one line per running command), with
 * Pause/Resume/Stop always one click away, the approval cards for risky actions and the hand-off
 * cards for steps only the person can do. Nothing is approved unless the person clicks "Allow
 * once"; closing the panel denies (the service worker does that when the port goes away).
 */
import type { PanelState } from '@/browser/panel-state';
import type { BackgroundResponse, BrowserRequest } from '@/protocol/messages';
import { hasMessage, useI18n, type Translate } from '@/shared/i18n';
import { IconPause, IconPlay, IconStop } from '@/shared/icons';
import { SharedTabs, TabLink } from './CloudBrowser';

type Call = (request: BrowserRequest) => Promise<BackgroundResponse>;

/** Short local date and time; the raw value when it cannot be read. */
export function formatTime(locale: string, value: string | number): string {
  try {
    return new Intl.DateTimeFormat(locale, { timeStyle: 'short', dateStyle: 'short' }).format(new Date(value));
  } catch {
    return String(value);
  }
}

/** The notice for a paused or stopped device; a pause the extension made on takeover says why. */
export function controlNotice(t: Translate, state: Pick<PanelState, 'control' | 'pauseReason'>): string {
  if (state.control === 'stopped') return t('browser.control.stopped');
  if (state.control === 'paused') return state.pauseReason === 'takeover' ? t('browser.control.takeover') : t('browser.control.paused');
  return '';
}

export function ControlButtons({ control, call }: { control: PanelState['control']; call: Call }) {
  const { t } = useI18n();
  return (
    <div className="browser-control-buttons">
      {control === 'active' ? (
        <button type="button" className="btn btn-ghost small" onClick={() => void call({ type: 'browser.control', state: 'paused' })}>
          <IconPause size={14} /> {t('browser.control.pause')}
        </button>
      ) : (
        <button type="button" className="btn btn-ghost small" onClick={() => void call({ type: 'browser.control', state: 'active' })}>
          <IconPlay size={14} /> {t('browser.control.resume')}
        </button>
      )}
      {control !== 'stopped' ? (
        <button type="button" className="btn btn-ghost small text-danger" onClick={() => void call({ type: 'browser.control', state: 'stopped' })}>
          <IconStop size={12} /> {t('browser.control.stop')}
        </button>
      ) : null}
    </div>
  );
}

type Receipt = NonNullable<PanelState['approvals'][number]['recipe']>;

/** One step of a recipe as its receipt says it. Everything in it is plain text. */
export function receiptStepText(t: Translate, step: Receipt['steps'][number]): string {
  const vars = { role: step.role ?? '', name: step.name ?? '', param: step.param ?? '', key: step.key ?? '' };
  const text = step.action === 'type' && step.submit ? t('recipe.step.typeSubmit', vars) : t(`recipe.step.${step.action}`, vars);
  return step.preview ? `${text} ${t('recipe.step.preview', { preview: step.preview })}` : text;
}

/** The Recipe Receipt: every step that will run, in order, before the person allows the first one. */
function RecipeSteps({ recipe }: { recipe: Receipt }) {
  const { t } = useI18n();
  return (
    <>
      <ol className="recipe-steps small" data-testid="recipe-receipt" aria-label={t('recipe.steps')}>
        {recipe.steps.map((step, index) => (
          // A receipt never changes once shown.
          <li key={index}>{receiptStepText(t, step)}</li>
        ))}
      </ol>
      <p className="muted small">{t('recipe.receiptHint')}</p>
    </>
  );
}

export function ApprovalCards({ approvals, call }: { approvals: PanelState['approvals']; call: Call }) {
  const { t } = useI18n();
  if (!approvals.length) return null;
  return (
    <ul className="browser-approvals" aria-label={t('browser.approval.title')}>
      {approvals.map((approval) => (
        <li key={approval.id} className="action-card status-pending browser-approval" data-testid="browser-approval">
          <div className="action-card-head">
            <h3>{t('browser.approval.title')}</h3>
          </div>
          <p className="action-card-body">
            {t(`browser.approval.${approval.action}`, { agent: approval.agentName, target: approval.target || t(approval.recipe ? 'browser.approval.unnamedRecipe' : 'browser.approval.unnamed'), domain: approval.domain })}
            {approval.channel ? ` ${t('browser.approval.via', { channel: approval.channel })}` : ''}
          </p>
          {approval.preview !== undefined ? (
            <blockquote className="browser-approval-preview small" data-testid="browser-approval-preview">
              <span className="muted">{t(approval.action === 'select' ? 'browser.approval.previewSelect' : 'browser.approval.preview')}</span> {approval.preview || t('browser.approval.previewEmpty')}
            </blockquote>
          ) : null}
          {approval.recipe ? <RecipeSteps recipe={approval.recipe} /> : null}
          <p className="muted small">{t('browser.approval.hint')}</p>
          <div className="card-actions">
            <button type="button" className="btn btn-primary small" onClick={() => void call({ type: 'browser.approval', id: approval.id, approve: true })}>
              {t('browser.approval.allow')}
            </button>
            <button type="button" className="btn small" onClick={() => void call({ type: 'browser.approval', id: approval.id, approve: false })}>
              {t('browser.approval.deny')}
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * A step the agent could not do (a sign-in, a CAPTCHA, a code, a password or payment field): the
 * person opens the tab, does it, and says so. "Continue" hands control back to the agent; nothing
 * the person typed in the page is read by the panel.
 */
export function HandoffCards({ handoffs, call, onDone }: { handoffs: PanelState['handoffs']; call: Call; onDone?(): void }) {
  const { t } = useI18n();
  if (!handoffs.length) return null;
  const done = async (id: string) => {
    const response = await call({ type: 'browser.handoff.done', id });
    if (response.ok) onDone?.();
  };
  return (
    <ul className="browser-approvals" aria-label={t('browser.handoff.title')}>
      {handoffs.map((handoff) => (
        <li key={handoff.id} className="action-card status-pending browser-approval" role="alert" data-testid="browser-handoff">
          <div className="action-card-head">
            <h3>{t('browser.handoff.title')}</h3>
          </div>
          <p className="action-card-body">{t(`browser.handoff.${handoff.reason}`, { agent: handoff.agentName || t('browser.tabs.agent'), domain: handoff.domain })}</p>
          <p className="muted small">{t('browser.handoff.hint')}</p>
          <div className="card-actions">
            <button type="button" className="btn small" onClick={() => void call({ type: 'browser.tab.focus', tabId: handoff.tabId })}>
              {t('browser.handoff.open')}
            </button>
            <button type="button" className="btn btn-primary small" onClick={() => void done(handoff.id)}>
              {t('browser.handoff.done')}
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}

/** One running command: who, what and where, and the sites and time limit of its grant. */
function ActivityLine({ activity, call }: { activity: PanelState['activities'][number]; call: Call }) {
  const { t, locale } = useI18n();
  const actionKey = `browser.action.${activity.action}`;
  const text = t('browser.activity', {
    agent: activity.agentName,
    channel: activity.channel ? t('browser.activity.via', { channel: activity.channel }) : '',
    action: hasMessage(actionKey) ? t(actionKey) : activity.action,
    domain: activity.domain,
  });
  return (
    <li className="browser-activity-item">
      {activity.tabId !== null ? (
        <TabLink tabId={activity.tabId} label={t('browser.tabs.open', { domain: activity.domain })} call={call}>
          <span className="browser-activity-text small">{text}</span>
        </TabLink>
      ) : (
        <span className="browser-activity-text small">{text}</span>
      )}
      {activity.origins.length ? (
        <p className="browser-activity-scope muted small mono truncate" data-testid="browser-activity-scope">
          {t('browser.activity.scope', {
            origins: activity.origins.join(' '),
            until: activity.expiresAt ? t('browser.grant.until', { time: formatTime(locale, activity.expiresAt) }) : '',
          })}
        </p>
      ) : null}
    </li>
  );
}

/** The strip under the header: shown only while something is running, waiting for the person, paused or stopped. */
export function BrowserActivity({ state, call, onHandoffDone }: { state: PanelState; call: Call; onHandoffDone?(): void }) {
  const { t } = useI18n();
  if (state.mode !== 'ready') return null;
  const { activities, control, approvals, handoffs } = state;
  if (!activities.length && !approvals.length && !handoffs.length && !state.shares.length && control === 'active') return null;
  return (
    <section className="browser-activity" aria-label={t('browser.title')} data-testid="browser-activity">
      <div className="browser-activity-row">
        <div className="browser-activity-lines" role="status" aria-live="polite">
          {activities.length ? (
            <ul className="browser-activity-list" data-testid="browser-activities">
              {activities.map((activity) => (
                <ActivityLine key={activity.id} activity={activity} call={call} />
              ))}
            </ul>
          ) : (
            <p className="browser-activity-text small">{controlNotice(t, state)}</p>
          )}
        </div>
        <ControlButtons control={control} call={call} />
      </div>
      <HandoffCards handoffs={handoffs} call={call} onDone={onHandoffDone} />
      <SharedTabs shares={state.shares} call={call} />
      <ApprovalCards approvals={approvals} call={call} />
    </section>
  );
}
