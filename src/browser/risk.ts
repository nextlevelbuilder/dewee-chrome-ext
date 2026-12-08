/**
 * Which elements look like an irreversible step and need the person's confirmation per action.
 * The rule is shared by the executor and both page adapters (the bundled page script and the
 * debugger adapter), so it lives apart from `policy.ts`: the script injected into pages must not
 * carry the schema library with it.
 */

/** Words that name spending, deleting or taking access away: confirmed whatever the element is. */
const ALWAYS_RISKY_WORDS = [
  'delete', 'remove', 'destroy', 'erase', 'revoke', 'pay', 'payment', 'purchase', 'buy', 'place order', 'checkout', 'check out', 'transfer',
  'withdraw', 'donate', 'subscribe', 'cancel subscription',
  'xoá', 'xóa', 'thanh toán', 'mua', 'đặt hàng', 'chuyển khoản', 'chuyển tiền', 'rút tiền', 'huỷ', 'hủy',
];
/** Words that are risky on something that acts (a button, a menu item) but common in plain navigation links ("Blog posts"). */
const ACTION_RISKY_WORDS = ['submit', 'send', 'publish', 'post', 'confirm', 'approve', 'deploy', 'merge', 'archive', 'gửi', 'đăng', 'xác nhận', 'duyệt'];

const pattern = (words: string[]) => new RegExp(`(^|[^\\p{L}\\p{N}])(${words.map((w) => w.replace(/\s+/g, '\\s+')).join('|')})(?=$|[^\\p{L}\\p{N}])`, 'iu');
const ALWAYS_RISKY = pattern(ALWAYS_RISKY_WORDS);
const ANY_RISKY = pattern([...ALWAYS_RISKY_WORDS, ...ACTION_RISKY_WORDS]);
/** "Sign in" / "Sign up" / "Đăng nhập" read like risky words but only start a session; they stay low risk. */
const LOW_RISK_PHRASES = /(^|[^\p{L}])(sign\s+in|sign\s+up|log\s*in|đăng\s+nhập|đăng\s+ký)(?=$|[^\p{L}])/iu;

function matches(risky: RegExp, name: string): boolean {
  const text = name.normalize('NFC').trim();
  if (!text) return false;
  return risky.test(text.replace(LOW_RISK_PHRASES, ' '));
}

/** The name alone looks like an irreversible step, whatever the element is. */
export function isHighRiskName(name: string): boolean {
  return matches(ANY_RISKY, name);
}

/**
 * A choice in a dropdown must wait for the person. `shown` is the option's label as the person
 * reads it on the confirmation (clipped); `approved` is the text of the confirmation they last
 * accepted. The option is judged by its own label, however the agent named it (a `value` says
 * nothing about what the option does), and an accepted confirmation covers that label only.
 */
export function choiceNeedsApproval(label: string, shown: string, request: { confirm?: boolean; approved?: string }): boolean {
  return (request.confirm === true || isHighRiskName(label)) && request.approved !== shown;
}

/**
 * A click on this element needs a confirmation. Only an element whose role is exactly `link` gets
 * the shorter word list (links mostly navigate: "Blog posts", "Send feedback"); every other role,
 * an empty or unknown one included, is judged by its name alone with the full list.
 */
export function isHighRiskTarget(role: string, name: string): boolean {
  return role === 'link' ? matches(ALWAYS_RISKY, name) : isHighRiskName(name);
}

/**
 * The element is a plain navigation link: a native `<a href>` that goes somewhere, under no role
 * but `link`. The `role` attribute alone is the page's to set, so it never makes a link out of a
 * button; `href="#"` and `javascript:` links act like buttons and are not navigation either.
 */
export function isNavigationLink(tag: string, href: string | null | undefined, role: string): boolean {
  if (tag.toUpperCase() !== 'A' || role !== 'link' || href === null || href === undefined) return false;
  const target = href.trim().toLowerCase();
  return target !== '' && target !== '#' && !target.startsWith('javascript:');
}

/** The role the confirmation rule reads: `link` only for a plain navigation link. */
export function riskRole(tag: string, href: string | null | undefined, role: string): string {
  if (role !== 'link') return role;
  return isNavigationLink(tag, href, role) ? 'link' : '';
}
