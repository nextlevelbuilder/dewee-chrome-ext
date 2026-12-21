/**
 * The in-page card that shows a quick action's answer as it streams. The answer is Markdown written
 * by a model, so it is untrusted: it goes through the extension's sanitizer (no scripts, no images,
 * no markup of its own) before it is shown, and it changes the page's text only when the person
 * presses Replace or Insert.
 */
import type { GuardStatus } from '@/protocol/quick-port';
import { renderMarkdown } from '@/shared/markdown';
import type { AskStrings } from './ask-strings';
import { ICONS, button, h, mountUi, onPress, placeBox, trusted, type ByPerson } from './ask-ui';
import type { WriteMode } from './input-writer';

const STYLE = `
.result { width: 360px; max-width: calc(100vw - 16px); max-height: min(480px, calc(100vh - 16px)); display: flex; flex-direction: column; overflow: hidden; }
.bar { cursor: move; user-select: none; touch-action: none; justify-content: space-between; padding: 6px 6px 6px 12px; border-bottom: 1px solid var(--line); font-weight: 600; }
.bar .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.notice, .banner { padding: 6px 12px; font-size: 12px; border-bottom: 1px solid var(--line); }
.banner { color: var(--warning); }
.banner.malicious, .error { color: var(--danger); }
.banner .row { margin-top: 6px; }
.body { padding: 10px 12px; overflow-y: auto; flex: 1; overflow-wrap: anywhere; }
.body :first-child { margin-top: 0; } .body :last-child { margin-bottom: 0; }
.body pre { overflow-x: auto; padding: 8px; border-radius: 6px; background: var(--soft); }
.body code { font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.body a { color: var(--accent); }
.body table { border-collapse: collapse; } .body td, .body th { border: 1px solid var(--line); padding: 2px 6px; }
.actions { flex-wrap: wrap; padding: 8px; border-top: 1px solid var(--line); }
.actions button { font-size: 12px; }
.turn { padding-bottom: 8px; margin-bottom: 8px; border-bottom: 1px dashed var(--line); }
.question { font-weight: 600; white-space: pre-wrap; margin-bottom: 8px; }
.ask { padding: 8px; border-top: 1px solid var(--line); }
.ask input { flex: 1; width: 100%; }
`;

export interface PopoverOptions {
  at: { top: number; left: number };
  title: string;
  strings: AskStrings;
  /** The run started in a text field: offer Replace and Insert. */
  editable: boolean;
  /** Only the selection kept in a field may be replaced (the run was about the selection, not the field): one Replace button. */
  selectionOnly?: boolean;
  byPerson?: ByPerson;
  onStop(): void;
  onRetry(): void;
  onSidePanel(): void;
  /** Writes the answer into the field; false when the field refused it. */
  onWrite(mode: WriteMode, text: string): boolean;
  onUndo(): boolean;
  /** "Continue anyway" on a prompt-injection warning that needs it. */
  onConfirmGuard(): void;
  /** A follow-up question typed under the answer; absent: the card takes none. */
  onFollowUp?(question: string): void;
  onClose(): void;
}

export interface ResultPopover {
  readonly host: HTMLElement;
  /** `viaChat`: the run went out as a chat message and stays as a conversation. */
  started(viaChat: boolean): void;
  append(delta: string): void;
  complete(text: string): void;
  guard(status: GuardStatus, confirmationRequired: boolean): void;
  note(text: string): void;
  fail(message: string): void;
  stopped(): void;
  /** A write happened (by a button here or automatically): Undo is on offer. */
  wrote(): void;
  /** The answer so far stays above, the question under it, and the next answer streams below. */
  asked(question: string): void;
  /** The latest answer starts over (a retried follow-up); earlier turns stay. */
  restart(): void;
  /** Whether another follow-up question may be typed (there is a turn limit). */
  canAsk(allowed: boolean): void;
  text(): string;
  close(): void;
}

export function openResultPopover(doc: Document, options: PopoverOptions): ResultPopover {
  const { strings } = options;
  const byPerson = options.byPerson ?? trusted;
  const view = doc.defaultView;
  const { host, box } = mountUi(doc, 'dewee-ask-result', STYLE, 'ui card result');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', options.title);
  let text = '';
  let state: 'running' | 'done' | 'failed' | 'stopped' = 'running';
  let pending = false;
  let closed = false;
  let viaChatRun = false;
  let askAllowed = true;

  const bar = h(doc, 'div', 'row bar');
  const closeButton = button(doc, strings.close, 'icon', ICONS.close);
  bar.append(h(doc, 'span', 'title', options.title), closeButton);
  const banner = h(doc, 'div', 'banner');
  banner.setAttribute('role', 'alert');
  banner.hidden = true;
  const notice = h(doc, 'div', 'notice muted');
  notice.hidden = true;
  const body = h(doc, 'div', 'body');
  body.setAttribute('aria-live', 'polite');
  // Earlier answers and questions of a follow-up stay above the answer being written.
  const earlier = h(doc, 'div', 'earlier');
  const current = h(doc, 'div', 'current');
  current.append(h(doc, 'div', 'muted', strings.working));
  body.append(earlier, current);
  const actions = h(doc, 'div', 'row actions');

  const act = (label: string, run: (el: HTMLButtonElement) => void, className = '') => {
    const el = button(doc, label, className);
    onPress(el, byPerson, () => run(el));
    return el;
  };
  const stop = act(strings.stop, () => options.onStop());
  const copy = act(strings.copy, (el) => {
    void doc.defaultView?.navigator.clipboard?.writeText(text).then(
      () => (el.textContent = strings.copied),
      () => undefined,
    );
  });
  const retry = act(strings.retry, () => options.onRetry());
  const panel = act(strings.continuePanel, () => options.onSidePanel());
  const write = (mode: WriteMode) => () => {
    if (options.onWrite(mode, text)) api.wrote();
    else api.note(strings.writeFailed);
  };
  const replaceSelection = act(options.selectionOnly ? strings.replace : strings.replaceSelection, write('replace_selection'), 'primary');
  const replaceAll = act(strings.replaceAll, write('replace_all'));
  const insertBelow = act(strings.insertBelow, write('insert_after'));
  const undo = act(strings.undo, () => {
    if (options.onUndo()) {
      undo.hidden = true;
      api.note(strings.undone);
    }
  });
  undo.hidden = true;
  actions.append(stop, replaceSelection, replaceAll, insertBelow, undo, copy, retry, panel);

  const ask = h(doc, 'div', 'row ask');
  const askInput = h(doc, 'input');
  askInput.type = 'text';
  askInput.placeholder = strings.followUp;
  askInput.setAttribute('aria-label', strings.followUp);
  askInput.maxLength = 4000;
  const askSend = button(doc, strings.send, 'primary');
  const sendFollowUp = () => {
    const question = askInput.value.trim();
    if (!question || state !== 'done' || !options.onFollowUp) return;
    askInput.value = '';
    options.onFollowUp(question);
  };
  onPress(askSend, byPerson, sendFollowUp);
  askInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || !byPerson(event)) return;
    event.preventDefault();
    sendFollowUp();
  });
  ask.append(askInput, askSend);

  const sync = () => {
    const done = state === 'done';
    stop.hidden = state !== 'running';
    const canWrite = done && options.editable && text !== '';
    replaceSelection.hidden = !canWrite;
    for (const el of [replaceAll, insertBelow]) el.hidden = !canWrite || Boolean(options.selectionOnly);
    copy.hidden = !(done && text !== '');
    retry.hidden = state === 'running';
    panel.hidden = state === 'running';
    ask.hidden = !(options.onFollowUp && done && text !== '' && !viaChatRun && askAllowed);
  };
  const render = () => {
    pending = false;
    if (closed || text === '') return;
    // Sanitized HTML from the extension's own renderer; never the model's markup as written.
    current.innerHTML = renderMarkdown(text);
    body.scrollTop = body.scrollHeight;
  };
  const schedule = () => {
    if (pending) return;
    pending = true;
    if (view?.requestAnimationFrame) view.requestAnimationFrame(render);
    else setTimeout(render, 16);
  };
  const message = (line: string, className: string) => {
    if (text === '') current.replaceChildren(h(doc, 'div', className, line));
    else current.append(h(doc, 'div', className, line));
  };

  const api: ResultPopover = {
    host,
    started(viaChat) {
      if (viaChat) api.note(strings.viaChat);
      viaChatRun = viaChat;
      sync();
    },
    append(delta) {
      text += delta;
      schedule();
    },
    complete(final) {
      text = final || text;
      state = 'done';
      render();
      if (text === '') message(strings.stopped, 'muted');
      sync();
    },
    guard(statusName, confirmationRequired) {
      if (statusName !== 'suspicious' && statusName !== 'malicious') return;
      banner.className = `banner ${statusName}`;
      banner.replaceChildren(h(doc, 'div', '', statusName === 'malicious' ? strings.guardMalicious : strings.guardSuspicious));
      if (confirmationRequired) {
        const row = h(doc, 'div', 'row');
        row.append(
          act(strings.continueAnyway, () => {
            banner.hidden = true;
            options.onConfirmGuard();
          }),
          act(strings.cancel, () => api.close()),
        );
        banner.append(row);
      }
      banner.hidden = false;
    },
    note(line) {
      notice.textContent = line;
      notice.hidden = false;
    },
    fail(line) {
      state = 'failed';
      message(line, 'error');
      sync();
    },
    stopped() {
      if (state !== 'running') return;
      state = text === '' ? 'stopped' : 'done';
      render();
      message(strings.stopped, 'muted');
      sync();
    },
    wrote() {
      undo.hidden = false;
      api.note(strings.replaced);
    },
    asked(question) {
      const turn = h(doc, 'div', 'turn');
      // The answer was rendered by the sanitizer above; the question is the person's own text.
      turn.append(...Array.from(current.childNodes), h(doc, 'div', 'question', question));
      earlier.append(turn);
      text = '';
      state = 'running';
      notice.hidden = true;
      undo.hidden = true;
      current.replaceChildren(h(doc, 'div', 'muted', strings.working));
      body.scrollTop = body.scrollHeight;
      sync();
    },
    restart() {
      text = '';
      state = 'running';
      current.replaceChildren(h(doc, 'div', 'muted', strings.working));
      sync();
    },
    canAsk(allowed) {
      askAllowed = allowed;
      sync();
    },
    text: () => text,
    close() {
      if (closed) return;
      closed = true;
      resizeWatch?.disconnect();
      host.remove();
      options.onClose();
    },
  };

  onPress(closeButton, byPerson, () => api.close());
  box.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && byPerson(event)) api.close();
  });
  // Keep the field's focus and selection while a button here is pressed.
  box.addEventListener('mousedown', (event) => {
    if (options.editable && !ask.contains(event.target as Node)) event.preventDefault();
  });
  box.append(bar, banner, notice, body, actions, ask);
  sync();
  // Where the box should be; placeBox keeps it inside the viewport as the answer makes it taller.
  let at = options.at;
  placeBox(doc, box, at);
  const resizeWatch = view?.ResizeObserver ? new view.ResizeObserver(() => placeBox(doc, box, at)) : null;
  resizeWatch?.observe(box);
  // Drag by the title bar; the close button keeps its own click.
  bar.addEventListener('pointerdown', (event) => {
    if (!byPerson(event) || event.button !== 0 || closeButton.contains(event.target as Node)) return;
    event.preventDefault();
    const start = { x: event.clientX, y: event.clientY, top: parseFloat(box.style.top) || 0, left: parseFloat(box.style.left) || 0 };
    const move = (moved: PointerEvent) => {
      at = { top: start.top + moved.clientY - start.y, left: start.left + moved.clientX - start.x };
      placeBox(doc, box, at);
    };
    const end = () => {
      doc.removeEventListener('pointermove', move, true);
      doc.removeEventListener('pointerup', end, true);
      doc.removeEventListener('pointercancel', end, true);
    };
    doc.addEventListener('pointermove', move, true);
    doc.addEventListener('pointerup', end, true);
    doc.addEventListener('pointercancel', end, true);
  });
  return api;
}
