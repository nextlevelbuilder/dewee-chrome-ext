/**
 * Why an element cannot be reached: what covers it, and whether what covers it is a step only the
 * person can do (a sign-in, a CAPTCHA, a verification code, a payment form). The one rule for both
 * adapters: the bundled page script reads live elements, the debugger adapter the DOM tree Chrome
 * returned. Both hand over tag names and attributes only.
 *
 * Nothing here reads a value or text, and the answers are fixed words (`ObscuredByRole`,
 * `HumanStepReason`), so nothing from the page can travel in an error. Keep this module free of
 * imports that carry the schema library: the page script bundles it.
 */
import type { HumanStepReason, ObscuredByRole } from './protocol';
import { hasSecretWord } from './sensitive';

/** An element as the rule sees it: its upper-case tag and its attributes. */
export interface BlockerNode {
  tag: string;
  attr(name: string): string | null | undefined;
}

const roleOf = (node: BlockerNode) => (node.attr('role') ?? '').trim().toLowerCase().split(/\s+/)[0] ?? '';

/**
 * A word for what covers the element, from the covering node up to the top of the covering subtree
 * (nearest first). Anything unnamed is an `overlay`.
 */
export function obscuredByRole(chain: Iterable<BlockerNode>): ObscuredByRole {
  for (const node of chain) {
    const role = roleOf(node);
    if (node.tag === 'DIALOG' || role === 'dialog' || role === 'alertdialog' || node.attr('aria-modal') === 'true') return 'dialog';
    if (role === 'menu' || role === 'menubar' || role === 'listbox') return 'menu';
    if (role === 'tooltip') return 'tooltip';
    if (node.tag === 'HEADER' || node.tag === 'NAV' || role === 'banner' || role === 'navigation') return 'banner';
  }
  return 'overlay';
}

/** Hosts and paths the CAPTCHA widgets in wide use load their frames from. */
const CAPTCHA_SOURCE = /(^|[/.])(recaptcha\.net|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com)(\/|$)|google\.com\/recaptcha\/|gstatic\.com\/recaptcha\//i;
const CAPTCHA_WORD = /captcha|turnstile/i;
const CAPTCHA_CLASS = /(^|\s)(g-recaptcha|h-captcha|cf-turnstile)(\s|$)/;

function isCaptcha(node: BlockerNode): boolean {
  if (node.tag === 'IFRAME') return CAPTCHA_SOURCE.test(node.attr('src') ?? '') || CAPTCHA_WORD.test(node.attr('title') ?? '');
  return CAPTCHA_CLASS.test(node.attr('class') ?? '') || (node.attr('data-sitekey') ?? '') !== '';
}

/**
 * The step the person has to do, when the nodes of a covering subtree show one. A CAPTCHA wins over
 * the rest (it blocks whatever else is asked); a password field means signing in, a one-time-code
 * field a verification, card fields a payment.
 */
export function humanStepReason(nodes: Iterable<BlockerNode>): HumanStepReason | undefined {
  let login = false;
  let mfa = false;
  let payment = false;
  for (const node of nodes) {
    if (isCaptcha(node)) return 'captcha_detected';
    if (node.tag !== 'INPUT') continue;
    const type = (node.attr('type') ?? '').toLowerCase();
    if (type === 'hidden') continue;
    const autocomplete = (node.attr('autocomplete') ?? '').toLowerCase();
    if (type === 'password' || /(^|\s)(current-password|new-password)(\s|$)/.test(autocomplete)) login = true;
    else if (/(^|\s)cc-/.test(autocomplete)) payment = true;
    else if (/(^|\s)one-time-code(\s|$)/.test(autocomplete)) mfa = true;
    else if (hasSecretWord(`${node.attr('name') ?? ''} ${node.attr('id') ?? ''}`)) {
      const hint = `${node.attr('name') ?? ''} ${node.attr('id') ?? ''}`;
      if (/card|cc.?num|cvc|cvv|csc|expiry|exp.?date|iban/i.test(hint)) payment = true;
      else if (/pass|pwd/i.test(hint)) login = true;
      else mfa = true;
    }
  }
  if (login) return 'login_required';
  if (mfa) return 'mfa_required';
  return payment ? 'payment_form' : undefined;
}
