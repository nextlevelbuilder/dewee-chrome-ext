/**
 * The relay extensions (structured observation, micro-batch) against their golden fixture. The
 * fixture is this extension's proposal (see its PROPOSAL.json): the Gateway does not declare these
 * shapes yet, so a change here is a change of the proposal and of docs/structured-observation-and-batching.md.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stepCommand } from '@/browser/batch';
import { CommandRunner, type RunnerDeps } from '@/browser/command-runner';
import { OBSERVE_DEFAULT_ELEMENTS, OBSERVE_GROUP_MAX, OBSERVE_MAX_ELEMENTS, OBSERVE_MAX_FRAME_DEPTH, OBSERVE_MAX_FRAMES, OBSERVE_NAME_MAX, OBSERVE_VALUE_MAX } from '@/browser/limits';
import { stateHash } from '@/browser/observation-result';
import {
  ACTION_CLASS,
  ACTIONS,
  actionResultSchemas,
  BATCH_ACTIONS,
  BATCH_CONTRACT,
  BATCH_MAX_PAGE_READS,
  BATCH_MAX_PARAMS_BYTES,
  BATCH_MAX_RESULT_BYTES,
  BATCH_MAX_STEPS,
  commandClass,
  ERROR_CODES,
  EXTENSION_ACTIONS,
  methodParamsSchemas,
  OBSERVATION_CONTRACT,
  parseCommand,
  stepResultSchema,
  type ActionResult,
  type BatchAction,
  type BrowserCommand,
} from '@/browser/protocol';
import { RUN_ENDED } from '@/browser/recipes/recipe-runner';
import { deviceCapabilities } from '@/shared/build-profile';
import { DEVICE_ID, NOW, payload } from './fixtures';

interface Proposal {
  status: string;
  attach: { extension_fields: Record<string, number>; refusals: Record<string, string> };
  limits: Record<string, number>;
  batch_actions: Record<string, string>;
  commands: Record<'observe' | 'batch' | 'batch_read_only', Record<string, unknown>>;
  results: Record<string, Record<string, unknown>>;
  invalid_commands: Record<string, Record<string, unknown>>;
  run_ended: { codes: string[] };
}

const dir = join(__dirname, '../../contract-fixtures/relay-extensions-proposed');
const contract = JSON.parse(readFileSync(join(dir, 'contract.json'), 'utf8')) as Proposal;
type BatchCommand = Extract<BrowserCommand, { action: 'batch' }>;

function parsed(name: keyof Proposal['commands']): BrowserCommand {
  const result = parseCommand(contract.commands[name]);
  if (!result.ok) throw new Error(`golden ${name} did not parse`);
  return result.command;
}

describe('relay extensions: proposed contract', () => {
  it('is marked as a proposal, not as vendored from the Gateway', () => {
    const proposal = JSON.parse(readFileSync(join(dir, 'PROPOSAL.json'), 'utf8')) as { status: string; tracks: string[] };
    expect(proposal.status).toBe('proposed');
    expect(contract.status).toBe('proposed');
    expect(proposal.tracks).toContain('nextlevelbuilder/dewee#3764');
  });

  it('announces each extension with its own attach field, which the attach schema accepts', () => {
    expect(contract.attach.extension_fields).toEqual({ observation_contract: OBSERVATION_CONTRACT, batch_contract: BATCH_CONTRACT });
    const attach = methodParamsSchemas['browser.device.attach'];
    const base = { device_id: DEVICE_ID, capabilities: deviceCapabilities(false, false) };
    expect(attach.safeParse({ ...base, ...contract.attach.extension_fields }).success).toBe(true);
    expect(attach.safeParse({ ...base, observation_contract: 1 }).success).toBe(false);
    expect(attach.safeParse({ ...base, batch_contract: 2 }).success).toBe(false);
    for (const [field, message] of Object.entries(contract.attach.refusals)) expect(message).toBe(`params must be an object with only the documented fields: json: unknown field "${field}"`);
  });

  it('pins the limits', () => {
    expect(contract.limits).toEqual({
      observe_default_elements: OBSERVE_DEFAULT_ELEMENTS,
      observe_max_elements: OBSERVE_MAX_ELEMENTS,
      observe_name_max: OBSERVE_NAME_MAX,
      observe_value_max: OBSERVE_VALUE_MAX,
      observe_group_max: OBSERVE_GROUP_MAX,
      observe_max_frames: OBSERVE_MAX_FRAMES,
      observe_max_frame_depth: OBSERVE_MAX_FRAME_DEPTH,
      batch_max_steps: BATCH_MAX_STEPS,
      batch_max_page_reads: BATCH_MAX_PAGE_READS,
      batch_max_params_bytes: BATCH_MAX_PARAMS_BYTES,
      batch_max_result_bytes: BATCH_MAX_RESULT_BYTES,
    });
  });

  it('allows exactly the listed actions in a batch, each with the class it has alone', () => {
    expect([...BATCH_ACTIONS].sort()).toEqual(Object.keys(contract.batch_actions).sort());
    for (const action of BATCH_ACTIONS) expect({ action, class: ACTION_CLASS[action] }).toEqual({ action, class: contract.batch_actions[action] });
    for (const never of ['open', 'navigate', 'history', 'close', 'tabs', 'screenshot', 'resolve_visual', 'webmcp_discover', 'webmcp_invoke', 'recipe_run', 'observe', 'batch']) expect(BATCH_ACTIONS as readonly string[]).not.toContain(never);
  });

  it('allows the same steps as the Gateway: the canonical set both executors can run', () => {
    // The Gateway's batchAllowedActions (internal/browserrelay/policy.go in nextlevelbuilder/dewee).
    const gateway = ['click', 'extract', 'hover', 'press', 'scroll', 'select', 'snapshot', 'type', 'wait'];
    expect([...BATCH_ACTIONS].sort()).toEqual(gateway);
  });

  it('adds exactly two actions, kept apart from the relay, visual and recipe contracts', () => {
    expect([...EXTENSION_ACTIONS]).toEqual(['observe', 'batch']);
    for (const action of EXTENSION_ACTIONS) expect(ACTIONS as readonly string[]).toContain(action);
    expect(ACTION_CLASS.observe).toBe('read');
  });

  it('ends a batch command, not a step, on the codes that end any run', () => {
    expect([...contract.run_ended.codes].sort()).toEqual([...RUN_ENDED].sort());
  });
});

describe('extension commands', () => {
  it('parses the golden commands, with the class their steps call for', () => {
    expect(parsed('observe')).toMatchObject({ action: 'observe', class: 'read', params: { tab: 't1', max_elements: 50 } });
    const batch = parsed('batch') as BatchCommand;
    expect(batch).toMatchObject({ action: 'batch', class: 'interact' });
    expect(batch.params.steps.map((step) => step.action)).toEqual(['type', 'wait', 'snapshot']);
    expect(parsed('batch_read_only')).toMatchObject({ action: 'batch', class: 'read' });
  });

  it.each(Object.entries(contract.invalid_commands))('refuses %s', (_name, raw) => {
    expect(parseCommand(raw)).toEqual({ ok: false, commandId: raw.command_id, code: 'invalid_params' });
  });

  it('refuses steps past the size limit', () => {
    const text = 'x'.repeat(9_000);
    const steps = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, action: 'type', params: { tab: 't1', ref: 'e1', generation: 1, text } }));
    expect(JSON.stringify(steps).length).toBeGreaterThan(BATCH_MAX_PARAMS_BYTES);
    expect(parseCommand({ ...contract.commands.batch, params: { tab: 't1', steps } })).toMatchObject({ ok: false, code: 'invalid_params' });
  });

  it('refuses a step that asks for an inline snapshot: a batch reads the page only in its own steps', () => {
    const steps = [{ id: 'a', action: 'click', params: { tab: 't1', ref: 'e1', generation: 1, return_snapshot: 'interactive' } }];
    expect(parseCommand({ ...contract.commands.batch, params: { tab: 't1', steps } })).toMatchObject({ ok: false, code: 'invalid_params' });
  });

  it('needs control as soon as one step sends input, and only then', () => {
    expect(commandClass(parsed('batch'))).toBe('interact');
    expect(commandClass(parsed('batch_read_only'))).toBe('read');
  });

  it('turns each step into the command it would be alone: same ids, grant, agent and deadline, its own class', () => {
    const batch = parsed('batch') as BatchCommand;
    for (const step of batch.params.steps) {
      expect(stepCommand(batch, step)).toMatchObject({ command_id: batch.command_id, device_id: batch.device_id, grant_id: batch.grant_id, agent_id: batch.agent_id, deadline: batch.deadline, action: step.action, params: step.params, class: ACTION_CLASS[step.action] });
    }
  });

  it('carries the shared tab of its grant into every step', () => {
    const shared = parseCommand({ ...contract.commands.batch_read_only, grant_tab: 't1', grant_origin: 'https://shop.example.test' });
    if (!shared.ok || shared.command.action !== 'batch') throw new Error('not a batch');
    for (const step of shared.command.params.steps) expect(stepCommand(shared.command, step)).toMatchObject({ grant_tab: 't1', grant_origin: 'https://shop.example.test' });
  });
});

describe('extension results', () => {
  it('accepts the golden observation, whose hash is the one this extension computes', async () => {
    const observation = actionResultSchemas.observe.parse(contract.results.observe) as ActionResult['observe'];
    expect(observation.state_hash).toBe(await stateHash(observation.engine, observation));
  });

  it.each(['batch_completed', 'batch_stopped', 'batch_effect_unknown'])('accepts the golden %s result, receipt by receipt', (name) => {
    const result = actionResultSchemas.batch.parse(contract.results[name]);
    for (const step of result.steps) {
      if (step.ok) expect(stepResultSchema(step.action as BatchAction).safeParse(step.result).success, String(step.index)).toBe(true);
      else expect(ERROR_CODES as readonly string[]).toContain(step.error_code);
    }
  });

  const completed = () => structuredClone(contract.results.batch_completed) as { steps: Array<Record<string, unknown>>; completed_count: number; stopped_reason?: string; effect_unknown: boolean };
  const stopped = () => structuredClone(contract.results.batch_stopped) as ReturnType<typeof completed>;

  it.each([
    ['a count that disagrees with the receipts', () => ({ ...completed(), completed_count: 2 })],
    ['a failure that is not the last receipt', () => ({ ...stopped(), steps: [...stopped().steps].reverse() })],
    ['a failure without its reason', () => ({ ...stopped(), stopped_reason: undefined })],
    ['a reason that is not the failed step’s code', () => ({ ...stopped(), stopped_reason: 'timeout' })],
    ['an unknown effect after every step succeeded', () => ({ ...completed(), effect_unknown: true })],
    ['two failed receipts', () => ({ ...stopped(), steps: [stopped().steps[1], stopped().steps[1]], completed_count: 0 })],
    ['an unknown field', () => ({ ...completed(), html: '<p>' })],
    ['an error code outside the contract', () => ({ ...stopped(), stopped_reason: 'whatever', steps: [stopped().steps[0], { ...stopped().steps[1], error: { code: 'whatever', message: 'x' } }] })],
  ])('refuses %s', (_what, build) => {
    expect(actionResultSchemas.batch.safeParse(build()).success).toBe(false);
  });

  it('refuses an observation with markup, an unknown field or a sensitive value', () => {
    const good = contract.results.observe as unknown as ActionResult['observe'];
    const schema = actionResultSchemas.observe;
    expect(schema.safeParse({ ...good, html: '<p>' }).success).toBe(false);
    expect(schema.safeParse({ ...good, elements: [{ ...good.elements[0], selector: '#email' }] }).success).toBe(false);
    expect(schema.safeParse({ ...good, elements: [{ ...good.elements[1], value: 'hunter2' }] }).success).toBe(false);
    expect(schema.safeParse({ ...good, elements: [{ ...good.elements[0], visible: false }] }).success).toBe(false);
    expect(schema.safeParse({ ...good, state_hash: 'abc' }).success).toBe(false);
  });
});

describe('negotiation in the runner', () => {
  function runner(extensions?: { observation: boolean; batch: boolean }, qgp = false) {
    const log: string[] = [];
    const results: Array<Record<string, unknown>> = [];
    const deps: RunnerDeps = {
      ack: async ({ command_id }) => void log.push(`ack:${command_id}`),
      result: async (params) => void results.push(params as Record<string, unknown>),
      execute: async (command) => {
        log.push(`execute:${command.action}`);
        return command.action === 'observe' ? (contract.results.observe as Record<string, unknown>) : (contract.results.batch_completed as Record<string, unknown>);
      },
      deviceId: () => DEVICE_ID,
      relayContract: () => 2,
      ...(extensions ? { extensions: () => extensions } : {}),
      ...(qgp ? { qgp: () => ({ activation: 'on', level: 'basic' }) as never } : {}),
      now: () => NOW,
    };
    return { runner: new CommandRunner(deps), log, results };
  }
  const fresh = (name: keyof Proposal['commands']) => ({ ...contract.commands[name], command_id: payload('tabs', {}).command_id, deadline: new Date(NOW + 60_000).toISOString() });

  it.each([
    ['observe', undefined],
    ['observe', { observation: false, batch: true }],
    ['batch', undefined],
    ['batch', { observation: true, batch: false }],
  ] as const)('refuses %s before its ack unless its extensions are on (%o)', async (name, on) => {
    const t = runner(on);
    const raw = fresh(name);
    await t.runner.handle(raw);
    expect(t.log).toEqual([]);
    expect(t.results).toEqual([{ command_id: raw.command_id, ok: false, error: { code: 'unsupported_capability', message: expect.stringMatching(/did not negotiate/) as unknown as string } }]);
  });

  it('runs a batch when only batching is on: no step of a batch observes', async () => {
    for (const name of ['batch', 'batch_read_only'] as const) {
      const t = runner({ observation: false, batch: true });
      const raw = fresh(name);
      await t.runner.handle(raw);
      expect(t.log).toEqual([`ack:${raw.command_id}`, 'execute:batch']);
    }
  });

  it('runs both once negotiated, and reports the result as it came', async () => {
    const t = runner({ observation: true, batch: true });
    for (const name of ['observe', 'batch'] as const) await t.runner.handle(fresh(name));
    expect(t.log.filter((line) => line.startsWith('execute'))).toEqual(['execute:observe', 'execute:batch']);
    expect(t.results.every((result) => result.ok === true)).toBe(true);
  });

  it('refuses a postcondition check on an observation or a batch, before its ack', async () => {
    for (const name of ['observe', 'batch'] as const) {
      const t = runner({ observation: true, batch: true }, true);
      const raw = { ...fresh(name), qgp: { verify: ['url'] } };
      await t.runner.handle(raw);
      expect(t.log).toEqual([]);
      expect(t.results[0]).toMatchObject({ command_id: raw.command_id, ok: false });
    }
  });
});
