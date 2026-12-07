/**
 * How the service worker reaches the bundled page scripts. Each one is built as its own file
 * (`page-runtime.js`, `webmcp-runtime.js`, `page-context-runtime.js`, `overlay-runtime.js`; see src/entrypoints) and loaded once per document with
 * `chrome.scripting.executeScript({ files })` into the extension's isolated world, where it
 * registers its one entry function. Every request then goes through `dispatchRuntime`, a few lines
 * injected with `func` that call the registered function with plain arguments.
 *
 * Nothing here is built from a string, runs in the page's own (`MAIN`) world or comes from the
 * network: the files ship inside the extension and are not web accessible.
 */

/**
 * `context` is the read-only page-context script (src/page-context): the side panel loads it, never the relay.
 * `overlay` is the in-page indicator of a controlled tab (src/browser/indicator): it draws, and reads nothing.
 */
export type RuntimeName = 'page' | 'webmcp' | 'context' | 'overlay';

/** The extension file that registers each runtime. */
export const RUNTIME_FILES: Record<RuntimeName, string> = { page: 'page-runtime.js', webmcp: 'webmcp-runtime.js', context: 'page-context-runtime.js', overlay: 'overlay-runtime.js' };

/** Where the runtimes register, on the isolated world's global object (invisible to the page). */
export const RUNTIME_SLOT = '__deweeRuntimes';

type Slot = Partial<Record<string, (request: never) => unknown>>;

/** Called by a runtime file when it loads in a document. */
export function registerRuntime<Request>(name: RuntimeName, run: (request: Request) => unknown): void {
  const holder = globalThis as unknown as Record<string, Slot | undefined>;
  (holder[RUNTIME_SLOT] ??= {})[name] = run as (request: never) => unknown;
}

/** What `dispatchRuntime` answers when the document has not loaded that runtime: nothing ran. */
export interface RuntimeMissing {
  runtimeMissing: true;
}

export function isRuntimeMissing(value: unknown): value is RuntimeMissing {
  return typeof value === 'object' && value !== null && (value as Partial<RuntimeMissing>).runtimeMissing === true;
}

/**
 * Injected with `executeScript({ func })`, which serializes this function's source: it must use
 * its arguments only and nothing from this module's scope.
 */
export function dispatchRuntime(slot: string, name: string, request: unknown): unknown {
  const run = (globalThis as unknown as Record<string, Record<string, unknown> | undefined>)[slot]?.[name];
  if (typeof run !== 'function') return { runtimeMissing: true };
  return (run as (request: unknown) => unknown)(request);
}
