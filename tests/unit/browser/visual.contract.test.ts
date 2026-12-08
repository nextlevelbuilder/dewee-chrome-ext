/**
 * The visual contract (capture geometry on `screenshot`, and `resolve_visual`) as this extension
 * implements it, against the fixture in `tests/contract-fixtures/connected-browser-visual-v1`.
 * The Gateway side is not merged yet (dewee#1364), so the fixture is written by hand from the
 * issue text (see its SOURCE.json), unlike the vendored relay contract 1 fixture next to it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CDP_METHODS } from '@/browser/adapters/cdp/cdp-client';
import {
  ACTION_CLASS,
  ACTIONS,
  EXTENSION_ACTIONS,
  actionParamsSchemas,
  actionResultSchemas,
  ERROR_CODES_V1,
  methodParamsSchemas,
  parseCommand,
  PRESS_KEYS,
  RELAY_CONTRACT,
  usesRelayV2,
  usesVisual,
  RELAY_V2_ACTIONS,
  VISUAL_ACTIONS,
  VISUAL_CONTRACT,
  VISUAL_MAX_MASKS,
  VISUAL_MAX_REFS,
  VISUAL_NAME_MAX,
  VISUAL_REFUSALS,
  type BrowserCommand,
} from '@/browser/protocol';
import { CAPTURE_TTL_MS, VISUAL_MIN_IOU, VISUAL_MIN_MARGIN } from '@/browser/visual/geometry';
import { payload } from './fixtures';

type Action = BrowserCommand['action'];
interface VisualContract {
  visual_contract: number;
  attach: { field: string; requires_capability: string; request: Record<string, unknown>; field_order: string[]; rejection: { code: string; message: string } };
  actions: Record<string, string>;
  result_fields: Record<string, string[]>;
  capture_fields: { required: string[]; optional: string[] };
  refusals: string[];
  resnapshot_refusals: string[];
  limits: Record<string, number>;
  examples: {
    commands: Array<{ action: Action; params: Record<string, unknown> }>;
    rejected_commands: Array<{ action: Action; params: Record<string, unknown> }>;
    results: Array<{ action: Action; result: Record<string, unknown> }>;
    rejected_results: Array<{ action: Action; result: Record<string, unknown> }>;
  };
}

const dir = join(__dirname, '../../contract-fixtures');
const contract = JSON.parse(readFileSync(join(dir, 'connected-browser-visual-v1/contract.json'), 'utf8')) as VisualContract;
const v1 = JSON.parse(readFileSync(join(dir, 'connected-browser-relay-v1/contract.json'), 'utf8')) as { error_codes: string[]; actions: Record<string, unknown>; press_keys: string[] };
// `recipe_run` belongs to the recipe contract, negotiated in its own field (recipes.contract.test.ts).
const RECIPE_ACTIONS: readonly string[] = Object.keys((JSON.parse(readFileSync(join(dir, 'browser-recipes-proposed/contract.json'), 'utf8')) as { actions: Record<string, unknown> }).actions);

const shapeOf = (schema: unknown): Record<string, { safeParse(value: unknown): { success: boolean } }> => (schema as { shape: Record<string, { safeParse(value: unknown): { success: boolean } }> }).shape;
const captureShape = () => shapeOf((shapeOf(actionResultSchemas.screenshot).capture as unknown as { unwrap(): unknown }).unwrap());
const firstCapture = () => (contract.examples.results[0]?.result.capture ?? {}) as Record<string, unknown>;

describe('Connected Browser visual contract 1', () => {
  it('is the version this extension offers, next to relay contract 2', () => {
    expect(VISUAL_CONTRACT).toBe(contract.visual_contract);
    expect(contract.attach.request.relay_contract).toBe(RELAY_CONTRACT);
  });

  it('adds one read-class action and nothing else: no error code, no key, no debugger command', () => {
    expect([...VISUAL_ACTIONS]).toEqual(Object.keys(contract.actions));
    // The contract 2 primitives are negotiated by relay_contract (relay-v2-primitives.contract.test.ts).
    expect(ACTIONS.filter((action) => !EXTENSION_ACTIONS.includes(action) && !VISUAL_ACTIONS.includes(action) && !RECIPE_ACTIONS.includes(action) && !RELAY_V2_ACTIONS.includes(action)).sort()).toEqual(Object.keys(v1.actions).sort());
    for (const [action, kind] of Object.entries(contract.actions)) expect(ACTION_CLASS[action as Action]).toBe(kind);
    expect([...ERROR_CODES_V1].sort()).toEqual([...v1.error_codes].sort());
    expect([...PRESS_KEYS]).toEqual(v1.press_keys);
    for (const method of CDP_METHODS) expect(method).not.toMatch(/^(Runtime|Network|Storage|Target|Fetch|Browser)\.|[Cc]ookie/);
  });

  it('offers the contract at attach in the last field, which a Gateway names when it does not know it', () => {
    const attach = methodParamsSchemas['browser.device.attach'];
    expect(attach.safeParse(contract.attach.request).success).toBe(true);
    expect(attach.safeParse({ ...contract.attach.request, visual_contract: 2 }).success).toBe(false);
    expect(attach.safeParse({ ...contract.attach.request, visual_contract: true }).success).toBe(false);
    const { visual_contract: _left, ...withoutField } = contract.attach.request;
    expect(attach.safeParse(withoutField).success).toBe(true);
    // Recipes, action checks and the relay extensions negotiate their own fields, which are no part of this contract; they sit before this one.
    const own = ['recipe_contract', 'qgp_contract', 'observation_contract', 'batch_contract'];
    const fields = Object.keys(shapeOf(attach));
    expect(fields.filter((field) => !own.includes(field))).toEqual(contract.attach.field_order);
    expect(fields.at(-1)).toBe(contract.attach.field);
    expect(contract.attach.field_order.at(-1)).toBe(contract.attach.field);
    expect(contract.attach.rejection.message).toBe(`params must be an object with only the documented fields: json: unknown field "${contract.attach.field}"`);
    expect(contract.attach.request.capabilities).toContain(contract.attach.requires_capability);
  });

  it('adds exactly `capture` to the screenshot result, with exactly the listed fields', () => {
    expect(Object.keys(shapeOf(actionResultSchemas.screenshot)).filter((key) => !['tab', 'url', 'mime', 'data_base64'].includes(key))).toEqual(contract.result_fields.screenshot);
    const fields = captureShape();
    expect(Object.keys(fields).sort()).toEqual([...contract.capture_fields.required, ...contract.capture_fields.optional].sort());
    for (const key of contract.capture_fields.optional) expect({ key, optional: fields[key]?.safeParse(undefined).success }).toEqual({ key, optional: true });
    for (const key of contract.capture_fields.required) expect({ key, optional: fields[key]?.safeParse(undefined).success }).toEqual({ key, optional: false });
  });

  it('carries positions only in a capture: nothing that could hold page text', () => {
    // Every string in a capture is an id, a hash, a time, an origin or a ref.
    const strings: string[] = [];
    const walk = (value: unknown, path: string): void => {
      if (typeof value === 'string') strings.push(path);
      else if (Array.isArray(value)) value.forEach((item) => walk(item, `${path}[]`));
      else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`);
    };
    walk(firstCapture(), 'capture');
    expect(strings.sort()).toEqual(['capture.captured_at', 'capture.digest', 'capture.grant_id', 'capture.id', 'capture.origin', 'capture.refs[].ref']);
  });

  it('uses the same refusals and limits', () => {
    expect([...VISUAL_REFUSALS]).toEqual(contract.refusals);
    expect({ min_iou: VISUAL_MIN_IOU, min_margin: VISUAL_MIN_MARGIN, capture_ttl_ms: CAPTURE_TTL_MS, max_masks: VISUAL_MAX_MASKS, max_refs: VISUAL_MAX_REFS, name_max_chars: VISUAL_NAME_MAX, role_max_chars: 64 }).toEqual(contract.limits);
    for (const example of contract.examples.results) {
      if (example.action !== 'resolve_visual' || example.result.resolved !== false) continue;
      expect({ refusal: example.result.refusal, resnapshot: example.result.resnapshot }).toEqual({ refusal: example.result.refusal, resnapshot: contract.resnapshot_refusals.includes(example.result.refusal as string) });
    }
    // Every refusal has an example.
    expect(contract.examples.results.flatMap((example) => (example.result.refusal ? [example.result.refusal] : [])).sort()).toEqual([...contract.refusals].sort());
  });

  it('enforces the limits in the result schemas', () => {
    const base = contract.examples.results[0]?.result ?? {};
    const withCapture = (capture: Record<string, unknown>) => actionResultSchemas.screenshot.safeParse({ ...base, capture: { ...firstCapture(), ...capture } }).success;
    const mask = { x: 0, y: 0, width: 1, height: 1 };
    const refBox = { ref: 'e1', box: { left: 0, top: 0, right: 1, bottom: 1 } };
    expect(withCapture({ masks: Array.from({ length: VISUAL_MAX_MASKS }, () => mask) })).toBe(true);
    expect(withCapture({ masks: Array.from({ length: VISUAL_MAX_MASKS + 1 }, () => mask) })).toBe(false);
    expect(withCapture({ refs: Array.from({ length: VISUAL_MAX_REFS }, () => refBox) })).toBe(true);
    expect(withCapture({ refs: Array.from({ length: VISUAL_MAX_REFS + 1 }, () => refBox) })).toBe(false);
    // Nothing unmeasured or malformed is reported.
    expect(withCapture({ pixel_ratio: { x: 0, y: 2 } })).toBe(false);
    expect(withCapture({ source: { width: 1600.5, height: 1200 } })).toBe(false);
    expect(withCapture({ digest: 'abc' })).toBe(false);
    expect(withCapture({ masks: [{ x: -1, y: 0, width: 1, height: 1 }] })).toBe(false);
    expect(withCapture({ refs: [{ ref: 'e1', box: { left: 0.5, top: 0, right: 0.2, bottom: 1 } }] })).toBe(false);
    expect(withCapture({ text: 'page text' })).toBe(false);

    const resolved = contract.examples.results.find((example) => example.result.resolved === true)?.result ?? {};
    expect(actionResultSchemas.resolve_visual.safeParse({ ...resolved, name: 'n'.repeat(VISUAL_NAME_MAX) }).success).toBe(true);
    expect(actionResultSchemas.resolve_visual.safeParse({ ...resolved, name: 'n'.repeat(VISUAL_NAME_MAX + 1) }).success).toBe(false);
    expect(actionResultSchemas.resolve_visual.safeParse({ ...resolved, role: 'r'.repeat(65) }).success).toBe(false);
  });

  it('accepts every example command, and knows each one needs the visual contract and not relay contract 2', () => {
    for (const example of contract.examples.commands) {
      const parsed = parseCommand(payload(example.action, example.params));
      expect({ example, ok: parsed.ok }).toEqual({ example, ok: true });
      if (parsed.ok) expect({ visual: usesVisual(parsed.command), v2: usesRelayV2(parsed.command) }).toEqual({ visual: true, v2: false });
    }
    // A screenshot is asked for as before: what it carries depends on the connection, not on the command.
    const shot = parseCommand(payload('screenshot', { tab: 't1' }));
    expect(shot.ok && usesVisual(shot.command)).toBe(false);
  });

  it('refuses commands outside the contract: malformed boxes, and coordinates anywhere', () => {
    for (const example of contract.examples.rejected_commands) {
      const raw = payload(example.action, example.params);
      expect({ example, parsed: parseCommand(raw) }).toEqual({ example, parsed: { ok: false, commandId: raw.command_id, code: 'invalid_params' } });
    }
    // JSON has no NaN or Infinity; a frame built another way is refused all the same.
    for (const edge of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(actionParamsSchemas.resolve_visual.safeParse({ tab: 't1', capture_id: '66666666-6666-4666-8666-666666666666', box: { left: 0, top: 0, right: edge, bottom: 1 } }).success).toBe(false);
    }
  });

  it('keeps a click to a ref: no action takes a point or a box as its target', () => {
    // A batch carries steps of these same actions, each checked against its own schema (relay-extensions.contract.test.ts).
    for (const action of ACTIONS.filter((name) => ACTION_CLASS[name] === 'interact' && !EXTENSION_ACTIONS.includes(name))) {
      expect({ action, keys: Object.keys(shapeOf(actionParamsSchemas[action])).filter((key) => ['x', 'y', 'box', 'point', 'coordinate', 'coordinates', 'capture_id'].includes(key)) }).toEqual({ action, keys: [] });
    }
    expect(Object.keys(shapeOf(actionParamsSchemas.resolve_visual)).sort()).toEqual(['box', 'capture_id', 'tab']);
  });

  it('reports results in the shape of the examples, and nothing beyond it', () => {
    for (const example of contract.examples.results) expect({ example, ok: actionResultSchemas[example.action].safeParse(example.result).success }).toEqual({ example, ok: true });
    for (const example of contract.examples.rejected_results) expect({ example, ok: actionResultSchemas[example.action].safeParse(example.result).success }).toEqual({ example, ok: false });
  });
});
