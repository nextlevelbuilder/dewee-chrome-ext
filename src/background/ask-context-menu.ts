/**
 * The "Ask Dewee" entry in Chrome's right-click menu. It exists only while the feature is on: the
 * menu is rebuilt when the settings change and removed when the feature is turned off.
 *
 * Choosing an item sends one message to the top frame of that tab; the page script there acts on
 * the element the person right-clicked. Nothing Chrome reports about the click (selected text,
 * link or image address) is read here: the page script collects context through its own guards.
 */
import { browser } from 'wxt/browser';
import { resolveQuickActions } from '@/protocol/quick-action-registry';
import type { AskMenuMessage } from '@/protocol/quick-port';
import { resolveLocale, type Locale } from '@/shared/locale';
import { ASK_ORIGINS } from '@/protocol/ask-selection';
import { loadSettings } from '@/shared/settings';
import { isAskActive } from './ask-selection';

export const ASK_MENU_ROOT = 'ask-dewee';
export const ASK_MENU_OPEN = 'ask-dewee:open';
const RUN_PREFIX = 'ask-dewee:run:';
/** An action that continues in the side panel: the panel must open here, while the menu click still counts as a gesture. */
const PANEL_PREFIX = 'ask-dewee:panel:';
/** Pinned actions listed under the entry. */
export const ASK_MENU_PINNED_MAX = 6;
const CONTEXTS: chrome.contextMenus.CreateProperties['contexts'] = ['selection', 'page', 'image', 'video', 'audio', 'editable'];

const COPY: Record<Locale, { root: string; open: string }> = {
  en: { root: 'Ask Dewee', open: 'Open actions…' },
  vi: { root: 'Hỏi Dewee', open: 'Mở menu hành động…' },
};

let syncing: Promise<unknown> = Promise.resolve();

function create(properties: chrome.contextMenus.CreateProperties): Promise<void> {
  return new Promise((resolve) => {
    chrome.contextMenus.create(properties, () => {
      // Reading the error marks it handled; a failed item is simply absent.
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

/** Rebuilds the menu to match the settings. Runs one at a time, so two changes cannot interleave their items. */
export function syncAskMenu(): Promise<void> {
  const run = syncing.then(async () => {
    const settings = await loadSettings();
    await chrome.contextMenus.removeAll();
    if (!settings.prefs.askOnSelection || !isAskActive()) return;
    const locale = resolveLocale(settings.prefs.locale);
    const pattern = { documentUrlPatterns: ASK_ORIGINS };
    await create({ id: ASK_MENU_ROOT, title: COPY[locale].root, contexts: CONTEXTS, ...pattern });
    await create({ id: ASK_MENU_OPEN, parentId: ASK_MENU_ROOT, title: COPY[locale].open, contexts: CONTEXTS, ...pattern });
    const pinned = resolveQuickActions(settings.quickActions, locale)
      .filter((action) => action.enabled && action.pinned)
      .slice(0, ASK_MENU_PINNED_MAX);
    for (const action of pinned) {
      const prefix = action.execution.kind === 'agent' || action.output === 'sidepanel' ? PANEL_PREFIX : RUN_PREFIX;
      await create({ id: `${prefix}${action.id}`, parentId: ASK_MENU_ROOT, title: action.name, contexts: CONTEXTS, ...pattern });
    }
  });
  syncing = run.catch(() => undefined);
  return run;
}

/** The message for a chosen item; null for an item that is not ours. */
export function askMenuMessage(menuItemId: string | number): AskMenuMessage | null {
  if (menuItemId === ASK_MENU_OPEN) return { type: 'ask.openAtContextTarget' };
  if (typeof menuItemId !== 'string') return null;
  for (const prefix of [RUN_PREFIX, PANEL_PREFIX]) if (menuItemId.startsWith(prefix)) return { type: 'ask.runAtContextTarget', actionId: menuItemId.slice(prefix.length) };
  return null;
}

/** Tells the page script in the tab's top frame which item was chosen. A tab without the script is left alone. */
export function onAskMenuClicked(info: Pick<chrome.contextMenus.OnClickData, 'menuItemId'>, tab: chrome.tabs.Tab | undefined): void {
  const message = askMenuMessage(info.menuItemId);
  if (!message || tab?.id === undefined || !isAskActive()) return;
  if (typeof info.menuItemId === 'string' && info.menuItemId.startsWith(PANEL_PREFIX)) void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => undefined);
  void browser.tabs.sendMessage(tab.id, message, { frameId: 0 }).catch(() => undefined);
}
