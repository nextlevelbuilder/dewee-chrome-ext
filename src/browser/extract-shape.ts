/**
 * How `extract` shapes what it read, shared by both adapters (the page script reads live elements,
 * the debugger adapter the trees Chrome returned): the word a sensitive field reads as, the links
 * that may be returned, and how text is laid out and cut. Bundled into the page script: no schema library.
 */
import { EXTRACT_HREF_MAX } from './limits';

export const REDACTED = '[redacted]';

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** An absolute http(s) address of bounded length, else null: never `javascript:`, `data:` or `blob:`. */
export function webAddress(raw: string | null | undefined, base: string): string | null {
  if (raw === null || raw === undefined) return null;
  try {
    const url = new URL(raw, base);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.href.length <= EXTRACT_HREF_MAX ? url.href : null;
  } catch {
    return null;
  }
}

/** One line per block of the page, whitespace collapsed, empty lines dropped, cut at `maxChars`. */
export function tidyLines(raw: string, maxChars: number, cut = false): { text: string; truncated: boolean } {
  const text = raw
    .split('\n')
    .map((line) => collapse(line))
    .filter(Boolean)
    .join('\n');
  if (text.length <= maxChars) return { text, truncated: cut };
  return { text: `${text.slice(0, Math.max(0, maxChars - 1))}…`, truncated: true };
}
