import { defineConfig } from 'vitest/config';
import { WxtVitest } from 'wxt/testing/vitest-plugin';
import { profileFromEnv } from './src/shared/build-profile.ts';

// `DEWEE_PROFILE=advanced` (`pnpm test:advanced`) runs the suite as the Advanced build sees itself,
// so both values of the build constant are exercised, not only the Standard default.
const advanced = profileFromEnv(process.env.DEWEE_PROFILE) === 'advanced';

export default defineConfig({
  plugins: [WxtVitest()],
  define: { __DEWEE_ADVANCED__: JSON.stringify(advanced) },
  test: {
    globals: true,
    environment: 'jsdom',
    include: ['tests/unit/**/*.test.{ts,tsx}', 'tests/integration/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/setup.ts'],
  },
});
