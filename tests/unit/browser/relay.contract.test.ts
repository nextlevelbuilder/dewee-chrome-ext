/**
 * The Connected Browser Relay contract as the Dewee Gateway declares it (vendored by
 * `scripts/sync-dewee-contract.mjs --contract relay`) against what this extension accepts and
 * reports under relay contract 1 (what it speaks to a Gateway that did not negotiate contract 2;
 * see relay-v2-primitives.contract.test.ts for that one). A difference means one side changed the contract
 * without the other.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_SCREENSHOT_BYTES } from '@/browser/adapters/page-driver';
import {
  ACTION_CLASS,
  ACTIONS,
  EXTENSION_ACTIONS,
  CAPABILITIES,
  ERROR_CODES_V1,
  GRANT_MAX_AGENTS,
  GRANT_MAX_ORIGINS,
  GRANT_TTL,
  PRESS_KEYS,
  SHARED_TAB_TTL_MAX,
  SNAPSHOT_DEFAULT_CHARS,
  SNAPSHOT_MAX_CHARS,
  TYPE_MAX_CHARS,
  RELAY_V2_ACTIONS,
  WAIT_MAX_MS,
  VISUAL_ACTIONS,
} from '@/browser/protocol';
import { deviceCapabilities } from '@/shared/build-profile';

interface RelayContract {
  error_codes: string[];
  management_codes: string[];
  actions: Record<string, { class: string; capability: string; advanced: boolean; needs_tab: boolean; has_url: boolean }>;
  press_keys: string[];
  grant_capabilities: string[];
  device_capabilities: string[];
  limits: Record<string, number>;
}

const contract = JSON.parse(readFileSync(join(__dirname, '../../contract-fixtures/connected-browser-relay-v1/contract.json'), 'utf8')) as RelayContract;
const recipes = JSON.parse(readFileSync(join(__dirname, '../../contract-fixtures/browser-recipes-proposed/contract.json'), 'utf8')) as { actions: Record<string, unknown> };
const sorted = (values: readonly string[]): string[] => [...values].sort();

describe('Connected Browser Relay contract (Dewee Gateway)', () => {
  it('reports exactly the error codes the Gateway accepts from a device', () => {
    expect(sorted(ERROR_CODES_V1)).toEqual(sorted(contract.error_codes));
    // Management codes never appear in a command result.
    for (const code of contract.management_codes) expect(ERROR_CODES_V1).not.toContain(code);
  });

  it('knows exactly the Gateway actions, with the same class', () => {
    // `resolve_visual` exists only under the visual contract (see visual.contract.test.ts): a contract 1 Gateway never sends it.
    // `recipe_run` belongs to the recipe contract, negotiated in its own field (recipes.contract.test.ts).
    // The contract 2 primitives are in their own fixture (relay-v2-primitives.contract.test.ts).
    // Observations and batches are relay extensions negotiated in their own fields (relay-extensions.contract.test.ts).
    const actions = ACTIONS.filter((action) => !EXTENSION_ACTIONS.includes(action) && !VISUAL_ACTIONS.includes(action) && !(action in recipes.actions) && !(RELAY_V2_ACTIONS as readonly string[]).includes(action));
    expect(sorted(actions)).toEqual(sorted(Object.keys(contract.actions)));
    for (const action of actions) expect({ action, class: ACTION_CLASS[action] }).toEqual({ action, class: contract.actions[action]?.class });
  });

  it('agrees on which capability an action needs: read actions read, interact actions control', () => {
    for (const [action, spec] of Object.entries(contract.actions)) {
      expect({ action, capability: spec.capability }).toEqual({ action, capability: spec.class === 'read' ? 'browser.read' : 'browser.control' });
    }
    expect(sorted(CAPABILITIES)).toEqual(sorted(contract.grant_capabilities));
  });

  it('needs the debugger for the screenshot only', () => {
    expect(Object.keys(contract.actions).filter((action) => contract.actions[action]?.advanced)).toEqual(['screenshot']);
    expect(sorted(deviceCapabilities(true, true))).toEqual(sorted(contract.device_capabilities));
  });

  it('accepts the same press keys', () => {
    expect([...PRESS_KEYS]).toEqual(contract.press_keys);
  });

  it('enforces the same limits', () => {
    expect({
      grant_max_origins: GRANT_MAX_ORIGINS,
      grant_max_agents: GRANT_MAX_AGENTS,
      grant_ttl_min_seconds: GRANT_TTL.min,
      grant_ttl_max_seconds: GRANT_TTL.max,
      grant_ttl_default_seconds: GRANT_TTL.default,
      shared_tab_ttl_max_seconds: SHARED_TAB_TTL_MAX,
      snapshot_default_chars: SNAPSHOT_DEFAULT_CHARS,
      snapshot_max_chars: SNAPSHOT_MAX_CHARS,
      wait_max_ms: WAIT_MAX_MS,
      type_max_chars: TYPE_MAX_CHARS,
      screenshot_max_bytes: MAX_SCREENSHOT_BYTES,
    }).toEqual(contract.limits);
  });
});
