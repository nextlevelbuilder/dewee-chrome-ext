// Runs the Advanced profile: builds it into .output-advanced (default), zips it (`zip`), or runs the
// unit tests against it (`test`). Same code as Standard, plus the `debugger` permission and the
// debugger adapter (see src/shared/build-profile.ts). Sideload only; it keeps the pinned key.
import { execSync } from 'node:child_process';

const commands = { build: 'wxt build', zip: 'wxt zip', test: 'vitest run' };
const command = commands[process.argv[2] ?? 'build'];
if (!command) {
  console.error(`Unknown command "${process.argv[2]}". Use one of: ${Object.keys(commands).join(', ')}.`);
  process.exit(1);
}
execSync(`pnpm exec ${command}`, { stdio: 'inherit', env: { ...process.env, DEWEE_PROFILE: 'advanced' } });
