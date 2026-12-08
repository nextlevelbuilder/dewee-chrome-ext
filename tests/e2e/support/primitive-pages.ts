/**
 * Loopback pages for the relay contract 2 primitives: dropdowns (native and ARIA), a scrollable
 * panel, a hover tooltip, a table, links (the panel, the table and the links sit in landmarks, whose
 * refs a mode snapshot hands out), late content, and pages where something covers the
 * button the agent wants (a dialog, a sign-in wall, a CAPTCHA widget). Test-only.
 */

const feed = Array.from({ length: 40 }, (_, i) => `<li>Feed item ${i + 1}</li>`).join('');

const primitives = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Primitives</title></head>
<body>
  <h1>Primitives</h1>
  <label for="country">Country</label>
  <select id="country" onchange="say('Country ' + this.value)">
    <option value="">Choose</option>
    <option value="vn">Viet Nam</option>
    <option value="us">United States</option>
    <option value="un">United</option>
  </select>
  <label for="cleanup">Cleanup</label>
  <select id="cleanup" onchange="document.body.dataset.cleanup = (document.body.dataset.cleanup || '') + this.value + ' '">
    <option value="keep">Keep</option>
    <option value="delete">Delete account</option>
    <option value="nothing">Do nothing</option>
  </select>
  <div role="combobox" id="size" tabindex="0" aria-label="Size" aria-controls="sizes" aria-expanded="false"
    onclick="const list = document.getElementById('sizes'); list.hidden = !list.hidden; this.setAttribute('aria-expanded', String(!list.hidden))">Pick a size</div>
  <div role="listbox" id="sizes" hidden>
    <div role="option" data-value="s" onclick="choose(this)">Small</div>
    <div role="option" data-value="l" onclick="choose(this)">Large</div>
  </div>
  <button type="button" id="help" onmouseenter="document.getElementById('tip').hidden = false">Help</button>
  <div role="tooltip" id="tip" hidden>Hover text e2e</div>
  <section id="feed" aria-label="Feed" style="height: 120px; overflow: auto"><ul>${feed}</ul></section>
  <section aria-label="Orders">
    <table>
      <tr><th>Order</th><th>Total</th></tr>
      <tr><td>1042</td><td>$12.00</td></tr>
      <tr><td>1043</td><td><input type="password" value="cell-secret-e2e"></td></tr>
    </table>
  </section>
  <nav aria-label="Pages">
    <a href="/primitives/next" title="Second page">Next page</a>
    <a href="/account">Account page</a>
  </nav>
  <button type="button" id="timer" onclick="setTimeout(() => say('Timer finished'), 700)">Start timer</button>
  <input id="notes" aria-label="Notes" value="one two" onkeydown="document.body.dataset.combo = (event.shiftKey ? 'Shift+' : '') + (event.ctrlKey || event.metaKey ? 'Mod+' : '') + event.key">
  <p id="status">Ready</p>
  <script>
    function say(text) { document.getElementById('status').textContent = text; }
    function choose(option) {
      document.getElementById('size').textContent = option.textContent;
      document.getElementById('sizes').hidden = true;
      say('Size ' + option.dataset.value);
    }
  </script>
</body></html>`;

const next = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Next</title></head>
<body><h1>Second page</h1><p>Next page text e2e</p></body></html>`;

/** A page whose button is under `cover`, a fixed layer over the whole window. */
const covered = (title: string, cover: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>
<body>
  <h1>${title}</h1>
  <button type="button" id="go" onclick="document.getElementById('status').textContent = 'Continued'">Continue</button>
  <p id="status">Ready</p>
  ${cover}
</body></html>`;

const layer = 'position: fixed; inset: 0; background: rgba(0, 0, 0, 0.4)';

const modal = covered(
  'E2E Modal',
  `<div role="dialog" aria-modal="true" aria-label="Notice" id="notice" style="${layer}">
    <p>Notice text e2e</p>
    <button type="button" onclick="document.getElementById('notice').remove()">Close notice</button>
  </div>`,
);

const wall = covered(
  'E2E Wall',
  `<div id="wall" style="${layer}">
    <form onsubmit="return false"><label>Email <input type="email"></label><label>Password <input type="password"></label></form>
  </div>`,
);

const captcha = covered('E2E Captcha', `<div style="${layer}"><div class="g-recaptcha" data-sitekey="e2e-site-key" style="width: 300px; height: 80px">Robot check</div></div>`);

export const PRIMITIVE_PAGES: Record<string, string> = {
  '/primitives': primitives,
  '/primitives/next': next,
  '/modal': modal,
  '/wall': wall,
  '/captcha': captcha,
};
