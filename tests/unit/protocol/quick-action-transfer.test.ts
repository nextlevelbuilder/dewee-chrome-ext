import { builtInQuickActions, PRESET_IDS } from '../../../src/protocol/quick-action-presets';
import { exportQuickActions, importQuickActions, mergeImportedActions, QUICK_ACTIONS_FORMAT } from '../../../src/protocol/quick-action-transfer';
import { customActionSchema, type CustomAction } from '../../../src/protocol/quick-actions';

const custom = (id: string, patch: Record<string, unknown> = {}): CustomAction =>
  customActionSchema.parse({ id, name: `Custom ${id}`, triggers: ['selection'], output: 'popover', execution: { kind: 'quick_generate', promptTemplate: 'Do it.' }, ...patch });
const file = (actions: unknown, patch: Record<string, unknown> = {}) => JSON.stringify({ format: QUICK_ACTIONS_FORMAT, version: 1, actions, ...patch });
const presets = builtInQuickActions('en');

describe('export and import', () => {
  it('round-trips the presets and custom actions', () => {
    const list = [...presets, custom('qa_mine', { order: 7 })];
    const json = exportQuickActions(list);
    expect(JSON.parse(json)).toMatchObject({ format: 'dewee.quick-actions', version: 1 });
    expect(importQuickActions(json)).toEqual({ ok: true, actions: list });
  });

  it('exports nothing but action fields, even when the object in memory carries more', () => {
    const leaky = { ...custom('qa_mine'), apiKey: 'test-api-key', profile: { origin: 'https://gw.example.test' } } as CustomAction;
    expect(() => exportQuickActions([leaky])).toThrow();
    const json = exportQuickActions([custom('qa_mine')]);
    expect(Object.keys(JSON.parse(json)).sort()).toEqual(['actions', 'format', 'version']);
    expect(json).not.toMatch(/apiKey|profile|authorization|token/i);
  });

  it('refuses a file over 128 KiB before parsing it', () => {
    const parse = vi.spyOn(JSON, 'parse');
    expect(importQuickActions(`${file([])}${' '.repeat(128 * 1024)}`)).toEqual({ ok: false, code: 'too_large' });
    // Short in characters, too large in bytes.
    expect(importQuickActions(file([custom('qa', { name: 'x' })]).replace('Do it.', 'ệ'.repeat(60_000)))).toEqual({ ok: false, code: 'too_large' });
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });

  it('refuses text that is not the quick-actions format', () => {
    expect(importQuickActions('{not json')).toEqual({ ok: false, code: 'invalid_json' });
    expect(importQuickActions('[]')).toEqual({ ok: false, code: 'invalid_format' });
    expect(importQuickActions(file([], { format: 'other' }))).toEqual({ ok: false, code: 'invalid_format' });
    expect(importQuickActions(file([], { version: 2 }))).toEqual({ ok: false, code: 'invalid_format' });
    expect(importQuickActions(file([], { settings: { profiles: [] } }))).toEqual({ ok: false, code: 'invalid_format' });
    expect(importQuickActions(file('nope'))).toEqual({ ok: false, code: 'invalid_format' });
  });

  it('refuses more than 50 actions', () => {
    const many = Array.from({ length: 51 }, (_, index) => custom(`qa_${index}`));
    expect(importQuickActions(file(many))).toEqual({ ok: false, code: 'too_many' });
    expect(importQuickActions(file(many.slice(0, 50)))).toMatchObject({ ok: true });
  });

  it('refuses an action that breaks the schema and says where', () => {
    const bad = { ...custom('qa_bad'), script: 'fetch("https://evil.example")' };
    expect(importQuickActions(file([custom('qa_ok'), bad]))).toEqual({ ok: false, code: 'invalid_action', detail: 'actions.1' });
    expect(importQuickActions(file([{ ...custom('qa'), siteFilter: { mode: 'only', hosts: ['(a+)+$'] } }]))).toMatchObject({ ok: false, code: 'invalid_action', detail: 'actions.0.siteFilter.hosts.0' });
    expect(importQuickActions(file([custom('qa'), custom('qa')]))).toMatchObject({ ok: false, code: 'invalid_action' });
    expect(importQuickActions(file([{ ...custom('qa'), execution: { kind: 'shell', command: 'rm -rf /' } }]))).toMatchObject({ ok: false, code: 'invalid_action' });
  });

  it('does not let a crafted file reach the object prototype', () => {
    const crafted = `{"format":"${QUICK_ACTIONS_FORMAT}","version":1,"actions":[],"__proto__":{"polluted":true}}`;
    expect(importQuickActions(crafted)).toEqual({ ok: false, code: 'invalid_format' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('mergeImportedActions', () => {
  it('replaces actions with a known id in place and appends new ones', () => {
    const current = [...presets, custom('qa_mine', { order: 7 })];
    const merged = mergeImportedActions(current, [custom('qa_mine', { name: 'Renamed', order: 0 }), custom('qa_new', { order: 0 }), { ...presets[0]!, enabled: false, order: 40 }])!;
    expect(merged).toMatchObject({ added: 1, replaced: 2 });
    expect(merged.actions.map((action) => [action.id, action.order])).toEqual([...presets.map((preset) => [preset.id, preset.order]), ['qa_mine', 7], ['qa_new', 8]]);
    expect(merged.actions.find((action) => action.id === 'qa_mine')!.name).toBe('Renamed');
    expect(merged.actions.find((action) => action.id === PRESET_IDS.slopDetect)!.enabled).toBe(false);
  });

  it('refuses a merge that would not fit the registry', () => {
    const current = [...presets, ...Array.from({ length: 43 }, (_, index) => custom(`qa_${index}`))];
    expect(current).toHaveLength(50);
    expect(mergeImportedActions(current, [custom('qa_extra')])).toBeNull();
    expect(mergeImportedActions(current, [custom('qa_0', { name: 'Replaced' })])).toMatchObject({ added: 0, replaced: 1 });
  });
});
