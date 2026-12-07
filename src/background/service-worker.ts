/**
 * MV3 service worker. It may be suspended at any time, so it keeps no state that matters beyond
 * a single message: credentials live in `chrome.storage`, runs and cards live on the server. The
 * connected-browser relay (off by default) reconnects and re-attaches when the worker starts again.
 */
import { browser } from 'wxt/browser';
import { z } from 'zod';
import { isApiError } from '@/api/errors';
import { PAGE_CHECK, PAGE_PAUSE, PAGE_STOP } from '@/browser/indicator/overlay-view';
import { BROWSER_PORT } from '@/browser/panel-state';
import { BROWSER_ALARM, BrowserSession } from '@/browser/session';
import { requestSchema, type BackgroundRequest, type BackgroundResponse, type BrowserRequest } from '@/protocol/messages';
import { QUICK_PORT } from '@/protocol/quick-port';
import { SETTINGS_KEY } from '@/shared/settings';
import { onAskMenuClicked, syncAskMenu } from './ask-context-menu';
import { connectQuickPort, forgetQuickTab } from './ask-quick-runner';
import { handleAskActionsList, handleAskOpenOptions, handleAskOpenSidePanel, handleAskPosition, handleAskSelection, isFromExtensionPage, isFromWebFrame, isFromWebPage, lockLocalStorage, syncAskScript } from './ask-selection';
import { BADGE_ALARM, refreshPendingBadge } from './pending-badge';
import { authorizationFor, renewFor, signIn, signOut } from './token-manager';

const browserSession = new BrowserSession();
/** Sent by the bundled watcher in an owned tab when the person clicks or types there, in any of its frames. */
const userInputSchema = z.object({ type: z.literal('browser.userInput') }).strict();
/** Sent by the in-page indicator of a controlled tab: the person's Pause or Stop, and "is this tab still controlled?". */
const pageStopSchema = z.object({ type: z.literal(PAGE_STOP) }).strict();
const pagePauseSchema = z.object({ type: z.literal(PAGE_PAUSE) }).strict();
const pageCheckSchema = z.object({ type: z.literal(PAGE_CHECK) }).strict();

function isBrowserRequest(request: BackgroundRequest): request is BrowserRequest {
  return request.type.startsWith('browser.');
}

async function handle(message: unknown, sender: chrome.runtime.MessageSender): Promise<BackgroundResponse> {
  // Only this extension's own pages may talk to the worker; a content script carries the same id but a web URL.
  if (!isFromExtensionPage(sender)) return { ok: false, code: 'forbidden' };
  const parsed = requestSchema.safeParse(message);
  if (!parsed.success) return { ok: false, code: 'invalid_request' };
  const request = parsed.data;
  if (isBrowserRequest(request)) return browserSession.handleRequest(request);
  try {
    switch (request.type) {
      case 'auth.authorization':
        return { ok: true, authorization: await authorizationFor(request.profileId) };
      case 'auth.renew':
        await renewFor(request.profileId);
        return { ok: true };
      case 'auth.signIn':
        await signIn(request.profileId);
        void refreshPendingBadge();
        return { ok: true };
      case 'auth.signOut':
        await signOut(request.profileId);
        void refreshPendingBadge();
        return { ok: true };
      case 'badge.refresh':
        await refreshPendingBadge();
        return { ok: true };
    }
  } catch (error) {
    return isApiError(error) ? { ok: false, code: error.code, message: error.message, status: error.status } : { ok: false, code: 'internal_error', status: 500 };
  }
}

/**
 * Routes one `runtime.onMessage` message. A web page's content script may only send `ask.selection`,
 * `ask.openSidePanelWithContext`, `ask.openOptions`, the two read-only `ask.position` and
 * `ask.actions.list` requests, the owned-tab input notice (the only message a child frame may
 * send), or the in-page indicator's Pause, Stop and "still controlled?" (answered only with yes or
 * no); it never reaches the auth or `browser.*` handlers. Returns true when `sendResponse` will be
 * called later.
 */
export function onRuntimeMessage(message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response: BackgroundResponse) => void): boolean {
  // The input notice carries no data and may come from any frame of the tab: the person typing in
  // an embedded frame of an agent tab takes the tab back too. The session ignores tabs it does not own.
  if (isFromWebFrame(sender) && userInputSchema.safeParse(message).success) {
    if (sender.tab.id !== undefined) browserSession.onUserInput(sender.tab.id);
    return false;
  }
  if (isFromWebPage(sender)) {
    if (pageStopSchema.safeParse(message).success) {
      if (sender.tab.id !== undefined) browserSession.onPageStop(sender.tab.id);
    } else if (pagePauseSchema.safeParse(message).success) {
      if (sender.tab.id !== undefined) browserSession.onPagePause(sender.tab.id);
    } else if (pageCheckSchema.safeParse(message).success) {
      const answer = sendResponse as unknown as (response: { controlled?: boolean }) => void;
      if (sender.tab.id === undefined) answer({ controlled: false });
      else
        void browserSession.controls(sender.tab.id).then(
          (controlled) => answer({ controlled }),
          // Not known: an indicator is only removed on a clear "no".
          () => answer({}),
        );
      return true;
    } else if (handleAskPosition(message, sender, sendResponse as (position: unknown) => void)) {
      return true;
    } else if (handleAskActionsList(message, sender, sendResponse as (response: unknown) => void)) {
      return true;
    } else if (!handleAskOpenSidePanel(message, sender) && !handleAskOpenOptions(message, sender)) {
      handleAskSelection(message, sender);
    }
    return false;
  }
  void handle(message, sender).then(sendResponse);
  return true;
}

export function startServiceWorker(): void {
  // Open the side panel when the toolbar icon is clicked (a user gesture). Nothing runs in web pages unless
  // the person turns on "Ask Dewee" for selected text, or grants an agent a site under "Connected browser".
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  // Remembered credentials live in `storage.local`; keep it out of reach of the opt-in page scripts.
  void lockLocalStorage();

  browser.runtime.onMessage.addListener((message, sender, sendResponse) => onRuntimeMessage(message, sender, sendResponse));

  // The side panel follows browser control state over a port; only this extension's pages may connect.
  // The one port a web page's content script may open runs a quick action and carries results only.
  browser.runtime.onConnect.addListener((port) => {
    if (port.name === QUICK_PORT) {
      connectQuickPort(port);
      return;
    }
    if (port.name !== BROWSER_PORT || !port.sender || !isFromExtensionPage(port.sender)) {
      port.disconnect();
      return;
    }
    browserSession.connectPanel(port);
  });

  // Registered here, synchronously, so a click that wakes the worker is still delivered.
  chrome.contextMenus.onClicked.addListener(onAskMenuClicked);

  // The page script and the right-click menu follow the preference and the granted site access.
  const syncAsk = () =>
    void syncAskScript()
      .catch(() => undefined)
      .then(syncAskMenu)
      .catch(() => undefined);
  const syncBrowser = (credentialChanged = false) => void browserSession.sync({ credentialChanged }).catch(() => undefined);
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && SETTINGS_KEY in changes) {
      syncAsk();
      syncBrowser();
    }
    // Sign-in, sign-out or a new key: reconnect (or disconnect) with the profile's current credential.
    if ((area === 'local' || area === 'session') && Object.keys(changes).some((key) => key.startsWith('credential:'))) syncBrowser(true);
  });
  browser.permissions.onAdded.addListener(syncAsk);
  browser.permissions.onRemoved.addListener(syncAsk);
  browser.tabs.onRemoved.addListener((tabId) => {
    browserSession.onTabRemoved(tabId);
    forgetQuickTab(tabId);
  });
  browser.tabs.onUpdated.addListener((tabId, change) => browserSession.onTabUpdated(tabId, change));
  // Learn the current state in a freshly started worker, so a stale page script is ignored and the relay re-attaches.
  syncAsk();
  syncBrowser();

  void browser.alarms.create(BADGE_ALARM, { periodInMinutes: 1 });
  // Revives a suspended worker so the relay reconnects; the 20 s heartbeat keeps it alive while connected.
  void browser.alarms.create(BROWSER_ALARM, { periodInMinutes: 1 });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === BADGE_ALARM) void refreshPendingBadge();
    if (alarm.name === BROWSER_ALARM) syncBrowser();
  });
  browser.runtime.onStartup.addListener(() => {
    void refreshPendingBadge();
    syncAsk();
    syncBrowser();
  });
  browser.runtime.onInstalled.addListener(() => {
    void refreshPendingBadge();
    syncAsk();
    syncBrowser();
  });
}
