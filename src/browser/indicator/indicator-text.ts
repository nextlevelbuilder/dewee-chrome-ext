/**
 * The indicator's copy (English, Vietnamese) and the view the service worker sends to the page.
 * The side panel's i18n module is React-bound, so it is not loaded in the worker.
 *
 * The action line says what kind of step runs, and in Watch mode which control it targets. It
 * never holds typed text, a field's value or anything read from a sensitive field.
 */
import type { ThemePref } from '@/shared/settings';
import type { ControlState } from '../policy';
import type { IndicatorMode, OverlayView } from './overlay-view';

type Lang = 'en' | 'vi';

const COPY = {
  en: {
    title: 'Dewee · AI is controlling this tab',
    agent: 'An agent',
    active: 'Active',
    paused: 'Paused',
    takeover: 'You took over',
    pausedHint: 'Resume in the Dewee side panel',
    takeoverHint: 'The AI is paused. Resume in the Dewee side panel',
    pause: 'Pause',
    stop: 'Stop',
    stopped: 'Dewee · Stopped. The AI no longer controls this tab',
    cursor: 'AI',
    open: 'Opening a page',
    read: 'Reading the page',
    click: 'Clicking',
    clickTarget: 'Clicking “{target}”',
    type: 'Typing text',
    typeTarget: 'Typing into “{target}”',
    press: 'Pressing a key',
    scroll: 'Scrolling the page',
    wait: 'Waiting for the page',
    screenshot: 'Taking a screenshot',
    tool: 'Using a tool of this page',
    recipe: 'Running a recipe',
    select: 'Choosing an option',
    selectTarget: 'Choosing in “{target}”',
    hover: 'Pointing at an element',
    history: 'Moving through the tab’s history',
  },
  vi: {
    title: 'Dewee · AI đang điều khiển tab này',
    agent: 'Một agent',
    active: 'Đang hoạt động',
    paused: 'Đã tạm dừng',
    takeover: 'Bạn đã tiếp quản',
    pausedHint: 'Tiếp tục trong side panel Dewee',
    takeoverHint: 'AI đã tạm dừng. Tiếp tục trong side panel Dewee',
    pause: 'Tạm dừng',
    stop: 'Dừng',
    stopped: 'Dewee · Đã dừng. AI không còn điều khiển tab này',
    cursor: 'AI',
    open: 'Đang mở trang',
    read: 'Đang đọc trang',
    click: 'Đang bấm',
    clickTarget: 'Đang bấm “{target}”',
    type: 'Đang nhập văn bản',
    typeTarget: 'Đang nhập vào “{target}”',
    press: 'Đang nhấn phím',
    scroll: 'Đang cuộn trang',
    wait: 'Đang chờ trang',
    screenshot: 'Đang chụp màn hình',
    tool: 'Đang dùng công cụ của trang',
    recipe: 'Đang chạy một công thức',
    select: 'Đang chọn một mục',
    selectTarget: 'Đang chọn trong “{target}”',
    hover: 'Đang trỏ vào một phần tử',
    history: 'Đang chuyển trang trong lịch sử của tab',
  },
} as const satisfies Record<Lang, Record<string, string>>;

type CopyKey = keyof (typeof COPY)['en'];

const ACTION_KEYS: Record<string, CopyKey> = {
  open: 'open',
  navigate: 'open',
  snapshot: 'read',
  tabs: 'read',
  webmcp_discover: 'read',
  resolve_visual: 'read',
  click: 'click',
  type: 'type',
  press: 'press',
  scroll: 'scroll',
  wait: 'wait',
  screenshot: 'screenshot',
  webmcp_invoke: 'tool',
  recipe_run: 'recipe',
  select: 'select',
  hover: 'hover',
  history: 'history',
  extract: 'read',
  observe: 'read',
  // Each step of a batch is shown by its own action while it runs; this is only the batch as a whole.
  batch: 'read',
};

const TARGET_MAX = 40;
/** Roles whose accessible name is the control's own label, not something the person typed. */
const NAMED_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'listbox']);

/**
 * The target's name as the indicator may show it: only for a control that is not sensitive, one
 * line, clipped. Anything else gives no name, and the action line stays generic.
 */
export function actionTarget(described: { role: string; name: string; sensitive: boolean }): string | undefined {
  if (described.sensitive || !NAMED_ROLES.has(described.role)) return undefined;
  const name = described.name.replace(/\s+/g, ' ').trim();
  if (!name) return undefined;
  const chars = Array.from(name);
  return chars.length > TARGET_MAX ? `${chars.slice(0, TARGET_MAX - 1).join('')}…` : name;
}

/** "Clicking “Send”" for a running command; undefined for an action the indicator does not name. */
export function actionText(action: string, target: string | undefined, vi: boolean): string | undefined {
  const key = ACTION_KEYS[action];
  if (!key) return undefined;
  const copy = COPY[vi ? 'vi' : 'en'];
  if (target && (key === 'click' || key === 'type' || key === 'select')) return copy[`${key}Target`].replace('{target}', target);
  return copy[key];
}

export function stoppedText(vi: boolean): string {
  return COPY[vi ? 'vi' : 'en'].stopped;
}

export interface IndicatorPrefs {
  mode: IndicatorMode;
  /** Show the agent pointer in Watch mode. */
  cursor: boolean;
  /** How long a target stays highlighted before the agent acts on it in Watch mode. */
  highlightMs: number;
  theme: ThemePref;
}

export interface ViewInput {
  agentName: string;
  control: Exclude<ControlState, 'stopped'>;
  takeover: boolean;
  /** The command running in the tab now, if any. */
  action?: { name: string; target?: string };
  prefs: IndicatorPrefs;
  vi: boolean;
}

export function buildView(input: ViewInput): OverlayView {
  const copy = COPY[input.vi ? 'vi' : 'en'];
  const paused = input.control === 'paused';
  const state = paused ? (input.takeover ? 'takeover' : 'paused') : 'active';
  const watch = input.prefs.mode === 'watch';
  // A paused agent does nothing: no action is shown, so nobody takes it for still working.
  const action = paused || !input.action ? undefined : actionText(input.action.name, watch ? input.action.target : undefined, input.vi);
  return {
    state,
    mode: input.prefs.mode,
    theme: input.prefs.theme,
    title: copy.title,
    agent: input.agentName.trim() || copy.agent,
    status: copy[state],
    ...(paused ? { hint: input.takeover ? copy.takeoverHint : copy.pausedHint } : {}),
    ...(action ? { action } : {}),
    ...(paused ? {} : { pause: copy.pause }),
    stop: copy.stop,
    cursor: watch && input.prefs.cursor && !paused,
    cursorLabel: copy.cursor,
  };
}
