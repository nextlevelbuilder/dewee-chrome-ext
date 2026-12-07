import { fakeBrowser } from 'wxt/testing/fake-browser';
import { ADVANCED_BUILD } from '@/shared/build-profile';

/** Chrome's answer for a tab that has no debugger session; nothing is ever attached in unit tests. */
const noDebuggerSession = () => Promise.reject(new Error('Debugger is not attached to the tab'));

/**
 * `pnpm test:advanced`: a session built with defaults creates the real debugger adapter, as the
 * Advanced build does. The fake browser does not implement `chrome.debugger`, so give it the
 * surface the adapter registers on. Tests that drive the debugger pass their own engine.
 */
function installDebuggerSurface(): void {
  if (!ADVANCED_BUILD) return;
  Object.assign(fakeBrowser.debugger, { attach: noDebuggerSession, detach: noDebuggerSession, sendCommand: noDebuggerSession });
  fakeBrowser.debugger.onDetach.addListener = () => undefined;
}

// Also before the test file is imported: the service worker builds its session at module load.
installDebuggerSurface();

beforeEach(() => {
  fakeBrowser.reset();
  installDebuggerSurface();
});
