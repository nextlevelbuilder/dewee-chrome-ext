import { humanStepReason, obscuredByRole, type BlockerNode } from '@/browser/blockers';
import { REDACTED, tidyLines, webAddress } from '@/browser/extract-shape';
import { isAllowedKeyPress, isSelectAll, PRESS_KEYS } from '@/browser/keys';

const node = (tag: string, attrs: Record<string, string> = {}): BlockerNode => ({ tag, attr: (name) => attrs[name] ?? null });

describe('key combinations', () => {
  it('accepts every single key of the contract', () => {
    for (const key of PRESS_KEYS) expect(isAllowedKeyPress(key)).toBe(true);
    expect(isAllowedKeyPress('a')).toBe(false);
    expect(isAllowedKeyPress('F5')).toBe(false);
  });

  it('accepts Shift with Tab, Enter and the arrows only', () => {
    for (const key of ['Tab', 'Enter', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) expect(isAllowedKeyPress(key, ['Shift'])).toBe(true);
    for (const key of ['Escape', 'Backspace', 'Home', 'End', 'PageUp', 'PageDown', 'a']) expect(isAllowedKeyPress(key, ['Shift'])).toBe(false);
  });

  it('accepts Control or Meta with `a` only: no copy, paste, close or reload', () => {
    expect(isAllowedKeyPress('a', ['Control'])).toBe(true);
    expect(isAllowedKeyPress('a', ['Meta'])).toBe(true);
    for (const key of ['c', 'v', 'x', 'w', 'r', 't', 'l', 'Enter', 'Tab', 'Backspace']) {
      expect(isAllowedKeyPress(key, ['Control'])).toBe(false);
      expect(isAllowedKeyPress(key, ['Meta'])).toBe(false);
    }
  });

  it('never accepts Alt, two modifiers or an unknown modifier', () => {
    for (const key of [...PRESS_KEYS, 'a']) expect(isAllowedKeyPress(key, ['Alt'])).toBe(false);
    expect(isAllowedKeyPress('a', ['Control', 'Shift'])).toBe(false);
    expect(isAllowedKeyPress('Tab', ['Shift', 'Shift'])).toBe(false);
    expect(isAllowedKeyPress('Tab', ['Hyper'])).toBe(false);
  });

  it('knows select-all from the other combinations', () => {
    expect(isSelectAll('a', ['Control'])).toBe(true);
    expect(isSelectAll('a', ['Meta'])).toBe(true);
    expect(isSelectAll('Tab', ['Shift'])).toBe(false);
    expect(isSelectAll('a')).toBe(false);
  });
});

describe('what covers an element', () => {
  it('names the nearest known kind, else an overlay', () => {
    expect(obscuredByRole([node('DIV'), node('DIALOG')])).toBe('dialog');
    expect(obscuredByRole([node('DIV', { role: 'alertdialog' })])).toBe('dialog');
    expect(obscuredByRole([node('DIV', { 'aria-modal': 'true' })])).toBe('dialog');
    expect(obscuredByRole([node('UL', { role: 'menu' })])).toBe('menu');
    expect(obscuredByRole([node('UL', { role: 'listbox' })])).toBe('menu');
    expect(obscuredByRole([node('DIV', { role: 'tooltip' })])).toBe('tooltip');
    expect(obscuredByRole([node('DIV'), node('HEADER')])).toBe('banner');
    expect(obscuredByRole([node('NAV')])).toBe('banner');
    expect(obscuredByRole([node('DIV', { class: 'backdrop' }), node('DIV')])).toBe('overlay');
    expect(obscuredByRole([])).toBe('overlay');
    // The nearest one wins.
    expect(obscuredByRole([node('DIV', { role: 'tooltip' }), node('DIALOG')])).toBe('tooltip');
  });

  it('sees a sign-in, a verification code, a payment form and a CAPTCHA from attributes alone', () => {
    expect(humanStepReason([node('INPUT', { type: 'password' })])).toBe('login_required');
    expect(humanStepReason([node('INPUT', { type: 'text', autocomplete: 'current-password' })])).toBe('login_required');
    expect(humanStepReason([node('INPUT', { autocomplete: 'one-time-code' })])).toBe('mfa_required');
    expect(humanStepReason([node('INPUT', { name: 'otp_code' })])).toBe('mfa_required');
    expect(humanStepReason([node('INPUT', { autocomplete: 'cc-number' })])).toBe('payment_form');
    expect(humanStepReason([node('INPUT', { name: 'cardNumber' })])).toBe('payment_form');
    expect(humanStepReason([node('IFRAME', { src: 'https://www.google.com/recaptcha/api2/anchor?k=x' })])).toBe('captcha_detected');
    expect(humanStepReason([node('IFRAME', { src: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2' })])).toBe('captcha_detected');
    expect(humanStepReason([node('IFRAME', { src: 'https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html' })])).toBe('captcha_detected');
    expect(humanStepReason([node('DIV', { class: 'g-recaptcha', 'data-sitekey': 'k' })])).toBe('captcha_detected');
  });

  it('puts a CAPTCHA first, then signing in, then a code, then a payment', () => {
    expect(humanStepReason([node('INPUT', { type: 'password' }), node('DIV', { class: 'h-captcha' })])).toBe('captcha_detected');
    expect(humanStepReason([node('INPUT', { autocomplete: 'cc-number' }), node('INPUT', { type: 'password' })])).toBe('login_required');
    expect(humanStepReason([node('INPUT', { autocomplete: 'cc-number' }), node('INPUT', { autocomplete: 'one-time-code' })])).toBe('mfa_required');
  });

  it('sees no step in an ordinary dialog', () => {
    expect(humanStepReason([node('INPUT', { type: 'hidden', name: 'password' })])).toBeUndefined();
    expect(humanStepReason([node('INPUT', { type: 'email', name: 'newsletter' }), node('BUTTON'), node('IFRAME', { src: 'https://player.example.test/embed' })])).toBeUndefined();
    expect(humanStepReason([node('DIV', { class: 'captchas-are-annoying' })])).toBeUndefined();
  });
});

describe('extract shaping', () => {
  it('keeps http(s) addresses only, resolved against the page', () => {
    expect(webAddress('/orders/1042', 'https://shop.example.test/cart')).toBe('https://shop.example.test/orders/1042');
    expect(webAddress('https://other.example.test/a?b=1#c', 'https://shop.example.test/')).toBe('https://other.example.test/a?b=1#c');
    for (const raw of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'blob:https://shop.example.test/1', 'mailto:a@example.test', 'file:///etc/passwd']) {
      expect(webAddress(raw, 'https://shop.example.test/')).toBeNull();
    }
    expect(webAddress(null, 'https://shop.example.test/')).toBeNull();
    expect(webAddress(`/${'a'.repeat(3000)}`, 'https://shop.example.test/')).toBeNull();
    expect(webAddress('x', 'not a base')).toBeNull();
  });

  it('gives one line per block, without empty lines, cut at the limit', () => {
    expect(tidyLines('  Order   1042 \n\n\n  Total\t$12.00  \n', 100)).toEqual({ text: 'Order 1042\nTotal $12.00', truncated: false });
    expect(tidyLines('abcdefghij', 5)).toEqual({ text: 'abcd…', truncated: true });
    expect(tidyLines('abc', 5, true)).toEqual({ text: 'abc', truncated: true });
    expect(REDACTED).toBe('[redacted]');
  });
});
