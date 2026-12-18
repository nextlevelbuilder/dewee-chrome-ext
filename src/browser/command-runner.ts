/**
 * Receipt of `browser.command` events: validate, acknowledge, execute, report. The ack goes out as
 * soon as the command is valid, and work starts only after the Gateway answered it: the Gateway
 * treats a command without a confirmed ack as not run (it fails it with `device_unresponsive` or
 * `device_offline`), so running it anyway could repeat a side effect when the agent retries. A
 * rejected ack never runs: `NOT_FOUND` means the Gateway already finished the command, so no result
 * is sent; after any other failure (socket closed, request timeout) the Gateway may still have
 * recorded the ack, so a best-effort `cancelled` result follows. Otherwise exactly one result follows. A command
 * id seen before is never executed again, so a duplicate event cannot repeat a side effect.
 * Cancellation, Pause/Stop, revocation and the deadline abort the command, also while its ack is
 * pending (then it never runs); if it may already have had an effect the result is
 * `outcome_unknown`, and the agent has to snapshot again.
 *
 * At-most-once holds only while this worker lives: the seen ids are kept in memory. After the
 * service worker restarts, not running a command twice relies on the Gateway, which does not
 * resend a command it already dispatched (it reports `outcome_unknown` or `timeout` instead).
 */
import { CommandError, type ExecutionContext } from './executor';
import { RelayError } from './transport';
import { actionResultSchemas, commandClass, parseCommand, wireErrorCode, type BrowserCommand, type BrowserErrorCode, type ErrorDetails, type MethodParams, type NextStep } from './protocol';
import { explainQgp, parseQgp, qgpReportSchema, splitQgp, type QgpReport } from './qgp/contract';
import { narrowForCommand, type QgpPolicy } from './qgp/policy';
import { failureReport } from './qgp/verifier';

export const MAX_IN_FLIGHT = 8;
/** Longest a single command may run here, whatever deadline it carries (also keeps `setTimeout` in range). */
export const MAX_COMMAND_MS = 120_000;
const MAX_SEEN = 1_000;

export interface RunnerDeps {
  ack(params: MethodParams<'browser.command.ack'>): Promise<unknown>;
  result(params: MethodParams<'browser.command.result'>): Promise<unknown>;
  execute(command: BrowserCommand, signal: AbortSignal, context: ExecutionContext): Promise<Record<string, unknown>>;
  /** The device this socket is attached as; commands for another device are refused. */
  deviceId(): string | null;
  /**
   * A command that ran here ended (for the side panel's timeline): its outcome only, no page data.
   * A command refused or cancelled before it ran (including while its ack was pending) is not shown.
   */
  onFinished?(command: BrowserCommand, outcome: { ok: true } | { ok: false; code: BrowserErrorCode }, report?: QgpReport): void;
  /**
   * The person's action-check policy, when this connection negotiated QGP and they have it on;
   * null otherwise. A command that carries `qgp` is then refused whole, before its ack.
   */
  qgp?(): QgpPolicy | null;
  /**
   * The relay contract the Gateway agreed to at attach; 1 when it was not said. Errors go out as
   * that contract knows them: under contract 1 no newer code and no `details`.
   */
  relayContract?(): number;
  /**
   * The proposed relay extensions this connection negotiated and the person has turned on. An
   * `observe` or a `batch` outside them is refused whole, before its ack.
   */
  extensions?(): { observation: boolean; batch: boolean };
  now?(): number;
}

type AckOutcome = { state: 'acked' } | { state: 'rejected'; error: unknown } | { state: 'aborted' };

interface Running {
  command: BrowserCommand;
  controller: AbortController;
  context: ExecutionContext;
}

const MESSAGES: Partial<Record<BrowserErrorCode, string>> = {
  cancelled: 'The command was cancelled',
  grant_revoked: 'The person revoked the grant; ask them to grant access again',
  grant_expired: 'The grant expired; ask the person to grant access again',
  timeout: 'The command reached its deadline',
  outcome_unknown: 'The command was interrupted after it may have changed the page; take a new snapshot',
  invalid_params: 'The command is not valid',
  busy: 'Too many commands are running on this device',
  permission_denied: 'The command is for another device',
  internal: 'The command failed in the extension',
  unsupported_capability: 'This connection did not negotiate action checks (qgp_contract)',
  element_obscured: 'Another element covers this one; close or dismiss it, then take a new snapshot',
  element_disabled: 'This element is disabled; wait until the page enables it',
  element_not_visible: 'This element is not shown on the page; scroll it into view or take a new snapshot',
  human_step_required: 'The person has to finish a step on this page before the agent can continue',
};

/** What to do after an error, for relay contract 2: a fixed word per code, never anything from the page. */
const NEXT_STEP: Partial<Record<BrowserErrorCode, NextStep>> = {
  stale_ref: 'snapshot',
  element_not_found: 'snapshot',
  outcome_unknown: 'snapshot',
  element_obscured: 'dismiss_overlay',
  element_not_visible: 'scroll_into_view',
  element_disabled: 'wait_and_retry',
  sensitive_field: 'ask_person',
  human_step_required: 'ask_person',
};

type FailureParams = Extract<MethodParams<'browser.command.result'>, { ok: false }>;

function isInvalidRequest(error: unknown): boolean {
  return error instanceof RelayError && error.code.toLowerCase() === 'invalid_request';
}

/** The same error result without `details.next_step` (and without `details` once empty); undefined when it had none. */
export function withoutNextStep(params: FailureParams): FailureParams | undefined {
  const details = params.error.details;
  if (!details || details.next_step === undefined) return undefined;
  const { next_step: _dropped, ...rest } = details;
  const error = { code: params.error.code, message: params.error.message, ...(Object.keys(rest).length > 0 ? { details: rest } : {}) };
  return { ...params, error };
}

export class CommandRunner {
  private readonly running = new Map<string, Running>();
  private readonly seen = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: RunnerDeps) {
    this.now = deps.now ?? Date.now;
  }

  get size(): number {
    return this.running.size;
  }

  /** Handles one `browser.command` payload; resolves when its result was sent (or could not be). */
  async handle(payload: unknown): Promise<void> {
    // The `qgp` field rides beside the relay envelope, which is validated exactly as before.
    const split = splitQgp(payload);
    const parsed = parseCommand(split.payload);
    if (!parsed.ok) {
      if (parsed.commandId && this.remember(parsed.commandId)) await this.fail(parsed.commandId, 'invalid_params');
      return;
    }
    const command = parsed.command;
    if (!this.remember(command.command_id)) return;
    if (command.device_id !== this.deps.deviceId()) return this.fail(command.command_id, 'permission_denied');
    const deadline = Date.parse(command.deadline);
    if (deadline <= this.now()) return this.fail(command.command_id, 'timeout');
    if (this.running.size >= MAX_IN_FLIGHT) return this.fail(command.command_id, 'busy');

    const refused = this.unnegotiated(command);
    if (refused) return this.fail(command.command_id, 'unsupported_capability', new CommandError('unsupported_capability', refused));

    const controller = new AbortController();
    const context: ExecutionContext = { sideEffect: false };
    if (split.qgp !== undefined) {
      // Never half-served: without the negotiated contract, or with a check this extension does
      // not know, the command does not run at all (no ack, no input).
      const policy = this.deps.qgp?.() ?? null;
      if (!policy) return this.fail(command.command_id, 'unsupported_capability');
      const asked = parseQgp(command.action, split.qgp);
      if (!asked.ok) return this.fail(command.command_id, 'invalid_params', new CommandError('invalid_params', explainQgp(asked.rejection, asked.issues)));
      context.qgp = { request: asked.request, policy: asked.request.use === 'visual' ? policy : narrowForCommand(policy, asked.request.verify) };
    }
    this.running.set(command.command_id, { command, controller, context });
    const timer = setTimeout(() => controller.abort(new CommandError('timeout')), Math.min(deadline - this.now(), MAX_COMMAND_MS));
    try {
      const ack = await this.acknowledge(command.command_id, controller.signal);
      if (ack.state === 'rejected') {
        // NOT_FOUND: the Gateway already answered this command itself, a result would only be refused.
        // Otherwise the Gateway may have recorded the ack; tell it the command never ran.
        if (!(ack.error instanceof RelayError && ack.error.code === 'NOT_FOUND')) await this.fail(command.command_id, 'cancelled');
        return;
      }
      // Stopped before anything ran: report why, so the Gateway does not wait for the deadline.
      if (ack.state === 'aborted' || controller.signal.aborted) return await this.fail(command.command_id, this.codeFor(controller.signal.reason, controller.signal, context));
      const result = await this.deps.execute(command, controller.signal, context);
      if (controller.signal.aborted) throw controller.signal.reason;
      const checked = actionResultSchemas[command.action].safeParse(result);
      // A result that cannot be reported (say, a page url over the limit) after an interaction does
      // not undo it: the action may have run, so the agent must not simply repeat it.
      if (!checked.success) throw new CommandError(commandClass(command) === 'interact' || context.sideEffect ? 'outcome_unknown' : 'internal');
      // The report goes beside the result: the action ran, and what the checks found is said apart from that.
      const report = this.checked(context.qgp?.report);
      // A batch that stopped early ran, but the timeline shows the step that stopped it (a handoff among them).
      const stopped = command.action === 'batch' ? (checked.data as { stopped_reason?: BrowserErrorCode }).stopped_reason : undefined;
      this.deps.onFinished?.(command, stopped ? { ok: false, code: stopped } : { ok: true }, report);
      await this.deps.result({ command_id: command.command_id, ok: true, result: checked.data as Record<string, unknown>, ...(report ? { qgp: report } : {}) }).catch(() => undefined);
    } catch (error) {
      const code = this.codeFor(error, controller.signal, context);
      const report = this.checked(context.qgp ? failureReport(command, context.qgp, code, this.now()) : undefined);
      this.deps.onFinished?.(command, { ok: false, code }, report);
      await this.fail(command.command_id, code, error, report);
    } finally {
      clearTimeout(timer);
      this.running.delete(command.command_id);
    }
  }

  cancel(commandId: string, code: BrowserErrorCode = 'cancelled'): boolean {
    const running = this.running.get(commandId);
    if (!running) return false;
    running.controller.abort(new CommandError(code));
    return true;
  }

  /** Aborts the running commands that match (a revoked grant, a closed tab, the person's own input). */
  cancelWhere(match: (command: BrowserCommand) => boolean, code: BrowserErrorCode = 'cancelled'): number {
    let count = 0;
    for (const { command } of [...this.running.values()]) {
      if (match(command) && this.cancel(command.command_id, code)) count += 1;
    }
    return count;
  }

  cancelAll(code: BrowserErrorCode = 'cancelled'): number {
    return this.cancelWhere(() => true, code);
  }

  /** Sends the ack and waits for the Gateway's answer, or for the command to be aborted first. */
  private acknowledge(commandId: string, signal: AbortSignal): Promise<AckOutcome> {
    if (signal.aborted) return Promise.resolve({ state: 'aborted' });
    return new Promise((resolve) => {
      const onAbort = () => resolve({ state: 'aborted' });
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve()
        .then(() => this.deps.ack({ command_id: commandId }))
        .then(
          (): AckOutcome => ({ state: 'acked' }),
          (error: unknown): AckOutcome => ({ state: 'rejected', error }),
        )
        .then((outcome) => {
          signal.removeEventListener('abort', onAbort);
          resolve(outcome);
        });
    });
  }

  /** Why a command of a relay extension cannot run on this connection, or null when it can. */
  private unnegotiated(command: BrowserCommand): string | null {
    if (command.action !== 'observe' && command.action !== 'batch') return null;
    const on = this.deps.extensions?.() ?? { observation: false, batch: false };
    if (command.action === 'batch' && !on.batch) return 'This connection did not negotiate micro-batches (batch_contract)';
    if (command.action === 'observe' && !on.observation) return 'This connection did not negotiate structured observations (observation_contract)';
    return null;
  }

  private codeFor(error: unknown, signal: AbortSignal, context: ExecutionContext): BrowserErrorCode {
    const reason = signal.aborted && signal.reason instanceof CommandError ? signal.reason.code : null;
    if (reason) return context.sideEffect ? 'outcome_unknown' : reason;
    return error instanceof CommandError ? error.code : 'internal';
  }

  /** A report is sent only in the contract's own shape; it holds reason codes, never page content. */
  private checked(report: QgpReport | undefined): QgpReport | undefined {
    return report && qgpReportSchema.safeParse(report).success ? report : undefined;
  }

  private async fail(commandId: string, code: BrowserErrorCode, error?: unknown, report?: QgpReport): Promise<void> {
    // Messages are fixed text per code: page content, typed text and element names never go in them.
    const raised = error instanceof CommandError && error.code === code ? error : undefined;
    const own = raised && raised.message !== code ? raised.message : undefined;
    const message = own ?? MESSAGES[code] ?? code;
    const contract = this.deps.relayContract?.() ?? 1;
    // Details are enumerated words; a contract 1 Gateway refuses a result that carries them.
    const nextStep = NEXT_STEP[code];
    const details: ErrorDetails | undefined = contract >= 2 && (raised?.details || nextStep) ? { ...raised?.details, ...(nextStep ? { next_step: nextStep } : {}) } : undefined;
    await this.sendFailure({ command_id: commandId, ok: false, error: { code: wireErrorCode(code, contract), message: message.slice(0, 500), ...(details ? { details } : {}) }, ...(report ? { qgp: report } : {}) });
  }

  /**
   * Sends an error result. A relay contract 2 Gateway released before it knew `details.next_step`
   * refuses the whole result with `INVALID_REQUEST`, and would then wait for the command's deadline:
   * the result goes once more without the hint (the rest of it unchanged). Never more than one
   * retry; a refusal of that one too is logged by code only, never with page content.
   */
  private async sendFailure(params: FailureParams): Promise<void> {
    const fallback = withoutNextStep(params);
    try {
      await this.deps.result(params);
      return;
    } catch (error) {
      if (!fallback || !isInvalidRequest(error)) return;
    }
    try {
      await this.deps.result(fallback);
    } catch (error) {
      console.warn('Browser command result refused after the next-step fallback', { code: error instanceof RelayError ? error.code : 'unknown', error_code: fallback.error.code });
    }
  }

  private remember(commandId: string): boolean {
    if (this.seen.has(commandId)) return false;
    this.seen.add(commandId);
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value as string);
    return true;
  }
}
