/**
 * Editor for a plain-language policy: the conditions as free text (one per line), how much each
 * counts, and the verdicts with their percentage limits, icons and colours.
 */
import { useState } from 'react';
import { parsePolicyText } from '@/protocol/policy-text';
import { QUICK_ACTION_LIMITS as LIMITS } from '@/protocol/quick-action-limits';
import { policyRules, RULE_WEIGHTS, VERDICT_ICONS, VERDICT_TONES, type PolicyExecution, type RuleWeight, type Verdict } from '@/protocol/quick-actions';
import { useI18n } from '@/shared/i18n';
import { VerdictIcon } from './ActionIcon';

const linesOf = (text: string, max: number): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, max);

const percent = (value: string): number => Math.min(100, Math.max(0, Math.round(Number(value) || 0)));

export function PolicyRulesEditor({ policy, onChange }: { policy: PolicyExecution; onChange(next: PolicyExecution): void }) {
  const { t } = useI18n();
  const rules = policyRules(policy);
  const [dropped, setDropped] = useState(0);

  function onRulesText(text: string) {
    const parsed = parsePolicyText(text);
    setDropped(parsed.dropped);
    // A condition keeps its weight when its wording is unchanged, or when only wording changed and no line was added or removed.
    const byText = new Map(rules.map((rule) => [rule.text, rule.weight]));
    const sameCount = parsed.rules.length === rules.length;
    const next = parsed.rules.map((rule, index) => ({ ...rule, weight: byText.get(rule.text) ?? (sameCount ? rules[index]!.weight : 'medium') }));
    onChange({ ...policy, policyText: undefined, rules: next.length > 0 ? next : undefined });
  }

  const setVerdict = (index: number, patch: Partial<Verdict>) => onChange({ ...policy, verdicts: policy.verdicts.map((verdict, at) => (at === index ? { ...verdict, ...patch } : verdict)) });

  return (
    <div className="stack qa-policy">
      <label className="field">
        <span>{t('qa.policy.rules')}</span>
        <textarea className="input" rows={8} maxLength={LIMITS.policyText} defaultValue={rules.map((rule) => `- ${rule.text}`).join('\n')} onChange={(e) => onRulesText(e.target.value)} />
        <span className="muted small">{t('qa.policy.rules.hint', { max: LIMITS.policyRules })}</span>
        {dropped > 0 ? (
          <span className="small text-danger" role="alert">
            {t('qa.policy.dropped', { count: dropped, max: LIMITS.policyRules })}
          </span>
        ) : null}
      </label>

      {rules.length > 0 ? (
        <fieldset className="qa-fieldset">
          <legend>{t('qa.policy.weights')}</legend>
          <ol className="qa-rules">
            {rules.map((rule, index) => (
              <li key={`${index}-${rule.text}`}>
                <span className="small">{rule.text}</span>
                <select
                  className="input compact"
                  aria-label={t('qa.policy.weightOf', { rule: rule.text })}
                  value={rule.weight}
                  onChange={(e) => {
                    const weight = e.target.value as RuleWeight;
                    onChange({ ...policy, policyText: undefined, rules: rules.map((entry, at) => (at === index ? { ...entry, weight } : entry)) });
                  }}
                >
                  {RULE_WEIGHTS.map((weight) => (
                    <option key={weight} value={weight}>
                      {t(`qa.weight.${weight}`)}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ol>
        </fieldset>
      ) : null}

      <label className="field">
        <span>{t('qa.policy.metric')}</span>
        <input className="input" maxLength={LIMITS.label} value={policy.metricLabel} onChange={(e) => onChange({ ...policy, metricLabel: e.target.value })} />
        <span className="muted small">{t('qa.policy.metric.hint')}</span>
      </label>

      <fieldset className="qa-fieldset">
        <legend>{t('qa.policy.verdicts')}</legend>
        <p className="muted small">{t('qa.policy.verdicts.hint')}</p>
        <ul className="qa-verdicts">
          {policy.verdicts.map((verdict, index) => (
            <li key={index}>
              <input className="input compact qa-percent" type="number" min={0} max={100} aria-label={t('qa.verdict.upTo')} value={verdict.maxPercent} onChange={(e) => setVerdict(index, { maxPercent: percent(e.target.value) })} />
              <input className="input compact" maxLength={LIMITS.label} aria-label={t('qa.verdict.label')} placeholder={t('qa.verdict.label')} value={verdict.label} onChange={(e) => setVerdict(index, { label: e.target.value })} />
              <select className="input compact" aria-label={t('qa.verdict.icon')} value={verdict.icon} onChange={(e) => setVerdict(index, { icon: e.target.value as Verdict['icon'] })}>
                {VERDICT_ICONS.map((icon) => (
                  <option key={icon} value={icon}>
                    {icon}
                  </option>
                ))}
              </select>
              <select className="input compact" aria-label={t('qa.verdict.tone')} value={verdict.tone} onChange={(e) => setVerdict(index, { tone: e.target.value as Verdict['tone'] })}>
                {VERDICT_TONES.map((tone) => (
                  <option key={tone} value={tone}>
                    {t(`qa.tone.${tone}`)}
                  </option>
                ))}
              </select>
              <span className={`qa-verdict tone-${verdict.tone}`}>
                <VerdictIcon icon={verdict.icon} />
                {verdict.maxPercent}% {verdict.label}
              </span>
              <button
                type="button"
                className="btn small btn-ghost"
                disabled={policy.verdicts.length <= 1}
                aria-label={t('qa.verdict.remove', { label: verdict.label })}
                onClick={() => onChange({ ...policy, verdicts: policy.verdicts.filter((_, at) => at !== index) })}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="btn small"
          disabled={policy.verdicts.length >= LIMITS.verdicts}
          onClick={() => onChange({ ...policy, verdicts: [...policy.verdicts, { maxPercent: 100, label: '', icon: 'info', tone: 'neutral' }] })}
        >
          {t('qa.verdict.add')}
        </button>
      </fieldset>

      <label className="field">
        <span>{t('qa.policy.rubric')}</span>
        <textarea className="input" rows={4} defaultValue={policy.scoreRubric.join('\n')} onChange={(e) => onChange({ ...policy, scoreRubric: linesOf(e.target.value, LIMITS.rubricLevels) })} />
        <span className="muted small">{t('qa.policy.rubric.hint')}</span>
      </label>
    </div>
  );
}
