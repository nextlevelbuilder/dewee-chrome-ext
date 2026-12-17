import { askStrings } from '@/ask/ask-strings';
import { openResultPopover, type PopoverOptions, type ResultPopover } from '@/ask/result-popover';
import { buttonNamed, byPerson, frame, personClick, personKey, trackShadowRoots } from './ask-test-helpers';

const strings = askStrings('en');

describe('result popover', () => {
  let shadows: ReturnType<typeof trackShadowRoots>;
  let popover: ResultPopover | undefined;
  let calls: Record<'stop' | 'retry' | 'sidePanel' | 'write' | 'undo' | 'confirm' | 'close', unknown[][]>;
  let writeOk: boolean;

  const open = (patch: Partial<PopoverOptions> = {}) => {
    calls = { stop: [], retry: [], sidePanel: [], write: [], undo: [], confirm: [], close: [] };
    writeOk = true;
    popover = openResultPopover(document, {
      at: { top: 20, left: 20 },
      title: 'Translate',
      strings,
      editable: false,
      byPerson,
      onStop: () => calls.stop.push([]),
      onRetry: () => calls.retry.push([]),
      onSidePanel: () => calls.sidePanel.push([]),
      onWrite: (...args) => (calls.write.push(args), writeOk),
      onUndo: () => (calls.undo.push([]), true),
      onConfirmGuard: () => calls.confirm.push([]),
      onClose: () => calls.close.push([]),
      ...patch,
    });
    return shadows.root('dewee-ask-result');
  };
  const body = (root: ShadowRoot) => root.querySelector('.body') as HTMLElement;
  const shownButtons = (root: ShadowRoot) => [...root.querySelectorAll<HTMLButtonElement>('.actions button')].filter((el) => !el.hidden).map((el) => el.textContent);

  beforeEach(() => {
    document.body.innerHTML = '';
    shadows = trackShadowRoots();
  });
  afterEach(() => {
    popover?.close();
    popover = undefined;
    shadows.restore();
    vi.unstubAllGlobals();
  });

  it('opens in a closed shadow root, showing that it is working and how to stop', () => {
    const root = open();
    expect(shadows.modes).toEqual(['closed']);
    expect(popover!.host.shadowRoot).toBeNull();
    expect(root.querySelector('[role="dialog"]')!.getAttribute('aria-label')).toBe('Translate');
    expect(body(root).textContent).toBe('Working…');
    expect(shownButtons(root)).toEqual(['Stop']);
    personClick(buttonNamed(root, 'Stop'));
    expect(calls.stop).toHaveLength(1);
  });

  it('offers one Replace for a selection kept in a field, writing over the selection only', async () => {
    const root = open({ editable: true, selectionOnly: true });
    popover!.complete('Hello');
    expect(shownButtons(root)).toEqual(['Replace', 'Copy', 'Retry', 'Continue in the side panel']);
    personClick(buttonNamed(root, 'Replace'));
    expect(calls.write).toEqual([['replace_selection', 'Hello']]);
  });

  it('moves with the title bar when the person drags it, staying inside the window', () => {
    const root = open();
    const box = root.querySelector('.result') as HTMLElement;
    const bar = root.querySelector('.bar') as HTMLElement;
    const pointer = (type: string, x: number, y: number, target: EventTarget = document) =>
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true, detail: 1, button: 0, clientX: x, clientY: y }));
    pointer('pointerdown', 50, 50, bar);
    pointer('pointermove', 150, 90);
    pointer('pointerup', 150, 90);
    expect(box.style.left).toBe(`${20 + 100}px`);
    expect(box.style.top).toBe(`${20 + 40}px`);
    pointer('pointermove', 400, 400);
    expect(box.style.left).toBe('120px');
    pointer('pointerdown', 0, 0, bar);
    pointer('pointermove', 0, 100000);
    expect(parseInt(box.style.top, 10)).toBeLessThan(window.innerHeight);
  });

  it('streams Markdown into the body and offers Copy, Retry and the side panel when done', async () => {
    const root = open();
    popover!.append('# Title\n\nSome **bold');
    popover!.append('** text');
    await frame();
    expect(body(root).querySelector('h1')!.textContent).toBe('Title');
    expect(body(root).querySelector('strong')!.textContent).toBe('bold');
    popover!.complete('# Title\n\nSome **bold** text and `code`');
    expect(body(root).querySelector('code')!.textContent).toBe('code');
    expect(popover!.text()).toBe('# Title\n\nSome **bold** text and `code`');
    expect(shownButtons(root)).toEqual(['Copy', 'Retry', 'Continue in the side panel']);
    personClick(buttonNamed(root, 'Retry'));
    personClick(buttonNamed(root, 'Continue in the side panel'));
    expect([calls.retry.length, calls.sidePanel.length]).toEqual([1, 1]);
  });

  it('never runs or loads anything a model wrote', () => {
    const root = open();
    const attack = [
      '<img src="https://evil.example/beacon.png" onerror="window.pwned = 1">',
      '<script>window.pwned = 1</script>',
      '<iframe src="https://evil.example"></iframe>',
      '<svg onload="window.pwned = 1"><a xlink:href="javascript:alert(1)">x</a></svg>',
      '<style>.body { display: none }</style>',
      '<form action="https://evil.example"><input name="password"><button>Sign in</button></form>',
      '<a href="javascript:alert(1)" onclick="window.pwned = 1">click</a>',
      '<a href="https://example.com/ok">fine</a>',
      '![beacon](https://evil.example/t.gif)',
      '<div style="position:fixed;inset:0" data-x="1">overlay</div>',
    ].join('\n\n');
    popover!.complete(attack);
    const html = body(root).innerHTML;
    expect(body(root).querySelector('img, script, iframe, svg, style, form, input, button, div[style]')).toBeNull();
    expect(html).not.toMatch(/onerror|onload|onclick|javascript:|evil\.example|style=|data-x/i);
    expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
    const links = [...body(root).querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual([null, 'https://example.com/ok']);
    expect(links[1]!.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(links[1]!.getAttribute('target')).toBe('_blank');
  });

  it('shows the title, notes and errors as text', () => {
    const root = open({ title: '<img src=x onerror=alert(1)>' });
    popover!.note('<b>note</b>');
    popover!.fail('<script>alert(1)</script>');
    expect(root.querySelector('img, script, b')).toBeNull();
    expect(root.querySelector('.title')!.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(root.querySelector('.notice')!.textContent).toBe('<b>note</b>');
    expect(root.querySelector('.error')!.textContent).toBe('<script>alert(1)</script>');
  });

  it('copies the plain answer on a real press', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const root = open();
    popover!.complete('The **answer**');
    buttonNamed(root, 'Copy').click();
    expect(writeText).not.toHaveBeenCalled();
    personClick(buttonNamed(root, 'Copy'));
    expect(writeText).toHaveBeenCalledWith('The **answer**');
    await vi.waitFor(() => expect(buttonNamed(root, 'Copied')).toBeDefined());
  });

  it('says when a run failed or was stopped, and keeps what had arrived', async () => {
    const failed = open();
    popover!.fail('Could not reach Dewee.');
    expect(body(failed).querySelector('.error')!.textContent).toBe('Could not reach Dewee.');
    expect(shownButtons(failed)).toEqual(['Retry', 'Continue in the side panel']);
    popover!.close();

    const stopped = open();
    popover!.append('Half an answer');
    popover!.stopped();
    expect(body(stopped).textContent).toContain('Half an answer');
    expect(body(stopped).textContent).toContain('Stopped.');
    expect(shownButtons(stopped)).toEqual(['Copy', 'Retry', 'Continue in the side panel']);
    popover!.close();

    const empty = open();
    popover!.stopped();
    expect(body(empty).textContent).toBe('Stopped.');
    expect(shownButtons(empty)).toEqual(['Retry', 'Continue in the side panel']);
  });

  it('tells the person when the run went out as a chat message', () => {
    const root = open();
    popover!.started(false);
    expect((root.querySelector('.notice') as HTMLElement).hidden).toBe(true);
    popover!.started(true);
    expect(root.querySelector('.notice')!.textContent).toBe(strings.viaChat);
  });

  describe('in a text field', () => {
    it('changes the text only on Replace or Insert, then offers Undo', () => {
      const root = open({ editable: true });
      expect(shownButtons(root)).toEqual(['Stop']);
      popover!.complete('Better text');
      expect(shownButtons(root)).toEqual(['Replace selection', 'Replace all', 'Insert below', 'Copy', 'Retry', 'Continue in the side panel']);
      expect(calls.write).toEqual([]);

      buttonNamed(root, 'Replace all').click();
      expect(calls.write).toEqual([]);
      personClick(buttonNamed(root, 'Replace selection'));
      personClick(buttonNamed(root, 'Replace all'));
      personClick(buttonNamed(root, 'Insert below'));
      expect(calls.write).toEqual([
        ['replace_selection', 'Better text'],
        ['replace_all', 'Better text'],
        ['insert_after', 'Better text'],
      ]);
      expect(root.querySelector('.notice')!.textContent).toBe('Text replaced.');
      expect(buttonNamed(root, 'Undo').hidden).toBe(false);
      personClick(buttonNamed(root, 'Undo'));
      expect(calls.undo).toHaveLength(1);
      expect(buttonNamed(root, 'Undo').hidden).toBe(true);
      expect(root.querySelector('.notice')!.textContent).toBe('Change undone.');
    });

    it('says so when the field refused the text, and offers no Undo', () => {
      const root = open({ editable: true });
      popover!.complete('Better text');
      writeOk = false;
      personClick(buttonNamed(root, 'Replace all'));
      expect(root.querySelector('.notice')!.textContent).toBe(strings.writeFailed);
      expect(buttonNamed(root, 'Undo').hidden).toBe(true);
    });

    it('offers no write for an empty answer, and keeps the field focused while pressed', () => {
      const root = open({ editable: true });
      popover!.complete('');
      expect(shownButtons(root)).toEqual(['Retry', 'Continue in the side panel']);
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true });
      root.querySelector('.actions')!.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    });
  });

  describe('prompt-injection warning', () => {
    it('shows nothing for clean or skipped content', () => {
      const root = open();
      popover!.guard('clean', false);
      popover!.guard('skipped', false);
      expect((root.querySelector('.banner') as HTMLElement).hidden).toBe(true);
    });

    it('warns about suspicious content and asks before continuing when the server requires it', () => {
      const root = open();
      popover!.guard('suspicious', false);
      const banner = root.querySelector('.banner') as HTMLElement;
      expect(banner.hidden).toBe(false);
      expect(banner.getAttribute('role')).toBe('alert');
      expect(banner.textContent).toBe(strings.guardSuspicious);

      popover!.guard('malicious', true);
      expect(banner.classList.contains('malicious')).toBe(true);
      expect(banner.textContent).toContain(strings.guardMalicious);
      buttonNamed(banner, 'Continue anyway').click();
      expect(calls.confirm).toEqual([]);
      personClick(buttonNamed(banner, 'Continue anyway'));
      expect(calls.confirm).toHaveLength(1);
      expect(banner.hidden).toBe(true);
    });

    it('closes on Cancel', () => {
      const root = open();
      popover!.guard('malicious', true);
      personClick(buttonNamed(root.querySelector('.banner')!, 'Cancel'));
      expect(document.querySelector('dewee-ask-result')).toBeNull();
      expect(calls.close).toHaveLength(1);
      expect(calls.confirm).toEqual([]);
    });
  });

  it('closes once, on the close button or Escape, and drops late output', async () => {
    const root = open();
    personKey(root.querySelector('.ui')!, 'Escape');
    expect(document.querySelector('dewee-ask-result')).toBeNull();
    popover!.append('late');
    popover!.close();
    await frame();
    expect(calls.close).toHaveLength(1);

    const again = open();
    buttonNamed(again, 'Close').click();
    expect(document.querySelector('dewee-ask-result')).not.toBeNull();
    personClick(buttonNamed(again, 'Close'));
    expect(document.querySelector('dewee-ask-result')).toBeNull();
  });
});
