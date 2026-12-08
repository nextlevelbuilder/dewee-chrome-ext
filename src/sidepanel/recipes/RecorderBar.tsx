/**
 * The workflow recorder above the composer: Record, Stop, then a review of every recorded step as
 * plain text before anything is saved. A step shows which control was used; for a field it shows a
 * parameter name the person can change, never what was typed, because that was never read.
 */
import { useState } from 'react';
import { isApiError } from '@/api/errors';
import { RECIPE_NAME_MAX } from '@/browser/protocol';
import type { RecipeDraft, RecordedStep } from '@/protocol/browser-recipes';
import { errorText, useI18n, type Translate } from '@/shared/i18n';
import { draftOf } from './recorded-steps';
import type { RecorderControls } from './use-recorder';

const hostOf = (origin: string | null) => {
  try {
    return origin ? new URL(origin).host : '';
  } catch {
    return '';
  }
};

export function recordedStepText(t: Translate, step: RecordedStep): string {
  const vars = { role: step.locator.role, name: step.locator.name };
  if (step.action === 'click') return t('recorder.step.click', vars);
  if (step.action === 'select') return t('recorder.step.select', vars);
  return step.submit ? t('recorder.step.typeSubmit', vars) : t('recorder.step.type', vars);
}

export function RecorderBar({ recorder, onSave }: { recorder: RecorderControls; onSave(draft: RecipeDraft): Promise<void> }) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [shortcut, setShortcut] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const host = hostOf(recorder.origin ?? recorder.available);
  const notice = recorder.notice ? (
    <span className="small muted" role="status">
      {t(`recorder.notice.${recorder.notice}`)}
    </span>
  ) : null;

  if (recorder.phase === 'idle') {
    return (
      <div className="recorder" data-testid="recorder" data-state="idle">
        {recorder.available ? (
          <button
            type="button"
            className="link small"
            onClick={() => {
              setSaved(null);
              void recorder.start();
            }}
          >
            {t('recorder.record', { host })}
          </button>
        ) : (
          <span className="small muted">{t('recorder.noTab')}</span>
        )}
        {saved ? (
          <span className="small" role="status">
            {t('recorder.saved', { shortcut: saved })}
          </span>
        ) : (
          notice
        )}
      </div>
    );
  }

  if (recorder.phase === 'recording') {
    return (
      <div className="recorder" data-testid="recorder" data-state="recording">
        <div className="recorder-row">
          <span className="recorder-dot" aria-hidden="true" />
          <span className="small grow" role="status">
            {t('recorder.recording', { host, count: recorder.steps.length })}
          </span>
          <button type="button" className="btn small" onClick={recorder.stop}>
            {t('recorder.stop')}
          </button>
        </div>
        <span className="small muted">{t('recorder.promise')}</span>
        {recorder.skipped ? <span className="small muted">{t('recorder.skipped', { count: recorder.skipped })}</span> : null}
      </div>
    );
  }

  const save = async () => {
    const built = draftOf({ name, shortcut, origin: recorder.origin ?? '', steps: recorder.steps });
    if (!built.ok) return setProblem(t(`recorder.problem.${built.problem}`));
    setProblem(null);
    setSaving(true);
    try {
      await onSave(built.draft);
      setSaved(built.draft.shortcut);
      setName('');
      setShortcut('');
      recorder.discard();
    } catch (error) {
      setProblem(errorText(t, isApiError(error) ? error.code : 'runtime_request_failed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="recorder recorder-review"
      data-testid="recorder"
      data-state="review"
      aria-label={t('recorder.review')}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <strong className="small">{t('recorder.reviewTitle', { host })}</strong>
      <span className="small muted">{t('recorder.reviewHint')}</span>
      {notice}
      {recorder.skipped ? <span className="small muted">{t('recorder.skipped', { count: recorder.skipped })}</span> : null}
      <ol className="recorder-steps">
        {recorder.steps.map((step, index) => (
          // Steps have no identity of their own; the list only changes by removing one.
          <li key={`${index}-${step.action}-${step.locator.name}`} className="recorder-step" data-testid="recorder-step">
            <span className="small">{recordedStepText(t, step)}</span>
            {step.action !== 'click' ? (
              <input
                className="input compact recorder-param"
                aria-label={t('recorder.param', { name: step.locator.name })}
                value={step.param}
                maxLength={40}
                spellCheck={false}
                onChange={(event) => recorder.rename(index, event.target.value)}
              />
            ) : null}{' '}
            <button type="button" className="link small" aria-label={t('recorder.remove', { n: index + 1 })} onClick={() => recorder.remove(index)}>
              {t('recorder.removeShort')}
            </button>
          </li>
        ))}
      </ol>
      <label className="small recorder-field">
        {t('recorder.name')}
        <input className="input compact" value={name} maxLength={RECIPE_NAME_MAX} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="small recorder-field">
        {t('recorder.shortcut')}
        <span className="recorder-shortcut">
          <span aria-hidden="true">/</span>
          <input className="input compact" aria-label={t('recorder.shortcut')} value={shortcut} maxLength={32} spellCheck={false} onChange={(event) => setShortcut(event.target.value.toLowerCase())} />
        </span>
      </label>
      {problem ? (
        <span className="small text-danger" role="alert">
          {problem}
        </span>
      ) : null}
      <div className="card-actions">
        <button type="submit" className="btn btn-primary small" disabled={saving || recorder.steps.length === 0}>
          {t('recorder.save')}
        </button>
        <button type="button" className="btn small" disabled={saving} onClick={recorder.discard}>
          {t('recorder.discard')}
        </button>
      </div>
    </form>
  );
}
