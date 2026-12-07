import { narrowForCommand, QGP_OFF, qgpPrefSchema, resolveQgpPolicy } from '@/browser/qgp/policy';
import { defaultSettings, loadSettings, saveSettings, SETTINGS_KEY, withQgpPref } from '@/shared/settings';
import { fakeBrowser } from 'wxt/testing/fake-browser';

describe('resolveQgpPolicy', () => {
  it('is off by default, with no screenshot', () => {
    expect(resolveQgpPolicy({})).toEqual(QGP_OFF);
    expect(resolveQgpPolicy({ connection: { mode: 'inherit', visual: 'inherit' }, workspace: { mode: 'inherit', visual: 'inherit' } })).toEqual(QGP_OFF);
  });

  it('takes the connection’s choice and lets the workspace override it', () => {
    expect(resolveQgpPolicy({ connection: { mode: 'observe' } })).toMatchObject({ activation: 'on', enforcement: 'observe', strategy: 'dom', sources: { activation: 'connection', enforcement: 'connection', strategy: 'default' }, notes: [] });
    expect(resolveQgpPolicy({ connection: { mode: 'observe' }, workspace: { mode: 'enforce' } })).toMatchObject({ activation: 'on', enforcement: 'enforce', sources: { activation: 'workspace' } });
    expect(resolveQgpPolicy({ connection: { mode: 'enforce' }, workspace: { mode: 'inherit' } })).toMatchObject({ enforcement: 'enforce', sources: { enforcement: 'connection' } });
  });

  it('keeps an explicit off, and says it was chosen', () => {
    expect(resolveQgpPolicy({ connection: { mode: 'enforce', visual: 'on' }, workspace: { mode: 'off' } }, true)).toMatchObject({ activation: 'off', strategy: 'dom', sources: { activation: 'workspace' }, notes: ['explicit_off'] });
    expect(resolveQgpPolicy({ connection: { mode: 'off' } }).notes).toEqual(['explicit_off']);
  });

  it('keeps the three axes apart: turning checks on never allows a screenshot', () => {
    expect(resolveQgpPolicy({ connection: { mode: 'enforce' } }, true).strategy).toBe('dom');
    expect(resolveQgpPolicy({ connection: { mode: 'observe', visual: 'on' } }, true)).toMatchObject({ enforcement: 'observe', strategy: 'dom_then_visual', sources: { strategy: 'connection' } });
    expect(resolveQgpPolicy({ connection: { mode: 'observe', visual: 'on' }, workspace: { visual: 'off' } }, true)).toMatchObject({ strategy: 'dom', sources: { strategy: 'workspace' } });
    // Allowing screenshots does not turn checks on.
    expect(resolveQgpPolicy({ connection: { visual: 'on' } }, true)).toMatchObject({ activation: 'off', strategy: 'dom' });
  });

  it('says when a screenshot is allowed but cannot be taken', () => {
    expect(resolveQgpPolicy({ connection: { mode: 'observe', visual: 'on' } }, false).notes).toEqual(['visual_needs_advanced']);
    expect(resolveQgpPolicy({ connection: { mode: 'observe', visual: 'on' } }, true).notes).toEqual([]);
  });
});

describe('narrowForCommand', () => {
  const enforce = resolveQgpPolicy({ connection: { mode: 'enforce', visual: 'on' } }, true);
  const observe = resolveQgpPolicy({ connection: { mode: 'observe' } });

  it('lets a workflow ask for less', () => {
    expect(narrowForCommand(enforce, { enforcement: 'observe', visual: 'if_inconclusive' })).toMatchObject({ enforcement: 'observe', strategy: 'dom_then_visual', sources: { enforcement: 'workflow' } });
    expect(narrowForCommand(enforce, { visual: 'never' })).toMatchObject({ enforcement: 'enforce', strategy: 'dom', sources: { strategy: 'workflow' } });
    // No word about screenshots is not a request for one.
    expect(narrowForCommand(enforce, {}).strategy).toBe('dom');
  });

  it('never lets a workflow ask for more', () => {
    expect(narrowForCommand(observe, { enforcement: 'enforce', visual: 'if_inconclusive' })).toMatchObject({
      activation: 'on',
      enforcement: 'observe',
      strategy: 'dom',
      notes: ['workflow_cannot_raise_enforcement', 'workflow_cannot_grant_visual'],
    });
  });

  it('leaves the person’s policy as it was', () => {
    narrowForCommand(enforce, { enforcement: 'observe', visual: 'never' });
    expect(enforce).toMatchObject({ enforcement: 'enforce', strategy: 'dom_then_visual', sources: { enforcement: 'connection' } });
  });
});

describe('stored action-check preferences', () => {
  const profile = { id: 'p_gw', name: 'Gateway', kind: 'gateway' as const, origin: 'https://gw.example.test', remember: false };

  it('inherits where nothing, or nothing readable, is stored', () => {
    expect(qgpPrefSchema.parse({})).toEqual({ mode: 'inherit', visual: 'inherit' });
    expect(qgpPrefSchema.parse({ mode: 'always', visual: 'yes' })).toEqual({ mode: 'inherit', visual: 'inherit' });
  });

  it('is kept per connection and per workspace, and survives a save', async () => {
    let settings: ReturnType<typeof defaultSettings> = { ...defaultSettings(), profiles: [profile], activeProfileId: profile.id };
    settings = withQgpPref(settings, profile.id, undefined, { mode: 'observe' });
    settings = withQgpPref(settings, profile.id, 'ws-1', { mode: 'off' });
    settings = withQgpPref(settings, profile.id, 'ws-1', { visual: 'on' });
    await saveSettings(settings);
    const stored = await loadSettings();
    expect(stored.selections[profile.id]?.qgp).toEqual({ mode: 'observe', visual: 'inherit' });
    expect(stored.selections[profile.id]?.workspaces['ws-1']?.qgp).toEqual({ mode: 'off', visual: 'on' });
    expect(stored.selections[profile.id]?.workspaces['ws-2']?.qgp).toBeUndefined();
  });

  it('reads settings written before action checks existed, and ones with a damaged entry', async () => {
    const base = { ...defaultSettings(), profiles: [profile], activeProfileId: profile.id, selections: { [profile.id]: { workspaceId: 'ws-1', workspaces: { 'ws-1': { sessions: {} } } } } };
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: base });
    expect((await loadSettings()).selections[profile.id]).toEqual({ workspaceId: 'ws-1', workspaces: { 'ws-1': { sessions: {} } } });
    await fakeBrowser.storage.local.set({ [SETTINGS_KEY]: { ...base, selections: { [profile.id]: { workspaceId: 'ws-1', qgp: 'on', workspaces: { 'ws-1': { sessions: {}, qgp: 7 } } } } } });
    const damaged = await loadSettings();
    // The profile and the selection are kept; the unreadable choice is as if it was never made.
    expect(damaged.profiles).toHaveLength(1);
    expect(damaged.selections[profile.id]?.workspaceId).toBe('ws-1');
    expect(resolveQgpPolicy({ connection: damaged.selections[profile.id]?.qgp, workspace: damaged.selections[profile.id]?.workspaces['ws-1']?.qgp })).toEqual(QGP_OFF);
  });
});
