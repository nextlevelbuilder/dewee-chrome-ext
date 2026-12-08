/**
 * Typed messages between extension pages (side panel, options) and the service worker. The
 * worker owns Cloud token renewal (single flight, so rotated refresh tokens are never replayed),
 * sign-in/out and the pending-action badge. Secret form values never travel over this channel:
 * the credential form posts them straight to the respond endpoint.
 */
import { z } from 'zod';
import { browser } from 'wxt/browser';
import type { Device } from '@/browser/protocol';
import { QGP_MODES, QGP_VISUAL_PREFS } from '@/browser/qgp/policy';

const profileRef = { profileId: z.string().min(1) };
const id = z.string().min(1).max(100);

export const requestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('auth.authorization'), ...profileRef }),
  z.object({ type: z.literal('auth.renew'), ...profileRef }),
  z.object({ type: z.literal('auth.signIn'), ...profileRef }),
  z.object({ type: z.literal('auth.signOut'), ...profileRef }),
  z.object({ type: z.literal('badge.refresh') }),
  // Connected browser (the worker re-validates every value against the relay contract before sending).
  z.object({ type: z.literal('browser.enroll'), name: z.string().max(80) }),
  z.object({ type: z.literal('browser.device.list') }),
  z.object({ type: z.literal('browser.device.rename'), deviceId: id, name: z.string().max(80) }),
  z.object({ type: z.literal('browser.device.revoke'), deviceId: id }),
  z.object({
    type: z.literal('browser.grant.create'),
    agentIds: z.array(id).max(20),
    origins: z.array(z.string().max(300)).max(20),
    capabilities: z.array(z.enum(['browser.read', 'browser.control'])).max(2),
    ttlSeconds: z.number().int(),
  }),
  z.object({ type: z.literal('browser.grant.revoke'), grantId: id }),
  /** One more hour for a grant the person created here, with the same agents, sites and capabilities. */
  z.object({ type: z.literal('browser.grant.extend'), grantId: id }).strict(),
  /** Bring a tab an agent controls (opened or shared) to the front; the worker refuses any other tab. */
  z.object({ type: z.literal('browser.tab.focus'), tabId: z.number().int().nonnegative() }).strict(),
  /** The person finished a step an agent handed to them. */
  z.object({ type: z.literal('browser.handoff.done'), id }).strict(),
  z.object({ type: z.literal('browser.grant.refresh') }),
  z.object({ type: z.literal('browser.control'), state: z.enum(['active', 'paused', 'stopped']) }),
  z.object({ type: z.literal('browser.approval'), id, approve: z.boolean() }),
  /** Dewee Cloud: the person accepted the browser-use policy; the workspace switch (owner/admin turns it on). */
  z.object({ type: z.literal('browser.policy.accept') }).strict(),
  z.object({ type: z.literal('browser.workspace.status') }).strict(),
  z.object({ type: z.literal('browser.workspace.enable') }).strict(),
  /** Share the tab the person has open with one agent; the worker re-reads the tab and its origin itself. */
  z.object({ type: z.literal('browser.share.start'), tabId: z.number().int().nonnegative(), agentId: id, agentName: z.string().max(200) }).strict(),
  z.object({ type: z.literal('browser.share.stop'), grantId: id }).strict(),
  /** Advanced build: the person's debugger choice for this device session. */
  z.object({ type: z.literal('browser.advanced'), enabled: z.boolean(), fallback: z.boolean() }).strict(),
  /** The person's action-check (QGP) choice for the active connection, or for its selected workspace. */
  z.object({ type: z.literal('browser.qgp'), level: z.enum(['connection', 'workspace']), mode: z.enum(QGP_MODES).optional(), visual: z.enum(QGP_VISUAL_PREFS).optional() }).strict(),
]);
export type BackgroundRequest = z.infer<typeof requestSchema>;
export type BrowserRequest = Extract<BackgroundRequest, { type: `browser.${string}` }>;

export type BackgroundResponse =
  | { ok: true; authorization?: string; devices?: Device[]; workspace?: { connected: boolean; canEnable: boolean } }
  /** `status` is the HTTP-style status of the failure; absent means the worker could not answer. */
  | { ok: false; code: string; message?: string; status?: number };

/** Sends a request to the service worker; transport failures become `{ ok: false }`. */
export async function callBackground(request: BackgroundRequest): Promise<BackgroundResponse> {
  try {
    const response = (await browser.runtime.sendMessage(request)) as BackgroundResponse | undefined;
    return response ?? { ok: false, code: 'no_response' };
  } catch {
    return { ok: false, code: 'background_unavailable' };
  }
}
