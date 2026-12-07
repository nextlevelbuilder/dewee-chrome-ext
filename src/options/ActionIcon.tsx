/** Draws a quick-action or verdict icon from the bundled path data. */
import { ACTION_ICON_PATHS, VERDICT_ICON_PATHS } from '@/protocol/quick-action-icons';
import type { ActionIconId, VerdictIconId } from '@/protocol/quick-actions';

function PathIcon({ d, size }: { d: string; size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={d} />
    </svg>
  );
}

export function ActionIcon({ icon, size = 16 }: { icon: ActionIconId; size?: number }) {
  return <PathIcon d={ACTION_ICON_PATHS[icon]} size={size} />;
}

export function VerdictIcon({ icon, size = 14 }: { icon: VerdictIconId; size?: number }) {
  return <PathIcon d={VERDICT_ICON_PATHS[icon]} size={size} />;
}
