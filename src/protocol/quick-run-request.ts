/**
 * Turns a stored quick action into the `quick/run` request for it, and a decision's answers into
 * what the page shows. Nothing is generated here: a policy's percentage comes from
 * `evaluatePolicyVerdict`, and hand-written questions are listed with the answers as they came.
 */
import { compilePolicyToQuestions, type PolicyAnswers } from './policy-compiler';
import type { RenderedPrompt } from './quick-action-prompt';
import type { ActionExecution, DecisionQuestions } from './quick-actions';
import { quickRunRequestSchema, type QuickDecisionAnswer, type QuickRunRequest, type WireQuestions } from './quick-run';

/** The key a `choice` option travels under: the server takes option keys as lowercase slugs. */
export const choiceOptionKey = (index: number): string => `o${index + 1}`;

/** The stored questions in the server's shape: a `choice` lists its options under `o1`, `o2`, … */
export function toWireQuestions(questions: DecisionQuestions): WireQuestions {
  const wire: WireQuestions = {};
  for (const [id, question] of Object.entries(questions)) {
    wire[id] = question.type === 'choice' ? { type: 'choice', instructions: question.instructions, criteria: Object.fromEntries(question.criteria.map((option, index) => [choiceOptionKey(index), option])) } : question;
  }
  return wire;
}

/** The questions one decision batch asks, or null for an execution that asks none. */
export function decisionQuestionsOf(execution: ActionExecution): DecisionQuestions | null {
  if (execution.kind === 'policy_decision') return compilePolicyToQuestions(execution);
  return execution.kind === 'decision' ? execution.questions : null;
}

export interface QuickRunRequestOptions {
  /** The agent whose model answers or whose memory is written; absent: the workspace's Super Agent. */
  agentKey?: string;
  /** The person confirmed saving content the injection guard flagged. */
  confirmedInjectionOverride?: boolean;
  /** A follow-up in the result card: earlier answers and questions (answer first), and the new question. */
  followUp?: { turns: readonly string[]; question: string };
}

/** The history of a follow-up: the action's own instruction, then the earlier answers and questions. */
function followUpHistory(instruction: string, turns: readonly string[]): { role: 'user' | 'assistant'; content: string }[] {
  return [instruction, ...turns].map((content, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content }));
}

/** The request for one run, or null for an action `quick/run` does not serve (or one that would not fit its contract). */
export function buildQuickRunRequest(execution: ActionExecution, prompt: RenderedPrompt, options: QuickRunRequestOptions = {}): QuickRunRequest | null {
  const context = prompt.untrustedContext;
  let body: unknown;
  if (execution.kind === 'quick_generate') {
    const followUp = options.followUp;
    body = {
      mode: 'quick_generate',
      instruction: followUp ? followUp.question : prompt.instruction,
      ...(followUp ? { history: followUpHistory(prompt.instruction, followUp.turns) } : {}),
      ...(prompt.systemHint ? { system_hint: prompt.systemHint } : {}),
      model_tier: execution.modelTier,
      ...(options.agentKey ? { agent_key: options.agentKey } : {}),
      context,
    };
  } else if (options.followUp) {
    // Only an answer in words takes follow-up questions.
    return null;
  } else if (execution.kind === 'memorize') {
    const note = prompt.instruction.trim();
    const agentKey = execution.agentKey ?? options.agentKey;
    body = {
      mode: 'memorize',
      ...(note ? { instruction: note } : {}),
      ...(agentKey ? { agent_key: agentKey } : {}),
      context,
      ...(options.confirmedInjectionOverride ? { confirmed_injection_override: true } : {}),
    };
  } else {
    const questions = decisionQuestionsOf(execution);
    if (!questions) return null;
    body = { mode: 'decision', context, decision_questions: toWireQuestions(questions) };
  }
  const parsed = quickRunRequestSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** The answers a policy is scored from: yes/no probabilities and the overall score. */
export function toPolicyAnswers(answers: Readonly<Record<string, QuickDecisionAnswer>>): PolicyAnswers {
  const out: PolicyAnswers = {};
  for (const [id, answer] of Object.entries(answers)) {
    if (answer.type === 'noul') out[id] = { type: 'noul', probability: answer.probability };
    else if (answer.type === 'score') out[id] = { type: 'score', score: answer.score, ...(answer.confidence !== undefined ? { confidence: answer.confidence } : {}) };
  }
  return out;
}

const percent = (value: number): string => `${Math.round(value * 100)}%`;

/**
 * Hand-written questions with their answers, one Markdown line each, in the order they were
 * written: the probability of yes, the chosen option, or the level of the rubric. A question the
 * model did not answer is shown with a dash, never with a made-up value.
 */
export function describeDecision(questions: DecisionQuestions, answers: Readonly<Record<string, QuickDecisionAnswer>>): string {
  return Object.entries(questions)
    .map(([id, question]) => {
      const answer = Object.hasOwn(answers, id) ? answers[id] : undefined;
      let value = '—';
      if (answer?.type === 'noul' && question.type === 'noul') value = percent(answer.probability);
      else if (answer?.type === 'choice' && question.type === 'choice') {
        const index = question.criteria.findIndex((_option, at) => choiceOptionKey(at) === answer.option);
        if (index >= 0) value = question.criteria[index]! + (answer.confidence !== undefined ? ` (${percent(answer.confidence)})` : '');
      } else if (answer?.type === 'score' && question.type === 'score') {
        const level = question.criteria[Math.min(question.criteria.length - 1, Math.round(answer.score))];
        if (level) value = level + (answer.confidence !== undefined ? ` (${percent(answer.confidence)})` : '');
      }
      return `- **${id}**: ${value}`;
    })
    .join('\n');
}
