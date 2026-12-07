/** The fields of the three prompt-driven kinds of quick action: generate, memorize and ask an agent. */
import { useRef } from 'react';
import { QUICK_ACTION_LIMITS as LIMITS } from '@/protocol/quick-action-limits';
import { MODEL_TIERS, type ActionExecution, type ActionParam } from '@/protocol/quick-actions';
import { useI18n } from '@/shared/i18n';

type Generate = Extract<ActionExecution, { kind: 'quick_generate' }>;
type Memorize = Extract<ActionExecution, { kind: 'memorize' }>;
type Agent = Extract<ActionExecution, { kind: 'agent' }>;

const choices = (text: string): string[] => [
  ...new Set(
    text
      .split(',')
      .map((choice) => choice.trim())
      .filter(Boolean),
  ),
].slice(0, LIMITS.paramOptions);

function ParamRows({ params, onChange }: { params: ActionParam[]; onChange(next: ActionParam[]): void }) {
  const { t } = useI18n();
  const set = (index: number, patch: Partial<ActionParam>) => onChange(params.map((param, at) => (at === index ? { ...param, ...patch } : param)));

  function addParam() {
    let n = params.length + 1;
    while (params.some((param) => param.key === `option${n}`)) n += 1;
    onChange([...params, { key: `option${n}`, label: '', default: '' }]);
  }

  return (
    <fieldset className="qa-fieldset">
      <legend>{t('qa.form.params')}</legend>
      <p className="muted small">{t('qa.form.params.hint')}</p>
      <ul className="qa-params">
        {params.map((param, index) => (
          <li key={index}>
            <input className="input compact mono" aria-label={t('qa.param.key')} placeholder={t('qa.param.key')} maxLength={32} value={param.key} onChange={(e) => set(index, { key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} />
            <input className="input compact" aria-label={t('qa.param.label')} placeholder={t('qa.param.label')} maxLength={LIMITS.name} value={param.label} onChange={(e) => set(index, { label: e.target.value })} />
            <input
              // Remounted when a row is added or removed, so the typed list always belongs to this option.
              key={params.length}
              className="input compact"
              aria-label={t('qa.param.options')}
              placeholder={t('qa.param.options')}
              title={t('qa.param.options.hint')}
              defaultValue={param.options?.join(', ') ?? ''}
              onChange={(e) => {
                const options = choices(e.target.value);
                set(index, options.length > 0 ? { options, default: options.includes(param.default) ? param.default : options[0]! } : { options: undefined });
              }}
            />
            {param.options ? (
              <select className="input compact" aria-label={t('qa.param.default')} value={param.default} onChange={(e) => set(index, { default: e.target.value })}>
                {param.options.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            ) : (
              <input className="input compact" aria-label={t('qa.param.default')} placeholder={t('qa.param.default')} maxLength={LIMITS.paramValue} value={param.default} onChange={(e) => set(index, { default: e.target.value })} />
            )}
            <button type="button" className="btn small btn-ghost" aria-label={t('qa.param.remove', { key: param.key })} onClick={() => onChange(params.filter((_, at) => at !== index))}>
              ×
            </button>
          </li>
        ))}
      </ul>
      <div>
        <button type="button" className="btn small" disabled={params.length >= LIMITS.params} onClick={addParam}>
          {t('qa.param.add')}
        </button>
      </div>
    </fieldset>
  );
}

export function GenerateFields({ execution, onChange }: { execution: Generate; onChange(next: Generate): void }) {
  const { t } = useI18n();
  const prompt = useRef<HTMLTextAreaElement>(null);

  /** Puts the option's placeholder where the cursor is, or at the end. */
  function insert(key: string) {
    const field = prompt.current;
    const text = execution.promptTemplate;
    const start = field?.selectionStart ?? text.length;
    const end = field?.selectionEnd ?? start;
    onChange({ ...execution, promptTemplate: `${text.slice(0, start)}{{param.${key}}}${text.slice(end)}` });
    field?.focus();
  }

  return (
    <div className="stack">
      <label className="field">
        <span>{t('qa.form.prompt')}</span>
        <textarea ref={prompt} className="input" rows={5} maxLength={LIMITS.instruction} value={execution.promptTemplate} onChange={(e) => onChange({ ...execution, promptTemplate: e.target.value })} />
        <span className="muted small">{t('qa.form.prompt.hint')}</span>
      </label>
      {execution.params.some((param) => param.key) ? (
        <div className="qa-chips">
          <span className="muted small">{t('qa.form.insert')}</span>
          {execution.params
            .filter((param) => param.key)
            .map((param) => (
              <button key={param.key} type="button" className="qa-chip mono" onClick={() => insert(param.key)}>
                {`{{param.${param.key}}}`}
              </button>
            ))}
        </div>
      ) : null}
      <ParamRows params={execution.params} onChange={(params) => onChange({ ...execution, params })} />
      <label className="field">
        <span>{t('qa.form.systemHint')}</span>
        <textarea className="input" rows={2} maxLength={LIMITS.systemHint} value={execution.systemHint ?? ''} onChange={(e) => onChange({ ...execution, systemHint: e.target.value })} />
      </label>
      <label className="field">
        <span>{t('qa.form.modelTier')}</span>
        <select className="input" value={execution.modelTier} onChange={(e) => onChange({ ...execution, modelTier: e.target.value as Generate['modelTier'] })}>
          {MODEL_TIERS.map((tier) => (
            <option key={tier} value={tier}>
              {t(`qa.tier.${tier}`)}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

export function AgentFields<T extends Memorize | Agent>({ execution, onChange }: { execution: T; onChange(next: T): void }) {
  const { t } = useI18n();
  return (
    <div className="stack">
      <label className="field">
        <span>{t('qa.form.note')}</span>
        <textarea className="input" rows={3} maxLength={LIMITS.instruction} value={execution.promptTemplate ?? ''} onChange={(e) => onChange({ ...execution, promptTemplate: e.target.value })} />
      </label>
      <label className="field">
        <span>{t('qa.form.agentKey')}</span>
        <input className="input mono" maxLength={100} value={execution.agentKey ?? ''} onChange={(e) => onChange({ ...execution, agentKey: e.target.value.trim() })} />
        <span className="muted small">{t('qa.form.agentKey.hint')}</span>
      </label>
      {execution.kind === 'agent' ? (
        <label className="checkbox">
          <input type="checkbox" checked={execution.openSidePanel} onChange={(e) => onChange({ ...execution, openSidePanel: e.target.checked })} />
          <span>{t('qa.form.openSidePanel')}</span>
        </label>
      ) : null}
    </div>
  );
}
