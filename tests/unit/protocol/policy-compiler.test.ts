import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  compilePolicyToQuestions,
  evaluatePolicyVerdict,
  OVERALL_QUESTION_ID,
  parsePlainLanguageRules,
  parsePolicyText,
  type PolicyAnswers,
} from '../../../src/protocol/policy-compiler';
import { builtInQuickActions, PRESET_IDS } from '../../../src/protocol/quick-action-presets';
import { customActionSchema, decisionQuestionsSchema, type PolicyExecution } from '../../../src/protocol/quick-actions';

function policyOf(execution: Record<string, unknown>): PolicyExecution {
  const action = customActionSchema.parse({ id: 'p', name: 'P', triggers: ['selection'], output: 'badge', execution: { kind: 'policy_decision', metricLabel: 'AI Slop', ...execution } });
  if (action.execution.kind !== 'policy_decision') throw new Error('not a policy');
  return action.execution;
}

const slop = (locale: 'en' | 'vi'): PolicyExecution => {
  const execution = builtInQuickActions(locale).find((action) => action.id === PRESET_IDS.slopDetect)!.execution;
  if (execution.kind !== 'policy_decision') throw new Error('not a policy');
  return execution;
};

const threeRules = policyOf({
  rules: [
    { id: 'hook', text: 'Opens with a cliché.', weight: 'low' },
    { id: 'emoji', text: 'Uses emoji as bullets.', weight: 'medium' },
    { id: 'claims', text: 'Makes claims without evidence.', weight: 'high' },
  ],
});
const noul = (probability: number) => ({ type: 'noul' as const, probability });
const score = (value: number, confidence?: number) => ({ type: 'score' as const, score: value, confidence });

describe('parsePlainLanguageRules', () => {
  it('reads one rule per line in English and Vietnamese, skipping headings and blanks', () => {
    const text = ['# Slop Detect', '', '- Mở bài sáo rỗng', '• Emoji khuôn mẫu 🚀', '* Generic claims', '1. Numbered rule', '2) Another one', 'No bullet at all', '   ', '– En dash rule', '-', '## Notes'].join('\r\n');
    expect(parsePlainLanguageRules(text)).toEqual([
      { id: 'r1', text: 'Mở bài sáo rỗng', weight: 'medium' },
      { id: 'r2', text: 'Emoji khuôn mẫu 🚀', weight: 'medium' },
      { id: 'r3', text: 'Generic claims', weight: 'medium' },
      { id: 'r4', text: 'Numbered rule', weight: 'medium' },
      { id: 'r5', text: 'Another one', weight: 'medium' },
      { id: 'r6', text: 'No bullet at all', weight: 'medium' },
      { id: 'r7', text: 'En dash rule', weight: 'medium' },
    ]);
    expect(parsePlainLanguageRules('')).toEqual([]);
  });

  it('keeps at most 15 rules of at most 300 characters and reports what it left out', () => {
    const lines = Array.from({ length: 18 }, (_, index) => `- rule ${index + 1} ${'🚀'.repeat(400)}`).join('\n');
    const { rules, dropped } = parsePolicyText(lines);
    expect(rules).toHaveLength(15);
    expect(dropped).toBe(3);
    expect(rules.every((rule) => Array.from(rule.text).length <= 300)).toBe(true);
    // Cut between characters: no lone half of an emoji is left at the end.
    expect(rules[0]!.text.endsWith('🚀')).toBe(true);
  });
});

describe('compilePolicyToQuestions', () => {
  it('matches the golden batch for the built-in Slop Detect policy', () => {
    const golden = JSON.parse(readFileSync(join(__dirname, '../../contract-fixtures/quick-actions-v1/slop-detect-questions.en.json'), 'utf8'));
    expect(compilePolicyToQuestions(slop('en'))).toEqual(golden);
  });

  it('builds one complete noul per rule and one overall score, with nothing but the three wire fields', () => {
    const compiled = compilePolicyToQuestions(threeRules);
    expect(Object.keys(compiled)).toEqual(['r1', 'r2', 'r3', OVERALL_QUESTION_ID]);
    for (const id of ['r1', 'r2', 'r3']) {
      expect(Object.keys(compiled[id]!).sort()).toEqual(['criteria', 'instructions', 'type']);
      expect(compiled[id]).toMatchObject({ type: 'noul', criteria: { true: expect.any(String), false: expect.any(String) } });
    }
    expect(compiled.r3!.instructions).toContain('Makes claims without evidence.');
    expect(compiled[OVERALL_QUESTION_ID]).toEqual({ type: 'score', instructions: expect.stringContaining('AI Slop'), criteria: threeRules.scoreRubric });
  });

  it('compiles the Vietnamese preset and a policy written as plain text into a valid batch', () => {
    for (const policy of [slop('vi'), policyOf({ policyText: '- Mở bài sáo rỗng\n- Kết bài câu tương tác' })]) {
      const compiled = compilePolicyToQuestions(policy);
      expect(decisionQuestionsSchema.safeParse(compiled).success).toBe(true);
      expect(Object.values(compiled).filter((question) => question.type === 'score')).toHaveLength(1);
    }
    expect(compilePolicyToQuestions(slop('vi')).r1!.instructions).toContain('Mở bài bằng câu dẫn sáo rỗng');
  });

  it('stays within the batch limits with 15 rules of 300 Vietnamese characters', () => {
    const rules = Array.from({ length: 15 }, (_, index) => ({ id: `r${index + 1}`, text: `${index} ${'ệ'.repeat(297)}`.slice(0, 300) }));
    const compiled = compilePolicyToQuestions(policyOf({ rules }));
    expect(Object.keys(compiled)).toHaveLength(16);
    expect(Object.values(compiled).every((question) => question.instructions.length <= 500)).toBe(true);
    expect(decisionQuestionsSchema.safeParse(compiled).success).toBe(true);
  });
});

describe('evaluatePolicyVerdict', () => {
  it('weights the rules low 1, medium 2, high 3 and blends in the overall score', () => {
    const answers: PolicyAnswers = { r1: noul(1), r2: noul(0.5), r3: noul(0), overall: score(3, 0.9) };
    // Rules: (1·1 + 2·0.5 + 3·0) / 6 = 1/3. Overall: 3 of 3 = 1. 0.7·(1/3) + 0.3·1 = 0.5333.
    const result = evaluatePolicyVerdict(threeRules, answers);
    expect(result.ratioPercent).toBe(53);
    expect(result.verdict).toMatchObject({ label: 'Mixed', tone: 'warning' });
    expect(result.confidence).toBe(0.9);
    expect(result).toMatchObject({ answeredRules: 3, totalRules: 3 });
  });

  it('orders the breakdown from the strongest match down', () => {
    const result = evaluatePolicyVerdict(threeRules, { r1: noul(0.2), r2: noul(0.97), r3: noul(0.61), overall: score(2) });
    expect(result.breakdown).toEqual([
      { id: 'emoji', text: 'Uses emoji as bullets.', weight: 'medium', probabilityPercent: 97, matched: true },
      { id: 'claims', text: 'Makes claims without evidence.', weight: 'high', probabilityPercent: 61, matched: true },
      { id: 'hook', text: 'Opens with a cliché.', weight: 'low', probabilityPercent: 20, matched: false },
    ]);
  });

  it('maps the rounded percentage to the verdict whose limit covers it', () => {
    const one = policyOf({ rules: [{ id: 'a', text: 'A' }], scoreRubric: ['no', 'yes'] });
    const at = (probability: number) => evaluatePolicyVerdict(one, { r1: noul(probability) });
    expect(at(0)).toMatchObject({ ratioPercent: 0, verdict: { label: 'Clean' } });
    expect(at(0.3)).toMatchObject({ ratioPercent: 30, verdict: { label: 'Clean' } });
    // 30.4% shows as 30% and must still read "Clean"; 30.6% shows as 31%.
    expect(at(0.304)).toMatchObject({ ratioPercent: 30, verdict: { label: 'Clean' } });
    expect(at(0.306)).toMatchObject({ ratioPercent: 31, verdict: { label: 'Mixed' } });
    expect(at(0.65)).toMatchObject({ ratioPercent: 65, verdict: { label: 'Mixed' } });
    expect(at(0.66)).toMatchObject({ ratioPercent: 66, verdict: { label: 'AI Slop' } });
    expect(at(1)).toMatchObject({ ratioPercent: 100, verdict: { label: 'AI Slop', icon: 'robot', tone: 'danger' } });
  });

  it('skips unanswered questions and lowers the confidence for them', () => {
    const result = evaluatePolicyVerdict(threeRules, { r3: noul(0.9), overall: score(3, 0.8) });
    // Only the high rule answered: rules = 0.9, overall = 1 → 0.7·0.9 + 0.3 = 0.93. Coverage 3 of 6.
    expect(result.ratioPercent).toBe(93);
    expect(result.verdict?.label).toBe('AI Slop');
    expect(result.confidence).toBe(0.4);
    expect(result).toMatchObject({ answeredRules: 1, totalRules: 3 });
    expect(result.breakdown.map((rule) => [rule.id, rule.probabilityPercent, rule.matched])).toEqual([
      ['claims', 90, true],
      ['emoji', null, false],
      ['hook', null, false],
    ]);
  });

  it('uses the rules alone when the overall score is missing, and the score alone when no rule is answered', () => {
    expect(evaluatePolicyVerdict(threeRules, { r1: noul(1), r2: noul(1), r3: noul(1) })).toMatchObject({ ratioPercent: 100, confidence: 0.5 });
    expect(evaluatePolicyVerdict(threeRules, { overall: score(1.5, 0.9) })).toMatchObject({ ratioPercent: 50, confidence: 0, answeredRules: 0 });
  });

  it('gives no verdict, not 0%, when nothing was answered', () => {
    for (const answers of [{}, { r1: noul(Number.NaN), overall: score(Number.NaN) }, { r1: score(2), overall: noul(0.5) }] as PolicyAnswers[]) {
      const result = evaluatePolicyVerdict(threeRules, answers);
      expect(result).toMatchObject({ ratioPercent: null, verdict: null, confidence: 0, answeredRules: 0 });
      expect(result.breakdown).toHaveLength(3);
    }
  });

  it('clamps out-of-range answers and is deterministic', () => {
    const answers: PolicyAnswers = { r1: noul(1.7), r2: noul(-3), r3: noul(0.5), overall: score(99, 4) };
    const result = evaluatePolicyVerdict(threeRules, answers);
    // Rules: (1 + 0 + 1.5) / 6 = 0.4167; overall clamps to 1 → 0.7·0.4167 + 0.3 = 0.5917.
    expect(result).toMatchObject({ ratioPercent: 59, confidence: 1 });
    expect(evaluatePolicyVerdict(threeRules, answers)).toEqual(result);
  });

  it('scores a Vietnamese policy written as plain text', () => {
    const policy = policyOf({ policyText: '# Bài bán hàng\n- Có nhắc tới giá tiền\n- Hối thúc mua ngay', metricLabel: 'Bán hàng' });
    const result = evaluatePolicyVerdict(policy, { r1: noul(0.9), r2: noul(0.8), overall: score(3, 1) });
    expect(result.ratioPercent).toBe(90);
    expect(result.breakdown.map((rule) => rule.text)).toEqual(['Có nhắc tới giá tiền', 'Hối thúc mua ngay']);
  });
});
