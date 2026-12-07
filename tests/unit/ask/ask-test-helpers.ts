/** Shared by the Ask Dewee UI tests: reaching into the closed shadow roots and standing in for a person. */
import type { PageQuickAction } from '@/protocol/ask-actions';

/** jsdom cannot make trusted events; an event with detail 1 stands in for one the person made. */
export const byPerson = (event: Event) => (event as UIEvent).detail === 1;

export function personClick(el: Element): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, cancelable: true, detail: 1 }));
}
export function personKey(el: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, composed: true, cancelable: true, detail: 1, ...init });
  el.dispatchEvent(event);
  return event;
}

/**
 * Records every shadow root attached while a test runs, with its mode. The product code keeps its
 * roots closed, so this is the only way a test can look inside; a page has no such hook.
 */
export function trackShadowRoots() {
  const roots = new Map<Element, ShadowRoot>();
  const modes: string[] = [];
  const attach = Element.prototype.attachShadow;
  const spy = vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (this: Element, init) {
    const root = attach.call(this, init);
    roots.set(this, root);
    modes.push(init.mode);
    return root;
  });
  return {
    modes,
    /** The root of the first live host with this tag. */
    root(tag: string): ShadowRoot {
      const host = document.querySelector(tag);
      const root = host && roots.get(host);
      if (!root) throw new Error(`no ${tag} on the page`);
      return root;
    },
    rootOf: (host: Element): ShadowRoot => roots.get(host)!,
    restore: () => spy.mockRestore(),
  };
}

export const buttonNamed = (root: ParentNode, name: string): HTMLButtonElement => {
  const found = [...root.querySelectorAll('button')].find((el) => el.getAttribute('aria-label') === name || el.textContent?.trim() === name);
  if (!found) throw new Error(`no button "${name}"`);
  return found;
};

export function pageAction(id: string, patch: Partial<PageQuickAction> = {}): PageQuickAction {
  return { id, name: id, icon: 'sparkle', pinned: false, order: 0, triggers: ['selection'], context: ['selection'], kind: 'quick_generate', output: 'popover', autoReplace: false, params: [], ...patch };
}

export const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
export const frame = () => new Promise((resolve) => setTimeout(resolve, 30));
