/**
 * Form for one quick action. It edits a draft and saves only what passes the action schema, so a
 * half-filled action never reaches storage.
 */
import { useState, type FormEvent } from 'react';
import { QUICK_ACTION_LIMITS as LIMITS } from '@/protocol/quick-action-limits';
import { blankExecution } from '@/protocol/quick-action-registry';
import {
  ACTION_CONTEXTS,
  ACTION_ICONS,
  ACTION_OUTPUTS,
  ACTION_TRIGGERS,
  customActionSchema,
  EXECUTION_KINDS,
  normalizeHostPattern,
  REPLACING_OUTPUTS,
  SITE_MODES,
  type ActionExecution,
  type ActionOutput,
  type ActionTrigger,
  type CustomAction,
  type ExecutionKind,
} from '@/protocol/quick-actions';
import { hasMessage, useI18n, type MessageKey, type Translate } from '@/shared/i18n';
import { ActionIcon } from './ActionIcon';
import { DecisionQuestionsEditor } from './DecisionQuestionsEditor';
import { AgentFields, GenerateFields } from './ExecutionFields';
import { PolicyRulesEditor } from './PolicyRulesEditor';

/** Where a new action of each kind shows its result, until the person picks something else. */
const DEFAULT_OUTPUT: Record<ExecutionKind, ActionOutput> = { quick_generate: 'popover', policy_decision: 'badge', decision: 'badge', memorize: 'toast', agent: 'sidepanel' };

/** The label of the field a schema issue points at, most specific first. */
const FIELD_LABELS: [prefix: string, label: MessageKey][] = [
  ['name', 'qa.form.name'],
  ['triggers', 'qa.form.triggers'],
  ['siteFilter', 'qa.form.hosts'],
  ['execution.promptTemplate', 'qa.form.prompt'],
  ['execution.systemHint', 'qa.form.systemHint'],
  ['execution.params', 'qa.form.params'],
  ['execution.rules', 'qa.policy.rules'],
  ['execution.scoreRubric', 'qa.policy.rubric'],
  ['execution.verdicts', 'qa.policy.verdicts'],
  ['execution.metricLabel', 'qa.policy.metric'],
  ['execution.questions', 'qa.kind.decision'],
  ['execution.agentKey', 'qa.form.agentKey'],
];

const blankToUndefined = (value: string | undefined): string | undefined => (value?.trim() ? value : undefined);

/** The draft as it would be stored: empty optional fields removed, hosts tidied, settings that do not apply cleared. */
function tidy(draft: CustomAction): CustomAction {
  let execution: ActionExecution = draft.execution;
  if (execution.kind === 'quick_generate') execution = { ...execution, systemHint: blankToUndefined(execution.systemHint) };
  if (execution.kind === 'memorize') execution = { ...execution, promptTemplate: blankToUndefined(execution.promptTemplate), agentKey: blankToUndefined(execution.agentKey) };
  if (execution.kind === 'agent') execution = { ...execution, agentKey: blankToUndefined(execution.agentKey) };
  const hosts = draft.siteFilter.mode === 'all' ? [] : [...new Set(draft.siteFilter.hosts.map(normalizeHostPattern).filter(Boolean))];
  return { ...draft, execution, siteFilter: { mode: draft.siteFilter.mode, hosts }, autoReplace: draft.autoReplace && REPLACING_OUTPUTS.includes(draft.output) };
}

/** What to tell the person about a draft that does not pass: known problems in words, the rest as field names. */
function problems(t: Translate, draft: CustomAction, questionsValid: boolean): { action?: CustomAction; errors: string[] } {
  if (!questionsValid) return { errors: [t('qa.error.duplicate_question')] };
  const parsed = customActionSchema.safeParse(tidy(draft));
  if (parsed.success) return { action: parsed.data, errors: [] };
  const errors = new Set<string>();
  const fields = new Set<string>();
  for (const issue of parsed.error.issues) {
    const known = `qa.error.${issue.message}`;
    if (issue.code === 'custom' && hasMessage(known)) {
      errors.add(t(known));
      continue;
    }
    const path = issue.path.join('.');
    const label = FIELD_LABELS.find(([prefix]) => path === prefix || path.startsWith(`${prefix}.`));
    fields.add(label ? t(label[1]) : path);
  }
  if (fields.size > 0) errors.add(t('qa.error.fields', { fields: [...fields].join(', ') }));
  return { errors: [...errors] };
}

function toggled<T>(list: readonly T[], value: T, on: boolean): T[] {
  return on ? [...new Set([...list, value])] : list.filter((entry) => entry !== value);
}

export function QuickActionForm({ initial, isNew, onSave, onCancel }: { initial: CustomAction; isNew: boolean; onSave(action: CustomAction): void; onCancel(): void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(initial);
  const [errors, setErrors] = useState<string[]>([]);
  const [questionsValid, setQuestionsValid] = useState(true);
  const { execution } = draft;
  const set = (patch: Partial<CustomAction>) => setDraft((current) => ({ ...current, ...patch }));
  const setExecution = (next: ActionExecution) => set({ execution: next });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const result = problems(t, draft, questionsValid);
    setErrors(result.errors);
    if (result.action) onSave(result.action);
  }

  return (
    <form className="panel stack qa-form" onSubmit={onSubmit} noValidate aria-label={isNew ? t('qa.form.new') : t('qa.form.edit', { name: initial.name })}>
      <strong>{isNew ? t('qa.form.new') : t('qa.form.edit', { name: initial.name })}</strong>
      <div className="qa-grid">
        <label className="field">
          <span>{t('qa.form.name')}</span>
          <input className="input" maxLength={LIMITS.name} value={draft.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label className="field">
          <span>{t('qa.form.icon')}</span>
          <span className="qa-inline">
            <span className="qa-icon">
              <ActionIcon icon={draft.icon} size={18} />
            </span>
            <select className="input" value={draft.icon} onChange={(e) => set({ icon: e.target.value as CustomAction['icon'] })}>
              {ACTION_ICONS.map((icon) => (
                <option key={icon} value={icon}>
                  {icon}
                </option>
              ))}
            </select>
          </span>
        </label>
      </div>

      <label className="field">
        <span>{t('qa.form.kind')}</span>
        <select
          className="input"
          value={execution.kind}
          onChange={(e) => {
            const kind = e.target.value as ExecutionKind;
            setQuestionsValid(true);
            set({ execution: blankExecution(kind), output: DEFAULT_OUTPUT[kind], autoReplace: false });
          }}
        >
          {EXECUTION_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {t(`qa.kind.${kind}`)}
            </option>
          ))}
        </select>
        <span className="muted small">{t(`qa.kind.${execution.kind}.hint`)}</span>
      </label>

      {execution.kind === 'quick_generate' ? <GenerateFields execution={execution} onChange={setExecution} /> : null}
      {execution.kind === 'policy_decision' ? <PolicyRulesEditor policy={execution} onChange={setExecution} /> : null}
      {execution.kind === 'decision' ? (
        <DecisionQuestionsEditor
          questions={execution.questions}
          onChange={(questions, valid) => {
            setQuestionsValid(valid);
            setExecution({ kind: 'decision', questions });
          }}
        />
      ) : null}
      {execution.kind === 'memorize' || execution.kind === 'agent' ? <AgentFields execution={execution} onChange={setExecution} /> : null}

      <fieldset className="qa-fieldset">
        <legend>{t('qa.form.triggers')}</legend>
        <div className="qa-checks">
          {ACTION_TRIGGERS.map((trigger: ActionTrigger) => (
            <label key={trigger} className="checkbox">
              <input type="checkbox" checked={draft.triggers.includes(trigger)} onChange={(e) => set({ triggers: toggled(draft.triggers, trigger, e.target.checked) })} />
              <span>{t(`qa.trigger.${trigger}`)}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="qa-fieldset">
        <legend>{t('qa.form.context')}</legend>
        <p className="muted small">{t('qa.form.context.hint')}</p>
        <div className="qa-checks">
          {ACTION_CONTEXTS.map((key) => (
            <label key={key} className="checkbox">
              <input type="checkbox" checked={draft.context[key] === true} onChange={(e) => set({ context: { ...draft.context, [key]: e.target.checked || undefined } })} />
              <span>{t(`qa.context.${key}`)}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="qa-grid">
        <label className="field">
          <span>{t('qa.form.output')}</span>
          <select className="input" value={draft.output} onChange={(e) => set({ output: e.target.value as ActionOutput })}>
            {ACTION_OUTPUTS.map((output) => (
              <option key={output} value={output}>
                {t(`qa.output.${output}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t('qa.form.sites')}</span>
          <select className="input" value={draft.siteFilter.mode} onChange={(e) => set({ siteFilter: { ...draft.siteFilter, mode: e.target.value as CustomAction['siteFilter']['mode'] } })}>
            {SITE_MODES.map((mode) => (
              <option key={mode} value={mode}>
                {t(`qa.site.${mode}`)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {draft.siteFilter.mode !== 'all' ? (
        <label className="field">
          <span>{t('qa.form.hosts')}</span>
          <textarea
            className="input mono"
            rows={3}
            defaultValue={draft.siteFilter.hosts.join('\n')}
            onChange={(e) => {
              const hosts = e.target.value
                .split('\n')
                .map((host) => host.trim())
                .filter(Boolean)
                .slice(0, LIMITS.hosts);
              set({ siteFilter: { ...draft.siteFilter, hosts } });
            }}
          />
          <span className="muted small">{t('qa.form.hosts.hint')}</span>
        </label>
      ) : null}

      {REPLACING_OUTPUTS.includes(draft.output) ? (
        <label className="checkbox">
          <input type="checkbox" checked={draft.autoReplace} onChange={(e) => set({ autoReplace: e.target.checked })} />
          <span>
            <span className="block">{t('qa.form.autoReplace')}</span>
            <span className="muted small block">{t('qa.form.autoReplace.hint')}</span>
          </span>
        </label>
      ) : null}
      <label className="checkbox">
        <input type="checkbox" checked={draft.pinned} onChange={(e) => set({ pinned: e.target.checked })} />
        <span>{t('qa.form.pinned')}</span>
      </label>

      {errors.length > 0 ? (
        <ul className="qa-errors text-danger small" role="alert">
          {errors.map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      ) : null}
      <div className="qa-inline">
        <button type="submit" className="btn btn-primary">
          {t('qa.form.save')}
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          {t('app.cancel')}
        </button>
      </div>
    </form>
  );
}
