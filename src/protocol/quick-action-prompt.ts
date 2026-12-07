/**
 * Builds what a quick action sends: the instruction the person wrote, and the page context kept
 * apart from it. Page text is untrusted, so it never becomes part of the instruction; only the
 * action's own `{{param.name}}` values are filled in.
 */
import { shareableUrl } from './ask-selection';
import { clip, QUICK_ACTION_LIMITS as LIMITS } from './quick-action-limits';
import type { ActionParam, CustomAction } from './quick-actions';

/** What the page script collected. Each part is sent only if the action asks for it. */
export interface PageContextInput {
  selection?: string;
  surroundingText?: string;
  input?: { value: string; label?: string; placeholder?: string };
  elementSummary?: string;
  mediaUrls?: readonly string[];
  page?: { title?: string; url?: string };
}

/** The `context` object of the Gateway's `quick/run` request. */
export interface QuickRunContext {
  selection?: string;
  surrounding?: string;
  input?: { value: string; label?: string; placeholder?: string };
  element_summary?: string;
  media_urls?: string[];
  page?: { title?: string; url?: string };
}

export interface RenderedPrompt {
  instruction: string;
  systemHint?: string;
  untrustedContext: QuickRunContext;
}

const PARAM_REFERENCE = /\{\{\s*param\.([A-Za-z0-9_]{1,32})\s*\}\}/g;
/** The text with each run of control characters (line breaks included) turned into one space. */
function withoutControlCharacters(value: string): string {
  let out = '';
  let gap = false;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || code === 0x7f) {
      gap = true;
      continue;
    }
    if (gap && out) out += ' ';
    gap = false;
    out += char;
  }
  return out;
}

function isHttpUrl(value: string): boolean {
  if (value.length > LIMITS.url) return false;
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** The value used for each declared parameter: a listed option or cleaned free text, else the default. */
export function resolveParamValues(params: readonly ActionParam[], supplied: Readonly<Record<string, string>> = {}): Record<string, string> {
  const values: Record<string, string> = {};
  for (const param of params) {
    const given = Object.hasOwn(supplied, param.key) ? supplied[param.key] : undefined;
    if (param.options) values[param.key] = typeof given === 'string' && param.options.includes(given) ? given : param.default;
    else values[param.key] = typeof given === 'string' && given.trim() ? clip(withoutControlCharacters(given).trim(), LIMITS.paramValue) : param.default;
  }
  return values;
}

/** Fills `{{param.name}}` in one pass, so a value that itself looks like a placeholder stays as text. */
function interpolate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(PARAM_REFERENCE, (_match, key: string) => (Object.hasOwn(values, key) ? values[key]! : ''));
}

function pageContext(action: CustomAction, page: PageContextInput): QuickRunContext {
  const wants = action.context;
  const context: QuickRunContext = {};
  if (wants.selection && page.selection) context.selection = clip(page.selection, LIMITS.selection);
  if (wants.surroundingText && page.surroundingText) context.surrounding = clip(page.surroundingText, LIMITS.surrounding);
  if (wants.inputField && page.input) {
    context.input = { value: clip(page.input.value, LIMITS.inputValue) };
    if (page.input.label) context.input.label = clip(page.input.label, LIMITS.inputLabel);
    if (page.input.placeholder) context.input.placeholder = clip(page.input.placeholder, LIMITS.inputLabel);
  }
  if (wants.elementSummary && page.elementSummary) context.element_summary = clip(page.elementSummary, LIMITS.elementSummary);
  if (wants.mediaUrls && page.mediaUrls) {
    const urls = [...new Set(page.mediaUrls.filter(isHttpUrl))].slice(0, LIMITS.mediaUrls);
    if (urls.length > 0) context.media_urls = urls;
  }
  if (wants.pageMeta && page.page) {
    const meta: NonNullable<QuickRunContext['page']> = {};
    if (page.page.title) meta.title = clip(page.page.title.replace(/\s+/g, ' ').trim(), LIMITS.pageTitle);
    // The address goes without its fragment and without query values that could carry a credential.
    if (page.page.url && isHttpUrl(page.page.url)) meta.url = shareableUrl(page.page.url);
    if (meta.title || meta.url) context.page = meta;
  }
  return context;
}

/**
 * The instruction and the separated page context for one run. Decision actions have no instruction:
 * their questions are compiled from the policy instead.
 */
export function renderActionPrompt(action: CustomAction, params: Readonly<Record<string, string>> = {}, page: PageContextInput = {}): RenderedPrompt {
  const { execution } = action;
  const untrustedContext = pageContext(action, page);
  if (execution.kind === 'quick_generate') {
    const instruction = clip(interpolate(execution.promptTemplate, resolveParamValues(execution.params, params)), LIMITS.instruction);
    return { instruction, ...(execution.systemHint ? { systemHint: execution.systemHint } : {}), untrustedContext };
  }
  if (execution.kind === 'memorize' || execution.kind === 'agent') return { instruction: interpolate(execution.promptTemplate ?? '', {}), untrustedContext };
  return { instruction: '', untrustedContext };
}
