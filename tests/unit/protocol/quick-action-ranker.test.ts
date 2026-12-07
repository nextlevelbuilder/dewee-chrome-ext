import { pageQuickActions } from '../../../src/protocol/ask-actions';
import { builtInQuickActions, PRESET_IDS } from '../../../src/protocol/quick-action-presets';
import { rankQuickActions } from '../../../src/protocol/quick-action-ranker';
import { customActionSchema, type CustomAction, type CustomActionInput } from '../../../src/protocol/quick-actions';

const action = (id: string, patch: Partial<CustomActionInput> = {}): CustomAction =>
  customActionSchema.parse({ id, name: id, triggers: ['selection'], output: 'popover', execution: { kind: 'quick_generate', promptTemplate: 'Do it.' }, ...patch });
const ids = (actions: readonly { id: string }[]) => actions.map((entry) => entry.id);
const presets = builtInQuickActions('en');

describe('rankQuickActions', () => {
  it('offers only actions started by something present, most specific first', () => {
    // Selected text on a page: selection actions first (pinned ahead), then the page-wide ones.
    expect(ids(rankQuickActions(presets, { selection: true }))).toEqual([
      PRESET_IDS.slopDetect,
      PRESET_IDS.translate,
      PRESET_IDS.explain,
      PRESET_IDS.grammar,
      PRESET_IDS.writePost,
      PRESET_IDS.memorize,
      PRESET_IDS.sidePanel,
    ]);
    // Typing in a text field: the editing action leads.
    expect(ids(rankQuickActions(presets, { selection: true, editable: true }))[0]).toBe(PRESET_IDS.grammar);
    // A post picked with right-click: element actions lead, and selection-only ones are not offered.
    expect(ids(rankQuickActions(presets, { element: true }))).toEqual([PRESET_IDS.slopDetect, PRESET_IDS.translate, PRESET_IDS.explain, PRESET_IDS.writePost, PRESET_IDS.memorize]);
    // Nothing selected: only page-wide actions.
    expect(ids(rankQuickActions(presets, {}))).toEqual([PRESET_IDS.writePost, PRESET_IDS.memorize]);
  });

  it('puts media actions ahead of selection actions when the target has media', () => {
    expect(ids(rankQuickActions(presets, { selection: true, media: true }))[0]).toBe(PRESET_IDS.writePost);
  });

  it('breaks ties by pinned, then order, then name', () => {
    const list = [action('c', { order: 2 }), action('b', { order: 1 }), action('a', { order: 1 }), action('p', { order: 9, pinned: true })];
    expect(ids(rankQuickActions(list, { selection: true }))).toEqual(['p', 'a', 'b', 'c']);
  });

  it('leaves out disabled actions and those the site filter excludes', () => {
    const list = [
      action('off', { enabled: false }),
      action('only-x', { siteFilter: { mode: 'only', hosts: ['x.com', '*.twitter.com'] } }),
      action('not-fb', { siteFilter: { mode: 'exclude', hosts: ['*.facebook.com'] } }),
      action('everywhere'),
    ];
    expect(ids(rankQuickActions(list, { selection: true, host: 'x.com' }))).toEqual(['everywhere', 'not-fb', 'only-x']);
    expect(ids(rankQuickActions(list, { selection: true, host: 'www.facebook.com' }))).toEqual(['everywhere']);
    expect(ids(rankQuickActions(list, { selection: true, host: 'mobile.twitter.com' }))).toEqual(['everywhere', 'not-fb', 'only-x']);
    expect(ids(rankQuickActions(list, { selection: true }))).toEqual(['everywhere', 'not-fb']);
  });

  it('ranks the page script\'s projection the same way as the stored actions', () => {
    const projected = pageQuickActions(presets, 'example.com');
    for (const context of [{ selection: true }, { element: true }, { selection: true, editable: true }, {}]) {
      expect(ids(rankQuickActions(projected, context))).toEqual(ids(rankQuickActions(presets, context)));
    }
  });

  it('is synchronous, makes no network call and does not change its input', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
    const many = Array.from({ length: 50 }, (_, index) => action(`a${index}`, { order: 50 - index, triggers: index % 2 ? ['selection'] : ['element', 'page'] }));
    const before = JSON.stringify(many);
    const started = performance.now();
    const ranked = rankQuickActions(many, { selection: true, element: true, host: 'example.com' });
    expect(performance.now() - started).toBeLessThan(20);
    expect(ranked).toBeInstanceOf(Array);
    expect(ranked).toHaveLength(50);
    expect(JSON.stringify(many)).toBe(before);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
