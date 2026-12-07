/**
 * Page Context Attachment v1: what the panel captured from the page the person is looking at,
 * sent with one chat message. The envelope, its limits and the refusal reasons are Dewee's
 * (`docs/page-context-contract.md` in nextlevelbuilder/dewee, vendored in
 * tests/contract-fixtures/page-context-v1). The runtime treats it as untrusted external data for
 * that one run and never stores it.
 *
 * Proposed, not yet served: Dewee accepts the envelope on the Gateway WebSocket and the public
 * webchat ingress only. How the Extension API carries it (the two names below) is this
 * extension's proposal to Dewee (docs/api-contract.md), so nothing is attached until a server
 * lists a version this client speaks.
 */
import { z } from 'zod';

/** The only envelope version this client builds. */
export const PAGE_CONTEXT_VERSION = 1;
/** `chat/stream` body field that carries the envelope (the name the public webchat ingress uses). */
export const PAGE_CONTEXT_FIELD = 'page_context';
/** Field of the agents response that lists the envelope versions the workspace's runtime accepts. */
export const PAGE_CONTEXT_VERSIONS_FIELD = 'page_context_versions';

/** Limits of envelope v1. Text limits count Unicode code points; the encoded JSON is bounded in bytes. */
export const PAGE_CONTEXT_LIMITS = {
  encodedBytes: 64 * 1024,
  urlBytes: 2048,
  titleChars: 300,
  descriptionChars: 1000,
  selectionChars: 2000,
  contentChars: 12_000,
} as const;

/** `error.details.reason` of a send refused because of its attachment. */
export const PAGE_CONTEXT_REASONS = ['page_context_invalid', 'page_context_unsupported'] as const;
export type PageContextReason = (typeof PAGE_CONTEXT_REASONS)[number];
export function isPageContextReason(code: string): code is PageContextReason {
  return (PAGE_CONTEXT_REASONS as readonly string[]).includes(code);
}

const codePoints = (text: string): number => {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
};
const withinChars = (max: number) => z.string().refine((text) => text.length <= max || codePoints(text) <= max);
const encoder = new TextEncoder();

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname !== '' && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** Envelope v1. Strict: the runtime refuses any field it does not know. */
export const pageContextSchema = z
  .object({
    version: z.literal(PAGE_CONTEXT_VERSION),
    url: z.string().refine((value) => isHttpUrl(value) && encoder.encode(value).byteLength <= PAGE_CONTEXT_LIMITS.urlBytes),
    title: withinChars(PAGE_CONTEXT_LIMITS.titleChars).optional(),
    description: withinChars(PAGE_CONTEXT_LIMITS.descriptionChars).optional(),
    captured_at: z.iso.datetime({ offset: true }).optional(),
    selection: withinChars(PAGE_CONTEXT_LIMITS.selectionChars).optional(),
    content: z
      .object({
        format: z.enum(['text', 'markdown']).optional(),
        text: withinChars(PAGE_CONTEXT_LIMITS.contentChars).optional(),
        truncated: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /** Accepted by the runtime but ignored: it assigns both itself. */
    source: z.string().max(64).optional(),
    trust_level: z.string().max(64).optional(),
  })
  .strict();
export type PageContextEnvelope = z.infer<typeof pageContextSchema>;

/** True when the server listed the version this client builds. Anything else means: never attach. */
export function supportsPageContext(versions: readonly number[] | undefined): boolean {
  return Boolean(versions?.includes(PAGE_CONTEXT_VERSION));
}

/** The versions field of a response, read leniently: a missing or malformed list is an empty one. */
export const pageContextVersions = z
  .unknown()
  .optional()
  .transform((value) => (Array.isArray(value) ? value.filter((item): item is number => Number.isInteger(item) && item > 0) : []));

/** At most `max` code points of `text`; never splits a surrogate pair. */
export function clipCodePoints(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  let count = 0;
  let end = 0;
  for (const char of text) {
    if (count === max) return { text: text.slice(0, end), cut: true };
    count += 1;
    end += char.length;
  }
  return { text, cut: false };
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** What the page script and the tab gave, already scrubbed (src/page-context/redact.ts). */
export interface PageCapture {
  /** Sanitized address of the page. */
  url: string;
  title: string;
  description: string;
  selection: string;
  text: string;
  /** The page script already stopped before the end of the page. */
  truncated: boolean;
}

/**
 * Builds envelope v1 from a capture, cut to the contract's limits. Null when there is nothing worth
 * attaching (no page text and no selection) or the result would not be a valid envelope.
 */
export function buildPageContext(capture: PageCapture, capturedAt: Date): PageContextEnvelope | null {
  const content = clipCodePoints(capture.text.trim(), PAGE_CONTEXT_LIMITS.contentChars);
  const selection = clipCodePoints(capture.selection.trim(), PAGE_CONTEXT_LIMITS.selectionChars).text;
  if (!content.text && !selection) return null;
  const title = clipCodePoints(oneLine(capture.title), PAGE_CONTEXT_LIMITS.titleChars).text;
  const description = clipCodePoints(oneLine(capture.description), PAGE_CONTEXT_LIMITS.descriptionChars).text;
  const envelope: PageContextEnvelope = {
    version: PAGE_CONTEXT_VERSION,
    url: capture.url,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    captured_at: capturedAt.toISOString(),
    ...(selection ? { selection } : {}),
    ...(content.text ? { content: { format: 'markdown' as const, text: content.text, truncated: capture.truncated || content.cut } } : {}),
    source: 'browser_active_tab',
    trust_level: 'untrusted',
  };
  if (!pageContextSchema.safeParse(envelope).success) return null;
  // The character limits keep the envelope under the byte cap; checked anyway, so an oversized one never leaves.
  return encoder.encode(JSON.stringify(envelope)).byteLength <= PAGE_CONTEXT_LIMITS.encodedBytes ? envelope : null;
}
