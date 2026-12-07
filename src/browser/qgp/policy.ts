/**
 * The person's QGP preferences and how they resolve. Pure, so the session, the side panel and the
 * tests explain a setting the same way.
 *
 * Three separate axes (never one switch):
 * - activation: are action checks on at all (`off` | `on`);
 * - enforcement: `observe` only reports; `enforce` also makes an agent look at the page again
 *   before it may use a ref after a check that did not pass;
 * - strategy: `dom` reads the page only; `dom_then_visual` also lets the Gateway ask for one
 *   screenshot when the page alone could not settle a check. That is the person's consent to it;
 *   it is never implied by anything else.
 *
 * Levels, widest first: the built-in default (everything off), this connection (the profile), this
 * workspace, and the workflow (one command). A level either states a value or inherits; an
 * explicit `off` is a value and stays off through every update. The workflow can only ask for
 * less than the levels above allow: a command, a page or a project never turns checks on, raises
 * `observe` to `enforce`, or gives consent to a screenshot.
 *
 * None of this touches a local guard. Off, observe and enforce all run the same grant, origin,
 * approval, redaction and Pause/Stop checks.
 */
import { z } from 'zod';
import type { QgpEnforcement, QgpStrategy } from './contract';

export const QGP_MODES = ['inherit', 'off', 'observe', 'enforce'] as const;
export type QgpMode = (typeof QGP_MODES)[number];
export const QGP_VISUAL_PREFS = ['inherit', 'off', 'on'] as const;
export type QgpVisualPref = (typeof QGP_VISUAL_PREFS)[number];

/** One level's stored choice. A missing field, or a value that no longer parses, inherits. */
export const qgpPrefSchema = z.object({
  mode: z.enum(QGP_MODES).catch('inherit').default('inherit'),
  visual: z.enum(QGP_VISUAL_PREFS).catch('inherit').default('inherit'),
});
export type QgpPref = z.infer<typeof qgpPrefSchema>;

export type QgpSource = 'default' | 'connection' | 'workspace' | 'workflow';

export const QGP_POLICY_NOTES = [
  /** Nothing turned checks on: they stay off. */
  'default_off',
  'explicit_off',
  /** The workflow asked for `enforce` and the person allows `observe`: it stays `observe`. */
  'workflow_cannot_raise_enforcement',
  /** The workflow asked for visual evidence the person did not allow. */
  'workflow_cannot_grant_visual',
  /** Screenshots need the Advanced build with the debugger turned on, whatever the preference says. */
  'visual_needs_advanced',
] as const;
export type QgpPolicyNote = (typeof QGP_POLICY_NOTES)[number];

export interface QgpPolicy {
  activation: 'off' | 'on';
  enforcement: QgpEnforcement;
  strategy: QgpStrategy;
  /** Which level decided each axis. */
  sources: { activation: QgpSource; enforcement: QgpSource; strategy: QgpSource };
  notes: QgpPolicyNote[];
}

export const QGP_OFF: QgpPolicy = {
  activation: 'off',
  enforcement: 'observe',
  strategy: 'dom',
  sources: { activation: 'default', enforcement: 'default', strategy: 'default' },
  notes: ['default_off'],
};

export interface QgpLevels {
  connection?: Partial<QgpPref>;
  workspace?: Partial<QgpPref>;
}

/** What the person's settings say, before any command is looked at. */
export function resolveQgpPolicy(levels: QgpLevels, advanced = false): QgpPolicy {
  let mode: Exclude<QgpMode, 'inherit'> = 'off';
  let modeSource: QgpSource = 'default';
  let visual: Exclude<QgpVisualPref, 'inherit'> = 'off';
  let visualSource: QgpSource = 'default';
  for (const [source, level] of [
    ['connection', levels.connection],
    ['workspace', levels.workspace],
  ] as const) {
    if (level?.mode !== undefined && level.mode !== 'inherit') [mode, modeSource] = [level.mode, source];
    if (level?.visual !== undefined && level.visual !== 'inherit') [visual, visualSource] = [level.visual, source];
  }
  const notes: QgpPolicyNote[] = [];
  if (mode === 'off') notes.push(modeSource === 'default' ? 'default_off' : 'explicit_off');
  if (mode !== 'off' && visual === 'on' && !advanced) notes.push('visual_needs_advanced');
  return {
    activation: mode === 'off' ? 'off' : 'on',
    enforcement: mode === 'enforce' ? 'enforce' : 'observe',
    strategy: mode !== 'off' && visual === 'on' ? 'dom_then_visual' : 'dom',
    sources: { activation: modeSource, enforcement: modeSource, strategy: visualSource },
    notes,
  };
}

/** What one command gets: the person's policy, narrowed by what its workflow asked for. */
export function narrowForCommand(policy: QgpPolicy, asked: { enforcement?: QgpEnforcement; visual?: 'never' | 'if_inconclusive' }): QgpPolicy {
  const next: QgpPolicy = { ...policy, sources: { ...policy.sources }, notes: [...policy.notes] };
  if (asked.enforcement === 'observe' && policy.enforcement === 'enforce') {
    next.enforcement = 'observe';
    next.sources.enforcement = 'workflow';
  } else if (asked.enforcement === 'enforce' && policy.enforcement === 'observe') {
    next.notes.push('workflow_cannot_raise_enforcement');
  }
  if (asked.visual !== 'if_inconclusive' && policy.strategy === 'dom_then_visual') {
    next.strategy = 'dom';
    next.sources.strategy = 'workflow';
  } else if (asked.visual === 'if_inconclusive' && policy.strategy === 'dom') {
    next.notes.push('workflow_cannot_grant_visual');
  }
  return next;
}
