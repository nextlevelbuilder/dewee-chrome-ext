/**
 * Editor for a direct System One decision: yes/no, choice and score questions. The list is kept in
 * order here and handed up as the id → question map the Gateway takes.
 */
import { useState } from 'react';
import { QUICK_ACTION_LIMITS as LIMITS } from '@/protocol/quick-action-limits';
import { QUESTION_TYPES, type DecisionQuestion, type DecisionQuestions } from '@/protocol/quick-actions';
import { useI18n } from '@/shared/i18n';

interface Row {
  id: string;
  question: DecisionQuestion;
}

function blankQuestion(type: DecisionQuestion['type']): DecisionQuestion {
  return type === 'noul' ? { type, instructions: '', criteria: { true: '', false: '' } } : { type, instructions: '', criteria: [] };
}

const linesOf = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, LIMITS.questionOptions);

export function DecisionQuestionsEditor({ questions, onChange }: { questions: DecisionQuestions; onChange(next: DecisionQuestions, valid: boolean): void }) {
  const { t } = useI18n();
  const [rows, setRows] = useState<Row[]>(() => Object.entries(questions).map(([id, question]) => ({ id, question })));
  const duplicate = new Set(rows.map((row) => row.id)).size !== rows.length;

  function commit(next: Row[]) {
    setRows(next);
    onChange(Object.fromEntries(next.map((row) => [row.id, row.question])), new Set(next.map((row) => row.id)).size === next.length);
  }
  const setRow = (index: number, patch: Partial<Row>) => commit(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)));
  const setQuestion = (index: number, question: DecisionQuestion) => setRow(index, { question });

  function addRow() {
    let n = rows.length + 1;
    while (rows.some((row) => row.id === `q${n}`)) n += 1;
    commit([...rows, { id: `q${n}`, question: blankQuestion('noul') }]);
  }

  return (
    <div className="stack">
      <p className="muted small">{t('qa.decision.hint', { max: LIMITS.questions })}</p>
      <ul className="qa-questions">
        {rows.map(({ id, question }, index) => (
          <li key={index} className="stack">
            <div className="qa-inline">
              <input className="input compact mono" aria-label={t('qa.question.id')} maxLength={64} value={id} onChange={(e) => setRow(index, { id: e.target.value.trim() })} />
              <select className="input compact" aria-label={t('qa.question.type')} value={question.type} onChange={(e) => setQuestion(index, { ...blankQuestion(e.target.value as DecisionQuestion['type']), instructions: question.instructions })}>
                {QUESTION_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {t(`qa.qtype.${type}`)}
                  </option>
                ))}
              </select>
              <button type="button" className="btn small btn-ghost" aria-label={t('qa.question.remove', { id })} onClick={() => commit(rows.filter((_, at) => at !== index))}>
                ×
              </button>
            </div>
            <textarea className="input" rows={2} maxLength={LIMITS.questionInstructions} aria-label={t('qa.question.instructions')} placeholder={t('qa.question.instructions')} value={question.instructions} onChange={(e) => setQuestion(index, { ...question, instructions: e.target.value })} />
            {question.type === 'noul' ? (
              <div className="qa-inline">
                <input className="input compact" maxLength={LIMITS.questionCriteria} aria-label={t('qa.question.true')} placeholder={t('qa.question.true')} value={question.criteria.true} onChange={(e) => setQuestion(index, { ...question, criteria: { ...question.criteria, true: e.target.value } })} />
                <input className="input compact" maxLength={LIMITS.questionCriteria} aria-label={t('qa.question.false')} placeholder={t('qa.question.false')} value={question.criteria.false} onChange={(e) => setQuestion(index, { ...question, criteria: { ...question.criteria, false: e.target.value } })} />
              </div>
            ) : (
              <textarea
                // Remounted when the list or the type changes, so the typed text always belongs to this question.
                key={`${rows.length}-${question.type}`}
                className="input"
                rows={3}
                aria-label={t('qa.question.options')}
                placeholder={t('qa.question.options')}
                defaultValue={question.criteria.join('\n')}
                onChange={(e) => setQuestion(index, { ...question, criteria: linesOf(e.target.value) })}
              />
            )}
          </li>
        ))}
      </ul>
      {duplicate ? (
        <span className="small text-danger" role="alert">
          {t('qa.error.duplicate_question')}
        </span>
      ) : null}
      <div>
        <button type="button" className="btn small" disabled={rows.length >= LIMITS.questions} onClick={addRow}>
          {t('qa.question.add')}
        </button>
      </div>
    </div>
  );
}
