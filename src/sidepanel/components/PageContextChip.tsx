/**
 * The line above the composer that says which page, if any, goes with the next message, and lets
 * the person look at exactly what would be sent, take it off, or decide about the site. Page text
 * is shown as plain text only, never as HTML.
 */
import { useState } from 'react';
import { useI18n } from '@/shared/i18n';
import type { PageContextControls } from '../use-page-context';

export function PageContextChip({ controls, onTurnOn }: { controls: PageContextControls; onTurnOn(): void }) {
  const { t } = useI18n();
  const { view } = controls;
  const [open, setOpen] = useState(false);
  const [denied, setDenied] = useState(false);

  const allowSite = () => {
    setDenied(false);
    void controls.allowSite().then((granted) => setDenied(!granted));
  };
  const allowButton = (host: string) => (
    <button type="button" className="link small" onClick={allowSite}>
      {t('pageContext.alwaysSite', { host })}
    </button>
  );
  const deniedNote = denied ? (
    <span className="small text-danger" role="alert">
      {t('pageContext.siteDenied')}
    </span>
  ) : null;

  if (view.kind === 'off') {
    return (
      <div className="page-context" data-testid="page-context" data-state="off">
        <button type="button" className="link small" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {t('pageContext.offer')}
        </button>
        {open ? (
          <div className="page-context-detail">
            <p className="muted small">{t('pageContext.explain')}</p>
            <button
              type="button"
              className="btn small"
              onClick={() => {
                // This click is the person choosing the tab in front.
                controls.arm();
                setOpen(false);
                onTurnOn();
              }}
            >
              {t('pageContext.turnOn')}
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  if (view.kind !== 'ready') {
    const host = 'host' in view ? view.host : '';
    return (
      <div className="page-context" data-testid="page-context" data-state={view.kind} role="status">
        <span className="muted small">{t(`pageContext.${view.kind}`, { host })}</span>
        {view.kind === 'ask' ? (
          <>
            <button type="button" className="link small" onClick={controls.choosePage}>
              {t('pageContext.usePage')}
            </button>
            {view.canAllowSite ? allowButton(view.host) : null}
          </>
        ) : null}
        {view.kind === 'no_access' || view.kind === 'failed' ? (
          <button type="button" className="link small" onClick={controls.refresh}>
            {t('pageContext.checkAgain')}
          </button>
        ) : null}
        {deniedNote}
      </div>
    );
  }

  const { envelope, attached, host } = view;
  const title = envelope.title || host;
  return (
    <div className="page-context" data-testid="page-context" data-state={attached ? 'ready' : 'detached'}>
      <div className="page-context-row">
        <span className={attached ? 'page-context-label truncate' : 'page-context-label truncate muted'} title={`${title} — ${host}`}>
          {attached ? t('pageContext.attached', { title, host }) : t('pageContext.detached')}
        </span>
        {attached && envelope.content?.truncated ? <span className="muted small">{t('pageContext.truncated')}</span> : null}
        <span className="grow" />
        {attached ? (
          <button type="button" className="link small" aria-expanded={open} aria-controls="page-context-preview" onClick={() => setOpen((v) => !v)}>
            {t(open ? 'pageContext.hidePreview' : 'pageContext.preview')}
          </button>
        ) : null}
        <button type="button" className="link small" onClick={() => controls.setAttached(!attached)}>
          {t(attached ? 'pageContext.remove' : 'pageContext.attach')}
        </button>
      </div>
      {attached && open ? (
        <div className="page-context-detail" id="page-context-preview">
          <p className="muted small">{t('pageContext.previewNote')}</p>
          <dl className="page-context-fields small">
            <dt>{t('pageContext.field.url')}</dt>
            <dd className="break">{envelope.url}</dd>
            {envelope.title ? (
              <>
                <dt>{t('pageContext.field.title')}</dt>
                <dd>{envelope.title}</dd>
              </>
            ) : null}
            {envelope.description ? (
              <>
                <dt>{t('pageContext.field.description')}</dt>
                <dd>{envelope.description}</dd>
              </>
            ) : null}
          </dl>
          {envelope.selection ? (
            <>
              <p className="small">{t('pageContext.field.selection')}</p>
              <pre className="detail-text">{envelope.selection}</pre>
            </>
          ) : null}
          {envelope.content?.text ? (
            <>
              <p className="small">{t('pageContext.field.content')}</p>
              <pre className="detail-text page-context-text">{envelope.content.text}</pre>
            </>
          ) : null}
          <div className="page-context-row">
            {view.siteAllowed ? (
              <button type="button" className="link small" onClick={controls.forgetSite}>
                {t('pageContext.forgetSite', { host })}
              </button>
            ) : view.canAllowSite ? (
              allowButton(host)
            ) : null}
            {deniedNote}
          </div>
        </div>
      ) : null}
    </div>
  );
}
