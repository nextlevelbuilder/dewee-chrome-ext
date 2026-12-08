/**
 * Relay contract 2 (snapshot modes, inline snapshots, the WebMCP hint) as this extension
 * implements it, against the fixture in `tests/contract-fixtures/connected-browser-relay-v2`.
 * The Gateway side is not merged yet (dewee#3764), so the fixture is written by hand from the
 * issue text (see its SOURCE.json), unlike the vendored contract 1 fixture next to it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HINT_MAX } from '@/browser/outline/hints';
import { DELTA_MAX_SHARE } from '@/browser/outline/render';
import {
  ACTIONS,
  EXTENSION_ACTIONS,
  actionParamsSchemas,
  actionResultSchemas,
  ERROR_CODES_V1,
  methodParamsSchemas,
  methodResultSchemas,
  parseCommand,
  PRESS_KEYS,
  RELAY_CONTRACT,
  RETURN_SNAPSHOT_MODES,
  SNAPSHOT_DEFAULT_CHARS,
  SNAPSHOT_MAX_CHARS,
  SNAPSHOT_MODES,
  usesRelayV2,
  RELAY_V2_ACTIONS,
  VISUAL_ACTIONS,
  type BrowserCommand,
} from '@/browser/protocol';
import { payload } from './fixtures';

type Action = BrowserCommand['action'];
interface Example<K extends string> {
  action: Action;
  params: Record<string, unknown>;
  result: Record<string, unknown>;
  key?: K;
}
interface ContractV2 {
  relay_contract: number;
  attach: { field: string; request: Record<string, unknown>; field_order: string[]; v1_rejection: { code: string; message: string }; result_echo: Record<string, unknown> };
  snapshot_modes: string[];
  return_snapshot_modes: string[];
  inline_snapshot_modes: string[];
  params: Record<string, string[]>;
  result_fields: Record<string, string[]>;
  limits: Record<string, number>;
  examples: {
    commands: Array<Pick<Example<never>, 'action' | 'params'>>;
    rejected_commands: Array<Pick<Example<never>, 'action' | 'params'>>;
    results: Array<Pick<Example<never>, 'action' | 'result'>>;
    rejected_results: Array<Pick<Example<never>, 'action' | 'result'>>;
  };
}

const dir = join(__dirname, '../../contract-fixtures');
const contract = JSON.parse(readFileSync(join(dir, 'connected-browser-relay-v2/contract.json'), 'utf8')) as ContractV2;
const RECIPE_ACTIONS: readonly string[] = Object.keys((JSON.parse(readFileSync(join(dir, 'browser-recipes-proposed/contract.json'), 'utf8')) as { actions: Record<string, unknown> }).actions);
const v1 = JSON.parse(readFileSync(join(dir, 'connected-browser-relay-v1/contract.json'), 'utf8')) as { error_codes: string[]; actions: Record<string, unknown>; press_keys: string[] };

/** The keys a strict Zod object accepts; for a union, the keys of every member. */
const keysOf = (schema: unknown): string[] => {
  const { shape, options } = schema as { shape?: Record<string, unknown>; options?: unknown[] };
  if (shape) return Object.keys(shape);
  if (!options) throw new Error('not an object schema');
  return [...new Set(options.flatMap(keysOf))];
};
const V2_PARAMS = ['mode', 'scope', 'viewport_only', 'return_snapshot'];
const V2_RESULTS = ['mode', 'delta_fallback', 'generation', 'snapshot_text', 'snapshot_mode', 'webmcp_available'];
/**
 * The actions of the relay contract itself; `resolve_visual` belongs to the visual contract (see visual.contract.test.ts),
 * `observe` and `batch` to the relay extensions (relay-extensions.contract.test.ts).
 */
const RELAY_ACTIONS = ACTIONS.filter((action) => !VISUAL_ACTIONS.includes(action) && !EXTENSION_ACTIONS.includes(action));
/** Results that carried a generation in contract 1 already. */
const V1_GENERATION: Action[] = ['snapshot', 'webmcp_discover'];

describe('Connected Browser Relay contract 2', () => {
  it('is the version this extension offers', () => {
    expect(RELAY_CONTRACT).toBe(contract.relay_contract);
    expect([...SNAPSHOT_MODES]).toEqual(contract.snapshot_modes);
    expect([...RETURN_SNAPSHOT_MODES]).toEqual(contract.return_snapshot_modes);
  });

  it('leaves contract 1 as it was: its actions, error codes and keys', () => {
    // `recipe_run` belongs to the recipe contract, negotiated in its own field (recipes.contract.test.ts).
    // The actions and error codes contract 2 adds are listed in action-primitives.json (relay-v2-primitives.contract.test.ts).
    expect(RELAY_ACTIONS.filter((action) => !RECIPE_ACTIONS.includes(action) && !RELAY_V2_ACTIONS.includes(action)).sort()).toEqual(Object.keys(v1.actions).sort());
    expect([...ERROR_CODES_V1].sort()).toEqual([...v1.error_codes].sort());
    expect([...PRESS_KEYS]).toEqual(v1.press_keys);
  });

  it('offers the contract at attach in a field a contract 1 Gateway names when it refuses it', () => {
    const attach = methodParamsSchemas['browser.device.attach'];
    expect(attach.safeParse(contract.attach.request).success).toBe(true);
    expect(attach.safeParse({ ...contract.attach.request, relay_contract: 3 }).success).toBe(false);
    const { relay_contract: _left, ...withoutField } = contract.attach.request;
    expect(attach.safeParse(withoutField).success).toBe(true);
    expect(contract.attach.field_order.at(-1)).toBe(contract.attach.field);
    expect(contract.attach.v1_rejection.message).toContain(`"${contract.attach.field}"`);
    expect(methodResultSchemas['browser.device.attach'].safeParse(contract.attach.result_echo).success).toBe(true);
    const { relay_contract: _echo, ...plain } = contract.attach.result_echo;
    expect(methodResultSchemas['browser.device.attach'].safeParse(plain).success).toBe(true);
  });

  it('adds exactly the listed parameters, to exactly the listed actions', () => {
    for (const action of ACTIONS.filter((name) => !RECIPE_ACTIONS.includes(name) && !EXTENSION_ACTIONS.includes(name))) {
      const added = keysOf(actionParamsSchemas[action]).filter((key) => V2_PARAMS.includes(key));
      expect({ action, added: added.sort() }).toEqual({ action, added: [...(contract.params[action] ?? [])].sort() });
    }
  });

  it('adds exactly the listed result fields', () => {
    const v1Press = ['tab'];
    for (const action of RELAY_ACTIONS) {
      const keys = keysOf(actionResultSchemas[action]);
      const added = action === 'press' ? keys.filter((key) => !v1Press.includes(key)) : keys.filter((key) => V2_RESULTS.includes(key) && !(key === 'generation' && V1_GENERATION.includes(action)));
      expect({ action, added: added.sort() }).toEqual({ action, added: [...(contract.result_fields[action] ?? [])].sort() });
    }
  });

  it('enforces the same limits', () => {
    expect({ snapshot_text_max_chars: SNAPSHOT_MAX_CHARS, inline_snapshot_chars: SNAPSHOT_DEFAULT_CHARS, hint_max_chars: HINT_MAX, delta_max_share: DELTA_MAX_SHARE }).toEqual(contract.limits);
    const result = { tab: 't1', url: 'https://shop.example.test/', title: '', generation: 1, snapshot_mode: 'interactive' };
    expect(actionResultSchemas.click.safeParse({ ...result, snapshot_text: 'x'.repeat(SNAPSHOT_MAX_CHARS) }).success).toBe(true);
    expect(actionResultSchemas.click.safeParse({ ...result, snapshot_text: 'x'.repeat(SNAPSHOT_MAX_CHARS + 1) }).success).toBe(false);
  });

  it('accepts every example command, and knows each one needs contract 2', () => {
    for (const example of contract.examples.commands) {
      const parsed = parseCommand(payload(example.action, example.params));
      expect({ example, ok: parsed.ok }).toEqual({ example, ok: true });
      if (parsed.ok) expect(usesRelayV2(parsed.command)).toBe(true);
    }
    const plain = parseCommand(payload('snapshot', { tab: 't1', max_chars: 4000 }));
    expect(plain.ok && usesRelayV2(plain.command)).toBe(false);
  });

  it('refuses commands outside the contract', () => {
    for (const example of contract.examples.rejected_commands) {
      const raw = payload(example.action, example.params);
      expect({ example, parsed: parseCommand(raw) }).toEqual({ example, parsed: { ok: false, commandId: raw.command_id, code: 'invalid_params' } });
    }
  });

  it('reports results in the shape of the examples, and nothing beyond it', () => {
    for (const example of contract.examples.results) expect({ example, ok: actionResultSchemas[example.action].safeParse(example.result).success }).toEqual({ example, ok: true });
    for (const example of contract.examples.rejected_results) expect({ example, ok: actionResultSchemas[example.action].safeParse(example.result).success }).toEqual({ example, ok: false });
    expect(contract.inline_snapshot_modes).toEqual(['delta', 'interactive']);
  });
});
