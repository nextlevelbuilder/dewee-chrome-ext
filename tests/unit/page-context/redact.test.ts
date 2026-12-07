import { REDACTED, sanitizePageUrl, scrubText } from '@/page-context/redact';
import { PAGE_CONTEXT_LIMITS } from '@/protocol/page-context';

describe('sanitizePageUrl', () => {
  it('keeps an ordinary web address', () => {
    expect(sanitizePageUrl('https://docs.example/guide/install?page=2')).toBe('https://docs.example/guide/install?page=2');
  });

  it('drops the fragment and any user:password', () => {
    const clean = sanitizePageUrl('https://ada:hunter2@docs.example/guide#access_token=abc123456789')!;
    expect(clean).not.toContain('hunter2');
    expect(clean).not.toContain('ada');
    expect(clean).not.toContain('access_token');
    expect(clean.startsWith('https://docs.example/guide')).toBe(true);
  });

  it('does not send credential-like query values', () => {
    const clean = sanitizePageUrl('https://app.example/cb?code=4f9a8b7c6d5e&token=secret-value-123&q=mugs')!;
    expect(clean).not.toContain('4f9a8b7c6d5e');
    expect(clean).not.toContain('secret-value-123');
  });

  it.each(['chrome://settings', 'file:///C:/Users/ada/notes.txt', 'about:blank', 'javascript:alert(1)', 'data:text/html,hi', 'not a url', '', undefined, null])(
    'refuses %s',
    (raw) => {
      expect(sanitizePageUrl(raw)).toBeNull();
    },
  );

  it('falls back to the origin and path, then the origin, when the address is too long', () => {
    const long = `https://a.example/path?q=${'x'.repeat(PAGE_CONTEXT_LIMITS.urlBytes)}`;
    expect(sanitizePageUrl(long)).toBe('https://a.example/path');
    const longer = `https://a.example/${'p'.repeat(PAGE_CONTEXT_LIMITS.urlBytes)}`;
    expect(sanitizePageUrl(longer)).toBe('https://a.example');
  });
});

describe('scrubText', () => {
  it('leaves ordinary page text alone', () => {
    const text = '# Blue mug\n\nPrice: 12 USD\n- Ships in 3–5 days\n\tTab stays. Order 1234567 placed on 2026-11-08.';
    expect(scrubText(text)).toBe(text);
  });

  it('removes invisible control and format characters but keeps newlines and tabs', () => {
    expect(scrubText('a\u200Bb\u202Ec\u0000d\uFEFFe\u2066f\n\tg')).toBe('abcdef\n\tg');
  });

  it('normalizes line endings', () => {
    expect(scrubText('a\r\nb\rc\u2028d\u2029e')).toBe('a\nb\nc\nd\ne');
  });

  it.each([
    ['a JSON Web Token', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
    ['an API key', 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789'],
    ['a GitHub token', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['a fine-grained GitHub token', 'github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz'],
    ['a Slack token', 'xoxb-123456789012-abcdefghijkl'],
    ['an AWS access key id', 'AKIAIOSFODNN7EXAMPLE'],
    ['a Google API key', 'AIzaSyA-abcdefghijklmnopqrstuvwxyz01234'],
  ])('replaces %s', (_name, secret) => {
    const out = scrubText(`Your key is ${secret} keep it safe`);
    expect(out).not.toContain(secret);
    expect(out).toBe(`Your key is ${REDACTED} keep it safe`);
  });

  it('replaces a private key block', () => {
    const out = scrubText('before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabc\n-----END RSA PRIVATE KEY-----\nafter');
    expect(out).toBe(`before\n${REDACTED}\nafter`);
  });

  it('keeps the scheme or name and replaces the value', () => {
    expect(scrubText('Authorization: Bearer abcdefghijklmnop1234')).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(scrubText('api_key = "abcdef123456"')).toBe(`api_key = ${REDACTED}`);
    expect(scrubText('password: hunter2-secret, next')).toBe(`password: ${REDACTED}, next`);
    expect(scrubText('client-secret=s3cr3tvalue;')).toBe(`client-secret=${REDACTED};`);
  });

  it('replaces payment card numbers that pass the checksum, in any grouping', () => {
    expect(scrubText('Card 4111111111111111 on file')).toBe(`Card ${REDACTED} on file`);
    expect(scrubText('Card 4111 1111 1111 1111 on file')).toBe(`Card ${REDACTED} on file`);
    expect(scrubText('Card 5500-0000-0000-0004 on file')).toBe(`Card ${REDACTED} on file`);
  });

  it('keeps long numbers that are not card numbers', () => {
    expect(scrubText('Tracking 1234567890123456 shipped')).toBe('Tracking 1234567890123456 shipped');
    expect(scrubText('Phone 0901 234 567')).toBe('Phone 0901 234 567');
  });
});
