/**
 * Unsent composer text, kept per conversation in `storage.session`: memory-backed, cleared when
 * the browser closes, readable only by extension pages and the service worker. A draft is what the
 * person typed in the chat box and nothing else: the credential form never writes here. It is
 * removed when the message is sent and when the profile's credential is cleared (sign-out, a
 * rejected key, a removed profile).
 */
import { browser } from 'wxt/browser';

const PREFIX = 'composerDraft:';
/** The composer's own limit. */
export const DRAFT_MAX_CHARS = 32_000;

export interface DraftScope {
  profileId: string;
  workspaceId: string;
  agentKey: string;
  /** Absent for a new chat that has no session yet. */
  sessionKey?: string;
}

const profilePrefix = (profileId: string) => `${PREFIX}${encodeURIComponent(profileId)}:`;

/** One key per profile, workspace, agent and session; each part is encoded so no part can spill into the next. */
export function draftKey(scope: DraftScope): string {
  return `${profilePrefix(scope.profileId)}${[scope.workspaceId, scope.agentKey, scope.sessionKey ?? ''].map(encodeURIComponent).join(':')}`;
}

export async function readDraft(key: string): Promise<string> {
  try {
    const value: unknown = (await browser.storage.session.get(key))[key];
    return typeof value === 'string' ? value.slice(0, DRAFT_MAX_CHARS) : '';
  } catch {
    return '';
  }
}

/** Stores the text, or removes the key when there is nothing worth keeping. */
export async function writeDraft(key: string, text: string): Promise<void> {
  try {
    if (text.trim()) await browser.storage.session.set({ [key]: text.slice(0, DRAFT_MAX_CHARS) });
    else await browser.storage.session.remove(key);
  } catch {
    // A draft that cannot be stored is only lost on close; typing must keep working.
  }
}

/** Removes every draft of a profile. */
export async function clearProfileDrafts(profileId: string): Promise<void> {
  try {
    const prefix = profilePrefix(profileId);
    const keys = Object.keys(await browser.storage.session.get(null)).filter((key) => key.startsWith(prefix));
    if (keys.length) await browser.storage.session.remove(keys);
  } catch {
    // Session storage ends with the browser session either way.
  }
}
