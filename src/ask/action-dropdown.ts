/**
 * The Ask Dewee action menu: the quick actions that fit what the person pointed at, a filter, the
 * values an action asks for, a one-off prompt, and tools to pick another element or review the
 * media it holds. Opening it sends nothing anywhere; an action runs only on a press or Enter.
 */
import type { PageQuickAction } from '@/protocol/ask-actions';
import { ACTION_ICON_PATHS } from '@/protocol/quick-action-icons';
import type { AskStrings } from './ask-strings';
import { ICONS, button, h, icon, mountUi, onPress, placeBox, trusted, type ByPerson } from './ask-ui';
import { mediaPanel, type MediaChoice } from './media-chips';

const STYLE = `
.menu { width: 300px; max-height: min(460px, calc(100vh - 16px)); display: flex; flex-direction: column; overflow: hidden; }
.head, .foot, .prompt, .target { padding: 8px; border-bottom: 1px solid var(--line); }
.foot { border-bottom: 0; border-top: 1px solid var(--line); flex-wrap: wrap; }
.prompt { border-bottom: 0; border-top: 1px solid var(--line); }
input[type="text"], input[type="search"], select { box-sizing: border-box; border: 1px solid var(--line); border-radius: 6px; background: transparent; padding: 5px 7px; min-width: 0; }
.head input, .prompt input { flex: 1; width: 100%; }
select option { color: #1b1840; background: #ffffff; }
.target { font-size: 12px; justify-content: space-between; }
.target .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.list { overflow-y: auto; padding: 4px; margin: 0; list-style: none; flex: 1; }
.list li { display: flex; align-items: center; gap: 4px; border-radius: 6px; }
.list li.active { background: var(--soft); }
.item { flex: 1; min-width: 0; border: 0; text-align: left; display: flex; align-items: center; gap: 8px; padding: 6px 7px; }
.item .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.item kbd { font: inherit; font-size: 11px; color: var(--muted); }
.params { display: flex; gap: 4px; padding-right: 4px; }
.params select, .params input { max-width: 110px; font-size: 12px; padding: 3px 5px; }
.empty { padding: 10px; }
.foot button { font-size: 12px; }
.media { list-style: none; margin: 0; padding: 6px 8px; max-height: 120px; overflow-y: auto; border-top: 1px solid var(--line); font-size: 12px; }
.media li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 2px 0; }
.media .kind { color: var(--muted); }
.media .url { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 190px; }
.media .signed { color: var(--warning); }
`;

export interface DropdownTarget {
  /** What the menu is about, in words: "article · 420 characters". Never text from the page. */
  label: string;
  canExpand: boolean;
  canShrink: boolean;
}

export interface DropdownOptions {
  at: { top: number; left: number };
  /** Already filtered and ranked for the target. */
  actions: readonly PageQuickAction[];
  strings: AskStrings;
  target?: DropdownTarget;
  media: MediaChoice[];
  byPerson?: ByPerson;
  onRun(action: PageQuickAction, params: Record<string, string>): void;
  onPrompt(text: string): void;
  /** Widen or narrow the target; answers with the new target and its media. */
  onStep?(direction: 'parent' | 'child'): { target: DropdownTarget; media: MediaChoice[] } | null;
  onInspect(): void;
  onSidePanel(): void;
  onCustomize(): void;
  /** Closed without a choice. */
  onDismiss?(): void;
}

export interface ActionDropdown {
  readonly host: HTMLElement;
  close(): void;
}

export function openActionDropdown(doc: Document, options: DropdownOptions): ActionDropdown {
  const { strings } = options;
  const byPerson = options.byPerson ?? trusted;
  const view = doc.defaultView;
  const { host, box } = mountUi(doc, 'dewee-ask-menu', STYLE, 'ui card menu');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', strings.ask);
  let target = options.target;
  let media = options.media;
  let visible: PageQuickAction[] = [...options.actions];
  let active = 0;
  let closed = false;
  /** The values typed or picked so far, by action id then parameter key. */
  const values = new Map<string, Record<string, string>>();

  const close = () => {
    if (closed) return;
    closed = true;
    view?.removeEventListener('pointerdown', onOutside, true);
    view?.removeEventListener('mousedown', onOutside, true);
    host.remove();
  };
  const dismiss = () => {
    close();
    options.onDismiss?.();
  };
  function onOutside(event: Event) {
    if (!event.composedPath().includes(host)) dismiss();
  }
  const paramsOf = (action: PageQuickAction): Record<string, string> => {
    const picked = values.get(action.id) ?? {};
    return Object.fromEntries(action.params.map((param) => [param.key, picked[param.key] ?? param.default]));
  };
  const run = (action: PageQuickAction | undefined) => {
    if (!action) return;
    close();
    options.onRun(action, paramsOf(action));
  };

  const head = h(doc, 'div', 'row head');
  const search = h(doc, 'input');
  search.type = 'search';
  search.placeholder = strings.search;
  search.setAttribute('aria-label', strings.search);
  head.append(search);

  const targetRow = h(doc, 'div', 'row target');
  const list = h(doc, 'ul', 'list');
  list.setAttribute('role', 'menu');
  const mediaSlot = h(doc, 'div');
  mediaSlot.hidden = true;

  const renderTarget = () => {
    targetRow.replaceChildren();
    targetRow.hidden = !target;
    if (!target) return;
    const steps = h(doc, 'span', 'row');
    for (const [direction, label, path, enabled] of [['parent', strings.widen, ICONS.up, target.canExpand], ['child', strings.narrow, ICONS.chevron, target.canShrink]] as const) {
      const step = button(doc, label, '', path);
      step.disabled = !enabled;
      onPress(step, byPerson, () => {
        const next = options.onStep?.(direction);
        if (!next) return;
        target = next.target;
        media = next.media;
        renderTarget();
        renderFoot();
      });
      steps.append(step);
    }
    targetRow.append(h(doc, 'span', 'name', target.label), steps);
  };

  const renderList = () => {
    const query = search.value.trim().toLowerCase();
    visible = options.actions.filter((action) => !query || action.name.toLowerCase().includes(query));
    active = Math.min(active, Math.max(0, visible.length - 1));
    list.replaceChildren();
    if (visible.length === 0) return list.append(h(doc, 'li', 'empty muted', strings.noActions));
    visible.forEach((action, index) => {
      const row = h(doc, 'li', index === active ? 'active' : '');
      const item = h(doc, 'button', 'item');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.append(icon(doc, ACTION_ICON_PATHS[action.icon]), h(doc, 'span', 'name', action.name));
      if (index < 9) item.append(h(doc, 'kbd', '', `Alt+${index + 1}`));
      onPress(item, byPerson, () => run(action));
      row.append(item);
      if (action.params.length > 0) {
        const params = h(doc, 'span', 'params');
        for (const param of action.params) {
          const control = param.options ? h(doc, 'select') : h(doc, 'input');
          if (param.options) for (const option of param.options) (control as HTMLSelectElement).append(new Option(option, option));
          else (control as HTMLInputElement).type = 'text';
          control.value = paramsOf(action)[param.key] ?? param.default;
          control.setAttribute('aria-label', param.label);
          control.title = param.label;
          const keep = () => values.set(action.id, { ...values.get(action.id), [param.key]: control.value });
          control.addEventListener('change', keep);
          control.addEventListener('input', keep);
          control.addEventListener('keydown', (event) => {
            if ((event as KeyboardEvent).key !== 'Enter' || !byPerson(event)) return;
            event.preventDefault();
            event.stopPropagation();
            keep();
            run(action);
          });
          params.append(control);
        }
        row.append(params);
      }
      list.append(row);
    });
  };

  const prompt = h(doc, 'div', 'row prompt');
  const promptInput = h(doc, 'input');
  promptInput.type = 'text';
  promptInput.placeholder = strings.prompt;
  promptInput.setAttribute('aria-label', strings.prompt);
  promptInput.maxLength = 4000;
  const promptRun = button(doc, strings.run, 'primary');
  const sendPrompt = () => {
    const text = promptInput.value.trim();
    if (!text) return;
    close();
    options.onPrompt(text);
  };
  onPress(promptRun, byPerson, sendPrompt);
  prompt.append(promptInput, promptRun);

  const foot = h(doc, 'div', 'row foot');
  const tool = (label: string, path: string, act: () => void, keepOpen = false) => {
    const el = button(doc, label, '', path);
    onPress(el, byPerson, () => {
      if (!keepOpen) close();
      act();
    });
    return el;
  };
  function renderFoot() {
    foot.replaceChildren(tool(strings.inspect, ICONS.target, options.onInspect));
    mediaSlot.replaceChildren();
    mediaSlot.hidden = true;
    if (media.length > 0) {
      foot.append(
        tool(`${strings.media} (${media.length})`, ICONS.image, () => {
          mediaSlot.hidden = !mediaSlot.hidden;
          if (!mediaSlot.hidden && mediaSlot.childElementCount === 0) mediaSlot.append(mediaPanel(doc, media, strings));
        }, true),
      );
    }
    foot.append(tool(strings.sidePanel, ACTION_ICON_PATHS.panel, options.onSidePanel), tool(strings.customize, ICONS.gear, options.onCustomize));
  }

  search.addEventListener('input', () => {
    active = 0;
    renderList();
  });
  box.addEventListener('keydown', (event) => {
    if (!byPerson(event)) return;
    const from = event.composedPath()[0];
    if (event.key === 'Escape') {
      event.preventDefault();
      return dismiss();
    }
    if (event.altKey && /^[1-9]$/.test(event.key)) {
      event.preventDefault();
      return run(visible[Number(event.key) - 1]);
    }
    if (from === promptInput) {
      if (event.key === 'Enter') {
        event.preventDefault();
        sendPrompt();
      }
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (visible.length === 0) return;
      active = (active + (event.key === 'ArrowDown' ? 1 : visible.length - 1)) % visible.length;
      renderList();
      list.children[active]?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'Enter' && from === search) {
      event.preventDefault();
      run(visible[active]);
    }
  });

  box.append(head, targetRow, list, mediaSlot, prompt, foot);
  renderTarget();
  renderList();
  renderFoot();
  placeBox(doc, box, options.at);
  // In capture on the window: a page that stops the event cannot keep the menu open.
  view?.addEventListener('pointerdown', onOutside, true);
  view?.addEventListener('mousedown', onOutside, true);
  search.focus({ preventScroll: true });
  return { host, close };
}
