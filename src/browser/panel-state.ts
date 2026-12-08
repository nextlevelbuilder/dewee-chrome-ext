/**
 * What the service worker shows the side panel about browser control, pushed over a runtime port
 * named `browser-control`. It holds no secret and no page content: connection state, the device,
 * grants, Pause/Stop state, the actions running now (agent, channel, domain, action name), the tabs
 * agents control, the tabs the person shared, a short timeline of finished actions, the debugger choice (Advanced build),
 * the approval cards waiting for the person and the steps only the person can do (hand-offs).
 */
import { z } from 'zod';
import { grantSchema, LOCATOR_NAME_MAX, RECIPE_MAX_STEPS, RECIPE_NAME_MAX, RECIPE_STEP_ACTIONS } from './protocol';
import { QGP_ENFORCEMENTS, QGP_EXECUTIONS, QGP_STRATEGIES, QGP_VERDICTS } from './qgp/contract';
import { QGP_MODES, QGP_POLICY_NOTES, QGP_VISUAL_PREFS } from './qgp/policy';

export const BROWSER_PORT = 'browser-control';

/**
 * Command outcomes that mean "the person has to do this step": the extension refused to type into
 * a password, payment or one-time-code field, or the page needs a sign-in, a CAPTCHA or a
 * verification the agent cannot pass (`human_step_required`, relay contract v2).
 */
export const HANDOFF_REASONS = ['sensitive_field', 'human_step_required'] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

const qgpLevel = z.object({ mode: z.enum(QGP_MODES), visual: z.enum(QGP_VISUAL_PREFS) });
const qgpSource = z.enum(['default', 'connection', 'workspace', 'workflow']);

export const panelStateSchema = z.object({
  /**
   * off: the preference is off or no profile; signed_out: no API key (self-hosted) or not signed in
   * (Cloud); policy: a Cloud profile whose person has not accepted the browser-use policy yet.
   */
  mode: z.enum(['off', 'signed_out', 'policy', 'ready']),
  /** The active profile's kind, null without one. */
  kind: z.enum(['gateway', 'cloud']).nullable(),
  connection: z.enum(['offline', 'connecting', 'connected', 'reconnecting']),
  error: z.string().optional(),
  device: z.object({ device_id: z.string(), name: z.string() }).nullable(),
  grants: z.array(grantSchema),
  control: z.enum(['active', 'paused', 'stopped']),
  /** Why control is paused, when the extension paused it by itself (the person used an agent's tab). */
  pauseReason: z.enum(['takeover']).optional(),
  /** Every command running now, oldest first: agents may work in several tabs at once. */
  activities: z.array(
    z.object({
      id: z.string(),
      agentName: z.string(),
      channel: z.string(),
      domain: z.string(),
      action: z.string(),
      /** The Chrome tab the command runs in, once known. */
      tabId: z.number().int().nullable(),
      /** Sites in the grant the command runs under, and when that grant ends (ISO time). */
      origins: z.array(z.string()),
      expiresAt: z.string().nullable(),
    }),
  ),
  /** Advanced build only: the person's debugger choice for this device session, and the tabs attached right now. */
  advanced: z.object({ available: z.boolean(), enabled: z.boolean(), fallback: z.boolean(), attached: z.number().int().nonnegative() }),
  /** Tabs agents opened and still control. */
  tabs: z.array(z.object({ handle: z.string(), tabId: z.number().int(), agentName: z.string(), domain: z.string(), expiresAt: z.string().nullable() })),
  /** Tabs the person shared with an agent ("Agent is using this tab"), each with its end time. */
  shares: z.array(z.object({ grantId: z.string(), tabId: z.number().int(), agentName: z.string(), domain: z.string(), expiresAt: z.string().nullable() })),
  /** The last commands that ended here, newest first: what, where and how it ended. No page content. */
  timeline: z.array(
    z.object({
      id: z.string(),
      at: z.number(),
      agentName: z.string(),
      action: z.string(),
      domain: z.string(),
      ok: z.boolean(),
      code: z.string().optional(),
      /**
       * Only for a command whose effect was checked (QGP): how the action ended and, apart from
       * that, what the checks found. `ok` never stands for "verified".
       */
      check: z.object({ execution: z.enum(QGP_EXECUTIONS), verdict: z.enum(QGP_VERDICTS) }).optional(),
    }),
  ),
  /** Action checks (QGP): what each level says, what that comes to, and whether this connection negotiated them. */
  qgp: z.object({
    connection: qgpLevel,
    /** Null without a selected workspace. */
    workspace: qgpLevel.nullable(),
    activation: z.enum(['off', 'on']),
    enforcement: z.enum(QGP_ENFORCEMENTS),
    strategy: z.enum(QGP_STRATEGIES),
    sources: z.object({ activation: qgpSource, enforcement: qgpSource, strategy: qgpSource }),
    notes: z.array(z.enum(QGP_POLICY_NOTES)),
    negotiated: z.boolean(),
  }),
  /** Steps an agent could not do and handed to the person, one per tab, until they say they are done. */
  handoffs: z.array(z.object({ id: z.string(), tabId: z.number().int(), agentName: z.string(), domain: z.string(), reason: z.enum(HANDOFF_REASONS) })),
  approvals: z.array(
    z.object({
      id: z.string(),
      agentName: z.string(),
      channel: z.string(),
      action: z.enum(['click', 'type', 'press', 'select', 'webmcp_invoke', 'recipe_run']),
      domain: z.string(),
      target: z.string(),
      submit: z.boolean(),
      preview: z.string().max(200).optional(),
      /** A Recipe Receipt: every step of the recipe that is about to run, as the recipe states it. */
      recipe: z
        .object({
          name: z.string().max(RECIPE_NAME_MAX),
          origin: z.string().max(300),
          steps: z
            .array(
              z.object({
                action: z.enum(RECIPE_STEP_ACTIONS),
                role: z.string().max(40).optional(),
                name: z.string().max(LOCATOR_NAME_MAX).optional(),
                param: z.string().max(40).optional(),
                preview: z.string().max(200).optional(),
                submit: z.literal(true).optional(),
                key: z.string().max(20).optional(),
              }),
            )
            .max(RECIPE_MAX_STEPS),
        })
        .optional(),
    }),
  ),
});
export type PanelState = z.infer<typeof panelStateSchema>;

export const panelMessageSchema = z.object({ type: z.literal('browser.state'), state: panelStateSchema });

export function emptyPanelState(): PanelState {
  return {
    mode: 'off',
    kind: null,
    connection: 'offline',
    device: null,
    grants: [],
    control: 'active',
    activities: [],
    advanced: { available: false, enabled: false, fallback: true, attached: 0 },
    tabs: [],
    shares: [],
    timeline: [],
    qgp: {
      connection: { mode: 'inherit', visual: 'inherit' },
      workspace: null,
      activation: 'off',
      enforcement: 'observe',
      strategy: 'dom',
      sources: { activation: 'default', enforcement: 'default', strategy: 'default' },
      notes: ['default_off'],
      negotiated: false,
    },
    handoffs: [],
    approvals: [],
  };
}
