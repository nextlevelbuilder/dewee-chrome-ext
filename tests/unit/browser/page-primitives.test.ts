/**
 * The contract 2 primitives of the bundled page script: hover, scrolling a container, choosing an
 * option, reading an element, waiting inside the page, key combinations and what stands in the way.
 */
import { pageRun, type PageRequest, type PageResponse } from '@/browser/snapshot';

const STATE_KEY = '__deweeBrowserControl';
const WAITS_KEY = '__deweeBrowserWaits';
const origins = () => [location.origin];

/**
 * `mode`: a mode snapshot (contract 2), where landmarks get a ref of their own; `interactive` leaves
 * out a landmark that holds nothing to use, `full` keeps it. `null`: the contract 1 outline.
 */
function snapshot(generation = 1, mode: 'interactive' | 'full' | null = 'interactive'): string {
  const response = pageRun({ op: 'snapshot', origins: origins(), generation, maxChars: 20_000, ...(mode ? { mode } : {}) });
  if (!response.ok || response.op !== 'snapshot') throw new Error(`snapshot failed: ${JSON.stringify(response)}`);
  return response.text;
}

function refOf(text: string, needle: string): string {
  const line = text.split('\n').find((l) => /\[e\d+\]/.test(l) && l.includes(needle));
  const ref = line?.match(/\[(e\d+)\]/)?.[1];
  if (!ref) throw new Error(`no ref for ${needle} in\n${text}`);
  return ref;
}

type WithoutOrigins<T> = T extends unknown ? Omit<T, 'origins'> : never;
const run = (request: WithoutOrigins<PageRequest>) => pageRun({ ...request, origins: origins() } as PageRequest) as PageResponse | Promise<PageResponse>;
/** Pointer checks land on whatever is asked for, as if nothing covered it. */
const uncovered = () => {
  document.elementFromPoint = vi.fn(() => null);
};
const hitting = (el: Element | null) => {
  document.elementFromPoint = vi.fn(() => el);
};

beforeEach(() => {
  delete (globalThis as Record<string, unknown>)[STATE_KEY];
  delete (globalThis as Record<string, unknown>)[WAITS_KEY];
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
  Element.prototype.scrollIntoView = vi.fn();
  uncovered();
  document.title = 'Orders';
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('hover', () => {
  it('runs the hover handlers of the element and nothing that activates it', () => {
    document.body.innerHTML = '<button id="menu" type="button">Account</button>';
    const button = document.getElementById('menu') as HTMLButtonElement;
    const seen: string[] = [];
    for (const type of ['mouseover', 'mouseenter', 'mousemove', 'mousedown', 'mouseup', 'click']) button.addEventListener(type, () => seen.push(type));
    const ref = refOf(snapshot(), 'Account');
    hitting(button);
    expect(run({ op: 'hover', generation: 1, ref })).toEqual({ ok: true, op: 'hover' });
    expect(seen).toEqual(['mouseover', 'mouseenter', 'mousemove']);
  });

  it('refuses an element that is covered, saying what covers it', () => {
    document.body.innerHTML = '<button id="menu" type="button">Account</button><div role="dialog" id="modal"><p id="inner">Cookies</p></div>';
    const ref = refOf(snapshot(), 'Account');
    hitting(document.getElementById('inner'));
    const onOver = vi.fn();
    document.getElementById('menu')?.addEventListener('mouseover', onOver);
    expect(run({ op: 'hover', generation: 1, ref })).toEqual({ ok: false, code: 'element_obscured', details: { obscured_by_role: 'dialog' } });
    expect(onOver).not.toHaveBeenCalled();
  });

  it('refuses a ref of an older snapshot', () => {
    document.body.innerHTML = '<button type="button">Account</button>';
    const ref = refOf(snapshot(), 'Account');
    snapshot(2);
    expect(run({ op: 'hover', generation: 1, ref })).toEqual({ ok: false, code: 'stale_ref' });
  });
});

describe('what stands in the way', () => {
  const covered = (cover: string) => {
    document.body.innerHTML = `<button id="go" type="button">Continue</button><div id="cover">${cover}</div>`;
    const ref = refOf(snapshot(), 'Continue');
    hitting(document.querySelector('#cover > *') ?? document.getElementById('cover'));
    return run({ op: 'click', generation: 1, ref });
  };

  it.each([
    ['a sign-in wall', '<form><input type="password" name="pw"><button>Sign in</button></form>', 'login_required'],
    ['a verification code', '<form><input autocomplete="one-time-code"></form>', 'mfa_required'],
    ['a payment form', '<form><input autocomplete="cc-number"></form>', 'payment_form'],
    ['a CAPTCHA frame', '<div><iframe title="reCAPTCHA" src="about:blank"></iframe></div>', 'captcha_detected'],
    ['a CAPTCHA widget', '<div class="cf-turnstile" data-sitekey="k"></div>', 'captcha_detected'],
  ])('reports %s as a step for the person, never its text', (_name, cover, reason) => {
    const response = covered(cover);
    expect(response).toEqual({ ok: false, code: 'human_step_required', details: { reason } });
  });

  it('reports an ordinary cover as obscured', () => {
    expect(covered('<p>We use cookies</p>')).toEqual({ ok: false, code: 'element_obscured', details: { obscured_by_role: 'overlay' } });
  });

  it('does not press the element behind a cover', () => {
    document.body.innerHTML = '<button id="go" type="button">Continue</button><div id="cover" role="menu"><span>Options</span></div>';
    const onClick = vi.fn();
    document.getElementById('go')?.addEventListener('click', onClick);
    const ref = refOf(snapshot(), 'Continue');
    hitting(document.querySelector('#cover span'));
    expect(run({ op: 'click', generation: 1, ref })).toEqual({ ok: false, code: 'element_obscured', details: { obscured_by_role: 'menu' } });
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe('scroll', () => {
  const scrollable = (el: HTMLElement, sizes: Partial<Record<'scrollHeight' | 'clientHeight' | 'scrollWidth' | 'clientWidth', number>>) => {
    for (const [name, value] of Object.entries(sizes)) Object.defineProperty(el, name, { configurable: true, value });
    const scrollBy = vi.fn();
    (el as unknown as { scrollBy: unknown }).scrollBy = scrollBy;
    return scrollBy;
  };

  beforeEach(() => {
    document.body.innerHTML = `
      <div id="panel" style="overflow-y: auto; overflow-x: hidden"><ul><li><button type="button">Row 40</button></li></ul></div>
      <div id="wide" style="overflow-x: scroll"><button type="button">Column 12</button></div>
      <button type="button">Outside</button>`;
    window.scrollBy = vi.fn() as unknown as typeof window.scrollBy;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
  });

  it('scrolls the container the element sits in, not the window', () => {
    const panel = document.getElementById('panel') as HTMLElement;
    const scrollBy = scrollable(panel, { scrollHeight: 2000, clientHeight: 400 });
    const ref = refOf(snapshot(), 'Row 40');
    expect(run({ op: 'scroll', direction: 'down', amount: 'page', ref, generation: 1 })).toEqual({ ok: true, op: 'scroll' });
    expect(scrollBy).toHaveBeenCalledWith({ top: 360 });
    expect(run({ op: 'scroll', direction: 'up', amount: 'half', ref, generation: 1 })).toEqual({ ok: true, op: 'scroll' });
    expect(scrollBy).toHaveBeenLastCalledWith({ top: -200 });
    expect(window.scrollBy).not.toHaveBeenCalled();
  });

  it('scrolls sideways in a container that scrolls that way', () => {
    const wide = document.getElementById('wide') as HTMLElement;
    const scrollBy = scrollable(wide, { scrollWidth: 3000, clientWidth: 500 });
    const ref = refOf(snapshot(), 'Column 12');
    expect(run({ op: 'scroll', direction: 'right', amount: 'half', ref, generation: 1 })).toEqual({ ok: true, op: 'scroll' });
    expect(scrollBy).toHaveBeenCalledWith({ left: 250 });
    expect(run({ op: 'scroll', direction: 'left', amount: 'page', ref, generation: 1 })).toEqual({ ok: true, op: 'scroll' });
    expect(scrollBy).toHaveBeenLastCalledWith({ left: -450 });
  });

  it('scrolls the window when nothing around the element scrolls, and without a ref', () => {
    const ref = refOf(snapshot(), 'Outside');
    expect(run({ op: 'scroll', direction: 'down', amount: 'page', ref, generation: 1 })).toEqual({ ok: true, op: 'scroll' });
    expect(window.scrollBy).toHaveBeenLastCalledWith({ top: 720 });
    expect(run({ op: 'scroll', direction: 'right', amount: 'half' })).toEqual({ ok: true, op: 'scroll' });
    expect(window.scrollBy).toHaveBeenLastCalledWith({ left: 600 });
    expect(run({ op: 'scroll', direction: 'up', amount: 'page' })).toEqual({ ok: true, op: 'scroll' });
    expect(window.scrollBy).toHaveBeenLastCalledWith({ top: -720 });
  });

  it('brings an element into view', () => {
    const ref = refOf(snapshot(), 'Row 40');
    const row = document.querySelector('#panel button') as HTMLElement;
    row.scrollIntoView = vi.fn();
    expect(run({ op: 'scroll', direction: 'into_view', amount: 'page', ref, generation: 1 })).toEqual({ ok: true, op: 'scroll' });
    expect(row.scrollIntoView).toHaveBeenCalledWith({ block: 'center', inline: 'center' });
    expect(window.scrollBy).not.toHaveBeenCalled();
  });

  it('refuses a stale or missing ref without scrolling anything', () => {
    const ref = refOf(snapshot(), 'Row 40');
    expect(run({ op: 'scroll', direction: 'down', amount: 'page', ref: 'e999', generation: 1 })).toEqual({ ok: false, code: 'element_not_found' });
    snapshot(2);
    expect(run({ op: 'scroll', direction: 'down', amount: 'page', ref, generation: 1 })).toEqual({ ok: false, code: 'stale_ref' });
    expect(window.scrollBy).not.toHaveBeenCalled();
  });
});

describe('select', () => {
  const native = () => {
    document.body.innerHTML = `
      <label for="country">Country</label>
      <select id="country">
        <option value="">Choose</option>
        <option value="vn">Viet Nam</option>
        <option value="de" disabled>Germany</option>
        <optgroup label="Closed" disabled><option value="xx">Nowhere</option></optgroup>
      </select>`;
    const select = document.getElementById('country') as HTMLSelectElement;
    const events: string[] = [];
    select.addEventListener('input', () => events.push('input'));
    select.addEventListener('change', () => events.push('change'));
    const ref = refOf(snapshot(), 'Country');
    hitting(select);
    return { select, events, ref };
  };

  it('chooses an option of a native dropdown by label or value and tells the page', async () => {
    const { select, events, ref } = native();
    await expect(run({ op: 'select', generation: 1, ref, label: 'viet nam' })).toEqual({ ok: true, op: 'select', value: 'Viet Nam' });
    expect(select.value).toBe('vn');
    expect(events).toEqual(['input', 'change']);
    // Already chosen: nothing is announced again.
    expect(run({ op: 'select', generation: 1, ref, value: 'vn' })).toEqual({ ok: true, op: 'select', value: 'Viet Nam' });
    expect(events).toEqual(['input', 'change']);
  });

  it('refuses an option that is not there or is disabled, changing nothing', () => {
    const { select, events, ref } = native();
    expect(run({ op: 'select', generation: 1, ref, label: 'France' })).toEqual({ ok: false, code: 'element_not_found' });
    expect(run({ op: 'select', generation: 1, ref, value: 'de' })).toEqual({ ok: false, code: 'element_disabled' });
    expect(run({ op: 'select', generation: 1, ref, value: 'xx' })).toEqual({ ok: false, code: 'element_disabled' });
    // A value is matched exactly; a label is not taken for one.
    expect(run({ op: 'select', generation: 1, ref, value: 'Viet Nam' })).toEqual({ ok: false, code: 'element_not_found' });
    expect(select.value).toBe('');
    expect(events).toEqual([]);
  });

  const bulk = () => {
    document.body.innerHTML = `
      <select id="bulk" aria-label="Action">
        <option value="">With selected…</option>
        <option value="1">Archive</option>
        <option value="2">Delete account</option>
        <option value="3">Delete everything</option>
      </select>`;
    const select = document.getElementById('bulk') as HTMLSelectElement;
    const events: string[] = [];
    select.addEventListener('input', () => events.push('input'));
    select.addEventListener('change', () => events.push('change'));
    const ref = refOf(snapshot(), 'Action');
    hitting(select);
    return { select, events, ref };
  };

  it('reports a native option whose label reads as high risk instead of choosing it, however it was named', () => {
    const { select, events, ref } = bulk();
    const waits = { ok: true, op: 'select', needApproval: true, label: 'Delete account' };
    expect(run({ op: 'select', generation: 1, ref, value: '2' })).toEqual(waits);
    expect(run({ op: 'select', generation: 1, ref, label: 'delete account' })).toEqual(waits);
    // What the person accepted for another option, or for the raw value, does not let this one through.
    expect(run({ op: 'select', generation: 1, ref, value: '2', approved: 'Delete everything' })).toEqual(waits);
    expect(run({ op: 'select', generation: 1, ref, value: '2', approved: '2' })).toEqual(waits);
    expect(select.value).toBe('');
    expect(events).toEqual([]);
    expect(run({ op: 'select', generation: 1, ref, value: '2', approved: 'Delete account' })).toEqual({ ok: true, op: 'select', value: 'Delete account' });
    expect(select.value).toBe('2');
    expect(events).toEqual(['input', 'change']);
  });

  it('reports any option of a dropdown that needs confirmation, and chooses a plain one elsewhere without asking', () => {
    const { select, events, ref } = bulk();
    expect(run({ op: 'select', generation: 1, ref, value: '1', confirm: true })).toEqual({ ok: true, op: 'select', needApproval: true, label: 'Archive' });
    expect(events).toEqual([]);
    expect(run({ op: 'select', generation: 1, ref, value: '1', confirm: true, approved: 'Archive' })).toEqual({ ok: true, op: 'select', value: 'Archive' });
    expect(select.value).toBe('1');
    // Already chosen: nothing would change, so there is nothing to confirm.
    expect(run({ op: 'select', generation: 1, ref, value: '1', confirm: true })).toEqual({ ok: true, op: 'select', value: 'Archive' });
    expect(events).toEqual(['input', 'change']);
  });

  it('makes the option the only choice of a multiple select', () => {
    document.body.innerHTML = '<select id="tags" multiple aria-label="Tags"><option value="a" selected>Alpha</option><option value="b" selected>Beta</option><option value="c">Gamma</option></select>';
    const select = document.getElementById('tags') as HTMLSelectElement;
    const ref = refOf(snapshot(), 'Tags');
    hitting(select);
    expect(run({ op: 'select', generation: 1, ref, value: 'c' })).toEqual({ ok: true, op: 'select', value: 'Gamma' });
    expect([...select.selectedOptions].map((option) => option.value)).toEqual(['c']);
  });

  it('refuses a dropdown that holds a secret, a covered one and an element that is no dropdown', () => {
    document.body.innerHTML = `
      <select id="pin" name="pin" aria-label="PIN digit"><option>1</option><option>2</option></select>
      <select id="size" aria-label="Size"><option>S</option><option>M</option></select>
      <button type="button">Plain</button>
      <div id="cover" role="dialog"><p>Wait</p></div>`;
    const text = snapshot();
    expect(run({ op: 'select', generation: 1, ref: refOf(text, 'PIN digit'), label: '2' })).toEqual({ ok: false, code: 'sensitive_field' });
    expect((document.getElementById('pin') as HTMLSelectElement).value).toBe('1');
    hitting(document.querySelector('#cover p'));
    expect(run({ op: 'select', generation: 1, ref: refOf(text, 'Size'), label: 'M' })).toEqual({ ok: false, code: 'element_obscured', details: { obscured_by_role: 'dialog' } });
    expect((document.getElementById('size') as HTMLSelectElement).value).toBe('S');
    expect(run({ op: 'select', generation: 1, ref: refOf(text, 'Plain'), label: 'M' })).toEqual({ ok: false, code: 'element_not_interactable' });
  });

  const custom = (open: boolean) => {
    document.body.innerHTML = `
      <div id="combo" role="combobox" tabindex="0" aria-label="Plan" aria-controls="plans" aria-expanded="${open}">Free</div>
      <ul id="plans" role="listbox" ${open ? '' : 'hidden'}>
        <li role="option" data-value="free">Free</li>
        <li role="option" data-value="pro">Pro plan</li>
        <li role="option" data-value="max" aria-disabled="true">Max</li>
      </ul>`;
    const combo = document.getElementById('combo') as HTMLElement;
    const list = document.getElementById('plans') as HTMLElement;
    const chosen: string[] = [];
    for (const option of list.querySelectorAll('[role="option"]')) option.addEventListener('click', () => chosen.push(option.getAttribute('data-value') ?? ''));
    // A pointer lands on whatever is pressed.
    const pressed: Element[] = [];
    const scrollIntoView = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
    scrollIntoView.mockImplementation(function (this: Element) {
      pressed.push(this);
    });
    document.elementFromPoint = vi.fn(() => pressed.at(-1) ?? null);
    return { combo, list, chosen, ref: refOf(snapshot(), 'Plan') };
  };

  it('presses the option of an open ARIA dropdown, by label or by value', async () => {
    const { chosen, ref } = custom(true);
    await expect(Promise.resolve(run({ op: 'select', generation: 1, ref, label: 'Pro plan' }))).resolves.toEqual({ ok: true, op: 'select', value: 'Pro plan' });
    await expect(Promise.resolve(run({ op: 'select', generation: 1, ref, value: 'free' }))).resolves.toEqual({ ok: true, op: 'select', value: 'Free' });
    expect(chosen).toEqual(['pro', 'free']);
    await expect(Promise.resolve(run({ op: 'select', generation: 1, ref, value: 'max' }))).resolves.toEqual({ ok: false, code: 'element_disabled' });
    await expect(Promise.resolve(run({ op: 'select', generation: 1, ref, label: 'Team' }))).resolves.toEqual({ ok: false, code: 'element_not_found' });
    expect(chosen).toEqual(['pro', 'free']);
  });

  it('opens a closed ARIA dropdown first and waits for its options', async () => {
    const { combo, list, chosen, ref } = custom(false);
    combo.addEventListener('click', () => setTimeout(() => list.removeAttribute('hidden'), 120));
    await expect(run({ op: 'select', generation: 1, ref, label: 'Pro plan' })).resolves.toEqual({ ok: true, op: 'select', value: 'Pro plan' });
    expect(chosen).toEqual(['pro']);
  });

  const risky = (list: HTMLElement) => {
    const option = list.querySelector('[data-value="pro"]') as HTMLElement;
    option.textContent = 'Cancel subscription';
    return option;
  };

  it('reports a high-risk option of an open ARIA dropdown instead of pressing it', async () => {
    const { list, chosen, ref } = custom(true);
    risky(list);
    const waits = { ok: true, op: 'select', needApproval: true, label: 'Cancel subscription' };
    await expect(Promise.resolve(run({ op: 'select', generation: 1, ref, value: 'pro' }))).resolves.toEqual(waits);
    await expect(Promise.resolve(run({ op: 'select', generation: 1, ref, value: 'pro', approved: 'pro' }))).resolves.toEqual(waits);
    expect(chosen).toEqual([]);
    await expect(Promise.resolve(run({ op: 'select', generation: 1, ref, value: 'pro', approved: 'Cancel subscription' }))).resolves.toEqual({ ok: true, op: 'select', value: 'Cancel subscription' });
    expect(chosen).toEqual(['pro']);
  });

  it('opens a closed ARIA dropdown, then reports the high-risk option it found without pressing it', async () => {
    const { combo, list, chosen, ref } = custom(false);
    risky(list);
    combo.addEventListener('click', () => list.removeAttribute('hidden'));
    await expect(run({ op: 'select', generation: 1, ref, value: 'pro' })).resolves.toEqual({ ok: true, op: 'select', needApproval: true, label: 'Cancel subscription', opened: true });
    expect(chosen).toEqual([]);
  });

  it('does not open a closed ARIA dropdown that needs confirmation before the person accepted', async () => {
    const { combo, list, chosen, ref } = custom(false);
    const opens = vi.fn(() => list.removeAttribute('hidden'));
    combo.addEventListener('click', opens);
    expect(run({ op: 'select', generation: 1, ref, label: 'Pro plan', confirm: true })).toEqual({ ok: true, op: 'select', needApproval: true });
    expect(opens).not.toHaveBeenCalled();
    // Accepted in other words than the option carries: opened, and the person is shown its label.
    await expect(run({ op: 'select', generation: 1, ref, value: 'pro', confirm: true, approved: 'pro' })).resolves.toEqual({ ok: true, op: 'select', needApproval: true, label: 'Pro plan', opened: true });
    expect(opens).toHaveBeenCalledTimes(1);
    expect(chosen).toEqual([]);
    await expect(Promise.resolve(run({ op: 'select', generation: 1, ref, value: 'pro', confirm: true, approved: 'Pro plan' }))).resolves.toEqual({ ok: true, op: 'select', value: 'Pro plan' });
    expect(chosen).toEqual(['pro']);
  });

  it('reports an option that never shows after opening as a possible effect', async () => {
    vi.useFakeTimers();
    const { ref } = custom(false);
    const answer = run({ op: 'select', generation: 1, ref, label: 'Pro plan' });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(answer).resolves.toEqual({ ok: false, code: 'element_not_found', effect: 'maybe' });
  });
});

describe('extract', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <main id="orders" aria-label="Orders">
        <h1>Order   1042</h1>
        <p>Shipped <span style="display:none">internal note</span> on Monday</p>
        <div aria-hidden="true">screen-reader hidden</div>
        <script>var leaked = 'script text';</script>
        <label>Card <input name="card_number" value="4111111111111111"></label>
        <label>Note <input name="note" value="Leave at door"></label>
        <label>Password <input type="password" value="hunter2-secret"></label>
        <section aria-label="Lines">
          <table>
            <tr><th>Item</th><th>Total</th></tr>
            <tr><td>Shoes</td><td>$12.00</td></tr>
            <tr style="display:none"><td>Hidden</td><td>$0</td></tr>
            <tr><td>CVV</td><td><input name="cvv" value="123"></td></tr>
          </table>
        </section>
        <nav aria-label="Links">
          <a href="/orders/1042" title="Open order">Order 1042</a>
          <a href="https://help.example.test/returns">Returns</a>
          <a href="javascript:steal()">Script link</a>
          <a href="data:text/html,x">Data link</a>
          <a href="/hidden" style="display:none">Hidden link</a>
        </nav>
      </main>`;
  });
  const extract = (needle: string, kind: 'text' | 'table' | 'links' | 'attr', extra: Record<string, unknown> = {}) =>
    run({ op: 'extract', generation: 1, ref: refOf(snapshot(1, 'full'), needle), kind, maxChars: 20_000, ...extra } as WithoutOrigins<PageRequest>) as PageResponse;

  it('reads the visible text of an element, one line per block, with secrets redacted', () => {
    const response = extract('main "Orders"', 'text');
    expect(response).toMatchObject({ ok: true, op: 'extract', kind: 'text', title: 'Orders', truncated: false });
    const text = (response as { text: string }).text;
    expect(text).toContain('Order 1042\nShipped on Monday');
    expect(text).toContain('Note Leave at door');
    expect(text).toContain('Card [redacted]');
    expect(text).toContain('Password [redacted]');
    for (const hidden of ['internal note', 'screen-reader hidden', 'script text', '4111111111111111', 'hunter2-secret', '123', 'Hidden link']) expect(text).not.toContain(hidden);
  });

  it('cuts long text at the limit and says so', () => {
    const response = extract('main "Orders"', 'text', { maxChars: 20 }) as { text: string; truncated: boolean };
    expect(response.truncated).toBe(true);
    expect(response.text.length).toBeLessThanOrEqual(20);
    expect(response.text.endsWith('…')).toBe(true);
  });

  it('reads the table a region holds as rows of cells, leaving hidden rows out and redacting secret cells', () => {
    expect(extract('region "Lines"', 'table')).toMatchObject({
      ok: true,
      kind: 'table',
      rows: [
        ['Item', 'Total'],
        ['Shoes', '$12.00'],
        ['CVV', '[redacted]'],
      ],
      truncated: false,
    });
  });

  it('answers a table request outside any table as an element that is not there', () => {
    expect(extract('nav "Links"', 'table')).toEqual({ ok: false, code: 'element_not_found' });
  });

  it('caps the rows of a table', () => {
    const table = document.querySelector('table') as HTMLTableElement;
    table.innerHTML = Array.from({ length: 260 }, (_, index) => `<tr><td>${index}</td></tr>`).join('');
    const response = extract('region "Lines"', 'table') as { rows: string[][]; truncated: boolean };
    expect(response.rows).toHaveLength(200);
    expect(response.truncated).toBe(true);
  });

  it('lists the visible http(s) links, resolved, and no script or data addresses', () => {
    expect(extract('nav "Links"', 'links')).toMatchObject({
      ok: true,
      kind: 'links',
      links: [
        { text: 'Order 1042', href: `${location.origin}/orders/1042` },
        { text: 'Returns', href: 'https://help.example.test/returns' },
      ],
      truncated: false,
    });
  });

  it('reads one allowlisted attribute, and an address only when it is http(s)', () => {
    expect(extract('link "Order 1042"', 'attr', { attr: 'href' })).toMatchObject({ ok: true, kind: 'attr', value: `${location.origin}/orders/1042`, truncated: false });
    expect(extract('link "Order 1042"', 'attr', { attr: 'title' })).toMatchObject({ value: 'Open order' });
    expect(extract('link "Order 1042"', 'attr', { attr: 'alt' })).toMatchObject({ value: null });
    expect(extract('Script link', 'attr', { attr: 'href' })).toMatchObject({ value: null });
    // The schema pairs `attr` with the kind; a request built another way is refused here too.
    expect(extract('link "Order 1042"', 'attr')).toEqual({ ok: false, code: 'internal' });
  });

  it('never reads the text of a sensitive field itself', () => {
    document.body.innerHTML = '<div id="secret" contenteditable="true" aria-label="Recovery password">correct horse battery</div>';
    const response = extract('Recovery password', 'text');
    expect(response).toMatchObject({ ok: true, text: '[redacted]' });
    expect(JSON.stringify(response)).not.toContain('correct horse');
  });

  it('lists no link and reads no cell that sits inside a sensitive rich-text field', () => {
    document.body.innerHTML = `
      <main aria-label="Area">
        <div contenteditable="true" aria-label="Password"><a href="https://x.test/secret-123456">SECRET-123456</a></div>
        <a href="https://x.test/public">Public</a>
        <div role="table" aria-label="Codes">
          <div role="row"><div role="cell">Shown</div></div>
          <div contenteditable="true" aria-label="Password"><div role="row"><div role="cell">SECRET-654321</div></div></div>
        </div>
      </main>`;
    const links = extract('main "Area"', 'links');
    expect(links).toMatchObject({ ok: true, links: [{ text: 'Public', href: 'https://x.test/public' }] });
    const table = extract('main "Area"', 'table');
    expect(table).toMatchObject({ ok: true, rows: [['Shown'], ['[redacted]']] });
    for (const response of [links, table]) expect(JSON.stringify(response)).not.toMatch(/SECRET-|secret-123456/);
  });

  it('refuses a stale ref and an element that is gone', () => {
    const ref = refOf(snapshot(1, 'full'), 'region "Lines"');
    document.querySelector('section')?.remove();
    expect(run({ op: 'extract', generation: 1, ref, kind: 'text', maxChars: 100 })).toEqual({ ok: false, code: 'element_not_found' });
    snapshot(2);
    expect(run({ op: 'extract', generation: 1, ref, kind: 'text', maxChars: 100 })).toEqual({ ok: false, code: 'stale_ref' });
  });
});

describe('waitFor', () => {
  const wait = (until: 'text' | 'text_gone' | 'ref_visible' | 'ref_gone' | 'dom_idle', extra: Record<string, unknown> = {}, timeoutMs = 2_000) =>
    run({ op: 'waitFor', id: 'w1', until, timeoutMs, ...extra } as WithoutOrigins<PageRequest>);

  it('answers at once when the text is already shown, and when it is already gone', () => {
    document.body.innerHTML = '<p>Order placed</p>';
    expect(wait('text', { text: 'Order   placed' })).toEqual({ ok: true, op: 'waitFor', met: true });
    expect(wait('text_gone', { text: 'Loading' })).toEqual({ ok: true, op: 'waitFor', met: true });
  });

  it('answers as soon as the page shows the text', async () => {
    document.body.innerHTML = '<p id="status">Working</p>';
    const answer = wait('text', { text: 'Order placed' });
    expect(answer).toBeInstanceOf(Promise);
    setTimeout(() => ((document.getElementById('status') as HTMLElement).textContent = 'Order placed'), 30);
    await expect(answer).resolves.toEqual({ ok: true, op: 'waitFor', met: true });
  });

  it('answers when the text went away', async () => {
    document.body.innerHTML = '<p id="status">Loading</p>';
    const answer = wait('text_gone', { text: 'Loading' });
    setTimeout(() => document.getElementById('status')?.remove(), 30);
    await expect(answer).resolves.toEqual({ ok: true, op: 'waitFor', met: true });
  });

  it('says the condition did not hold when the time ran out, and at once with no time left', async () => {
    document.body.innerHTML = '<p>Working</p>';
    expect(wait('text', { text: 'Order placed' }, 0)).toEqual({ ok: true, op: 'waitFor', met: false });
    await expect(wait('text', { text: 'Order placed' }, 60)).resolves.toEqual({ ok: true, op: 'waitFor', met: false });
  });

  it('cannot be used to probe for text the snapshot hides', () => {
    document.body.innerHTML = `
      <p style="display:none">hidden coupon SAVE50</p>
      <input type="password" value="hunter2-secret">
      <input name="note" value="typed note">
      <div aria-hidden="true">assistive only</div>`;
    for (const text of ['SAVE50', 'hunter2-secret', 'typed note', 'assistive only']) expect(wait('text', { text }, 0)).toEqual({ ok: true, op: 'waitFor', met: false });
  });

  it('does not find a secret typed into a labelled editable, but finds the same text elsewhere', () => {
    document.body.innerHTML = `
      <label for="pw">Password</label>
      <div id="pw" contenteditable="true">hunter2-<b>secret</b></div>
      <div role="textbox" aria-label="Card number">4111 1111 1111 1111</div>
      <fieldset><legend>Verification code</legend><span contenteditable>48</span><span contenteditable>21</span></fieldset>
      <p id="elsewhere">Welcome back</p>`;
    // Neither the whole value, a guessed prefix or a single character, nor text running across the field's edge.
    for (const text of ['hunter2-secret', 'hunter2', 'secret', 'h', 'Password hunter2', '4111', '1111 1111', '48', '21', '4821']) {
      expect(wait('text', { text }, 0), text).toEqual({ ok: true, op: 'waitFor', met: false });
      expect(wait('text_gone', { text }, 0), text).toEqual({ ok: true, op: 'waitFor', met: true });
    }
    // What labels the field is page text, and so is the same string once it is shown outside it.
    expect(wait('text', { text: 'Password' }, 0)).toEqual({ ok: true, op: 'waitFor', met: true });
    (document.getElementById('elsewhere') as HTMLElement).textContent = 'Your code hunter2-secret was 4821';
    for (const text of ['hunter2-secret', '4821']) expect(wait('text', { text }, 0), text).toEqual({ ok: true, op: 'waitFor', met: true });
  });

  it('keeps waiting while the secret is typed into a sensitive editable', async () => {
    document.body.innerHTML = '<div id="code" contenteditable aria-label="One-time code"></div>';
    const answer = wait('text', { text: '739104' }, 150);
    setTimeout(() => ((document.getElementById('code') as HTMLElement).textContent = '739104'), 20);
    await expect(answer).resolves.toEqual({ ok: true, op: 'waitFor', met: false });
  });

  it('waits for an element to show and to leave', async () => {
    document.body.innerHTML = '<button id="save" type="button">Save</button><p id="spinner" role="status" aria-label="Loading">…</p>';
    const text = snapshot();
    const save = refOf(text, 'Save');
    expect(wait('ref_visible', { ref: save, generation: 1 })).toEqual({ ok: true, op: 'waitFor', met: true });
    const button = document.getElementById('save') as HTMLElement;
    button.style.display = 'none';
    const shown = wait('ref_visible', { ref: save, generation: 1 });
    setTimeout(() => (button.style.display = ''), 30);
    await expect(shown).resolves.toEqual({ ok: true, op: 'waitFor', met: true });

    const gone = wait('ref_gone', { ref: save, generation: 1 });
    setTimeout(() => button.remove(), 30);
    await expect(gone).resolves.toEqual({ ok: true, op: 'waitFor', met: true });
  });

  it('refuses a ref that is not of this snapshot', () => {
    document.body.innerHTML = '<button type="button">Save</button>';
    const ref = refOf(snapshot(), 'Save');
    expect(wait('ref_visible', { ref: 'e999', generation: 1 })).toEqual({ ok: false, code: 'stale_ref' });
    expect(wait('ref_gone', { ref, generation: 7 })).toEqual({ ok: false, code: 'stale_ref' });
  });

  it('waits until the page stopped changing', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<p id="status">0</p>';
    let settled: PageResponse | undefined;
    void (wait('dom_idle', {}, 5_000) as Promise<PageResponse>).then((response) => (settled = response));
    const status = document.getElementById('status') as HTMLElement;
    for (let step = 1; step <= 4; step += 1) {
      await vi.advanceTimersByTimeAsync(300);
      status.textContent = String(step);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600);
    expect(settled).toEqual({ ok: true, op: 'waitFor', met: true });
  });

  it('gives up on a page that never stops changing', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<p id="status">0</p>';
    let settled: PageResponse | undefined;
    void (wait('dom_idle', {}, 1_000) as Promise<PageResponse>).then((response) => (settled = response));
    const status = document.getElementById('status') as HTMLElement;
    for (let step = 1; step <= 6; step += 1) {
      await vi.advanceTimersByTimeAsync(200);
      status.textContent = String(step);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(settled).toEqual({ ok: true, op: 'waitFor', met: false });
  });

  it('ends early when cancelled, and a new wait with the same id replaces the old one', async () => {
    document.body.innerHTML = '<p>Working</p>';
    const first = wait('text', { text: 'Order placed' });
    const second = wait('text', { text: 'Order placed' });
    await expect(first).resolves.toEqual({ ok: false, code: 'cancelled' });
    expect(run({ op: 'waitCancel', id: 'w1' })).toEqual({ ok: true, op: 'waitCancel' });
    await expect(second).resolves.toEqual({ ok: false, code: 'cancelled' });
    // Nothing left to cancel.
    expect(run({ op: 'waitCancel', id: 'w1' })).toEqual({ ok: true, op: 'waitCancel' });
    expect(((globalThis as Record<string, unknown>)[WAITS_KEY] as Map<string, unknown>).size).toBe(0);
  });
});

describe('press with a modifier', () => {
  const keysSeen = (target: Element) => {
    const seen: string[] = [];
    target.addEventListener('keydown', (event) => {
      const e = event as KeyboardEvent;
      seen.push(`${e.shiftKey ? 'Shift+' : ''}${e.ctrlKey ? 'Control+' : ''}${e.metaKey ? 'Meta+' : ''}${e.altKey ? 'Alt+' : ''}${e.key}`);
    });
    return seen;
  };

  it('moves focus back with Shift+Tab', () => {
    document.body.innerHTML = '<input id="a" aria-label="First"><input id="b" aria-label="Second"><input id="c" aria-label="Third">';
    const second = document.getElementById('b') as HTMLInputElement;
    second.focus();
    const seen = keysSeen(second);
    expect(run({ op: 'press', key: 'Tab', modifiers: ['Shift'] })).toEqual({ ok: true, op: 'press' });
    expect(seen).toEqual(['Shift+Tab']);
    expect(document.activeElement?.id).toBe('a');
    expect(run({ op: 'press', key: 'Tab', modifiers: ['Shift'] })).toEqual({ ok: true, op: 'press' });
    expect(document.activeElement?.id).toBe('c');
  });

  it('selects all of an editable field with Control+a or Meta+a', () => {
    document.body.innerHTML = '<input id="q" aria-label="Search" value="red shoes">';
    const input = document.getElementById('q') as HTMLInputElement;
    input.focus();
    input.setSelectionRange(0, 0);
    const seen = keysSeen(input);
    expect(run({ op: 'press', key: 'a', modifiers: ['Control'] })).toEqual({ ok: true, op: 'press' });
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 9]);
    input.setSelectionRange(2, 2);
    expect(run({ op: 'press', key: 'a', modifiers: ['Meta'] })).toEqual({ ok: true, op: 'press' });
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 9]);
    expect(seen).toEqual(['Control+a', 'Meta+a']);
  });

  it('refuses select-all outside an editable field and in a secret one', () => {
    document.body.innerHTML = '<button id="b" type="button">Menu</button><input id="pw" type="password" value="hunter2">';
    const button = document.getElementById('b') as HTMLElement;
    button.focus();
    const seen = keysSeen(button);
    expect(run({ op: 'press', key: 'a', modifiers: ['Control'] })).toEqual({ ok: false, code: 'element_not_interactable' });
    expect(seen).toEqual([]);
    (document.getElementById('pw') as HTMLElement).focus();
    expect(run({ op: 'press', key: 'a', modifiers: ['Control'] })).toEqual({ ok: false, code: 'sensitive_field' });
    expect(run({ op: 'press', key: 'Tab', modifiers: ['Shift'] })).toEqual({ ok: false, code: 'sensitive_field' });
  });

  it('extends the selection with Shift and an arrow', () => {
    document.body.innerHTML = '<input id="q" aria-label="Search" value="red shoes">';
    const input = document.getElementById('q') as HTMLInputElement;
    input.focus();
    input.setSelectionRange(4, 4);
    expect(run({ op: 'press', key: 'ArrowRight', modifiers: ['Shift'] })).toEqual({ ok: true, op: 'press' });
    expect(run({ op: 'press', key: 'ArrowRight', modifiers: ['Shift'] })).toEqual({ ok: true, op: 'press' });
    expect([input.selectionStart, input.selectionEnd]).toEqual([4, 6]);
    expect(run({ op: 'press', key: 'ArrowUp', modifiers: ['Shift'] })).toEqual({ ok: true, op: 'press' });
    expect([input.selectionStart, input.selectionEnd, input.selectionDirection]).toEqual([0, 4, 'backward']);
  });

  it('breaks the line of a text area with Shift+Enter and submits nothing', () => {
    document.body.innerHTML = '<form id="f"><textarea id="t" aria-label="Message">Hello there</textarea></form>';
    const area = document.getElementById('t') as HTMLTextAreaElement;
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    document.getElementById('f')?.addEventListener('submit', onSubmit);
    area.focus();
    area.setSelectionRange(5, 5);
    expect(run({ op: 'press', key: 'Enter', modifiers: ['Shift'] })).toEqual({ ok: true, op: 'press' });
    expect(area.value).toBe('Hello\n there');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('lets the page cancel the key', () => {
    document.body.innerHTML = '<input id="a" aria-label="First"><input id="b" aria-label="Second">';
    const second = document.getElementById('b') as HTMLInputElement;
    second.focus();
    second.addEventListener('keydown', (event) => event.preventDefault());
    expect(run({ op: 'press', key: 'Tab', modifiers: ['Shift'] })).toEqual({ ok: true, op: 'press' });
    expect(document.activeElement?.id).toBe('b');
  });

  it.each([
    ['Alt+Tab', 'Tab', ['Alt']],
    ['Control+Enter', 'Enter', ['Control']],
    ['Control+Shift+a', 'a', ['Control', 'Shift']],
    ['a alone', 'a', []],
    ['Shift+Escape', 'Escape', ['Shift']],
  ] as const)('sends no key for %s, even to a request the schema did not see', (_name, key, modifiers) => {
    document.body.innerHTML = '<input id="q" aria-label="Search" value="x">';
    const input = document.getElementById('q') as HTMLInputElement;
    input.focus();
    const seen = keysSeen(input);
    expect(run({ op: 'press', key, modifiers: [...modifiers] } as WithoutOrigins<PageRequest>)).toEqual({ ok: false, code: 'internal' });
    expect(seen).toEqual([]);
  });
});

describe('landmark refs', () => {
  const page = '<nav aria-label="Actions"><button id="del" type="button">Delete account</button></nav><section aria-label="Orders"><table><tr><td>1042</td></tr></table></section>';

  it('take no click, text or choice: a press at their centre would land on what they hold', () => {
    document.body.innerHTML = page;
    const button = document.getElementById('del') as HTMLButtonElement;
    const onClick = vi.fn();
    button.addEventListener('click', onClick);
    const text = snapshot(1, 'full');
    hitting(button);
    for (const ref of [refOf(text, 'nav "Actions"'), refOf(text, 'region "Orders"')]) {
      expect(run({ op: 'click', generation: 1, ref })).toEqual({ ok: false, code: 'element_not_interactable' });
      expect(run({ op: 'clickOrDescribe', generation: 1, ref })).toEqual({ ok: false, code: 'element_not_interactable' });
      expect(run({ op: 'describe', generation: 1, ref })).toEqual({ ok: false, code: 'element_not_interactable' });
      expect(run({ op: 'type', generation: 1, ref, text: 'x', submit: false })).toEqual({ ok: false, code: 'element_not_interactable' });
      expect(run({ op: 'select', generation: 1, ref, label: 'x' })).toEqual({ ok: false, code: 'element_not_interactable' });
      expect(run({ op: 'hover', generation: 1, ref })).toEqual({ ok: false, code: 'element_not_interactable' });
    }
    expect(onClick).not.toHaveBeenCalled();
  });

  it('are left out of the outline a contract 1 socket gets, which reads as it always did', () => {
    document.body.innerHTML = page;
    const text = snapshot(1, null);
    expect(text).not.toMatch(/\] (nav|region) /);
    expect(text).toMatch(/^\[e1\] button "Delete account"$/m);
    expect(text).toContain('text "1042"');
  });

  it('can still be read and scrolled, and what they hold keeps its own ref', () => {
    document.body.innerHTML = page;
    const text = snapshot(1, 'full');
    expect(run({ op: 'extract', generation: 1, ref: refOf(text, 'region "Orders"'), kind: 'table', maxChars: 1000 })).toMatchObject({ ok: true, rows: [['1042']] });
    expect(run({ op: 'scroll', generation: 1, ref: refOf(text, 'nav "Actions"'), direction: 'into_view', amount: 'page' })).toEqual({ ok: true, op: 'scroll' });
    hitting(document.getElementById('del'));
    expect(run({ op: 'clickOrDescribe', generation: 1, ref: refOf(text, 'Delete account') })).toMatchObject({ ok: true, needApproval: true, name: 'Delete account' });
  });
});
