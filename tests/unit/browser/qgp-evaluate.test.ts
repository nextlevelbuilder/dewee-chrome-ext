import type { QgpCheck } from '@/browser/qgp/contract';
import { evaluateChecks, verdictOf, type Baseline, type Observed } from '@/browser/qgp/evaluate';
import type { Observation } from '@/browser/qgp/observe';
import { ORIGIN } from './fixtures';

const baseline = (overrides: Partial<Baseline> = {}): Baseline => ({ url: `${ORIGIN}/cart`, generation: 3, digests: {}, known: new Set(), ...overrides });
const observed = (byCheck: Record<string, Observation | undefined> = {}, overrides: Partial<Observed> = {}): Observed => ({ url: `${ORIGIN}/cart`, generation: 3, byCheck, ...overrides });

function one(check: QgpCheck, seen: Observation | undefined, options: { generation?: number; baseline?: Baseline; observed?: Partial<Observed> } = {}) {
  const [result] = evaluateChecks([check], options.generation ?? 3, options.baseline ?? baseline(), observed(seen ? { [check.id]: seen } : {}, options.observed));
  if (!result) throw new Error('no result');
  return result;
}

const target = (state: Extract<QgpCheck, { kind: 'target' }>['state']): QgpCheck => ({ id: 'a', kind: 'target', ref: 'e1', state });
const shown: Observation = { kind: 'target', found: 'yes', visible: true, enabled: true, checked: null, expanded: null };

describe('evaluateChecks: url', () => {
  it('compares the origin, the path and whether the address changed', () => {
    const at = { observed: { url: `${ORIGIN}/orders/42?step=2` } };
    expect(one({ id: 'a', kind: 'url', origin: ORIGIN }, undefined, at)).toMatchObject({ status: 'pass', reason: 'matched', evidence: 'url' });
    expect(one({ id: 'a', kind: 'url', origin: 'https://other.example.test' }, undefined, at)).toMatchObject({ status: 'fail', reason: 'not_matched' });
    expect(one({ id: 'a', kind: 'url', path: '/orders/42' }, undefined, at).status).toBe('pass');
    expect(one({ id: 'a', kind: 'url', path: '/orders' }, undefined, at).status).toBe('fail');
    expect(one({ id: 'a', kind: 'url', path_prefix: '/orders/' }, undefined, at).status).toBe('pass');
    expect(one({ id: 'a', kind: 'url', changed: true }, undefined, at).status).toBe('pass');
    expect(one({ id: 'a', kind: 'url', changed: false }, undefined, at).status).toBe('fail');
    expect(one({ id: 'a', kind: 'url', changed: true }, undefined).status).toBe('fail');
  });

  it('is inconclusive without an address to read or one to compare with', () => {
    expect(one({ id: 'a', kind: 'url', origin: ORIGIN }, undefined, { observed: { url: undefined } })).toMatchObject({ status: 'inconclusive', reason: 'unreadable' });
    expect(one({ id: 'a', kind: 'url', changed: true }, undefined, { baseline: baseline({ url: undefined }) })).toMatchObject({ status: 'inconclusive', reason: 'no_baseline' });
  });
});

describe('evaluateChecks: target', () => {
  it('judges each state from what the element is', () => {
    expect(one(target('present'), shown).status).toBe('pass');
    expect(one(target('absent'), shown).status).toBe('fail');
    expect(one(target('visible'), shown).status).toBe('pass');
    expect(one(target('hidden'), shown).status).toBe('fail');
    expect(one(target('disabled'), { ...shown, enabled: false })).toMatchObject({ status: 'pass', evidence: 'dom_state' });
    expect(one(target('enabled'), { ...shown, enabled: false }).status).toBe('fail');
    expect(one(target('checked'), { ...shown, checked: true }).status).toBe('pass');
    expect(one(target('unchecked'), { ...shown, checked: true }).status).toBe('fail');
    expect(one(target('expanded'), { ...shown, expanded: false }).status).toBe('fail');
    expect(one(target('collapsed'), { ...shown, expanded: false }).status).toBe('pass');
  });

  it('does not guess a state the element does not have', () => {
    expect(one(target('checked'), shown)).toMatchObject({ status: 'inconclusive', reason: 'unreadable' });
    expect(one(target('expanded'), shown)).toMatchObject({ status: 'inconclusive', reason: 'unreadable' });
  });

  it('counts an element that left the document as gone', () => {
    expect(one(target('absent'), { kind: 'target', found: 'gone' }).status).toBe('pass');
    expect(one(target('hidden'), { kind: 'target', found: 'gone' }).status).toBe('pass');
    expect(one(target('enabled'), { kind: 'target', found: 'gone' })).toMatchObject({ status: 'fail', reason: 'target_gone' });
  });

  it('proves nothing from a ref that is unknown or belongs to another generation', () => {
    // Not "absent": the ref may never have named anything.
    expect(one(target('absent'), { kind: 'target', found: 'unknown' })).toMatchObject({ status: 'inconclusive', reason: 'unknown_ref' });
    expect(one(target('present'), { kind: 'target', found: 'stale' })).toMatchObject({ status: 'inconclusive', reason: 'stale_generation' });
    expect(one(target('absent'), { kind: 'target', found: 'gone' }, { observed: { generation: 4 } })).toMatchObject({ status: 'inconclusive', reason: 'stale_generation' });
    expect(one(target('present'), { kind: 'target', found: 'unreadable' })).toMatchObject({ status: 'inconclusive', reason: 'unreadable' });
    expect(one(target('present'), undefined)).toMatchObject({ status: 'inconclusive', reason: 'unreadable' });
  });

  it('counts a forgotten ref as gone only when it named an element of this generation before the action', () => {
    const known = baseline({ known: new Set(['e1']) });
    expect(one(target('absent'), { kind: 'target', found: 'unknown' }, { baseline: known }).status).toBe('pass');
    expect(one(target('absent'), { kind: 'target', found: 'unknown' }, { baseline: baseline({ known: new Set(['e1']), generation: 2 }) }).status).toBe('inconclusive');
  });

  it('skips an element in a frame outside the grant', () => {
    expect(one(target('present'), { kind: 'target', found: 'foreign' })).toMatchObject({ status: 'skipped', reason: 'origin_not_granted' });
  });
});

describe('evaluateChecks: value, text, changed, receipt', () => {
  it('compares a field’s value', () => {
    const field: Observation = { kind: 'value', found: 'yes', value: 'Ada Lovelace' };
    expect(one({ id: 'a', kind: 'value', ref: 'e1', equals: 'Ada Lovelace' }, field)).toMatchObject({ status: 'pass', evidence: 'dom_state' });
    expect(one({ id: 'a', kind: 'value', ref: 'e1', equals: 'Ada' }, field).status).toBe('fail');
    expect(one({ id: 'a', kind: 'value', ref: 'e1', contains: 'Love' }, field).status).toBe('pass');
    expect(one({ id: 'a', kind: 'value', ref: 'e1', equals: '' }, { kind: 'value', found: 'yes', value: '' }).status).toBe('pass');
    expect(one({ id: 'a', kind: 'value', ref: 'e1', equals: 'x' }, { kind: 'value', found: 'yes' })).toMatchObject({ status: 'inconclusive', reason: 'unreadable' });
    expect(one({ id: 'a', kind: 'value', ref: 'e1', equals: 'x' }, { kind: 'value', found: 'gone' })).toMatchObject({ status: 'fail', reason: 'target_gone' });
  });

  it('never compares against a sensitive field', () => {
    for (const check of [
      { id: 'a', kind: 'value', ref: 'e1', equals: 'hunter2' },
      { id: 'a', kind: 'value', ref: 'e1', contains: 'h' },
    ] as QgpCheck[]) {
      expect(one(check, { kind: 'value', found: 'yes', sensitive: true })).toEqual({ id: 'a', kind: 'value', status: 'skipped', reason: 'sensitive_field' });
    }
  });

  it('never judges text or a change inside a sensitive field', () => {
    const scoped = { observed: { generation: 3 } };
    expect(one({ id: 'a', kind: 'text', text: 'hunter2', present: true, scope: 'e2' }, { kind: 'text', found: null, sensitive: true }, scoped)).toEqual({ id: 'a', kind: 'text', status: 'skipped', reason: 'sensitive_field' });
    expect(one({ id: 'a', kind: 'text', text: 'hunter2', present: false, scope: 'e2' }, { kind: 'text', found: null, sensitive: true }, scoped)).toEqual({ id: 'a', kind: 'text', status: 'skipped', reason: 'sensitive_field' });
    const changed: QgpCheck = { id: 'a', kind: 'changed', scope: 'e2' };
    const secret: Observation = { kind: 'digest', digest: null, sensitive: true };
    // The baseline of a secret scope holds no digest either: it is skipped, not "no baseline".
    expect(one(changed, secret, { baseline: baseline({ digests: { a: null } }) })).toEqual({ id: 'a', kind: 'changed', status: 'skipped', reason: 'sensitive_field' });
    expect(one(changed, secret, { baseline: baseline({ digests: { a: '0000aaaa' } }) })).toEqual({ id: 'a', kind: 'changed', status: 'skipped', reason: 'sensitive_field' });
    expect(one(changed, secret, { baseline: baseline({ digests: { a: '0000aaaa' } }), observed: { url: `${ORIGIN}/done` } }).status).toBe('skipped');
  });

  it('reads text as present or not', () => {
    expect(one({ id: 'a', kind: 'text', text: 'Saved', present: true }, { kind: 'text', found: true })).toMatchObject({ status: 'pass', evidence: 'page_text' });
    expect(one({ id: 'a', kind: 'text', text: 'Saved', present: true }, { kind: 'text', found: false }).status).toBe('fail');
    expect(one({ id: 'a', kind: 'text', text: 'Error', present: false }, { kind: 'text', found: false }).status).toBe('pass');
    expect(one({ id: 'a', kind: 'text', text: 'Saved', present: true }, { kind: 'text', found: null })).toMatchObject({ status: 'inconclusive', reason: 'unreadable' });
    expect(one({ id: 'a', kind: 'text', text: 'Saved', present: true, scope: 'e2' }, { kind: 'text', found: null }, { observed: { generation: 4 } })).toMatchObject({ status: 'inconclusive', reason: 'stale_generation' });
  });

  it('sees a change in the digest, a new document or a new address', () => {
    const check: QgpCheck = { id: 'a', kind: 'changed' };
    const before = baseline({ digests: { a: '0000aaaa' } });
    expect(one(check, { kind: 'digest', digest: '0000bbbb' }, { baseline: before })).toMatchObject({ status: 'pass', evidence: 'dom_state' });
    expect(one(check, { kind: 'digest', digest: '0000aaaa' }, { baseline: before })).toMatchObject({ status: 'fail', reason: 'not_matched' });
    expect(one(check, { kind: 'digest', digest: '0000aaaa' }, { baseline: before, observed: { generation: 4 } }).status).toBe('pass');
    expect(one(check, { kind: 'digest', digest: '0000aaaa' }, { baseline: before, observed: { url: `${ORIGIN}/done` } }).status).toBe('pass');
    expect(one(check, { kind: 'digest', digest: '0000bbbb' })).toMatchObject({ status: 'inconclusive', reason: 'no_baseline' });
    expect(one(check, { kind: 'digest', digest: null }, { baseline: before })).toMatchObject({ status: 'inconclusive', reason: 'unreadable' });
  });

  it('takes a receipt only from the application', () => {
    const check: QgpCheck = { id: 'a', kind: 'receipt' };
    expect(one(check, undefined, { observed: { receipt: 'ok' } })).toMatchObject({ status: 'pass', evidence: 'app_receipt' });
    expect(one(check, undefined, { observed: { receipt: 'error' } })).toMatchObject({ status: 'fail', reason: 'receipt_error' });
    expect(one(check, undefined)).toMatchObject({ status: 'skipped', reason: 'receipt_unavailable' });
  });
});

describe('verdictOf', () => {
  const text: QgpCheck = { id: 't', kind: 'text', text: 'Saved', present: true };
  const state: QgpCheck = { id: 's', kind: 'target', ref: 'e1', state: 'disabled' };
  const passText = { id: 't', kind: 'text' as const, status: 'pass' as const, reason: 'matched' as const, evidence: 'page_text' as const };
  const passState = { id: 's', kind: 'target' as const, status: 'pass' as const, reason: 'matched' as const, evidence: 'dom_state' as const };
  const failState = { ...passState, status: 'fail' as const, reason: 'not_matched' as const };

  it('passes only when every required check passed on more than page text', () => {
    expect(verdictOf([text, state], [passText, passState], true)).toEqual({ verdict: 'pass', reason: 'all_required_passed', evidence_level: 'state' });
  });

  it('does not let a success message alone certify an action that changes something', () => {
    expect(verdictOf([text], [passText], true)).toEqual({ verdict: 'inconclusive', reason: 'text_only_evidence', evidence_level: 'text' });
    // Reading is another matter: nothing was meant to change.
    expect(verdictOf([text], [passText], false).verdict).toBe('pass');
  });

  it('fails as soon as one required check failed, whatever the page says', () => {
    expect(verdictOf([text, state], [passText, failState], true)).toMatchObject({ verdict: 'fail', reason: 'required_failed' });
  });

  it('is inconclusive when a required check could not be judged, or none is required', () => {
    const unknown = { ...passState, status: 'inconclusive' as const, reason: 'unknown_ref' as const, evidence: undefined };
    const skipped = { ...passState, status: 'skipped' as const, reason: 'sensitive_field' as const, evidence: undefined };
    expect(verdictOf([state], [unknown], true)).toMatchObject({ verdict: 'inconclusive', reason: 'coverage_missing' });
    expect(verdictOf([state], [skipped], true)).toMatchObject({ verdict: 'inconclusive', reason: 'coverage_missing' });
    expect(verdictOf([{ ...state, required: false }], [passState], true)).toMatchObject({ verdict: 'inconclusive', reason: 'coverage_missing' });
  });

  it('reports an optional check without letting it decide', () => {
    expect(verdictOf([state, { ...text, required: false }], [passState, { ...passText, status: 'fail', reason: 'not_matched' }], true).verdict).toBe('pass');
  });

  it('ranks a receipt above page state', () => {
    const receipt: QgpCheck = { id: 'r', kind: 'receipt' };
    const passReceipt = { id: 'r', kind: 'receipt' as const, status: 'pass' as const, reason: 'matched' as const, evidence: 'app_receipt' as const };
    expect(verdictOf([receipt, state], [passReceipt, passState], true).evidence_level).toBe('receipt');
  });
});
