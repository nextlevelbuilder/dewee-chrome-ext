import { ADVANCED_BUILD, BASE_PERMISSIONS, deviceCapabilities, devKeyFromEnv, manifestKeyFor, permissionsFor, profileFromEnv } from '@/shared/build-profile';
import pinned from '../../../extension-public-key.json';

describe('build profiles', () => {
  it('defaults to Standard and refuses an unknown profile', () => {
    expect(profileFromEnv(undefined)).toBe('standard');
    expect(profileFromEnv('')).toBe('standard');
    expect(profileFromEnv(' Advanced ')).toBe('advanced');
    expect(() => profileFromEnv('pro')).toThrow(/Unknown DEWEE_PROFILE/);
  });

  it('asks for exactly these permissions: a new one is a new install warning to decide on', () => {
    expect([...BASE_PERMISSIONS]).toEqual(['sidePanel', 'storage', 'identity', 'alarms', 'scripting', 'activeTab', 'tabGroups', 'contextMenus', 'declarativeNetRequest']);
    // Blocking needs neither of these, and each would widen what the extension can see or do.
    for (const profile of ['standard', 'advanced'] as const) {
      for (const permission of ['declarativeNetRequestWithHostAccess', 'declarativeNetRequestFeedback', 'webRequest', 'webNavigation', 'tabs', '<all_urls>']) expect(permissionsFor(profile)).not.toContain(permission);
    }
  });

  it('gives Standard no debugger permission, and Advanced exactly one more', () => {
    expect(permissionsFor('standard')).not.toContain('debugger');
    expect(permissionsFor('standard')).toEqual([...BASE_PERMISSIONS]);
    expect(permissionsFor('advanced')).toEqual([...BASE_PERMISSIONS, 'debugger']);
  });

  it('announces advanced only from an Advanced build with the debugger on', () => {
    expect(deviceCapabilities(false, true)).toEqual(['standard']);
    expect(deviceCapabilities(true, false)).toEqual(['standard']);
    expect(deviceCapabilities(true, true)).toEqual(['standard', 'advanced']);
  });

  it('runs the unit tests as the profile they were started for (Standard unless DEWEE_PROFILE says otherwise)', () => {
    expect(ADVANCED_BUILD).toBe(profileFromEnv(process.env.DEWEE_PROFILE) === 'advanced');
  });

  describe('manifest key', () => {
    const pinnedKey = pinned.key;
    const ownKey = `${'B'.repeat(390)}==`;
    const base = { store: false, pinnedKey, devKeyRequested: false, devKey: undefined } as const;

    it('ships every sideload build with the pinned key and the store build with none', () => {
      expect(manifestKeyFor({ ...base, profile: 'standard' })).toBe(pinnedKey);
      expect(manifestKeyFor({ ...base, profile: 'advanced' })).toBe(pinnedKey);
      expect(manifestKeyFor({ ...base, profile: 'standard', store: true })).toBeUndefined();
    });

    it('ignores a development key file nobody asked for', () => {
      expect(manifestKeyFor({ ...base, profile: 'advanced', devKey: ownKey })).toBe(pinnedKey);
    });

    it('gives the unpacked Advanced build the developer\'s own key only when asked', () => {
      expect(manifestKeyFor({ ...base, profile: 'advanced', devKeyRequested: true, devKey: ownKey })).toBe(ownKey);
    });

    it('refuses the development key for Standard, for a store build, without a usable file, or with the pinned key', () => {
      const asked = { ...base, devKeyRequested: true, devKey: ownKey };
      expect(() => manifestKeyFor({ ...asked, profile: 'standard' })).toThrow(/unpacked Advanced build only/);
      expect(() => manifestKeyFor({ ...asked, profile: 'advanced', store: true })).toThrow(/unpacked Advanced build only/);
      expect(() => manifestKeyFor({ ...asked, profile: 'advanced', devKey: undefined })).toThrow(/extension-advanced-dev-key\.json/);
      expect(() => manifestKeyFor({ ...asked, profile: 'advanced', devKey: 'not a key' })).toThrow(/base64 public key/);
      expect(() => manifestKeyFor({ ...asked, profile: 'advanced', devKey: pinnedKey })).toThrow(/must be your own/);
    });

    it('reads the opt-in flag strictly', () => {
      expect(devKeyFromEnv(undefined)).toBe(false);
      expect(devKeyFromEnv('')).toBe(false);
      expect(devKeyFromEnv('0')).toBe(false);
      expect(devKeyFromEnv(' 1 ')).toBe(true);
      expect(() => devKeyFromEnv('yes')).toThrow(/Unknown DEWEE_ADVANCED_DEV_KEY/);
    });
  });
});
