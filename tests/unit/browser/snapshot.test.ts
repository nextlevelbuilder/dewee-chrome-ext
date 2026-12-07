import { pageRun, type PageRequest } from '@/browser/snapshot';

const STATE_KEY = '__deweeBrowserControl';

function origins(): string[] {
  return [location.origin];
}

function snapshot(generation = 1, maxChars = 20_000) {
  const response = pageRun({ op: 'snapshot', origins: origins(), generation, maxChars });
  if (!response.ok || response.op !== 'snapshot') throw new Error(`snapshot failed: ${JSON.stringify(response)}`);
  return response.text;
}

function refOf(text: string, needle: string): string {
  const line = text.split('\n').find((l) => /\[e\d+\]/.test(l) && l.includes(`"${needle}"`));
  const ref = line?.match(/\[(e\d+)\]/)?.[1];
  if (!ref) throw new Error(`no ref for ${needle} in\n${text}`);
  return ref;
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)[STATE_KEY];
  // jsdom has no layout: give every element a box, and let clicks land on their target.
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
  Element.prototype.scrollIntoView = vi.fn();
  document.elementFromPoint = vi.fn(() => null);
  document.title = 'Sign in';
  document.body.innerHTML = `
    <h1>Welcome back</h1>
    <form id="login">
      <label for="email">Email</label><input id="email" type="email" value="ada@example.com">
      <label for="pw">Password</label><input id="pw" type="password" value="hunter2-secret">
      <label for="card">Card number</label><input id="card" autocomplete="cc-number" value="4111111111111111">
      <input type="hidden" name="csrf" value="csrf-token-value">
      <button type="submit" id="go">Sign in</button>
    </form>
    <button style="display:none">Hidden by style</button>
    <button hidden>Hidden attribute</button>
    <div aria-hidden="true"><button>Hidden from AT</button></div>
    <div style="visibility:hidden"><a href="/x">Invisible link</a></div>
    <button id="del" disabled>Delete account</button>
    <p>Plain paragraph text</p>
  `;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('snapshot', () => {
  it('outlines visible elements with refs and roles', () => {
    const text = snapshot();
    expect(text).toContain('heading "Welcome back" level=1');
    expect(text).toMatch(/\[e\d+\] textbox "Email" value="ada@example.com"/);
    expect(text).toMatch(/\[e\d+\] button "Sign in"/);
    expect(text).toMatch(/\[e\d+\] button "Delete account" disabled/);
    expect(text).toContain('text "Plain paragraph text"');
  });

  it('never reads out password, payment or hidden values', () => {
    const text = snapshot();
    expect(text).toMatch(/textbox "Password" type=password value=\[redacted\]/);
    expect(text).toMatch(/textbox "Card number" value=\[redacted\]/);
    expect(text).not.toContain('hunter2-secret');
    expect(text).not.toContain('4111111111111111');
    expect(text).not.toContain('csrf-token-value');
  });

  it('skips hidden and invisible nodes', () => {
    const text = snapshot();
    for (const hidden of ['Hidden by style', 'Hidden attribute', 'Hidden from AT', 'Invisible link']) expect(text).not.toContain(hidden);
  });

  it('keeps refs stable within a generation and starts over in a new one', () => {
    const first = snapshot(1);
    expect(snapshot(1)).toBe(first);
    expect(refOf(snapshot(2), 'Email')).toBe('e1');
  });

  it('caps the output at max_chars', () => {
    document.body.innerHTML = Array.from({ length: 200 }, (_, i) => `<p>Paragraph number ${i} with some words</p>`).join('');
    const text = snapshot(1, 500);
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text.endsWith('(truncated)')).toBe(true);
  });

  it('refuses a page whose origin is not granted', () => {
    expect(pageRun({ op: 'snapshot', origins: ['https://other.example.test'], generation: 1, maxChars: 1000 })).toEqual({ ok: false, code: 'origin_not_granted' });
  });

  it('keeps refs through a large DOM change elsewhere', async () => {
    const go = refOf(snapshot(1), 'Sign in');
    const list = document.createElement('div');
    document.body.append(list);
    for (let i = 0; i < 260; i += 1) list.append(document.createElement('span'));
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars: 1000 })).toMatchObject({ ok: true, op: 'snapshot' });
    expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref: go })).toMatchObject({ ok: true, name: 'Sign in' });
  });

  it('marks refs stale once most of the elements they named are gone', () => {
    snapshot(1);
    document.getElementById('login')?.remove();
    expect(pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars: 1000 })).toEqual({ ok: false, code: 'stale_ref' });
  });
});

describe('actions on refs', () => {
  type RefRequest = Extract<PageRequest, { ref: string }>;
  // Distributes over the union so each op keeps its own fields.
  type WithoutOrigins<T> = T extends unknown ? Omit<T, 'origins'> : never;
  const run = (request: WithoutOrigins<RefRequest>) => pageRun({ ...request, origins: origins() } as PageRequest);

  it('rejects a ref from an older generation', () => {
    const ref = refOf(snapshot(1), 'Email');
    snapshot(2);
    expect(run({ op: 'click', generation: 1, ref })).toEqual({ ok: false, code: 'stale_ref' });
  });

  it('describes a password field as sensitive and refuses to type into it', () => {
    const ref = refOf(snapshot(), 'Password');
    expect(run({ op: 'describe', generation: 1, ref })).toMatchObject({ ok: true, sensitive: true, editable: true });
    expect(run({ op: 'type', generation: 1, ref, text: 'guess', submit: false })).toEqual({ ok: false, code: 'sensitive_field' });
    expect((document.getElementById('pw') as HTMLInputElement).value).toBe('hunter2-secret');
  });

  it('types into a text field with input events', () => {
    const ref = refOf(snapshot(), 'Email');
    const input = document.getElementById('email') as HTMLInputElement;
    const onInput = vi.fn();
    input.addEventListener('input', onInput);
    document.elementFromPoint = vi.fn(() => input);
    expect(run({ op: 'type', generation: 1, ref, text: 'grace@example.com', submit: false })).toEqual({ ok: true, op: 'type', value: 'grace@example.com', submitted: false });
    expect(input.value).toBe('grace@example.com');
    expect(onInput).toHaveBeenCalled();
  });

  describe('rich editors (contenteditable)', () => {
    function editor(): HTMLElement {
      document.body.insertAdjacentHTML('beforeend', '<div id="ed" contenteditable="true" role="textbox" aria-label="Post text"></div>');
      const el = document.getElementById('ed') as HTMLElement;
      // jsdom has no innerText: mirror textContent.
      Object.defineProperty(el, 'innerText', { configurable: true, get: () => el.textContent ?? '' });
      document.elementFromPoint = vi.fn(() => el);
      return el;
    }
    /** An editor like Draft.js: it cancels the native insertion, applies it itself and reports false. */
    function selfHandlingEditor(el: HTMLElement) {
      const exec = vi.fn((command: string, _ui?: boolean, value?: string) => {
        if (command === 'insertText') el.textContent = value ?? '';
        if (command === 'delete') el.textContent = '';
        return false;
      });
      (document as unknown as { execCommand: unknown }).execCommand = exec;
      return exec;
    }

    afterEach(() => {
      delete (document as unknown as { execCommand?: unknown }).execCommand;
    });

    it('does not insert the text twice when the editor applies it and execCommand reports false', () => {
      const el = editor();
      // Like Draft.js: the editor keeps its own state, and a raw DOM edit is read back as new input on top of it.
      let model = '';
      (document as unknown as { execCommand: unknown }).execCommand = vi.fn((command: string, _ui?: boolean, value?: string) => {
        if (command === 'insertText') el.textContent = model = value ?? '';
        return false;
      });
      el.addEventListener('input', () => {
        model += el.textContent ?? '';
        el.textContent = model;
      });
      const ref = refOf(snapshot(), 'Post text');
      expect(run({ op: 'type', generation: 1, ref, text: 'hello world', submit: false })).toEqual({ ok: true, op: 'type', value: 'hello world', submitted: false });
      expect(el.textContent).toBe('hello world');
    });

    it('replaces a doubled insertion once through the editor', () => {
      const el = editor();
      let calls = 0;
      (document as unknown as { execCommand: unknown }).execCommand = vi.fn((command: string, _ui?: boolean, value?: string) => {
        if (command === 'delete') el.textContent = '';
        if (command === 'insertText') el.textContent = (el.textContent ?? '') + (calls++ === 0 ? `${value}${value}` : value);
        return true;
      });
      const ref = refOf(snapshot(), 'Post text');
      run({ op: 'type', generation: 1, ref, text: 'abc', submit: false });
      expect(el.textContent).toBe('abc');
    });

    it('reports a submit on a rich editor without a form as not submitted', () => {
      editor();
      const ref = refOf(snapshot(), 'Post text');
      expect(run({ op: 'type', generation: 1, ref, text: 'reply', submit: true })).toEqual({ ok: true, op: 'type', value: 'reply', submitted: false });
    });

    it('reports a submit as sent when the page clears the editor on Enter', () => {
      const el = editor();
      el.addEventListener('keydown', (event) => {
        if ((event as KeyboardEvent).key === 'Enter') el.textContent = '';
      });
      const ref = refOf(snapshot(), 'Post text');
      expect(run({ op: 'type', generation: 1, ref, text: 'reply', submit: true })).toEqual({ ok: true, op: 'type', value: '', submitted: true });
    });

    it('does not retype text the editor already holds', () => {
      const el = editor();
      el.textContent = 'same';
      const exec = vi.fn((_command: string) => false);
      document.execCommand = exec as unknown as typeof document.execCommand;
      const ref = refOf(snapshot(), 'Post text');
      run({ op: 'type', generation: 1, ref, text: 'same', submit: false });
      expect(exec.mock.calls.filter(([command]) => command === 'delete')).toHaveLength(0);
      expect(el.textContent).toBe('same');
    });

    it('leaves an editor that rewrote the text alone', () => {
      const el = editor();
      const exec = vi.fn((command: string, _ui?: boolean, value?: string) => {
        if (command === 'insertText') el.textContent = (value ?? '').replace(':)', '🙂');
        return true;
      });
      (document as unknown as { execCommand: unknown }).execCommand = exec;
      const ref = refOf(snapshot(), 'Post text');
      expect(run({ op: 'type', generation: 1, ref, text: 'hi :)', submit: false })).toMatchObject({ value: 'hi 🙂' });
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it('does not report a submit that form validation blocks', () => {
      document.body.insertAdjacentHTML('beforeend', '<form id="f"><label for="q">Query</label><input id="q"><input required name="r"></form>');
      const input = document.getElementById('q') as HTMLInputElement;
      document.elementFromPoint = vi.fn(() => input);
      const ref = refOf(snapshot(), 'Query');
      expect(run({ op: 'type', generation: 1, ref, text: 'x', submit: true })).toMatchObject({ submitted: false });
    });

    it('falls back to plain text when the editor did nothing', () => {
      const el = editor();
      const ref = refOf(snapshot(), 'Post text');
      run({ op: 'type', generation: 1, ref, text: 'plain', submit: false });
      expect(el.textContent).toBe('plain');
    });

    it('deletes with Backspace through the editor', () => {
      const el = editor();
      el.textContent = 'abc';
      const exec = selfHandlingEditor(el);
      el.focus();
      expect(pageRun({ op: 'press', origins: origins(), key: 'Backspace' })).toEqual({ ok: true, op: 'press' });
      expect(exec).toHaveBeenCalledWith('delete');
    });
  });

  describe('click or describe', () => {
    const OUTLINE = 'div[aria-hidden="true"][style*="pointer-events"]';
    /** Adds an element with a click listener, makes clicks land on it and returns its ref. */
    function target(html: string, name: string) {
      document.body.insertAdjacentHTML('beforeend', html);
      const el = document.body.lastElementChild as HTMLElement;
      const onClick = vi.fn((event: Event) => event.preventDefault());
      el.addEventListener('click', onClick);
      document.elementFromPoint = vi.fn(() => el);
      return { ref: refOf(snapshot(), name), onClick };
    }

    it('outlines and clicks an element that needs no confirmation, in one call', () => {
      const { ref, onClick } = target('<button type="button">Next</button>', 'Next');
      expect(run({ op: 'clickOrDescribe', generation: 1, ref })).toEqual({ ok: true, op: 'clickOrDescribe', needApproval: false, role: 'button', name: 'Next', sensitive: false, editable: false });
      expect(onClick).toHaveBeenCalledTimes(1);
      expect(document.querySelectorAll(OUTLINE)).toHaveLength(1);
    });

    it('clicks nothing when the person must confirm first, and outlines the element for them', () => {
      const { ref, onClick } = target('<button type="button">Delete account now</button>', 'Delete account now');
      expect(run({ op: 'clickOrDescribe', generation: 1, ref })).toEqual({ ok: true, op: 'clickOrDescribe', needApproval: true, role: 'button', name: 'Delete account now', sensitive: false, editable: false });
      expect(onClick).not.toHaveBeenCalled();
      expect(document.querySelectorAll(OUTLINE)).toHaveLength(1);
      // The click after the answer replaces that outline; there is never more than one.
      expect(run({ op: 'click', generation: 1, ref })).toEqual({ ok: true, op: 'click' });
      expect(onClick).toHaveBeenCalledTimes(1);
      expect(document.querySelectorAll(OUTLINE)).toHaveLength(1);
    });

    it.each([
      ['<a href="/blog">Blog posts</a>', 'Blog posts', false],
      ['<a href="/blog/latest">Latest post</a>', 'Latest post', false],
      ['<a href="/contact">Send feedback</a>', 'Send feedback', false],
      ['<a href="/account/delete">Delete account forever</a>', 'Delete account forever', true],
      ['<button type="button">Post</button>', 'Post', true],
      // Only a native link that goes somewhere is read as navigation.
      ['<span role="link" tabindex="0">Publish post</span>', 'Publish post', true],
      ['<a href="#">Send message</a>', 'Send message', true],
      ['<a href="javascript:void(0)">Confirm order</a>', 'Confirm order', true],
      ['<a href="/blog" role="button">Send reply</a>', 'Send reply', true],
    ])('%s: asks first = %s', (html, name, asks) => {
      const { ref, onClick } = target(html, name);
      const answer = run({ op: 'clickOrDescribe', generation: 1, ref });
      expect(answer).toMatchObject({ ok: true, needApproval: asks });
      expect(onClick).toHaveBeenCalledTimes(asks ? 0 : 1);
      // The executor compares this answer with a later `describe`; a different role or name would read as a changed element.
      const { op: _op, needApproval: _asks, ...described } = answer as Record<string, unknown>;
      expect(run({ op: 'describe', generation: 1, ref })).toEqual({ ...described, op: 'describe' });
    });

    it('refuses like a click does: a stale ref, an element that is covered', () => {
      const { ref, onClick } = target('<button type="button">Next</button>', 'Next');
      document.elementFromPoint = vi.fn(() => null);
      expect(run({ op: 'clickOrDescribe', generation: 1, ref })).toEqual({ ok: false, code: 'element_not_interactable' });
      snapshot(2);
      expect(run({ op: 'clickOrDescribe', generation: 1, ref })).toEqual({ ok: false, code: 'stale_ref' });
      expect(onClick).not.toHaveBeenCalled();
    });

    it('marks a failure once the click reached the page as a possible effect', () => {
      const { ref } = target('<button type="button">Next</button>', 'Next');
      (document.body.lastElementChild as HTMLElement).click = () => {
        throw new Error('page broke');
      };
      expect(run({ op: 'clickOrDescribe', generation: 1, ref })).toEqual({ ok: false, code: 'internal', effect: 'maybe' });
    });
  });

  it('clicks only when the element is reachable', () => {
    const ref = refOf(snapshot(), 'Sign in');
    const button = document.getElementById('go') as HTMLButtonElement;
    const onClick = vi.fn((event: Event) => event.preventDefault());
    button.addEventListener('click', onClick);
    expect(run({ op: 'click', generation: 1, ref })).toEqual({ ok: false, code: 'element_not_interactable' });
    expect(onClick).not.toHaveBeenCalled();
    document.elementFromPoint = vi.fn(() => button);
    expect(run({ op: 'click', generation: 1, ref })).toEqual({ ok: true, op: 'click' });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('refuses disabled, removed and newly hidden elements', () => {
    const text = snapshot();
    expect(run({ op: 'click', generation: 1, ref: refOf(text, 'Delete account') })).toEqual({ ok: false, code: 'element_not_interactable' });
    const signIn = refOf(text, 'Sign in');
    (document.getElementById('go') as HTMLElement).style.display = 'none';
    expect(run({ op: 'click', generation: 1, ref: signIn })).toEqual({ ok: false, code: 'element_not_interactable' });
    document.getElementById('go')?.remove();
    expect(run({ op: 'click', generation: 1, ref: signIn })).toEqual({ ok: false, code: 'element_not_found' });
    expect(run({ op: 'click', generation: 1, ref: 'e999' })).toEqual({ ok: false, code: 'element_not_found' });
  });
});

describe('sensitive fields', () => {
  beforeEach(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `
      <input id="shown" type="text" autocomplete="current-password" aria-label="Shown password" value="shown-secret">
      <input id="fresh" type="text" autocomplete="new-password" aria-label="New password" value="fresh-secret">
      <input name="otp" aria-label="Code" value="135790">
      <input id="userPin" aria-label="Your PIN" value="9876">
      <input name="verification_code" aria-label="Verify" value="424242">
      <input type="password" role="button" aria-label="Secret button" value="role-secret">
      <input name="shipping_address" aria-label="Shipping" value="1 Main St">
    `,
    );
  });

  const run = (request: { op: 'describe' | 'type'; ref: string }) =>
    pageRun(request.op === 'type' ? { op: 'type', origins: origins(), generation: 1, ref: request.ref, text: 'guess', submit: false } : { op: 'describe', origins: origins(), generation: 1, ref: request.ref });

  it('redacts revealed passwords, PINs and one-time codes, whatever role the page gives them', () => {
    const text = snapshot();
    for (const secret of ['shown-secret', 'fresh-secret', '135790', '9876', '424242', 'role-secret']) expect(text).not.toContain(secret);
    expect(text).toMatch(/textbox "Shown password" value=\[redacted\]/);
    expect(text).toMatch(/textbox "Code" value=\[redacted\]/);
    expect(text).toMatch(/textbox "Your PIN" value=\[redacted\]/);
    expect(text).toMatch(/button "Secret button" type=password value=\[redacted\]/);
    // A word merely containing "pin" is not a PIN.
    expect(text).toContain('textbox "Shipping" value="1 Main St"');
  });

  it('refuses to type into any of them', () => {
    const text = snapshot();
    for (const name of ['Shown password', 'New password', 'Code', 'Your PIN', 'Verify', 'Secret button']) {
      const ref = refOf(text, name);
      expect(run({ op: 'describe', ref })).toMatchObject({ ok: true, sensitive: true });
      expect(run({ op: 'type', ref })).toEqual({ ok: false, code: 'sensitive_field' });
    }
    expect((document.getElementById('shown') as HTMLInputElement).value).toBe('shown-secret');
  });
});

describe('frames', () => {
  /** jsdom has no real cross-document origins: the frame's document is stood in for with its origin. */
  function frameWith(origin: string, html: string) {
    const inner = document.implementation.createHTMLDocument('');
    inner.body.innerHTML = html;
    const frame = document.createElement('iframe');
    frame.title = 'Embedded';
    Object.defineProperty(frame, 'contentDocument', { get: () => ({ body: inner.body, location: { origin } }) });
    document.body.append(frame);
  }

  it('includes a same-origin frame the grant covers', () => {
    frameWith(location.origin, '<button>Inside frame</button>');
    const text = snapshot();
    expect(text).toContain('frame "Embedded"');
    expect(text).toMatch(/\[e\d+\] button "Inside frame"/);
  });

  it('leaves out a frame from an origin outside the grant', () => {
    frameWith('https://ads.example.test', '<button>Ad button</button>');
    const text = snapshot();
    expect(text).not.toContain('Embedded');
    expect(text).not.toContain('Ad button');
  });
});

describe('focused', () => {
  it('describes the focused element, or the page when nothing has focus', () => {
    (document.getElementById('email') as HTMLInputElement).focus();
    expect(pageRun({ op: 'focused', origins: origins() })).toEqual({ ok: true, op: 'describe', role: 'textbox', name: 'Email', sensitive: false, editable: true });
    (document.getElementById('pw') as HTMLInputElement).focus();
    expect(pageRun({ op: 'focused', origins: origins() })).toMatchObject({ name: 'Password', sensitive: true });
    (document.activeElement as HTMLElement).blur();
    expect(pageRun({ op: 'focused', origins: origins() })).toMatchObject({ ok: true, op: 'describe', name: '' });
    expect(pageRun({ op: 'focused', origins: ['https://other.example.test'] })).toEqual({ ok: false, code: 'origin_not_granted' });
  });
});

describe('focus in shadow roots and frames', () => {
  /** Makes `el` the main document's focused element (jsdom cannot focus into a stand-in frame). */
  function focusOn(el: Element) {
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => el });
  }

  afterEach(() => {
    delete (document as unknown as Record<string, unknown>).activeElement;
  });

  /** An iframe whose document (stood in for, as jsdom has no cross-document origins) has `focused` focused. */
  function frameFocused(origin: string, html: string) {
    const inner = document.implementation.createHTMLDocument('');
    inner.body.innerHTML = html;
    const frame = document.createElement('iframe');
    Object.defineProperty(frame, 'contentDocument', { get: () => ({ body: inner.body, documentElement: inner.documentElement, location: { origin }, activeElement: inner.body.firstElementChild }) });
    document.body.append(frame);
    focusOn(frame);
    return frame;
  }

  function shadowPassword(): HTMLInputElement {
    const host = document.createElement('div');
    document.body.append(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<input type="password" aria-label="Secret">';
    const input = root.querySelector('input') as HTMLInputElement;
    input.focus();
    return input;
  }

  it('sees a password field focused inside an open shadow root, and sends it no key', () => {
    const input = shadowPassword();
    const keys: string[] = [];
    input.addEventListener('keydown', (event) => keys.push(event.key));
    expect(pageRun({ op: 'focused', origins: origins() })).toMatchObject({ ok: true, name: 'Secret', sensitive: true });
    expect(pageRun({ op: 'press', origins: origins(), key: 'Backspace' })).toEqual({ ok: false, code: 'sensitive_field' });
    expect(pageRun({ op: 'press', origins: origins(), key: 'Tab' })).toEqual({ ok: false, code: 'sensitive_field' });
    expect(keys).toEqual([]);
  });

  it('sends keys to the element focused inside an open shadow root', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<input aria-label="Search">';
    const input = root.querySelector('input') as HTMLInputElement;
    input.focus();
    const keys: string[] = [];
    input.addEventListener('keydown', (event) => keys.push(event.key));
    expect(pageRun({ op: 'press', origins: origins(), key: 'Escape' })).toEqual({ ok: true, op: 'press' });
    expect(keys).toEqual(['Escape']);
  });

  it('refuses keys while focus is on a frame', () => {
    frameFocused(location.origin, '<input aria-label="Inner">');
    expect(pageRun({ op: 'press', origins: origins(), key: 'Tab' })).toEqual({ ok: false, code: 'origin_not_granted' });
  });

  it('describes focus inside a granted same-origin frame and refuses a frame outside the grant', () => {
    frameFocused(location.origin, '<input aria-label="Inner">');
    expect(pageRun({ op: 'focused', origins: origins() })).toMatchObject({ ok: true, role: 'textbox', name: 'Inner', sensitive: false });
    frameFocused('https://pay.example.test', '<input aria-label="Card number" autocomplete="cc-number">');
    expect(pageRun({ op: 'focused', origins: origins() })).toEqual({ ok: false, code: 'origin_not_granted' });
  });
});

describe('findText', () => {
  it('looks for text in the page', () => {
    expect(pageRun({ op: 'findText', origins: origins(), text: 'Plain paragraph' })).toEqual({ ok: true, op: 'findText', found: true });
    expect(pageRun({ op: 'findText', origins: origins(), text: 'Order placed' })).toEqual({ ok: true, op: 'findText', found: false });
  });
});

describe('highlight', () => {
  const OUTLINE = 'div[aria-hidden="true"][style*="pointer-events"]';
  const highlight = (ref: string, ms?: number) => pageRun({ op: 'highlight', origins: origins(), generation: 1, ref, ...(ms === undefined ? {} : { ms }) });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers with the box of the element in the viewport, and reads nothing else', () => {
    const ref = refOf(snapshot(), 'Sign in');
    expect(highlight(ref)).toEqual({ ok: true, op: 'highlight', box: { x: 0, y: 0, width: 100, height: 20 } });
    expect(document.querySelectorAll(OUTLINE)).toHaveLength(1);
  });

  it('keeps the outline for the time asked, within the limit for an outline that waits for the person', () => {
    vi.useFakeTimers();
    const ref = refOf(snapshot(), 'Sign in');
    highlight(ref, 1200);
    vi.advanceTimersByTime(1100);
    expect(document.querySelectorAll(OUTLINE)).toHaveLength(1);
    vi.advanceTimersByTime(400);
    expect(document.querySelectorAll(OUTLINE)).toHaveLength(0);

    // Without a time it is the short flash of a click.
    highlight(ref);
    vi.advanceTimersByTime(1000);
    expect(document.querySelectorAll(OUTLINE)).toHaveLength(0);

    // A time from the caller can never pin an outline to the page.
    highlight(ref, 10 * 60_000);
    vi.advanceTimersByTime(15_500);
    expect(document.querySelectorAll(OUTLINE)).toHaveLength(0);
  });

  it('refuses a ref of an older snapshot', () => {
    const ref = refOf(snapshot(), 'Sign in');
    expect(pageRun({ op: 'highlight', origins: origins(), generation: 2, ref, ms: 600 })).toMatchObject({ ok: false, code: 'stale_ref' });
  });
});
