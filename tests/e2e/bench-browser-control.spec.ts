/**
 * Small latency benchmark: navigate, snapshot, type (without submit) and click through the relay,
 * the standard way and with the debugger, on the same Advanced build and page. Runs only via
 * `pnpm bench:browser` (DEWEE_BENCH=1). Timings include the relay round trip, policy checks and,
 * for the debugger, the attach and detach around every command.
 *
 * A second benchmark compares the same scripted look-act-look workflow sent as single commands
 * (text snapshots) and as a structured observation plus one micro-batch, on both engines, and
 * writes test-results/bench-browser/adaptive.{json,md}.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

// ---------- single commands vs observation + micro-batch ----------

/** At least 30 rounds per arm, whatever DEWEE_BENCH_ROUNDS says. */
const ADAPTIVE_ROUNDS = Math.max(30, ROUNDS);

interface ArmStats {
  engine: 'standard' | 'advanced';
  mode: 'single' | 'batched';
  rounds: number;
  /** `browser.command` events per workflow. */
  relay_commands: number;
  ms: { p50: number; p90: number; p95: number; min: number; max: number };
  /** Median serialized size of what the workflow's page reads returned. */
  read_bytes_p50: number;
}

function quantile(values: number[], q: number): number {
  const sorted = [...values].sort((x, y) => x - y);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!.toFixed(1));
}

test('single commands vs structured observation + micro-batch, on both engines', async ({ serviceWorker, openPanel }) => {
  test.setTimeout(20 * 60_000);
  const relay = new BrowserRelay({ relayContract: 2, recipeContract: true, observationContract: true, batchContract: true });
  await relay.start();
  const site = await startPageServer();
  const siteOrigin = `http://127.0.0.1:${site.port}`;
  try {
    const { connectBrowser, run } = connectedBrowser(relay, () => siteOrigin, { adaptiveBrowser: true });
    const panel: Page = await connectBrowser(serviceWorker as Worker, openPanel);
    expect(relay.attaches.at(-1)).toMatchObject({ observation_contract: 2, batch_contract: 1 });
    expect(await run('open', { url: `${siteOrigin}/account` })).toMatchObject({ ok: true });
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

    /** Look, fill the email, move on with Tab, click Next, look again. */
    const single = async (round: number) => {
      const before = await run('snapshot', { tab: 't1' });
      const { text, generation } = before.result as { text: string; generation: number };
      for (const [action, params] of [
        ['type', { tab: 't1', ref: refOf(text, 'Email'), generation, text: `round${round}@example.test` }],
        ['press', { tab: 't1', key: 'Tab' }],
        ['click', { tab: 't1', ref: refOf(text, 'Next'), generation }],
      ] as const) {
        expect(await run(action, params)).toMatchObject({ ok: true });
      }
      const after = await run('snapshot', { tab: 't1' });
      expect((after.result as { text: string }).text).toContain('Clicked next');
      return bytes(before.result) + bytes(after.result);
    };
    const batched = async (round: number) => {
      const before = await run('observe', { tab: 't1' });
      const { elements, generation } = before.result as { elements: Array<{ ref: string; name: string }>; generation: number };
      const ref = (name: string) => elements.find((element) => element.name === name)?.ref;
      const done = await run('batch', {
        tab: 't1',
        steps: [
          { id: 'fill', action: 'type', params: { tab: 't1', ref: ref('Email'), generation, text: `round${round}@example.test` } },
          { id: 'tab', action: 'press', params: { tab: 't1', key: 'Tab' } },
          { id: 'go', action: 'click', params: { tab: 't1', ref: ref('Next'), generation } },
          { id: 'look', action: 'observe', params: { tab: 't1' } },
        ],
      });
      expect(done).toMatchObject({ ok: true, result: { completed_count: 4, effect_unknown: false } });
      const after = (done.result as { steps: Array<{ result: unknown }> }).steps[3]?.result;
      return bytes(before.result) + bytes(after);
    };

    const measure = async (engine: ArmStats['engine'], mode: ArmStats['mode']): Promise<ArmStats> => {
      const workflow = mode === 'single' ? single : batched;
      const times: number[] = [];
      const sizes: number[] = [];
      let commands = 0;
      // One round to warm up, not counted.
      for (let round = -1; round < ADAPTIVE_ROUNDS; round += 1) {
        // A fresh page for every round, outside the measurement.
        expect(await run('navigate', { tab: 't1', url: `${siteOrigin}/account?arm=${engine}-${mode}-${round}` })).toMatchObject({ ok: true });
        const sent = relay.commandsSent;
        const start = performance.now();
        const size = await workflow(round);
        const elapsed = performance.now() - start;
        if (round < 0) continue;
        times.push(elapsed);
        sizes.push(size);
        commands = relay.commandsSent - sent;
      }
      return {
        engine,
        mode,
        rounds: times.length,
        relay_commands: commands,
        ms: { p50: quantile(times, 0.5), p90: quantile(times, 0.9), p95: quantile(times, 0.95), min: quantile(times, 0), max: Number(Math.max(...times).toFixed(1)) },
        read_bytes_p50: quantile(sizes, 0.5),
      };
    };

    const arms: ArmStats[] = [await measure('standard', 'single'), await measure('standard', 'batched')];
    const drawer = panel.getByRole('dialog', { name: 'Browser control' });
    const enable = drawer.getByRole('checkbox', { name: /Let agents use Chrome’s debugger/ });
    await enable.click();
    await expect(enable).toBeChecked();
    await expect.poll(() => relay.capabilities.at(-1)).toEqual(['standard', 'advanced']);
    arms.push(await measure('advanced', 'single'), await measure('advanced', 'batched'));

    const compare = (['standard', 'advanced'] as const).map((engine) => {
      const base = arms.find((arm) => arm.engine === engine && arm.mode === 'single') as ArmStats;
      const next = arms.find((arm) => arm.engine === engine && arm.mode === 'batched') as ArmStats;
      const change = (from: number, to: number) => Number((((to - from) / from) * 100).toFixed(1));
      return { engine, relay_commands_pct: change(base.relay_commands, next.relay_commands), p50_ms_pct: change(base.ms.p50, next.ms.p50), p95_ms_pct: change(base.ms.p95, next.ms.p95), read_bytes_pct: change(base.read_bytes_p50, next.read_bytes_p50) };
    });
    const report = { workflow: 'look, type email, press Tab, click Next, look again', rounds_per_arm: ADAPTIVE_ROUNDS, relay: 'loopback test relay (no model, no Gateway policy time)', arms, compare };
    const markdown = [
      '# Single commands vs structured observation + micro-batch',
      '',
      `Workflow: ${report.workflow}. ${ADAPTIVE_ROUNDS} rounds per arm, one warm-up round not counted, loopback relay.`,
      '',
      '| Engine | Mode | Relay commands | p50 ms | p90 ms | p95 ms | min ms | max ms | Read bytes (p50) |',
      '|---|---|---:|---:|---:|---:|---:|---:|---:|',
      ...arms.map((arm) => `| ${arm.engine} | ${arm.mode} | ${arm.relay_commands} | ${arm.ms.p50} | ${arm.ms.p90} | ${arm.ms.p95} | ${arm.ms.min} | ${arm.ms.max} | ${arm.read_bytes_p50} |`),
      '',
      '| Engine | Relay commands | p50 | p95 | Read bytes |',
      '|---|---:|---:|---:|---:|',
      ...compare.map((row) => `| ${row.engine} | ${row.relay_commands_pct}% | ${row.p50_ms_pct}% | ${row.p95_ms_pct}% | ${row.read_bytes_pct}% |`),
      '',
      'Debugger attach/detach is not measured here. It is derived: on the Advanced engine every relay command that touches the page attaches and detaches once, so it follows the relay command count.',
      '',
    ].join('\n');
    const out = join(process.cwd(), 'test-results', 'bench-browser');
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'adaptive.json'), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(out, 'adaptive.md'), markdown);
    process.stdout.write(`[bench] adaptive\n${markdown}\n`);

    // The reason to batch at all: fewer round trips. Latency is reported, not asserted (it is machine-dependent).
    for (const row of compare) expect(row.relay_commands_pct).toBeLessThanOrEqual(-20);
  } finally {
    await relay.stop();
    await site.stop();
  }
});
