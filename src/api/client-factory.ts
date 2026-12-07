/** Builds the `DeweeClient` for a connection profile with the right base URL and auth adapter. */
import { callBackground } from '@/protocol/messages';
import type { Profile } from '@/shared/settings';
import { cloudBaseUrl, DeweeClient, gatewayBaseUrl, type AuthAdapter } from './dewee-client';
import { DeweeApiError } from './errors';

export function baseUrlFor(profile: Pick<Profile, 'kind' | 'origin'>): string {
  return profile.kind === 'cloud' ? cloudBaseUrl(profile.origin) : gatewayBaseUrl(profile.origin);
}

/** How long one answer from the service worker serves the requests that start right after it. */
export const AUTH_REUSE_MS = 300;

/**
 * Pages ask the service worker for credentials so Cloud renewal stays single-flight. A panel that
 * opens asks for workspaces, agents and sessions almost at once: those requests share one worker
 * round trip. The header value is held in this adapter's memory only, for `AUTH_REUSE_MS`, and is
 * dropped on any failure and before a renewal after a 401. An adapter serves one profile, so a
 * profile switch never sees another profile's value.
 */
export function pageAuthAdapter(profileId: string, now: () => number = Date.now): AuthAdapter {
  let pending: Promise<string> | null = null;
  let recent: { value: string; at: number } | null = null;
  const forget = () => {
    pending = null;
    recent = null;
  };
  const ask = async (): Promise<string> => {
    const result = await callBackground({ type: 'auth.authorization', profileId });
    if (result.ok && result.authorization) return result.authorization;
    if (result.ok || result.status === 401) throw new DeweeApiError(401, result.ok ? 'not_connected' : result.code, 'Not signed in');
    // A network error during renewal or an unavailable worker is not a sign-out: keep the
    // credential and report a transport failure the caller can retry.
    throw new DeweeApiError(result.status ?? 0, result.code, result.message ?? 'Could not get credentials');
  };
  return {
    authorization() {
      if (recent && now() - recent.at < AUTH_REUSE_MS) return Promise.resolve(recent.value);
      if (pending) return pending;
      const task: Promise<string> = ask().then(
        (value) => {
          if (pending === task) {
            pending = null;
            recent = { value, at: now() };
          }
          return value;
        },
        (error: unknown) => {
          if (pending === task) forget();
          throw error;
        },
      );
      pending = task;
      return task;
    },
    async renew() {
      // The server just refused the value in use: nothing may reuse it.
      forget();
      const result = await callBackground({ type: 'auth.renew', profileId });
      if (result.ok) return true;
      if (result.status === 401) return false;
      // Renewal could not reach the server: report that instead of the 401, so the caller keeps
      // the credential and can retry rather than signing the person out.
      throw new DeweeApiError(result.status ?? 0, result.code, result.message ?? 'Could not renew the session');
    },
  };
}

export function createClient(profile: Pick<Profile, 'kind' | 'origin'>, auth: AuthAdapter, fetchImpl?: typeof fetch): DeweeClient {
  return new DeweeClient({ baseUrl: baseUrlFor(profile), auth, fetch: fetchImpl });
}
