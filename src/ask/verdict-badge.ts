/**
 * The verdict of a policy action (Slop Detect, for example), pinned to the corner of the post it
 * judged: an icon, a percentage and a label, opening into the per-condition breakdown. Each badge
 * sits in its own closed shadow root above the page and follows its post as the page scrolls; the
 * page's own elements are never changed. A badge whose post left the page removes itself.
 */
import { VERDICT_ICON_PATHS } from '@/protocol/quick-action-icons';
import type { QuickVerdict } from '@/protocol/quick-port';
import { fill, type AskStrings } from './ask-strings';
import { GAP, ICONS, button, h, icon, mountUi, onPress, trusted, viewOf, type ByPerson, type Rect } from './ask-ui';

const STYLE = `
.badge { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
.chip { display: inline-flex; align-items: center; gap: 2px; border-radius: 999px; padding: 2px; background: var(--bg); border: 1px solid var(--line); box-shadow: 0 4px 14px rgb(15 12 40 / 0.22); font-size: 12px; font-weight: 600; }
.chip button { border: 0; border-radius: 999px; padding: 3px 7px; display: inline-flex; align-items: center; gap: 5px; }
.chip .main[disabled] { opacity: 1; }
.success { color: var(--success); } .warning { color: var(--warning); } .danger { color: var(--danger); } .neutral { color: var(--fg); }
.breakdown { width: 300px; max-width: calc(100vw - 16px); max-height: 340px; overflow-y: auto; padding: 10px 12px; font-size: 12px; }
.breakdown h3 { margin: 0 0 6px; font-size: 13px; }
.meter { height: 6px; border-radius: 3px; background: var(--soft); overflow: hidden; margin: 3px 0 8px; }
.meter i { display: block; height: 100%; background: currentColor; }
.breakdown ul { list-style: none; margin: 8px 0; padding: 0; }
.breakdown li { margin-bottom: 6px; }
.breakdown .rule { justify-content: space-between; align-items: flex-start; gap: 8px; }
.breakdown .foot { flex-wrap: wrap; margin-top: 8px; }
`;

export interface BadgeOptions {
  strings: AskStrings;
  byPerson?: ByPerson;
  /** Cancel pressed while the action runs. */
  onCancel(): void;
  onRetry(): void;
  onSidePanel(): void;
  onRemove?(): void;
}

export interface VerdictBadge {
  readonly host: HTMLElement;
  readonly removed: boolean;
  loading(): void;
  verdict(result: QuickVerdict): void;
  fail(message: string): void;
  remove(): void;
}

/** Live badges, so one set of page listeners serves them all. */
const live = new Set<{ place(): void }>();
let stopWatching: (() => void) | null = null;

function watch(doc: Document) {
  if (stopWatching) return;
  const view = doc.defaultView;
  let frame = 0;
  const all = () => {
    frame = 0;
    for (const badge of [...live]) badge.place();
  };
  const queue = () => {
    if (frame) return;
    frame = view?.requestAnimationFrame ? view.requestAnimationFrame(all) : (setTimeout(all, 16) as unknown as number);
  };
  view?.addEventListener('scroll', queue, { capture: true, passive: true });
  view?.addEventListener('resize', queue, { passive: true });
  // A post can leave the page (a feed recycling its rows) without any scroll or resize.
  const sweep = setInterval(all, 1000);
  stopWatching = () => {
    view?.removeEventListener('scroll', queue, { capture: true });
    view?.removeEventListener('resize', queue);
    clearInterval(sweep);
    stopWatching = null;
  };
}

function meter(doc: Document, percent: number): HTMLElement {
  const bar = h(doc, 'div', 'meter');
  const filled = h(doc, 'i');
  filled.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  bar.append(filled);
  return bar;
}

/** Pins a badge to an element, or to a spot on the page when there is no element (a bare selection). */
export function attachBadge(doc: Document, anchor: Element | Rect, options: BadgeOptions): VerdictBadge {
  const { strings } = options;
  const byPerson = options.byPerson ?? trusted;
  const view = doc.defaultView;
  const { host, box } = mountUi(doc, 'dewee-ask-badge', STYLE, 'ui badge');
  const chip = h(doc, 'div', 'chip');
  const main = h(doc, 'button', 'main');
  main.type = 'button';
  const dismiss = button(doc, strings.remove, 'icon', ICONS.close);
  chip.append(main, dismiss);
  const card = h(doc, 'div', 'card breakdown');
  card.hidden = true;
  box.append(chip, card);

  const element = 'getBoundingClientRect' in anchor ? new WeakRef(anchor) : null;
  // A spot on the page keeps its place in the document, so it scrolls with the text it marks.
  const spot = element ? null : { top: (anchor as Rect).top + (view?.scrollY ?? 0), right: (anchor as Rect).right + (view?.scrollX ?? 0) };
  let removed = false;
  let cancel: (() => void) | null = null;
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => entry.place()) : null;

  const remove = () => {
    if (removed) return;
    removed = true;
    live.delete(entry);
    observer?.disconnect();
    host.remove();
    if (live.size === 0) stopWatching?.();
    options.onRemove?.();
  };
  const entry = {
    place() {
      const el = element?.deref();
      if (element && !el?.isConnected) return remove();
      const rect = el ? el.getBoundingClientRect() : { top: spot!.top - (view?.scrollY ?? 0), right: spot!.right - (view?.scrollX ?? 0) };
      const size = box.getBoundingClientRect();
      const { width, height } = viewOf(doc);
      // Follows the post out of view instead of sticking to the edge of the window.
      box.style.visibility = rect.top + GAP > height || rect.top + size.height < 0 ? 'hidden' : 'visible';
      box.style.top = `${Math.round(rect.top + GAP)}px`;
      box.style.left = `${Math.round(Math.min(Math.max(GAP, rect.right - size.width - GAP), Math.max(GAP, width - size.width - GAP)))}px`;
    },
  };
  const setChip = (tone: string, iconPath: string, label: string, expandable: boolean) => {
    main.className = `main ${tone}`;
    main.replaceChildren(icon(doc, iconPath), h(doc, 'span', '', label));
    if (expandable) main.append(icon(doc, ICONS.chevron));
    main.disabled = !expandable;
    main.setAttribute('aria-expanded', String(!card.hidden));
    entry.place();
  };
  const foot = () => {
    const row = h(doc, 'div', 'row foot');
    const panel = button(doc, strings.askDeeper);
    onPress(panel, byPerson, () => options.onSidePanel());
    const again = button(doc, strings.rerun);
    onPress(again, byPerson, () => options.onRetry());
    row.append(panel, again);
    return row;
  };

  onPress(main, byPerson, () => {
    card.hidden = !card.hidden;
    main.setAttribute('aria-expanded', String(!card.hidden));
    entry.place();
  });
  onPress(dismiss, byPerson, () => {
    cancel?.();
    remove();
  });

  const api: VerdictBadge = {
    host,
    get removed() {
      return removed;
    },
    loading() {
      cancel = options.onCancel;
      card.hidden = true;
      dismiss.title = strings.cancel;
      dismiss.setAttribute('aria-label', strings.cancel);
      setChip('neutral', ICONS.hourglass, strings.analyzing, false);
    },
    verdict(result) {
      cancel = null;
      dismiss.title = strings.remove;
      dismiss.setAttribute('aria-label', strings.remove);
      const { verdict, ratioPercent } = result;
      const tone = verdict?.tone ?? 'neutral';
      const label = verdict && ratioPercent !== null ? `${ratioPercent}% ${verdict.label}` : strings.noVerdict;
      card.replaceChildren();
      card.className = 'card breakdown';
      const heading = h(doc, 'h3', tone, ratioPercent === null ? strings.noVerdict : `${ratioPercent}% ${result.metricLabel}`);
      card.append(heading);
      if (ratioPercent !== null) {
        const total = meter(doc, ratioPercent);
        total.classList.add(tone);
        card.append(total);
      }
      card.append(h(doc, 'div', 'muted', `${strings.confidence}: ${Math.round(result.confidence * 100)}% · ${fill(strings.rules, { a: result.answeredRules, b: result.totalRules })}`));
      const rules = h(doc, 'ul');
      // The conditions that matched most strongly come first; one the model did not answer goes last.
      const ordered = [...result.breakdown].sort((x, y) => Number(y.matched) - Number(x.matched) || (y.probabilityPercent ?? -1) - (x.probabilityPercent ?? -1));
      for (const rule of ordered) {
        const item = h(doc, 'li');
        const line = h(doc, 'div', 'row rule');
        line.append(h(doc, 'span', '', rule.text), h(doc, 'b', rule.matched ? tone : 'muted', rule.probabilityPercent === null ? strings.notAnswered : `${rule.probabilityPercent}%`));
        item.append(line);
        if (rule.probabilityPercent !== null) item.append(meter(doc, rule.probabilityPercent));
        rules.append(item);
      }
      card.append(rules, foot());
      setChip(tone, verdict ? VERDICT_ICON_PATHS[verdict.icon] : VERDICT_ICON_PATHS.info, label, true);
    },
    fail(message) {
      cancel = null;
      dismiss.title = strings.remove;
      dismiss.setAttribute('aria-label', strings.remove);
      card.replaceChildren(h(doc, 'div', 'danger', message), foot());
      card.hidden = false;
      setChip('danger', VERDICT_ICON_PATHS.alert, strings.noVerdict, true);
    },
    remove,
  };

  live.add(entry);
  watch(doc);
  const el = element?.deref();
  if (el) observer?.observe(el);
  api.loading();
  return api;
}
