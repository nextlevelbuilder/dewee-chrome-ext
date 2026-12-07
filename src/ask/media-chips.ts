/**
 * The media addresses found in the target, as a list the person can review before an action sends
 * them. An address that carried a signature is offered without it and marked; the original goes
 * only if the person ticks its box.
 */
import { QUICK_ACTION_LIMITS } from '@/protocol/quick-action-limits';
import type { AskStrings } from './ask-strings';
import { h } from './ask-ui';
import type { MediaItem } from './media-extractor';

export interface MediaChoice {
  item: MediaItem;
  /** Send the address as the page has it, signature included. Off unless the person asks. */
  useRaw: boolean;
}

export const toMediaChoices = (items: readonly MediaItem[]): MediaChoice[] => items.map((item) => ({ item, useRaw: false }));

/** The addresses an action gets: cleaned ones, or the original where the person opted in. */
export function chosenMediaUrls(choices: readonly MediaChoice[]): string[] {
  return choices
    .map((choice) => (choice.useRaw ? choice.item.rawUrl : choice.item.cleanUrl))
    .filter((url) => url.length <= QUICK_ACTION_LIMITS.url)
    .slice(0, QUICK_ACTION_LIMITS.mediaUrls);
}

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const file = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
    return `${parsed.hostname}/${file.length > 28 ? `…${file.slice(-27)}` : file}`;
  } catch {
    return url.slice(0, 40);
  }
}

/** The list for the menu. Ticking a box changes the matching entry of `choices` in place. */
export function mediaPanel(doc: Document, choices: MediaChoice[], strings: AskStrings): HTMLElement {
  const list = h(doc, 'ul', 'media');
  for (const choice of choices) {
    const row = h(doc, 'li');
    row.append(h(doc, 'span', 'kind', choice.item.kind), h(doc, 'span', 'url', shortUrl(choice.item.cleanUrl)));
    if (choice.item.signed) {
      row.append(h(doc, 'span', 'signed', strings.signed));
      const label = h(doc, 'label', 'row');
      const box = h(doc, 'input');
      box.type = 'checkbox';
      box.checked = choice.useRaw;
      box.addEventListener('change', () => {
        choice.useRaw = box.checked;
      });
      label.append(box, h(doc, 'span', '', strings.keepOriginal));
      row.append(label);
    }
    list.append(row);
  }
  return list;
}
