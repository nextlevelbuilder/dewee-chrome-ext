/**
 * Turns a policy written as plain lines ("- opens with a cliché") into rules. One line is one
 * rule; headings and empty lines are skipped. Nothing here calls a model.
 */
import { clip, QUICK_ACTION_LIMITS } from './quick-action-limits';

export interface ParsedRule {
  id: string;
  text: string;
  weight: 'low' | 'medium' | 'high';
}

/** A leading list marker: `-`, `*`, `•`, a dash, `+`, or a number such as `1.` or `2)`. */
const BULLET = /^(?:[-*•–—+]|\d{1,3}[.)])\s+/;

/** The rules in the text, and how many further lines were left out because the policy is full. */
export function parsePolicyText(policyText: string): { rules: ParsedRule[]; dropped: number } {
  const rules: ParsedRule[] = [];
  let dropped = 0;
  for (const raw of policyText.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const text = clip(line.replace(BULLET, '').trim(), QUICK_ACTION_LIMITS.policyRuleText).trim();
    // A marker with nothing after it ("-") is not a rule.
    if (!text || BULLET.test(`${text} `)) continue;
    if (rules.length >= QUICK_ACTION_LIMITS.policyRules) {
      dropped += 1;
      continue;
    }
    rules.push({ id: `r${rules.length + 1}`, text, weight: 'medium' });
  }
  return { rules, dropped };
}

export function parsePlainLanguageRules(policyText: string): ParsedRule[] {
  return parsePolicyText(policyText).rules;
}
