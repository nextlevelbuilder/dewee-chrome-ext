/**
 * A light frame around the element an Ask Dewee menu is about, so the person sees which post it
 * will read. It sits in a closed shadow root above the page, takes no pointer events and changes
 * nothing in the page itself.
 */
import { BASE_CSS } from './ask-ui';
import { closedHost } from './dom-utils';

const STYLE = `
.frame { position: fixed; z-index: 2147483646; pointer-events: none; box-sizing: border-box; border: 2px solid #8f7cff; border-radius: 6px; background: rgb(143 124 255 / 0.10); }
`;

export interface TargetHighlight {
  /** Moves the frame to another element. */
  show(el: Element): void;
  remove(): void;
}

export function highlightTarget(doc: Document, el: Element): TargetHighlight {
  const view = doc.defaultView;
  const { host, root } = closedHost(doc, 'dewee-ask-target', BASE_CSS + STYLE);
  host.setAttribute('aria-hidden', 'true');
  const frame = doc.createElement('div');
  frame.className = 'frame';
  root.append(frame);
  let current = el;
  const draw = () => {
    if (!current.isConnected) {
      frame.hidden = true;
      return;
    }
    const rect = current.getBoundingClientRect();
    frame.hidden = false;
    frame.style.cssText = `left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px`;
  };
  view?.addEventListener('scroll', draw, { capture: true, passive: true });
  view?.addEventListener('resize', draw, { passive: true });
  doc.documentElement.append(host);
  draw();
  return {
    show(next) {
      current = next;
      draw();
    },
    remove() {
      view?.removeEventListener('scroll', draw, { capture: true });
      view?.removeEventListener('resize', draw);
      host.remove();
    },
  };
}
