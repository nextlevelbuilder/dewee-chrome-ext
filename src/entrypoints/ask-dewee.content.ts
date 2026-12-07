/**
 * Opt-in page script for "Ask Dewee" on selected text. It is not in the manifest: the service worker
 * registers it only after the person turns the feature on and grants site access.
 */
import { startAskDewee } from '@/ask/ask-controller';

export default defineContentScript({
  matches: ['https://*/*'],
  registration: 'runtime',
  main() {
    const controller = startAskDewee(document, {
      id: browser.runtime.id,
      sendMessage: (message) => browser.runtime.sendMessage(message),
      connect: (name) => browser.runtime.connect({ name }),
      onMessage(listener) {
        const handle = (message: unknown, sender: { id?: string; tab?: unknown }) => {
          listener(message, sender);
        };
        browser.runtime.onMessage.addListener(handle);
        return () => browser.runtime.onMessage.removeListener(handle);
      },
    });
    // Asked again when the tab regains focus, so a change made in Settings applies on return
    // without reloading the page. The worker answers with the placement and a menu's worth of each action only.
    const refresh = () => void controller.refresh().catch(() => undefined);
    refresh();
    window.addEventListener('focus', refresh);
  },
});
