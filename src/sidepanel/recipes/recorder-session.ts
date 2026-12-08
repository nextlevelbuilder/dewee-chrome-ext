/**
 * One recording of one tab, owned by the side panel (docs/adr/adr-005). It loads the recorder's
 * page script into the tab's top frame, opens a port to it and hands every checked message to the
 * panel. The service worker takes no part: steps never cross `chrome.runtime` messaging to it and
 * nothing is written to `chrome.storage`.
 *
 * A same-origin navigation ends the page script with its document; the recording goes on in the
 * new one. Leaving the origin, closing the tab or closing the panel ends it.
 */
import { lockLocalStorage } from '@/background/ask-selection';
import { urlOrigin } from '@/browser/policy';
import { RECORDER_FILE, RECORDER_PORT, type RecorderMessage, type RecorderSkip, type RecorderStart } from '@/browser/recipes/recorder-port';
import { parseRecorderMessage } from './recorded-steps';

export interface RecorderPort {
  postMessage(message: RecorderStart): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
}

/** The browser as the recording needs it; replaced in tests. */
export interface RecorderApi {
  /** `storage.local` closed to content-script worlds; without it no page script is loaded. */
  lock(): Promise<boolean>;
  inject(tabId: number): Promise<void>;
  connect(tabId: number): RecorderPort;
  tabUrl(tabId: number): Promise<string | undefined>;
  onTabUpdated(listener: (tabId: number, change: { url?: string; status?: string }) => void): () => void;
  onTabRemoved(listener: (tabId: number) => void): () => void;
}

export const chromeRecorderApi: RecorderApi = {
  lock: lockLocalStorage,
  inject: async (tabId) => {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: [RECORDER_FILE] });
  },
  connect: (tabId) => chrome.tabs.connect(tabId, { name: RECORDER_PORT, frameId: 0 }),
  tabUrl: async (tabId) => (await chrome.tabs.get(tabId)).url,
  onTabUpdated: (listener) => {
    chrome.tabs.onUpdated.addListener(listener);
    return () => chrome.tabs.onUpdated.removeListener(listener);
  },
  onTabRemoved: (listener) => {
    chrome.tabs.onRemoved.addListener(listener);
    return () => chrome.tabs.onRemoved.removeListener(listener);
  },
};

export type RecorderEnd = 'stopped' | 'left_site' | 'tab_closed' | 'no_access';

export interface RecorderEvents {
  step(step: Extract<RecorderMessage, { type: 'step' }>['step']): void;
  skipped(reason: RecorderSkip): void;
  ended(reason: RecorderEnd): void;
}

export class RecorderSession {
  private port: RecorderPort | null = null;
  private attaching = false;
  private over = false;
  private readonly release: Array<() => void> = [];

  constructor(
    private readonly tabId: number,
    private readonly origin: string,
    private readonly events: RecorderEvents,
    private readonly api: RecorderApi = chromeRecorderApi,
  ) {}

  /** False when the tab could not be recorded; `ended` was then called with the reason. */
  async start(): Promise<boolean> {
    this.release.push(
      this.api.onTabRemoved((tabId) => {
        if (tabId === this.tabId) this.end('tab_closed');
      }),
      this.api.onTabUpdated((tabId, change) => {
        if (tabId !== this.tabId || (change.url === undefined && change.status !== 'complete')) return;
        void this.follow();
      }),
    );
    await this.attach();
    return !this.over;
  }

  stop(): void {
    this.end('stopped');
  }

  /** The tab loaded or changed address: go on in the new document, or end when it left the origin. */
  private async follow(): Promise<void> {
    if (this.over) return;
    if (!(await this.onOrigin())) return this.end('left_site');
    if (!this.port) await this.attach();
  }

  private async onOrigin(): Promise<boolean> {
    try {
      const url = await this.api.tabUrl(this.tabId);
      return url !== undefined && urlOrigin(url) === this.origin;
    } catch {
      return false;
    }
  }

  private async attach(): Promise<void> {
    if (this.over || this.port || this.attaching) return;
    this.attaching = true;
    try {
      if (!(await this.onOrigin())) return this.end('left_site');
      if (!(await this.api.lock())) return this.end('no_access');
      await this.api.inject(this.tabId);
      if (this.over) return;
      const port = this.api.connect(this.tabId);
      this.port = port;
      port.onMessage.addListener((raw) => {
        if (this.over || this.port !== port) return;
        const message = parseRecorderMessage(raw);
        if (!message) return;
        if (message.type === 'refused') this.end('left_site');
        else if (message.type === 'step') this.events.step(message.step);
        else if (message.type === 'skipped') this.events.skipped(message.reason);
      });
      // The document went away (a navigation): the tab's next load decides whether the recording goes on.
      port.onDisconnect.addListener(() => {
        if (this.port === port) this.port = null;
      });
      port.postMessage({ type: 'start', origin: this.origin });
    } catch {
      this.end('no_access');
    } finally {
      this.attaching = false;
    }
  }

  private end(reason: RecorderEnd): void {
    if (this.over) return;
    this.over = true;
    for (const release of this.release.splice(0)) release();
    try {
      this.port?.disconnect();
    } catch {
      // Already gone with its document.
    }
    this.port = null;
    this.events.ended(reason);
  }
}
