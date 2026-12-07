/**
 * Dewee Cloud side of the connected browser, called only from the service worker: the workspace
 * switch (status, enable) and the short-lived relay ticket the worker connects to the Gateway with.
 * Requests go to the Cloud BFF with the profile's OAuth token (renewed single-flight by the token
 * manager). The workspace switch acts on the workspace the side panel chats in (the remembered
 * selection); the ticket is asked for the workspace and person the relay session was started for,
 * and is discarded when someone else signed in meanwhile; the membership check behind a ticket 404
 * reads that same person's workspace list. Enable and ticket need the `browser` OAuth
 * scope: a session signed in before it existed is told to sign in again instead of failing quietly.
 * The ticket key is returned to the caller and never stored, cached or logged.
 */
import { createClient } from '@/api/client-factory';
import { DeweeApiError } from '@/api/errors';
import type { BrowserWorkspaceStatus, RelayTicket } from '@/api/schemas';
import { readCredential } from '@/auth/credential-store';
import { authorizationFor, renewFor } from '@/background/token-manager';
import { loadSettings } from '@/shared/settings';

export interface CloudRelayApi {
  /** A relay ticket for `workspaceId`, only while `userId` is the person signed in to the profile. */
  ticket(profileId: string, workspaceId: string | null, userId: string | null): Promise<RelayTicket>;
  /** False only when the workspace list of `userId`, the person signed in to the profile, was read whole and lacks `workspaceId`. */
  isMember(profileId: string, workspaceId: string | null, userId: string | null): Promise<boolean>;
  status(profileId: string): Promise<BrowserWorkspaceStatus>;
  enable(profileId: string): Promise<boolean>;
}

export const BROWSER_SCOPE = 'browser';
/** `GET /workspaces` answers at most this many workspaces: a full answer may leave some out. */
const WORKSPACE_LIST_CAP = 100;

/** True when the stored grant lacks the `browser` scope (an unknown scope list is left to the server). */
export async function lacksBrowserScope(profileId: string): Promise<boolean> {
  const credential = await readCredential(profileId);
  if (credential?.kind !== 'oauth' || credential.scope === undefined) return false;
  return !credential.scope.split(/\s+/).includes(BROWSER_SCOPE);
}

/** `workspace` undefined: the workspace the side panel chats in. */
async function target(profileId: string, needsBrowserScope: boolean, workspace?: string | null) {
  const settings = await loadSettings();
  const profile = settings.profiles.find((p) => p.id === profileId && p.kind === 'cloud');
  if (!profile) throw new DeweeApiError(400, 'invalid_request', 'Not a Dewee Cloud profile');
  const workspaceId = workspace === undefined ? settings.selections[profileId]?.workspaceId : workspace;
  if (!workspaceId) throw new DeweeApiError(400, 'workspace_required', 'Pick a workspace in the side panel first');
  if (needsBrowserScope && (await lacksBrowserScope(profileId))) throw new DeweeApiError(403, 'browser_scope_required', 'Sign in again to allow browser use');
  const client = createClient(profile, {
    authorization: () => authorizationFor(profileId),
    renew: async () => {
      await renewFor(profileId);
      return true;
    },
  });
  return { client, workspaceId };
}

/** Server refusals for a missing scope, named the same as the local check. */
function scopeAware(error: unknown): never {
  if (error instanceof DeweeApiError && error.status === 403 && ['scope_required', 'insufficient_scope'].includes(error.code)) {
    throw new DeweeApiError(403, 'browser_scope_required', error.message);
  }
  throw error;
}

/** The ticket belongs to whoever was signed in when it was minted: it is used only if that is still `userId`. */
async function requireSignedIn(profileId: string, userId: string | null): Promise<void> {
  const credential = await readCredential(profileId);
  if (!userId || credential?.kind !== 'oauth' || credential.subject !== userId) throw new DeweeApiError(409, 'identity_changed', 'Someone else signed in to this profile');
}

export const cloudRelayApi: CloudRelayApi = {
  ticket: async (profileId, workspaceId, userId) => {
    await requireSignedIn(profileId, userId);
    const { client, workspaceId: workspace } = await target(profileId, true, workspaceId);
    const ticket = await client.browserTicket(workspace).catch(scopeAware);
    await requireSignedIn(profileId, userId);
    return ticket;
  },
  isMember: async (profileId, workspaceId, userId) => {
    await requireSignedIn(profileId, userId);
    const { client, workspaceId: workspace } = await target(profileId, false, workspaceId);
    const workspaces = await client.workspaces();
    await requireSignedIn(profileId, userId);
    // Absence proves nothing when the list may have been cut off.
    return workspaces.length >= WORKSPACE_LIST_CAP || workspaces.some((item) => item.id === workspace);
  },
  status: async (profileId) => {
    const { client, workspaceId } = await target(profileId, false);
    return client.browserStatus(workspaceId);
  },
  enable: async (profileId) => {
    const { client, workspaceId } = await target(profileId, true);
    return client.browserEnable(workspaceId).catch(scopeAware);
  },
};
