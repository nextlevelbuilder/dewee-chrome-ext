/**
 * Runs a micro-batch: a short, fixed list of allowlisted actions on one owned tab, carried by one
 * `browser.command` (so ack-before-execute, the command id, cancel and the deadline are the ones
 * every command has). It saves relay round trips and, in the Advanced build, debugger attach and
 * detach cycles; it does not relax anything:
 *
 * - Before every step the live grant, agent, capability, Pause/Stop, cancellation, the shared
 *   tab's origin, tab ownership, the page's origin, Chrome's site access and the person's recent
 *   input are checked again, exactly as at the start of a single command.
 * - Each step then runs the same code as the action alone: stale refs, sensitive fields and the
 *   person's confirmation for risky steps included. There is no approval for a batch as a whole.
 * - The first step that fails or is refused ends the batch. Nothing after it runs and nothing is
 *   retried. The report says how far it got and whether the last step may have changed the page.
 * - Pause, Stop, a revoke, a closed tab or the deadline end the command itself, the way they end
 *   any command (as recipes do): no report of the steps is sent after that.
 *
 * Step params (typed text among them) and results live only in this call; nothing is stored.
 */
import { ACTION_CLASS, BATCH_MAX_RESULT_BYTES, stepResultSchema, utf8Bytes, type BatchStep, type BrowserCommand, type BrowserErrorCode, type ErrorDetails, type StepReceipt } from './protocol';
import { NO_EFFECT, RUN_ENDED } from './recipes/recipe-runner';

type BatchCommand = Extract<BrowserCommand, { action: 'batch' }>;
type BatchResult = { tab: string; steps: StepReceipt[]; completed_count: number; stopped_reason?: BrowserErrorCode; effect_unknown: boolean };
/** One step as the single command it stands for. */
export type StepCommand = Extract<BrowserCommand, { action: BatchStep['action'] }>;

export interface StepContext {
  sideEffect: boolean;
}

/** The executor's own checks and action code, as a batch calls them for each step. */
export interface StepHost {
  /** Everything a single command of this step is checked against before it starts. Throws when refused. */
  check(step: StepCommand): Promise<void>;
  /** Runs the step as the single action it names. */
  run(step: StepCommand, context: StepContext): Promise<unknown>;
  /** The granted page the tab shows; throws when it is gone or left the grant. */
  page(): Promise<{ url: string; title: string }>;
  fail(code: BrowserErrorCode, message?: string): Error;
  /** The code reported for an error, as this connection's Gateway knows it. */
  codeOf(error: unknown): BrowserErrorCode;
  messageOf(error: unknown): string;
  /** The structured details of an error (`element_obscured`, `human_step_required`), if any. */
  detailsOf?(error: unknown): ErrorDetails | undefined;
}

/** The page now in the tab must be in the grant, except to only let time pass. */
export function needsPage(step: { action: string; params: object }): boolean {
  return !(step.action === 'wait' && 'ms' in step.params);
}

/** The single command a step stands for: the batch's envelope with the step's action, params and class. */
export function stepCommand(batch: BatchCommand, step: BatchStep): StepCommand {
  return { ...batch, action: step.action, params: step.params, class: ACTION_CLASS[step.action] } as StepCommand;
}

export async function runBatch(batch: BatchCommand, host: StepHost, signal: AbortSignal, context: StepContext): Promise<BatchResult> {
  const { params } = batch;
  const receipts: StepReceipt[] = [];
  let bytes = 0;
  let stopped: BrowserErrorCode | undefined;
  let effectUnknown = false;

  for (const [index, step] of params.steps.entries()) {
    const single = stepCommand(batch, step);
    // Per step, so a later step that never sent input is not reported as one that may have.
    const stepContext: StepContext = { sideEffect: false };
    try {
      await host.check(single);
      const result = await host.run(single, stepContext);
      if (signal.aborted) throw host.fail('cancelled');
      const checked = stepResultSchema(step.action).safeParse(result);
      // A result that cannot be reported after input went out does not undo the input.
      if (!checked.success) throw host.fail(stepContext.sideEffect ? 'outcome_unknown' : 'internal');
      const receipt: StepReceipt = { index, action: step.action, ok: true, result: checked.data as Record<string, unknown> };
      bytes += utf8Bytes(receipt);
      if (bytes > BATCH_MAX_RESULT_BYTES) throw host.fail(stepContext.sideEffect ? 'outcome_unknown' : 'internal', 'The batch result is too large; read the page in a command of its own');
      receipts.push(receipt);
    } catch (error) {
      if (stepContext.sideEffect) context.sideEffect = true;
      // Pause, Stop, a revoke, the deadline: the command ends the way every command does.
      if (signal.aborted) throw error;
      const code = host.codeOf(error);
      if (RUN_ENDED.has(code)) throw context.sideEffect ? host.fail('outcome_unknown') : error;
      const details = host.detailsOf?.(error);
      receipts.push({ index, action: step.action, ok: false, error_code: code, ...(details ? { error_details: details } : {}) });
      stopped = code;
      effectUnknown = code === 'outcome_unknown' || (stepContext.sideEffect && !NO_EFFECT.has(code));
      break;
    } finally {
      if (stepContext.sideEffect) context.sideEffect = true;
    }
  }

  try {
    // The tab must still be this agent's; the page itself is not named in the report.
    await host.page();
  } catch (error) {
    // A tab that is gone or no longer this agent's ends the command; a page that left the grant is only not named.
    if (signal.aborted) throw error;
    if (RUN_ENDED.has(host.codeOf(error))) throw context.sideEffect ? host.fail('outcome_unknown') : error;
  }
  return {
    tab: params.tab,
    steps: receipts,
    completed_count: receipts.filter((receipt) => receipt.ok).length,
    ...(stopped ? { stopped_reason: stopped } : {}),
    effect_unknown: effectUnknown,
  };
}
