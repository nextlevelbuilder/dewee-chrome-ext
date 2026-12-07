import { addHints, contextHint, describingIdent, HINT_MAX, iconFromClass, iconFromValue, ownHint, shortHref } from '@/browser/outline/hints';
import { clipLines, fit, lineOf, overflows, renderOutline, renderRead, select, type OutlineItem } from '@/browser/outline/items';
import { render, type Baseline } from '@/browser/outline/render';

const base: OutlineItem = { kind: 'control', depth: 0, role: 'button', name: '', state: '', parents: [], inViewport: true, inDialog: false, inMain: false, boilerplate: false, article: 0, block: 0 };
const item = (overrides: Partial<OutlineItem>): OutlineItem => ({ ...base, ...overrides });
const control = (ref: string, name: string, overrides: Partial<OutlineItem> = {}) => item({ ref, name, ...overrides });
const landmark = (ref: string, role: string, overrides: Partial<OutlineItem> = {}) => item({ kind: 'landmark', ref, role, ...overrides });
const text = (name: string, overrides: Partial<OutlineItem> = {}) => item({ kind: 'text', role: 'text', name, ...overrides });
const heading = (name: string, level: number, overrides: Partial<OutlineItem> = {}) => item({ kind: 'heading', role: 'heading', name, level, state: ` level=${level}`, ...overrides });

const request = (mode: 'interactive' | 'delta' | 'read' | 'outline' | 'full', overrides: Partial<Parameters<typeof render>[2]> = {}) => ({ mode, maxChars: 20_000, viewportOnly: false, url: 'https://shop.example.test/cart', title: 'Cart', ...overrides });

/** A page with a navigation bar, main content with a form, and a footer. */
function shop(): OutlineItem[] {
  return [
    landmark('e1', 'nav', { boilerplate: true }),
    control('e2', 'Home', { role: 'link', depth: 1, parents: ['e1'], boilerplate: true, link: true }),
    landmark('e3', 'main', { inMain: true }),
    heading('Your cart', 1, { depth: 1, parents: ['e3'], inMain: true }),
    text('Two items, 30 EUR in total.', { depth: 1, parents: ['e3'], inMain: true, block: 1 }),
    control('e4', 'Checkout', { depth: 1, parents: ['e3'], inMain: true }),
    landmark('e5', 'contentinfo', { boilerplate: true }),
    control('e6', 'Imprint', { role: 'link', depth: 1, parents: ['e5'], boilerplate: true, link: true, inViewport: false }),
  ];
}

describe('outline lines', () => {
  it('prints a landmark, a control with its hint and state, a heading and text', () => {
    expect(lineOf(landmark('e1', 'nav', { name: 'Main' }))).toBe('[e1] nav "Main"');
    expect(lineOf(control('e2', '', { depth: 1, hint: 'icon:trash', state: ' disabled' }))).toBe('  [e2] button "" hint="icon:trash" disabled');
    expect(lineOf(heading('Cart', 2))).toBe('heading "Cart" level=2');
    expect(lineOf(text('He said "hi"'))).toBe('text "He said \\"hi\\""');
  });

  it('keeps landmarks, headings and controls in interactive mode and everything in full mode', () => {
    expect(select(shop(), 'interactive', false).map((i) => i.kind)).toEqual(['landmark', 'control', 'landmark', 'heading', 'control', 'landmark', 'control']);
    expect(select(shop(), 'full', false)).toHaveLength(8);
  });

  it('drops what is off screen with viewport_only, and a landmark left empty by it', () => {
    const kept = select(shop(), 'interactive', true);
    expect(kept.map((i) => i.ref)).toEqual(['e1', 'e2', 'e3', undefined, 'e4']);
  });

  it('keeps an open dialog even when nothing inside it is shown', () => {
    expect(select([landmark('e1', 'dialog', { inDialog: true }), landmark('e2', 'nav')], 'interactive', false).map((i) => i.ref)).toEqual(['e1']);
  });
});

describe('outline budget', () => {
  const long = (): OutlineItem[] => [
    landmark('e1', 'banner', { boilerplate: true }),
    ...Array.from({ length: 30 }, (_, i) => control(`e${i + 2}`, `Header link ${i}`, { role: 'link', depth: 1, parents: ['e1'], boilerplate: true, inViewport: i < 3 })),
    landmark('e40', 'main', { inMain: true }),
    ...Array.from({ length: 30 }, (_, i) => control(`e${i + 41}`, `Row action ${i}`, { depth: 1, parents: ['e40'], inMain: true, inViewport: i < 5 })),
    landmark('e80', 'dialog', { inDialog: true }),
    control('e81', 'Confirm', { depth: 1, parents: ['e80'], inDialog: true, inViewport: false }),
  ];

  it('returns every line when they fit', () => {
    expect(fit(shop(), 20_000).split('\n')).toHaveLength(8);
    expect(overflows(shop(), 'interactive', 20_000)).toBe(false);
  });

  it('leaves out page chrome first, then what is off screen, and never the open dialog', () => {
    expect(overflows(long(), 'interactive', 700)).toBe(true);
    const out = fit(long(), 700);
    expect(out.length).toBeLessThanOrEqual(700);
    expect(out).toContain('[e81] button "Confirm"');
    expect(out).toContain('[e41] button "Row action 0"');
    expect(out).toContain('[e2] link "Header link 0"');
    expect(out).not.toContain('Header link 3"');
    // Off-screen content goes before anything that is on screen.
    expect(out).not.toContain('Row action 29');
    expect(out).toMatch(/… \(truncated: \d+ lines left out\)$/);
  });

  it('never cuts a line in the middle', () => {
    const out = fit(long(), 900).split('\n');
    for (const line of out.slice(0, -1)) expect(line).toMatch(/^\s*\[e\d+\] \w+( "[^"]*")?$/);
  });

  it('clips lines from the top and always returns something', () => {
    expect(clipLines(['a', 'b'], 1000)).toBe('a\nb');
    const clipped = clipLines([`${'x'.repeat(500)}`, 'second'], 100);
    expect(clipped.length).toBeLessThanOrEqual(100);
    expect(clipped.endsWith('… (truncated)')).toBe(true);
  });
});

describe('read and outline modes', () => {
  const article = (): OutlineItem[] => [
    landmark('e1', 'nav', { boilerplate: true }),
    text('Menu text', { boilerplate: true, parents: ['e1'], block: 1 }),
    heading('Release notes', 1, { inMain: true, article: 1 }),
    text('First sentence.', { inMain: true, article: 1, block: 2 }),
    control('e2', 'a link', { role: 'link', link: true, inMain: true, article: 1, block: 2 }),
    text('Second paragraph.', { inMain: true, article: 1, block: 3 }),
    item({ kind: 'img', role: 'img', name: 'Diagram', inMain: true, article: 1, block: 4 }),
    control('e3', 'Subscribe', { inMain: true, article: 1, block: 5 }),
    heading('Changes', 2, { inMain: true, article: 1 }),
    text('Fixed a bug.', { inMain: true, article: 1, block: 6 }),
    text('Related posts', { inMain: true, block: 7 }),
  ];

  it('reads the article as paragraphs, with headings, link text and images, without page chrome or buttons', () => {
    expect(renderRead(article(), 20_000)).toBe(['# Release notes', 'First sentence. a link', 'Second paragraph.', '[image: Diagram]', '## Changes', 'Fixed a bug.'].join('\n'));
  });

  it('reads the main content when the page has no single article', () => {
    const items = [text('Chrome', { boilerplate: true }), text('Body', { inMain: true, block: 1 }), text('Outside main', { block: 2 })];
    expect(renderRead(items, 20_000)).toBe('Body');
    expect(renderRead([text('Only text', { block: 1 })], 20_000)).toBe('Only text');
    expect(renderRead([], 20_000)).toBe('(no readable text)');
  });

  it('lists the headings with the length of the text below each', () => {
    expect(renderOutline(article(), 20_000).split('\n')).toEqual([
      'heading "Release notes" level=1 ~38 chars',
      'heading "Changes" level=2 ~25 chars',
    ]);
    expect(renderOutline([], 20_000)).toBe('(no headings or text)');
  });

  it('leaves the delta baseline alone', () => {
    const previous: Baseline = { url: 'u', title: 't', modal: '', entries: new Map() };
    expect(render(article(), previous, request('read')).baseline).toBe(previous);
    expect(render(article(), previous, request('outline'))).toMatchObject({ mode: 'outline', baseline: previous });
  });
});

describe('delta', () => {
  it('falls back to the interactive outline when there is nothing to compare with', () => {
    const first = render(shop(), undefined, request('delta'));
    expect(first).toMatchObject({ mode: 'interactive', deltaFallback: true });
    expect(first.text).toContain('[e4] button "Checkout"');
    expect(first.baseline?.entries.size).toBe(7);
  });

  it('says so when nothing changed', () => {
    const { baseline } = render(shop(), undefined, request('interactive'));
    expect(render(shop(), baseline, request('delta'))).toMatchObject({ mode: 'delta', text: '(no changes)' });
  });

  it('writes what was added, changed and removed, by ref', () => {
    const big = () => [...shop(), ...Array.from({ length: 20 }, (_, i) => control(`e${i + 10}`, `Product ${i}`, { depth: 1, parents: ['e3'], inMain: true }))];
    const { baseline } = render(big(), undefined, request('interactive'));
    const next = big().filter((i) => i.ref !== 'e6');
    (next.find((i) => i.ref === 'e4') as OutlineItem).state = ' disabled';
    next.push(control('e40', 'Undo', { depth: 1, parents: ['e3'], inMain: true }));
    const out = render(next, baseline, request('delta'));
    expect(out.mode).toBe('delta');
    expect(out.deltaFallback).toBeUndefined();
    expect(out.text.split('\n').sort()).toEqual(['+ [e40] button "Undo"', '- [e5] contentinfo', '- [e6] link "Imprint"', '~ [e4] button "Checkout" disabled'].sort());
    // The next delta starts from what was just read.
    expect(render(next, out.baseline, request('delta')).text).toBe('(no changes)');
  });

  it('notes a new address, a new title and a dialog that opened or closed', () => {
    const big = () => [...shop(), ...Array.from({ length: 20 }, (_, i) => control(`e${i + 10}`, `Product ${i}`, { depth: 1, parents: ['e3'], inMain: true }))];
    const { baseline } = render(big(), undefined, request('interactive'));
    const withDialog = [...big(), landmark('e50', 'dialog', { name: 'Remove item?', inDialog: true }), control('e51', 'Remove', { depth: 1, parents: ['e50'], inDialog: true })];
    const opened = render(withDialog, baseline, request('delta', { url: 'https://shop.example.test/cart?step=2&token=abc', title: 'Cart (2)' }));
    expect(opened.mode).toBe('delta');
    const lines = opened.text.split('\n');
    expect(lines).toContain('title: "Cart (2)"');
    expect(lines).toContain('modal: opened "Remove item?"');
    expect(lines).toContain('+ [e51] button "Remove"');
    expect(lines.find((l) => l.startsWith('url: '))).not.toContain('abc');
    const closed = render(big(), opened.baseline, request('delta', { url: 'https://shop.example.test/cart?step=2&token=abc', title: 'Cart (2)' }));
    expect(closed.text.split('\n')).toEqual(expect.arrayContaining(['modal: closed', '- [e51] button "Remove"']));
  });

  it('returns the whole interactive outline when the delta would be most of it', () => {
    const { baseline } = render(shop(), undefined, request('interactive'));
    const rebuilt = shop().map((i) => (i.ref ? { ...i, name: `${i.name} new` } : i));
    const out = render(rebuilt, baseline, request('delta'));
    expect(out).toMatchObject({ mode: 'interactive', deltaFallback: true });
    expect(out.text).toContain('[e4] button "Checkout new"');
  });

  it('compares only inside the scope of a scoped snapshot and keeps the rest of the baseline', () => {
    const big = () => [...shop(), ...Array.from({ length: 20 }, (_, i) => control(`e${i + 10}`, `Product ${i}`, { depth: 1, parents: ['e3'], inMain: true }))];
    const { baseline } = render(big(), undefined, request('interactive'));
    const inMain = big().filter((i) => i.ref === 'e3' || i.parents.includes('e3'));
    inMain.pop();
    const scoped = render(inMain, baseline, request('delta', { scope: 'e3' }));
    expect(scoped.text).toBe('- [e29] button "Product 19"');
    // What is outside the scope was not read, so it is neither reported as removed nor forgotten.
    expect(scoped.baseline?.entries.has('e6')).toBe(true);
    expect(scoped.baseline?.entries.has('e29')).toBe(false);
  });

  it('does not make a baseline from part of a page', () => {
    const scoped = render(shop().slice(2, 6), undefined, request('interactive', { scope: 'e3' }));
    expect(scoped.baseline).toBeUndefined();
  });
});

describe('what a snapshot printed', () => {
  const big = () => [...shop(), ...Array.from({ length: 20 }, (_, i) => control(`e${i + 10}`, `Product ${i}`, { depth: 1, parents: ['e3'], inMain: true }))];
  const renamed = (ref: string) => big().map((i) => (i.ref === ref ? { ...i, name: `${i.name} now` } : i));

  it('lists the refs in the text, and none for read and outline', () => {
    expect(render(shop(), undefined, request('interactive')).shown).toEqual(['e1', 'e2', 'e3', 'e4', 'e5', 'e6']);
    expect(render(shop(), undefined, request('interactive', { viewportOnly: true })).shown).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(render(shop(), undefined, request('read')).shown).toEqual([]);
    expect(render(shop(), undefined, request('outline')).shown).toEqual([]);
  });

  it('lists only the refs of lines that fit', () => {
    const items = [landmark('e1', 'main', { inMain: true }), ...Array.from({ length: 30 }, (_, i) => control(`e${i + 2}`, `Row action ${i}`, { depth: 1, parents: ['e1'], inMain: true, inViewport: i < 4 }))];
    const out = render(items, undefined, request('interactive', { maxChars: 200 }));
    expect(out.text).toMatch(/truncated/);
    expect(out.shown.length).toBeGreaterThan(1);
    expect(out.shown.length).toBeLessThan(31);
    for (const ref of ['e1', ...Array.from({ length: 30 }, (_, i) => `e${i + 2}`)]) expect(out.shown.includes(ref)).toBe(out.text.includes(`[${ref}] `));
  });

  it('lists in a delta the refs of added and changed lines only', () => {
    const { baseline } = render(big(), undefined, request('interactive'));
    const next = [...renamed('e4').filter((i) => i.ref !== 'e29'), control('e40', 'Undo', { depth: 1, parents: ['e3'], inMain: true })];
    expect(render(next, baseline, request('delta')).shown.sort()).toEqual(['e4', 'e40']);
  });

  it('keeps off the baseline a change that viewport_only left out', () => {
    const { baseline } = render(big(), undefined, request('interactive'));
    // e6 is off screen.
    const next = renamed('e6');
    const seen = render(next, baseline, request('interactive', { viewportOnly: true }));
    expect(seen.text).not.toContain('Imprint');
    expect(render(next, seen.baseline, request('delta')).text).toBe('~ [e6] link "Imprint now"');
    const hidden = render(next, baseline, request('delta', { viewportOnly: true }));
    expect(hidden.text).toBe('(no changes)');
    expect(render(next, hidden.baseline, request('delta')).text).toBe('~ [e6] link "Imprint now"');
  });

  it('keeps off the baseline what a snapshot was too long to print', () => {
    const { baseline } = render(big(), undefined, request('interactive'));
    const next = renamed('e6');
    const cut = render(next, baseline, request('interactive', { maxChars: 500 }));
    expect(cut.text).toMatch(/truncated/);
    expect(cut.text).not.toContain('Imprint');
    expect(render(next, cut.baseline, request('delta')).text).toBe('~ [e6] link "Imprint now"');
  });

  it('starts the baseline from what was printed when nothing came before', () => {
    const first = render(shop(), undefined, request('interactive', { viewportOnly: true }));
    expect([...(first.baseline?.entries.keys() ?? [])].filter((key) => /^e\d+$/.test(key))).toEqual(['e1', 'e2', 'e3', 'e4']);
  });

  it('does not take a landmark that full mode kept for its text as part of the interactive outline', () => {
    const items = [landmark('e1', 'main', { inMain: true }), text('Hello.', { depth: 1, parents: ['e1'], inMain: true }), landmark('e2', 'nav', { boilerplate: true }), control('e3', 'Home', { role: 'link', depth: 1, parents: ['e2'], boilerplate: true })];
    const full = render(items, undefined, request('full'));
    expect(full.text).toContain('[e1] main');
    expect(render(items, full.baseline, request('delta')).text).toBe('(no changes)');
  });
});

describe('hints', () => {
  it('names the icon of the common icon sets', () => {
    expect(iconFromClass('fa fa-trash')).toBe('trash');
    expect(iconFromClass('lucide lucide-pencil')).toBe('pencil');
    expect(iconFromClass('icon icon-close')).toBe('close');
    expect(iconFromClass('fa-solid fa-2x btn')).toBe('');
    expect(iconFromValue('#icon-trash')).toBe('trash');
    expect(iconFromValue('/sprite.svg#edit')).toBe('edit');
    expect(iconFromValue('')).toBe('');
  });

  it('uses an id that says something, never a generated one or one that names a secret', () => {
    expect(describingIdent('save-draft')).toBe('save-draft');
    expect(describingIdent(':r1:')).toBe('');
    expect(describingIdent('radix-1234')).toBe('');
    expect(describingIdent('reveal-password')).toBe('');
    expect(describingIdent('mat_khau_toggle')).toBe('');
  });

  it('prefers the icon, then the description, then the id', () => {
    expect(ownHint({ icon: 'trash', description: 'Remove', idents: ['x1'] })).toBe('icon:trash');
    expect(ownHint({ description: '  Remove   this row ', idents: ['x1'] })).toBe('Remove this row');
    expect(ownHint({ idents: [null, ':r2:', 'row-delete'] })).toBe('id:row-delete');
    expect(ownHint({ idents: [] })).toBe('');
    expect(contextHint('  Invoice   #1042 ')).toBe('in:Invoice #1042');
    expect(contextHint('')).toBe('');
  });

  it('shortens a link address and leaves credentials out of it', () => {
    const page = 'https://shop.example.test/cart';
    expect(shortHref('/orders/7?tab=items#top', page)).toBe('/orders/7?tab=items');
    expect(shortHref('https://other.example.test/a', page)).toBe('https://other.example.test/a');
    expect(shortHref('/reset?token=abc123secret', page)).not.toContain('abc123secret');
    expect(shortHref('https://user:pw@other.example.test/a', page)).not.toContain('pw@');
    expect(shortHref('javascript:alert(1)', page)).toBe('');
    expect(shortHref(null, page)).toBe('');
  });

  it('hints a control without a name, and leaves a uniquely named one alone', () => {
    const items = [control('e1', '', { own: () => 'icon:trash', context: () => 'in:Row 1' }), control('e2', 'Save', { own: () => 'id:save' }), control('e3', '', { role: 'link', context: () => 'in:Card' })];
    addHints(items);
    expect(items.map((i) => i.hint)).toEqual(['icon:trash', undefined, 'in:Card']);
  });

  it('tells apart controls that share role and name by the first kind of hint that differs for all', () => {
    const rows = [control('e1', 'Edit', { own: () => 'icon:pencil', context: () => 'in:Invoice #1' }), control('e2', 'Edit', { own: () => 'icon:pencil', context: () => 'in:Invoice #2' })];
    addHints(rows);
    expect(rows.map((i) => i.hint)).toEqual(['in:Invoice #1', 'in:Invoice #2']);

    const own = [control('e1', 'Open', { own: () => 'id:open-left', context: () => 'in:Panel' }), control('e2', 'Open', { own: () => 'id:open-right', context: () => 'in:Panel' })];
    addHints(own);
    expect(own.map((i) => i.hint)).toEqual(['id:open-left', 'id:open-right']);

    const neither = [control('e1', 'Go', { own: () => 'icon:arrow', context: () => 'in:A' }), control('e2', 'Go', { own: () => 'icon:arrow', context: () => 'in:A' }), control('e3', 'Go', { context: () => 'in:B' })];
    addHints(neither);
    expect(neither.map((i) => i.hint)).toEqual(['icon:arrow in:A', 'icon:arrow in:A', 'in:B']);
  });

  it('keeps a hint within its length', () => {
    const items = [control('e1', ''), control('e2', '')];
    items.forEach((i, n) => (i.own = () => `${'long description '.repeat(4)}${n}`));
    items.forEach((i, n) => (i.context = () => `in:${'row '.repeat(12)}${n}`));
    addHints(items);
    for (const i of items) expect((i.hint as string).length).toBeLessThanOrEqual(HINT_MAX);
  });

  it('asks for hint sources only when a hint is needed', () => {
    const own = vi.fn(() => 'icon:x');
    const items = [control('e1', 'Unique', { own })];
    addHints(items);
    expect(own).not.toHaveBeenCalled();
  });
});
