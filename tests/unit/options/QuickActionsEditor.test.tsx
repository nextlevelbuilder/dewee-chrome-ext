import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { EXPORT_FILE_NAME, QuickActionsEditor } from '../../../src/options/QuickActionsEditor';
import { builtInQuickActions, PRESET_IDS } from '../../../src/protocol/quick-action-presets';
import { resolveQuickActions } from '../../../src/protocol/quick-action-registry';
import { exportQuickActions, importQuickActions } from '../../../src/protocol/quick-action-transfer';
import { customActionSchema, type CustomAction } from '../../../src/protocol/quick-actions';
import { I18nContext, translator, type Locale } from '../../../src/shared/i18n';
import { defaultSettings, type Settings } from '../../../src/shared/settings';

let saved: Settings;

function Harness({ locale, initial }: { locale: Locale; initial: Settings }) {
  const [settings, setSettings] = useState(initial);
  return (
    <I18nContext.Provider value={{ t: translator(locale), locale }}>
      <QuickActionsEditor
        settings={settings}
        update={async (change) => {
          saved = change(saved);
          setSettings(saved);
          return saved;
        }}
      />
    </I18nContext.Provider>
  );
}

function open(locale: Locale = 'en', quickActions?: CustomAction[]) {
  saved = { ...defaultSettings(), quickActions, prefs: { ...defaultSettings().prefs, askOnSelection: true } };
  return render(<Harness locale={locale} initial={saved} />);
}

const custom = (id: string, name: string): CustomAction => customActionSchema.parse({ id, name, triggers: ['selection'], output: 'popover', execution: { kind: 'quick_generate', promptTemplate: 'Do it.' } });
const rows = () => screen.getAllByRole('listitem').filter((item) => item.hasAttribute('data-action-id'));
const row = (id: string) => rows().find((item) => item.getAttribute('data-action-id') === id)!;
const names = () => rows().map((item) => item.querySelector('strong')!.textContent);
const stored = (id: string) => saved.quickActions?.find((action) => action.id === id);
// A field's label also holds its hint, so match on how the label starts.
const field = (label: string) => screen.getByLabelText((text) => text.startsWith(label)) as HTMLInputElement;
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

beforeEach(() => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe('QuickActionsEditor', () => {
  it('lists the built-in actions with Slop Detect pinned, and stores nothing until something changes', () => {
    open();
    expect(names()).toEqual(['Slop Detect', 'Translate', 'Explain', 'Grammar Check & Polish', 'Write a post', 'Memorize', 'Ask in Side Panel']);
    expect(within(row(PRESET_IDS.slopDetect)).getByText('Pinned')).toBeTruthy();
    expect(within(row(PRESET_IDS.slopDetect)).getByText(/Policy check/)).toBeTruthy();
    expect(rows().every((item) => within(item).queryByRole('button', { name: 'Delete' }) === null)).toBe(true);
    expect(saved.quickActions).toBeUndefined();
  });

  it('shows the presets in Vietnamese when that is the interface language', () => {
    open('vi');
    expect(names()).toEqual(['Slop Detect', 'Dịch', 'Giải thích', 'Sửa ngữ pháp & trau chuốt', 'Viết bài đăng', 'Ghi nhớ', 'Hỏi trong Side Panel']);
    expect(screen.getByRole('heading', { name: 'Hành động nhanh' })).toBeTruthy();
  });

  it('turns a preset off and stores only that preset', async () => {
    open();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Turn Translate on or off' }));
    await waitFor(() => expect(stored(PRESET_IDS.translate)?.enabled).toBe(false));
    expect(saved.quickActions).toHaveLength(1);
    expect(row(PRESET_IDS.translate).className).toContain('off');
  });

  it('edits the Slop Detect rules as plain text, then resets the preset', async () => {
    open();
    fireEvent.click(within(row(PRESET_IDS.slopDetect)).getByRole('button', { name: 'Edit' }));
    const rules = field('Conditions, one per line') as unknown as HTMLTextAreaElement;
    expect(rules.value.split('\n')).toHaveLength(7);
    fireEvent.change(rules, { target: { value: `${rules.value}\n- Kết bài bằng lời kêu gọi mua hàng` } });
    fireEvent.change(screen.getByLabelText('Weight of “Kết bài bằng lời kêu gọi mua hàng”'), { target: { value: 'high' } });
    save();

    await waitFor(() => expect(stored(PRESET_IDS.slopDetect)).toBeDefined());
    const execution = stored(PRESET_IDS.slopDetect)!.execution;
    if (execution.kind !== 'policy_decision') throw new Error('not a policy');
    expect(execution.rules).toHaveLength(8);
    expect(execution.rules!.at(-1)).toEqual({ id: 'r8', text: 'Kết bài bằng lời kêu gọi mua hàng', weight: 'high' });
    // The untouched rules kept their built-in weights.
    expect(execution.rules!.slice(0, 7).map((rule) => rule.weight)).toEqual(['medium', 'medium', 'high', 'high', 'medium', 'medium', 'low']);
    expect(screen.queryByRole('form')).toBeNull();

    fireEvent.click(within(row(PRESET_IDS.slopDetect)).getByRole('button', { name: 'Reset' }));
    await waitFor(() => expect(saved.quickActions).toEqual([]));
  });

  it('refuses verdict limits that do not rise to 100 and says so', () => {
    open();
    fireEvent.click(within(row(PRESET_IDS.slopDetect)).getByRole('button', { name: 'Edit' }));
    const limits = screen.getAllByLabelText('Up to %') as HTMLInputElement[];
    expect(limits.map((input) => input.value)).toEqual(['30', '65', '100']);
    fireEvent.change(limits[2]!, { target: { value: '90' } });
    save();
    expect(screen.getByRole('alert').textContent).toContain('Verdict percentages must rise, and the last one must be 100.');
    expect(saved.quickActions).toBeUndefined();

    fireEvent.change(screen.getAllByLabelText('Up to %')[2]!, { target: { value: '100' } });
    fireEvent.change(screen.getAllByLabelText('Label')[1]!, { target: { value: 'Unsure' } });
    fireEvent.change(screen.getAllByLabelText('Colour')[1]!, { target: { value: 'neutral' } });
    save();
    const execution = stored(PRESET_IDS.slopDetect)!.execution;
    expect(execution).toMatchObject({ verdicts: [{ maxPercent: 30 }, { maxPercent: 65, label: 'Unsure', tone: 'neutral' }, { maxPercent: 100 }] });
  });

  it('creates a custom action with an option inserted by its chip, then deletes it', async () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: /New action/ }));
    save();
    expect(screen.getByRole('alert').textContent).toContain('Check these fields: Name, Instruction');
    expect(saved.quickActions).toBeUndefined();

    fireEvent.change(field('Name'), { target: { value: 'Summarise' } });
    fireEvent.change(field('Instruction'), { target: { value: 'Summarise in ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add option' }));
    fireEvent.change(field('Key'), { target: { value: 'Length!' } });
    fireEvent.change(field('Label'), { target: { value: 'Length' } });
    fireEvent.change(field('Choices, comma separated'), { target: { value: 'one line, a paragraph' } });
    fireEvent.click(screen.getByRole('button', { name: '{{param.length}}' }));
    expect(field('Instruction').value).toBe('Summarise in {{param.length}}');
    fireEvent.click(screen.getByRole('checkbox', { name: 'The whole page' }));
    save();

    await waitFor(() => expect(names().at(-1)).toBe('Summarise'));
    const created = saved.quickActions!.at(-1)!;
    expect(created).toMatchObject({
      name: 'Summarise',
      order: 7,
      triggers: ['selection', 'page'],
      output: 'popover',
      execution: { kind: 'quick_generate', promptTemplate: 'Summarise in {{param.length}}', params: [{ key: 'length', label: 'Length', options: ['one line', 'a paragraph'], default: 'one line' }] },
    });
    expect(created.id).toMatch(/^qa_/);
    expect(saved.quickActions).toHaveLength(1);

    fireEvent.click(within(row(created.id)).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(saved.quickActions).toEqual([]));
    expect(names()).toHaveLength(7);
  });

  it('refuses an instruction that uses an option nobody defined', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: /New action/ }));
    fireEvent.change(field('Name'), { target: { value: 'Translate again' } });
    fireEvent.change(field('Instruction'), { target: { value: 'Translate into {{param.lang}}' } });
    save();
    expect(screen.getByRole('alert').textContent).toContain('The instruction uses an option that is not defined below.');
    expect(saved.quickActions).toBeUndefined();
  });

  it('builds a direct decision action and limits it to named sites', async () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: /New action/ }));
    fireEvent.change(field('Name'), { target: { value: 'Spam check' } });
    fireEvent.change(field('What it does'), { target: { value: 'decision' } });
    expect((field('Show the result') as unknown as HTMLSelectElement).value).toBe('badge');
    fireEvent.click(screen.getByRole('button', { name: 'Add question' }));
    fireEvent.change(field('Question'), { target: { value: 'Is this spam?' } });
    fireEvent.change(field('Yes means'), { target: { value: 'It is unsolicited promotion.' } });
    fireEvent.change(field('No means'), { target: { value: 'It is anything else.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add question' }));
    fireEvent.change(screen.getAllByLabelText('Id')[1]!, { target: { value: 'q1' } });
    save();
    // Said next to the questions and again at the Save button.
    expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual(['Two questions share the same id.', 'Two questions share the same id.']);
    expect(saved.quickActions).toBeUndefined();

    fireEvent.change(screen.getAllByLabelText('Id')[1]!, { target: { value: 'tone' } });
    fireEvent.change(screen.getAllByLabelText('Type')[1]!, { target: { value: 'choice' } });
    fireEvent.change(screen.getAllByLabelText('Question')[1]!, { target: { value: 'Which tone?' } });
    fireEvent.change(field('Options, one per line'), { target: { value: 'calm\nangry\n' } });
    fireEvent.change(field('Websites'), { target: { value: 'only' } });
    fireEvent.change(field('Host names, one per line'), { target: { value: 'https://WWW.Example.com/feed\n*.facebook.com\n' } });
    save();

    await waitFor(() => expect(saved.quickActions).toHaveLength(1));
    expect(saved.quickActions![0]).toMatchObject({
      name: 'Spam check',
      output: 'badge',
      siteFilter: { mode: 'only', hosts: ['www.example.com', '*.facebook.com'] },
      execution: {
        kind: 'decision',
        questions: {
          q1: { type: 'noul', instructions: 'Is this spam?', criteria: { true: 'It is unsolicited promotion.', false: 'It is anything else.' } },
          tone: { type: 'choice', instructions: 'Which tone?', criteria: ['calm', 'angry'] },
        },
      },
    });
  });

  it('moves an action and keeps the new order', async () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Move Translate up' }));
    await waitFor(() => expect(names().slice(0, 2)).toEqual(['Translate', 'Slop Detect']));
    expect(resolveQuickActions(saved.quickActions, 'en').map((action) => action.id).slice(0, 2)).toEqual([PRESET_IDS.translate, PRESET_IDS.slopDetect]);
    expect((screen.getByRole('button', { name: 'Move Translate up' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('restores every preset and keeps custom actions', async () => {
    const edited = builtInQuickActions('en').map((action) => (action.id === PRESET_IDS.explain ? { ...action, name: 'ELI5', enabled: false } : action));
    open('en', [edited[2]!, { ...custom('qa_mine', 'Mine'), order: 7 }]);
    expect(names()).toContain('ELI5');
    fireEvent.click(screen.getByRole('button', { name: 'Restore presets' }));
    await waitFor(() => expect(names()).toEqual(['Slop Detect', 'Translate', 'Explain', 'Grammar Check & Polish', 'Write a post', 'Memorize', 'Ask in Side Panel', 'Mine']));
    expect(saved.quickActions!.map((action) => action.id)).toEqual(['qa_mine']);
  });

  it('exports the whole list as a file that imports again', () => {
    let blob: Blob | undefined;
    const createObjectURL = vi.fn((value: Blob) => {
      blob = value;
      return 'blob:quick-actions';
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe(EXPORT_FILE_NAME);
    });
    open('en', [{ ...custom('qa_mine', 'Mine'), order: 7 }]);
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    expect(click).toHaveBeenCalledOnce();
    expect(blob?.type).toBe('application/json');
    expect(screen.getByRole('status').textContent).toBe('Exported 8 actions.');
    vi.unstubAllGlobals();
  });

  it('says why when the list is too large to export, instead of failing silently', () => {
    const createObjectURL = vi.fn(() => 'blob:quick-actions');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    // Each prompt fits the schema, but Vietnamese diacritics take three bytes each in the file.
    const promptTemplate = 'ế'.repeat(4000);
    const large = Array.from({ length: 12 }, (_, index) => customActionSchema.parse({ id: `qa_big${index}`, name: `Big ${index}`, order: 7 + index, triggers: ['selection'], output: 'popover', execution: { kind: 'quick_generate', promptTemplate } }));
    expect(() => exportQuickActions(resolveQuickActions(large, 'vi'))).toThrow(RangeError);
    open('vi', large);
    fireEvent.click(screen.getByRole('button', { name: 'Xuất' }));
    expect(screen.getByRole('alert').textContent).toBe('Các hành động này cộng lại lớn hơn 128 KiB nên không xuất được. Hãy rút gọn hoặc xoá bớt hành động rồi xuất lại.');
    expect(screen.queryByRole('status')).toBeNull();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('imports a file, replacing known actions and adding new ones', async () => {
    open('en', [{ ...custom('qa_mine', 'Mine'), order: 7 }]);
    const json = exportQuickActions([{ ...custom('qa_mine', 'Mine, renamed'), order: 0 }, { ...custom('qa_new', 'Brand new'), order: 1 }]);
    fireEvent.change(screen.getByLabelText('Import', { selector: 'input' }), { target: { files: [new File([json], 'actions.json', { type: 'application/json' })] } });
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Imported: 1 new, 1 replaced.'));
    expect(names().slice(-2)).toEqual(['Mine, renamed', 'Brand new']);
    expect(saved.quickActions!.map((action) => [action.id, action.order])).toEqual([['qa_mine', 7], ['qa_new', 8]]);
  });

  it('refuses a file that is not a valid export and changes nothing', async () => {
    open();
    const upload = (text: string) => fireEvent.change(screen.getByLabelText('Import', { selector: 'input' }), { target: { files: [new File([text], 'actions.json')] } });
    upload('{"profiles":[]}');
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('That file is not a Dewee quick actions export.'));
    const withCode = JSON.stringify({ format: 'dewee.quick-actions', version: 1, actions: [{ ...custom('qa_x', 'X'), script: 'alert(1)' }] });
    expect(importQuickActions(withCode).ok).toBe(false);
    upload(withCode);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('An action in the file is not valid (actions.0).'));
    upload('x'.repeat(128 * 1024 + 1));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('That file is larger than 128 KiB.'));
    expect(saved.quickActions).toBeUndefined();
    expect(names()).toHaveLength(7);
  });
});
