import { mountAskPill, placeButton, selectedText, type AskPill, type PillTarget } from '../../../src/ask/ask-pill';

function select(node: Node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  document.dispatchEvent(new Event('selectionchange'));
}
function clearSelection() {
  document.getSelection()!.removeAllRanges();
  document.dispatchEvent(new Event('selectionchange'));
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const release = (target: EventTarget = document) => {
  // Chrome sends both for one release of the mouse button.
  target.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, composed: true }));
  target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, composed: true }));
};
const press = (target: EventTarget) => {
  target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, composed: true }));
  target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
};

/** jsdom cannot make trusted events; a click with detail 1 stands in for one a person made. */
const byPerson = (event: Event) => (event as MouseEvent).detail === 1;
function personClick(button: HTMLButtonElement) {
  button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
}

const PAGE =
  '<p id="text">Dewee runs agents.</p><p id="other">Another paragraph.</p><input id="field" value="hello there"><input id="pw" type="password" value="hunter2">' +
  '<div id="edit" contenteditable="true">draft</div><div id="upper" contenteditable="TRUE"><span id="inner">note</span></div>';

describe('Ask Dewee pill', () => {
  let mounted: AskPill | undefined;
  let ran: PillTarget[];
  let menus: Array<{ target: PillTarget; at: { top: number; left: number } }>;
  let editable: boolean;
  const pill = () => mounted!.button.parentElement!;
  const shown = () => !pill().hidden;

  beforeAll(() => {
    // jsdom has no layout.
    Range.prototype.getBoundingClientRect ??= () => new DOMRect(100, 100, 50, 20);
  });
  beforeEach(() => {
    document.body.innerHTML = PAGE;
    ran = [];
    menus = [];
    editable = false;
    mounted = mountAskPill(document, {
      label: (target) => (target.kind === 'editable' ? 'Improve' : 'Ask Dewee'),
      onRun: (target) => ran.push(target),
      onMenu: (target, at) => menus.push({ target, at }),
      menuLabel: () => 'More actions',
      byPerson,
      editable: () => editable,
    });
  });
  afterEach(() => {
    mounted?.dispose();
    mounted = undefined;
    document.getSelection()?.removeAllRanges();
  });

  async function showForText(id = 'text') {
    select(document.getElementById(id)!);
    release();
    await flush();
    expect(shown()).toBe(true);
  }

  it('shows two halves after a selection and runs the default action once per real click', async () => {
    await showForText();
    expect(mounted!.button.textContent).toBe('Ask Dewee');
    expect(mounted!.more.getAttribute('aria-label')).toBe('More actions');
    expect(mounted!.more.getAttribute('aria-haspopup')).toBe('menu');

    mounted!.button.click();
    expect(ran).toEqual([]);
    personClick(mounted!.button);
    personClick(mounted!.button);
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ kind: 'selection', text: 'Dewee runs agents.' });
    expect(shown()).toBe(false);
  });

  it('shows after a quick double click whose selectionchange arrives only after the release', async () => {
    const text = document.getElementById('text')!;
    press(text);
    // The browser has selected the word, but has not delivered the event yet.
    const range = document.createRange();
    range.selectNodeContents(text);
    document.getSelection()!.addRange(range);
    release(text);
    await flush();
    expect(shown()).toBe(true);
    document.dispatchEvent(new Event('selectionchange'));

    // A later press that leaves that selection alone still dismisses it for good.
    press(document.getElementById('other')!);
    release(document.getElementById('other')!);
    await flush();
    expect(shown()).toBe(false);
  });

  it('opens the menu from the right half, where the pill was', async () => {
    await showForText();
    mounted!.more.click();
    expect(menus).toEqual([]);
    personClick(mounted!.more);
    expect(menus).toHaveLength(1);
    expect(menus[0]!.target).toMatchObject({ kind: 'selection', text: 'Dewee runs agents.' });
    expect(menus[0]!.at).toEqual({ top: expect.any(Number), left: expect.any(Number) });
    expect(ran).toEqual([]);
    expect(shown()).toBe(false);
  });

  it('keeps its UI in a closed shadow root', async () => {
    await showForText();
    const host = document.querySelector('dewee-ask')!;
    expect(host.shadowRoot).toBeNull();
    expect(host.textContent).toBe('');
  });

  describe('dismissal', () => {
    it('stays hidden after a click outside that leaves the selection in place', async () => {
      await showForText();
      // A page that keeps the selection on click: no selectionchange follows the press.
      press(document.getElementById('other')!);
      expect(shown()).toBe(false);
      release(document.getElementById('other')!);
      await flush();
      expect(document.getSelection()!.isCollapsed).toBe(false);
      expect(shown()).toBe(false);
    });

    it('stays hidden after a click outside that clears the selection', async () => {
      await showForText();
      press(document.body);
      clearSelection();
      release(document.body);
      await flush();
      expect(shown()).toBe(false);
    });

    it('shows again for a new selection made by dragging', async () => {
      await showForText();
      press(document.getElementById('other')!);
      expect(shown()).toBe(false);
      select(document.getElementById('other')!);
      release(document.getElementById('other')!);
      await flush();
      expect(shown()).toBe(true);
      personClick(mounted!.button);
      expect(ran[0]).toMatchObject({ text: 'Another paragraph.' });
    });

    it('hides on a press outside even when the page stops it on the document', async () => {
      await showForText();
      const stop = (e: Event) => e.stopImmediatePropagation();
      document.addEventListener('mousedown', stop, true);
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      document.removeEventListener('mousedown', stop, true);
      expect(shown()).toBe(false);
    });

    it('hides when the selection is cleared without a click it can see', async () => {
      await showForText();
      clearSelection();
      expect(shown()).toBe(false);
    });

    it('follows a selection made with the keyboard and hides on Escape', async () => {
      select(document.getElementById('text')!);
      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', shiftKey: true, bubbles: true }));
      await flush();
      expect(shown()).toBe(true);

      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Escape', bubbles: true }));
      expect(shown()).toBe(false);
      // Another key with the same selection does not bring it back.
      document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }));
      await flush();
      expect(shown()).toBe(false);
    });

    it('never comes back from a pending look after a press, a scroll or dispose', async () => {
      select(document.getElementById('text')!);
      release();
      press(document.body);
      await flush();
      expect(shown()).toBe(false);

      select(document.getElementById('text')!);
      release();
      window.dispatchEvent(new Event('scroll'));
      await flush();
      expect(shown()).toBe(false);

      select(document.getElementById('text')!);
      release();
      const host = document.querySelector('dewee-ask');
      mounted!.dispose();
      mounted = undefined;
      await flush();
      expect(host === null || !host.isConnected).toBe(true);
      expect(document.querySelector('dewee-ask')).toBeNull();
    });

    it('survives rapid clicks without showing for a selection that did not change', async () => {
      await showForText();
      for (let i = 0; i < 5; i += 1) {
        press(document.body);
        release(document.body);
      }
      await flush();
      expect(shown()).toBe(false);
    });

    it('hides when the page scrolls or the window loses focus', async () => {
      await showForText();
      window.dispatchEvent(new Event('scroll'));
      expect(shown()).toBe(false);
      await showForText('other');
      window.dispatchEvent(new Event('blur'));
      expect(shown()).toBe(false);
    });
  });

  describe('text fields', () => {
    it('ignores selections inside form fields and editable areas by default', async () => {
      select(document.getElementById('edit')!);
      expect(selectedText(document)).toBeNull();
      release();
      await flush();
      expect(shown()).toBe(false);
      personClick(mounted!.button);
      expect(ran).toEqual([]);
    });

    it('ignores editable areas in any case and text selected while a field has focus', () => {
      select(document.getElementById('inner')!);
      expect(selectedText(document)).toBeNull();

      // Chrome anchors a selection inside an input at the field's parent; focus gives it away.
      select(document.getElementById('text')!);
      document.getElementById('field')!.focus();
      expect(selectedText(document)).toBeNull();
    });

    it('offers the pill in a text field only when that is turned on, without reading the field', async () => {
      const field = document.getElementById('field') as HTMLInputElement;
      field.focus();
      release(field);
      await flush();
      expect(shown()).toBe(false);

      editable = true;
      release(field);
      await flush();
      expect(shown()).toBe(true);
      expect(mounted!.button.textContent).toBe('Improve');
      personClick(mounted!.button);
      expect(ran).toHaveLength(1);
      expect(ran[0]!.kind).toBe('editable');
      expect(JSON.stringify(ran[0], (key, value) => (key === 'field' ? undefined : value))).not.toContain('hello there');
    });

    it('never offers the pill in a password field or an empty field', async () => {
      editable = true;
      const password = document.getElementById('pw') as HTMLInputElement;
      password.focus();
      release(password);
      await flush();
      expect(shown()).toBe(false);

      const field = document.getElementById('field') as HTMLInputElement;
      field.value = '';
      field.focus();
      release(field);
      await flush();
      expect(shown()).toBe(false);
    });

    it('hides when the person types', async () => {
      editable = true;
      const field = document.getElementById('field') as HTMLInputElement;
      field.focus();
      release(field);
      await flush();
      expect(shown()).toBe(true);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      expect(shown()).toBe(false);
    });
  });

  it('removes its element and listeners on dispose', async () => {
    await showForText();
    expect(document.querySelector('dewee-ask')).not.toBeNull();
    mounted!.dispose();
    mounted = undefined;
    expect(document.querySelector('dewee-ask')).toBeNull();
    select(document.getElementById('text')!);
    release();
    await flush();
    expect(document.querySelector('dewee-ask')).toBeNull();
  });
});

describe('Ask Dewee pill defaults', () => {
  it('ignores a click made by page script on either half', async () => {
    document.body.innerHTML = '<p id="text">Dewee runs agents.</p>';
    let presses = 0;
    const mounted = mountAskPill(document, { label: () => 'Ask Dewee', onRun: () => (presses += 1), onMenu: () => (presses += 1) });
    select(document.getElementById('text')!);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    await flush();
    mounted.button.click();
    mounted.more.click();
    expect(presses).toBe(0);
    mounted.dispose();
    document.getSelection()?.removeAllRanges();
  });
});

describe('placeButton', () => {
  const rect = { top: 300, bottom: 320, left: 400, right: 600 };
  const view = { width: 1200, height: 800 };
  it('puts the pill on the chosen side of the selection', () => {
    expect(placeButton(rect, 'top', view).top).toBeLessThan(rect.top);
    expect(placeButton(rect, 'bottom', view).top).toBeGreaterThan(rect.bottom);
    expect(placeButton(rect, 'left', view).left).toBeLessThan(rect.left);
    expect(placeButton(rect, 'right', view).left).toBeGreaterThan(rect.right);
  });
  it('keeps every placement inside the viewport', () => {
    const edge = { top: 2, bottom: 14, left: 2, right: 20 };
    for (const p of ['auto', 'top', 'bottom', 'left', 'right'] as const) {
      const at = placeButton(edge, p, { width: 300, height: 200 });
      expect(at.top).toBeGreaterThanOrEqual(8);
      expect(at.left).toBeGreaterThanOrEqual(8);
    }
  });
});
