/**
 * Opt-in "Ask Dewee" on selected page text. The content script is registered only while the
 * preference is on and the person has granted site access; otherwise it is unregistered and the
 * extension runs nothing in web pages.
 */
import { browser } from 'wxt/browser';
import { askActionsRequestSchema, NO_PAGE_ACTIONS, pageQuickActions, type AskActionsResponse } from '@/protocol/ask-actions';
import { ASK_DRAFT_KEY, ASK_ORIGINS, askPositionRequestSchema, askSelectionSchema, type AskButtonPosition, formatAskDraft, type AskDraft } from '@/protocol/ask-selection';
import { resolveQuickActions } from '@/protocol/quick-action-registry';
import { askOpenOptionsSchema, askOpenSidePanelSchema } from '@/protocol/quick-port';
import { resolveLocale } from '@/shared/locale';
import { loadSettings } from '@/shared/settings';

export const ASK_SCRIPT_ID = 'ask-dewee';
const ASK_SCRIPT_FILE = 'content-scripts/ask-dewee.js';

let syncing: Promise<unknown> = Promise.resolve();
/** Last known state of the page script; undefined until the first sync in this worker. */
let active: boolean | undefined;
let localLocked = false;

/**
 * Limits storage.local, where remembered credentials live, to extension pages. The page script is
 * registered only once this has succeeded.
 */
export async function lockLocalStorage(): Promise<boolean> {
  if (localLocked) return true;
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    localLocked = true;
  } catch {
    // Not supported or refused: the page script stays off, and the next sync tries again.
  }
  return localLocked;
}

/** Registers or removes the content script to match the preference and the granted access. Runs one at a time. */
export function syncAskScript(): Promise<boolean> {
  const run = syncing.then(async () => {
    const [settings, allowed, locked] = await Promise.all([loadSettings(), browser.permissions.contains({ origins: ASK_ORIGINS }), lockLocalStorage()]);
    const wanted = settings.prefs.askOnSelection && allowed && locked;
    const registered = (await chrome.scripting.getRegisteredContentScripts({ ids: [ASK_SCRIPT_ID] })).length > 0;
    // Not kept across browser restarts: restored tabs must not run the script before the worker locks storage.local again.
    if (wanted && !registered) {
      await chrome.scripting.registerContentScripts([{ id: ASK_SCRIPT_ID, js: [ASK_SCRIPT_FILE], matches: ASK_ORIGINS, runAt: 'document_idle', allFrames: false, persistAcrossSessions: false }]);
    } else if (!wanted && registered) {
      await chrome.scripting.unregisterContentScripts({ ids: [ASK_SCRIPT_ID] });
    }
    active = wanted;
    return wanted;
  });
  syncing = run.catch(() => undefined);
  return run;
}

/** False once this worker knows the page script is off; a page loaded earlier may still hold a stale copy. */
export const isAskActive = (): boolean => active !== false;

/** A message from one of this extension's own pages (side panel, options). Only these reach the auth handlers. */
export function isFromExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === browser.runtime.id && Boolean(sender.url?.startsWith(browser.runtime.getURL('/')));
}

/** A message sent by the content script in a tab's top-level web page. */
export function isFromWebPage(sender: chrome.runtime.MessageSender): sender is chrome.runtime.MessageSender & { tab: chrome.tabs.Tab } {
  if (sender.id !== browser.runtime.id || !sender.tab || !sender.url || isFromExtensionPage(sender)) return false;
  // A prerendered page keeps a non-zero frame id after activation, so prefer the frame type when Chrome reports it.
  const { frameType } = sender as { frameType?: string };
  return frameType ? frameType === 'outermost_frame' : sender.frameId === 0;
}

/** A message sent by a content script in any frame of a tab's web page, child frames included. */
export function isFromWebFrame(sender: chrome.runtime.MessageSender): sender is chrome.runtime.MessageSender & { tab: chrome.tabs.Tab } {
  return sender.id === browser.runtime.id && !!sender.tab && !!sender.url && !isFromExtensionPage(sender);
}

/**
 * Handles the button click from a web page. The panel must open while the click still counts as a
 * user gesture, so `sidePanel.open` runs before anything is awaited; the draft is saved after.
 * Returns false for anything that is not a valid `ask.selection` from a top-level web page.
 */
export function handleAskSelection(message: unknown, sender: chrome.runtime.MessageSender): boolean {
  if (!isFromWebPage(sender)) return false;
  const parsed = askSelectionSchema.safeParse(message);
  // A page loaded while the feature was on keeps its script after it is turned off; ignore it then.
  if (!parsed.success || active === false) return false;
  const windowId = sender.tab.windowId;
  void chrome.sidePanel.open({ windowId }).catch(() => undefined);
  keepDraft(parsed.data.text, parsed.data.title, sender.tab.url ?? parsed.data.url, windowId);
  return true;
}

/** Puts a quote of page text in the side panel's composer for `windowId`, once the feature is confirmed on. */
function keepDraft(text: string, title: string, url: string, windowId: number): void {
  void (async () => {
    // The worker may have just started and not synced yet: check the preference before keeping the draft.
    if (!(await loadSettings()).prefs.askOnSelection) return;
    const draft: AskDraft = { id: crypto.randomUUID(), text: formatAskDraft({ text, url, title }), createdAt: Date.now(), windowId };
    await browser.storage.session.set({ [ASK_DRAFT_KEY]: draft });
  })().catch(() => undefined);
}

/**
 * "Continue in the side panel" from the in-page menu, a result or a verdict: opens the panel while
 * the click still counts as a gesture and quotes the text there. The address and title come from
 * the tab, never from the message. Returns false for anything else.
 */
export function handleAskOpenSidePanel(message: unknown, sender: chrome.runtime.MessageSender): boolean {
  if (!isFromWebPage(sender)) return false;
  const parsed = askOpenSidePanelSchema.safeParse(message);
  if (!parsed.success) return false;
  if (active === false || !sender.tab.url) return true;
  const windowId = sender.tab.windowId;
  void chrome.sidePanel.open({ windowId }).catch(() => undefined);
  if (parsed.data.text) keepDraft(parsed.data.text, sender.tab.title ?? '', sender.tab.url, windowId);
  return true;
}

/** "Customize" in the in-page menu: opens Settings, where quick actions are edited. Returns false for anything else. */
export function handleAskOpenOptions(message: unknown, sender: chrome.runtime.MessageSender): boolean {
  if (!isFromWebPage(sender) || !askOpenOptionsSchema.safeParse(message).success) return false;
  if (active !== false) void browser.runtime.openOptionsPage().catch(() => undefined);
  return true;
}

/** Answers the page script's `ask.position` request with the button placement only. Returns false for anything else. */
export function handleAskPosition(message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (position: AskButtonPosition) => void): boolean {
  if (!isFromWebPage(sender) || !askPositionRequestSchema.safeParse(message).success) return false;
  void loadSettings().then(
    (s) => sendResponse(s.prefs.askButtonPosition),
    () => sendResponse('auto'),
  );
  return true;
}

export function hostOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url).hostname : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Answers the page script's `ask.actions.list` request with the quick actions it may offer on that
 * page. Only a menu's worth of each action is sent (see `ask-actions.ts`); a script left behind
 * after the feature was turned off gets an empty list. Returns false for anything else.
 */
export function handleAskActionsList(message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response: AskActionsResponse) => void): boolean {
  if (!isFromWebPage(sender) || !askActionsRequestSchema.safeParse(message).success) return false;
  void loadSettings().then(
    (settings) => {
      // A page loaded while the feature was on keeps its script after it is turned off.
      if (active === false || !settings.prefs.askOnSelection) return sendResponse(NO_PAGE_ACTIONS);
      const locale = resolveLocale(settings.prefs.locale);
      const actions = resolveQuickActions(settings.quickActions, locale);
      sendResponse({ askInEditable: settings.prefs.askInEditable, locale, actions: pageQuickActions(actions, hostOf(sender.tab.url ?? sender.url)) });
    },
    () => sendResponse(NO_PAGE_ACTIONS),
  );
  return true;
}
