/**
 * The page side of one quick action: opens the port to the service worker, sends the request and
 * hands back the events. Only events that fit the contract and belong to this run get through.
 */
import { isQuickTerminal, QUICK_PORT, quickPortEventSchema, type QuickPortEvent, type QuickRunMessage } from '@/protocol/quick-port';

/** The part of a runtime port this needs; tests pass a fake. */
export interface QuickPortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
}

export type QuickRunRequest = Omit<QuickRunMessage, 'type' | 'runId'>;

export interface QuickRun {
  readonly runId: string;
  /** Asks the worker to stop; the run ends with `quick.stopped`. */
  stop(): void;
  /** Drops the run without another event (the result was closed). The worker aborts the request. */
  dispose(): void;
}

/** A stop the worker never confirms still ends after this long. */
const STOP_GRACE_MS = 3000;

let counter = 0;
const newRunId = (): string => `r${Date.now().toString(36)}_${(counter += 1)}`;

export function startQuickRun(connect: (name: string) => QuickPortLike, request: QuickRunRequest, onEvent: (event: QuickPortEvent) => void): QuickRun {
  const runId = newRunId();
  let finished = false;
  let port: QuickPortLike | null = null;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const finish = (event?: QuickPortEvent) => {
    if (finished) return;
    finished = true;
    clearTimeout(grace);
    try {
      port?.disconnect();
    } catch {
      // Already gone.
    }
    if (event) onEvent(event);
  };
  try {
    port = connect(QUICK_PORT);
    port.onMessage.addListener((raw) => {
      if (finished) return;
      const parsed = quickPortEventSchema.safeParse(raw);
      if (!parsed.success || parsed.data.runId !== runId) return;
      if (isQuickTerminal(parsed.data)) finish(parsed.data);
      else onEvent(parsed.data);
    });
    // The worker went away or refused the port before the run ended.
    port.onDisconnect.addListener(() => finish({ type: 'quick.error', runId, code: 'run_failed' }));
    port.postMessage({ type: 'run', runId, ...request });
  } catch {
    // The extension was reloaded or removed under this page.
    queueMicrotask(() => finish({ type: 'quick.error', runId, code: 'run_failed' }));
  }
  return {
    runId,
    stop() {
      if (finished) return;
      try {
        port?.postMessage({ type: 'stop', runId });
      } catch {
        return finish({ type: 'quick.stopped', runId });
      }
      grace ??= setTimeout(() => finish({ type: 'quick.stopped', runId }), STOP_GRACE_MS);
    },
    dispose: () => finish(),
  };
}
