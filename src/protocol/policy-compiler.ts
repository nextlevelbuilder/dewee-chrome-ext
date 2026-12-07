/**
 * Plain-language policy → one System One batch → a percentage, a verdict and a per-rule breakdown.
 *
 * Each rule becomes one yes/no (`noul`) question, and one `score` question grades the content as a
 * whole. The model only answers those questions; the percentage and the verdict are computed here,
 * so the same answers always give the same result and nothing is generated.
 */
import { QUICK_ACTION_LIMITS, clip } from './quick-action-limits';
import { policyRules, type DecisionQuestions, type PolicyExecution, type PolicyRule, type RuleWeight, type Verdict } from './quick-actions';

export { parsePlainLanguageRules, parsePolicyText } from './policy-text';

/** The id of the overall score question; rule questions are `r1`, `r2`, … in rule order. */
export const OVERALL_QUESTION_ID = 'overall';
export const ruleQuestionId = (index: number): string => `r${index + 1}`;

const WEIGHTS: Record<RuleWeight, number> = { low: 1, medium: 2, high: 3 };
/** Share of the percentage that comes from the rules when the overall score is also answered. */
const RULES_SHARE = 0.7;
/** A rule counts as matched from this probability up. */
const MATCH_THRESHOLD = 0.5;
/** Confidence assumed when the overall question, the only one that reports confidence, is missing. */
const UNKNOWN_CONFIDENCE = 0.5;

/**
 * The `decision_questions` for one batch call: a `noul` per rule and the overall `score`. Each
 * rule asks one literal condition and says what yes and no mean, as System One requires.
 */
export function compilePolicyToQuestions(policy: PolicyExecution): DecisionQuestions {
  const questions: DecisionQuestions = {};
  policyRules(policy)
    .slice(0, QUICK_ACTION_LIMITS.policyRules)
    .forEach((rule, index) => {
      questions[ruleQuestionId(index)] = {
        type: 'noul',
        instructions: clip(`Does the content match this condition? Condition: ${rule.text}`, QUICK_ACTION_LIMITS.questionInstructions),
        criteria: {
          true: 'The content clearly matches the condition.',
          false: 'The content does not match the condition, or there is too little evidence to tell.',
        },
      };
    });
  questions[OVERALL_QUESTION_ID] = {
    type: 'score',
    instructions: clip(`Taking the content as a whole, which level describes it best for "${policy.metricLabel}"?`, QUICK_ACTION_LIMITS.questionInstructions),
    criteria: [...policy.scoreRubric],
  };
  return questions;
}

/**
 * A System One answer reduced to what scoring needs. `probability` is P(yes) from 0 to 1; `score`
 * is the position on the rubric, from 0 (first level) to the number of levels minus one.
 */
export type PolicyAnswer = { type: 'noul'; probability: number } | { type: 'score'; score: number; confidence?: number };
/** Answers by question id. A question the model did not answer is simply absent. */
export type PolicyAnswers = Partial<Record<string, PolicyAnswer>>;

export interface RuleBreakdown {
  id: string;
  text: string;
  weight: RuleWeight;
  /** `null` when the rule was not answered. */
  probabilityPercent: number | null;
  matched: boolean;
}

export interface PolicyVerdictResult {
  /** 0–100, or `null` when no question was answered: there is nothing to show, not "0%". */
  ratioPercent: number | null;
  verdict: Verdict | null;
  /** 0–1. Falls with every unanswered rule. */
  confidence: number;
  answeredRules: number;
  totalRules: number;
  /** Strongest matches first, unanswered rules last. */
  breakdown: RuleBreakdown[];
}

const unit = (value: number): number => Math.min(1, Math.max(0, value));

function ruleProbability(answer: PolicyAnswer | undefined): number | null {
  return answer?.type === 'noul' && Number.isFinite(answer.probability) ? unit(answer.probability) : null;
}

function overallShare(policy: PolicyExecution, answer: PolicyAnswer | undefined): number | null {
  if (answer?.type !== 'score' || !Number.isFinite(answer.score)) return null;
  return unit(answer.score / (policy.scoreRubric.length - 1));
}

/** The first verdict whose limit covers the percentage. The schema guarantees the last limit is 100. */
function verdictFor(verdicts: readonly Verdict[], percent: number): Verdict | null {
  return verdicts.find((verdict) => percent <= verdict.maxPercent) ?? verdicts.at(-1) ?? null;
}

/**
 * Scores a policy from the model's answers.
 *
 * - Rules: the average of the answered rules' probabilities, weighted low = 1, medium = 2, high = 3.
 * - Overall: the score's position on the rubric, as a fraction of its range.
 * - Percentage: 70% rules + 30% overall when both are answered, otherwise whichever is. It is
 *   rounded first and mapped to a verdict second, so the label always fits the number shown.
 * - Confidence: the overall answer's confidence (0.5 when absent), times the weighted share of
 *   rules that were answered.
 */
export function evaluatePolicyVerdict(policy: PolicyExecution, answers: PolicyAnswers): PolicyVerdictResult {
  const rules: PolicyRule[] = policyRules(policy).slice(0, QUICK_ACTION_LIMITS.policyRules);
  const scored = rules.map((rule, index) => ({ rule, index, probability: ruleProbability(answers[ruleQuestionId(index)]) }));

  let weighted = 0;
  let answeredWeight = 0;
  let totalWeight = 0;
  for (const { rule, probability } of scored) {
    const weight = WEIGHTS[rule.weight];
    totalWeight += weight;
    if (probability === null) continue;
    answeredWeight += weight;
    weighted += weight * probability;
  }
  const rulesShare = answeredWeight > 0 ? weighted / answeredWeight : null;
  const overallAnswer = answers[OVERALL_QUESTION_ID];
  const overall = overallShare(policy, overallAnswer);

  const ratio = rulesShare !== null && overall !== null ? RULES_SHARE * rulesShare + (1 - RULES_SHARE) * overall : (rulesShare ?? overall);
  const ratioPercent = ratio === null ? null : Math.round(ratio * 100);

  const reported = overallAnswer?.type === 'score' && overall !== null && Number.isFinite(overallAnswer.confidence) ? unit(overallAnswer.confidence!) : UNKNOWN_CONFIDENCE;
  const coverage = totalWeight > 0 ? answeredWeight / totalWeight : 0;
  const confidence = ratioPercent === null ? 0 : Math.round(reported * coverage * 100) / 100;

  const breakdown = scored
    .slice()
    .sort((a, b) => (b.probability ?? -1) - (a.probability ?? -1) || WEIGHTS[b.rule.weight] - WEIGHTS[a.rule.weight] || a.index - b.index)
    .map(({ rule, probability }): RuleBreakdown => ({
      id: rule.id,
      text: rule.text,
      weight: rule.weight,
      probabilityPercent: probability === null ? null : Math.round(probability * 100),
      matched: probability !== null && probability >= MATCH_THRESHOLD,
    }));

  return {
    ratioPercent,
    verdict: ratioPercent === null ? null : verdictFor(policy.verdicts, ratioPercent),
    confidence,
    answeredRules: scored.filter((entry) => entry.probability !== null).length,
    totalRules: rules.length,
    breakdown,
  };
}
