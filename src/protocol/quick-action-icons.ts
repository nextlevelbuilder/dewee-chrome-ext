/**
 * The fixed icon sets for quick actions and verdicts, as path data for a 24×24 stroke icon. An
 * action stores only an icon id, so no markup from an action or an import is ever rendered. Plain
 * data, so both the options page and the page script can draw them.
 */
import type { ActionIconId, VerdictIconId } from './quick-actions';

export const ACTION_ICON_PATHS: Record<ActionIconId, string> = {
  sparkle: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z',
  translate: 'M3 5h10M8 3v2M11 5c-.7 3.6-2.9 6.5-6.5 8.3M6 9c1 2.1 2.8 3.7 5.2 4.6M12.5 21l4.25-9.5L21 21M14 17.6h5.5',
  lightbulb: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1 2v.2h5.2v-.2c0-.8.4-1.5 1-2A6 6 0 0 0 12 3z',
  pen: 'M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z',
  megaphone: 'M3 11v2a1 1 0 0 0 1 1h3l8 4V6L7 10H4a1 1 0 0 0-1 1zM18 9a4 4 0 0 1 0 6M8 14v4a1 1 0 0 0 1 1h1.5',
  bookmark: 'M6 4h12a1 1 0 0 1 1 1v15l-7-4-7 4V5a1 1 0 0 1 1-1z',
  panel: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM15 4v16',
  shield: 'M12 3l8 3v6c0 4.5-3.2 7.9-8 9-4.8-1.1-8-4.5-8-9V6zM9 12l2.2 2.2L15 10.4',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-3.5-3.5',
  check: 'M20 6 9 17l-5-5',
  list: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
  code: 'm8 6-6 6 6 6M16 6l6 6-6 6',
};

export const VERDICT_ICON_PATHS: Record<VerdictIconId, string> = {
  check: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8 12.5l2.7 2.7L16 9.5',
  warning: 'M12 4 2.5 20h19zM12 10v4.5M12 17.5h.01',
  alert: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7.5V13M12 16.5h.01',
  robot: 'M12 3v3M6 6h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2zM9 11.5h.01M15 11.5h.01M9.5 15.5h5M2 12v3M22 12v3',
  person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4.5 20.5a7.5 7.5 0 0 1 15 0',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5.5M12 7.5h.01',
  flag: 'M5 21V4M5 4h11l-1.5 4L16 12H5',
  'thumbs-up': 'M7 10v10H4V10zM7 10l4-7a2 2 0 0 1 2 2v4h5.5a2 2 0 0 1 2 2.4l-1.2 6a2 2 0 0 1-2 1.6H7',
  'thumbs-down': 'M7 14V4H4v10zM7 14l4 7a2 2 0 0 0 2-2v-4h5.5a2 2 0 0 0 2-2.4l-1.2-6a2 2 0 0 0-2-1.6H7',
};
