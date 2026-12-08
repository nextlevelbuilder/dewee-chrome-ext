/**
 * The workflow recorder's page script (docs/adr/adr-005): while the side panel holds a port to this
 * tab, it tells the panel which controls the person uses. It runs in the extension's isolated
 * world, in the top frame only, and does nothing until the panel connects and names the origin.
 *
 * What it never does: read a field's value, the text of an editable, the option that was chosen,
 * or which key was pressed (it only asks "was it Enter"). Password, payment, one-time-code and
 * other sensitive fields are not recorded at all. Nothing is stored and nothing is sent anywhere
 * but the panel's port; when the port closes, every listener is removed.
 */
import { pageRun } from '../snapshot';
import { RECORDER_PORT, type RecorderMessage, type RecorderStart } from './recorder-port';

const INSTALLED = '__deweeRecorder';
const EVENTS = ['click', 'input', 'change', 'focusout', 'keydown'] as const;

function targetOf(event: Event): Element | null {
  const first = event.composedPath()[0];
  return first instanceof Element ? first : null;
}

/** Listens until `stop` is called. `post` gets one message per recorded or skipped use. */
export function recordInto(origin: string, post: (message: RecorderMessage) => void, byPerson: (event: Event) => boolean = (event) => event.isTrusted): () => void {
  /** Fields the person typed in since they were last reported. Their content is never looked at. */
  let dirty = new WeakSet<Element>();

  const describe = (target: Element) => {
    const found = pageRun({ op: 'locatorOf', origins: [origin], target });
    if (!found.ok) {
      // Any other refusal (a document on another origin, something that is no control) says nothing.
      const reason: unknown = found.skipped;
      if (reason === 'sensitive' || reason === 'unnamed') post({ type: 'skipped', reason });
      return null;
    }
    return found;
  };

  const flush = (target: Element, submit: boolean) => {
    if (!dirty.has(target)) return;
    dirty.delete(target);
    const found = describe(target);
    if (found?.editable) post({ type: 'step', step: { action: 'type', locator: found.locator, field: found.field, submit } });
  };

  const onEvent = (event: Event) => {
    if (!byPerson(event)) return;
    const target = targetOf(event);
    if (!target) return;
    switch (event.type) {
      case 'input':
        dirty.add(target);
        return;
      case 'keydown':
        // Enter in a one-line field submits it; no other key is looked at.
        if ((event as KeyboardEvent).key === 'Enter' && target.tagName === 'INPUT') flush(target, true);
        return;
      case 'focusout':
        flush(target, false);
        return;
      case 'change': {
        if (target.tagName !== 'SELECT') return flush(target, false);
        const found = describe(target);
        if (found) post({ type: 'step', step: { action: 'select', locator: found.locator, field: found.field } });
        return;
      }
      default: {
        const found = describe(target);
        // A text field or a list is recorded when it is filled in or changed, not when it is clicked.
        if (found && !found.editable && found.tag !== 'SELECT') post({ type: 'step', step: { action: 'click', locator: found.locator } });
      }
    }
  };

  for (const type of EVENTS) document.addEventListener(type, onEvent, { capture: true, passive: true });
  return () => {
    for (const type of EVENTS) document.removeEventListener(type, onEvent, { capture: true });
    dirty = new WeakSet();
  };
}

/** Waits for the side panel's port. Loading the script twice installs it once. */
export function installRecorder(): void {
  const scope = globalThis as unknown as Record<string, unknown>;
  if (scope[INSTALLED]) return;
  scope[INSTALLED] = true;
  // Only this extension's own pages reach `onConnect`; a web page or another extension cannot.
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== RECORDER_PORT || port.sender?.id !== chrome.runtime.id) return;
    let stop: (() => void) | null = null;
    const post = (message: RecorderMessage) => {
      try {
        port.postMessage(message);
      } catch {
        stop?.();
      }
    };
    port.onMessage.addListener((message: RecorderStart) => {
      if (stop || message?.type !== 'start' || typeof message.origin !== 'string') return;
      if (window.top !== window || location.origin !== message.origin) {
        post({ type: 'refused' });
        port.disconnect();
        return;
      }
      stop = recordInto(message.origin, post);
      post({ type: 'ready' });
    });
    port.onDisconnect.addListener(() => {
      stop?.();
      stop = null;
    });
  });
}
