import { pageRun, type PageRequest } from '@/browser/snapshot';

const STATE_KEY = '__deweeBrowserControl';
const origins = () => [location.origin];

type Snapshot = Extract<ReturnType<typeof pageRun>, { op: 'snapshot' }>;

function snap(options: Partial<Extract<PageRequest, { op: 'snapshot' }>> = {}): Snapshot {
  const response = pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars: 20_000, mode: 'interactive', ...options });
  if (!response.ok || response.op !== 'snapshot') throw new Error(`snapshot failed: ${JSON.stringify(response)}`);
  return response;
}

function refOf(text: string, needle: string): string {
  const line = text.split('\n').find((l) => /\[e\d+\]/.test(l) && l.includes(needle));
  const ref = line?.match(/\[(e\d+)\]/)?.[1];
  if (!ref) throw new Error(`no ref for ${needle} in\n${text}`);
  return ref;
}

const refsIn = (text: string) => [...text.matchAll(/\[(e\d+)\] (?!nav|main|dialog|form|region|banner|contentinfo|aside|search)/g)].map((m) => m[1]);

const paragraph = 'Connected browsing lets an agent read and use the pages a person opened for it, one step at a time. ';

/** A page with a navigation bar, a long article, a table of look-alike buttons, a form, a footer and an open dialog. */
const PAGE = `
  <header><nav aria-label="Primary">
    ${Array.from({ length: 12 }, (_, i) => `<a href="/section/${i}?utm=1#top">Section ${i}</a>`).join('')}
  </nav></header>
  <main>
    <article>
      <h1>Release notes</h1>
      ${Array.from({ length: 40 }, (_, i) => `<p>${paragraph}Paragraph ${i}.</p>`).join('')}
      <h2>Known issues</h2>
      <p>None so far.</p>
    </article>
    <section aria-label="Invoices">
      <table><tbody>
        <tr><td>Invoice #1041</td><td><button>Edit</button><button class="btn"><i class="fa fa-trash"></i></button></td></tr>
        <tr><td>Invoice #1042</td><td><button>Edit</button><button class="btn"><i class="fa fa-trash"></i></button></td></tr>
      </tbody></table>
    </section>
    <form aria-label="Profile">
      <label for="name">Name</label><input id="name" value="Ada" required>
      <label for="pw">Password</label><input id="pw" type="password" value="hunter2-secret">
      <label for="cccd">Số CCCD</label><input id="cccd" name="so_cccd" value="079123456789">
      <label><input type="checkbox" id="news" checked> Newsletter</label>
      <button id="more" aria-expanded="false">More options</button>
      <button id="save" disabled>Save</button>
    </form>
  </main>
  <aside><a href="https://ads.example.test/offer?token=abc123">Sponsored</a></aside>
  <footer>
    ${Array.from({ length: 8 }, (_, i) => `<a href="/legal/${i}">Legal ${i}</a>`).join('')}
    <p>Copyright Example Ltd.</p>
  </footer>
  <div role="dialog" aria-modal="true" aria-label="Cookie choice"><p>We use cookies.</p><button>Accept</button><button>Decline</button></div>
`;

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)[STATE_KEY];
  // jsdom has no layout: everything gets a box on screen unless it is marked `data-off`.
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const top = this.closest('[data-off]') ? 5000 : 0;
    return { x: 0, y: top, left: 0, top, right: 100, bottom: top + 20, width: 100, height: 20, toJSON: () => ({}) } as DOMRect;
  });
  Element.prototype.scrollIntoView = vi.fn();
  document.elementFromPoint = vi.fn(() => null);
  document.title = 'Release notes';
  document.body.innerHTML = PAGE;
});

afterEach(() => vi.restoreAllMocks());

describe('snapshot modes: interactive and full', () => {
  it('is at least 70% shorter than full and keeps every control and the dialog', () => {
    const full = snap({ mode: 'full', maxChars: 200_000 });
    const interactive = snap({ maxChars: 200_000 });
    expect(interactive.mode).toBe('interactive');
    expect(full.mode).toBe('full');
    expect(interactive.text.length).toBeLessThanOrEqual(full.text.length * 0.3);
    expect(refsIn(interactive.text)).toEqual(refsIn(full.text));
    expect(refsIn(interactive.text)).toHaveLength(12 + 4 + 6 + 1 + 8 + 2);
    expect(interactive.text).toMatch(/\[e\d+\] dialog "Cookie choice" modal\n {2}\[e\d+\] button "Accept"\n {2}\[e\d+\] button "Decline"/);
    expect(interactive.text).not.toContain('Paragraph 3.');
    expect(full.text).toContain('Paragraph 3.');
  });

  it('groups controls under their landmarks and prints state and short link addresses', () => {
    const { text } = snap();
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^\[e\d+\] banner$/);
    expect(lines[1]).toMatch(/^ {2}\[e\d+\] nav "Primary"$/);
    expect(lines[2]).toMatch(/^ {4}\[e\d+\] link "Section 0" href="\/section\/0\?utm=1"$/);
    expect(text).toMatch(/\[e\d+\] main\n {2}heading "Release notes" level=1\n {2}heading "Known issues" level=2\n {2}\[e\d+\] region "Invoices"/);
    expect(text).toMatch(/ {2}\[e\d+\] form "Profile"\n {4}\[e\d+\] textbox "Name" value="Ada" required\n/);
    expect(text).toMatch(/\[e\d+\] checkbox "Newsletter" checked/);
    expect(text).toMatch(/\[e\d+\] button "More options" collapsed/);
    expect(text).toMatch(/\[e\d+\] button "Save" disabled/);
    expect(text).toMatch(/\[e\d+\] aside\n {2}\[e\d+\] link "Sponsored" href="https:\/\/ads\.example\.test\/offer[^"]*"/);
    expect(text).not.toContain('abc123');
  });

  it('never prints a secret value, in any mode', () => {
    for (const mode of ['interactive', 'full', 'read', 'outline', 'delta'] as const) {
      const { text } = snap({ mode, maxChars: 200_000 });
      expect(text).not.toContain('hunter2-secret');
      expect(text).not.toContain('079123456789');
    }
    const { text } = snap();
    expect(text).toMatch(/\[e\d+\] textbox "Password" type=password value=\[redacted\]/);
    expect(text).toMatch(/\[e\d+\] textbox "Số CCCD" value=\[redacted\]/);
  });

  it('tells look-alike and unnamed buttons apart with a hint', () => {
    const { text } = snap();
    expect(text).toMatch(/\[e\d+\] button "Edit" hint="in:Invoice #1041"/);
    expect(text).toMatch(/\[e\d+\] button "Edit" hint="in:Invoice #1042"/);
    expect(text).toMatch(/\[e\d+\] button "" hint="icon:trash in:Invoice #1041"/);
    expect(text).toMatch(/\[e\d+\] button "" hint="icon:trash in:Invoice #1042"/);
    // A control with a name of its own gets none.
    expect(text).toMatch(/\[e\d+\] button "Accept"\n/);
  });

  it('never takes a hint from what was typed into a field', () => {
    document.body.innerHTML = `
      <ul>
        <li><input aria-label="Note" value="typed-note-one"><input type="password" aria-label="Pin" value="1234-secret"><button></button></li>
        <li><input aria-label="Note" value="typed-note-two"><button id="reveal-password"></button></li>
      </ul>`;
    const { text } = snap();
    const hints = text.split('\n').map((l) => l.match(/hint="([^"]*)"/)?.[1] ?? '');
    for (const hint of hints) {
      expect(hint).not.toContain('typed-note');
      expect(hint).not.toContain('1234-secret');
      expect(hint).not.toContain('password');
    }
  });

  it('reads through a list of options built from elements', () => {
    document.body.innerHTML = `
      <button aria-expanded="true">Country</button>
      <div role="listbox" aria-label="Countries"><div role="option" aria-selected="true">Vietnam</div><div role="option">Germany</div></div>
      <select aria-label="Size"><option>S</option><option selected>M</option></select>`;
    const { text } = snap();
    expect(text).toMatch(/\[e\d+\] button "Country" expanded\n\[e\d+\] listbox "Countries"\n {2}\[e\d+\] option "Vietnam" selected\n {2}\[e\d+\] option "Germany"\n\[e\d+\] combobox "Size" value="M"/);
  });

  it('keeps the ref of a list of options that has no label usable', () => {
    document.body.innerHTML = '<main><div role="listbox"><div role="option">One</div><div role="option">Two</div></div></main>';
    const { text } = snap();
    expect(text).toMatch(/\[e\d+\] listbox ""\n {4}\[e\d+\] option "One"/);
    const listbox = refOf(text, 'listbox ""');
    expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref: listbox })).toMatchObject({ ok: true, role: 'listbox' });
    expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref: refOf(text, 'option "Two"') })).toMatchObject({ ok: true, name: 'Two' });
    // Other options took their place: the ref no longer stands for the list the snapshot showed.
    document.querySelector('[role=listbox]')!.innerHTML = '<div role="option">Three</div>';
    expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref: listbox })).toEqual({ ok: false, code: 'stale_ref', refOnly: true });
    expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref: refOf(snap().text, 'listbox ""') })).toMatchObject({ ok: true, role: 'listbox' });
  });

  it('keeps the dialog and what is on screen when the outline is too long', () => {
    for (const link of document.querySelectorAll('footer, aside')) link.setAttribute('data-off', '');
    const { text } = snap({ maxChars: 900 });
    expect(text.length).toBeLessThanOrEqual(900);
    expect(text).toContain('button "Accept"');
    expect(text).toContain('textbox "Name"');
    expect(text).not.toContain('Legal 7');
    expect(text).toMatch(/… \(truncated: \d+ lines left out\)$/);
  });

  it('shows only what is on screen with viewport_only', () => {
    document.querySelector('footer')?.setAttribute('data-off', '');
    document.querySelector('form')?.setAttribute('data-off', '');
    const { text } = snap({ viewportOnly: true });
    expect(text).toContain('link "Section 0"');
    expect(text).toContain('button "Accept"');
    expect(text).not.toContain('Legal 0');
    expect(text).not.toContain('contentinfo');
    expect(text).not.toContain('textbox "Name"');
  });
});

describe('snapshot modes: scope', () => {
  it('reads only what is inside a landmark, and refuses a click on the landmark itself', () => {
    const whole = snap();
    const form = refOf(whole.text, 'form "Profile"');
    const scoped = snap({ scope: form });
    expect(scoped.text.split('\n')[0]).toBe(`[${form}] form "Profile"`);
    expect(scoped.text).toContain('textbox "Name"');
    expect(scoped.text).not.toContain('Section 0');
    expect(scoped.text).not.toContain('Accept');
    // Refs are the same ones the whole snapshot gave out.
    expect(refOf(scoped.text, 'button "More options"')).toBe(refOf(whole.text, 'button "More options"'));
    expect(pageRun({ op: 'click', origins: origins(), generation: 1, ref: form })).toEqual({ ok: false, code: 'element_not_interactable' });
  });

  it('refuses input on a landmark that has no label, and still scopes to it', () => {
    document.body.innerHTML = '<header><a href="/">Home</a></header><main><p>Welcome back.</p><button>Continue</button></main>';
    const whole = snap();
    for (const landmark of ['banner', 'main']) {
      const ref = refOf(whole.text, `] ${landmark}`);
      expect(pageRun({ op: 'click', origins: origins(), generation: 1, ref })).toEqual({ ok: false, code: 'element_not_interactable' });
      expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref })).toEqual({ ok: false, code: 'element_not_interactable' });
      expect(pageRun({ op: 'type', origins: origins(), generation: 1, ref, text: 'x', submit: false })).toEqual({ ok: false, code: 'element_not_interactable' });
    }
    const main = refOf(whole.text, '] main');
    expect(snap({ scope: main }).text.split('\n')).toEqual([`[${main}] main`, expect.stringMatching(/^ {2}\[e\d+\] button "Continue"$/)]);
  });

  it('answers element_not_found for a scope that is gone or unknown', () => {
    const whole = snap();
    const form = refOf(whole.text, 'form "Profile"');
    document.querySelector('form')?.remove();
    expect(pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars: 1000, mode: 'interactive', scope: form })).toEqual({ ok: false, code: 'element_not_found' });
    expect(pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars: 1000, mode: 'interactive', scope: 'e999' })).toEqual({ ok: false, code: 'element_not_found' });
  });
});

describe('snapshot modes: read and outline', () => {
  it('reads the article without page chrome, controls or the dialog', () => {
    const { text, mode } = snap({ mode: 'read', maxChars: 200_000 });
    expect(mode).toBe('read');
    const lines = text.split('\n');
    expect(lines[0]).toBe('# Release notes');
    expect(lines[1]).toBe(`${paragraph}Paragraph 0.`);
    expect(lines).toContain('## Known issues');
    expect(lines.at(-1)).toBe('None so far.');
    expect(text).not.toContain('Section 0');
    expect(text).not.toContain('Copyright');
    expect(text).not.toContain('[e');
  });

  it('lists the headings with the size of each part', () => {
    const { text, mode } = snap({ mode: 'outline' });
    expect(mode).toBe('outline');
    expect(text).toMatch(/heading "Release notes" level=1 ~\d{4} chars\nheading "Known issues" level=2 ~\d+ chars/);
    expect(text.length).toBeLessThan(400);
  });
});

describe('snapshot modes: delta', () => {
  it('returns the interactive outline the first time, then only what changed', () => {
    const first = snap({ mode: 'delta' });
    expect(first).toMatchObject({ mode: 'interactive', deltaFallback: true });

    expect(snap({ mode: 'delta' })).toMatchObject({ mode: 'delta', text: '(no changes)' });

    // A menu opens, a field is filled in and the dialog is dismissed.
    document.getElementById('more')?.setAttribute('aria-expanded', 'true');
    document.getElementById('more')?.insertAdjacentHTML('afterend', '<div role="menu"><button role="menuitem">Export</button></div>');
    (document.getElementById('name') as HTMLInputElement).value = 'Grace';
    document.querySelector('[role="dialog"]')?.remove();
    const delta = snap({ mode: 'delta' });
    expect(delta.mode).toBe('delta');
    expect(delta.deltaFallback).toBeUndefined();
    const lines = delta.text.split('\n');
    expect(lines).toContain('modal: closed');
    expect(lines).toEqual(expect.arrayContaining([expect.stringMatching(/^~ \[e\d+\] button "More options" expanded$/), expect.stringMatching(/^\+ \[e\d+\] menuitem "Export"$/), expect.stringMatching(/^~ \[e\d+\] textbox "Name" value="Grace" required$/)]));
    expect(lines.filter((l) => l.startsWith('- '))).toEqual([expect.stringMatching(/^- \[e\d+\] dialog "Cookie choice" modal$/), expect.stringMatching(/^- \[e\d+\] button "Accept"$/), expect.stringMatching(/^- \[e\d+\] button "Decline"$/)]);
    expect(lines).toHaveLength(7);
    expect(delta.text.length).toBeLessThan(first.text.length * 0.2);
  });

  it('falls back to the interactive outline on another page', () => {
    snap();
    // A new document starts without the page script's memory.
    delete (globalThis as Record<string, unknown>)[STATE_KEY];
    document.body.innerHTML = '<main><h1>Checkout</h1><button>Pay</button></main>';
    const next = snap({ mode: 'delta' });
    expect(next).toMatchObject({ mode: 'interactive', deltaFallback: true });
    expect(next.text).toContain('button "Pay"');
  });

  it('falls back when the page was rebuilt in place', () => {
    snap();
    document.body.innerHTML = '<main><h1>Checkout</h1><button>Pay</button><a href="/back">Back</a></main>';
    // Most of what the refs named is gone: this generation is over.
    expect(pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars: 1000, mode: 'delta' })).toEqual({ ok: false, code: 'stale_ref' });
    expect(snap({ mode: 'delta', generation: 2 })).toMatchObject({ mode: 'interactive', deltaFallback: true });
  });

  it('leaves the v1 outline untouched when no mode is named', () => {
    const response = pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars: 200_000 });
    expect(response).not.toHaveProperty('mode');
    if (!response.ok || response.op !== 'snapshot') throw new Error('snapshot failed');
    expect(response.text).not.toContain('hint=');
    expect(response.text).not.toMatch(/\] (nav|main|form|dialog)\b/);
    expect(response.text).toContain(`text "${paragraph}Paragraph 0."`);
  });
});

describe('refs on a page that keeps changing', () => {
  it('still clicks an untouched button after hundreds of changes elsewhere', async () => {
    const { text } = snap();
    const accept = refOf(text, 'button "Accept"');
    const clicked = vi.fn();
    const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Accept') as HTMLButtonElement;
    button.addEventListener('click', clicked);
    document.elementFromPoint = vi.fn(() => button);
    const feed = document.createElement('div');
    document.querySelector('main')?.append(feed);
    for (let i = 0; i < 350; i += 1) {
      const row = document.createElement('p');
      row.textContent = `tick ${i}`;
      feed.append(row);
      if (i % 3 === 0) feed.firstChild?.remove();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pageRun({ op: 'click', origins: origins(), generation: 1, ref: accept })).toEqual({ ok: true, op: 'click' });
    expect(clicked).toHaveBeenCalledTimes(1);
    // The same generation is still good for the next snapshot.
    expect(snap({ mode: 'delta' }).mode).toBe('delta');
  });

  it('refuses only the ref whose element became something else', () => {
    const { text } = snap();
    const more = refOf(text, 'button "More options"');
    const accept = refOf(text, 'button "Accept"');
    (document.getElementById('more') as HTMLElement).textContent = 'Delete account';
    expect(pageRun({ op: 'click', origins: origins(), generation: 1, ref: more })).toEqual({ ok: false, code: 'stale_ref', refOnly: true });
    expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref: accept })).toMatchObject({ ok: true, name: 'Accept' });
    // A new snapshot shows the element as it is now, and the ref works again.
    snap();
    expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref: more })).toMatchObject({ ok: true, name: 'Delete account' });
  });

  it('refuses a ref whose field turned into a secret one', () => {
    const { text } = snap();
    const name = refOf(text, 'textbox "Name"');
    (document.getElementById('name') as HTMLInputElement).type = 'password';
    expect(pageRun({ op: 'type', origins: origins(), generation: 1, ref: name, text: 'x', submit: false })).toEqual({ ok: false, code: 'stale_ref', refOnly: true });
  });

  it('ends the generation once most of what the refs named is gone', () => {
    const { text } = snap();
    const accept = refOf(text, 'button "Accept"');
    document.querySelector('header')?.remove();
    document.querySelector('footer')?.remove();
    document.querySelector('main')?.remove();
    expect(pageRun({ op: 'click', origins: origins(), generation: 1, ref: accept })).toEqual({ ok: false, code: 'stale_ref' });
    expect(pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars: 1000 })).toEqual({ ok: false, code: 'stale_ref' });
  });
});

describe('a ref stands for what a snapshot last showed', () => {
  const more = () => document.getElementById('more') as HTMLElement;
  const click = (ref: string) => pageRun({ op: 'click', origins: origins(), generation: 1, ref });
  const describeRef = (ref: string) => pageRun({ op: 'describe', origins: origins(), generation: 1, ref });
  const stale = { ok: false, code: 'stale_ref', refOnly: true };
  /** The page reuses the node of "More options" for something else. */
  const reuse = () => {
    more().textContent = 'Delete account';
  };

  it.each(['read', 'outline'] as const)('keeps a reused element refused after a %s snapshot, which prints no refs', (mode) => {
    const ref = refOf(snap().text, 'button "More options"');
    reuse();
    expect(snap({ mode }).text).not.toMatch(/\[e\d+\]/);
    expect(click(ref)).toEqual(stale);
    expect(describeRef(ref)).toEqual(stale);
  });

  it('keeps it refused after a snapshot of the screen that leaves it out', () => {
    const ref = refOf(snap().text, 'button "More options"');
    reuse();
    document.querySelector('form')?.setAttribute('data-off', '');
    expect(snap({ viewportOnly: true }).text).not.toContain('Delete account');
    expect(click(ref)).toEqual(stale);
  });

  it('keeps it refused after a snapshot too long to print it', () => {
    const ref = refOf(snap().text, 'button "More options"');
    reuse();
    document.querySelector('form')?.setAttribute('data-off', '');
    const { text } = snap({ maxChars: 900 });
    expect(text).toMatch(/… \(truncated: \d+ lines left out\)$/);
    expect(text).not.toContain('Delete account');
    expect(click(ref)).toEqual(stale);
  });

  it('keeps it refused after a v1 outline too long to print it', () => {
    const v1 = (maxChars: number) => {
      const response = pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars });
      if (!response.ok || response.op !== 'snapshot') throw new Error('snapshot failed');
      return response.text;
    };
    const whole = v1(200_000);
    const ref = refOf(whole, 'button "More options"');
    reuse();
    // Just short enough that the button's own line is the first one left out.
    const text = v1(whole.indexOf(`[${ref}] `) + 33);
    expect(text).toContain('checkbox "Newsletter"');
    expect(text).toMatch(/… \(truncated\)$/);
    expect(text).not.toContain('Delete account');
    expect(click(ref)).toEqual(stale);
  });

  it('is not fooled by page text that spells out the ref', () => {
    const ref = refOf(snap().text, 'button "More options"');
    reuse();
    document.querySelector('form')?.setAttribute('data-off', '');
    document.querySelector('article')?.insertAdjacentHTML('afterbegin', `<p>[${ref}] button "Delete account"</p>`);
    expect(snap({ mode: 'read' }).text).toContain(`[${ref}] button "Delete account"`);
    const full = snap({ mode: 'full', viewportOnly: true }).text;
    expect(full).toContain(`text "[${ref}] button \\"Delete account\\""`);
    expect(full.split('\n').some((line) => line.trim().startsWith(`[${ref}] `))).toBe(false);
    expect(click(ref)).toEqual(stale);
  });

  it('accepts the ref again once a snapshot printed the element as it is now', () => {
    const ref = refOf(snap().text, 'button "More options"');
    reuse();
    snap({ mode: 'read' });
    expect(describeRef(ref)).toEqual(stale);
    expect(snap({ mode: 'delta' }).text).toContain(`~ [${ref}] button "Delete account"`);
    expect(describeRef(ref)).toMatchObject({ ok: true, name: 'Delete account' });
  });

  it('gives no ref to an element no snapshot has printed', () => {
    snap({ mode: 'read' });
    expect(describeRef('e1')).toEqual({ ok: false, code: 'element_not_found' });
    expect(pageRun({ op: 'snapshot', origins: origins(), generation: 1, maxChars: 1000, mode: 'interactive', scope: 'e1' })).toEqual({ ok: false, code: 'element_not_found' });
    // The numbering does not move: the element gets the same ref when it is printed.
    const ref = refOf(snap().text, 'button "More options"');
    expect(describeRef(ref)).toMatchObject({ ok: true, name: 'More options' });
  });

  it('reports in a later delta a change that a snapshot of the screen left out', () => {
    const ref = refOf(snap().text, 'button "More options"');
    reuse();
    document.querySelector('form')?.setAttribute('data-off', '');
    snap({ viewportOnly: true });
    expect(snap({ mode: 'delta', viewportOnly: true })).toMatchObject({ mode: 'delta', text: '(no changes)' });
    expect(snap({ mode: 'delta' })).toMatchObject({ mode: 'delta', text: `~ [${ref}] button "Delete account" collapsed` });
    expect(snap({ mode: 'delta' })).toMatchObject({ mode: 'delta', text: '(no changes)' });
  });
});

describe('probe', () => {
  it('says whether the page offers WebMCP tools', () => {
    expect(pageRun({ op: 'probe', origins: origins() })).toEqual({ ok: true, op: 'probe', webmcp: false });
    Object.defineProperty(document, 'modelContext', { configurable: true, value: { getTools: () => [] } });
    try {
      expect(pageRun({ op: 'probe', origins: origins() })).toEqual({ ok: true, op: 'probe', webmcp: true });
    } finally {
      delete (document as unknown as Record<string, unknown>).modelContext;
    }
  });

  it('refuses a page outside the grant', () => {
    expect(pageRun({ op: 'probe', origins: ['https://other.example.test'] })).toEqual({ ok: false, code: 'origin_not_granted' });
  });
});

describe('locate (recipe steps)', () => {
  type LocateRequest = Extract<PageRequest, { op: 'locateControl' }>;
  const locate = (locator: LocateRequest['locator'], origin = origins()) => pageRun({ op: 'locateControl', origins: origin, generation: 1, locator });

  it('finds the one control a locator names and hands out a ref the other operations accept', () => {
    const found = locate({ role: 'button', name: 'more options' });
    expect(found).toMatchObject({ ok: true, op: 'locateControl', found: true, role: 'button', name: 'More options', state: ' collapsed' });
    if (!found.ok || found.op !== 'locateControl' || !found.found) throw new Error('not found');
    expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref: found.ref })).toMatchObject({ ok: true, role: 'button', name: 'More options' });
    // The same ref a snapshot of this generation gives the control.
    expect(refOf(snap().text, 'More options')).toBe(found.ref);
  });

  it('uses the landmark and the position to tell look-alike controls apart', () => {
    expect(locate({ role: 'button', name: 'Edit', exact: true })).toMatchObject({
      ok: true,
      found: false,
      drift: 'ambiguous',
      candidates: [
        { role: 'button', name: 'Edit', landmark: 'region "Invoices"', hint: 'in:Invoice #1041', disabled: false },
        { role: 'button', name: 'Edit', landmark: 'region "Invoices"', hint: 'in:Invoice #1042', disabled: false },
      ],
    });
    expect(locate({ role: 'button', name: 'Edit', exact: true, nth: 1 })).toMatchObject({ ok: true, found: true });
    expect(locate({ role: 'button', name: 'Accept', landmark: 'dialog "Cookie choice"' })).toMatchObject({ ok: true, found: true, name: 'Accept' });
    expect(locate({ role: 'button', name: 'Accept', landmark: 'form "Profile"' })).toMatchObject({ ok: true, found: false, drift: 'not_found' });
    expect(locate({ role: 'link', name: 'Section 1' })).toMatchObject({ ok: true, found: false, drift: 'ambiguous' });
    expect(locate({ role: 'link', name: 'Section 1', exact: true })).toMatchObject({ ok: true, found: true, name: 'Section 1' });
  });

  it('reports drift with redacted candidates: at most 15, no value, and never a sensitive field', () => {
    const missing = locate({ role: 'textbox', name: 'Phone' });
    if (!missing.ok || missing.op !== 'locateControl' || missing.found) throw new Error('expected drift');
    expect(missing.drift).toBe('not_found');
    expect(missing.candidates.map((candidate) => candidate.name)).toEqual(['Name']);
    const wire = JSON.stringify(missing);
    for (const secret of ['hunter2-secret', '079123456789', 'Ada']) expect(wire).not.toContain(secret);

    const links = locate({ role: 'link', name: 'nothing like it' });
    if (!links.ok || links.op !== 'locateControl' || links.found) throw new Error('expected drift');
    expect(links.candidates).toHaveLength(15);
    for (const candidate of links.candidates) expect(Object.keys(candidate).sort()).toEqual(['disabled', 'hint', 'landmark', 'name', 'role']);
  });

  it('refuses the control it names when that is a sensitive field or disabled', () => {
    expect(locate({ role: 'textbox', name: 'Password' })).toEqual({ ok: false, code: 'sensitive_field' });
    expect(locate({ role: 'textbox', name: 'CCCD' })).toEqual({ ok: false, code: 'sensitive_field' });
    expect(locate({ role: 'button', name: 'Save', exact: true })).toEqual({ ok: false, code: 'element_not_interactable' });
  });

  it('answers for the page as it is now, and keeps the refs an earlier snapshot gave out', () => {
    const before = snap().text;
    document.querySelector('#more')!.insertAdjacentHTML('afterend', '<button id="late">Export</button>');
    const found = locate({ role: 'button', name: 'Export' });
    expect(found).toMatchObject({ ok: true, found: true, name: 'Export' });
    expect(pageRun({ op: 'describe', origins: origins(), generation: 1, ref: refOf(before, 'More options') })).toMatchObject({ ok: true, name: 'More options' });
  });

  it('reads nothing of a page outside the origins it was given', () => {
    expect(locate({ role: 'button', name: 'Accept' }, ['https://other.example.test'])).toEqual({ ok: false, code: 'origin_not_granted' });
  });
});
