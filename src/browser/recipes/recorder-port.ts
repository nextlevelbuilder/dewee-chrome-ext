/**
 * What the workflow recorder's page script and the side panel say to each other, over a port the
 * panel opens to one tab (docs/adr/adr-005). Plain types only: this module is bundled into the
 * page script, which carries no schema library. The panel checks every message it receives
 * (src/sidepanel/recipes/recorded-steps.ts).
 *
 * A message never holds what the person entered: a step says which control was used, by its
 * locator, and for a field that it was filled in.
 */
import type { Locator } from './locator';

/** The bundled page script, loaded on demand into the top frame of the tab being recorded. */
export const RECORDER_FILE = 'recorder-runtime.js';
export const RECORDER_PORT = 'dewee-recorder';

/** Panel to page, once, right after connecting: the exact origin the person chose to record on. */
export interface RecorderStart {
  type: 'start';
  origin: string;
}

export type RecorderSkip = 'sensitive' | 'unnamed';

export type RecorderMessage =
  | { type: 'ready' }
  /** The document is not on the origin the person chose; nothing is listened to. */
  | { type: 'refused' }
  | { type: 'step'; step: { action: 'click'; locator: Locator } }
  /** `field` is the control's `name` or `id` attribute, a suggestion for the parameter's name. Never its value. */
  | { type: 'step'; step: { action: 'type'; locator: Locator; field: string; submit: boolean } }
  | { type: 'step'; step: { action: 'select'; locator: Locator; field: string } }
  /** Something the person used was left out; only the reason is said. */
  | { type: 'skipped'; reason: RecorderSkip };
