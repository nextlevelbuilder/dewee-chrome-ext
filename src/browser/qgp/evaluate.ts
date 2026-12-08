/**
 * Turns what was observed into check results and one verdict. Pure: no page, no clock, no policy.
 *
 * Rules that keep a verdict no stronger than its evidence:
 * - A check passes only on a fact that was observed. What could not be looked at is `inconclusive`
 *   or `skipped`, never a pass and never a fail.
 * - A ref that is unknown, or that belongs to a generation the page left, proves nothing about its
 *   element: not that it is there and not that it is gone.
 * - Text on the page is one observation. When an action that changes something, or a later
 *   read-only look at one, is backed by passing text checks only, the verdict is `inconclusive`:
 *   a page can print "Saved" without having saved anything.
 * - A secret field is never compared, searched or hashed: a check on one, or scoped to one, is
 *   `skipped`.
 * - The verdict is never read from how the action ended. A click that ran is not a verified click.
 */
import type { QgpCheck, QgpCheckResult, QgpEvidence, QgpEvidenceLevel, QgpReason, QgpVerdict } from './contract';
import type { Observation, RefFound } from './observe';

/** The page as it was before the action, as far as checks need it. */
export interface Baseline {
  url?: string;
  generation: number;
  /** Per check id: the digest for a `changed` check. */
  digests: Record<string, string | null>;
  /** Refs that named an element in the document before the action. */
  known: ReadonlySet<string>;
}

/** The page as it is now. */
export interface Observed {
  url?: string;
  generation: number;
  /** Per check id, for the kinds that look at the page. */
  byCheck: Record<string, Observation | undefined>;
  /** What the application itself returned, when the action has such a thing. */
  receipt?: 'ok' | 'error';
}

interface Evaluation {
  status: QgpVerdict;
  reason: QgpReason;
  evidence?: QgpEvidence;
}

const pass = (evidence: QgpEvidence): Evaluation => ({ status: 'pass', reason: 'matched', evidence });
const fail = (evidence: QgpEvidence, reason: QgpReason = 'not_matched'): Evaluation => ({ status: 'fail', reason, evidence });
const inconclusive = (reason: QgpReason): Evaluation => ({ status: 'inconclusive', reason });
const skipped = (reason: QgpReason): Evaluation => ({ status: 'skipped', reason });
const decide = (matched: boolean, evidence: QgpEvidence): Evaluation => (matched ? pass(evidence) : fail(evidence));

function parse(url: string | undefined): URL | null {
  try {
    return url ? new URL(url) : null;
  } catch {
    return null;
  }
}

/** A ref that cannot be used as evidence, and why; null when its element can be judged. */
function refProblem(found: RefFound, ref: string, generation: number | undefined, baseline: Baseline | undefined, now: number): Evaluation | 'gone' | null {
  if (generation !== undefined && generation !== now) return inconclusive('stale_generation');
  if (found === 'stale') return inconclusive('stale_generation');
  if (found === 'foreign') return skipped('origin_not_granted');
  if (found === 'unreadable') return inconclusive('unreadable');
  // A snapshot taken since may have forgotten a removed element's ref: it counts as gone only when
  // it named an element of this same generation before the action.
  if (found === 'unknown') return baseline?.known.has(ref) && baseline.generation === now ? 'gone' : inconclusive('unknown_ref');
  return found === 'gone' ? 'gone' : null;
}

function evaluate(check: QgpCheck, generation: number | undefined, baseline: Baseline | undefined, observed: Observed): Evaluation {
  const seen = observed.byCheck[check.id];
  switch (check.kind) {
    case 'url': {
      const now = parse(observed.url);
      if (!now) return inconclusive('unreadable');
      if (check.origin !== undefined && now.origin !== check.origin) return fail('url');
      if (check.path !== undefined && now.pathname !== check.path) return fail('url');
      if (check.path_prefix !== undefined && !now.pathname.startsWith(check.path_prefix)) return fail('url');
      if (check.changed !== undefined) {
        if (baseline?.url === undefined) return inconclusive('no_baseline');
        if ((baseline.url !== observed.url) !== check.changed) return fail('url');
      }
      return pass('url');
    }
    case 'target': {
      if (seen?.kind !== 'target') return inconclusive('unreadable');
      const problem = refProblem(seen.found, check.ref, generation, baseline, observed.generation);
      if (problem === 'gone') return check.state === 'absent' || check.state === 'hidden' ? pass('dom_state') : fail('dom_state', 'target_gone');
      if (problem) return problem;
      switch (check.state) {
        case 'present':
          return pass('dom_state');
        case 'absent':
          return fail('dom_state');
        case 'visible':
        case 'hidden':
          return seen.visible === undefined ? inconclusive('unreadable') : decide(seen.visible === (check.state === 'visible'), 'dom_state');
        case 'enabled':
        case 'disabled':
          return seen.enabled === undefined ? inconclusive('unreadable') : decide(seen.enabled === (check.state === 'enabled'), 'dom_state');
        case 'checked':
        case 'unchecked':
          return seen.checked === undefined || seen.checked === null ? inconclusive('unreadable') : decide(seen.checked === (check.state === 'checked'), 'dom_state');
        case 'expanded':
        case 'collapsed':
          return seen.expanded === undefined || seen.expanded === null ? inconclusive('unreadable') : decide(seen.expanded === (check.state === 'expanded'), 'dom_state');
      }
      return inconclusive('unreadable');
    }
    case 'value': {
      if (seen?.kind !== 'value') return inconclusive('unreadable');
      // Comparing against a secret field would let a workflow guess its content one try at a time.
      if (seen.sensitive) return skipped('sensitive_field');
      const problem = refProblem(seen.found, check.ref, generation, baseline, observed.generation);
      if (problem === 'gone') return fail('dom_state', 'target_gone');
      if (problem) return problem;
      if (seen.value === undefined) return inconclusive('unreadable');
      return decide(check.equals !== undefined ? seen.value === check.equals : seen.value.includes(check.contains ?? ''), 'dom_state');
    }
    case 'text': {
      // Text looked for inside a secret field would let a workflow guess its content piece by piece.
      if (seen?.kind === 'text' && seen.sensitive) return skipped('sensitive_field');
      if (seen?.kind !== 'text' || seen.found === null) return inconclusive(check.scope !== undefined && generation !== observed.generation ? 'stale_generation' : 'unreadable');
      return decide(seen.found === check.present, 'page_text');
    }
    case 'changed': {
      // Whether a secret field changed is a fact about its content: it is not judged at all.
      if (seen?.kind === 'digest' && seen.sensitive) return skipped('sensitive_field');
      // A new document is a change whatever it shows.
      if (baseline && (baseline.generation !== observed.generation || (baseline.url !== undefined && observed.url !== undefined && baseline.url !== observed.url))) return pass('dom_state');
      const before = baseline?.digests[check.id];
      if (before === undefined || before === null) return inconclusive('no_baseline');
      if (seen?.kind !== 'digest' || seen.digest === null) return inconclusive('unreadable');
      return decide(seen.digest !== before, 'dom_state');
    }
    case 'receipt': {
      if (observed.receipt === undefined) return skipped('receipt_unavailable');
      return observed.receipt === 'ok' ? pass('app_receipt') : fail('app_receipt', 'receipt_error');
    }
  }
}

export function evaluateChecks(checks: readonly QgpCheck[], generation: number | undefined, baseline: Baseline | undefined, observed: Observed): QgpCheckResult[] {
  return checks.map((check) => {
    const result = evaluate(check, generation, baseline, observed);
    return { id: check.id, kind: check.kind, status: result.status, reason: result.reason, ...(result.evidence ? { evidence: result.evidence } : {}) };
  });
}

const LEVEL: Record<QgpEvidence, QgpEvidenceLevel> = { app_receipt: 'receipt', url: 'state', dom_state: 'state', page_text: 'text' };
const RANK: QgpEvidenceLevel[] = ['none', 'text', 'state', 'receipt'];

export interface Verdict {
  verdict: QgpVerdict;
  reason: QgpReason;
  evidence_level: QgpEvidenceLevel;
}

/**
 * One verdict from the required checks. `changes`: the checks are about an action that was meant
 * to change something (an `interact` action, or a read-only look at an earlier command), so
 * passing text alone does not certify it.
 */
export function verdictOf(checks: readonly QgpCheck[], results: readonly QgpCheckResult[], changes: boolean): Verdict {
  const required = results.filter((_, index) => checks[index]?.required !== false);
  const passed = required.filter((result) => result.status === 'pass');
  const evidence_level = passed.reduce<QgpEvidenceLevel>((best, result) => {
    const level = result.evidence ? LEVEL[result.evidence] : 'none';
    return RANK.indexOf(level) > RANK.indexOf(best) ? level : best;
  }, 'none');
  if (required.some((result) => result.status === 'fail')) return { verdict: 'fail', reason: 'required_failed', evidence_level };
  // Nothing required, or something required that could not be judged: coverage is missing.
  if (!required.length || passed.length !== required.length) return { verdict: 'inconclusive', reason: 'coverage_missing', evidence_level };
  if (changes && evidence_level === 'text') return { verdict: 'inconclusive', reason: 'text_only_evidence', evidence_level };
  return { verdict: 'pass', reason: 'all_required_passed', evidence_level };
}
