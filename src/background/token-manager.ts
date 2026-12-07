/**
 * Service-worker side of authentication. Cloud access tokens are renewed here only, one refresh
 * per profile at a time: concurrent callers share the in-flight promise, so a rotated refresh
 * token is never presented twice (which the server treats as replay and revokes the family).
 */
import { browser } from 'wxt/browser';
import { cloudBaseUrl, DeweeClient } from '@/api/dewee-client';
import { DeweeApiError, isApiError } from '@/api/errors';
import { clearCredential, readCredential, writeCredential, type Credential } from '@/auth/credential-store';
import { refreshCloudTokens, revokeCloudToken, signInWithCloud } from '@/auth/cloud-oauth';
import { loadSettings, type Profile } from '@/shared/settings';

const RENEW_MARGIN_MS = 60_000;
/** After a renewal that could not read who is signed in, wait this long before renewing for it again. */
export const IDENTIFY_RETRY_MS = 5 * 60_000;
/** When the next such renewal may run (`storage.session`, not a secret), so a restarted worker waits too. */
const identifyRetryKey = (profileId: string) => `identityRetry:${profileId}`;
const inflight = new Map<string, Promise<Credential>>();

async function profileOf(profileId: string): Promise<Profile> {
  const profile = (await loadSettings()).profiles.find((p) => p.id === profileId);
  if (!profile) throw new DeweeApiError(404, 'profile_not_found', 'Connection profile not found');
  return profile;
}

async function credentialOf(profileId: string): Promise<Credential> {
  const credential = await readCredential(profileId);
  if (!credential) throw new DeweeApiError(401, 'not_connected', 'Not signed in');
  return credential;
}

/** The person an access token belongs to (`GET /me`), or undefined when that cannot be read right now. */
async function lookupSubject(origin: string, accessToken: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  try {
    const client = new DeweeClient({ baseUrl: cloudBaseUrl(origin), auth: { authorization: async () => `Bearer ${accessToken}` }, fetch: fetchImpl });
    return (await client.me()).user.id || undefined;
  } catch {
    return undefined;
  }
}

/**
 * `seenRefreshToken` is the token the caller read. If a refresh finished after that read, the
 * stored token has already rotated and is returned as is: presenting the old one would be replay.
 * A refresh stays in the same token family, so the person's id is carried over; `identify` looks
 * it up for a session stored before the id was kept.
 */
function renew(profile: Profile, seenRefreshToken: string, fetchImpl: typeof fetch, identify = false): Promise<Credential> {
  const running = inflight.get(profile.id);
  if (running) return running;
  const task = (async () => {
    try {
      const current = await credentialOf(profile.id);
      if (current.kind !== 'oauth' || current.refreshToken !== seenRefreshToken) return current;
      const tokens = await refreshCloudTokens(profile.origin, current.refreshToken, fetchImpl);
      const subject = current.subject ?? (identify ? await lookupSubject(profile.origin, tokens.accessToken, fetchImpl) : undefined);
      const next: Credential = { ...tokens, subject };
      await writeCredential(profile.id, next, profile.remember);
      return next;
    } catch (error) {
      // A rejected refresh (expired, revoked, replayed) ends the session; network errors do not.
      if (isApiError(error) && (error.status === 400 || error.status === 401 || error.status === 403)) {
        await clearCredential(profile.id);
        throw new DeweeApiError(401, 'token_revoked', 'Signed out: please sign in again');
      }
      throw error;
    } finally {
      inflight.delete(profile.id);
    }
  })();
  inflight.set(profile.id, task);
  return task;
}

/** `Authorization` header value for the profile, renewing a Cloud token close to expiry. */
export async function authorizationFor(profileId: string, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<string> {
  const credential = await credentialOf(profileId);
  if (credential.kind === 'api_key') return `Bearer ${credential.apiKey}`;
  if (credential.accessExpiresAt - RENEW_MARGIN_MS > now) return `Bearer ${credential.accessToken}`;
  const next = await renew(await profileOf(profileId), credential.refreshToken, fetchImpl);
  return `Bearer ${next.kind === 'oauth' ? next.accessToken : next.apiKey}`;
}

/**
 * The personal API key of a self-hosted profile, for the connected-browser relay `connect` frame.
 * Only the service worker calls this; the key is never sent to a page or content script.
 */
export async function apiKeyFor(profileId: string): Promise<string> {
  const credential = await credentialOf(profileId);
  if (credential.kind !== 'api_key') throw new DeweeApiError(400, 'invalid_request', 'Connected browser needs a self-hosted API key');
  return credential.apiKey;
}

/** Forced renewal after a 401. API keys cannot be renewed: the profile needs a new key. */
export async function renewFor(profileId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const credential = await credentialOf(profileId);
  if (credential.kind === 'api_key') throw new DeweeApiError(401, 'api_key_rejected', 'The API key was rejected');
  await renew(await profileOf(profileId), credential.refreshToken, fetchImpl);
}

export async function signIn(profileId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const profile = await profileOf(profileId);
  if (profile.kind !== 'cloud') throw new DeweeApiError(400, 'invalid_request', 'Only Cloud profiles sign in with OAuth');
  const credential = await signInWithCloud(profile.origin, fetchImpl);
  const subject = await lookupSubject(profile.origin, credential.accessToken, fetchImpl);
  await browser.storage.session.remove(identifyRetryKey(profile.id)).catch(() => undefined);
  await writeCredential(profile.id, { ...credential, subject }, profile.remember);
}

/**
 * The id of the person signed in to a Cloud profile. It is stored with the credential, so it ends
 * with the sign-in. A session stored before the id was kept gets it through one renewal, inside the
 * single flight, so the rotated refresh token is written exactly once. That renewal changes the
 * stored credential, which makes the callers ask again: when it could not read the id, the next
 * one waits `IDENTIFY_RETRY_MS`, so a `/me` that keeps failing never turns into a refresh loop.
 */
export async function subjectFor(profileId: string, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<string> {
  const credential = await credentialOf(profileId);
  if (credential.kind !== 'oauth') throw new DeweeApiError(400, 'invalid_request', 'Only Cloud profiles have a signed-in person');
  if (credential.subject) return credential.subject;
  const unavailable = () => new DeweeApiError(503, 'identity_unavailable', 'Could not confirm who is signed in');
  const key = identifyRetryKey(profileId);
  const retryAt: unknown = (await browser.storage.session.get(key))[key];
  if (typeof retryAt === 'number' && now < retryAt) throw unavailable();
  const next = await renew(await profileOf(profileId), credential.refreshToken, fetchImpl, true);
  if (next.kind === 'oauth' && next.subject) {
    await browser.storage.session.remove(key).catch(() => undefined);
    return next.subject;
  }
  await browser.storage.session.set({ [key]: now + IDENTIFY_RETRY_MS });
  throw unavailable();
}

/** Revokes the Cloud token family (best effort) and always clears local credentials. */
export async function signOut(profileId: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const credential = await readCredential(profileId);
  const profile = (await loadSettings()).profiles.find((p) => p.id === profileId);
  if (credential?.kind === 'oauth' && profile) await revokeCloudToken(profile.origin, credential.refreshToken, fetchImpl);
  await clearCredential(profileId);
}
