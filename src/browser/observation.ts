/**
 * Structured observation: the typed counterpart of the interactive outline. Both page adapters
 * collect the same outline items a snapshot is written from (page-walk.ts, adapters/cdp/cdp-items.ts)
 * and turn their controls into elements here, so an element's ref, generation and engine are the
 * ones a snapshot of that document hands out, and every text in it went through the same
 * redaction. The state of a control is read from the state the outline prints for it
 * (` value="x" checked disabled`), never from the page again.
 *
 * Keep this module free of the schema library and of DOM access: the bundled page script imports it.
 */
import { OBSERVE_GROUP_MAX, OBSERVE_MAX_ELEMENTS, OBSERVE_MAX_FRAME_DEPTH, OBSERVE_MAX_FRAMES, OBSERVE_NAME_MAX, OBSERVE_VALUE_MAX } from './limits';
import type { OutlineItem } from './outline/items';

/** What a decision engine may be told about an element besides its role and name. */
export type ElementHint = 'password' | 'high_risk';

export interface ObservedElement {
  /** The same ephemeral ref the outline prints (`e12`), valid for the observation's generation only. */
  ref: string;
  role: string;
  /** Accessible name as the outline prints it, clipped; never the text of a sensitive editable. */
  name: string;
  /** Only rendered controls are outline items: hidden ones are skipped. */
  visible: true;
  enabled: boolean;
  /** Accepts typed text. */
  editable: boolean;
  /** A password, PIN, payment or one-time-code field: its value is never read. */
  sensitive: boolean;
  /** The current value of a value-carrying control; absent for a sensitive one. */
  value?: string;
  checked?: boolean;
  /** The nearest heading before the element, in the same document. */
  group?: string;
  /** 1-based index of the granted same-origin frame holding the element; absent in the top document. */
  frame?: number;
  hints?: ElementHint[];
}

export interface ObservedElements {
  elements: ObservedElement[];
  /** The page holds more controls, or more frames, than the observation lists. */
  truncated: boolean;
  /** Granted frames whose controls are listed. */
  frames: number;
}

/** What only the adapter can tell about a control, from the element or node behind it. */
export interface ControlFacts {
  editable: boolean;
  /** A click on it asks the person first (risk.ts). */
  highRisk: boolean;
}

/** A control's state, as the outline printed it. */
interface PrintedState {
  redacted: boolean;
  password: boolean;
  disabled: boolean;
  value?: string;
  checked?: boolean;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const QUOTED = '"(?:[^"\\\\]|\\\\.)*"';
/** One word of a printed state: a flag, or a name with a quoted (JSON) or plain value. */
const TOKEN = new RegExp(`^ (?:(value)=(\\[redacted\\]|${QUOTED})|(type|href|hint|level)=(${QUOTED}|[^ "]+)|([a-z]+))`);

/**
 * Reads back what `stateOf` in page-walk.ts, and its debugger counterpart, printed. Anything this
 * does not recognise counts as redacted, so an unexpected state never turns into a value.
 */
export function readState(state: string): PrintedState {
  const read: PrintedState = { redacted: false, password: false, disabled: false };
  let rest = state;
  while (rest.length > 0) {
    const match = TOKEN.exec(rest);
    if (!match) return { redacted: true, password: read.password, disabled: read.disabled };
    rest = rest.slice(match[0].length);
    const [, valueName, value, name, named, flag] = match;
    if (valueName) {
      if (value === '[redacted]') read.redacted = true;
      else read.value = JSON.parse(value as string) as string;
    } else if (name === 'type') {
      read.password = read.password || named === 'password';
    } else if (flag === 'checked' || flag === 'unchecked') {
      read.checked = flag === 'checked';
    } else if (flag === 'disabled') {
      read.disabled = true;
    }
  }
  return read;
}

/**
 * The controls of one walk as observed elements, in page order, at most `maxElements`. Controls in
 * a frame past the frame limits are left out and the observation says it was cut.
 */
export function observeItems(items: readonly OutlineItem[], facts: (item: OutlineItem) => ControlFacts, maxElements: number): ObservedElements {
  const max = Math.max(1, Math.min(OBSERVE_MAX_ELEMENTS, Math.floor(maxElements)));
  const elements: ObservedElement[] = [];
  let truncated = false;
  let frames = 0;
  /** The frames around the current item, innermost last: their number (0 when left out) and depth. */
  const stack: Array<{ index: number; depth: number }> = [];
  /** The nearest heading, per open frame (the top document first). */
  const groups: string[] = [''];
  for (const item of items) {
    while (stack.length > 0 && item.depth <= (stack[stack.length - 1] as { depth: number }).depth) {
      stack.pop();
      groups.pop();
    }
    const inside = stack[stack.length - 1];
    const skipped = inside !== undefined && inside.index === 0;
    if (item.kind === 'frame') {
      const fits = !skipped && frames < OBSERVE_MAX_FRAMES && stack.length < OBSERVE_MAX_FRAME_DEPTH;
      if (fits) frames += 1;
      else truncated = true;
      stack.push({ index: fits ? frames : 0, depth: item.depth });
      groups.push('');
      continue;
    }
    if (skipped) continue;
    if (item.kind === 'heading') {
      groups[groups.length - 1] = clip(item.name, OBSERVE_GROUP_MAX);
      continue;
    }
    if (item.kind !== 'control' || item.ref === undefined) continue;
    if (elements.length >= max) {
      truncated = true;
      continue;
    }
    const printed = readState(item.state);
    // Before anything else: a field the outline redacts, or the adapter calls sensitive, holds nothing here.
    const sensitive = item.sensitive === true || printed.redacted;
    const { editable, highRisk } = facts(item);
    const hints: ElementHint[] = [];
    if (printed.password) hints.push('password');
    if (highRisk) hints.push('high_risk');
    const group = groups[groups.length - 1];
    elements.push({
      ref: item.ref,
      role: item.role,
      name: clip(item.name, OBSERVE_NAME_MAX),
      visible: true,
      enabled: !printed.disabled,
      editable,
      sensitive,
      ...(!sensitive && printed.value !== undefined ? { value: clip(printed.value, OBSERVE_VALUE_MAX) } : {}),
      ...(!sensitive && printed.checked !== undefined ? { checked: printed.checked } : {}),
      ...(group ? { group } : {}),
      ...(inside ? { frame: inside.index } : {}),
      ...(hints.length > 0 ? { hints } : {}),
    });
  }
  return { elements, truncated, frames };
}
