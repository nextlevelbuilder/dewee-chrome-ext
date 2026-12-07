/**
 * A fake Gateway `fetch` that limits requests the way the Extension API does: one token bucket,
 * refilled one token per `refillMs`, and a 429 with `Retry-After` and `error.retry_after_seconds`
 * when it is empty. It reads the clock through `Date.now()`, so fake timers drive the refill.
 * A mock that answers "429 once, then 200" would hide the case that matters: reads refused
 * together and retried together are refused together again.
 */
export interface BucketOptions {
  /** Tokens available at once. */
  burst: number;
  /** Time one token takes to refill. */
  refillMs: number;
  /** The hint a refusal carries, in seconds. */
  retryAfterSeconds: number;
  /** Tokens in the bucket at the start (default: full). */
  tokens?: number;
}

export interface BucketCall {
  at: number;
  method: string;
  path: string;
  refused: boolean;
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

export function tokenBucketGateway(options: BucketOptions, answer: (path: string, method: string) => unknown) {
  let tokens = options.tokens ?? options.burst;
  let last = Date.now();
  const calls: BucketCall[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const now = Date.now();
    const refilled = Math.floor((now - last) / options.refillMs);
    if (refilled > 0) {
      tokens = Math.min(options.burst, tokens + refilled);
      last += refilled * options.refillMs;
    }
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? 'GET';
    const refused = tokens < 1;
    calls.push({ at: now, method, path, refused });
    if (refused) {
      const seconds = options.retryAfterSeconds;
      return json({ error: { code: 'rate_limited', message: 'Too many requests', retry_after_seconds: seconds } }, 429, { 'Retry-After': String(seconds) });
    }
    tokens -= 1;
    return json(answer(path, method));
  });
  return {
    fetch,
    calls,
    /** Empties the bucket now and keeps it empty for `forMs`, as another panel on the same key would. */
    drain(forMs = 0) {
      tokens = 0;
      last = Date.now() + forMs;
    },
  };
}
