/**
 * `isSensitiveElement`, the guard for everything Ask Dewee reads from or writes to a page. The
 * element under test is the one with `class="t"`.
 */
import { isSensitive, isSensitiveElement, isSensitiveToRead } from '@/browser/sensitive-dom';

interface Case {
  label: string;
  html: string;
  sensitive: boolean;
}

const CASES: Case[] = [
  // Form controls: the shared rule.
  { label: 'password input', html: '<input class="t" type="password">', sensitive: true },
  { label: 'password shown as text', html: '<input class="t" type="text" autocomplete="current-password">', sensitive: true },
  { label: 'new password', html: '<input class="t" type="text" autocomplete="new-password">', sensitive: true },
  { label: 'PIN by name', html: '<input class="t" type="text" name="userPin">', sensitive: true },
  { label: 'one-time code by autocomplete', html: '<input class="t" inputmode="numeric" autocomplete="one-time-code">', sensitive: true },
  { label: 'one-time code by id', html: '<input class="t" id="otp_code">', sensitive: true },
  { label: 'two-factor by name', html: '<input class="t" name="2fa">', sensitive: true },
  { label: 'card number by autocomplete', html: '<input class="t" autocomplete="cc-number">', sensitive: true },
  { label: 'card number by name', html: '<input class="t" name="cardNumber">', sensitive: true },
  { label: 'card security code', html: '<input class="t" name="cvv">', sensitive: true },
  { label: 'card expiry', html: '<input class="t" autocomplete="cc-exp">', sensitive: true },
  { label: 'secret textarea', html: '<textarea class="t" name="passphrase"></textarea>', sensitive: true },
  // Form controls: named as secret only by a label or placeholder, and the token vocabulary.
  { label: 'placeholder', html: '<input class="t" name="f1" placeholder="Enter your PIN">', sensitive: true },
  { label: 'aria-label', html: '<input class="t" name="f2" aria-label="Card number">', sensitive: true },
  { label: 'label for', html: '<label for="f3">Verification code</label><input class="t" id="f3">', sensitive: true },
  { label: 'wrapping label', html: '<label>Password <input class="t" type="text" name="f4"></label>', sensitive: true },
  { label: 'fieldset legend', html: '<fieldset><legend>Card details: CVV</legend><input class="t" name="f5"></fieldset>', sensitive: true },
  { label: 'token by name', html: '<input class="t" name="access_token">', sensitive: true },
  { label: 'secret by id', html: '<textarea class="t" id="clientSecret"></textarea>', sensitive: true },
  { label: 'API key by label', html: '<input class="t" name="k1" aria-label="API key">', sensitive: true },
  { label: 'hidden input', html: '<input class="t" type="hidden" name="csrf" value="x">', sensitive: true },
  // Editors built from divs.
  { label: 'contenteditable aria-label', html: '<div class="t" contenteditable="true" aria-label="Card number"></div>', sensitive: true },
  { label: 'contenteditable name', html: '<div class="t" contenteditable name="otp"></div>', sensitive: true },
  { label: 'contenteditable id', html: '<div class="t" contenteditable id="password-box"></div>', sensitive: true },
  { label: 'contenteditable data-testid', html: '<div class="t" contenteditable data-testid="cvv-input"></div>', sensitive: true },
  { label: 'contenteditable token', html: '<div class="t" contenteditable aria-label="API token"></div>', sensitive: true },
  { label: 'contenteditable secret', html: '<div class="t" contenteditable="plaintext-only" data-testid="client-secret"></div>', sensitive: true },
  { label: 'role textbox', html: '<div class="t" role="textbox" aria-label="One-time code"></div>', sensitive: true },
  { label: 'form named by id', html: '<form id="otp-form"><div class="t" contenteditable></div></form>', sensitive: true },
  { label: 'form named by aria-label', html: '<form aria-label="Change password"><div class="t" contenteditable></div></form>', sensitive: true },
  { label: 'form named by data-testid', html: '<form data-testid="2fa-challenge"><div class="t" role="textbox"></div></form>', sensitive: true },
  { label: 'form named by name', html: '<form name="tokenForm"><div class="t" contenteditable></div></form>', sensitive: true },
  // Inside a sensitive container.
  { label: 'node inside a secret editor', html: '<div contenteditable aria-label="PIN"><p><span class="t">1</span></p></div>', sensitive: true },
  { label: 'node inside a token editor', html: '<div contenteditable aria-label="Access token"><b class="t">abc</b></div>', sensitive: true },
  { label: 'node inside an editor of a secret form', html: '<form id="cvv-form"><div contenteditable><i class="t">1</i></div></form>', sensitive: true },
  // A form control that does not say what it is for, inside a form named as a secret.
  { label: 'unnamed digit box of a code form', html: '<form id="otp-form"><input class="t digit" value="4"><input class="digit"></form>', sensitive: true },
  { label: 'unnamed digit box, nested', html: '<form id="otp-form"><div><span><input class="t" type="tel" maxlength="1"></span></div></form>', sensitive: true },
  { label: 'unnamed box, form named by aria-label', html: '<form aria-label="Change password"><input class="t" type="text"></form>', sensitive: true },
  { label: 'unnamed box, form named by data-testid', html: '<form data-testid="2fa-challenge"><input class="t" type="number"></form>', sensitive: true },
  { label: 'unnamed box, form named for a token', html: '<form name="tokenForm"><textarea class="t"></textarea></form>', sensitive: true },
  { label: 'unnamed box with autocomplete off', html: '<form id="pin-form"><input class="t" autocomplete="off"></form>', sensitive: true },
  { label: 'named one-character box of a code form', html: '<form id="otp-form"><input class="t" name="digit-1" maxlength="1"></form>', sensitive: true },
  { label: 'labelled digits-only box of a code form', html: '<form id="otp-form"><input class="t" id="d1" aria-label="Digit 1" inputmode="numeric"></form>', sensitive: true },
  { label: 'unnamed box in an empty label', html: '<form id="pin-form"><label><input class="t"></label></form>', sensitive: true },
  // Inside an element named as a secret, whatever kind of element that is.
  { label: 'unnamed digit inputs of a code', html: '<div id="otp-code"><input class="t" name="d1"><input name="d2"></div>', sensitive: true },
  { label: 'text inside an element showing a code', html: '<div id="otp-code"><b class="t">482913</b></div>', sensitive: true },
  { label: 'text deep inside a revealed password', html: '<div id="revealedPassword"><p><span class="t">hunter2</span></p></div>', sensitive: true },
  { label: 'image inside an element showing a code', html: '<div id="otp-code"><img class="t" src="qr.png"></div>', sensitive: true },
  // Not sensitive.
  { label: 'plain text input', html: '<input class="t" type="text" name="title">', sensitive: false },
  { label: 'search box', html: '<input class="t" type="search" placeholder="Search products">', sensitive: false },
  { label: 'email', html: '<input class="t" type="email" autocomplete="email">', sensitive: false },
  { label: 'comment box', html: '<textarea class="t" name="comment" placeholder="Write a comment"></textarea>', sensitive: false },
  { label: 'post composer', html: '<div class="t" contenteditable="true" role="textbox" aria-label="What is on your mind?"></div>', sensitive: false },
  { label: 'look-alike words', html: '<input class="t" name="shipping" placeholder="Spinning top, passenger, tokenizer, secretary">', sensitive: false },
  { label: 'input in a secret-named form', html: '<form id="password-reset"><input class="t" type="email" name="email"></form>', sensitive: false },
  { label: 'named input in a secret-named form', html: '<form id="password-reset"><input class="t" name="username"></form>', sensitive: false },
  { label: 'input with an id in a secret-named form', html: '<form id="password-reset"><input class="t" id="username"></form>', sensitive: false },
  { label: 'input with a purpose in a secret-named form', html: '<form id="password-reset"><input class="t" autocomplete="username"></form>', sensitive: false },
  { label: 'labelled input in a secret-named form', html: '<form id="password-reset"><label>Email <input class="t"></label></form>', sensitive: false },
  { label: 'input with aria-label in a secret-named form', html: '<form id="password-reset"><input class="t" aria-label="Email"></form>', sensitive: false },
  { label: 'input with a placeholder in a secret-named form', html: '<form id="password-reset"><input class="t" placeholder="you@example.com"></form>', sensitive: false },
  { label: 'unnamed email input in a secret-named form', html: '<form id="password-reset"><input class="t" type="email"></form>', sensitive: false },
  { label: 'one-character box in a plain form', html: '<form id="signup"><input class="t" name="initial" maxlength="1"></form>', sensitive: false },
  { label: 'unnamed box in a plain form', html: '<form id="signup"><input class="t"></form>', sensitive: false },
  { label: 'editor that is off', html: '<div class="t" contenteditable="false" aria-label="Notes"></div>', sensitive: false },
  { label: 'plain text beside a secret field', html: '<p class="t">Enter the code</p><input type="password">', sensitive: false },
  { label: 'paragraph about secrets', html: '<p class="t" id="note">How to reset a password or a token</p>', sensitive: false },
  // Named as a secret without being a field: a page showing a code or a revealed password.
  { label: 'element showing a code', html: '<span class="t" id="otp">123456</span>', sensitive: true },
];

describe('isSensitiveElement', () => {
  it.each(CASES)('$label', ({ html, sensitive }) => {
    document.body.innerHTML = html;
    expect(isSensitiveElement(document.querySelector('.t')!)).toBe(sensitive);
  });

  it('holds whatever the shared rule holds', () => {
    for (const { html } of CASES) {
      document.body.innerHTML = html;
      const el = document.querySelector('.t')!;
      if (isSensitive(el)) expect(isSensitiveElement(el)).toBe(true);
    }
  });

  it('reaches out of a shadow root to the editor around it', () => {
    document.body.innerHTML = '<div id="host" contenteditable aria-label="Security code"></div>';
    const root = document.getElementById('host')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<span id="inner">1</span>';
    expect(isSensitiveElement(root.getElementById('inner')!)).toBe(true);
  });

  it('reaches out of a shadow root to a plain element named as a secret', () => {
    document.body.innerHTML = '<div id="pin"></div>';
    const root = document.getElementById('pin')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<span id="inner">1</span>';
    expect(isSensitiveElement(root.getElementById('inner')!)).toBe(true);
  });

  it('leaves what sits beside an element named as a secret alone', () => {
    document.body.innerHTML = '<div id="otp-code"><b>482913</b></div><p class="t">Enter the code</p><div id="notes"><b class="u">plain</b></div>';
    for (const el of document.querySelectorAll('.t, .u')) {
      expect(isSensitiveElement(el)).toBe(false);
      expect(isSensitiveToRead(el)).toBe(false);
    }
  });

  it('holds back, for reading only, a plain field or text inside a form named as a secret', () => {
    document.body.innerHTML = '<form id="password-reset"><input class="t" type="email" name="email"><b class="u">text</b></form>';
    for (const el of document.querySelectorAll('.t, .u')) {
      expect(isSensitiveElement(el)).toBe(false);
      expect(isSensitiveToRead(el)).toBe(true);
    }
  });

  it('holds back for reading whatever is held back for writing', () => {
    for (const { html, sensitive } of CASES) {
      document.body.innerHTML = html;
      if (sensitive) expect(isSensitiveToRead(document.querySelector('.t')!)).toBe(true);
    }
  });

  it('follows a field that turns into a secret one', () => {
    document.body.innerHTML = '<input class="t" type="text" name="note">';
    const el = document.querySelector('.t')!;
    expect(isSensitiveElement(el)).toBe(false);
    el.setAttribute('type', 'password');
    expect(isSensitiveElement(el)).toBe(true);
  });
});
