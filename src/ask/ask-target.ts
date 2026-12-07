/**
 * What an Ask Dewee action is about (selected text, the text field in focus, or an element the
 * person pointed at) and what of it may leave the page. Everything is collected through the
 * sensitive-field guard, cut to the request limits, and only the parts the action asks for.
 */
import { isSensitiveToRead } from '@/browser/sensitive-dom';
import { clip, QUICK_ACTION_LIMITS as LIMITS } from '@/protocol/quick-action-limits';
import type { RankContext } from '@/protocol/quick-action-ranker';
import type { QuickPortContext } from '@/protocol/quick-port';
import { fill, type AskStrings } from './ask-strings';
import type { Rect } from './ask-ui';
import { extractElementSummary, type ElementSummary } from './element-summary';
import type { EditableTarget } from './input-writer';
import { extractMedia, type MediaItem } from './media-extractor';

export type AskTarget =
  | { kind: 'selection'; text: string; range: Range }
  | { kind: 'editable'; editable: EditableTarget; selected: string }
  | { kind: 'element'; element: Element; raw: Element };

const BLOCKS = 'p, li, blockquote, td, th, dd, dt, figcaption, article, section, div';

/** The text selected inside a captured field, when there is any. */
export function selectedInField(target: EditableTarget): string {
  if (target.rangeClone) return target.rangeClone.toString();
  const { selectionStart: start, selectionEnd: end } = target;
  return start !== undefined && end !== undefined && end > start ? target.initialValue.slice(start, end) : '';
}

/** Null for an element the guard holds back: it gets no menu and sends nothing. */
export function summaryOf(target: Extract<AskTarget, { kind: 'element' }>, maxChars?: number): ElementSummary | null {
  const summary = extractElementSummary(target.element, maxChars, target.raw);
  return summary && !summary.sensitive ? summary : null;
}

export function targetMedia(target: AskTarget): MediaItem[] {
  if (target.kind === 'selection') return extractMedia(target.range);
  return target.kind === 'element' ? (summaryOf(target)?.media ?? []) : [];
}

export function targetRect(target: AskTarget): Rect | null {
  if (target.kind === 'selection') return target.range.getBoundingClientRect();
  const el = target.kind === 'element' ? target.element : target.editable.elementRef.deref();
  return el?.isConnected ? el.getBoundingClientRect() : null;
}

export function rankContextOf(target: AskTarget, media: number): RankContext {
  return {
    selection: target.kind === 'selection' || (target.kind === 'editable' && target.selected !== ''),
    editable: target.kind === 'editable',
    element: target.kind === 'element',
    media: media > 0,
  };
}

/** What the menu is about, in words that hold no page text: "article · 420 characters". */
export function targetLabel(target: AskTarget, strings: AskStrings): string {
  if (target.kind === 'selection') return `${strings.selection} · ${fill(strings.chars, { n: target.text.length })}`;
  if (target.kind === 'editable') return `${strings.field} · ${fill(strings.chars, { n: target.editable.initialValue.length })}`;
  const summary = summaryOf(target);
  return `${summary?.role || summary?.tag || target.element.tagName.toLowerCase()} · ${fill(strings.chars, { n: summary?.textPreview.length ?? 0 })}`;
}

/** The text to quote in the side panel for this target. */
export function targetText(target: AskTarget): string {
  if (target.kind === 'selection') return target.text;
  if (target.kind === 'editable') return target.selected || target.editable.initialValue;
  return summaryOf(target)?.textPreview ?? '';
}

function describe(summary: ElementSummary): string {
  const head = `${summary.tag}${summary.role ? ` (${summary.role})` : ''}${summary.accessibleName ? `: ${summary.accessibleName}` : ''}`;
  return summary.textPreview ? `${head}\n${summary.textPreview}` : head;
}

/** The readable text of the block around a selection, through the same guard as an element summary. */
function surrounding(range: Range): string | undefined {
  const node = range.commonAncestorContainer;
  const start = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const block = start?.closest(BLOCKS);
  if (!block || isSensitiveToRead(block)) return undefined;
  return extractElementSummary(block, LIMITS.surrounding)?.textPreview || undefined;
}

/**
 * The page context for one run. `wants` lists the kinds the action may use (`null`: a typed
 * prompt, which may use whatever the target offers); nothing else is collected.
 */
export function collectContext(target: AskTarget, wants: readonly string[] | null, mediaUrls: readonly string[]): QuickPortContext {
  const wanted = (key: string) => wants === null || wants.includes(key);
  const context: QuickPortContext = {};
  if (target.kind === 'selection') {
    if (wanted('selection')) context.selection = clip(target.text, LIMITS.selection);
    if (wanted('surroundingText')) {
      const around = surrounding(target.range);
      if (around) context.surroundingText = clip(around, LIMITS.surrounding);
    }
  } else if (target.kind === 'editable') {
    const el = target.editable.elementRef.deref();
    // Checked again at the moment of sending: a field can turn sensitive after it was captured.
    if (el?.isConnected && !isSensitiveToRead(el)) {
      if (wanted('selection') && target.selected) context.selection = clip(target.selected, LIMITS.selection);
      if (wanted('inputField')) {
        const name = extractElementSummary(el, 0)?.accessibleName;
        const placeholder = el.getAttribute('placeholder');
        context.input = { value: clip(target.editable.initialValue, LIMITS.inputValue), ...(name ? { label: clip(name, LIMITS.inputLabel) } : {}), ...(placeholder ? { placeholder: clip(placeholder, LIMITS.inputLabel) } : {}) };
      }
    }
  } else if (wanted('elementSummary')) {
    const summary = summaryOf(target, LIMITS.elementSummary - 400);
    if (summary) context.elementSummary = clip(describe(summary), LIMITS.elementSummary);
  }
  if (wanted('mediaUrls') && mediaUrls.length > 0) context.mediaUrls = [...mediaUrls];
  return context;
}
