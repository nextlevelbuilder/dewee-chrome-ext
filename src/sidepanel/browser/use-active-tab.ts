/**
 * The tab in front of the panel's window, and whether it can be shared with an agent. Its URL is
 * visible only once Chrome gave access to it (toolbar click or site access). Nothing of the page
 * is read: only the tab id and its address.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { browser } from 'wxt/browser';
import type { Agent } from '@/api/schemas';
import type { PanelState } from '@/browser/panel-state';
import { isRestrictedUrl, urlOrigin } from '@/browser/policy';
import { isExactOrigin } from '@/browser/protocol';
import type { BackgroundResponse, BrowserRequest } from '@/protocol/messages';
import { originPermissionPattern } from '@/shared/origin';

export interface ActiveTab {
  id: number;
  url?: string;
}

/**
 * Re-reads the tab when another one comes to the front, and when the front tab itself navigates or
 * finishes loading. A background tab changing its title, icon or audio state asks Chrome nothing.
 */
export function useActiveTab(): ActiveTab | null {
  const [tab, setTab] = useState<ActiveTab | null>(null);
  const current = useRef<number | undefined>(undefined);
  useEffect(() => {
    let live = true;
    const read = () => {
      void browser.tabs
        .query({ active: true, currentWindow: true })
        .then(([front]) => {
          if (!live) return;
          current.current = front?.id;
          setTab(front?.id !== undefined ? { id: front.id, url: front.url } : null);
        })
        .catch(() => undefined);
    };
    const onUpdated = (tabId: number, change: { url?: string; status?: string }) => {
      if (change.url === undefined && change.status !== 'complete') return;
      // Before the first read the front tab is unknown, so its own update is not missed.
      if (current.current !== undefined && tabId !== current.current) return;
      read();
    };
    read();
    browser.tabs.onActivated.addListener(read);
    browser.tabs.onUpdated.addListener(onUpdated);
    return () => {
      live = false;
      browser.tabs.onActivated.removeListener(read);
      browser.tabs.onUpdated.removeListener(onUpdated);
    };
  }, []);
  return tab;
}

/** The exact origin of the front tab when an agent may be allowed on it, else null. */
export function shareableOrigin(tab: ActiveTab | null): string | null {
  const origin = tab?.url && !isRestrictedUrl(tab.url) ? urlOrigin(tab.url) : null;
  return origin !== null && isExactOrigin(origin) ? origin : null;
}

type Call = (request: BrowserRequest) => Promise<BackgroundResponse>;

export interface ShareTabState {
  tab: ActiveTab | null;
  /** The front tab's exact origin when it can be shared. */
  origin: string | null;
  /** The front tab is already shared. */
  shared: boolean;
  agentId?: string;
  agentName: string;
  busy: boolean;
  error: string | null;
  share(): Promise<void>;
}

/**
 * Sharing the front tab with the agent of the current chat, in one click: Chrome's site access for
 * that exact origin is asked for inside the click, then the service worker re-reads the tab and
 * creates the shared-tab grant.
 */
export function useShareTab(state: PanelState, agent: Agent | undefined, call: Call): ShareTabState {
  const tab = useActiveTab();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const agentId = agent?.id ?? undefined;
  const agentName = agent ? agent.name || agent.key : '';
  const origin = shareableOrigin(tab);
  const shared = tab !== null && state.shares.some((share) => share.tabId === tab.id);

  const share = useCallback(async () => {
    if (!tab || !origin || !agentId) return;
    setBusy(true);
    setError(null);
    try {
      // First await in the click: Chrome shows its site access prompt only during a user gesture.
      let granted = false;
      try {
        granted = await browser.permissions.request({ origins: [originPermissionPattern(origin)] });
      } catch {
        granted = false;
      }
      if (!granted) {
        setError('origin_permission_missing');
        return;
      }
      const response = await call({ type: 'browser.share.start', tabId: tab.id, agentId, agentName: agentName.slice(0, 200) });
      if (!response.ok) setError(response.code);
    } finally {
      setBusy(false);
    }
  }, [tab, origin, agentId, agentName, call]);

  return { tab, origin, shared, agentId, agentName, busy, error, share };
}
