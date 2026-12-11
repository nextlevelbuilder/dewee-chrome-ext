/**
 * Relay Contract v2 as the Dewee Gateway froze it: the JSON Schema and examples vendored from
 * `internal/browserrelay/testdata` by `scripts/sync-dewee-contract.mjs --contract relay-v2`. Every
 * Gateway command must parse here, every result this extension can send must fit the Gateway's
 * result schema, and the words of errors must be the Gateway's.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  actionResultSchemas,
  ERROR_CODES_V1,
  ERROR_CODES_V2,
  HUMAN_STEP_REASONS,
  methodParamsSchemas,
  methodResultSchemas,
  OBSCURED_BY_ROLES,
  parseCommand,
  RELAY_CONTRACT,
  RELAY_V2_ACTIONS,
  usesRelayV2,
  wireErrorCode,
  type BrowserAction,
} from '@/browser/protocol';
import { schemaErrors, type SchemaObject } from './json-schema-check';

const dir = join(__dirname, '../../contract-fixtures/connected-browser-relay-v2');
const schema = JSON.parse(readFileSync(join(dir, 'schema.json'), 'utf8')) as SchemaObject;
const defs = schema.$defs as Record<string, SchemaObject>;
const examples = readdirSync(join(dir, 'examples'))
  .sort()
  .map((file) => [file, JSON.parse(readFileSync(join(dir, 'examples', file), 'utf8'))] as const);
const ofKind = (kind: string) => examples.filter(([, example]) => example.kind === kind);
const against = (name: string, value: unknown) => schemaErrors(schema, { $ref: `#/$defs/${name}` }, value);

/** Result fields this extension sends only under contracts negotiated on their own (not relay contract 2). */
const OWN_CONTRACT_FIELDS: Partial<Record<BrowserAction, string[]>> = { screenshot: ['capture'] };

describe('Relay Contract v2 (the Gateway golden schema)', () => {
  it('is the contract this extension offers', () => {
    expect(RELAY_CONTRACT).toBe(2);
  });

  it.each(examples)('the checker accepts the Gateway example %s', (_file, example) => {
    expect(schemaErrors(schema, schema, example)).toEqual([]);
  });

  it('offers the contract at attach and reads it back from the answer', () => {
    const [, attach] = ofKind('attach')[0]!;
    expect(methodParamsSchemas['browser.device.attach'].safeParse(attach.payload).success).toBe(true);
    const answer = methodResultSchemas['browser.device.attach'].safeParse(attach.response);
    expect(answer.success && answer.data.relay_contract).toBe(2);
  });

  it.each(ofKind('command'))('accepts the Gateway command %s', (_file, example) => {
    const parsed = parseCommand(example.payload);
    expect(parsed).toMatchObject({ ok: true });
    // A contract 2 action is refused on a socket that negotiated contract 1.
    if (parsed.ok && RELAY_V2_ACTIONS.includes(parsed.command.action)) expect(usesRelayV2(parsed.command)).toBe(true);
  });

  it('can send no result field the Gateway schema does not name', () => {
    for (const name of Object.keys(defs).filter((key) => key.startsWith('result.'))) {
      const action = name.slice('result.'.length) as BrowserAction;
      const ours = z.toJSONSchema(actionResultSchemas[action], { io: 'output', unrepresentable: 'any' }) as SchemaObject;
      const fields = new Set<string>();
      const walk = (node: SchemaObject | boolean) => {
        if (typeof node === 'boolean') return;
        Object.keys(node.properties ?? {}).forEach((key) => fields.add(key));
        for (const branch of [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]) walk(branch);
      };
      walk(ours);
      const allowed = new Set([...Object.keys(defs[name]?.properties ?? {}), ...(OWN_CONTRACT_FIELDS[action] ?? [])]);
      expect([...fields].filter((field) => !allowed.has(field)), action).toEqual([]);
    }
  });

  it('reports batch steps in the Gateway shape', () => {
    const result = {
      tab: 't1',
      completed_count: 1,
      stopped_reason: 'element_obscured',
      effect_unknown: false,
      steps: [
        { index: 0, action: 'scroll', ok: true, result: { tab: 't1' } },
        { index: 1, action: 'click', ok: false, error_code: 'element_obscured', error_details: { obscured_by_role: 'dialog' } },
      ],
    };
    expect(actionResultSchemas.batch.safeParse(result).success).toBe(true);
    expect(against('result.batch', result)).toEqual([]);
  });

  it.each(ofKind('error'))('reports the error %s with the Gateway words', (_file, example) => {
    expect(against('error.object', example.payload.error)).toEqual([]);
  });

  it('uses only error codes and detail words the Gateway knows', () => {
    expect(defs['error.code']?.enum).toEqual(expect.arrayContaining([...ERROR_CODES_V1, ...ERROR_CODES_V2]));
    for (const role of OBSCURED_BY_ROLES) expect(against('error.details', { obscured_by_role: role })).toEqual([]);
    for (const reason of HUMAN_STEP_REASONS) expect(against('error.details', { reason })).toEqual([]);
  });

  it('reports the newer codes to a contract 1 Gateway as the code they refine', () => {
    for (const code of ERROR_CODES_V2) {
      expect(wireErrorCode(code, 1)).toBe('element_not_interactable');
      expect(wireErrorCode(code, 2)).toBe(code);
    }
    for (const code of ERROR_CODES_V1) expect(wireErrorCode(code, 1)).toBe(code);
  });
});
