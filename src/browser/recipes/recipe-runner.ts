/**
 * Runs the steps of a recipe in one command (docs/adr/adr-005). The runner decides nothing about
 * the page itself: every step becomes the single action it names and goes through the executor,
 * so it passes the same checks as that action would alone (grant, Pause/Stop, origin, generation,
 * sensitive fields, the hit test). What is new here is small:
 *
 * - a step's target is found by its Semantic Locator, on the page as it is when the step runs;
 * - the whole run is pinned to the recipe's one origin;
 * - a recipe that writes is shown to the person once, as a Recipe Receipt, before anything runs;
 * - the answer is a report: which steps ran, where the run stopped and why. Whether a failure may
 *   have changed the page is judged for the step that failed, not for the run.
 *
 * Nothing of a run is stored: parameters, page text and candidates live in this call only.
 */
import type { DriverResponse } from '../adapters/page-driver';
import { approvalPreview, type RecipeReceipt, type ReceiptStep } from '../approvals';
import { urlOrigin } from '../policy';
import type { ActionParams, ActionResult, BrowserErrorCode, Grant, PressKey, RecipeStep } from '../protocol';
import { hasSecretWord } from '../sensitive';
import type { Locator } from './locator';

/** A recipe step as the single action the executor runs for it; the executor adds the tab. */
export type StepAction =
  | { action: 'navigate'; url: string }
  | { action: 'click'; ref: string; generation: number }
  | { action: 'type'; ref: string; generation: number; text: string; submit: boolean }
  | { action: 'press'; key: PressKey }
  | { action: 'wait'; ms: number }
  | { action: 'wait'; text: string };

/** What the person agreed to on the receipt, asked when a step would otherwise show its own card. */
export interface ShownStep {
  action: 'click' | 'type';
  target: string;
  submit: boolean;
}

/** One step's own view of the command: whether its input may have reached the page. */
export interface StepContext {
  sideEffect: boolean;
  /** The receipt showed exactly this action on this target, so it needs no second card. */
  approved?(shown: ShownStep): boolean;
}

export type Located = Extract<DriverResponse, { ok: true; op: 'locateControl' }>;

/** What the runner needs from the executor. Every method throws the executor's `CommandError`. */
export interface RecipeHost {
  /**
   * Grant, Pause/Stop, cancellation, the shared tab and the page the tab shows now. With `pinned`
   * the tab must show the recipe's origin, not just any granted one. Returns the tab's address.
   */
  check(pinned: boolean): Promise<string>;
  locate(locator: Locator): Promise<Located>;
  run(step: StepAction, context: StepContext): Promise<unknown>;
  /** Shows the Recipe Receipt; false unless the person approved it. */
  receipt(receipt: RecipeReceipt, signal: AbortSignal): Promise<boolean>;
  /** Where the tab is now; it must still be in the grant. */
  page(): Promise<ActionResult['click']>;
  generation(): number;
  fail(code: BrowserErrorCode, message?: string): Error;
  codeOf(error: unknown): BrowserErrorCode;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

type RecipeParams = ActionParams['recipe_run'];
type RecipeResult = ActionResult['recipe_run'];
type StepReport = RecipeResult['steps'][number];

/** Steps that send input to the page: a recipe with one is shown to the person first. */
const WRITES: ReadonlySet<RecipeStep['action']> = new Set(['click', 'type', 'select', 'press']);
/** While the receipt waits, the grant, Pause/Stop and the tab's site are looked at this often. */
export const RECEIPT_RECHECK_MS = 500;
/**
 * Codes the page or the person answers with before any input went out: an element that could not
 * be used, a refusal, a denial. After input, the adapters answer `outcome_unknown` instead.
 */
export const NO_EFFECT: ReadonlySet<BrowserErrorCode> = new Set(['stale_ref', 'element_not_found', 'element_not_interactable', 'element_obscured', 'element_disabled', 'element_not_visible', 'human_step_required', 'sensitive_field', 'approval_denied', 'invalid_params', 'unsupported_capability', 'busy']);
/** The run itself was ended (the grant, the device, the tab): reported as the command's error, like any command. */
export const RUN_ENDED: ReadonlySet<BrowserErrorCode> = new Set(['cancelled', 'device_paused', 'no_grant', 'grant_expired', 'grant_revoked', 'capability_not_granted', 'tab_closed', 'tab_not_owned']);
/** Parameter names that say the value is a credential; `hasSecretWord` knows the password and code words. */
const CREDENTIAL_PARAM = /token|secret|credential|api_?key|auth|session|cookie/;
const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]{0,39})\s*\}\}/g;
const EXTRACT_STATE_MAX = 600;

/** A `navigate` address with its placeholders filled, URL-encoded. It must stay on the recipe's origin. */
function boundUrl(template: string, origin: string, values: Record<string, string>, host: RecipeHost): string {
  let missing = false;
  const filled = template.replace(PLACEHOLDER, (_, name: string) => {
    const value = values[name];
    if (value === undefined) missing = true;
    return encodeURIComponent(value ?? '');
  });
  if (missing || filled.includes('{{')) throw host.fail('invalid_params', 'A recipe parameter has no value');
  if (urlOrigin(filled) !== origin) throw host.fail('invalid_params', "A navigate step leaves the recipe's site");
  return filled;
}

/** The step as the receipt shows it: what the recipe says, and the start of each value it will enter. */
function receiptStep(step: RecipeStep, values: Record<string, string>): ReceiptStep {
  switch (step.action) {
    case 'navigate':
      return { action: 'navigate' };
    case 'press':
      return { action: 'press', key: step.key };
    case 'wait':
      return { action: 'wait' };
    case 'type':
    case 'select': {
      // A parameter named like a secret is not echoed, whatever it holds.
      const value = values[step.param] ?? '';
      const preview = hasSecretWord(step.param) || CREDENTIAL_PARAM.test(step.param) ? '' : approvalPreview(value);
      return { action: step.action, role: step.locator.role, name: step.locator.name, param: step.param, ...(preview ? { preview } : {}), ...(step.action === 'type' && step.submit ? { submit: true } : {}) };
    }
    default:
      return { action: step.action, role: step.locator.role, name: step.locator.name };
  }
}

/**
 * Waits for the person's answer to the receipt. While it waits, the grant, Pause/Stop and the site
 * the tab shows are checked again and again: any of them changing denies the receipt.
 */
async function approveReceipt(receipt: RecipeReceipt, host: RecipeHost, signal: AbortSignal): Promise<void> {
  const shown = urlOrigin(await host.check(false));
  const waiting = new AbortController();
  const onAbort = () => waiting.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  let refusal: unknown;
  const watching = (async () => {
    for (;;) {
      await host.sleep(RECEIPT_RECHECK_MS, waiting.signal);
      if (urlOrigin(await host.check(false)) !== shown) throw host.fail('origin_not_granted', 'The tab went to another site while the recipe waited for approval');
    }
  })().catch((error: unknown) => {
    if (waiting.signal.aborted) return;
    refusal = error;
    waiting.abort();
  });
  const approved = await (signal.aborted ? Promise.resolve(false) : host.receipt(receipt, waiting.signal)).finally(async () => {
    waiting.abort();
    signal.removeEventListener('abort', onAbort);
    await watching;
  });
  if (refusal !== undefined) throw refusal;
  if (!approved) throw host.fail('approval_denied', 'The person did not approve this recipe');
}

export async function runRecipe(params: RecipeParams, grant: Grant, host: RecipeHost, signal: AbortSignal, context: { sideEffect: boolean }): Promise<RecipeResult> {
  const { origin, steps } = params;
  const values = params.params ?? {};
  // ---- Before anything runs: the recipe must be one this build can run to its end. ----
  if (!grant.origins.includes(origin)) throw host.fail('origin_not_granted', "The recipe's site is not in the grant");
  if (steps.some((step) => step.action === 'select')) throw host.fail('unsupported_capability', 'This extension cannot run select steps yet');
  const canRead = grant.capabilities.includes('browser.read');
  if (!canRead && steps.some((step) => step.action === 'extract')) throw host.fail('capability_not_granted', 'The grant does not allow browser.read');
  const urls = new Map<number, string>();
  steps.forEach((step, index) => {
    if (step.action === 'navigate') urls.set(index, boundUrl(step.url, origin, values, host));
    else if ((step.action === 'type' || step.action === 'select') && values[step.param] === undefined) throw host.fail('invalid_params', 'A recipe parameter has no value');
  });

  // ---- One receipt for a recipe that writes, before its first step. ----
  const shown = steps.some((step) => WRITES.has(step.action));
  if (shown) await approveReceipt({ name: params.name ?? '', origin, steps: steps.map((step) => receiptStep(step, values)) }, host, signal);

  const reports: StepReport[] = [];
  let completed = 0;
  let outcome: Pick<RecipeResult, 'status' | 'stopped_reason' | 'effect_unknown' | 'drift'> = { status: 'completed' };
  /** A page that was rebuilt since the last ref was handed out starts a new generation: look once more. */
  const locate = async (locator: Locator): Promise<Located> => {
    try {
      return await host.locate(locator);
    } catch (error) {
      if (host.codeOf(error) !== 'stale_ref') throw error;
      return host.locate(locator);
    }
  };

  for (const [index, step] of steps.entries()) {
    const started = host.now();
    const named = 'locator' in step ? step.locator.name : undefined;
    const submits = step.action === 'type' && step.submit === true;
    const stepContext: StepContext = {
      sideEffect: false,
      // Only what the receipt showed: this step, on an element with exactly the name it showed.
      approved: (asked) => shown && step.action === asked.action && named === asked.target && submits === asked.submit,
    };
    const report = (status: StepReport['status'], extra: Partial<StepReport> = {}): StepReport => ({
      step_index: index,
      action: step.action,
      status,
      elapsed_ms: Math.max(0, Math.round(host.now() - started)),
      // Nothing here verifies a postcondition, so none is ever reported as met.
      postcondition_verdict: 'skipped',
      ...extra,
    });
    try {
      await host.check(step.action !== 'navigate');
      let extracted: StepReport['extracted'];
      if (step.action === 'navigate') {
        await host.run({ action: 'navigate', url: urls.get(index) as string }, stepContext);
      } else if (step.action === 'press') {
        await host.run({ action: 'press', key: step.key }, stepContext);
      } else if (step.action === 'wait') {
        await host.run(step.text !== undefined ? { action: 'wait', text: step.text } : { action: 'wait', ms: step.ms ?? 0 }, stepContext);
      } else if (step.action !== 'select') {
        const located = await locate(step.locator);
        if (!located.found) {
          reports.push(report('drift'));
          // Candidates are page text: they go only to a grant that may read the page.
          outcome = { status: 'drift', stopped_reason: 'recipe_drift', drift: { step_index: index, reason: located.drift, role: step.locator.role, candidates: canRead ? located.candidates : [] } };
          break;
        }
        const target = { ref: located.ref, generation: host.generation() };
        if (step.action === 'click') await host.run({ action: 'click', ...target }, stepContext);
        else if (step.action === 'type') await host.run({ action: 'type', ...target, text: values[step.param] as string, submit: submits }, stepContext);
        else extracted = { role: located.role, name: located.name, state: located.state.trim().slice(0, EXTRACT_STATE_MAX) };
      }
      reports.push(report('ok', extracted ? { extracted } : {}));
      completed += 1;
    } catch (error) {
      const code = host.codeOf(error);
      if (stepContext.sideEffect) context.sideEffect = true;
      // Pause, Stop, a revoke, the deadline: the command ends the way every command does.
      if (signal.aborted) throw error;
      if (RUN_ENDED.has(code)) throw context.sideEffect ? host.fail('outcome_unknown') : error;
      reports.push(report('failed', { code }));
      const unknown = code === 'outcome_unknown' || (stepContext.sideEffect && !NO_EFFECT.has(code));
      outcome = { status: 'failed', stopped_reason: code, ...(unknown ? { effect_unknown: true } : {}) };
      break;
    } finally {
      if (stepContext.sideEffect) context.sideEffect = true;
    }
  }

  let page: ActionResult['click'];
  try {
    page = await host.page();
  } catch (error) {
    // Without the page's address nothing can be reported; after input, that does not mean nothing happened.
    throw context.sideEffect ? host.fail('outcome_unknown') : error;
  }
  return { ...page, recipe_id: params.recipe_id, recipe_version: params.recipe_version, completed_count: completed, steps: reports, ...outcome };
}
