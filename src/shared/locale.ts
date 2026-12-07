/** The interface language. Kept apart from the message catalog so the service worker can resolve it without loading the UI. */
import type { LocalePref } from './settings';

export type Locale = 'en' | 'vi';

export function resolveLocale(pref: LocalePref, browserLanguage = typeof navigator === 'undefined' ? 'en' : navigator.language): Locale {
  if (pref === 'en' || pref === 'vi') return pref;
  return browserLanguage.toLowerCase().startsWith('vi') ? 'vi' : 'en';
}
