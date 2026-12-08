/**
 * Relay Contract v2 (nextlevelbuilder/dewee#3764) against what this extension accepts and reports
 * once a Gateway negotiated it. The fixture is written by hand from the issue until the Gateway
 * exports its own (see SOURCE.json next to it); a difference then means the two sides disagree.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ACTION_CLASS,
  ACTIONS,
  actionResultSchemas,
  ERROR_CODES_V1,
  ERROR_CODES_V2,
  HUMAN_STEP_REASONS,
  methodParamsSchemas,
  methodResultSchemas,
  NEXT_STEPS,
  OBSCURED_BY_ROLES,
  parseCommand,
  RELAY_CONTRACT,
  RELAY_V2_ACTIONS,
  usesRelayV2,
  wireErrorCode,
  type BrowserAction,
} from '@/browser/protocol';
import { payload } from './fixtures';

interface Sample {
  name: string;
  action: BrowserAction;
  class: string;
  params: Record<string, unknown>;
}
interface Fixture {
  relay_contract: number;
  attach: { request: Record<string, unknown>; response: Record<string, unknown>; legacy_rejection: { code: string; message: string } };
  error_codes_added: string[];
  error_details: { obscured_by_role: string[]; reason: string[]; next_step: string[] };
  actions_added: Record<string, { class: string }>;
  commands: Sample[];
  refused_commands: Sample[];
  results: Array<{ action: BrowserAction; result: Record<string, unknown> }>;
  errors: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
  refused_errors: Array<{ code: string; message: string; details?: Record<string, unknown> }>;
}

const fixture = JSON.parse(readFileSync(join(__dirname, '../../contract-fixtures/connected-browser-relay-v2/action-primitives.json'), 'utf8')) as Fixture;
const COMMAND_ID = '55555555-5555-4555-8555-555555555555';
const raw = (sample: Sample) => payload(sample.action, sample.params, { class: sample.class });
const ACTIONS_V1 = ACTIONS.filter((action) => !RELAY_V2_ACTIONS.includes(action));

describe('Relay Contract v2 (Dewee Gateway)', () => {
  it('announces the contract in attach and reads it back from the answer', () => {
    expect(fixture.relay_contract).toBe(RELAY_CONTRACT);
    expect(methodParamsSchemas['browser.device.attach'].safeParse(fixture.attach.request).success).toBe(true);
    const answer = methodResultSchemas['browser.device.attach'].safeParse(fixture.attach.response);
    expect(answer.success && answer.data.relay_contract).toBe(2);
    // An answer without the field is a Gateway that did not turn the contract on.
    const { relay_contract: _dropped, ...older } = fixture.attach.response;
    const legacy = methodResultSchemas['browser.device.attach'].safeParse(older);
    expect(legacy.success && legacy.data.relay_contract).toBeUndefined();
  });

  it('adds exactly the error codes and detail words of the contract', () => {
    expect([...ERROR_CODES_V2].sort()).toEqual([...fixture.error_codes_added].sort());
    expect([...OBSCURED_BY_ROLES]).toEqual(fixture.error_details.obscured_by_role);
    expect([...HUMAN_STEP_REASONS]).toEqual(fixture.error_details.reason);
    expect([...NEXT_STEPS]).toEqual(fixture.error_details.next_step);
    for (const code of ERROR_CODES_V2) expect(ERROR_CODES_V1).not.toContain(code);
  });

  it('adds exactly the actions of the contract, with the same class', () => {
    expect([...RELAY_V2_ACTIONS].sort()).toEqual(Object.keys(fixture.actions_added).sort());
    for (const action of RELAY_V2_ACTIONS) expect({ action, class: ACTION_CLASS[action] }).toEqual({ action, class: fixture.actions_added[action]?.class });
  });

  it.each(fixture.commands.map((sample) => [sample.name, sample] as const))('accepts %s, and marks it as contract 2 so a contract 1 socket refuses it', (_name, sample) => {
    const accepted = parseCommand(raw(sample));
    expect(accepted).toMatchObject({ ok: true, command: { action: sample.action, params: sample.params } });
    // The executor answers `unsupported_capability` for it when the Gateway did not agree to contract 2.
    expect(accepted.ok && usesRelayV2(accepted.command)).toBe(true);
  });

  it.each(fixture.refused_commands.map((sample) => [sample.name, sample] as const))('refuses %s', (_name, sample) => {
    expect(parseCommand(raw(sample))).toMatchObject({ ok: false, code: 'invalid_params' });
  });

  it('still accepts every contract 1 command shape under contract 2', () => {
    const v1: Array<[BrowserAction, Record<string, unknown>]> = [
      ['scroll', { tab: 't1', direction: 'down', amount: 'page' }],
      ['press', { tab: 't1', key: 'Tab' }],
      ['wait', { tab: 't1', ms: 500 }],
      ['wait', { tab: 't1', text: 'Order placed' }],
      ['click', { tab: 't1', ref: 'e1', generation: 1 }],
    ];
    for (const [action, params] of v1) {
      expect(ACTIONS_V1).toContain(action);
      const parsed = parseCommand(payload(action, params));
      expect(parsed.ok).toBe(true);
      expect(parsed.ok && usesRelayV2(parsed.command)).toBe(false);
    }
  });

  it.each(fixture.results.map((sample, index) => [`${sample.action} #${index}`, sample] as const))('reports a %s result the contract accepts', (_name, sample) => {
    expect(actionResultSchemas[sample.action].safeParse(sample.result).success).toBe(true);
  });

  it('refuses a result with a field outside the contract', () => {
    expect(actionResultSchemas.extract.safeParse({ tab: 't1', url: 'https://shop.example.test/', title: '', generation: 1, kind: 'text', text: 'x', truncated: false, html: '<b>x</b>' }).success).toBe(false);
    expect(actionResultSchemas.hover.safeParse({ tab: 't1', text: 'tooltip' }).success).toBe(false);
  });

  it.each(fixture.errors.map((sample) => [sample.code, sample] as const))('reports %s with enumerated details', (_code, sample) => {
    expect(methodParamsSchemas['browser.command.result'].safeParse({ command_id: COMMAND_ID, ok: false, error: sample }).success).toBe(true);
  });

  it('never carries page text in error details', () => {
    for (const sample of fixture.refused_errors) {
      expect(methodParamsSchemas['browser.command.result'].safeParse({ command_id: COMMAND_ID, ok: false, error: sample }).success).toBe(false);
    }
  });

  it('reports the newer codes to a contract 1 Gateway as the code they refine', () => {
    for (const code of ERROR_CODES_V2) {
      expect(wireErrorCode(code, 1)).toBe('element_not_interactable');
      expect(wireErrorCode(code, 2)).toBe(code);
    }
    for (const code of ERROR_CODES_V1) expect(wireErrorCode(code, 1)).toBe(code);
  });
});
