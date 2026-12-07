/**
 * Small latency benchmark: navigate, snapshot, type (without submit) and click through the relay,
 * the standard way and with the debugger, on the same Advanced build and page. Runs only via
 * `pnpm bench:browser` (DEWEE_BENCH=1). Timings include the relay round trip, policy checks and,
 * for the debugger, the attach and detach around every command.
 */
import type { Page, Worker } from '@playwright/test';
import { expect, test } from './fixtures';
import { BrowserRelay, startPageServer } from './support/browser-relay';
import { connectedBrowser, refOf } from './support/connect-browser';

test.use({ buildProfile: 'advanced' });
test.skip(!process.env.DEWEE_BENCH, 'benchmark: run with pnpm bench:browser');

const ROUNDS = Number(process.env.DEWEE_BENCH_ROUNDS ?? 20);

function summary(values: number[]): string {
  const sorted = [...values].sort((x, y) => x - y);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!.toFixed(1);
  return `p50 ${at(0.5)} ms, p90 ${at(0.9)} ms, p95 ${at(0.95)} ms, min ${sorted[0]!.toFixed(1)} ms (n=${sorted.length})`;
}

test('Standard vs Advanced navigate, snapshot, type and click latency', async ({ serviceWorker, openPanel }) => {
  test.setTimeout(10 * 60_000);
  const relay = new BrowserRelay();
  await relay.start();
  const site = await startPageServer();
  const siteOrigin = `http://127.0.0.1:${site.port}`;
  try {
    const { connectBrowser, run } = connectedBrowser(relay, () => siteOrigin);
    const panel: Page = await connectBrowser(serviceWorker as Worker, openPanel);
    expect(await run('open', { url: `${siteOrigin}/account` })).toMatchObject({ ok: true });

    const measure = async (label: string) => {
      const timings: Record<'navigate' | 'snapshot' | 'type' | 'click', number[]> = { navigate: [], snapshot: [], type: [], click: [] };
      const timed = async (action: keyof typeof timings, params: Record<string, unknown>) => {
        const start = performance.now();
        const outcome = await run(action, params);
        timings[action].push(performance.now() - start);
        expect(outcome).toMatchObject({ ok: true });
        return outcome;
      };
      for (let i = 0; i < ROUNDS; i += 1) {
        await timed('navigate', { tab: 't1', url: `${siteOrigin}/account?round=${label}-${i}` });
        const snap = await timed('snapshot', { tab: 't1' });
        const { text, generation } = snap.result as { text: string; generation: number };
        await timed('type', { tab: 't1', ref: refOf(text, 'Email'), generation, text: `round${i}@example.test`, submit: false });
        await timed('click', { tab: 't1', ref: refOf(text, 'Next'), generation });
      }
      for (const [action, values] of Object.entries(timings)) process.stdout.write(`[bench] ${label} ${action}${action === 'type' ? ' (submit: false)' : ''}: ${summary(values)}
`);
    };

    await measure('standard');
    const drawer = panel.getByRole('dialog', { name: 'Browser control' });
    const enable = drawer.getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
    await enable.click();
    await expect(enable).toBeChecked();
    await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
    await measure('advanced');
  } finally {
    await relay.stop();
    await site.stop();
  }
});
