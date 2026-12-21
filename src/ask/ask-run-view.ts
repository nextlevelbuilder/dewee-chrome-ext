/**
 * Runs one quick action for a target and shows its result where the action says: a popover that
 * streams the answer, a verdict badge on the post, or a short notice. A result of another kind than
 * the action's output expects is shown where that kind belongs. Text is written into a field
 * only through the input writer, which keeps an Undo step and refuses sensitive fields.
 */
import type { PageQuickAction } from '@/protocol/ask-actions';
import { QUICK_ACTION_LIMITS } from '@/protocol/quick-action-limits';
import { REPLACING_OUTPUTS } from '@/protocol/quick-actions';
import type { GuardStatus, QuickPortEvent } from '@/protocol/quick-port';
import type { Locale } from '@/shared/locale';
import { askErrorText, type AskStrings } from './ask-strings';
import { collectContext, targetRect, type AskTarget } from './ask-target';
import { showToast } from './ask-toast';
import type { ByPerson } from './ask-ui';
import { autoReplace, undoLastWrite, writeToTarget, type EditableTarget, type WriteMode } from './input-writer';
import { startQuickRun, type QuickPortLike, type QuickRun, type QuickRunRequest } from './quick-run-client';
import { openResultPopover, type ResultPopover } from './result-popover';
import { attachBadge, type VerdictBadge } from './verdict-badge';

export interface RunEnvironment {
  doc: Document;
  strings: AskStrings;
  locale: Locale;
  byPerson?: ByPerson;
  connect(name: string): QuickPortLike;
  /** Continue with this target in the side panel. */
  openSidePanel(target: AskTarget): void;
}

export interface RunSpec {
  target: AskTarget;
  /** The action to run, or a prompt typed into the menu. */
  action?: PageQuickAction;
  prompt?: string;
  params?: Record<string, string>;
  mediaUrls: readonly string[];
  /**
   * The text field holding the selection when the target itself is not the field (a selection or an
   * element inside it): kept when the menu opened, since focus moves to the menu, for Replace.
   */
  writeBack?: EditableTarget;
  /** Where the pill or the menu was. */
  at: { top: number; left: number };
}

/** Stops showing and running; for when the page script is turned off under the page. */
export type StopRun = () => void;

export function runQuickAction(env: RunEnvironment, spec: RunSpec, confirmedInjectionOverride = false): StopRun {
  const { doc, strings } = env;
  const { target, action } = spec;
  const output = action?.output ?? 'popover';
  const editable = target.kind === 'editable' ? target.editable : (spec.writeBack ?? null);
  const selectionOnly = target.kind !== 'editable' && editable !== null;
  const request: QuickRunRequest = {
    ...(action ? { actionId: action.id } : { customPrompt: spec.prompt }),
    ...(spec.params && Object.keys(spec.params).length > 0 ? { params: spec.params } : {}),
    context: collectContext(target, action ? action.context : null, spec.mediaUrls),
    ...(confirmedInjectionOverride ? { confirmedInjectionOverride: true } : {}),
  };
  let run: QuickRun | null = null;
  let popover: ResultPopover | null = null;
  let badge: VerdictBadge | null = null;
  let guard: GuardStatus | null = null;
  // A follow-up conversation in the card: earlier answers and questions, answer first.
  const turns: string[] = [];
  let followingUp = false;
  let lastFollowUp: { turns: string[]; question: string } | null = null;
  // Only an answer in words takes follow-up questions: a typed prompt or a generate action.
  const takesFollowUps = !action || action.kind === 'quick_generate';
  const askFollowUp = (question: string) => {
    const answer = popover?.text() ?? '';
    if (!popover || answer === '') return;
    turns.push(answer.slice(0, QUICK_ACTION_LIMITS.historyAnswer));
    const followUp = { turns: [...turns], question };
    turns.push(question);
    followingUp = true;
    lastFollowUp = followUp;
    run?.dispose();
    popover.asked(question);
    run = startQuickRun(env.connect, { ...request, followUp }, onEvent);
  };
  /** Retry sends the failed follow-up again and keeps the conversation; without one, the action starts over. */
  const retry = () => {
    if (!lastFollowUp || !popover) return again();
    run?.dispose();
    popover.restart();
    run = startQuickRun(env.connect, { ...request, followUp: lastFollowUp }, onEvent);
  };
  /** Whether one more question fits the server's limits on the earlier turns. */
  const roomForFollowUp = (answer: string) => {
    const count = 1 + turns.length + 1;
    const total = [...turns, answer].reduce((sum, turn) => sum + Math.min(turn.length, QUICK_ACTION_LIMITS.historyAnswer), 0) + QUICK_ACTION_LIMITS.instruction * 2;
    return count <= QUICK_ACTION_LIMITS.historyTurns && total <= QUICK_ACTION_LIMITS.historyTotal;
  };
  const again = (override = false) => {
    run?.dispose();
    popover?.close();
    badge?.remove();
    stop = runQuickAction(env, spec, override);
  };
  const errorText = (event: Extract<QuickPortEvent, { type: 'quick.error' }>) => askErrorText(env.locale, event.code);

  const ensurePopover = (): ResultPopover =>
    (popover ??= openResultPopover(doc, {
      at: spec.at,
      title: action?.name ?? strings.ask,
      strings,
      editable: editable !== null,
      selectionOnly,
      byPerson: env.byPerson,
      onStop: () => run?.stop(),
      onRetry: retry,
      onSidePanel: () => env.openSidePanel(target),
      onWrite: (mode, text) => editable !== null && writeToTarget(editable, mode, text).ok,
      onUndo: () => editable !== null && undoLastWrite(editable).ok,
      onConfirmGuard: () => again(true),
      ...(takesFollowUps ? { onFollowUp: askFollowUp } : {}),
      onClose: () => {
        run?.dispose();
        editable?.release();
      },
    }));

  const ensureBadge = (): VerdictBadge =>
    (badge ??= attachBadge(doc, target.kind === 'element' ? target.element : (targetRect(target) ?? { top: spec.at.top, bottom: spec.at.top, left: spec.at.left, right: spec.at.left }), {
      strings,
      byPerson: env.byPerson,
      onCancel: () => run?.dispose(),
      onRetry: () => again(),
      onSidePanel: () => env.openSidePanel(target),
    }));
  const closePopover = () => {
    popover?.close();
    popover = null;
  };
  const removeBadge = () => {
    badge?.remove();
    badge = null;
  };

  if (output === 'badge') ensureBadge();
  else if (output !== 'toast') ensurePopover();
  else showToast(doc, strings.working, { byPerson: env.byPerson });

  /** Replaces the field's text without a preview when the action asks for it and every condition holds. */
  const settle = (text: string) => {
    if (followingUp || !action?.autoReplace || !editable || selectionOnly || !REPLACING_OUTPUTS.includes(output) || text === '') return;
    // A field action run on text selected in the field changes that text only.
    const selected = target.kind === 'editable' && target.selected !== '';
    const mode: WriteMode = output === 'replace_input' && !selected ? 'replace_all' : 'replace_selection';
    // Only a guard that answered "clean" clears the content; no answer counts as flagged.
    const result = autoReplace(editable, mode, text, { injectionFlagged: guard !== 'clean' });
    if (!result.ok) return popover?.note(strings.preview);
    popover?.wrote();
    showToast(doc, strings.replaced, { byPerson: env.byPerson, action: { label: strings.undo, run: () => void undoLastWrite(editable) } });
  };

  const onEvent = (event: QuickPortEvent) => {
    switch (event.type) {
      case 'quick.started':
        return popover?.started(event.transport === 'chat_stream');
      case 'quick.guard':
        guard = event.status;
        // A warning that needs an answer is shown even for an action that has no popover of its own.
        if (event.confirmationRequired) ensurePopover();
        return popover?.guard(event.status, event.confirmationRequired);
      case 'message.delta':
        return popover?.append(event.delta);
      // What arrived decides where it is shown, whatever output the action was set to: a person can
      // give any kind of action any output in Settings, and a result must never be dropped.
      case 'message.completed':
        // An answer in words for an action set to show a badge or only a notice: it is shown as text.
        if (!popover) {
          removeBadge();
          ensurePopover();
        }
        popover?.complete(event.text);
        popover?.canAsk(roomForFollowUp(event.text));
        // Never end a cut answer silently: say so, and point at the side panel for the rest.
        if (event.truncated) popover?.note(strings.truncated);
        return settle(event.text);
      case 'quick.verdict':
        // A verdict for an action set to show text: the badge is the one place that can show it.
        closePopover();
        return ensureBadge().verdict(event);
      case 'quick.memorized':
        // Nothing to read or write back, so a popover or a badge left open would wait forever.
        closePopover();
        removeBadge();
        return void showToast(doc, strings.memorized, { byPerson: env.byPerson });
      case 'quick.stopped':
        removeBadge();
        if (popover) return popover.stopped();
        return void showToast(doc, strings.stopped, { byPerson: env.byPerson });
      case 'quick.error':
        if (badge) return badge.fail(errorText(event));
        if (popover) return popover.fail(errorText(event));
        return void showToast(doc, errorText(event), { byPerson: env.byPerson });
    }
  };
  run = startQuickRun(env.connect, request, onEvent);
  let stop: StopRun = () => {
    run?.dispose();
    popover?.close();
    badge?.remove();
  };
  return () => stop();
}
