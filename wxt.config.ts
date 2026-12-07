import { existsSync, readFileSync } from 'node:fs';
import { defineConfig } from 'wxt';
import extensionKey from './extension-public-key.json' with { type: 'json' };
import { ADVANCED_DEV_KEY_FILE, devKeyFromEnv, manifestKeyFor, permissionsFor, profileFromEnv } from './src/shared/build-profile';

// End-to-end builds pre-grant loopback hosts so Playwright never meets Chrome's permission prompt,
// and go to their own folder so they cannot be zipped or shipped by mistake.
const e2e = process.env.DEWEE_E2E === '1';
// E2E builds only: extra hosts granted up front (Playwright cannot answer Chrome's permission prompt),
// for example `DEWEE_E2E_HOSTS=https://www.google.com/*` for the live Google smoke test.
const e2eHosts = e2e ? (process.env.DEWEE_E2E_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean) : [];
// The Chrome Web Store refuses a manifest with `key` and assigns its own ID, so store builds drop it.
const store = process.env.DEWEE_STORE === '1';
// Standard (default) or Advanced (adds the `debugger` permission); see src/shared/build-profile.ts.
const profile = profileFromEnv(process.env.DEWEE_PROFILE);
const advanced = profile === 'advanced';
// The Advanced build has no Web Store listing yet: it ships only as a sideload zip.
if (advanced && store) throw new Error('The Advanced profile has no Chrome Web Store build yet; use `pnpm zip:advanced` to sideload it.');

// Development only: an unpacked Advanced build with the developer's own key, so it gets its own
// extension ID and loads next to Standard. Off unless asked for; see docs/development.md.
const devKeyRequested = devKeyFromEnv(process.env.DEWEE_ADVANCED_DEV_KEY);
const devKey = devKeyRequested && existsSync(ADVANCED_DEV_KEY_FILE) ? (JSON.parse(readFileSync(ADVANCED_DEV_KEY_FILE, 'utf8')) as { key?: string }).key : undefined;
const manifestKey = manifestKeyFor({ profile, store, pinnedKey: extensionKey.key, devKeyRequested, devKey });

const outDir = `${e2e ? '.output-e2e' : store ? '.output-store' : '.output'}${advanced ? '-advanced' : ''}`;

// Thin entrypoints live in src/entrypoints; feature code lives in src/{background,sidepanel,options,...}.
export default defineConfig({
  srcDir: 'src',
  outDir,
  modules: ['@wxt-dev/module-react'],
  // Lets the bundler drop the debugger adapter from Standard builds.
  vite: () => ({ define: { __DEWEE_ADVANCED__: JSON.stringify(advanced) } }),
  hooks: {
    // A zip is something people install: it always carries the pinned key (or none, for the store).
    'zip:start': () => {
      if (devKeyRequested) throw new Error('DEWEE_ADVANCED_DEV_KEY is for unpacked builds only; unset it to zip.');
    },
    // WXT copies a runtime-registered content script's `matches` into required `host_permissions`. The
    // "Ask Dewee" script must stay optional (asked for in Settings), so drop that copy again.
    'build:manifestGenerated': (_wxt, manifest) => {
      const required = (manifest.host_permissions ?? []).filter((pattern: string) => pattern !== 'https://*/*');
      if (required.length) manifest.host_permissions = required;
      else delete manifest.host_permissions;
    },
  },
  manifest: {
    name: advanced ? 'Dewee (Advanced)' : 'Dewee',
    // Public key only: pins the unpacked/dev extension ID (poicgajeapmbcilfbeobdfedibiffbbm) so OAuth redirect URIs and
    // Gateway origin allowlists stay stable. Both profiles share it, so only one of them can be installed at a time
    // (a developer can opt in to their own key for the unpacked Advanced build, see above).
    // The Chrome Web Store build gets its own store-assigned ID.
    ...(manifestKey === undefined ? {} : { key: manifestKey }),
    description:
      'Chat with your Dewee agents and Super Agent in a side panel, and answer credential requests without exposing secrets.',
    minimum_chrome_version: '116',
    // scripting registers the opt-in "Ask Dewee" page script only after the person turns it on.
    // debugger (Advanced only) is used only after the person turns it on in the side panel, and only on agent-owned tabs.
    permissions: permissionsFor(profile),
    // Gateway origins are requested at runtime, one origin at a time, after the user adds a profile.
    // "Ask Dewee" on selected text asks for https://*/* when it is turned on in Settings.
    optional_host_permissions: ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*'],
    ...(e2e ? { host_permissions: ['http://localhost/*', 'http://127.0.0.1/*', ...e2eHosts] } : {}),
    icons: { 16: 'icons/16.png', 32: 'icons/32.png', 48: 'icons/48.png', 128: 'icons/128.png' },
    action: { default_title: 'Open Dewee', default_icon: { 16: 'icons/16.png', 32: 'icons/32.png' } },
    // The action opens the side panel (setPanelBehavior), so this shortcut opens it too.
    commands: {
      _execute_action: { suggested_key: { default: 'Alt+Shift+D', mac: 'Alt+Shift+D' }, description: 'Open the Dewee side panel' },
    },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  },
});
