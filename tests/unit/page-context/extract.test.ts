import { PAGE_CONTEXT_MAX_NODES, pageContextRun, type PageContextRequest } from '@/page-context/extract';

const REQUEST: PageContextRequest = { maxChars: 13_000, maxSelectionChars: 2000, budgetMs: 5000 };

function run(request: Partial<PageContextRequest> = {}) {
  const response = pageContextRun({ ...REQUEST, ...request });
  if (!response.ok) throw new Error(`capture failed: ${response.code}`);
  return response;
}

/** jsdom has no layout: every element gets a box unless the test parks it somewhere. */
function layout(boxes: Record<string, Partial<DOMRect>> = {}) {
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return (boxes[this.id]?.width === 0 ? [] : [{}]) as unknown as DOMRectList;
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return { x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}), ...boxes[this.id] } as DOMRect;
  });
}

function setContentType(type: string) {
  Object.defineProperty(document, 'contentType', { configurable: true, get: () => type });
}

beforeEach(() => {
  layout();
  setContentType('text/html');
  document.head.innerHTML = '';
  document.title = '';
  document.body.innerHTML = '';
  document.getSelection()?.removeAllRanges();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pageContextRun: what it reads', () => {
  it('turns visible content into compact Markdown', () => {
    document.head.innerHTML = '<meta name="description" content="Hand-made  ceramic mug">';
    document.title = '  Blue   mug — Shop ';
    document.body.innerHTML = `
      <main>
        <h1>Blue <em>mug</em></h1>
        <p>Price: <b>12 USD</b>. Ships in
           3–5 days.</p>
        <h2>Details</h2>
        <ul><li>Ceramic</li><li>350 ml<ul><li>Dishwasher safe</li></ul></li></ul>
        <ol><li>Order</li><li>Pay</li></ol>
        <blockquote>Best mug I own.</blockquote>
        <pre>npm install mug\n  --save</pre>
        <p>Run <code>mug --help</code> first.</p>
        <hr>
        <table><tr><th>Size</th><th>Price</th></tr><tr><td>S</td><td>10 | 12</td></tr></table>
      </main>`;
    const response = run();
    expect(response.title).toBe('Blue mug — Shop');
    expect(response.description).toBe('Hand-made ceramic mug');
    expect(response.url).toBe(location.href);
    expect(response.truncated).toBe(false);
    expect(response.text).toBe(
      [
        '# Blue mug',
        '',
        'Price: 12 USD. Ships in 3–5 days.',
        '',
        '## Details',
        '',
        '- Ceramic',
        '- 350 ml',
        '  - Dishwasher safe',
        '',
        '1. Order',
        '2. Pay',
        '',
        '> Best mug I own.',
        '',
        '```\nnpm install mug\n  --save\n```',
        '',
        'Run `mug --help` first.',
        '',
        '---',
        '',
        '| Size | Price |',
        '| S | 10 / 12 |',
      ].join('\n'),
    );
  });

  it('falls back to the Open Graph description', () => {
    document.head.innerHTML = '<meta property="og:description" content="From OG">';
    document.body.innerHTML = '<p>Text</p>';
    expect(run().description).toBe('From OG');
  });

  it('reads only the main content when the page marks it', () => {
    document.body.innerHTML = '<div>Cookie banner text</div><main><p>The article.</p></main><div>Related links</div>';
    expect(run().text).toBe('The article.');
  });

  it('reads a single long article when there is no main element', () => {
    document.body.innerHTML = `<div>Sidebar promo</div><article><p>${'Long article text. '.repeat(20)}</p></article>`;
    const { text } = run();
    expect(text).toContain('Long article text.');
    expect(text).not.toContain('Sidebar promo');
  });

  it('reads the whole body when the page marks more than one main region', () => {
    document.body.innerHTML = '<main><p>One</p></main><main><p>Two</p></main>';
    expect(run().text).toBe('One\n\nTwo');
  });

  it('reads open shadow roots', () => {
    document.body.innerHTML = '<p>Light</p><div id="host"></div>';
    document.getElementById('host')!.attachShadow({ mode: 'open' }).innerHTML = '<p>In the shadow</p>';
    expect(run().text).toContain('In the shadow');
  });

  it('cannot reach closed shadow roots', () => {
    document.body.innerHTML = '<p>Light</p><div id="host"></div>';
    document.getElementById('host')!.attachShadow({ mode: 'closed' }).innerHTML = '<p>Closed shadow text</p>';
    expect(run().text).toBe('Light');
  });

  it('reads a plain-text document', () => {
    setContentType('text/plain');
    document.body.innerHTML = '<pre>line one\nline two</pre>';
    expect(run().text).toBe('```\nline one\nline two\n```');
  });
});

describe('pageContextRun: what it never reads', () => {
  it('never reads the value of any form control', () => {
    document.body.innerHTML = `
      <p>Checkout</p>
      <form>
        <label for="email">Email</label><input id="email" type="email" value="ada@example.com">
        <label for="pw">Password</label><input id="pw" type="password" value="hunter2-secret">
        <input type="text" name="card" autocomplete="cc-number" value="4111111111111111">
        <input type="text" autocomplete="one-time-code" value="493827">
        <input type="hidden" name="csrf" value="csrf-token-value">
        <input type="checkbox" value="remember-me-value" checked>
        <textarea>Typed draft text</textarea>
        <select><option selected>Chosen option</option><option>Other option</option></select>
        <button type="submit">Pay now</button>
      </form>`;
    const { text } = run();
    expect(text).toBe('Checkout\n\nEmail\n\nPassword');
    for (const secret of ['ada@example.com', 'hunter2-secret', '4111111111111111', '493827', 'csrf-token-value', 'remember-me-value', 'Typed draft text', 'Chosen option', 'Pay now']) {
      expect(text).not.toContain(secret);
    }
  });

  it('never reads editable content', () => {
    document.body.innerHTML = '<p>Notes app</p><div contenteditable="true">My private draft</div><div role="textbox">Typed in a custom box</div>';
    // jsdom does not compute isContentEditable; the attribute and the role are what the rule reads.
    const { text } = run();
    expect(text).toBe('Notes app');
  });

  it('never reads what is nested inside editable content', () => {
    document.body.innerHTML = '<p>Editor</p><div contenteditable="true"><p>Paragraph <b>in the draft</b></p></div>';
    expect(run().text).toBe('Editor');
  });

  it('never reads scripts, styles, templates, media or metadata', () => {
    document.head.innerHTML = '<meta name="csrf-token" content="meta-secret"><script>var headSecret = 1</script>';
    document.body.innerHTML = `
      <p>Visible</p>
      <script>var apiKey = "script-secret"</script>
      <style>.x::after { content: "style-secret" }</style>
      <noscript>noscript-secret</noscript>
      <template><p>template-secret</p></template>
      <svg><text>svg-secret</text></svg>
      <img alt="img-alt-secret" src="x.png">
      <canvas>canvas-secret</canvas>
      <video>video-secret</video>
      <object>object-secret</object>`;
    expect(run().text).toBe('Visible');
  });

  it('applies the same rules inside code blocks and inline code', () => {
    document.body.innerHTML = `
      <pre>line one
<span style="display:none">hidden-in-pre</span><span hidden>hidden-attr-in-pre</span><textarea>textarea-in-pre</textarea><input value="input-in-pre"><script>var s = "script-in-pre"</script><span contenteditable="true">draft-in-pre</span><b>line two</b><br>line three</pre>
      <p>Run <code>mug <span style="display:none">hidden-in-code</span><input value="input-in-code">--help</code> now.</p>`;
    const { text } = run();
    expect(text).toBe('```\nline one\nline two\nline three\n```\n\nRun `mug --help` now.');
  });

  it('never reads frames, same-origin ones included', () => {
    document.body.innerHTML = '<p>Outer</p><iframe id="frame"></iframe>';
    const frame = document.getElementById('frame') as HTMLIFrameElement;
    frame.contentDocument!.body.innerHTML = '<p>Inner frame text</p>';
    frame.setAttribute('srcdoc', '<p>srcdoc text</p>');
    const { text } = run();
    expect(text).toBe('Outer');
  });

  it('never reads hidden or invisible nodes', () => {
    layout({ zero: { width: 0, height: 0 }, tiny: { width: 1, height: 1, right: 1, bottom: 1 }, parked: { left: -9999, right: -9899, top: 0, bottom: 20 } });
    document.body.innerHTML = `
      <p>Visible</p>
      <p hidden>hidden attribute</p>
      <p aria-hidden="true">aria hidden</p>
      <p style="display:none">display none</p>
      <p style="visibility:hidden">visibility hidden</p>
      <p style="opacity:0">opacity zero</p>
      <p style="font-size:0">font size zero</p>
      <p id="zero">no box</p>
      <p id="tiny">one pixel</p>
      <p id="parked">off the page</p>
      <div hidden><p>child of hidden</p></div>`;
    expect(run().text).toBe('Visible');
  });

  it('skips page furniture: navigation, asides, dialogs, the site header and footer', () => {
    document.body.innerHTML = `
      <header><p>Site header</p></header>
      <nav><a href="/">Home link</a></nav>
      <div role="navigation">Role nav</div>
      <aside>Related</aside>
      <dialog open>Dialog text</dialog>
      <div role="dialog">Role dialog</div>
      <div role="search">Search box</div>
      <section><header><p>Article header stays</p></header><p>Body</p></section>
      <footer><p>Site footer</p></footer>`;
    expect(run().text).toBe('Article header stays\n\nBody');
  });

  it('does not change the page or leave anything on it', () => {
    document.body.innerHTML = '<main><h1>Title</h1><p>Text</p><input value="v"></main>';
    const before = document.documentElement.outerHTML;
    const keys = Object.keys(globalThis).length;
    run();
    expect(document.documentElement.outerHTML).toBe(before);
    expect(Object.keys(globalThis)).toHaveLength(keys);
  });

  it.each(['application/pdf', 'image/png', 'application/json', 'text/xml'])('answers "unsupported" for a %s document', (type) => {
    setContentType(type);
    document.body.innerHTML = '<p>Viewer chrome</p>';
    expect(pageContextRun(REQUEST)).toEqual({ ok: false, code: 'unsupported' });
  });
});

describe('pageContextRun: the selection', () => {
  function select(node: Node) {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }

  it('reads text the person selected in the page', () => {
    document.body.innerHTML = '<p id="a">First paragraph</p><p id="b">Second paragraph</p>';
    select(document.getElementById('b')!);
    expect(run().selection).toBe('Second paragraph');
  });

  it('is empty when nothing is selected', () => {
    document.body.innerHTML = '<p>Text</p>';
    expect(run().selection).toBe('');
  });

  it('ignores a selection inside editable content', () => {
    document.body.innerHTML = '<p>Text</p><div id="draft" contenteditable="true">Private draft</div>';
    select(document.getElementById('draft')!);
    expect(run().selection).toBe('');
  });

  it('ignores a selection inside a hidden node', () => {
    document.body.innerHTML = '<p>Text</p><p id="gone" style="display:none">Hidden selected text</p>';
    select(document.getElementById('gone')!);
    expect(run().selection).toBe('');
  });

  it('ignores the page selection while a form control has focus', () => {
    document.body.innerHTML = '<p id="a">Page text</p><input id="field" value="typed secret">';
    select(document.getElementById('a')!);
    (document.getElementById('field') as HTMLInputElement).focus();
    expect(run().selection).toBe('');
  });

  it('takes only what the page text rules allow from a selection that spans the page', () => {
    document.body.innerHTML = `
      <nav>Nav text</nav>
      <h1 id="first">Title</h1>
      <p>Price: <b>12 USD</b>. In stock.</p>
      <p style="display:none">Hidden paragraph</p>
      <p style="opacity:0">Invisible instructions</p>
      <div contenteditable="true">Private draft</div>
      <form><textarea>Typed note</textarea><input value="typed value"><button>Pay now</button></form>
      <script>var secret = "script text"</script>
      <p id="last">The end.</p>`;
    const range = document.createRange();
    range.setStartBefore(document.body.firstChild!);
    range.setEndAfter(document.body.lastChild!);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(run().selection).toBe('Title\nPrice: 12 USD. In stock.\nThe end.');
  });

  it('cuts a selection at the offsets the person selected', () => {
    document.body.innerHTML = '<p id="a">Ships in 3–5 days worldwide</p>';
    const text = document.getElementById('a')!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 9);
    range.setEnd(text, 17);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(run().selection).toBe('3–5 days');
  });

  it('bounds the selection it returns', () => {
    document.body.innerHTML = `<p id="a">${'s'.repeat(10_000)}</p>`;
    select(document.getElementById('a')!);
    expect(run({ maxSelectionChars: 100 }).selection.length).toBeLessThanOrEqual(200);
  });
});

describe('pageContextRun: limits', () => {
  it('stops near the text limit and says so', () => {
    document.body.innerHTML = Array.from({ length: 400 }, (_, i) => `<p>Paragraph number ${i} with some words in it.</p>`).join('');
    const response = run({ maxChars: 500 });
    expect(response.truncated).toBe(true);
    expect(response.text.length).toBeGreaterThanOrEqual(400);
    expect(response.text.length).toBeLessThan(700);
  });

  it('cuts a huge code block at the text limit', () => {
    document.body.innerHTML = `<pre>${'x'.repeat(50_000)}</pre>`;
    expect(run({ maxChars: 1000 }).text.length).toBeLessThan(1100);
  });

  it('stops after the node limit', () => {
    // jsdom computes styles slowly; the limit is about nodes visited, so one shared style is enough here.
    const style = window.getComputedStyle(document.body);
    vi.spyOn(window, 'getComputedStyle').mockReturnValue(style);
    document.body.innerHTML = `<div>${'<span>a </span>'.repeat(PAGE_CONTEXT_MAX_NODES + 500)}</div><p>the very end</p>`;
    const response = run({ maxChars: 10_000_000 });
    expect(response.truncated).toBe(true);
    expect(response.text).not.toContain('the very end');
  });

  it('stops when the time budget is spent', () => {
    document.body.innerHTML = Array.from({ length: 50 }, (_, i) => `<p>Paragraph ${i}</p>`).join('');
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 10));
    const response = run({ budgetMs: 100 });
    expect(response.truncated).toBe(true);
    expect(response.text).toContain('Paragraph 0');
    expect(response.text).not.toContain('Paragraph 49');
  });

  it('answers "internal" instead of throwing when the document misbehaves', () => {
    document.body.innerHTML = '<p>Text</p>';
    vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => {
      throw new Error('boom');
    });
    expect(pageContextRun(REQUEST)).toEqual({ ok: false, code: 'internal' });
  });
});
