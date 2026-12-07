import { builtInQuickActions, isPresetId, PRESET_IDS } from '../../../src/protocol/quick-action-presets';
import {
  blankExecution,
  blankQuickAction,
  compactQuickActions,
  moveQuickAction,
  newActionId,
  removeQuickAction,
  resetQuickAction,
  resolveQuickActions,
  restorePresets,
  upsertQuickAction,
} from '../../../src/protocol/quick-action-registry';
import { customActionSchema, EXECUTION_KINDS, quickActionListSchema, type CustomAction } from '../../../src/protocol/quick-actions';

const custom = (id: string, patch: Partial<CustomAction> = {}): CustomAction =>
  customActionSchema.parse({ id, name: `Custom ${id}`, triggers: ['selection'], output: 'popover', execution: { kind: 'quick_generate', promptTemplate: 'Do it.' }, ...patch });
const ids = (actions: readonly CustomAction[]) => actions.map((action) => action.id);
const PRESET_ORDER = [PRESET_IDS.slopDetect, PRESET_IDS.translate, PRESET_IDS.explain, PRESET_IDS.grammar, PRESET_IDS.writePost, PRESET_IDS.memorize, PRESET_IDS.sidePanel];

describe('built-in presets', () => {
  it.each(['en', 'vi'] as const)('has the seven presets in %s, each valid and in order', (locale) => {
    const presets = builtInQuickActions(locale);
    expect(ids(presets)).toEqual(PRESET_ORDER);
    expect(presets.map((preset) => preset.order)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(quickActionListSchema.safeParse(presets).success).toBe(true);
    expect(presets.every((preset) => preset.enabled && isPresetId(preset.id))).toBe(true);
  });

  it('ships Slop Detect as a pinned policy with a badge, 6 to 8 rules and the three thresholds', () => {
    for (const locale of ['en', 'vi'] as const) {
      const slop = builtInQuickActions(locale)[0]!;
      expect(slop).toMatchObject({ name: 'Slop Detect', pinned: true, output: 'badge', triggers: ['selection', 'element'] });
      if (slop.execution.kind !== 'policy_decision') throw new Error('Slop Detect must be a policy');
      expect(slop.execution.rules!.length).toBeGreaterThanOrEqual(6);
      expect(slop.execution.rules!.length).toBeLessThanOrEqual(8);
      expect(slop.execution.verdicts.map((verdict) => [verdict.maxPercent, verdict.tone])).toEqual([[30, 'success'], [65, 'warning'], [100, 'danger']]);
      expect(slop.execution.scoreRubric).toHaveLength(4);
      expect(slop.execution.metricLabel).toBe('AI Slop');
    }
    expect(builtInQuickActions('vi')[0]!.execution).not.toEqual(builtInQuickActions('en')[0]!.execution);
  });

  it('gives the other presets the execution, parameters and output the menu expects', () => {
    const [, translate, explain, grammar, post, memorize, panel] = builtInQuickActions('en');
    expect(translate).toMatchObject({ output: 'popover', execution: { kind: 'quick_generate', params: [{ key: 'lang' }] } });
    expect(explain).toMatchObject({ output: 'popover', execution: { kind: 'quick_generate' } });
    expect(grammar).toMatchObject({ output: 'replace_selection', autoReplace: false, triggers: ['editable', 'selection'], context: { inputField: true } });
    expect(post).toMatchObject({ context: { mediaUrls: true }, execution: { kind: 'quick_generate', params: [{ key: 'platform', options: ['X', 'LinkedIn', 'Facebook', 'Blog'] }] } });
    expect(memorize).toMatchObject({ output: 'toast', execution: { kind: 'memorize' } });
    expect(panel).toMatchObject({ output: 'sidepanel', triggers: ['selection'], execution: { kind: 'agent', openSidePanel: true } });
    expect(builtInQuickActions('vi')[1]!.name).toBe('Dịch');
  });
});

describe('resolveQuickActions and compactQuickActions', () => {
  it('starts with the presets in the interface language and stores nothing', () => {
    expect(resolveQuickActions(undefined, 'en')).toEqual(builtInQuickActions('en'));
    expect(resolveQuickActions([], 'vi')).toEqual(builtInQuickActions('vi'));
    expect(compactQuickActions(resolveQuickActions(undefined, 'en'))).toEqual([]);
    expect(compactQuickActions(resolveQuickActions(undefined, 'vi'))).toEqual([]);
  });

  it('keeps an edited preset as edited while the untouched ones follow a language switch', () => {
    const edited = resolveQuickActions(undefined, 'en').map((action) => (action.id === PRESET_IDS.explain ? { ...action, name: 'ELI5' } : action));
    const stored = compactQuickActions(edited);
    expect(ids(stored)).toEqual([PRESET_IDS.explain]);

    const vietnamese = resolveQuickActions(stored, 'vi');
    expect(ids(vietnamese)).toEqual(PRESET_ORDER);
    expect(vietnamese.find((action) => action.id === PRESET_IDS.explain)!.name).toBe('ELI5');
    expect(vietnamese.find((action) => action.id === PRESET_IDS.translate)!.name).toBe('Dịch');
    // Saving again in the other language still stores only the edited preset.
    expect(ids(compactQuickActions(vietnamese))).toEqual([PRESET_IDS.explain]);
  });

  it('adds a preset the stored list has never seen, as a later release would bring', () => {
    // A store written before "Memorize" and "Ask in Side Panel" existed: five edited presets and one custom action.
    const older = builtInQuickActions('en')
      .slice(0, 5)
      .map((action) => ({ ...action, enabled: false }));
    const resolved = resolveQuickActions([...older, custom('qa_mine', { order: 5 })], 'en');
    expect(ids(resolved)).toEqual([...PRESET_ORDER.slice(0, 5), 'qa_mine', PRESET_IDS.memorize, PRESET_IDS.sidePanel]);
    expect(resolved.filter((action) => !action.enabled).map((action) => action.id)).toEqual(PRESET_ORDER.slice(0, 5));
    expect(resolved.find((action) => action.id === PRESET_IDS.memorize)!.enabled).toBe(true);
  });

  it('keeps custom actions and a turned-off preset in the store', () => {
    const list = upsertQuickAction(resolveQuickActions(undefined, 'en'), custom('qa_mine')).map((action) => (action.id === PRESET_IDS.memorize ? { ...action, enabled: false } : action));
    expect(ids(compactQuickActions(list))).toEqual([PRESET_IDS.memorize, 'qa_mine']);
    expect(resolveQuickActions(compactQuickActions(list), 'en')).toEqual(list);
  });
});

describe('list operations', () => {
  const start = () => resolveQuickActions(undefined, 'en');

  it('adds a new action at the end and replaces an existing one in place', () => {
    const added = upsertQuickAction(start(), custom('qa_mine'));
    expect(added.at(-1)).toMatchObject({ id: 'qa_mine', order: 7 });
    const replaced = upsertQuickAction(added, custom('qa_mine', { name: 'Renamed', order: 0 }));
    expect(replaced).toHaveLength(8);
    expect(replaced.at(-1)).toMatchObject({ name: 'Renamed', order: 7 });
  });

  it('moves an action up or down and stops at the ends', () => {
    const moved = moveQuickAction(start(), PRESET_IDS.translate, -1);
    expect(ids(moved).slice(0, 3)).toEqual([PRESET_IDS.translate, PRESET_IDS.slopDetect, PRESET_IDS.explain]);
    expect(moved.map((action) => action.order)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(ids(moveQuickAction(moved, PRESET_IDS.translate, -1))).toEqual(ids(moved));
    expect(ids(moveQuickAction(start(), PRESET_IDS.sidePanel, 1))).toEqual(PRESET_ORDER);
    // A reordered list survives a save and reload.
    expect(ids(resolveQuickActions(compactQuickActions(moved), 'en'))).toEqual(ids(moved));
  });

  it('removes a custom action but never a preset', () => {
    const list = upsertQuickAction(start(), custom('qa_mine'));
    expect(ids(removeQuickAction(list, 'qa_mine'))).toEqual(PRESET_ORDER);
    expect(removeQuickAction(list, PRESET_IDS.slopDetect)).toHaveLength(8);
  });

  it('resets one preset, or all of them, to the built-in form', () => {
    const edited = start().map((action) => (action.id === PRESET_IDS.slopDetect ? { ...action, name: 'My detector', enabled: false } : action));
    expect(resetQuickAction(edited, PRESET_IDS.slopDetect, 'en')).toEqual(start());
    expect(resetQuickAction(edited, PRESET_IDS.slopDetect, 'vi')[0]).toEqual(builtInQuickActions('vi')[0]);
    expect(resetQuickAction(edited, 'qa_unknown', 'en')).toEqual(edited);

    const mixed = moveQuickAction(upsertQuickAction(edited, custom('qa_mine')), 'qa_mine', -1);
    const restored = restorePresets(mixed, 'vi');
    expect(restored.slice(0, 7)).toEqual(builtInQuickActions('vi'));
    expect(restored.at(-1)).toMatchObject({ id: 'qa_mine', order: 7 });
    expect(ids(compactQuickActions(restored))).toEqual(['qa_mine']);
  });

  it('makes blank actions with a fresh id that only need their text', () => {
    expect(newActionId()).toMatch(/^qa_[0-9a-f-]{36}$/);
    expect(isPresetId(newActionId())).toBe(false);
    const blank = blankQuickAction();
    expect(customActionSchema.safeParse(blank).success).toBe(false);
    expect(customActionSchema.safeParse({ ...blank, name: 'Mine', execution: { ...blank.execution, promptTemplate: 'Do it.' } }).success).toBe(true);
    expect(EXECUTION_KINDS.map((kind) => blankExecution(kind).kind)).toEqual([...EXECUTION_KINDS]);
    const policy = { ...blankExecution('policy_decision'), rules: [{ id: 'r1', text: 'A rule', weight: 'medium' }], metricLabel: 'Match' };
    expect(customActionSchema.safeParse({ ...blank, name: 'Mine', execution: policy }).success).toBe(true);
  });
});
