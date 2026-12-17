/**
 * The Ask Dewee page script: the pill on selected text, the action menu, Chrome's right-click
 * entry, the element inspector and the results. It talks to the service worker only: to list the
 * actions offered on this page, to run one over a port, and to open the side panel or Settings.
 * It never holds a credential, and it reads the page only for an action the person started.
 */
import { askActionsResponseSchema, NO_PAGE_ACTIONS, type AskActionsResponse, type PageQuickAction } from '@/protocol/ask-actions';
import { asAskPosition, type AskButtonPosition } from '@/protocol/ask-selection';
import { rankQuickActions } from '@/protocol/quick-action-ranker';
import { askMenuMessageSchema } from '@/protocol/quick-port';
import { openActionDropdown, type ActionDropdown, type DropdownTarget } from './action-dropdown';
import { mountAskPill, selectedText, type PillTarget } from './ask-pill';
import { runQuickAction, type RunEnvironment, type StopRun } from './ask-run-view';
import { askStrings } from './ask-strings';
import { dismissToast } from './ask-toast';
import { rankContextOf, selectedInField, summaryOf, targetLabel, targetMedia, targetRect, targetText, type AskTarget } from './ask-target';
import { trusted, type ByPerson } from './ask-ui';
import { mountInspectorShortcut, startInspector, stepTargetChild, stepTargetParent, watchContextMenuTarget } from './dom-inspector';
import { captureEditableTarget, clearUndoStack, type EditableTarget } from './input-writer';
import { chosenMediaUrls, toMediaChoices, type MediaChoice } from './media-chips';
import type { QuickPortLike } from './quick-run-client';
import { highlightTarget, type TargetHighlight } from './target-highlight';

export interface AskRuntime {
  /** This extension's id: only its service worker may tell the page script what to do. */
  id: string;
  sendMessage(message: unknown): Promise<unknown>;
  connect(name: string): QuickPortLike;
  /** Subscribes to messages from the worker; returns the unsubscribe. */
  onMessage(listener: (message: unknown, sender: { id?: string; tab?: unknown }) => void): () => void;
}

export interface AskController {
  /** Asks the worker again for the placement and the actions (a setting may have changed). */
  refresh(): Promise<void>;
  dispose(): void;
}

export function startAskDewee(doc: Document, runtime: AskRuntime, byPerson: ByPerson = trusted): AskController {
  let config: AskActionsResponse = NO_PAGE_ACTIONS;
  let position: AskButtonPosition = 'auto';
  let lastActionId: string | undefined;
  let dropdown: ActionDropdown | null = null;
  let highlight: TargetHighlight | null = null;
  const runs = new Set<StopRun>();
  const strings = () => askStrings(config.locale);
  const send = (message: unknown) => void runtime.sendMessage(message).catch(() => undefined);

  const refresh = async () => {
    const [place, actions] = await Promise.all([runtime.sendMessage({ type: 'ask.position' }).catch(() => undefined), runtime.sendMessage({ type: 'ask.actions.list' }).catch(() => undefined)]);
    position = asAskPosition(place);
    const parsed = askActionsResponseSchema.safeParse(actions);
    config = parsed.success ? parsed.data : NO_PAGE_ACTIONS;
  };

  const ranked = (target: AskTarget, media: number): PageQuickAction[] => rankQuickActions(config.actions, rankContextOf(target, media));
  const openSidePanel = (target: AskTarget) => {
    const text = targetText(target).trim();
    send({ type: 'ask.openSidePanelWithContext', ...(text ? { text } : {}) });
  };
  const environment = (): RunEnvironment => ({ doc, strings: strings(), locale: config.locale, byPerson, connect: runtime.connect, openSidePanel });

  /**
   * The field holding a selection that the target is not itself (a selection or element inside a
   * reply box, say), kept for Replace. Captured when the menu opens, before focus moves to it.
   */
  let writeBack: EditableTarget | null = null;
  const fieldSelection = (target: AskTarget): EditableTarget | null => {
    if (target.kind === 'editable') return null;
    const field = captureEditableTarget(doc);
    if (field && selectedInField(field) !== '') return field;
    field?.release();
    return null;
  };
  const dropWriteBack = () => {
    writeBack?.release();
    writeBack = null;
  };
  const closeMenu = () => {
    dropdown?.close();
    dropdown = null;
    highlight?.remove();
    highlight = null;
  };
  const start = (target: AskTarget, at: { top: number; left: number }, media: readonly MediaChoice[], action?: PageQuickAction, params?: Record<string, string>, prompt?: string) => {
    // Taken from the menu that kept it, or from the page now when the run starts without a menu.
    const field = writeBack ?? fieldSelection(target);
    writeBack = null;
    closeMenu();
    if (action) lastActionId = action.id;
    // An agent action is a conversation: it continues in the side panel with the target quoted.
    if (action && (action.kind === 'agent' || action.output === 'sidepanel')) {
      field?.release();
      return openSidePanel(target);
    }
    const stop = runQuickAction(environment(), { target, action, prompt, params, mediaUrls: chosenMediaUrls(media), at, ...(field ? { writeBack: field } : {}) });
    runs.add(stop);
  };

  const menuTarget = (target: AskTarget): DropdownTarget | undefined => {
    if (target.kind !== 'element') return undefined;
    return { label: targetLabel(target, strings()), canExpand: stepTargetParent(target.element) !== null, canShrink: stepTargetChild(target.element, target.raw) !== null };
  };
  const openMenu = (target: AskTarget, at: { top: number; left: number }) => {
    closeMenu();
    dropWriteBack();
    // An element the guard holds back gets no menu at all.
    if (target.kind === 'element' && !summaryOf(target)) return;
    writeBack = fieldSelection(target);
    let media = toMediaChoices(targetMedia(target));
    if (target.kind === 'element') highlight = highlightTarget(doc, target.element);
    dropdown = openActionDropdown(doc, {
      at,
      actions: ranked(target, media.length),
      strings: strings(),
      target: menuTarget(target),
      media,
      byPerson,
      onRun: (action, params) => start(target, at, media, action, params),
      onPrompt: (prompt) => start(target, at, media, undefined, undefined, prompt),
      onStep(direction) {
        if (target.kind !== 'element') return null;
        const next = direction === 'parent' ? stepTargetParent(target.element) : stepTargetChild(target.element, target.raw);
        if (!next) return null;
        const stepped: AskTarget = { kind: 'element', element: next, raw: target.raw };
        if (!summaryOf(stepped)) return null;
        target.element = next;
        highlight?.show(next);
        media = toMediaChoices(targetMedia(target));
        return { target: menuTarget(target)!, media };
      },
      onInspect: () => {
        closeMenu();
        dropWriteBack();
        startInspector(doc, { byPerson, onPick: (el) => openMenu({ kind: 'element', element: el, raw: el }, at) });
      },
      onSidePanel: () => {
        closeMenu();
        dropWriteBack();
        openSidePanel(target);
      },
      onCustomize: () => {
        closeMenu();
        dropWriteBack();
        send({ type: 'ask.openOptions' });
      },
      onDismiss: () => {
        closeMenu();
        dropWriteBack();
        if (target.kind === 'editable') target.editable.release();
      },
    });
  };

  const fromPill = (picked: PillTarget): AskTarget | null => {
    if (picked.kind === 'selection') return { kind: 'selection', text: picked.text, range: picked.range };
    const editable = captureEditableTarget(doc);
    return editable ? { kind: 'editable', editable, selected: selectedInField(editable) } : null;
  };
  /** The action the pill's left half runs: the last one used on this page, when it fits this kind of target. */
  const pillAction = (kind: PillTarget['kind']): PageQuickAction | undefined =>
    lastActionId === undefined ? undefined : rankQuickActions(config.actions, kind === 'selection' ? { selection: true } : { editable: true }).find((action) => action.id === lastActionId);
  const pill = mountAskPill(doc, {
    label: (picked) => pillAction(picked.kind)?.name ?? strings().ask,
    menuLabel: () => strings().menu,
    byPerson,
    position: () => position,
    editable: () => config.askInEditable,
    onRun(picked) {
      const target = fromPill(picked);
      if (!target) return;
      const action = pillAction(picked.kind);
      const at = { top: picked.rect.bottom + 8, left: picked.rect.left };
      // No action chosen on this page yet: the pill is the plain "Ask Dewee", which quotes the text in the side panel.
      if (!action) return target.kind === 'selection' ? send({ type: 'ask.selection', text: target.text, url: doc.location.href, title: doc.title }) : openMenu(target, at);
      start(target, at, [], action);
    },
    onMenu(picked, at) {
      const target = fromPill(picked);
      if (target) openMenu(target, at);
    },
  });

  // The element the person right-clicked, for Chrome's "Ask Dewee" menu entry to act on.
  const rightClick = watchContextMenuTarget(doc, byPerson);
  const contextTarget = (): { target: AskTarget; at: { top: number; left: number } } | null => {
    const picked = selectedText(doc);
    if (picked) return { target: { kind: 'selection', text: picked.text, range: picked.range }, at: { top: picked.rect.bottom + 8, left: picked.rect.left } };
    const editable = config.askInEditable ? captureEditableTarget(doc) : null;
    const clicked = rightClick.current();
    if (editable) {
      const rect = targetRect({ kind: 'editable', editable, selected: '' });
      return { target: { kind: 'editable', editable, selected: selectedInField(editable) }, at: { top: clicked?.clientY ?? rect?.bottom ?? 0, left: clicked?.clientX ?? rect?.left ?? 0 } };
    }
    const element = clicked?.semanticTarget.deref();
    const raw = clicked?.rawTarget.deref();
    return clicked && element && raw ? { target: { kind: 'element', element, raw }, at: { top: clicked.clientY, left: clicked.clientX } } : null;
  };
  const unsubscribe = runtime.onMessage((message, sender) => {
    // Only the service worker (this extension, no tab) may ask; a page or another extension cannot.
    if (sender.id !== runtime.id || sender.tab) return;
    const parsed = askMenuMessageSchema.safeParse(message);
    if (!parsed.success) return;
    const found = contextTarget();
    rightClick.clear();
    if (!found) return;
    if (parsed.data.type === 'ask.openAtContextTarget') return openMenu(found.target, found.at);
    const { actionId } = parsed.data;
    // Only an action this page was offered: the worker checks the site filter again when it runs.
    const action = config.actions.find((candidate) => candidate.id === actionId);
    if (!action || (found.target.kind === 'element' && !summaryOf(found.target))) return;
    start(found.target, found.at, toMediaChoices(targetMedia(found.target)), action);
  });

  const inspector = mountInspectorShortcut(doc, {
    byPerson,
    onPick(el) {
      const rect = el.getBoundingClientRect();
      openMenu({ kind: 'element', element: el, raw: el }, { top: rect.top + 8, left: rect.left + 8 });
    },
  });

  return {
    refresh,
    dispose() {
      closeMenu();
      dropWriteBack();
      for (const stop of runs) stop();
      runs.clear();
      dismissToast();
      pill.dispose();
      rightClick.dispose();
      inspector.dispose();
      unsubscribe();
      clearUndoStack();
    },
  };
}
