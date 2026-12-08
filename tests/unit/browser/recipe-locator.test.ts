import type { OutlineItem } from '@/browser/outline/items';
import { CANDIDATE_NAME_MAX, locate, locatorFor, MAX_CANDIDATES } from '@/browser/recipes/locator';

let next = 0;
const landmark = (role: string, name = '', parents: string[] = []): OutlineItem => ({ kind: 'landmark', role, name, state: '', ref: `l${++next}`, parents }) as unknown as OutlineItem;
const control = (role: string, name: string, parents: string[] = [], extra: Partial<OutlineItem> = {}): OutlineItem => ({ kind: 'control', role, name, state: '', ref: `c${++next}`, parents, ...extra }) as unknown as OutlineItem;

function page() {
  const main = landmark('main');
  const form = landmark('form', 'Sign in', [main.ref as string]);
  const footer = landmark('contentinfo');
  const email = control('textbox', 'Email address', [main.ref as string, form.ref as string]);
  const password = control('textbox', 'Password', [main.ref as string, form.ref as string], { sensitive: true });
  const submit = control('button', 'Sign in', [main.ref as string, form.ref as string]);
  const saveTop = control('button', 'Save', [main.ref as string], { hint: 'Invoice #1041' });
  const saveForm = control('button', 'Save', [main.ref as string, form.ref as string], { state: ' disabled' });
  const saveFooter = control('button', 'Save draft', [footer.ref as string]);
  return { items: [main, form, email, password, submit, saveTop, saveForm, footer, saveFooter], email, password, submit, saveTop, saveForm, saveFooter };
}

describe('Semantic Locator: resolution', () => {
  it('finds the one control with that role whose name contains the text, whatever its case', () => {
    const p = page();
    expect(locate(p.items, { role: 'textbox', name: 'email' })).toEqual({ ok: true, item: p.email });
    expect(locate(p.items, { role: 'button', name: 'SIGN IN' })).toEqual({ ok: true, item: p.submit });
  });

  it('matches the whole name only with exact', () => {
    const p = page();
    expect(locate(p.items, { role: 'button', name: 'Save draft', exact: true })).toEqual({ ok: true, item: p.saveFooter });
    expect(locate(p.items, { role: 'button', name: 'save draft', exact: true })).toMatchObject({ ok: false, drift: 'not_found' });
  });

  it('reports not_found with the controls of that role, and never picks the closest', () => {
    const p = page();
    const found = locate(p.items, { role: 'button', name: 'Submit' });
    expect(found).toMatchObject({ ok: false, drift: 'not_found' });
    if (found.ok || !('drift' in found)) throw new Error('expected drift');
    expect(found.candidates.map((candidate) => candidate.name)).toEqual(['Sign in', 'Save', 'Save', 'Save draft']);
  });

  it('reports ambiguous with exactly the matches, each with what tells it apart', () => {
    const p = page();
    const found = locate(p.items, { role: 'button', name: 'Save' });
    if (found.ok || !('drift' in found)) throw new Error('expected drift');
    expect(found.drift).toBe('ambiguous');
    expect(found.candidates).toEqual([
      { role: 'button', name: 'Save', landmark: 'main', hint: 'Invoice #1041', disabled: false },
      { role: 'button', name: 'Save', landmark: 'form "Sign in"', hint: '', disabled: true },
      { role: 'button', name: 'Save draft', landmark: 'contentinfo', hint: '', disabled: false },
    ]);
  });

  it('narrows by a landmark around the control, named by role or by role and label', () => {
    const p = page();
    expect(locate(p.items, { role: 'button', name: 'Save', landmark: 'contentinfo' })).toEqual({ ok: true, item: p.saveFooter });
    expect(locate(p.items, { role: 'button', name: 'Sign in', landmark: 'form "Sign in"' })).toEqual({ ok: true, item: p.submit });
    expect(locate(p.items, { role: 'button', name: 'Sign in', landmark: 'form "Checkout"' })).toMatchObject({ ok: false, drift: 'not_found' });
    // An outer landmark counts too.
    expect(locate(p.items, { role: 'button', name: 'Sign in', landmark: 'main' })).toEqual({ ok: true, item: p.submit });
  });

  it('picks the nth match, and an nth that names none is drift, not the nearest one', () => {
    const p = page();
    expect(locate(p.items, { role: 'button', name: 'Save', nth: 0 })).toEqual({ ok: true, item: p.saveTop });
    expect(locate(p.items, { role: 'button', name: 'Save', nth: 2 })).toEqual({ ok: true, item: p.saveFooter });
    expect(locate(p.items, { role: 'button', name: 'Save', nth: 3 })).toMatchObject({ ok: false, drift: 'ambiguous' });
    expect(locate(p.items, { role: 'textbox', name: 'Email', nth: 1 })).toMatchObject({ ok: false, drift: 'not_found' });
  });

  it('refuses the one control it names when that is disabled or sensitive, and tries nothing else', () => {
    const p = page();
    expect(locate(p.items, { role: 'button', name: 'Save', nth: 1 })).toEqual({ ok: false, refused: 'disabled' });
    expect(locate(p.items, { role: 'textbox', name: 'Password' })).toEqual({ ok: false, refused: 'sensitive' });
  });

  it('never lists a sensitive field as a candidate, and clips what it lists', () => {
    const p = page();
    const missing = locate(p.items, { role: 'textbox', name: 'Phone' });
    if (missing.ok || !('drift' in missing)) throw new Error('expected drift');
    expect(missing.candidates.map((candidate) => candidate.name)).toEqual(['Email address']);

    const many = Array.from({ length: 40 }, (_, index) => control('link', `${'x'.repeat(200)} ${index}`));
    const found = locate(many, { role: 'link', name: 'nothing like it' });
    if (found.ok || !('drift' in found)) throw new Error('expected drift');
    expect(found.candidates).toHaveLength(MAX_CANDIDATES);
    expect(found.candidates.every((candidate) => candidate.name.length <= CANDIDATE_NAME_MAX)).toBe(true);
    expect(Object.keys(found.candidates[0] ?? {}).sort()).toEqual(['disabled', 'hint', 'landmark', 'name', 'role']);
  });
});

describe('Semantic Locator: the locator of a control', () => {
  it('writes the shortest locator that finds the control again', () => {
    const p = page();
    for (const item of [p.email, p.submit, p.saveTop, p.saveFooter]) {
      const locator = locatorFor(p.items, item);
      expect(locator).not.toBeNull();
      expect(locate(p.items, locator!)).toEqual({ ok: true, item });
    }
    expect(locatorFor(p.items, p.email)).toEqual({ role: 'textbox', name: 'Email address', exact: true });
  });

  it('adds the landmark, then the position, only when the name is shared', () => {
    const main = landmark('main');
    const list = landmark('region', 'Invoices', [main.ref as string]);
    const first = control('button', 'Edit', [main.ref as string, list.ref as string]);
    const second = control('button', 'Edit', [main.ref as string, list.ref as string]);
    const other = control('button', 'Edit', [main.ref as string]);
    const items = [main, list, first, second, other];
    expect(locatorFor(items, second)).toEqual({ role: 'button', name: 'Edit', exact: true, landmark: 'region "Invoices"', nth: 1 });
    expect(locate(items, locatorFor(items, second)!)).toEqual({ ok: true, item: second });
    expect(locate(items, locatorFor(items, other)!)).toEqual({ ok: true, item: other });
  });

  it('has no locator for a control without a name', () => {
    const unnamed = control('button', '');
    expect(locatorFor([unnamed], unnamed)).toBeNull();
  });
});
