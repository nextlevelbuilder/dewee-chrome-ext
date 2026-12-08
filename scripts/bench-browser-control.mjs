// Builds the Advanced e2e extension and runs the Standard vs Advanced latency benchmark for
// navigate, snapshot, type and click, and the single-commands vs observation + micro-batch
// comparison, which writes test-results/bench-browser/adaptive.{json,md}
// (tests/e2e/bench-browser-control.spec.ts). Rounds: DEWEE_BENCH_ROUNDS (default 20; the
// comparison runs at least 30 per arm).
import { execSync } from 'node:child_process';

execSync('node scripts/build-e2e.mjs --profile advanced', { stdio: 'inherit' });
execSync('pnpm exec playwright test tests/e2e/bench-browser-control.spec.ts', { stdio: 'inherit', env: { ...process.env, DEWEE_BENCH: '1' } });
