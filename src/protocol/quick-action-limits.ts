/**
 * Size limits for quick actions. The request limits mirror the Gateway's `quick/run` contract, so a
 * stored action can never compile into a request the server refuses for its size.
 */
export const QUICK_ACTION_LIMITS = {
  /** Actions kept in the registry, and accepted in one import. */
  actions: 50,
  /** Largest import or export file, in bytes. */
  transferBytes: 128 * 1024,
  name: 60,
  hosts: 50,
  params: 8,
  paramOptions: 20,
  paramValue: 200,

  /** Gateway: `instruction`. */
  instruction: 4000,
  /** Gateway: `history` of a follow-up in the result card: turns, one answer, and all turns together. */
  historyTurns: 10,
  historyAnswer: 24000,
  historyTotal: 60000,
  /** Gateway: `system_hint`. */
  systemHint: 1000,
  /** Gateway: questions in one decision batch. */
  questions: 16,
  /** Gateway: one question's `instructions`. */
  questionInstructions: 500,
  questionCriteria: 300,
  questionOptions: 10,

  policyText: 4000,
  /** One below the question limit: the batch also carries the overall score question. */
  policyRules: 15,
  policyRuleText: 300,
  rubricLevels: 6,
  rubricLevelText: 120,
  verdicts: 6,
  label: 40,

  /** Gateway: `context` fields. */
  selection: 8000,
  surrounding: 2000,
  inputValue: 8000,
  inputLabel: 200,
  elementSummary: 8000,
  mediaUrls: 20,
  url: 2048,
  pageTitle: 300,
} as const;

/** The first `max` characters, never cutting an emoji or other astral character in half. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const points = Array.from(text);
  return points.length <= max ? text : points.slice(0, max).join('');
}
