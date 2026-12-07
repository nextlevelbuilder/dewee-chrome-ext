/**
 * Checks the postconditions of one command, after its action ran, and writes the report.
 *
 * - It only reads. It never sends input, never repeats the action and never retries a check by
 *   acting again: a check that does not come true is reported, and the agent (or the person)
 *   looks at the page again.
 * - Reading is DOM and accessibility state through the page adapter the action used. No screenshot
 *   is taken here and no model is called; when the page alone cannot settle a check, the report
 *   says whether a screenshot could (Advanced mode on, the person allowed it) and the Gateway asks
 *   for one with the ordinary `screenshot` command.
 * - Before every look the grant, Pause/Stop, the tab, the page's origin and the person's own use
 *   of the tab are checked again; any of them ends verification with a `skipped` verdict.
 * - Bounded: at most `QGP_LIMITS.samplesMax` looks, `settle_ms` of waiting, and never past the
 *   command's deadline minus a margin, so the action's own result is always reported.
 * - Nothing is kept: no pending verification, no page content, no report. After a worker restart
 *   there is nothing to resume.
 */
import type { PageDriver } from '../adapters/page-driver';
import { CommandError } from '../executor';
import { urlOrigin, type ControlState, type LocalGuard } from '../policy';
import { ACTION_CLASS, type BrowserCommand, type BrowserErrorCode, type Grant } from '../protocol';
import type { OwnedTab, TabRegistry } from '../tabs';
import { QGP_CONTRACT, QGP_LIMITS, QGP_REASONS, type QgpCheck, type QgpCheckResult, type QgpReason, type QgpReport, type QgpRequest, type QgpVerifyRequest } from './contract';
import { evaluateChecks, verdictOf, type Baseline, type Observed, type Verdict } from './evaluate';
import type { ObserveItem, Observation } from './observe';
import type { QgpPolicy } from './policy';

/** What a command carries about its verification, shared by the runner and the executor. */
export interface QgpState {
  request: QgpRequest;
  /** The person's policy, narrowed by what the command asked for. */
  policy: QgpPolicy;
  report?: QgpReport;
}

export interface VerifierDeps {
  api: Pick<PageDriver, 'run'> & { getTab(tabId: number): Promise<{ url?: string } | null> };
  guard: LocalGuard;
  tabs: TabRegistry;
  grant(grantId: string): Grant | undefined;
  control(): ControlState;
  /** Screenshots can be taken (Advanced build, debugger turned on). */
  screenshots(): boolean;
  onTabsChanged(): void;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

interface VisualRef {
  commandId: string;
  generation: number;
  layout: string;
  expiresAt: number;
}

/** A relay code as a report reason: the ones a report knows keep their name. */
function reasonOf(code: BrowserErrorCode | string): QgpReason {
  if (code === 'busy') return 'human_activity';
  if (code === 'timeout') return 'deadline';
  return (QGP_REASONS as readonly string[]).includes(code) ? (code as QgpReason) : 'cancelled';
}

function itemOf(check: QgpCheck): ObserveItem | null {
  switch (check.kind) {
    case 'target':
      return { kind: 'target', ref: check.ref };
    case 'value':
      return { kind: 'value', ref: check.ref };
    case 'text':
      return { kind: 'text', text: check.text, ...(check.scope !== undefined ? { scope: check.scope } : {}) };
    case 'changed':
      return { kind: 'digest', ...(check.scope !== undefined ? { scope: check.scope } : {}) };
    default:
      return null;
  }
}

const iso = (time: number) => new Date(time).toISOString();
const tabOf = (command: BrowserCommand): string | undefined => ('tab' in command.params && typeof command.params.tab === 'string' ? command.params.tab : undefined);

function subjectOf(command: BrowserCommand, request: QgpVerifyRequest): QgpReport['subject'] {
  const tab = tabOf(command);
  return {
    command_id: command.command_id,
    ...(request.subject ? { reconciles: request.subject.command_id } : {}),
    device_id: command.device_id,
    grant_id: command.grant_id,
    agent_id: command.agent_id,
    action: command.action,
    class: ACTION_CLASS[command.action],
    ...(tab !== undefined ? { tab } : {}),
  };
}

const nextOf = (verdict: Verdict['verdict']): QgpReport['next'] => (verdict === 'pass' ? 'none' : verdict === 'fail' ? 'human_review' : 'reconcile_read_only');

/**
 * The report of a command whose action did not end well. An action that was refused before it
 * touched the page was not verified (`skipped`); one that may have run is `inconclusive` and asks
 * for a read-only look. Neither is ever a reason to run the action again.
 */
export function failureReport(command: BrowserCommand, state: QgpState, code: BrowserErrorCode, now: number): QgpReport | undefined {
  if (state.request.use === 'visual') return undefined;
  const unknown = code === 'outcome_unknown';
  return {
    contract: QGP_CONTRACT,
    subject: subjectOf(command, state.request.verify),
    execution: state.request.use === 'reconcile' ? 'not_run' : unknown ? 'outcome_unknown' : 'failed',
    verdict: unknown ? 'inconclusive' : 'skipped',
    reason: unknown ? 'execution_outcome_unknown' : 'execution_failed',
    enforcement: state.policy.enforcement,
    strategy: state.policy.strategy,
    evidence_level: 'none',
    checks: [],
    samples: 0,
    elapsed_ms: 0,
    visual: { status: 'not_requested' },
    next: unknown || state.request.use === 'reconcile' ? 'reconcile_read_only' : 'none',
    observed_at: iso(now),
    expires_at: iso(now + QGP_LIMITS.evidenceTtlMs),
  };
}

/** One command's verification: `before` the action, then `after` it or `failed`. */
export interface QgpRun {
  /** Reads what `changed` checks compare with. Best effort, never throws, sends no input. */
  before(tab: OwnedTab, grant: Grant, signal: AbortSignal): Promise<void>;
  /** Checks the postconditions and stores the report on the command's context. Never throws. */
  after(tab: OwnedTab, grant: Grant, signal: AbortSignal, result: Record<string, unknown>): Promise<void>;
  /** The action threw. Under `enforce`, an action that may have run makes the agent look again. */
  failed(tab: OwnedTab, sideEffect: boolean): void;
}

export class QgpVerifier {
  /** Per tab: the one screenshot a report said could be taken as evidence. Memory only. */
  private readonly visualRefs = new Map<number, VisualRef>();

  constructor(private readonly deps: VerifierDeps) {}

  /** The verification of this command, or null when it asked for none. */
  begin(command: BrowserCommand, state: QgpState | undefined): QgpRun | null {
    if (!state || state.request.use === 'visual') return null;
    const request = state.request.verify;
    const reconcile = state.request.use === 'reconcile';
    const items: ObserveItem[] = [];
    const indexOf = new Map<string, number>();
    for (const check of request.checks) {
      const item = itemOf(check);
      if (item) indexOf.set(check.id, items.push(item) - 1);
    }
    const started = this.deps.now();
    let baseline: Baseline | undefined;

    const look = async (tab: OwnedTab, grant: Grant, signal: AbortSignal) => {
      const answer = await this.deps.api.run(tab.tabId, { op: 'qgpObserve', origins: grant.origins, generation: request.generation ?? tab.generation, items }, signal).catch(() => null);
      return answer?.ok && answer.op === 'qgpObserve' ? answer : null;
    };
    const byCheck = (observations: readonly Observation[]): Record<string, Observation | undefined> => Object.fromEntries([...indexOf].map(([id, index]) => [id, observations[index]]));

    /** Looks at the page until the checks pass or the time is up, and writes the report. Reads only. */
    const check = async (tab: OwnedTab, grant: Grant, signal: AbortSignal, result: Record<string, unknown>): Promise<void> => {
      const interact = !reconcile && ACTION_CLASS[command.action] === 'interact';
      // A reconciling read looks at what an earlier action did: the page's word alone settles it no
      // more now than it did then.
      const changes = reconcile || interact;
      const receipt = command.action === 'webmcp_invoke' && typeof result.is_error === 'boolean' ? (result.is_error ? 'error' : 'ok') : undefined;
      // The action's result is due before the deadline: verification never runs into it.
      const budget = Math.min(request.settle_ms ?? QGP_LIMITS.settleMsDefault, Math.max(0, Date.parse(command.deadline) - QGP_LIMITS.deadlineHeadroomMs - this.deps.now()));
      const every = Math.max(QGP_LIMITS.sampleEveryMs, Math.ceil(budget / (QGP_LIMITS.samplesMax - 1)));
      const waitUntil = this.deps.now() + budget;
      let samples = 0;
      let results: QgpCheckResult[] = [];
      let verdict: Verdict | undefined;
      let stopped: QgpReason | undefined;
      let url: string | undefined;
      let layout: string | undefined;
      try {
        for (;;) {
          stopped = await this.stopReason(command, tab, signal);
          if (stopped) break;
          const seen = await look(tab, grant, signal);
          samples += 1;
          url = seen?.url ?? (await this.deps.api.getTab(tab.tabId).catch(() => null))?.url;
          layout = seen?.layout;
          const observed: Observed = { url, generation: tab.generation, byCheck: seen ? byCheck(seen.observations) : {}, ...(receipt ? { receipt } : {}) };
          results = evaluateChecks(request.checks, request.generation, baseline, observed);
          verdict = verdictOf(request.checks, results, changes);
          const left = waitUntil - this.deps.now();
          if (verdict.verdict === 'pass' || samples >= QGP_LIMITS.samplesMax || left <= 0) break;
          // A wait that is cut short (Pause, revoke, the deadline) is seen by the next stop check.
          await this.deps.sleep(Math.min(every, left), signal).catch(() => undefined);
        }
      } catch {
        verdict = undefined;
        stopped ??= signal.aborted ? this.abortReason(signal) : undefined;
      }
      const final: Verdict = stopped
        ? { verdict: 'skipped', reason: stopped, evidence_level: 'none' }
        : (verdict ?? { verdict: 'inconclusive', reason: 'unreadable', evidence_level: 'none' });
      const { policy } = state;
      // Enforce: after a check that did not pass, every ref the agent holds goes stale, so its
      // next click or typing needs a fresh look at the page first. Nothing is run again here.
      if (interact && policy.enforcement === 'enforce' && final.verdict !== 'pass') this.requireFreshLook(tab);
      const now = this.deps.now();
      const origin = urlOrigin(url);
      state.report = {
        contract: QGP_CONTRACT,
        subject: {
          ...subjectOf(command, request),
          tab: tab.handle,
          ...(origin && grant.origins.includes(origin) ? { origin } : {}),
          ...(baseline ? { generation_before: baseline.generation } : {}),
          generation_after: tab.generation,
        },
        execution: reconcile ? 'not_run' : 'succeeded',
        verdict: final.verdict,
        reason: final.reason,
        enforcement: policy.enforcement,
        strategy: policy.strategy,
        evidence_level: final.evidence_level,
        // A look that was cut short judged nothing: what an earlier look saw is not reported as this one's.
        checks: stopped ? [] : results,
        samples,
        elapsed_ms: Math.max(0, now - started),
        // The snapshot that follows a reconciling read begins a new generation: a view of this one would be stale.
        visual: reconcile ? { status: 'not_requested' } : this.visual(command, request, policy, final, tab, layout, now),
        next: nextOf(final.verdict),
        observed_at: iso(now),
        expires_at: iso(now + QGP_LIMITS.evidenceTtlMs),
      };
    };

    return {
      before: async (tab, grant, signal) => {
        // A reconciling read has no "before": the action it looks at ran in another command. Its
        // checks are answered now, while the refs they name still stand: the snapshot that follows
        // begins a new generation.
        if (reconcile) return check(tab, grant, signal, {});
        if (!grant.capabilities.includes('browser.read')) return;
        try {
          const seen = await look(tab, grant, signal);
          if (!seen) return;
          const digests: Record<string, string | null> = {};
          const known = new Set<string>();
          for (const check of request.checks) {
            const observation = seen.observations[indexOf.get(check.id) ?? -1];
            if (observation?.kind === 'digest') digests[check.id] = observation.digest;
            if ((observation?.kind === 'target' || observation?.kind === 'value') && observation.found === 'yes' && (check.kind === 'target' || check.kind === 'value')) known.add(check.ref);
          }
          baseline = { url: seen.url, generation: tab.generation, digests, known };
        } catch {
          baseline = undefined;
        }
      },

      after: async (tab, grant, signal, result) => {
        if (!reconcile) await check(tab, grant, signal, result);
      },

      failed: (tab, sideEffect) => {
        if (!reconcile && sideEffect && state.policy.enforcement === 'enforce') this.requireFreshLook(tab);
      },
    };
  }

  /**
   * A `screenshot` taken as evidence is served once, only for the ref a report handed out, only
   * while the person allows screenshots for action checks, and only while the page is still the
   * one that was checked: same generation, same scroll position and viewport. Anything else is
   * `stale_ref`: the agent looks again instead of reusing an old view.
   */
  async checkVisual(command: BrowserCommand, state: QgpState | undefined, tab: OwnedTab, grant: Grant, signal: AbortSignal): Promise<void> {
    if (state?.request.use !== 'visual') return;
    const { visual } = state.request;
    if (state.policy.strategy !== 'dom_then_visual') throw new CommandError('capability_not_granted', 'The person did not allow screenshots for action checks');
    const issued = this.visualRefs.get(tab.tabId);
    this.visualRefs.delete(tab.tabId);
    const stale = new CommandError('stale_ref', 'The page changed since it was checked');
    if (!issued || issued.commandId !== visual.subject.command_id || issued.expiresAt <= this.deps.now()) throw stale;
    if (issued.generation !== tab.generation || visual.visual_ref.generation !== tab.generation || visual.visual_ref.layout !== issued.layout) throw stale;
    const seen = await this.deps.api.run(tab.tabId, { op: 'qgpObserve', origins: grant.origins, generation: tab.generation, items: [] }, signal).catch(() => null);
    if (!seen?.ok || seen.op !== 'qgpObserve' || seen.layout !== issued.layout) throw stale;
  }

  /** The tab closed or left the agent. */
  forgetTab(tabId: number): void {
    this.visualRefs.delete(tabId);
  }

  reset(): void {
    this.visualRefs.clear();
  }

  private requireFreshLook(tab: OwnedTab): void {
    this.deps.tabs.bump(tab.tabId);
    this.visualRefs.delete(tab.tabId);
    this.deps.onTabsChanged();
  }

  private abortReason(signal: AbortSignal): QgpReason {
    return reasonOf(signal.reason instanceof CommandError ? signal.reason.code : 'cancelled');
  }

  /** Everything a command is checked against before it acts, checked again before the page is read. */
  private async stopReason(command: BrowserCommand, tab: OwnedTab, signal: AbortSignal): Promise<QgpReason | undefined> {
    if (signal.aborted) return this.abortReason(signal);
    const grant = this.deps.grant(command.grant_id);
    const allowed = this.deps.guard.checkGrant(command, grant, this.deps.control(), this.deps.screenshots());
    if (!allowed.ok) return reasonOf(allowed.code);
    if (!grant?.capabilities.includes('browser.read')) return 'capability_not_granted';
    const page = await this.deps.guard.checkTab(tab.handle, grant, true);
    if (!page.ok) return reasonOf(page.code);
    return signal.aborted ? this.abortReason(signal) : undefined;
  }

  /** Whether a screenshot could settle what the page could not. It is only said, never taken here. */
  private visual(command: BrowserCommand, request: QgpVerifyRequest, policy: QgpPolicy, verdict: Verdict, tab: OwnedTab, layout: string | undefined, now: number): QgpReport['visual'] {
    if (request.visual !== 'if_inconclusive' || verdict.verdict !== 'inconclusive') return { status: 'not_requested' };
    if (policy.strategy !== 'dom_then_visual') return { status: 'unavailable', reason: 'consent_missing' };
    if (!this.deps.screenshots()) return { status: 'unavailable', reason: 'advanced_unavailable' };
    if (!layout) return { status: 'unavailable', reason: 'page_unreadable' };
    const expiresAt = now + QGP_LIMITS.evidenceTtlMs;
    this.visualRefs.set(tab.tabId, { commandId: command.command_id, generation: tab.generation, layout, expiresAt });
    return { status: 'available', ref: { generation: tab.generation, layout, expires_at: iso(expiresAt) } };
  }
}
