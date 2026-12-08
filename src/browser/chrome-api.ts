/**
 * The Chrome calls the executor makes, behind one small interface so the executor can be tested
 * without a browser. The Standard page adapter lives here: `chrome.tabs`, `chrome.scripting` (with
 * the bundled page scripts, see page-runtime.ts) and `permissions.getAll`. No `tabs` permission
 * (URL and title are visible for origins the person granted), no code strings. The Advanced
 * adapter (`adapters/cdp/`) is routed in front of `run` by `engine-router.ts` when the person
 * turned the debugger on.
 */
import { browser } from 'wxt/browser';
import { lockLocalStorage } from '@/background/ask-selection';
import { patternCoversExactHost } from '@/shared/origin';
import type { DriverRequest, DriverResponse, PageDriver } from './adapters/page-driver';
import type { HistoryOp } from './protocol';
import { watchInput } from './input-watch';
import { dispatchRuntime, isRuntimeMissing, RUNTIME_FILES, RUNTIME_SLOT, type RuntimeName } from './page-runtime';

export interface TabInfo {
  url?: string;
  title?: string;
  status?: string;
  active: boolean;
}

export interface BrowserApi extends PageDriver {
  /** A blank background tab. The executor fences it to its grant before it navigates anywhere. */
  createTab(): Promise<number>;
  updateTab(tabId: number, url: string): Promise<void>;
  removeTab(tabId: number): Promise<void>;
  /** null when the tab no longer exists. */
  getTab(tabId: number): Promise<TabInfo | null>;
  /**
   * Calls `listener` with every new loading status of the tab (`loading`, `complete`) until the
   * returned function is called. Without it the executor only re-reads the tab on a timer.
   */
  onTabStatus?(tabId: number, listener: (status: string) => void): () => void;
  /**
   * Moves the tab through its own session history, or reloads it. False when Chrome refused before
   * anything changed (no page in that direction, or the tab is gone).
   */
  history(tabId: number, op: HistoryOp): Promise<boolean>;
  run(tabId: number, request: DriverRequest, signal?: AbortSignal): Promise<DriverResponse>;
  hasHostPermission(origin: string): Promise<boolean>;
}

/** Page operations that send input or invoke side effects on the page. */
const INPUT_OPS: ReadonlySet<DriverRequest['op']> = new Set(['click', 'clickOrDescribe', 'type', 'press', 'hover', 'select', 'webmcpInvoke']);

/**
 * Calls a bundled page script in the tab's top frame, in Chrome's default ISOLATED world (never
 * `world: "MAIN"`, never `chrome.debugger`). Only the person-input watcher also runs in child frames. The script file is loaded the first time a document
 * is asked for it; a document that already has it answers in one call. With `load` false a document
 * without the script is left without it, and the answer is the "missing" one.
 */
export async function callRuntime(tabId: number, name: RuntimeName, request: unknown, load = true): Promise<unknown> {
  const target = { tabId, frameIds: [0] };
  const call = async () => (await chrome.scripting.executeScript({ target, func: dispatchRuntime, args: [RUNTIME_SLOT, name, request] }))[0]?.result;
  const first = await call();
  if (!isRuntimeMissing(first) || !load) return first;
  await chrome.scripting.executeScript({ target, files: [RUNTIME_FILES[name]] });
  return call();
}

/**
 * Installs the person-input watcher in the child frames of an agent tab (best effort). Chrome runs
 * it only in frames the extension has site access to, and the watcher installs itself only where
 * the frame's own origin is in the grant; any other frame is covered by the focus check of the
 * frame around it (see input-watch.ts). It reads nothing from the page.
 */
async function watchChildFrames(tabId: number, origins: string[]): Promise<void> {
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: watchInput, args: [origins] }).catch(() => undefined);
}

/** Runs one request through the bundled page script (the Standard adapter). */
export async function runPageScript(tabId: number, request: DriverRequest): Promise<DriverResponse> {
  // Screenshots need the debugger (Advanced adapter); the page script cannot take one, or place a box on one.
  if (request.op === 'screenshot' || request.op === 'locate') return { ok: false, code: 'unsupported_capability' };
  // The page function runs in a content-script world: `storage.local` must be closed to it first.
  if (!(await lockLocalStorage())) return { ok: false, code: 'internal' };
  // For input, a lost answer does not mean nothing happened: the script may have run before the
  // tab navigated or closed.
  const unknown = INPUT_OPS.has(request.op) ? ({ effect: 'maybe' } as const) : {};
  try {
    const name: RuntimeName = request.op === 'webmcpDiscover' || request.op === 'webmcpInvoke' ? 'webmcp' : 'page';
    const result = await callRuntime(tabId, name, request);
    // The document changed between loading the script and calling it: the request never ran.
    if (isRuntimeMissing(result)) return { ok: false, code: 'internal' };
    const response = (result as DriverResponse | undefined) ?? { ok: false, code: 'internal', ...unknown };
    if (request.op === 'watch' && response.ok) await watchChildFrames(tabId, request.origins);
    return response;
  } catch {
    // Chrome refuses injection into pages without host access (or restricted pages), or the tab went away.
    return { ok: false, code: 'origin_not_granted', ...unknown };
  }
}

/** Brings a tab and its window to the front. Only the session calls this, and only for a tab an agent controls. */
export async function focusChromeTab(tabId: number): Promise<void> {
  const tab = await chrome.tabs.update(tabId, { active: true });
  if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
}

export const chromeBrowserApi: BrowserApi = {
  async createTab() {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    if (tab.id === undefined) throw new Error('tab without id');
    return tab.id;
  },
  async updateTab(tabId, url) {
    await chrome.tabs.update(tabId, { url });
  },
  async removeTab(tabId) {
    await chrome.tabs.remove(tabId);
  },
  async getTab(tabId) {
    try {
      const tab = await chrome.tabs.get(tabId);
      return { url: tab.url, title: tab.title, status: tab.status, active: tab.active };
    } catch {
      return null;
    }
  },
  onTabStatus(tabId, listener) {
    const onUpdated = (id: number, change: { status?: string }) => {
      if (id === tabId && change.status) listener(change.status);
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    return () => chrome.tabs.onUpdated.removeListener(onUpdated);
  },
  async history(tabId, op) {
    try {
      if (op === 'back') await chrome.tabs.goBack(tabId);
      else if (op === 'forward') await chrome.tabs.goForward(tabId);
      else await chrome.tabs.reload(tabId);
      return true;
    } catch {
      return false;
    }
  },
  run: runPageScript,
  async hasHostPermission(origin) {
    try {
      // Not `permissions.contains`: a broad grant held for another feature (Ask Dewee's `https://*/*`)
      // would satisfy it. Connected browser needs site access granted for this exact host.
      const { origins = [] } = await browser.permissions.getAll();
      return origins.some((pattern) => patternCoversExactHost(pattern, origin));
    } catch {
      return false;
    }
  },
};
