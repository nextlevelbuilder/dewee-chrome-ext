/**
 * Client preferences and connection profiles, kept in `storage.local`. Nothing here is secret:
 * credentials live in `src/auth/credential-store.ts`. Remembered selections are namespaced by
 * profile, then workspace, then agent, so switching never mixes histories.
 */
import { browser } from 'wxt/browser';
import { z } from 'zod';
import { HIGHLIGHT_MS_DEFAULT, HIGHLIGHT_MS_MAX, HIGHLIGHT_MS_MIN, INDICATOR_MODES } from '@/browser/indicator/overlay-view';
import { ASK_BUTTON_POSITIONS } from '@/protocol/ask-selection';
import { QUICK_ACTION_LIMITS } from '@/protocol/quick-action-limits';
import { customActionSchema, type CustomAction } from '@/protocol/quick-actions';
import { qgpPrefSchema, type QgpPref } from '@/browser/qgp/policy';

export const SETTINGS_KEY = 'settings';

const profileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(60),
  kind: z.enum(['cloud', 'gateway']),
  origin: z.string().url(),
  /** Persist the credential across browser restarts (opt-in, disclosed in the UI). */
  remember: z.boolean().default(false),
});
export type Profile = z.infer<typeof profileSchema>;

/** A level's action-check (QGP) choice. One that no longer parses inherits, and never takes the selection down with it. */
const storedQgpPref = qgpPrefSchema.optional().catch(undefined);

const workspaceSelection = z.object({
  agentKey: z.string().optional(),
  /** Action checks for this workspace; absent inherits the connection's. */
  qgp: storedQgpPref,
  /** Last open session per agent key. */
  sessions: z.record(z.string(), z.string()).default({}),
});
export type WorkspaceSelection = z.infer<typeof workspaceSelection>;

const profileSelection = z.object({
  workspaceId: z.string().optional(),
  /** Action checks for this connection; absent is the default (off). */
  qgp: storedQgpPref,
  workspaces: z.record(z.string(), workspaceSelection).default({}),
});

export const themes = ['system', 'light', 'dark'] as const;
export const localePrefs = ['auto', 'en', 'vi'] as const;
export type ThemePref = (typeof themes)[number];
export type LocalePref = (typeof localePrefs)[number];

/**
 * The quick actions the person changed or added (see `quick-action-registry.ts`). Each entry is
 * checked on its own: one that no longer parses is dropped, and never takes the profiles or the
 * other actions down with it.
 */
const storedQuickActions = z
  .unknown()
  .transform((value): CustomAction[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const seen = new Set<string>();
    const actions: CustomAction[] = [];
    for (const entry of value) {
      const parsed = customActionSchema.safeParse(entry);
      if (!parsed.success || seen.has(parsed.data.id) || actions.length >= QUICK_ACTION_LIMITS.actions) continue;
      seen.add(parsed.data.id);
      actions.push(parsed.data);
    }
    return actions;
  })
  .optional();

const settingsSchema = z.object({
  version: z.literal(1).default(1),
  profiles: z.array(profileSchema).default([]),
  activeProfileId: z.string().optional(),
  selections: z.record(z.string(), profileSelection).default({}),
  prefs: z
    .object({
      theme: z.enum(themes).default('system'),
      locale: z.enum(localePrefs).default('auto'),
      /** Show the agent's reasoning text under each reply. */
      showReasoning: z.boolean().default(false),
      /** Show each tool call's input, output and error. */
      showToolDetails: z.boolean().default(false),
      /** Show an "Ask Dewee" button on selected page text (needs site access, requested when turned on). */
      askOnSelection: z.boolean().default(false),
      /** Let granted Dewee agents drive tabs in this browser (self-hosted Gateway or Dewee Cloud). Off: no relay socket is opened. */
      connectedBrowser: z.boolean().default(false),
      /**
       * Offer the proposed relay extensions at attach: structured observations and policy-checked
       * micro-batches. Off: attach is exactly what it was without them, and neither ever runs.
       */
      adaptiveBrowser: z.boolean().catch(false).default(false),
      /** Where the "Ask Dewee" button sits around the selection; a fixed side avoids other extensions' popups. */
      askButtonPosition: z.enum(ASK_BUTTON_POSITIONS).catch('auto').default('auto'),
      /** Offer "Ask Dewee" inside text fields too, never in sensitive ones. */
      askInEditable: z.boolean().default(false),
      /** Attach the page in the tab in front to messages the person sends (needs a server that accepts it). Off: no tab is read. */
      pageContext: z.boolean().default(false),
      /** Origins whose pages may always be attached while `pageContext` is on; any other page is asked about. */
      pageContextSites: z.array(z.string().max(300)).max(200).catch([]).default([]),
      /** Offer "Record a workflow" in the side panel (needs a server that serves recipes). Off: no page is listened to. */
      workflowRecorder: z.boolean().catch(false).default(false),
      /**
       * The indicator inside a tab an agent controls. `minimal`: the frame, the state and the kind of
       * action, with no added delay. `watch`: also names the target, holds its highlight for
       * `browserHighlightMs` before the agent acts, and shows the agent pointer.
       */
      browserIndicator: z.enum(INDICATOR_MODES).catch('minimal').default('minimal'),
      /** Watch mode: show the illustrative agent pointer moving to the target. */
      browserAgentCursor: z.boolean().catch(true).default(true),
      /** Watch mode: how long the target stays highlighted before a click or typing, in milliseconds. */
      browserHighlightMs: z.number().int().min(HIGHLIGHT_MS_MIN).max(HIGHLIGHT_MS_MAX).catch(HIGHLIGHT_MS_DEFAULT).default(HIGHLIGHT_MS_DEFAULT),
    })
    .default({
      theme: 'system',
      locale: 'auto',
      showReasoning: false,
      showToolDetails: false,
      askOnSelection: false,
      connectedBrowser: false,
      adaptiveBrowser: false,
      askButtonPosition: 'auto',
      askInEditable: false,
      pageContext: false,
      pageContextSites: [],
      workflowRecorder: false,
      browserIndicator: 'minimal',
      browserAgentCursor: true,
      browserHighlightMs: HIGHLIGHT_MS_DEFAULT,
    }),
  quickActions: storedQuickActions,
});
export type Settings = z.infer<typeof settingsSchema>;

export function defaultSettings(): Settings {
  return settingsSchema.parse({});
}

export async function loadSettings(): Promise<Settings> {
  const stored: unknown = (await browser.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY];
  const parsed = settingsSchema.safeParse(stored ?? {});
  return parsed.success ? parsed.data : defaultSettings();
}

export async function saveSettings(settings: Settings): Promise<void> {
  const parsed = settingsSchema.parse(settings);
  await browser.storage.local.set({ [SETTINGS_KEY]: parsed });
}

let writes: Promise<unknown> = Promise.resolve();

/**
 * Read-modify-write helper; returns the saved value. Writes from one page run one after another so
 * two quick changes (a session key and a theme) cannot overwrite each other.
 */
export function updateSettings(change: (current: Settings) => Settings): Promise<Settings> {
  const run = writes.then(async () => {
    const next = change(await loadSettings());
    await saveSettings(next);
    return next;
  });
  writes = run.catch(() => undefined);
  return run;
}

export function activeProfile(settings: Settings): Profile | undefined {
  return settings.profiles.find((p) => p.id === settings.activeProfileId) ?? settings.profiles[0];
}

export function workspaceSelectionOf(settings: Settings, profileId: string, workspaceId: string): WorkspaceSelection {
  return settings.selections[profileId]?.workspaces[workspaceId] ?? { sessions: {} };
}

export function withWorkspaceSelection(
  settings: Settings,
  profileId: string,
  workspaceId: string,
  patch: (current: WorkspaceSelection) => WorkspaceSelection,
): Settings {
  const profileSel = settings.selections[profileId] ?? { workspaces: {} };
  const current = profileSel.workspaces[workspaceId] ?? { sessions: {} };
  return {
    ...settings,
    selections: {
      ...settings.selections,
      [profileId]: { ...profileSel, workspaces: { ...profileSel.workspaces, [workspaceId]: patch(current) } },
    },
  };
}

export function withSelectedWorkspace(settings: Settings, profileId: string, workspaceId: string | undefined): Settings {
  const profileSel = settings.selections[profileId] ?? { workspaces: {} };
  return { ...settings, selections: { ...settings.selections, [profileId]: { ...profileSel, workspaceId } } };
}

/** Changes the action-check choice of a connection (no workspace) or of one of its workspaces. */
export function withQgpPref(settings: Settings, profileId: string, workspaceId: string | undefined, patch: Partial<QgpPref>): Settings {
  const profileSel = settings.selections[profileId] ?? { workspaces: {} };
  const merge = (current: QgpPref | undefined): QgpPref => ({ mode: 'inherit', visual: 'inherit', ...current, ...patch });
  if (workspaceId === undefined) return { ...settings, selections: { ...settings.selections, [profileId]: { ...profileSel, qgp: merge(profileSel.qgp) } } };
  return withWorkspaceSelection(settings, profileId, workspaceId, (current) => ({ ...current, qgp: merge(current.qgp) }));
}

/** Removes a profile and every remembered selection under it. */
export function withoutProfile(settings: Settings, profileId: string): Settings {
  const { [profileId]: _removed, ...selections } = settings.selections;
  const profiles = settings.profiles.filter((p) => p.id !== profileId);
  return {
    ...settings,
    profiles,
    selections,
    activeProfileId: settings.activeProfileId === profileId ? profiles[0]?.id : settings.activeProfileId,
  };
}

export function newProfileId(): string {
  return `p_${crypto.randomUUID()}`;
}
