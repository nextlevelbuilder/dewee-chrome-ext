/**
 * Files a reply produced (`message.completed` → `media`). The panel shows a name, a type and a
 * size as plain text and never loads the file itself: no image, no preview, no fetch. A download
 * link is offered only when the path resolves to the Gateway's own signed file route on the
 * profile's origin; anything else stays text.
 */
import type { MediaItem } from '@/protocol/chat-events';

const NAME_MAX = 120;
const FILE_ROUTE = /^\/v1\/files\//;
/** Control and bidi-override characters, which could disguise a file name. */
const DISGUISE = /[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** The last path segment without its query, as plain text; empty when there is none. */
export function mediaName(item: Pick<MediaItem, 'path'>): string {
  const bare = item.path.split(/[?#]/, 1)[0] ?? '';
  const segment = bare.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
  let name = segment;
  try {
    name = decodeURIComponent(segment);
  } catch {
    // Keep the raw segment.
  }
  return name.replace(DISGUISE, '').slice(0, NAME_MAX);
}

/** "512 B", "12 KB", "3.4 MB". */
export function formatBytes(size: number | undefined): string {
  if (size === undefined || !Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${Math.round(size)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = size / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`;
}

/**
 * The download address of a media item, or null when there is none to trust. `filesOrigin` is the
 * self-hosted Gateway origin; the path must stay on it and on the signed file route.
 */
export function mediaLink(item: Pick<MediaItem, 'path'>, filesOrigin: string | undefined): string | null {
  if (!filesOrigin) return null;
  try {
    const base = new URL(filesOrigin);
    const url = new URL(item.path, base);
    if (url.origin !== base.origin || url.username || url.password || !FILE_ROUTE.test(url.pathname)) return null;
    return url.href;
  } catch {
    return null;
  }
}
