import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  activeProfile,
  defaultSettings,
  loadSettings,
  newProfileId,
  saveSettings,
  SETTINGS_KEY,
  updateSettings,
  withoutProfile,
  withSelectedWorkspace,
  withWorkspaceSelection,
  workspaceSelectionOf,
  type Profile,
  type Settings,
} from '../../../src/shared/settings';

const cloud: Profile = { id: 'p_cloud', name: 'Cloud', kind: 'cloud', origin: 'https://app.example.test', remember: false };
const gateway: Profile = { id: 'p_gw', name: 'Gateway', kind: 'gateway', origin: 'https://gw.example.test', remember: true };

function withProfiles(profiles: Profile[], activeProfileId?: string): Settings {
  return { ...defaultSettings(), profiles, activeProfileId };
}

describe('updateSettings', () => {
  it('applies concurrent updates in order without losing either', async () => {
    await saveSettings(withProfiles([cloud]));
    await Promise.all([
      updateSettings((s) => ({ ...s, profiles: [...s.profiles, gateway] })),
      updateSettings((s) => ({ ...s, activeProfileId: gateway.id })),
    ]);
    expect(await loadSettings()).toMatchObject({ profiles: [cloud, gateway], activeProfileId: gateway.id });
  });
});

describe('loadSettings and saveSettings', () => {
  it('returns the defaults when nothing is stored', async () => {
    expect(await loadSettings()).toEqual(defaultSettings());
    expect(defaultSettings()).toMatchObject({ version: 1, profiles: [], selections: {}, prefs: { theme: 'system', locale: 'auto', showReasoning: false, showToolDetails: false, askOnSelection: false, connectedBrowser: false, adaptiveBrowser: false, pageContext: false, pageContextSites: [] } });
  });

  it('falls back to the defaults when the stored value is corrupt', async () => {
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { profiles: 'not-a-list', prefs: { theme: 'neon' } } });
    expect(await loadSettings()).toEqual(defaultSettings());
  });

  it('round-trips a saved value', async () => {
    const settings: Settings = {
      ...withProfiles([cloud, gateway], 'p_gw'),
      prefs: { theme: 'dark', locale: 'vi', showReasoning: true, showToolDetails: false, askOnSelection: true, connectedBrowser: true, adaptiveBrowser: true, askButtonPosition: 'auto', askInEditable: true, pageContext: true, pageContextSites: ['https://docs.example'], workflowRecorder: true, browserIndicator: 'watch', browserAgentCursor: false, browserHighlightMs: 800 },
    };
    await saveSettings(settings);
    expect(await loadSettings()).toEqual(settings);
  });

  it('falls back to the Minimal indicator and the default highlight time for a stored value it does not know', async () => {
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { prefs: { theme: 'dark', browserIndicator: 'cinema', browserAgentCursor: 'yes', browserHighlightMs: 60_000 } } });
    expect((await loadSettings()).prefs).toMatchObject({ theme: 'dark', browserIndicator: 'minimal', browserAgentCursor: true, browserHighlightMs: 600 });
    for (const browserHighlightMs of [0, 299, 1501, 650.5, '800']) {
      await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { prefs: { browserIndicator: 'watch', browserHighlightMs } } });
      expect((await loadSettings()).prefs).toMatchObject({ browserIndicator: 'watch', browserHighlightMs: 600 });
    }
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { prefs: { browserIndicator: 'watch', browserAgentCursor: false, browserHighlightMs: 1500 } } });
    expect((await loadSettings()).prefs).toMatchObject({ browserIndicator: 'watch', browserAgentCursor: false, browserHighlightMs: 1500 });
  });

  it('keeps stored theme and language and turns the display options off when an older value lacks them', async () => {
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { prefs: { theme: 'dark', locale: 'vi' } } });
    expect((await loadSettings()).prefs).toEqual({ theme: 'dark', locale: 'vi', showReasoning: false, showToolDetails: false, askOnSelection: false, connectedBrowser: false, adaptiveBrowser: false, askButtonPosition: 'auto', askInEditable: false, pageContext: false, pageContextSites: [], workflowRecorder: false, browserIndicator: 'minimal', browserAgentCursor: true, browserHighlightMs: 600 });
  });

  it('defaults a profile without the remember flag to false', async () => {
    const { remember: _remember, ...withoutFlag } = cloud;
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { profiles: [withoutFlag] } });
    expect((await loadSettings()).profiles[0]?.remember).toBe(false);
  });

  it('never persists secret-looking fields on a profile', async () => {
    const leaky = { ...cloud, apiKey: 'test-api-key', accessToken: 'test-access-token' } as Profile;
    await saveSettings(withProfiles([leaky], 'p_cloud'));
    const stored = JSON.stringify(await fakeBrowser.storage.local.get(SETTINGS_KEY));
    expect(stored).not.toContain('test-api-key');
    expect(stored).not.toContain('test-access-token');
    expect(stored).not.toContain('apiKey');
  });

  it('updateSettings applies the change and returns the saved value', async () => {
    await saveSettings(withProfiles([cloud]));
    const next = await updateSettings((current) => ({ ...current, activeProfileId: 'p_cloud' }));
    expect(next.activeProfileId).toBe('p_cloud');
    expect((await loadSettings()).activeProfileId).toBe('p_cloud');
  });
});

describe('active profile and selections', () => {
  it('activeProfile falls back to the first profile when the id is unknown', () => {
    expect(activeProfile(withProfiles([cloud, gateway], 'p_gw'))?.id).toBe('p_gw');
    expect(activeProfile(withProfiles([cloud, gateway], 'missing'))?.id).toBe('p_cloud');
    expect(activeProfile(withProfiles([]))).toBeUndefined();
  });

  it('workspaceSelectionOf returns an empty selection for unknown scopes', () => {
    expect(workspaceSelectionOf(defaultSettings(), 'p_cloud', 'ws_1')).toEqual({ sessions: {} });
  });

  it('withWorkspaceSelection stores the patch under the profile and workspace only', () => {
    const base = withProfiles([cloud, gateway]);
    const next = withWorkspaceSelection(base, 'p_cloud', 'ws_1', (current) => ({
      ...current,
      agentKey: 'super-agent',
      sessions: { 'super-agent': 'agent:super-agent:app:direct:u1-1' },
    }));
    expect(workspaceSelectionOf(next, 'p_cloud', 'ws_1')).toEqual({
      agentKey: 'super-agent',
      sessions: { 'super-agent': 'agent:super-agent:app:direct:u1-1' },
    });
    expect(workspaceSelectionOf(next, 'p_cloud', 'ws_2')).toEqual({ sessions: {} });
    expect(workspaceSelectionOf(next, 'p_gw', 'ws_1')).toEqual({ sessions: {} });
    expect(base.selections).toEqual({});
  });

  it('withSelectedWorkspace records the workspace per profile', () => {
    const next = withSelectedWorkspace(withProfiles([cloud]), 'p_cloud', 'ws_9');
    expect(next.selections.p_cloud?.workspaceId).toBe('ws_9');
    expect(withSelectedWorkspace(next, 'p_cloud', undefined).selections.p_cloud?.workspaceId).toBeUndefined();
  });
});

describe('withoutProfile', () => {
  const seeded = (): Settings => {
    let settings = withProfiles([cloud, gateway], 'p_cloud');
    settings = withSelectedWorkspace(settings, 'p_cloud', 'ws_1');
    settings = withWorkspaceSelection(settings, 'p_cloud', 'ws_1', (c) => ({ ...c, agentKey: 'a1' }));
    settings = withSelectedWorkspace(settings, 'p_gw', 'ws_2');
    return settings;
  };

  it('drops the profile and every remembered selection under it', () => {
    const next = withoutProfile(seeded(), 'p_cloud');
    expect(next.profiles.map((p) => p.id)).toEqual(['p_gw']);
    expect(Object.keys(next.selections)).toEqual(['p_gw']);
    expect(next.selections.p_cloud).toBeUndefined();
  });

  it('moves the active profile to the first remaining one when the active one is removed', () => {
    expect(withoutProfile(seeded(), 'p_cloud').activeProfileId).toBe('p_gw');
  });

  it('keeps the active profile when a different profile is removed', () => {
    expect(withoutProfile(seeded(), 'p_gw').activeProfileId).toBe('p_cloud');
  });

  it('clears the active profile when the last profile is removed', () => {
    expect(withoutProfile(withProfiles([cloud], 'p_cloud'), 'p_cloud').activeProfileId).toBeUndefined();
  });
});

describe('newProfileId', () => {
  it('returns a prefixed, unique identifier', () => {
    const a = newProfileId();
    expect(a).toMatch(/^p_[0-9a-f-]{36}$/);
    expect(newProfileId()).not.toBe(a);
  });
});

describe('stored quick actions', () => {
  const action = { id: 'qa_mine', name: 'Shorten', triggers: ['selection'], output: 'popover', execution: { kind: 'quick_generate', promptTemplate: 'Shorten the text.' } };

  it('stores none by default and offers "Ask Dewee" in text fields only when asked', () => {
    expect(defaultSettings().quickActions).toBeUndefined();
    expect(defaultSettings().prefs.askInEditable).toBe(false);
  });

  it('round-trips saved actions with their defaults filled in', async () => {
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { quickActions: [action], prefs: { askInEditable: true } } });
    const loaded = await loadSettings();
    expect(loaded.prefs.askInEditable).toBe(true);
    expect(loaded.quickActions).toEqual([expect.objectContaining({ id: 'qa_mine', enabled: true, pinned: false, autoReplace: false, siteFilter: { mode: 'all', hosts: [] } })]);
    await saveSettings(loaded);
    expect(await loadSettings()).toEqual(loaded);
  });

  it('drops a corrupt or duplicate action without losing the profiles or the other actions', async () => {
    const corrupt = [action, { ...action, id: 'qa_bad', script: 'alert(1)' }, 'nonsense', { ...action, name: 'Duplicate id' }, { ...action, id: 'qa_two' }];
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { profiles: [cloud, gateway], activeProfileId: 'p_gw', quickActions: corrupt } });
    const loaded = await loadSettings();
    expect(loaded.profiles).toEqual([cloud, gateway]);
    expect(loaded.activeProfileId).toBe('p_gw');
    expect(loaded.quickActions?.map((entry) => [entry.id, entry.name])).toEqual([['qa_mine', 'Shorten'], ['qa_two', 'Shorten']]);
  });

  it('treats a stored value that is not a list as "no changes" and keeps the profiles', async () => {
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { profiles: [cloud], quickActions: { evil: true } } });
    const loaded = await loadSettings();
    expect(loaded.profiles).toEqual([cloud]);
    expect(loaded.quickActions).toBeUndefined();
  });

  it('keeps at most 50 stored actions', async () => {
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { quickActions: Array.from({ length: 60 }, (_, index) => ({ ...action, id: `qa_${index}` })) } });
    expect((await loadSettings()).quickActions).toHaveLength(50);
  });
});
