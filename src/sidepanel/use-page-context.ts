/**
 * "Attach the current page": keeps one in-memory capture of the tab in front of the side panel,
 * ready to go with the next message the person sends. Off by default.
 *
 * A page is read only when all of these hold:
 * - the preference is on and the server lists an envelope version this client builds;
 * - the person chose this page: they opened Dewee on this tab, pressed "Use this page" for it, or
 *   allowed its site for this feature. A page Chrome would let the extension read for another
 *   reason (site access given to "Ask Dewee" or to an agent) is not read on that ground;
 * - Chrome lets the extension read it.
 *
 * The capture lives in this hook's memory only. It is dropped at once when the tab in front
 * changes, the tab navigates, site access is removed, the preference or the site is turned off, or
 * the panel closes; a capture that finishes after any of those is discarded. Nothing is sent
 * anywhere until the person presses Send, and what they sent is theirs to see first (the chip).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import { isRestrictedUrl, urlOrigin } from '@/browser/policy';
import { capturePage, type CaptureOutcome } from '@/page-context/capture';
import type { PageContextEnvelope } from '@/protocol/page-context';
import { isLoopbackHost, originPermissionPattern } from '@/shared/origin';

export type PageContextView =
  /** The preference is off: no tab is looked at. */
  | { kind: 'off' }
  /** The server does not accept page context: no tab is looked at. */
  | { kind: 'unsupported' }
  | { kind: 'checking' }
  /** Chrome gives this extension no access to the tab in front. */
  | { kind: 'no_access' }
  /** A browser page, the Web Store, a local file: never read. */
  | { kind: 'blocked' }
  /** A readable page the person has not chosen for this feature. */
  | { kind: 'ask'; host: string; canAllowSite: boolean }
  | { kind: 'empty' | 'unreadable' | 'failed'; host: string }
  | { kind: 'ready'; host: string; envelope: PageContextEnvelope; attached: boolean; siteAllowed: boolean; canAllowSite: boolean };

export interface PageContextOptions {
  enabled: boolean;
  supported: boolean;
  /** Origins the person allowed for this feature (settings, not secret). */
  sites: readonly string[];
  setSites(change: (sites: string[]) => string[]): void;
}

export interface PageContextControls {
  view: PageContextView;
  /** At Send, synchronously: the attachment for this message, or undefined when there is none to send. */
  take(): PageContextEnvelope | undefined;
  /** Reads the tab in front again (the composer got focus, "Check again"). */
  refresh(): void;
  /** The person's next click counts as choosing the tab in front ("Turn on", "Use this page"). */
  arm(): void;
  choosePage(): void;
  setAttached(on: boolean): void;
  /** Must be called from a click: Chrome shows its site access prompt only during a user gesture. */
  allowSite(): Promise<boolean>;
  forgetSite(): void;
  /** Whether an attachment frozen with an earlier send may go out again with "Send again". */
  mayReattach(envelope: PageContextEnvelope): boolean;
}

/** Sites remembered at most. */
export const MAX_PAGE_CONTEXT_SITES = 200;
/** How long after a click ("Turn on", "Use this page") the tab in front counts as the one the person chose. */
const CHOICE_WINDOW_MS = 10_000;
/**
 * How long after the side panel document loaded the tab in front counts as the one Dewee was opened
 * on. Measured from the document, not from this hook: the chat view mounts again on a reconnect or a
 * profile switch, and that is not the person opening Dewee on whatever tab is in front by then.
 */
const PANEL_OPEN_WINDOW_MS = 10_000;
const INVALIDATE_DELAY_MS = 150;
const REFRESH_DELAY_MS = 400;

interface Current {
  docKey: string;
  envelope: PageContextEnvelope;
}

interface FrontTab {
  id: number;
  windowId: number;
  origin: string | null;
}

/** Chrome can grant site access only for HTTPS and loopback hosts (the manifest's optional hosts). */
function grantable(origin: string): boolean {
  const url = new URL(origin);
  return url.protocol === 'https:' || isLoopbackHost(url.hostname);
}

export function usePageContext(options: PageContextOptions): PageContextControls {
  const { enabled, supported, sites } = options;
  const [view, setView] = useState<PageContextView>(enabled ? (supported ? { kind: 'checking' } : { kind: 'unsupported' }) : { kind: 'off' });
  const optionsRef = useRef(options);
  useLayoutEffect(() => {
    optionsRef.current = options;
  });
  /** Bumped by every read and every invalidation; a read that is no longer the newest writes nothing. */
  const epochRef = useRef(0);
  const currentRef = useRef<Current | null>(null);
  const tabRef = useRef<FrontTab | null>(null);
  /** Tabs the person chose (tab id → the origin it showed then); leaving that origin ends the choice. */
  const chosenRef = useRef(new Map<number, string>());
  /** Until when the tab in front counts as chosen because the person just clicked. */
  const choiceUntilRef = useRef(0);
  /** The panel opening chooses one tab, once: the first one this hook looks at. */
  const openingUsedRef = useRef(false);
  /** The document the person took the attachment off; a new page attaches again. */
  const detachedRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const read = useCallback(async () => {
    const epoch = ++epochRef.current;
    const live = () => epoch === epochRef.current;
    const settle = (next: PageContextView) => {
      currentRef.current = null;
      setView(next);
    };
    const { enabled: on, supported: accepted, sites: allowed } = optionsRef.current;
    if (!on) return settle({ kind: 'off' });
    if (!accepted) return settle({ kind: 'unsupported' });

    let tab: { id?: number; windowId?: number; url?: string } | undefined;
    try {
      [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    } catch {
      tab = undefined;
    }
    if (!live()) return;
    const openedHere = !openingUsedRef.current && performance.now() < PANEL_OPEN_WINDOW_MS;
    openingUsedRef.current = true;
    const chosenNow = openedHere || Date.now() < choiceUntilRef.current;
    choiceUntilRef.current = 0;
    if (!tab || tab.id === undefined) {
      tabRef.current = null;
      return settle({ kind: 'no_access' });
    }
    const origin = urlOrigin(tab.url);
    tabRef.current = { id: tab.id, windowId: tab.windowId ?? -1, origin };
    // Without `tabs` permission the address is visible only where Chrome gave access.
    if (!tab.url) return settle({ kind: 'no_access' });
    if (!origin || isRestrictedUrl(tab.url)) return settle({ kind: 'blocked' });
    const host = new URL(tab.url).host;

    const chosen = chosenRef.current;
    if (chosen.has(tab.id) && chosen.get(tab.id) !== origin) chosen.delete(tab.id);
    if (chosenNow) chosen.set(tab.id, origin);
    const siteAllowed = allowed.includes(origin);
    const canAllowSite = grantable(origin);
    if (!siteAllowed && chosen.get(tab.id) !== origin) return settle({ kind: 'ask', host, canAllowSite });

    const docKey = `${tab.id}|${tab.url}`;
    if (currentRef.current?.docKey !== docKey) {
      currentRef.current = null;
      setView({ kind: 'checking' });
    }
    let outcome: CaptureOutcome;
    try {
      outcome = await capturePage(tab.id, origin);
    } catch {
      outcome = { kind: 'failed' };
    }
    if (!live()) return;
    if (outcome.kind === 'ready') {
      currentRef.current = { docKey, envelope: outcome.envelope };
      setView({ kind: 'ready', host, envelope: outcome.envelope, attached: detachedRef.current !== docKey, siteAllowed, canAllowSite });
    } else if (outcome.kind === 'no_access') settle({ kind: 'no_access' });
    else settle({ kind: outcome.kind, host });
  }, []);

  const schedule = useCallback(
    (delay: number) => {
      clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => void read(), delay);
    },
    [read],
  );

  /** What was captured no longer describes the tab in front: drop it now, then look again. */
  const invalidate = useCallback(() => {
    epochRef.current += 1;
    currentRef.current = null;
    const { enabled: on, supported: accepted } = optionsRef.current;
    if (on && accepted) setView({ kind: 'checking' });
    schedule(INVALIDATE_DELAY_MS);
  }, [schedule]);

  const sitesKey = sites.join('\n');
  useEffect(() => {
    // The preference, the server's answer or the allowed sites changed: what was captured under the old ones is void.
    epochRef.current += 1;
    currentRef.current = null;
    clearTimeout(timerRef.current);
    void read();
    if (!enabled || !supported) return;

    const onActivated = (info: { windowId: number }) => {
      if (!tabRef.current || tabRef.current.windowId < 0 || info.windowId === tabRef.current.windowId) invalidate();
    };
    const onUpdated = (tabId: number, change: { url?: string; status?: string; title?: string }) => {
      if (tabRef.current && tabId !== tabRef.current.id) return;
      if (change.url !== undefined || change.status === 'loading') invalidate();
      // The same document changed (a finished load, a single-page app's new title): read it again, a little later.
      else if (change.status === 'complete' || change.title !== undefined) schedule(REFRESH_DELAY_MS);
    };
    const onRemoved = (tabId: number) => {
      chosenRef.current.delete(tabId);
      if (tabRef.current?.id === tabId) invalidate();
    };
    const onPermissionRemoved = () => invalidate();
    const onPermissionAdded = () => schedule(REFRESH_DELAY_MS);
    const onFocus = () => {
      if (document.visibilityState !== 'hidden') schedule(REFRESH_DELAY_MS);
    };
    browser.tabs.onActivated.addListener(onActivated);
    browser.tabs.onUpdated.addListener(onUpdated);
    browser.tabs.onRemoved.addListener(onRemoved);
    browser.permissions.onRemoved.addListener(onPermissionRemoved);
    browser.permissions.onAdded.addListener(onPermissionAdded);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      browser.tabs.onActivated.removeListener(onActivated);
      browser.tabs.onUpdated.removeListener(onUpdated);
      browser.tabs.onRemoved.removeListener(onRemoved);
      browser.permissions.onRemoved.removeListener(onPermissionRemoved);
      browser.permissions.onAdded.removeListener(onPermissionAdded);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [enabled, supported, sitesKey, read, invalidate, schedule]);

  // The panel closed: nothing captured outlives it, and a read still in flight writes nothing.
  useEffect(() => {
    const chosen = chosenRef.current;
    return () => {
      epochRef.current += 1;
      currentRef.current = null;
      chosen.clear();
      clearTimeout(timerRef.current);
    };
  }, []);

  const take = useCallback((): PageContextEnvelope | undefined => {
    const current = currentRef.current;
    const { enabled: on, supported: accepted } = optionsRef.current;
    if (!on || !accepted || !current || detachedRef.current === current.docKey) return undefined;
    return current.envelope;
  }, []);

  const refresh = useCallback(() => schedule(0), [schedule]);

  const arm = useCallback(() => {
    choiceUntilRef.current = Date.now() + CHOICE_WINDOW_MS;
  }, []);

  const choosePage = useCallback(() => {
    arm();
    schedule(0);
  }, [arm, schedule]);

  const setAttached = useCallback((on: boolean) => {
    const current = currentRef.current;
    if (!current) return;
    detachedRef.current = on ? null : current.docKey;
    setView((prev) => (prev.kind === 'ready' ? { ...prev, attached: on } : prev));
  }, []);

  const allowSite = useCallback(async (): Promise<boolean> => {
    const origin = tabRef.current?.origin;
    if (!origin || !grantable(origin)) return false;
    let granted: boolean;
    try {
      // First await in the click, so the prompt opens while it still counts as a user gesture.
      granted = await browser.permissions.request({ origins: [originPermissionPattern(origin)] });
    } catch {
      granted = false;
    }
    if (!granted) return false;
    optionsRef.current.setSites((list) => (list.includes(origin) ? list : [...list, origin].slice(-MAX_PAGE_CONTEXT_SITES)));
    return true;
  }, []);

  const forgetSite = useCallback(() => {
    const origin = tabRef.current?.origin;
    if (!origin) return;
    // Chrome's own site access is left alone: an agent's grant under "Connected browser" may rely on it.
    for (const [tabId, chosenOrigin] of chosenRef.current) if (chosenOrigin === origin) chosenRef.current.delete(tabId);
    optionsRef.current.setSites((list) => list.filter((site) => site !== origin));
    invalidate();
  }, [invalidate]);

  const mayReattach = useCallback((envelope: PageContextEnvelope): boolean => {
    const { enabled: on, supported: accepted, sites: allowed } = optionsRef.current;
    const origin = urlOrigin(envelope.url);
    if (!on || !accepted || !origin) return false;
    return allowed.includes(origin) || [...chosenRef.current.values()].includes(origin);
  }, []);

  return { view, take, refresh, arm, choosePage, setAttached, allowSite, forgetSite, mayReattach };
}
