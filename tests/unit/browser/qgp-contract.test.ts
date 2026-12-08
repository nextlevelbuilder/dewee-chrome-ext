/**
 * QGP contract 1 for connected-browser actions as this extension implements it, against the
 * fixture in `tests/contract-fixtures/qgp-browser-v1-proposed`. The Gateway has no wire definition
 * yet (see the fixture's PROPOSAL.json), so the fixture is this extension's proposal, written by hand.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ACTIONS, actionParamsSchemas, ERROR_CODES, methodParamsSchemas, methodResultSchemas, parseCommand } from '@/browser/protocol';
import {
  parseQgp,
  QGP_CHECK_KINDS,
  QGP_CONTRACT,
  QGP_ENFORCEMENTS,
  QGP_EVIDENCE,
  QGP_EVIDENCE_LEVELS,
  QGP_EXECUTIONS,
  QGP_LIMITS,
  QGP_NEXT,
  QGP_REASONS,
  QGP_RECONCILE_ACTION,
  QGP_STRATEGIES,
  QGP_VERDICTS,
  QGP_VERIFY_ACTIONS,
  QGP_VISUAL_ACTION,
  QGP_VISUAL_REASONS,
  qgpReportSchema,
  splitQgp,
  TARGET_STATES,
} from '@/browser/qgp/contract';
import type { BrowserAction } from '@/browser/protocol';
import { DEVICE_ID, payload } from './fixtures';

const dir = join(process.cwd(), 'tests/contract-fixtures/qgp-browser-v1-proposed');
const read = (name: string) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>;
const fixture = read('contract.json') as {
  qgp_contract: number;
  attach: { field: string; request: Record<string, unknown>; field_order: string[]; result_echo: Record<string, unknown> };
  command_field: string;
  result_field: string;
  not_negotiated_error: string;
  valid_requests: { name: string; action: BrowserAction; use: string; qgp: unknown }[];
  invalid_requests: { name: string; action: BrowserAction; rejection: string; qgp: unknown }[];
  reports: { name: string; report: Record<string, unknown> }[];
} & Record<string, unknown>;

describe('QGP contract 1 (proposed)', () => {
  it('is marked as a proposal, not as something the Gateway ships', () => {
    expect(read('PROPOSAL.json')).toMatchObject({ status: 'proposal', derived: 'by hand' });
  });

  it('pins every list and limit the two sides have to agree on', () => {
    expect(QGP_CONTRACT).toBe(fixture.qgp_contract);
    expect([...QGP_VERIFY_ACTIONS]).toEqual(fixture.verify_actions);
    expect(QGP_RECONCILE_ACTION).toBe(fixture.reconcile_action);
    expect(QGP_VISUAL_ACTION).toBe(fixture.visual_action);
    expect([...QGP_CHECK_KINDS]).toEqual(fixture.check_kinds);
    expect([...TARGET_STATES]).toEqual(fixture.target_states);
    expect([...QGP_VERDICTS]).toEqual(fixture.verdicts);
    expect([...QGP_EXECUTIONS]).toEqual(fixture.executions);
    expect([...QGP_ENFORCEMENTS]).toEqual(fixture.enforcements);
    expect([...QGP_STRATEGIES]).toEqual(fixture.strategies);
    expect([...QGP_EVIDENCE]).toEqual(fixture.evidence);
    expect([...QGP_EVIDENCE_LEVELS]).toEqual(fixture.evidence_levels);
    expect([...QGP_NEXT]).toEqual(fixture.next);
    expect([...QGP_REASONS]).toEqual(fixture.reasons);
    expect([...QGP_VISUAL_REASONS]).toEqual(fixture.visual_reasons);
    expect({ ...QGP_LIMITS }).toEqual(fixture.limits);
  });

  it('adds no action, error code or action parameter to the relay contract', () => {
    // Refusing a command that carries `qgp` reuses a code relay contract 1 already has.
    expect(ERROR_CODES).toContain(fixture.not_negotiated_error);
    expect(ACTIONS).not.toContain('verify');
    // Inside an action's own parameters `qgp` is an unknown field, as it always was.
    expect(actionParamsSchemas.click.safeParse({ tab: 't1', ref: 'e1', generation: 1 }).success).toBe(true);
    expect(actionParamsSchemas.click.safeParse({ tab: 't1', ref: 'e1', generation: 1, qgp: fixture.valid_requests[0]?.qgp }).success).toBe(false);
  });

  it('is offered at attach as one optional field after the relay contract, and echoed back', () => {
    expect(fixture.attach.field).toBe('qgp_contract');
    expect(methodParamsSchemas['browser.device.attach'].parse(fixture.attach.request)).toEqual(fixture.attach.request);
    expect(Object.keys(fixture.attach.request)).toEqual(fixture.attach.field_order);
    expect(methodParamsSchemas['browser.device.attach'].safeParse({ ...fixture.attach.request, qgp_contract: 2 }).success).toBe(false);
    expect(methodResultSchemas['browser.device.attach'].parse(fixture.attach.result_echo)).toMatchObject({ qgp_contract: 1 });
  });

  it('rides beside the command envelope, which is validated exactly as before', () => {
    const raw = payload('click', { tab: 't1', ref: 'e1', generation: 1 });
    // The envelope itself stays strict: `qgp` is taken off before it is parsed.
    expect(parseCommand({ ...raw, [fixture.command_field]: fixture.valid_requests[0]?.qgp }).ok).toBe(false);
    const split = splitQgp({ ...raw, qgp: fixture.valid_requests[0]?.qgp });
    expect(split.payload).toEqual(raw);
    expect(split.qgp).toEqual(fixture.valid_requests[0]?.qgp);
    expect(parseCommand(split.payload).ok).toBe(true);
    expect(splitQgp(raw)).toEqual({ payload: raw, qgp: undefined });
    for (const junk of [null, 'x', 4, [raw]]) expect(splitQgp(junk)).toEqual({ payload: junk, qgp: undefined });
  });

  it.each(fixture.valid_requests)('accepts $name', ({ action, use, qgp }) => {
    const parsed = parseQgp(action, qgp);
    expect(parsed).toMatchObject({ ok: true, request: { use } });
  });

  it.each(fixture.invalid_requests)('refuses $name', ({ action, rejection, qgp }) => {
    expect(parseQgp(action, qgp)).toMatchObject({ ok: false, rejection });
  });

  it('refuses every action that has nothing to check afterwards', () => {
    const request = { contract: 1, checks: [{ id: 'a', kind: 'url', changed: true }] };
    for (const action of ACTIONS) {
      const known = (QGP_VERIFY_ACTIONS as readonly string[]).includes(action) || action === 'snapshot' || action === 'screenshot';
      if (!known) expect(parseQgp(action, request)).toMatchObject({ ok: false, rejection: 'action_not_verifiable' });
    }
  });

  it('bounds the number of checks and the size of what one compares', () => {
    const check = (index: number) => ({ id: `c${index}`, kind: 'url', changed: true });
    const many = (count: number) => ({ contract: 1, checks: Array.from({ length: count }, (_, index) => check(index)) });
    expect(parseQgp('click', many(QGP_LIMITS.checks)).ok).toBe(true);
    expect(parseQgp('click', many(QGP_LIMITS.checks + 1)).ok).toBe(false);
    const text = (length: number) => ({ contract: 1, checks: [{ id: 'a', kind: 'text', text: 'x'.repeat(length), present: true }] });
    expect(parseQgp('click', text(QGP_LIMITS.textMax)).ok).toBe(true);
    expect(parseQgp('click', text(QGP_LIMITS.textMax + 1)).ok).toBe(false);
  });

  it.each(fixture.reports)('reports $name in the contract’s shape', ({ report }) => {
    expect(qgpReportSchema.parse(report)).toEqual(report);
  });

  it('has no place in a report for page content', () => {
    const report = fixture.reports[0]?.report as Record<string, unknown>;
    for (const extra of [{ text: 'Saved' }, { url: 'https://shop.example.test/orders/1' }, { screenshot: 'data' }, { title: 'Shop' }]) {
      expect(qgpReportSchema.safeParse({ ...report, ...extra }).success).toBe(false);
    }
    const checks = report.checks as Record<string, unknown>[];
    expect(qgpReportSchema.safeParse({ ...report, checks: [{ ...checks[0], observed: 'Saved' }] }).success).toBe(false);
    // A reason is one of the fixed codes, never free text.
    expect(qgpReportSchema.safeParse({ ...report, reason: 'The page said Saved' }).success).toBe(false);
    expect(report.subject).toMatchObject({ device_id: DEVICE_ID });
  });

  it('carries the report beside the result, for a command that ended well or badly', () => {
    const report = fixture.reports[0]?.report;
    const id = '55555555-5555-4555-8555-000000000001';
    expect(fixture.result_field).toBe('qgp');
    expect(methodParamsSchemas['browser.command.result'].safeParse({ command_id: id, ok: true, result: { tab: 't1' }, qgp: report }).success).toBe(true);
    expect(methodParamsSchemas['browser.command.result'].safeParse({ command_id: id, ok: false, error: { code: 'outcome_unknown', message: 'x' }, qgp: report }).success).toBe(true);
    // Without QGP a result is what it always was.
    expect(methodParamsSchemas['browser.command.result'].safeParse({ command_id: id, ok: true, result: { tab: 't1' } }).success).toBe(true);
  });
});
