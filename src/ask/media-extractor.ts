/**
 * The addresses of images, video and audio in one element, a selected range or the whole page, for
 * the person to attach to an Ask Dewee action. Only addresses are collected: nothing is fetched,
 * and inline (`data:`) or in-memory (`blob:`) content is left out.
 *
 * An address with a temporary signature is offered without it (`cleanUrl`) and marked `signed`; the
 * original stays in the page (`rawUrl`) until the person chooses to share it.
 */
import { isSensitiveToRead } from '@/browser/sensitive-dom';
import { shareableUrl } from '@/protocol/ask-selection';
import { clip, collapse, isHiddenElement, parentOf, tagOf } from './dom-utils';

export type MediaKind = 'image' | 'video' | 'audio';
export type MediaSource = 'img' | 'video' | 'audio' | 'poster' | 'background' | 'meta';

export interface MediaItem {
  kind: MediaKind;
  source: MediaSource;
  alt: string;
  /** Without the fragment and without query values that could carry a credential or signature. */
  cleanUrl: string;
  /** The address as the page has it. */
  rawUrl: string;
  /** `cleanUrl` lost a signature or credential, so it may no longer load. */
  signed: boolean;
}

export const MEDIA_MAX = 20;
const ALT_MAX = 200;
const URL_MAX = 4096;
/** Elements looked at in one extraction, so a huge page costs a bounded amount of work. */
const SCAN_MAX = 300;
/** Direct children whose background image is read along with the element's own. */
const BACKGROUND_CHILDREN_MAX = 12;
const META_IMAGES = new Set(['og:image', 'og:image:url', 'og:image:secure_url', 'twitter:image', 'twitter:image:src']);

/** The candidate of a `srcset` with the most pixels: the widest `w`, else the highest `x`. */
export function bestSrcsetUrl(srcset: string): string | null {
  let best: { url: string; size: number } | null = null;
  let rest = srcset.replace(/^[\s,]+/, '');
  while (rest !== '') {
    let url = /^\S+/.exec(rest)?.[0] ?? '';
    rest = rest.slice(url.length);
    let descriptor = '';
    if (url.endsWith(',')) {
      // A comma right after the address ends the candidate: it has no descriptor.
      url = url.replace(/,+$/, '');
    } else {
      const comma = rest.indexOf(',');
      descriptor = (comma < 0 ? rest : rest.slice(0, comma)).trim();
      rest = comma < 0 ? '' : rest.slice(comma + 1);
    }
    rest = rest.replace(/^[\s,]+/, '');
    const parsed = /^(\d+(?:\.\d+)?)([wx])$/.exec(descriptor);
    // A width counts for more than any pixel density, as a browser would pick it on a large screen.
    const size = parsed ? Number(parsed[1]) * (parsed[2] === 'w' ? 1000 : 1) : 1;
    if (url && (!best || size > best.size)) best = { url, size };
  }
  return best?.url ?? null;
}

class Collector {
  readonly items: MediaItem[] = [];
  private readonly seen = new Set<string>();
  constructor(private readonly base: string, private readonly max: number) {}

  get full(): boolean {
    return this.items.length >= this.max;
  }

  add(kind: MediaKind, source: MediaSource, raw: string | null | undefined, alt = '') {
    if (this.full || !raw || raw.length > URL_MAX) return;
    let url: URL;
    try {
      url = new URL(raw.trim(), this.base);
    } catch {
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    const rawUrl = url.href;
    url.hash = '';
    const plain = url.toString();
    if (this.seen.has(plain)) return;
    this.seen.add(plain);
    const cleanUrl = shareableUrl(rawUrl);
    this.items.push({ kind, source, alt: clip(collapse(alt), ALT_MAX), cleanUrl, rawUrl, signed: cleanUrl !== plain });
  }
}

/** Hidden itself or inside something hidden or sensitive, up to the top of the page. */
function isOffLimits(el: Element, cache: Map<Element, boolean>): boolean {
  const known = cache.get(el);
  if (known !== undefined) return known;
  const above = parentOf(el);
  const result = isHiddenElement(el) || (above ? isOffLimits(above, cache) : false);
  cache.set(el, result);
  return result;
}

const labelOf = (el: Element): string => el.getAttribute('aria-label') ?? el.getAttribute('title') ?? '';

function addElement(out: Collector, el: Element) {
  const tag = tagOf(el);
  if (tag === 'IMG') {
    const img = el as HTMLImageElement;
    const srcset = el.getAttribute('srcset');
    out.add('image', 'img', (srcset ? bestSrcsetUrl(srcset) : null) ?? (img.currentSrc || el.getAttribute('src')), el.getAttribute('alt') ?? '');
    return;
  }
  if (tag !== 'VIDEO' && tag !== 'AUDIO') return;
  const kind: MediaKind = tag === 'VIDEO' ? 'video' : 'audio';
  const source: MediaSource = tag === 'VIDEO' ? 'video' : 'audio';
  out.add(kind, source, (el as HTMLMediaElement).currentSrc || el.getAttribute('src'), labelOf(el));
  for (const child of [...el.children]) if (tagOf(child) === 'SOURCE') out.add(kind, source, child.getAttribute('src'), labelOf(el));
  if (tag === 'VIDEO') out.add('image', 'poster', el.getAttribute('poster'), labelOf(el));
}

function addBackground(out: Collector, el: Element) {
  const image = el.ownerDocument.defaultView?.getComputedStyle(el).backgroundImage ?? '';
  for (const match of image.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/g)) out.add('image', 'background', match[1] ?? match[2] ?? match[3], labelOf(el));
}

function addMeta(out: Collector, doc: Document) {
  for (const meta of [...doc.querySelectorAll('meta[content]')]) {
    const name = (meta.getAttribute('property') ?? meta.getAttribute('name') ?? '').trim().toLowerCase();
    if (META_IMAGES.has(name)) out.add('image', 'meta', meta.getAttribute('content'));
  }
}

const isRange = (scope: Element | Range | Document): scope is Range => 'commonAncestorContainer' in scope;
const isDocument = (scope: Element | Range | Document): scope is Document => (scope as Node).nodeType === Node.DOCUMENT_NODE;

/**
 * Media addresses in an element (with its and its direct children's background images), in a
 * selected range, or in the page (with its `og:image` and `twitter:image`). At most `max` distinct
 * `http(s)` addresses; hidden and sensitive parts of the page are skipped.
 */
export function extractMedia(scope: Element | Range | Document, max: number = MEDIA_MAX): MediaItem[] {
  let root: Element | null;
  let range: Range | null = null;
  if (isDocument(scope)) root = scope.body;
  else if (isRange(scope)) {
    range = scope;
    const node = scope.commonAncestorContainer;
    root = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  } else root = scope;
  if (!root) return [];
  const doc = root.ownerDocument;
  const out = new Collector(doc.baseURI, Math.max(0, Math.min(max, MEDIA_MAX)));
  const hidden = new Map<Element, boolean>();
  if (isOffLimits(root, hidden) || isSensitiveToRead(root)) return [];
  if (isDocument(scope)) addMeta(out, doc);

  const found = [root, ...root.querySelectorAll('img, video, audio')];
  const within = range;
  // The range narrows the list before the cap, so a selection far down a long page still finds its media.
  const candidates = (within ? found.filter((el) => within.intersectsNode(el)) : found).slice(0, SCAN_MAX);
  for (const el of candidates) {
    if (out.full) break;
    if (el !== root && (isOffLimits(el, hidden) || isSensitiveToRead(el))) continue;
    addElement(out, el);
  }
  if (!range && !isDocument(scope)) {
    for (const el of [root, ...[...root.children].slice(0, BACKGROUND_CHILDREN_MAX)]) {
      if (out.full) break;
      if (el === root || (!isOffLimits(el, hidden) && !isSensitiveToRead(el))) addBackground(out, el);
    }
  }
  return out.items;
}
