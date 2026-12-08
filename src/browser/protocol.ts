/**
 * Connected browser relay contract (docs/connected-browser-relay-contract.md) as Zod schemas: v1,
 * plus the v2 snapshot modes and inline snapshots a Gateway may use once `browser.device.attach`
 * negotiated `relay_contract: 2`, and the capture geometry and `resolve_visual` it may use once
 * attach negotiated `visual_contract: 1`.
 * Everything the extension sends is validated against a strict schema first; everything it
 * receives is validated before it is acted on. Objects the Gateway returns (grants, devices) are
 * lenient about extra keys so a newer Gateway does not break an older extension.
 */
import { z } from 'zod';
import { TYPED_VALUE_MAX } from './limits';

export { TYPED_VALUE_MAX };

export const ERROR_CODES = [
  'permission_denied',
  'device_offline',
  'device_paused',
  'device_unresponsive',
  'no_grant',
  'grant_expired',
  'grant_revoked',
  'origin_not_granted',
  /** A shared tab no longer shows its granted origin. */
  'origin_not_allowed',
  'capability_not_granted',
  'unsupported_capability',
  'restricted_page',
  'tab_not_owned',
  'tab_closed',
  'stale_ref',
  'element_not_found',
  'element_not_interactable',
  'sensitive_field',
  'approval_denied',
  'invalid_params',
  'timeout',
  'outcome_unknown',
  'cancelled',
  'busy',
  'debugger_unavailable',
  'internal',
] as const;
export const errorCodeSchema = z.enum(ERROR_CODES);
export type BrowserErrorCode = (typeof ERROR_CODES)[number];

export const ACTIONS = [
  'tabs',
  'open',
  'navigate',
  'snapshot',
  'click',
  'type',
  'press',
  'scroll',
  'wait',
  'close',
  'screenshot',
  'webmcp_discover',
  'webmcp_invoke',
  'resolve_visual',
  /** Proposed (`recipe_contract: 1`): the steps of a stored recipe, run in one command. */
  'recipe_run',
] as const;
/** Actions that exist only once attach negotiated the visual contract; a contract 1 Gateway never sends them. */
export const VISUAL_ACTIONS: readonly (typeof ACTIONS)[number][] = ['resolve_visual'];
export type BrowserAction = (typeof ACTIONS)[number];
export type ActionClass = 'read' | 'interact';

/** Class of every action, decided by the extension; the class the Gateway forwards must agree. */
export const ACTION_CLASS: Record<BrowserAction, ActionClass> = {
  tabs: 'read',
  open: 'interact',
  navigate: 'interact',
  snapshot: 'read',
  click: 'interact',
  type: 'interact',
  press: 'interact',
  scroll: 'read',
  wait: 'read',
  close: 'interact',
  screenshot: 'read',
  webmcp_discover: 'read',
  webmcp_invoke: 'interact',
  // It names an element and touches nothing: the click that may follow is its own command.
  resolve_visual: 'read',
  recipe_run: 'interact',
};

export const PRESS_KEYS = ['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace', 'PageUp', 'PageDown', 'Home', 'End'] as const;
export type PressKey = (typeof PRESS_KEYS)[number];

export const CAPABILITIES = ['browser.read', 'browser.control'] as const;
export type GrantCapability = (typeof CAPABILITIES)[number];

/** The relay contract this extension offers at attach; a Gateway that does not know it gets v1. */
export const RELAY_CONTRACT = 2;
/**
 * What a snapshot contains (relay contract 2). Without a mode the snapshot is the v1 outline.
 * - `interactive`: landmarks, headings and the elements that can be used, with their state.
 * - `delta`: what changed since the last snapshot of this tab and generation.
 * - `outline`: the headings with the length of the text under each.
 * - `read`: the text of the main content.
 * - `full`: everything, nested by landmark.
 */
export const SNAPSHOT_MODES = ['interactive', 'delta', 'read', 'outline', 'full'] as const;
export type SnapshotMode = (typeof SNAPSHOT_MODES)[number];
/** The snapshot an action may bring back in its own result (relay contract 2). */
export const RETURN_SNAPSHOT_MODES = ['none', 'delta', 'interactive'] as const;
export type ReturnSnapshotMode = (typeof RETURN_SNAPSHOT_MODES)[number];

/** The visual contract this extension offers at attach: capture geometry on `screenshot`, and `resolve_visual`. */
export const VISUAL_CONTRACT = 1;
/**
 * Why a box on a screenshot names no element (`resolve_visual`).
 * - `stale_capture`: the capture is unknown, too old, or the page is no longer what it showed.
 * - `no_target`: no element with a ref is where the box is.
 * - `ambiguous`: the box fits more than one element.
 * - `covered`: something else is in front of the element, or its centre is off screen.
 * - `not_interactable`: the element is disabled or hidden.
 * - `masked`: the box touches an area the screenshot blacked out.
 */
export const VISUAL_REFUSALS = ['stale_capture', 'no_target', 'ambiguous', 'covered', 'not_interactable', 'masked'] as const;
export type VisualRefusal = (typeof VISUAL_REFUSALS)[number];
/** Most blacked-out rectangles and ref boxes a capture lists, and the longest element name `resolve_visual` returns. */
export const VISUAL_MAX_MASKS = 1024;
export const VISUAL_MAX_REFS = 400;
export const VISUAL_NAME_MAX = 200;
/**
 * The recipe contract this extension offers at attach (docs/adr/adr-005). It is this extension's
 * proposal for dewee#3765: a Gateway that does not know the field never gets a `recipe_run` run.
 */
export const RECIPE_CONTRACT = 1;
export const RECIPE_STEP_ACTIONS = ['navigate', 'click', 'type', 'select', 'press', 'wait', 'extract'] as const;
export type RecipeStepAction = (typeof RECIPE_STEP_ACTIONS)[number];
export const RECIPE_MAX_STEPS = 30;
export const RECIPE_MAX_PARAMS = 30;
export const RECIPE_NAME_MAX = 120;
export const LOCATOR_NAME_MAX = 300;
/** A postcondition is carried, not checked here: it is kept small. */
export const POSTCONDITION_MAX_BYTES = 2_048;
/** A parameter's name: what a step refers to and `params` binds for one run. */
export const RECIPE_PARAM_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
/** A recipe's `/shortcut` in the composer. */
export const RECIPE_SHORTCUT_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const DRIFT_REASONS = ['not_found', 'ambiguous'] as const;
export const MAX_DRIFT_CANDIDATES = 15;

export const SNAPSHOT_DEFAULT_CHARS = 20_000;
export const SNAPSHOT_MAX_CHARS = 60_000;
export const WAIT_MAX_MS = 10_000;
export const TYPE_MAX_CHARS = 10_000;
export const WEBMCP_MAX_TOOLS = 64;
export const WEBMCP_MAX_ARGUMENTS_BYTES = 32 * 1024;
export const GRANT_TTL = { min: 60, max: 28_800, default: 3_600 } as const;
export const GRANT_MAX_ORIGINS = 20;
export const GRANT_MAX_AGENTS = 20;
/** A shared-tab grant (one tab the person shared) lasts at most an hour. */
export const SHARED_TAB_TTL_MAX = 3_600;
/** Device tab handle as the Gateway accepts it in a shared-tab grant. */
export const TAB_HANDLE_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/** `t1`, `t2`... for tabs an agent opened; a random `s_...` handle for a shared tab. */
const tab = z.string().regex(/^(t[1-9]\d{0,8}|s_[A-Za-z0-9_-]{22})$/);
const ref = z.string().regex(/^e[1-9]\d{0,8}$/);
const generation = z.number().int().nonnegative();
const url = z.string().min(1).max(4096);
const schemaHash = z.string().regex(/^[0-9a-f]{64}$/);
const returnSnapshot = z.enum(RETURN_SNAPSHOT_MODES).optional();
const fraction = z.number().min(0).max(1);
/** Edges as fractions of the screenshot: finite (Zod refuses NaN and Infinity), inside the image, ordered. */
const normalizedBox = z
  .object({ left: fraction, top: fraction, right: fraction, bottom: fraction })
  .strict()
  .refine((box) => box.left < box.right && box.top < box.bottom, 'left must be less than right and top less than bottom');
const webmcpArgs = z
  .record(z.string(), z.unknown())
  .refine((val) => {
    try {
      return new TextEncoder().encode(JSON.stringify(val)).byteLength <= WEBMCP_MAX_ARGUMENTS_BYTES;
    } catch {
      return false;
    }
  }, 'arguments exceed max byte size');

const jsonWithin = (max: number) => (value: unknown) => {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? '').byteLength <= max;
  } catch {
    return false;
  }
};
const recipeParam = z.string().regex(RECIPE_PARAM_PATTERN);
const postcondition = z.unknown().refine(jsonWithin(POSTCONDITION_MAX_BYTES), 'postcondition is too large').optional();
/** The Semantic Locator of a recipe step (src/browser/recipes/locator.ts). */
export const locatorSchema = z
  .object({
    role: z.string().regex(/^[a-z]{1,40}$/),
    name: z.string().min(1).max(LOCATOR_NAME_MAX),
    exact: z.boolean().optional(),
    landmark: z.string().min(1).max(LOCATOR_NAME_MAX + 48).optional(),
    nth: z.number().int().min(0).max(999).optional(),
  })
  .strict();
/**
 * One step of a recipe. A recipe holds no input value: `type` and `select` name a parameter, and a
 * `navigate` address may hold `{{param}}` placeholders.
 */
export const recipeStepSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('navigate'), url, postcondition }).strict(),
  z.object({ action: z.literal('click'), locator: locatorSchema, postcondition }).strict(),
  z.object({ action: z.literal('type'), locator: locatorSchema, param: recipeParam, submit: z.boolean().optional(), postcondition }).strict(),
  z.object({ action: z.literal('select'), locator: locatorSchema, param: recipeParam, postcondition }).strict(),
  z.object({ action: z.literal('press'), key: z.enum(PRESS_KEYS), postcondition }).strict(),
  z
    .object({ action: z.literal('wait'), ms: z.number().int().min(0).max(WAIT_MAX_MS).optional(), text: z.string().min(1).max(500).optional(), postcondition })
    .strict()
    .refine((step) => (step.ms === undefined) !== (step.text === undefined), 'wait takes either ms or text'),
  z.object({ action: z.literal('extract'), locator: locatorSchema, postcondition }).strict(),
]);
export type RecipeStep = z.infer<typeof recipeStepSchema>;

export const actionParamsSchemas = {
  // Under a shared-tab grant the Gateway names the shared tab here; the guard checks it equals grant_tab.
  tabs: z.object({ tab: tab.optional() }).strict(),
  open: z.object({ url, return_snapshot: returnSnapshot }).strict(),
  navigate: z.object({ tab, url, return_snapshot: returnSnapshot }).strict(),
  snapshot: z
    .object({
      tab,
      max_chars: z.number().int().min(1).max(SNAPSHOT_MAX_CHARS).optional(),
      mode: z.enum(SNAPSHOT_MODES).optional(),
      /** A ref from a snapshot of the tab's current generation: only that element and what is inside it is read. */
      scope: ref.optional(),
      viewport_only: z.boolean().optional(),
    })
    .strict(),
  click: z.object({ tab, ref, generation, return_snapshot: returnSnapshot }).strict(),
  type: z.object({ tab, ref, generation, text: z.string().max(TYPE_MAX_CHARS), submit: z.boolean().optional(), return_snapshot: returnSnapshot }).strict(),
  press: z.object({ tab, key: z.enum(PRESS_KEYS), return_snapshot: returnSnapshot }).strict(),
  scroll: z.object({ tab, direction: z.enum(['up', 'down']), amount: z.enum(['page', 'half']).optional() }).strict(),
  wait: z.union([z.object({ tab, ms: z.number().int().min(0).max(WAIT_MAX_MS) }).strict(), z.object({ tab, text: z.string().min(1).max(500) }).strict()]),
  close: z.object({ tab }).strict(),
  screenshot: z.object({ tab }).strict(),
  webmcp_discover: z.object({ tab }).strict(),
  webmcp_invoke: z
    .object({
      tab,
      tool: z.string().min(1).max(128),
      schema_hash: schemaHash,
      generation,
      arguments: webmcpArgs,
    })
    .strict(),
  /** `capture_id`: the capture the box was drawn on. `box`: a hint, never a place to click. */
  resolve_visual: z.object({ tab, capture_id: z.uuid(), box: normalizedBox }).strict(),
  recipe_run: z
    .object({
      tab,
      recipe_id: z.string().min(1).max(128),
      recipe_version: z.number().int().min(1),
      /** The one exact origin every step runs on; it must be in the grant. */
      origin: z.string().refine((value) => isExactOrigin(value), 'exact https origin, or http on loopback'),
      name: z.string().max(RECIPE_NAME_MAX).optional(),
      steps: z.array(recipeStepSchema).min(1).max(RECIPE_MAX_STEPS),
      /** What the placeholders stand for in this run. Never stored; never a secret. */
      params: z
        .record(recipeParam, z.string().max(TYPE_MAX_CHARS))
        .refine((bound) => Object.keys(bound).length <= RECIPE_MAX_PARAMS, 'too many parameters')
        .optional(),
      postconditions: z.array(z.unknown()).max(RECIPE_MAX_STEPS).refine(jsonWithin(POSTCONDITION_MAX_BYTES * 4), 'postconditions are too large').optional(),
    })
    .strict(),
} satisfies Record<BrowserAction, z.ZodType>;

export type ActionParams = { [A in BrowserAction]: z.infer<(typeof actionParamsSchemas)[A]> };

/** The `browser.command` event payload; `params` is checked per action in a second step. */
export const commandEnvelopeSchema = z
  .object({
    command_id: z.uuid(),
    device_id: z.uuid(),
    grant_id: z.uuid(),
    agent_id: z.uuid(),
    agent_name: z.string().max(200).optional(),
    channel: z.string().max(64).optional(),
    action: z.enum(ACTIONS),
    params: z.record(z.string(), z.unknown()),
    class: z.enum(['read', 'interact']),
    deadline: z.iso.datetime({ offset: true }),
    /** Present only when the command runs under a shared-tab grant: the one tab it may touch. */
    grant_tab: z.string().regex(TAB_HANDLE_PATTERN).optional(),
    /** With `grant_tab`: the one origin of that shared-tab grant. */
    grant_origin: z.string().max(300).optional(),
  })
  .strict();
export type CommandEnvelope = z.infer<typeof commandEnvelopeSchema>;

/** A command whose params passed the schema of its action. */
export type BrowserCommand = { [A in BrowserAction]: Omit<CommandEnvelope, 'action' | 'params'> & { action: A; params: ActionParams[A] } }[BrowserAction];

export type ParsedCommand = { ok: true; command: BrowserCommand } | { ok: false; commandId?: string; code: 'invalid_params' };

/** The command uses a field of relay contract 2 (a snapshot mode, scope or viewport, or an inline snapshot). */
export function usesRelayV2(command: BrowserCommand): boolean {
  const params = command.params as Record<string, unknown>;
  return ['mode', 'scope', 'viewport_only', 'return_snapshot'].some((name) => params[name] !== undefined);
}

/** The command exists only under the visual contract. */
export function usesVisual(command: BrowserCommand): boolean {
  return VISUAL_ACTIONS.includes(command.action);
}

/** Validates a `browser.command` payload. The command id is kept when present so the refusal can be reported. */
export function parseCommand(payload: unknown): ParsedCommand {
  const envelope = commandEnvelopeSchema.safeParse(payload);
  const commandId = z.object({ command_id: z.uuid() }).safeParse(payload);
  if (!envelope.success) return { ok: false, commandId: commandId.success ? commandId.data.command_id : undefined, code: 'invalid_params' };
  const { action, params } = envelope.data;
  const parsedParams = actionParamsSchemas[action].safeParse(params);
  if (!parsedParams.success || envelope.data.class !== ACTION_CLASS[action]) return { ok: false, commandId: envelope.data.command_id, code: 'invalid_params' };
  return { ok: true, command: { ...envelope.data, action, params: parsedParams.data } as BrowserCommand };
}

// ---------- Objects returned by the Gateway ----------

/** Accepts `id` where the contract names `grant_id` / `device_id`, so either spelling works. */
function aliasId(key: string) {
  return (value: unknown) => (value && typeof value === 'object' && !(key in value) && 'id' in value ? { ...value, [key]: (value as { id: unknown }).id } : value);
}

export const grantSchema = z.preprocess(
  aliasId('grant_id'),
  z.object({
    grant_id: z.string().min(1),
    device_id: z.string().nullish(),
    agent_ids: z.array(z.string().min(1)).max(GRANT_MAX_AGENTS),
    origins: z.array(z.string().min(1)).max(GRANT_MAX_ORIGINS),
    capabilities: z.array(z.string()).transform((caps) => caps.filter((c): c is GrantCapability => (CAPABILITIES as readonly string[]).includes(c))),
    expires_at: z.iso.datetime({ offset: true }),
    revoked_at: z.string().nullish(),
    created_at: z.string().nullish(),
    /** Set on a shared-tab grant: the device tab handle it covers. */
    tab: z.string().nullish(),
  }),
);
export type Grant = z.infer<typeof grantSchema>;

export const deviceSchema = z.preprocess(
  aliasId('device_id'),
  z.object({
    device_id: z.string().min(1),
    name: z.string().default(''),
    platform: z.string().nullish(),
    online: z.boolean().nullish(),
    last_seen_at: z.string().nullish(),
    revoked_at: z.string().nullish(),
  }),
);
export type Device = z.infer<typeof deviceSchema>;

// ---------- Methods (extension → Gateway) ----------

const uuid = z.uuid();
export const DEVICE_NAME_MAX_BYTES = 100;
/** No control or format characters (line breaks, bidi overrides, zero-width) and no line/paragraph separators; at most 100 UTF-8 bytes. */
export function isValidDeviceName(name: string): boolean {
  return name.length > 0 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) && new TextEncoder().encode(name).length <= DEVICE_NAME_MAX_BYTES;
}
const deviceName = z.string().trim().min(1).max(80).refine(isValidDeviceName, 'device name: no control characters, at most 100 bytes');
const deviceCapabilities = z.union([z.tuple([z.literal('standard')]), z.tuple([z.literal('standard'), z.literal('advanced')])]);
/**
 * `scheme://host[:port]` exactly as `URL.origin` writes it (so international hosts are punycode),
 * https (or http on loopback), no wildcard, no trailing dot, host at most 253 characters.
 */
export function isExactOrigin(value: string): boolean {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname;
    // The URL parser accepts `*` in a host name; v1 has no wildcards.
    if (parsed.origin !== value || host.includes('*') || host.endsWith('.') || host.length > 253) return false;
    return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(host));
  } catch {
    return false;
  }
}
const exactOrigin = z.string().refine(isExactOrigin, 'exact https origin, or http on loopback');

export const methodParamsSchemas = {
  connect: z.object({ token: z.string().min(1), client: z.literal('dewee-chrome-ext'), version: z.string().min(1) }).strict(),
  'browser.device.enroll': z.object({ name: deviceName, platform: z.string().min(1).max(40), capabilities: deviceCapabilities }).strict(),
  'browser.device.attach': z
    .object({
      device_id: uuid,
      capabilities: deviceCapabilities,
      shared_tab_contract: z.literal(1).optional(),
      webmcp_contract: z.literal(1).optional(),
      // Newest last, so a Gateway that knows none of these names the older field first when it refuses.
      relay_contract: z.literal(RELAY_CONTRACT).optional(),
      recipe_contract: z.literal(RECIPE_CONTRACT).optional(),
      // Postcondition checks (qgp/contract.ts). Sent only while the person has them turned on.
      qgp_contract: z.literal(1).optional(),
      visual_contract: z.literal(VISUAL_CONTRACT).optional(),
    })
    .strict(),
  'browser.device.heartbeat': z.object({ device_id: uuid }).strict(),
  'browser.device.list': z.object({}).strict(),
  'browser.device.rename': z.object({ device_id: uuid, name: deviceName }).strict(),
  'browser.device.revoke': z.object({ device_id: uuid }).strict(),
  'browser.grant.create': z
    .object({
      device_id: uuid,
      agent_ids: z.array(uuid).min(1).max(GRANT_MAX_AGENTS),
      origins: z.array(exactOrigin).min(1).max(GRANT_MAX_ORIGINS),
      capabilities: z.union([z.tuple([z.literal('browser.read')]), z.tuple([z.literal('browser.read'), z.literal('browser.control')])]),
      ttl_seconds: z.number().int().min(GRANT_TTL.min).max(GRANT_TTL.max),
      tab: z.string().regex(TAB_HANDLE_PATTERN).optional(),
    })
    .strict()
    // A shared-tab grant covers exactly one origin for at most an hour.
    .refine((params) => params.tab === undefined || (params.origins.length === 1 && params.ttl_seconds <= SHARED_TAB_TTL_MAX), 'a shared-tab grant has one origin and lasts at most an hour'),
  'browser.grant.list': z.object({ device_id: uuid }).strict(),
  'browser.grant.revoke': z.object({ grant_id: uuid }).strict(),
  'browser.command.ack': z.object({ command_id: uuid }).strict(),
  'browser.command.result': z.union([
    // `qgp`: the verification report (qgp/contract.ts), only for a command that asked for one on a connection that negotiated it.
    z.object({ command_id: uuid, ok: z.literal(true), result: z.record(z.string(), z.unknown()), qgp: z.record(z.string(), z.unknown()).optional() }).strict(),
    z.object({ command_id: uuid, ok: z.literal(false), error: z.object({ code: errorCodeSchema, message: z.string().max(500) }).strict(), qgp: z.record(z.string(), z.unknown()).optional() }).strict(),
  ]),
  'browser.control.state': z.object({ device_id: uuid, state: z.enum(['active', 'paused', 'stopped']) }).strict(),
} as const;
export type RelayMethod = keyof typeof methodParamsSchemas;
export type MethodParams<M extends RelayMethod> = z.input<(typeof methodParamsSchemas)[M]>;

const empty = z.object({}).passthrough();
export const methodResultSchemas = {
  connect: z.unknown(),
  'browser.device.enroll': z.object({ device_id: z.uuid() }),
  // `relay_contract`: the version the Gateway settled on, when it says so (accepting the field is enough).
  'browser.device.attach': z.object({ device_id: z.uuid(), grants: z.array(grantSchema).default([]), relay_contract: z.number().int().optional(), recipe_contract: z.number().int().optional(), qgp_contract: z.number().int().optional() }),
  'browser.device.heartbeat': empty,
  'browser.device.list': z.object({ devices: z.array(deviceSchema) }),
  'browser.device.rename': z.object({ device: deviceSchema }),
  'browser.device.revoke': empty,
  'browser.grant.create': z.object({ grant: grantSchema }),
  'browser.grant.list': z.object({ grants: z.array(grantSchema) }),
  'browser.grant.revoke': empty,
  'browser.command.ack': empty,
  'browser.command.result': empty,
  'browser.control.state': empty,
} satisfies Record<RelayMethod, z.ZodType>;
export type MethodResult<M extends RelayMethod> = z.output<(typeof methodResultSchemas)[M]>;

// ---------- Action results (sent in `browser.command.result`) ----------

// The Gateway withholds a page result without its `url` (it checks it against the grant), so a
// result without a valid one is reported as `internal` instead, or as `outcome_unknown` after an
// interaction (the action may have run).
const pageShape = { tab, url, title: z.string() };
/**
 * The snapshot an action brings back when it was asked to (`return_snapshot`). Present together or
 * not at all: it is left out when the page could not be read after the action.
 */
const inlineSnapshot = {
  generation: generation.optional(),
  snapshot_text: z.string().max(SNAPSHOT_MAX_CHARS).optional(),
  snapshot_mode: z.enum(['delta', 'interactive']).optional(),
  /** A delta was asked for, and the whole interactive outline is returned instead. */
  delta_fallback: z.boolean().optional(),
};
/** After `open` and `navigate`: the page offers WebMCP tools (`document.modelContext`). */
const webmcpAvailable = { webmcp_available: z.boolean().optional() };
const webmcpAnnotationsResult = z
  .object({
    read_only_hint: z.boolean(),
    untrusted_content_hint: z.boolean(),
    consequential_hint: z.boolean(),
    debugging: z.boolean(),
  })
  .strict();
const webmcpToolResult = z
  .object({
    name: z.string().min(1).max(128),
    description: z.string().max(1024),
    input_schema: z.record(z.string(), z.unknown()),
    output_schema: z.record(z.string(), z.unknown()).optional(),
    schema_hash: schemaHash,
    annotations: webmcpAnnotationsResult,
  })
  .strict();
const pixels = z.number().int().positive();
const size = z.object({ width: pixels, height: pixels }).strict();
const axes = z.object({ x: z.number().positive(), y: z.number().positive() }).strict();
/**
 * What a screenshot says about itself under the visual contract. Everything in it was measured;
 * a capture whose geometry could not be measured has no `capture` at all. Positions only: no page
 * text, no element names, and nothing about what a blacked-out rectangle hides.
 */
const captureSchema = z
  .object({
    /** Names this capture in `resolve_visual`. Random, valid for this tab until the page or the grant changes. */
    id: z.uuid(),
    /** SHA-256 of the JPEG bytes, hex. */
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    captured_at: z.iso.datetime({ offset: true }),
    grant_id: z.uuid(),
    /** The snapshot generation the capture belongs to; refs of another generation do not apply. */
    generation,
    /** The origin of the page in the picture. */
    origin: z.string().min(1).max(300),
    /** The image Chrome captured. */
    source: size,
    /** The JPEG in `data_base64`. */
    image: size,
    /** `image / source` per axis: 1, or less when the image was downscaled to fit. */
    scale: axes,
    /** The visible viewport in CSS pixels. */
    viewport: z.object({ width: z.number().positive(), height: z.number().positive() }).strict(),
    /** How far the page was scrolled, in CSS pixels. */
    scroll: z.object({ x: z.number(), y: z.number() }).strict(),
    /** Captured pixels per CSS pixel (screen density times browser zoom). */
    pixel_ratio: axes,
    /** Pinch zoom, when Chrome reported it; a capture has geometry only at 1. */
    page_scale: z.number().positive().optional(),
    /** Browser zoom of the tab (1.25 at 125%), when Chrome reported it. */
    zoom: z.number().positive().optional(),
    /** The blacked-out rectangles, in pixels of `image`. */
    masks: z.array(z.object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), width: pixels, height: pixels }).strict()).max(VISUAL_MAX_MASKS),
    /** Where the elements with a ref of `generation` are, as fractions of the image. Left out when they could not all be measured. */
    refs: z.array(z.object({ ref, box: normalizedBox }).strict()).max(VISUAL_MAX_REFS).optional(),
  })
  .strict();
export type Capture = z.infer<typeof captureSchema>;

const visualShape = { tab, url, title: z.string(), generation, capture_id: z.uuid() };

export const actionResultSchemas = {
  tabs: z.object({ tabs: z.array(z.object({ tab, url: z.string(), title: z.string(), active: z.boolean() }).strict()) }).strict(),
  open: z.object({ ...pageShape, ...inlineSnapshot, ...webmcpAvailable }).strict(),
  navigate: z.object({ ...pageShape, ...inlineSnapshot, ...webmcpAvailable }).strict(),
  snapshot: z
    .object({
      tab,
      url,
      title: z.string(),
      generation,
      text: z.string().max(SNAPSHOT_MAX_CHARS),
      /** The mode the text is in, when the command named one. */
      mode: z.enum(SNAPSHOT_MODES).optional(),
      delta_fallback: z.boolean().optional(),
    })
    .strict(),
  click: z.object({ ...pageShape, ...inlineSnapshot }).strict(),
  /** value: what the field contains afterwards (clipped); submitted: a form submit was requested. */
  type: z.object({ ...pageShape, ...inlineSnapshot, value: z.string().max(TYPED_VALUE_MAX).optional(), submitted: z.boolean().optional() }).strict(),
  // With an inline snapshot the page's address comes along, so the Gateway can check it is granted.
  press: z.object({ tab, url: url.optional(), title: z.string().optional(), ...inlineSnapshot }).strict(),
  scroll: z.object({ tab }).strict(),
  wait: z.object({ tab }).strict(),
  close: z.object({}).strict(),
  // `capture`: only under the visual contract, and only when its geometry was measured.
  screenshot: z.object({ tab, url, mime: z.literal('image/jpeg'), data_base64: z.string(), capture: captureSchema.optional() }).strict(),
  webmcp_discover: z
    .object({
      tab,
      url,
      title: z.string(),
      generation,
      available: z.boolean(),
      tools: z.array(webmcpToolResult).max(WEBMCP_MAX_TOOLS),
    })
    .strict(),
  webmcp_invoke: z
    .object({
      tab,
      url,
      title: z.string(),
      output: z.unknown(),
      is_error: z.boolean(),
    })
    .strict(),
  /**
   * Either the one element the box names, by a ref the snapshot of `generation` already gave out
   * (to be used with the ordinary `click` or `type`), or the reason there is none. `resnapshot`:
   * a new snapshot and screenshot may help.
   */
  resolve_visual: z.union([
    z.object({ ...visualShape, resolved: z.literal(true), ref, role: z.string().max(64), name: z.string().max(VISUAL_NAME_MAX) }).strict(),
    z.object({ ...visualShape, resolved: z.literal(false), refusal: z.enum(VISUAL_REFUSALS), resnapshot: z.boolean() }).strict(),
  ]),
  /**
   * A report, also when the run stopped early: what ran, where it stopped and why. Drift candidates
   * are page text (untrusted, never a value, never a sensitive field).
   */
  recipe_run: z
    .object({
      ...pageShape,
      recipe_id: z.string().min(1).max(128),
      recipe_version: z.number().int().min(1),
      status: z.enum(['completed', 'drift', 'failed']),
      /** Steps that ran to their end, in order from the first. */
      completed_count: z.number().int().min(0).max(RECIPE_MAX_STEPS),
      stopped_reason: z.union([z.literal('recipe_drift'), errorCodeSchema]).optional(),
      /** The step that failed may have changed the page before it failed: look before trying again. */
      effect_unknown: z.boolean().optional(),
      steps: z
        .array(
          z
            .object({
              step_index: z.number().int().min(0),
              action: z.enum(RECIPE_STEP_ACTIONS),
              status: z.enum(['ok', 'drift', 'failed']),
              elapsed_ms: z.number().int().min(0),
              /** Only `skipped` is sent today: this extension has no verifier (issue #36). */
              postcondition_verdict: z.enum(['pass', 'fail', 'inconclusive', 'skipped']),
              code: errorCodeSchema.optional(),
              /** `extract`: the control as the outline prints it. */
              extracted: z.object({ role: z.string().max(40), name: z.string().max(LOCATOR_NAME_MAX), state: z.string().max(600) }).strict().optional(),
            })
            .strict(),
        )
        .max(RECIPE_MAX_STEPS),
      drift: z
        .object({
          step_index: z.number().int().min(0),
          reason: z.enum(DRIFT_REASONS),
          role: z.string().max(40),
          candidates: z
            .array(z.object({ role: z.string().max(40), name: z.string().max(120), landmark: z.string().max(120), hint: z.string().max(80), disabled: z.boolean() }).strict())
            .max(MAX_DRIFT_CANDIDATES),
        })
        .strict()
        .optional(),
    })
    .strict(),
} satisfies Record<BrowserAction, z.ZodType>;
export type ActionResult = { [A in BrowserAction]: z.infer<(typeof actionResultSchemas)[A]> };

// ---------- Frames ----------

export const responseFrameSchema = z.object({
  type: z.literal('res'),
  id: z.string(),
  ok: z.boolean(),
  payload: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string().optional() }).passthrough().nullish(),
});
export const eventFrameSchema = z.object({ type: z.literal('event'), event: z.string(), payload: z.unknown().optional() });
export const inboundFrameSchema = z.discriminatedUnion('type', [responseFrameSchema, eventFrameSchema]);
export type ResponseFrame = z.infer<typeof responseFrameSchema>;
export type EventFrame = z.infer<typeof eventFrameSchema>;

export const commandCancelSchema = z.object({ command_id: z.uuid() });
export const grantRevokedSchema = z.object({ grant_id: z.string().min(1) });
export const deviceRevokedSchema = z.object({ device_id: z.string().min(1) });

export const RELAY_EVENTS = {
  command: 'browser.command',
  cancel: 'browser.command.cancel',
  grantRevoked: 'browser.grant.revoked',
  deviceRevoked: 'browser.device.revoked',
} as const;
