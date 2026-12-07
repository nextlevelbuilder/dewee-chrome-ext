/**
 * Reads the page in one tab for the side panel and turns it into envelope v1. It runs in the side
 * panel, not in the service worker, so page text never crosses `chrome.runtime` messaging and is
 * never held by the worker. Nothing here writes to `chrome.storage`, logs or the network.
 *
 * It shares nothing with the connected browser: no relay, no grants, no owned tabs, no commands.
 * Chrome decides whether the page can be read at all (`activeTab` after the person opened Dewee on
 * that tab, or site access they granted); the caller decides whether it may be (the preference and
 * the person's own choice for the tab or site, see src/sidepanel/use-page-context.ts).
 */
import { lockLocalStorage } from '@/background/ask-selection';
import { dispatchRuntime, isRuntimeMissing, RUNTIME_FILES, RUNTIME_SLOT } from '@/browser/page-runtime';
import { urlOrigin } from '@/browser/policy';
import { buildPageContext, PAGE_CONTEXT_LIMITS, type PageContextEnvelope } from '@/protocol/page-context';
import type { PageContextRequest, PageContextResponse } from './extract';
import { sanitizePageUrl, scrubText } from './redact';

export type CaptureOutcome =
  | { kind: 'ready'; envelope: PageContextEnvelope }
  /** The page has no visible text worth attaching. */
  | { kind: 'empty' }
  /** Not a web document the script reads (a PDF viewer, an image). */
  | { kind: 'unreadable' }
  /** Chrome refused: no access to this tab, or a page no extension may read. */
  | { kind: 'no_access' }
  | { kind: 'failed' };

/** The page script stops a little past the limit; the envelope builder makes the exact cut. */
const REQUEST: PageContextRequest = { maxChars: PAGE_CONTEXT_LIMITS.contentChars + 1000, maxSelectionChars: PAGE_CONTEXT_LIMITS.selectionChars, budgetMs: 300 };

const isString = (value: unknown): value is string => typeof value === 'string';

/** The page script's answer, checked field by field: it comes from a document, so nothing is assumed. */
function readResponse(value: unknown): PageContextResponse | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.ok === false) return { ok: false, code: raw.code === 'unsupported' ? 'unsupported' : 'internal' };
  if (raw.ok !== true || ![raw.url, raw.title, raw.description, raw.selection, raw.text].every(isString)) return null;
  return { ok: true, url: raw.url as string, title: raw.title as string, description: raw.description as string, selection: raw.selection as string, text: raw.text as string, truncated: raw.truncated === true };
}

/**
 * Captures the top frame of `tabId`. `expectedOrigin` is the origin the caller decided about: a
 * document that turns out to be on another origin (it navigated in between) is not read out.
 */
export async function capturePage(tabId: number, expectedOrigin: string, now: () => Date = () => new Date()): Promise<CaptureOutcome> {
  // The page function runs in a content-script world: `storage.local` must be closed to it first.
  if (!(await lockLocalStorage())) return { kind: 'failed' };
  const target = { tabId, frameIds: [0] };
  const call = async () => (await chrome.scripting.executeScript({ target, func: dispatchRuntime, args: [RUNTIME_SLOT, 'context', REQUEST] }))[0]?.result;
  let result: unknown;
  try {
    result = await call();
    if (isRuntimeMissing(result)) {
      await chrome.scripting.executeScript({ target, files: [RUNTIME_FILES.context] });
      result = await call();
    }
  } catch {
    return { kind: 'no_access' };
  }
  const response = readResponse(result);
  if (!response) return { kind: 'failed' };
  if (!response.ok) return { kind: response.code === 'unsupported' ? 'unreadable' : 'failed' };
  const url = sanitizePageUrl(response.url);
  if (!url || urlOrigin(response.url) !== expectedOrigin) return { kind: 'failed' };
  const envelope = buildPageContext(
    { url, title: scrubText(response.title), description: scrubText(response.description), selection: scrubText(response.selection), text: scrubText(response.text), truncated: response.truncated },
    now(),
  );
  return envelope ? { kind: 'ready', envelope } : { kind: 'empty' };
}
