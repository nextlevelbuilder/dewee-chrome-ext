/**
 * Small benchmark for action checks (QGP): on a page whose buttons really save, save late, fail
 * to save, only say "Saved" or do nothing, how often a check confirms an effect that happened, how often it
 * confirms one that did not, and what a check costs. Both adapters run the same rounds on the
 * Advanced build. Runs only via `pnpm bench:qgp` (DEWEE_BENCH=1).
 *
 * The figures are for this fixture page and this machine. They say nothing about a workflow's
 * end-to-end success, which needs the Gateway side (nextlevelbuilder/dewee#1553).
 */
import type { Page, Worker } from '@playwright/test';
import { expect, test } from './fixtures';
import { BrowserRelay, startPageServer, type CommandOutcome } from './support/browser-relay';
import { connectedBrowser, refOf } from './support/connect-browser';

test.use({ buildProfile: 'advanced' });
test.skip(!process.env.DEWEE_BENCH, 'benchmark: run with pnpm bench:qgp');

const ROUNDS = Number(process.env.DEWEE_BENCH_ROUNDS ?? 10);

const sorted = (values: number[]) => [...values].sort((x, y) => x - y);
const at = (values: number[], q: number) => sorted(values)[Math.min(values.length - 1, Math.floor(q * values.length))] ?? 0;

test('action checks: verified completion, wrong verdicts and cost', async ({ serviceWorker, openPanel }) => {
  test.setTimeout(15 * 60_000);
  const relay = new BrowserRelay({ relayContract: 2, qgpContract: 1 });
  await relay.start();
  const site = await startPageServer();
  const siteOrigin = `http://127.0.0.1:${site.port}`;
  try {
    const { connectBrowser } = connectedBrowser(relay, () => siteOrigin);
    const panel: Page = await connectBrowser(serviceWorker as Worker, openPanel);
    const drawer = panel.getByRole('dialog', { name: 'Browser control' });
    await drawer.getByTestId('browser-qgp-connection-mode').selectOption('observe');
    await expect(drawer.getByTestId('browser-qgp-now')).toHaveAttribute('data-negotiated', 'true');

    const sent: string[] = [];
    const send = async (action: string, params: Record<string, unknown>, qgp?: unknown): Promise<{ outcome: CommandOutcome; ms: number }> => {
      sent.push(action);
      const start = performance.now();
      const outcome = await relay.command(action, params, qgp === undefined ? {} : { qgp }).outcome;
      const ms = performance.now() - start;
      expect(outcome, `${action} ${JSON.stringify(outcome.error ?? {})}`).toMatchObject({ ok: true });
      return { outcome, ms };
    };
    expect((await send('open', { url: `${siteOrigin}/checks` })).outcome).toMatchObject({ ok: true });

    const measure = async (label: string) => {
      const tally = { happened: 0, confirmed: 0, absent: 0, wronglyConfirmed: 0 };
      const plain: number[] = [];
      const checked: number[] = [];
      const late: number[] = [];
      const bytes: number[] = [];
      for (let round = 0; round < ROUNDS; round += 1) {
        await send('navigate', { tab: 't1', url: `${siteOrigin}/checks?round=${label}-${round}` });
        const { text, generation } = (await send('snapshot', { tab: 't1' })).outcome.result as { text: string; generation: number };
        const ref = (name: string) => refOf(text, name);
        const run = async (happens: boolean, action: 'click' | 'type', name: string, checks: unknown[], extra: Record<string, unknown> = {}) => {
          const params = action === 'click' ? { tab: 't1', ref: ref(name), generation } : { tab: 't1', ref: ref(name), generation, text: `memo ${round}`, submit: false };
          const { outcome, ms } = await send(action, params, { contract: 1, generation, settle_ms: 0, checks, ...extra });
          const report = outcome.qgp as { verdict: string; execution: string };
          expect(report.execution).toBe('succeeded');
          bytes.push(Buffer.byteLength(JSON.stringify(outcome.qgp)));
          const passed = report.verdict === 'pass';
          if (happens) {
            tally.happened += 1;
            if (passed) tally.confirmed += 1;
          } else {
            tally.absent += 1;
            if (passed) tally.wronglyConfirmed += 1;
          }
          return ms;
        };

        plain.push((await send('click', { tab: 't1', ref: ref('Do nothing'), generation })).ms);
        // Nothing happened, or the page only says so.
        checked.push(await run(false, 'click', 'Do nothing', [{ id: 'page-changed', kind: 'changed' }]));
        await run(false, 'click', 'Do nothing', [{ id: 'button-used', kind: 'target', ref: ref('Save order'), state: 'disabled' }]);
        await run(false, 'click', 'Save draft', [{ id: 'button-used', kind: 'target', ref: ref('Save draft'), state: 'disabled' }]);
        await run(false, 'click', 'Pretend to save', [{ id: 'said-saved', kind: 'text', text: 'Saved', present: true }]);
        // Something happened.
        await run(true, 'click', 'Hide notice', [{ id: 'notice-gone', kind: 'target', ref: ref('Dismissable notice'), state: 'absent' }]);
        await run(true, 'type', 'Memo', [{ id: 'memo', kind: 'value', ref: ref('Memo'), equals: `memo ${round}` }]);
        await run(true, 'click', 'Save order', [{ id: 'button-used', kind: 'target', ref: ref('Save order'), state: 'disabled' }]);
        late.push(await run(true, 'click', 'Save order slowly', [{ id: 'button-used', kind: 'target', ref: ref('Save order slowly'), state: 'disabled' }], { settle_ms: 4_000 }));
        await run(true, 'click', 'Finish order', [{ id: 'arrived', kind: 'url', path: '/checks/done', changed: true }], { settle_ms: 4_000 });
      }
      const line = (text: string) => process.stdout.write(`[bench] ${label} ${text}\n`);
      line(`effects that happened and were confirmed: ${tally.confirmed}/${tally.happened} (missed: ${tally.happened - tally.confirmed})`);
      line(`effects that did not happen and were confirmed anyway: ${tally.wronglyConfirmed}/${tally.absent}`);
      line(`click without checks: p50 ${at(plain, 0.5).toFixed(1)} ms, p95 ${at(plain, 0.95).toFixed(1)} ms (n=${plain.length})`);
      line(`click with one check, no waiting: p50 ${at(checked, 0.5).toFixed(1)} ms, p95 ${at(checked, 0.95).toFixed(1)} ms; added p50 ${(at(checked, 0.5) - at(plain, 0.5)).toFixed(1)} ms, p95 ${(at(checked, 0.95) - at(plain, 0.95)).toFixed(1)} ms`);
      line(`click whose effect arrives after 700 ms, until confirmed: p50 ${at(late, 0.5).toFixed(1)} ms, p95 ${at(late, 0.95).toFixed(1)} ms`);
      line(`report size: p50 ${at(bytes, 0.5)} bytes, max ${at(bytes, 1)} bytes (n=${bytes.length})`);
      expect(tally.wronglyConfirmed).toBe(0);
    };

    await measure('standard');
    const enable = drawer.getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
    await enable.click();
    await expect(enable).toBeChecked();
    await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
    await expect(drawer.getByTestId('browser-qgp-now')).toHaveAttribute('data-negotiated', 'true');
    await measure('advanced');

    // Checks read the page: no screenshot was asked for, and the extension calls no model.
    process.stdout.write(`[bench] screenshots taken for checks: ${sent.filter((action) => action === 'screenshot').length}; model calls made by the extension: 0 (it has no model client)\n`);
    expect(sent).not.toContain('screenshot');
  } finally {
    await relay.stop();
    await site.stop();
  }
});
