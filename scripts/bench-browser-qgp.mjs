// Builds the Advanced e2e extension and runs the action-check (QGP) benchmark on both adapters
// (tests/e2e/bench-browser-qgp.spec.ts). Rounds: DEWEE_BENCH_ROUNDS (default 10).
import { execSync } from 'node:child_process';

execSync('node scripts/build-e2e.mjs --profile advanced', { stdio: 'inherit' });
execSync('pnpm exec playwright test tests/e2e/bench-browser-qgp.spec.ts', { stdio: 'inherit', env: { ...process.env, DEWEE_BENCH: '1' } });
