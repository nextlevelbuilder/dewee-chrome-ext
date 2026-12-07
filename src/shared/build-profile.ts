/**
 * Build profiles. One codebase ships as two builds:
 *
 * - `standard` (default): connected browser drives tabs with `chrome.tabs` and the bundled page
 *   script only. No `debugger` permission.
 * - `advanced` (`DEWEE_PROFILE=advanced`): adds the `debugger` permission to the manifest so the
 *   person can opt in, per browser session, to the Chrome DevTools Protocol adapter (accessibility
 *   tree, trusted input, screenshots). The permission is install-time, never optional.
 *
 * `wxt.config.ts` reads the profile and bakes `__DEWEE_ADVANCED__` into the bundle, so the
 * debugger code is dropped from Standard builds. `vitest.config.ts` does the same for the unit
 * tests, which run once per profile (`pnpm test`, `pnpm test:advanced`).
 */

export type BuildProfile = 'standard' | 'advanced';

/**
 * Manifest permissions every build needs.
 * - `activeTab`: the tab in front when the person opens Dewee can be read to offer "Let the agent use this tab" (no install warning).
 * - `contextMenus`: the "Ask Dewee" entry in the right-click menu, present only while that feature is on (no install warning).
 * - `declarativeNetRequest`: session rules that keep an agent's tab from loading a document outside
 *   its grant, before the request leaves Chrome (src/browser/navigation-fence.ts). Chrome shows
 *   "Block content on any page" for it at install; the rules only ever name tabs an agent controls.
 *   The host-access variant cannot block a site the extension has no access to, which is exactly
 *   the site to block, and the permission cannot be optional (docs/adr/adr-004-block-off-grant-navigation.md).
 */
export const BASE_PERMISSIONS = ['sidePanel', 'storage', 'identity', 'alarms', 'scripting', 'activeTab', 'tabGroups', 'contextMenus', 'declarativeNetRequest'] as const;

/** Unset or empty means Standard; anything else unknown fails the build instead of silently picking one. */
export function profileFromEnv(value: string | undefined): BuildProfile {
  const profile = (value ?? '').trim().toLowerCase();
  if (profile === '' || profile === 'standard') return 'standard';
  if (profile === 'advanced') return 'advanced';
  throw new Error(`Unknown DEWEE_PROFILE "${value}": use "standard" or "advanced"`);
}

export function permissionsFor(profile: BuildProfile): string[] {
  return profile === 'advanced' ? [...BASE_PERMISSIONS, 'debugger'] : [...BASE_PERMISSIONS];
}

/** The file a developer creates to run the unpacked Advanced build next to Standard. Never committed. */
export const ADVANCED_DEV_KEY_FILE = 'extension-advanced-dev-key.json';

/** `DEWEE_ADVANCED_DEV_KEY=1` turns the separate development key on; unset, empty or `0` leaves it off. */
export function devKeyFromEnv(value: string | undefined): boolean {
  const flag = (value ?? '').trim();
  if (flag === '' || flag === '0') return false;
  if (flag === '1') return true;
  throw new Error(`Unknown DEWEE_ADVANCED_DEV_KEY "${value}": use "1" or leave it unset`);
}

/** A manifest `key` is a base64 DER public key (an RSA-2048 one is 392 characters). */
const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9+/]{200,}={0,2}$/;

export interface ManifestKeyOptions {
  profile: BuildProfile;
  /** Chrome Web Store build: the store assigns the ID, so the manifest carries no key. */
  store: boolean;
  /** The key every sideload build ships with. */
  pinnedKey: string;
  /** The developer asked for their own key (`DEWEE_ADVANCED_DEV_KEY=1`). */
  devKeyRequested: boolean;
  /** The `key` of `ADVANCED_DEV_KEY_FILE`, when that file exists. */
  devKey: string | undefined;
}

/**
 * The manifest `key` of a build. Every sideload build keeps the pinned key, so its extension ID
 * (and the OAuth redirect URI and Gateway origin that follow from it) is the released one.
 *
 * The one exception is opt-in and for development only: an unpacked Advanced build may take a
 * developer's own public key, which gives it another ID so it can be loaded next to Standard.
 * That build is never a release: zipping it is refused (see `wxt.config.ts`), and asking for the
 * key in any other build fails instead of being ignored.
 */
export function manifestKeyFor(options: ManifestKeyOptions): string | undefined {
  if (!options.devKeyRequested) return options.store ? undefined : options.pinnedKey;
  if (options.profile !== 'advanced' || options.store) throw new Error('DEWEE_ADVANCED_DEV_KEY is for the unpacked Advanced build only (DEWEE_PROFILE=advanced, no store build)');
  if (options.devKey === undefined) throw new Error(`DEWEE_ADVANCED_DEV_KEY=1 needs ${ADVANCED_DEV_KEY_FILE} with your own public key (see docs/development.md)`);
  if (!PUBLIC_KEY_PATTERN.test(options.devKey)) throw new Error(`${ADVANCED_DEV_KEY_FILE} must hold a base64 public key in "key"`);
  if (options.devKey === options.pinnedKey) throw new Error(`${ADVANCED_DEV_KEY_FILE} holds the pinned key; a development key must be your own`);
  return options.devKey;
}

export type DeviceCapabilities = ['standard'] | ['standard', 'advanced'];

/**
 * What this browser tells the Gateway it can do. `advanced` is announced only by an Advanced build
 * while the person has the debugger turned on, so the Gateway refuses screenshots up front otherwise.
 */
export function deviceCapabilities(advancedBuild: boolean, debuggerOn: boolean): DeviceCapabilities {
  return advancedBuild && debuggerOn ? ['standard', 'advanced'] : ['standard'];
}

/** True in an Advanced build. Where the constant is not defined at all, that counts as Standard. */
export const ADVANCED_BUILD: boolean = typeof __DEWEE_ADVANCED__ !== 'undefined' && __DEWEE_ADVANCED__ === true;
