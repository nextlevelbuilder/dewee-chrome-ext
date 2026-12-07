import { openActionDropdown, type ActionDropdown, type DropdownOptions } from '@/ask/action-dropdown';
import { askStrings } from '@/ask/ask-strings';
import { toMediaChoices } from '@/ask/media-chips';
import type { MediaItem } from '@/ask/media-extractor';
import { buttonNamed, byPerson, pageAction, personClick, personKey, trackShadowRoots } from './ask-test-helpers';

const strings = askStrings('en');
const ACTIONS = [
  pageAction('translate', { name: 'Translate', icon: 'translate', params: [{ key: 'lang', label: 'Language', options: ['Vietnamese', 'English'], default: 'Vietnamese' }] }),
  pageAction('explain', { name: 'Explain' }),
  pageAction('grammar', { name: 'Fix grammar', params: [{ key: 'tone', label: 'Tone', default: 'neutral' }] }),
];
const media = (patch: Partial<MediaItem> = {}): MediaItem => ({ kind: 'image', source: 'img', rawUrl: 'https://cdn.example/a.png?sig=SECRET', cleanUrl: 'https://cdn.example/a.png', signed: true, ...patch }) as MediaItem;

describe('action dropdown', () => {
  let shadows: ReturnType<typeof trackShadowRoots>;
  let menu: ActionDropdown | undefined;
  let calls: Record<string, unknown[][]>;

  const open = (patch: Partial<DropdownOptions> = {}) => {
    calls = { run: [], prompt: [], inspect: [], sidePanel: [], customize: [], dismiss: [] };
    menu = openActionDropdown(document, {
      at: { top: 40, left: 40 },
      actions: ACTIONS,
      strings,
      media: [],
      byPerson,
      onRun: (...args) => calls.run!.push(args),
      onPrompt: (...args) => calls.prompt!.push(args),
      onInspect: () => calls.inspect!.push([]),
      onSidePanel: () => calls.sidePanel!.push([]),
      onCustomize: () => calls.customize!.push([]),
      onDismiss: () => calls.dismiss!.push([]),
      ...patch,
    });
    return shadows.root('dewee-ask-menu');
  };
  const names = (root: ShadowRoot) => [...root.querySelectorAll('.item .name')].map((el) => el.textContent);
  const search = (root: ShadowRoot) => root.querySelector('input[type="search"]') as HTMLInputElement;
  const filter = (root: ShadowRoot, text: string) => {
    search(root).value = text;
    search(root).dispatchEvent(new Event('input', { bubbles: true }));
  };

  beforeEach(() => {
    document.body.innerHTML = '<p id="text">Page text</p>';
    shadows = trackShadowRoots();
  });
  afterEach(() => {
    menu?.close();
    menu = undefined;
    shadows.restore();
  });

  it('lists the actions in a closed shadow root, with a shortcut hint for the first nine', () => {
    const root = open();
    expect(shadows.modes).toEqual(['closed']);
    expect(menu!.host.shadowRoot).toBeNull();
    expect(names(root)).toEqual(['Translate', 'Explain', 'Fix grammar']);
    expect([...root.querySelectorAll('.item kbd')].map((el) => el.textContent)).toEqual(['Alt+1', 'Alt+2', 'Alt+3']);
    expect(root.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('Ask Dewee');
  });

  it('runs an action on a real press only, with the default parameter values', () => {
    const root = open();
    const item = root.querySelectorAll<HTMLButtonElement>('.item')[0]!;
    item.click();
    expect(calls.run).toEqual([]);
    personClick(item);
    expect(calls.run).toEqual([[ACTIONS[0], { lang: 'Vietnamese' }]]);
    expect(document.querySelector('dewee-ask-menu')).toBeNull();
    expect(calls.dismiss).toEqual([]);
  });

  it('sends the values picked in the inline controls, and runs on Enter inside one', () => {
    const root = open();
    const select = root.querySelector('select') as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual(['Vietnamese', 'English']);
    select.value = 'English';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    personClick(root.querySelectorAll<HTMLButtonElement>('.item')[0]!);
    expect(calls.run).toEqual([[ACTIONS[0], { lang: 'English' }]]);

    const again = open();
    const tone = again.querySelector('.params input') as HTMLInputElement;
    tone.value = 'formal';
    tone.dispatchEvent(new Event('input', { bubbles: true }));
    personKey(tone, 'Enter');
    expect(calls.run).toEqual([[ACTIONS[2], { tone: 'formal' }]]);
  });

  it('filters by name as the person types and says when nothing matches', () => {
    const root = open();
    filter(root, 'ex');
    expect(names(root)).toEqual(['Explain']);
    personKey(search(root), 'Enter');
    expect(calls.run).toEqual([[ACTIONS[1], {}]]);

    const again = open();
    filter(again, 'zzz');
    expect(names(again)).toEqual([]);
    expect(again.querySelector('.empty')!.textContent).toBe('No action matches.');
    personKey(search(again), 'Enter');
    expect(calls.run).toEqual([]);
  });

  it('moves with the arrow keys, runs with Enter and Alt+number, and closes on Escape', () => {
    const root = open();
    personKey(search(root), 'ArrowDown');
    personKey(search(root), 'ArrowDown');
    expect(root.querySelector('li.active .name')!.textContent).toBe('Fix grammar');
    personKey(search(root), 'ArrowDown');
    expect(root.querySelector('li.active .name')!.textContent).toBe('Translate');
    personKey(search(root), 'ArrowUp');
    personKey(search(root), 'Enter');
    expect(calls.run).toEqual([[ACTIONS[2], { tone: 'neutral' }]]);

    const second = open();
    personKey(search(second), '2', { altKey: true });
    expect(calls.run).toEqual([[ACTIONS[1], {}]]);

    const third = open();
    personKey(search(third), 'Escape');
    expect(document.querySelector('dewee-ask-menu')).toBeNull();
    expect(calls.dismiss).toHaveLength(1);
    expect(calls.run).toEqual([]);
  });

  it('ignores keys made by page script and keeps its own keys from the page', () => {
    const root = open();
    const seen = vi.fn();
    document.addEventListener('keydown', seen);
    search(root).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }));
    search(root).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true }));
    document.removeEventListener('keydown', seen);
    expect(calls.run).toEqual([]);
    expect(document.querySelector('dewee-ask-menu')).not.toBeNull();
    expect(seen).not.toHaveBeenCalled();
  });

  it('runs a typed prompt on Enter or Run, never an empty one', () => {
    const root = open();
    const input = root.querySelector('.prompt input') as HTMLInputElement;
    personKey(input, 'Enter');
    personClick(buttonNamed(root, 'Run'));
    expect(calls.prompt).toEqual([]);
    input.value = '  Make it shorter  ';
    personKey(input, 'Enter');
    expect(calls.prompt).toEqual([['Make it shorter']]);
    expect(document.querySelector('dewee-ask-menu')).toBeNull();
  });

  it('offers the tools: inspect, side panel and customize', () => {
    for (const [label, key] of [['Inspect element', 'inspect'], ['Side panel', 'sidePanel'], ['Customize', 'customize']] as const) {
      const root = open();
      buttonNamed(root, label).click();
      expect(calls[key]).toEqual([]);
      personClick(buttonNamed(root, label));
      expect(calls[key]).toHaveLength(1);
      expect(document.querySelector('dewee-ask-menu')).toBeNull();
      expect(calls.dismiss).toEqual([]);
    }
  });

  it('closes on a press outside, even one the page stops, and not on a press inside', () => {
    const root = open();
    root.querySelector('.list')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
    expect(document.querySelector('dewee-ask-menu')).not.toBeNull();
    const stop = (event: Event) => event.stopImmediatePropagation();
    document.addEventListener('mousedown', stop, true);
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    document.removeEventListener('mousedown', stop, true);
    expect(document.querySelector('dewee-ask-menu')).toBeNull();
    expect(calls.dismiss).toHaveLength(1);
  });

  it('shows the element target in words and steps to its parent or child', () => {
    const steps: string[] = [];
    const root = open({
      target: { label: 'article · 420 characters', canExpand: true, canShrink: false },
      onStep(direction) {
        steps.push(direction);
        return { target: { label: 'section · 900 characters', canExpand: false, canShrink: true }, media: toMediaChoices([media()]) };
      },
    });
    expect(root.querySelector('.target .name')!.textContent).toBe('article · 420 characters');
    expect(buttonNamed(root, 'Narrow').disabled).toBe(true);
    personClick(buttonNamed(root, 'Widen'));
    expect(steps).toEqual(['parent']);
    expect(root.querySelector('.target .name')!.textContent).toBe('section · 900 characters');
    expect(buttonNamed(root, 'Widen').disabled).toBe(true);
    expect(buttonNamed(root, 'Media (1)')).toBeDefined();
    expect(document.querySelector('dewee-ask-menu')).not.toBeNull();
  });

  it('hides the target row when the menu is about a selection', () => {
    expect((open().querySelector('.target') as HTMLElement).hidden).toBe(true);
  });

  it('lists found media without the signature and sends the original only if the person ticks it', () => {
    const choices = toMediaChoices([media(), media({ kind: 'video', rawUrl: 'https://cdn.example/v.mp4', cleanUrl: 'https://cdn.example/v.mp4', signed: false })]);
    const root = open({ media: choices });
    personClick(buttonNamed(root, 'Media (2)'));
    const rows = [...root.querySelectorAll('.media li')];
    expect(rows).toHaveLength(2);
    expect(root.querySelector('.media')!.textContent).not.toContain('SECRET');
    expect(rows[0]!.textContent).toContain('Signed URL (token removed)');
    expect(rows[1]!.querySelector('input[type="checkbox"]')).toBeNull();
    const box = rows[0]!.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box.checked).toBe(false);
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    expect(choices[0]!.useRaw).toBe(true);
    expect(document.querySelector('dewee-ask-menu')).not.toBeNull();
  });

  it('shows action names from settings as text, never as markup', () => {
    const root = open({ actions: [pageAction('x', { name: '<img src=x onerror=alert(1)>' })] });
    expect(root.querySelector('img')).toBeNull();
    expect(names(root)).toEqual(['<img src=x onerror=alert(1)>']);
  });
});
