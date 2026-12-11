/**
 * Waiting inside the page for a condition: text that appeared or went away, an element that became
 * visible or left, or a DOM that stopped changing. A MutationObserver wakes the check, so the
 * service worker does not poll and the answer comes as soon as the page changed.
 *
 * Text is matched against what the snapshot would show (page-text.ts), never against hidden nodes
 * or the value of a field: a wait cannot be used to probe for text the agent may not read.
 */
import { DOM_IDLE_MS } from './limits';
import { collapse, type PageKit } from './page-kit';
import { flatText } from './page-text';
import type { PageRequest, PageResponse } from './snapshot';

type WaitRequest = Extract<PageRequest, { op: 'waitFor' }>;

const WAITS_KEY = '__deweeBrowserWaits';
/** Least time between two checks while the page keeps changing. */
const CHECK_MIN_MS = 100;
/** A check also runs on this beat: styles and frames change without a mutation here. */
const TICK_MS = 1_000;
/** Most page text looked at for a text condition. */
const TEXT_SCAN_MAX = 2_000_000;

type Cancel = () => void;
const waits = (): Map<string, Cancel> => {
  const holder = globalThis as unknown as Record<string, Map<string, Cancel> | undefined>;
  return (holder[WAITS_KEY] ??= new Map());
};

export function waitCancel(request: Extract<PageRequest, { op: 'waitCancel' }>): PageResponse {
  waits().get(request.id)?.();
  return { ok: true, op: 'waitCancel' };
}

/** `true`: the condition holds; `false`: not yet; a response: the wait cannot go on. */
function check(kit: PageKit, request: WaitRequest): boolean | PageResponse {
  switch (request.until) {
    case 'text':
    case 'text_gone': {
      const needle = collapse(request.text);
      const body = document.body;
      const found = Boolean(body) && needle !== '' && flatText(kit, body, { values: false }, TEXT_SCAN_MAX).includes(needle);
      return request.until === 'text' ? found : !found;
    }
    case 'ref_visible':
    case 'ref_gone': {
      if (request.ref === undefined || request.generation === undefined) return { ok: false, code: 'internal' };
      const state = kit.presence(request.ref, request.generation);
      if (state === 'stale') return { ok: false, code: 'stale_ref' };
      return request.until === 'ref_visible' ? state === 'visible' : state !== 'visible';
    }
    case 'dom_idle':
      // Decided by the quiet timer below, not by looking at the page.
      return false;
  }
}

export function waitFor(kit: PageKit, request: WaitRequest): PageResponse | Promise<PageResponse> {
  const first = check(kit, request);
  if (first === true) return { ok: true, op: 'waitFor', met: true };
  if (first !== false) return first;
  if (request.timeoutMs <= 0) return { ok: true, op: 'waitFor', met: false };

  return new Promise<PageResponse>((done) => {
    const idle = request.until === 'dom_idle';
    let finished = false;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let lastCheck = Date.now();
    let cost = 0;

    const finish = (response: PageResponse) => {
      if (finished) return;
      finished = true;
      observer?.disconnect();
      clearTimeout(pending);
      clearTimeout(quiet);
      clearTimeout(deadline);
      clearInterval(tick);
      if (waits().get(request.id) === cancel) waits().delete(request.id);
      done(response);
    };
    const cancel: Cancel = () => finish({ ok: false, code: 'cancelled' });

    const look = () => {
      pending = undefined;
      const started = Date.now();
      let result: boolean | PageResponse;
      try {
        result = check(kit, request);
      } catch {
        result = { ok: false, code: 'internal' };
      }
      lastCheck = Date.now();
      cost = lastCheck - started;
      if (result === true) finish({ ok: true, op: 'waitFor', met: true });
      else if (result !== false) finish(result);
    };
    /** Checks soon, but never more often than the page can afford: a slow check waits longer. */
    const schedule = () => {
      if (finished || pending !== undefined) return;
      const gap = Math.max(CHECK_MIN_MS, cost * 4);
      pending = setTimeout(look, Math.max(0, lastCheck + gap - Date.now()));
    };
    const settle = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => finish({ ok: true, op: 'waitFor', met: true }), request.idleMs ?? DOM_IDLE_MS);
    };

    const observer =
      typeof MutationObserver === 'function' && document.documentElement
        ? new MutationObserver(() => (idle ? settle() : schedule()))
        : null;
    observer?.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    const tick = setInterval(() => {
      if (!idle) schedule();
    }, TICK_MS);
    const deadline = setTimeout(() => finish({ ok: true, op: 'waitFor', met: false }), request.timeoutMs);

    waits().get(request.id)?.();
    waits().set(request.id, cancel);
    if (idle) settle();
  });
}
