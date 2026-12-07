/** A short notice at the bottom of the page, with one optional action (Undo after an automatic replace). */
import { button, h, mountUi, onPress, trusted, type ByPerson } from './ask-ui';

/** How long an Undo stays on offer after text was replaced without a preview. */
export const UNDO_TOAST_MS = 8000;
const NOTICE_MS = 4000;

const STYLE = `
.toast { left: 50%; bottom: 24px; transform: translateX(-50%); display: flex; align-items: center; gap: 10px; padding: 8px 12px; max-width: min(420px, calc(100vw - 32px)); }
`;

export interface ToastOptions {
  action?: { label: string; run(): void };
  durationMs?: number;
  byPerson?: ByPerson;
}

let dismissCurrent: (() => void) | null = null;

/** Removes the notice on show, if any. */
export const dismissToast = (): void => dismissCurrent?.();

/** Shows one notice; a newer one replaces it. Returns a function that removes it early. */
export function showToast(doc: Document, text: string, options: ToastOptions = {}): () => void {
  dismissCurrent?.();
  const { host, box } = mountUi(doc, 'dewee-ask-toast', STYLE, 'ui card toast');
  box.setAttribute('role', 'status');
  box.append(h(doc, 'span', '', text));
  let gone = false;
  const dismiss = () => {
    gone = true;
    clearTimeout(timer);
    host.remove();
    if (dismissCurrent === dismiss) dismissCurrent = null;
  };
  const timer = setTimeout(dismiss, options.durationMs ?? (options.action ? UNDO_TOAST_MS : NOTICE_MS));
  if (options.action) {
    const act = button(doc, options.action.label, 'primary');
    const { run } = options.action;
    onPress(act, options.byPerson ?? trusted, () => {
      // Once: the action is an Undo, and a second press must not take back an older change.
      if (gone) return;
      dismiss();
      run();
    });
    box.append(act);
  }
  dismissCurrent = dismiss;
  return dismiss;
}
