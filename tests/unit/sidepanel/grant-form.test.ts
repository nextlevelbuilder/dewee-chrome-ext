import { translator } from '@/shared/i18n';
import { parseOrigins, rewrittenOrigins } from '@/sidepanel/browser/GrantForm';

const t = translator('en');
const PUNYCODE = 'https://xn--bcher-kva.example';
/** 243 characters as typed, but 267 once each label is punycode: over the 253-character limit. */
const LONG_UNICODE_HOST = Array.from({ length: 4 }, () => 'ü'.repeat(60)).join('.');

describe('parseOrigins', () => {
  it('accepts exact sites, one per line, without duplicates', () => {
    expect(parseOrigins('https://shop.example.com\nhttps://shop.example.com/\nhttp://127.0.0.1:8080', t)).toEqual({ ok: true, origins: ['https://shop.example.com', 'http://127.0.0.1:8080'] });
  });

  it.each(['https://shop.example.com/cart', 'http://shop.example.com', 'shop.example.com', 'https://user:pw@shop.example.com', 'ftp://example.com', 'https://*.example.com'])('refuses %s', (input) => {
    expect(parseOrigins(input, t)).toMatchObject({ ok: false });
  });

  it('refuses restricted sites and empty input', () => {
    expect(parseOrigins('https://chromewebstore.google.com', t)).toEqual({ ok: false, error: 'https://chromewebstore.google.com cannot be controlled.' });
    expect(parseOrigins('  ', t)).toEqual({ ok: false, error: 'Add at least one site.' });
  });

  it('limits the number of sites', () => {
    const many = Array.from({ length: 21 }, (_, i) => `https://s${i}.example.com`).join('\n');
    expect(parseOrigins(many, t)).toEqual({ ok: false, error: 'Use at most 20 sites.' });
  });

  it('converts an international host to the punycode origin the relay accepts', () => {
    expect(parseOrigins('https://bücher.example', t)).toEqual({ ok: true, origins: [PUNYCODE] });
    expect(parseOrigins('https://BÜCHER.Example/', t)).toEqual({ ok: true, origins: [PUNYCODE] });
    expect(parseOrigins('https://bücher.example:8443', t)).toEqual({ ok: true, origins: [`${PUNYCODE}:8443`] });
    expect(parseOrigins('https://例え.テスト', t)).toEqual({ ok: true, origins: ['https://xn--r8jz45g.xn--zckzah'] });
  });

  it('accepts a mixed-case host and an already-punycode host', () => {
    expect(parseOrigins('https://Shop.Example.COM', t)).toEqual({ ok: true, origins: ['https://shop.example.com'] });
    expect(parseOrigins(PUNYCODE, t)).toEqual({ ok: true, origins: [PUNYCODE] });
    expect(parseOrigins('HTTPS://XN--BCHER-KVA.example', t)).toEqual({ ok: true, origins: [PUNYCODE] });
  });

  it('keeps one origin when the same site is typed in both forms', () => {
    expect(parseOrigins(`https://bücher.example\n${PUNYCODE}\nhttps://Bücher.example/`, t)).toEqual({ ok: true, origins: [PUNYCODE] });
  });

  it.each([
    'https://bücher.example/pfad',
    'https://bücher.example/?',
    'https://bücher.example?q=1',
    'https://bücher.example#teil',
    'https://bücher.example#',
    'https://*.bücher.example',
    'https://bücher.example.',
    'https://bücher.example。',
    'http://bücher.example',
    'bücher.example',
    'https://user@bücher.example',
    'https://bücher.example:443',
    'https://bücher.example:08443',
    'https:\\\\bücher.example',
    'https://b%C3%BCcher.example',
    'https://ｅxample.com',
    'https://１２７.1',
    `https://${LONG_UNICODE_HOST}`,
  ])('still refuses %s', (input) => {
    expect(parseOrigins(input, t)).toEqual({ ok: false, error: `${input} is not a site address. Use https:// (http only for localhost), without a path.` });
  });

  it.each(['https://example.com:443', 'https://127.1', 'https:\\\\example.com', 'https://exa%6dple.com', 'https://example.com?', 'https://example.com#', 'https://example.com.', `https://${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.com`])(
    'does not turn the ASCII spelling %s into another site',
    (input) => {
      expect(parseOrigins(input, t)).toMatchObject({ ok: false });
    },
  );
});

describe('rewrittenOrigins', () => {
  it('pairs what was typed with the origin that will be allowed when they differ', () => {
    expect(rewrittenOrigins('https://bücher.example\nhttps://shop.example.com\nhttps://Shop.Example.org/')).toEqual([
      { typed: 'https://bücher.example', origin: PUNYCODE },
      { typed: 'https://Shop.Example.org/', origin: 'https://shop.example.org' },
    ]);
  });

  it('says nothing for sites allowed exactly as typed, and nothing for refused input', () => {
    expect(rewrittenOrigins(`https://shop.example.com/\n${PUNYCODE}\nhttp://localhost:3000`)).toEqual([]);
    expect(rewrittenOrigins('https://bücher.example/pfad\nhttp://bücher.example\nhttps://bücher.example.')).toEqual([]);
  });

  it('lists every changed spelling once, even when the site is also typed as allowed', () => {
    expect(rewrittenOrigins(`${PUNYCODE}\nhttps://bücher.example\nhttps://bücher.example`)).toEqual([{ typed: 'https://bücher.example', origin: PUNYCODE }]);
    expect(rewrittenOrigins('https://bücher.example\nhttps://BÜCHER.example')).toEqual([
      { typed: 'https://bücher.example', origin: PUNYCODE },
      { typed: 'https://BÜCHER.example', origin: PUNYCODE },
    ]);
  });
});
