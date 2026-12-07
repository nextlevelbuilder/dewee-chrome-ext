/**
 * What is removed from a page capture before it can leave the panel: credentials in the address,
 * invisible control characters, and text shaped like a credential or a payment card number. The
 * Gateway redacts again on its side; this pass keeps such text from leaving the browser at all.
 */
import { shareableUrl } from '@/protocol/ask-selection';
import { PAGE_CONTEXT_LIMITS } from '@/protocol/page-context';

export const REDACTED = '[REDACTED]';

/**
 * The page address as it may be sent: http(s) only, no fragment, no `user:pass@`, no query values
 * that could carry a credential, at most the contract's byte limit. Null when it cannot be sent.
 */
export function sanitizePageUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const clean = shareableUrl(raw);
  if (new TextEncoder().encode(clean).byteLength <= PAGE_CONTEXT_LIMITS.urlBytes) return clean;
  // Too long even without secrets: the origin and path say where the person is; the query is dropped.
  const short = `${url.origin}${url.pathname}`;
  return new TextEncoder().encode(short).byteLength <= PAGE_CONTEXT_LIMITS.urlBytes ? short : url.origin;
}

/** Control and format characters (bidi overrides, zero-width, NUL…), except newline and tab. */
const INVISIBLE = /(?![\n\t])[\p{Cc}\p{Cf}]/gu;

const CREDENTIAL_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b(?:sk|pk|rk)-(?:[A-Za-z0-9]+-)*[A-Za-z0-9_]{20,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
];

/** `Bearer <token>` and `name = value` pairs whose name says the value is a secret; the name stays. */
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi;
const NAMED_SECRET = /\b((?:api[_-]?key|access[_-]?key|secret(?:[_-]?key)?|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|token|password|passwd|pwd)\s*[:=]\s*)(["']?)[^\s"',;]{6,}\2/gi;

/** Digit runs that could be a payment card: 13 to 19 digits, single spaces or dashes allowed between them. */
const CARD_CANDIDATE = /\b\d(?:[ -]?\d){12,18}\b/g;

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Page text with invisible characters removed and credential-shaped text replaced by a marker. */
export function scrubText(text: string): string {
  let out = text.replace(/\r\n?/g, '\n').replace(/[\p{Zl}\p{Zp}]/gu, '\n').replace(INVISIBLE, '');
  for (const pattern of CREDENTIAL_PATTERNS) out = out.replace(pattern, REDACTED);
  out = out.replace(BEARER, (_match, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(NAMED_SECRET, (_match, name: string) => `${name}${REDACTED}`);
  return out.replace(CARD_CANDIDATE, (match) => (luhn(match.replace(/\D/g, '')) ? REDACTED : match));
}
