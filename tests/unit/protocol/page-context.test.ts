import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentsResponse } from '@/api/schemas';
import {
  buildPageContext,
  clipCodePoints,
  isPageContextReason,
  PAGE_CONTEXT_LIMITS,
  PAGE_CONTEXT_REASONS,
  PAGE_CONTEXT_VERSION,
  pageContextSchema,
  pageContextVersions,
  supportsPageContext,
  type PageCapture,
} from '@/protocol/page-context';

interface PageContextContract {
  versions: number[];
  limits: Record<string, number>;
  content_formats: string[];
  reasons: string[];
  example: Record<string, unknown>;
}

/** Vendored by `scripts/sync-dewee-contract.mjs --contract page-context` from the Dewee runtime. */
const contract = JSON.parse(readFileSync(join(__dirname, '../../contract-fixtures/page-context-v1/contract.json'), 'utf8')) as PageContextContract;

const capture = (overrides: Partial<PageCapture> = {}): PageCapture => ({
  url: 'https://shop.example/products/blue-mug',
  title: 'Blue mug',
  description: 'Hand-made ceramic mug',
  selection: '',
  text: '# Blue mug\n\nPrice: 12 USD',
  truncated: false,
  ...overrides,
});
const AT = new Date('2026-11-08T07:00:00Z');

describe('Page Context Attachment contract (Dewee runtime)', () => {
  it('builds a version the runtime accepts', () => {
    expect(contract.versions).toContain(PAGE_CONTEXT_VERSION);
  });

  it('uses exactly the runtime limits', () => {
    expect({
      encoded_bytes: PAGE_CONTEXT_LIMITS.encodedBytes,
      url_bytes: PAGE_CONTEXT_LIMITS.urlBytes,
      title_chars: PAGE_CONTEXT_LIMITS.titleChars,
      description_chars: PAGE_CONTEXT_LIMITS.descriptionChars,
      selection_chars: PAGE_CONTEXT_LIMITS.selectionChars,
      content_chars: PAGE_CONTEXT_LIMITS.contentChars,
    }).toEqual(contract.limits);
  });

  it('knows exactly the refusal reasons the runtime reports', () => {
    expect([...PAGE_CONTEXT_REASONS].sort()).toEqual([...contract.reasons].sort());
    for (const reason of contract.reasons) expect(isPageContextReason(reason)).toBe(true);
    expect(isPageContextReason('rate_limited')).toBe(false);
  });

  it('accepts the example envelope of the contract document and both content formats', () => {
    expect(pageContextSchema.safeParse(contract.example).success).toBe(true);
    for (const format of contract.content_formats) {
      expect(pageContextSchema.safeParse({ version: 1, url: 'https://a.example/', content: { format, text: 'x' } }).success).toBe(true);
    }
    expect(pageContextSchema.safeParse({ version: 1, url: 'https://a.example/', content: { format: 'html', text: 'x' } }).success).toBe(false);
  });

  it('builds only the fields the example envelope has', () => {
    const envelope = buildPageContext(capture({ selection: 'Ships in 3–5 days' }), AT)!;
    for (const key of Object.keys(envelope)) expect(Object.keys(contract.example)).toContain(key);
    for (const key of Object.keys(envelope.content!)) expect(Object.keys(contract.example.content as object)).toContain(key);
  });
});

describe('pageContextSchema', () => {
  const valid = { version: 1, url: 'https://a.example/x' };

  it('refuses unknown fields, as the runtime does', () => {
    expect(pageContextSchema.safeParse({ ...valid, html: '<b>x</b>' }).success).toBe(false);
    expect(pageContextSchema.safeParse({ ...valid, content: { text: 'x', html: '<b>x</b>' } }).success).toBe(false);
  });

  it.each([
    ['another version', { ...valid, version: 2 }],
    ['a non-web address', { ...valid, url: 'chrome://settings' }],
    ['a file address', { ...valid, url: 'file:///C:/secret.txt' }],
    ['an address with credentials', { ...valid, url: 'https://user:pw@a.example/' }],
    ['an address over the byte limit', { ...valid, url: `https://a.example/${'p'.repeat(PAGE_CONTEXT_LIMITS.urlBytes)}` }],
    ['a title over the limit', { ...valid, title: 't'.repeat(PAGE_CONTEXT_LIMITS.titleChars + 1) }],
    ['a selection over the limit', { ...valid, selection: 's'.repeat(PAGE_CONTEXT_LIMITS.selectionChars + 1) }],
    ['content over the limit', { ...valid, content: { text: 'c'.repeat(PAGE_CONTEXT_LIMITS.contentChars + 1) } }],
    ['a time that is not ISO', { ...valid, captured_at: 'yesterday' }],
  ])('refuses %s', (_name, envelope) => {
    expect(pageContextSchema.safeParse(envelope).success).toBe(false);
  });

  it('counts code points, not UTF-16 units', () => {
    const emoji = '😀'.repeat(PAGE_CONTEXT_LIMITS.titleChars);
    expect(emoji.length).toBe(PAGE_CONTEXT_LIMITS.titleChars * 2);
    expect(pageContextSchema.safeParse({ ...valid, title: emoji }).success).toBe(true);
    expect(pageContextSchema.safeParse({ ...valid, title: `${emoji}😀` }).success).toBe(false);
  });
});

describe('supportsPageContext and the versions a server lists', () => {
  it('attaches only when the server lists the version this client builds', () => {
    expect(supportsPageContext([1])).toBe(true);
    expect(supportsPageContext([1, 2])).toBe(true);
    expect(supportsPageContext([2])).toBe(false);
    expect(supportsPageContext([])).toBe(false);
    expect(supportsPageContext(undefined)).toBe(false);
  });

  it.each([
    [undefined, []],
    [null, []],
    ['1', []],
    [{ 0: 1 }, []],
    [[1, '2', 0, -1, 1.5, null, 3], [1, 3]],
  ])('reads %j as %j', (value, expected) => {
    expect(pageContextVersions.parse(value)).toEqual(expected);
  });

  it("reads today's agents response, which lists no versions, as no support", () => {
    const parsed = agentsResponse.parse({ agents: [{ key: 'super-agent', name: 'Super Agent' }] });
    expect(parsed.page_context_versions).toEqual([]);
    expect(supportsPageContext(parsed.page_context_versions)).toBe(false);
  });

  it('reads the versions when a server lists them, and survives a malformed list', () => {
    expect(agentsResponse.parse({ agents: [], page_context_versions: [1] }).page_context_versions).toEqual([1]);
    expect(agentsResponse.parse({ agents: [], page_context_versions: 'yes' }).page_context_versions).toEqual([]);
  });
});

describe('clipCodePoints', () => {
  it('leaves short text alone and cuts long text at the limit', () => {
    expect(clipCodePoints('hello', 10)).toEqual({ text: 'hello', cut: false });
    expect(clipCodePoints('hello', 3)).toEqual({ text: 'hel', cut: true });
  });

  it('never splits a surrogate pair', () => {
    expect(clipCodePoints('a😀b😀c', 2)).toEqual({ text: 'a😀', cut: true });
    expect(clipCodePoints('😀😀', 2)).toEqual({ text: '😀😀', cut: false });
  });
});

describe('buildPageContext', () => {
  it('builds a valid envelope marked as untrusted page text', () => {
    const envelope = buildPageContext(capture({ selection: ' Price: 12 USD ' }), AT);
    expect(envelope).toEqual({
      version: 1,
      url: 'https://shop.example/products/blue-mug',
      title: 'Blue mug',
      description: 'Hand-made ceramic mug',
      captured_at: '2026-11-08T07:00:00.000Z',
      selection: 'Price: 12 USD',
      content: { format: 'markdown', text: '# Blue mug\n\nPrice: 12 USD', truncated: false },
      source: 'browser_active_tab',
      trust_level: 'untrusted',
    });
    expect(pageContextSchema.safeParse(envelope).success).toBe(true);
  });

  it('leaves out empty fields', () => {
    const envelope = buildPageContext(capture({ title: '  ', description: '' }), AT)!;
    expect(envelope).not.toHaveProperty('title');
    expect(envelope).not.toHaveProperty('description');
    expect(envelope).not.toHaveProperty('selection');
  });

  it('is nothing when the page gave no text and no selection', () => {
    expect(buildPageContext(capture({ text: '  \n ', selection: '' }), AT)).toBeNull();
  });

  it('carries a selection alone when the page text is empty', () => {
    const envelope = buildPageContext(capture({ text: '', selection: 'only this' }), AT)!;
    expect(envelope.selection).toBe('only this');
    expect(envelope).not.toHaveProperty('content');
  });

  it('cuts every field to its limit and says the content was cut', () => {
    const envelope = buildPageContext(
      capture({
        title: 't'.repeat(1000),
        description: 'd'.repeat(5000),
        selection: 's'.repeat(9000),
        text: 'c'.repeat(50_000),
      }),
      AT,
    )!;
    expect(envelope.title).toHaveLength(PAGE_CONTEXT_LIMITS.titleChars);
    expect(envelope.description).toHaveLength(PAGE_CONTEXT_LIMITS.descriptionChars);
    expect(envelope.selection).toHaveLength(PAGE_CONTEXT_LIMITS.selectionChars);
    expect(envelope.content?.text).toHaveLength(PAGE_CONTEXT_LIMITS.contentChars);
    expect(envelope.content?.truncated).toBe(true);
  });

  it('keeps the page script\'s own "stopped early" mark', () => {
    expect(buildPageContext(capture({ truncated: true }), AT)?.content?.truncated).toBe(true);
  });

  it('stays under the encoded byte limit with the widest characters at every limit', () => {
    const wide = '😀';
    const envelope = buildPageContext(
      capture({ title: wide.repeat(400), description: wide.repeat(1200), selection: wide.repeat(2500), text: wide.repeat(13_000) }),
      AT,
    )!;
    expect(new TextEncoder().encode(JSON.stringify(envelope)).byteLength).toBeLessThanOrEqual(PAGE_CONTEXT_LIMITS.encodedBytes);
  });

  it('is nothing when the address cannot be sent', () => {
    expect(buildPageContext(capture({ url: 'chrome://extensions' }), AT)).toBeNull();
  });

  it('puts the title and description on one line', () => {
    const envelope = buildPageContext(capture({ title: 'Blue\n  mug', description: 'a\tb\nc' }), AT)!;
    expect(envelope.title).toBe('Blue mug');
    expect(envelope.description).toBe('a b c');
  });
});
