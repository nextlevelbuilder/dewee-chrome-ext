/** Which tabs the session keeps inside their grant: every tab an agent may act in right now, and no other. */
import type { ControlState } from '@/browser/policy';
import type { Grant } from '@/browser/protocol';
import { SessionContext } from '@/browser/session/context';
import { AGENT_ID, grant, GRANT_ID, NOW, ORIGIN } from './fixtures';

const SHARED_GRANT_ID = '77777777-7777-4777-8777-777777777777';
const SHARED = 's_AAAAAAAAAAAAAAAAAAAAAA';
const DOCS = 'https://docs.example.test';

function setup() {
  let now = NOW;
  const control: { state: ControlState } = { state: 'active' };
  const live = new Map<string, Grant>([
    [GRANT_ID, grant({ origins: [ORIGIN, DOCS] })],
    [SHARED_GRANT_ID, grant({ grant_id: SHARED_GRANT_ID, tab: SHARED })],
  ]);
  const s = new SessionContext({ fence: { getSessionRules: async () => [], updateSessionRules: async () => undefined } }, () => now);
  Object.assign(s, { control, grants: { live } });
  s.tabs.add(7, GRANT_ID, AGENT_ID);
  s.tabs.add(9, SHARED_GRANT_ID, AGENT_ID, { handle: SHARED, shared: true });
  return { s, control, live, fenced: () => Object.fromEntries(s.fencedTabs()), setNow: (at: number) => (now = at) };
}

describe('the tabs the navigation fence holds', () => {
  it('holds a tab the agent opened to all origins of its grant, and leaves an idle shared tab to the person', () => {
    const t = setup();
    expect(t.fenced()).toEqual({ 7: [ORIGIN, DOCS] });
  });

  it('holds a shared tab only while a command that can act runs in it', () => {
    const t = setup();
    t.s.tabs.lease(SHARED);
    expect(t.fenced()).toEqual({ 7: [ORIGIN, DOCS] });
    t.s.tabs.release(SHARED);

    t.s.tabs.lease(SHARED, true);
    expect(t.fenced()).toEqual({ 7: [ORIGIN, DOCS], 9: [ORIGIN] });
    t.s.tabs.release(SHARED);
    expect(t.fenced()).toEqual({ 7: [ORIGIN, DOCS] });
  });

  it.each(['paused', 'stopped'] as const)('holds nothing while control is %s', (state) => {
    const t = setup();
    t.s.tabs.lease(SHARED, true);
    t.control.state = state;
    expect(t.fenced()).toEqual({});
  });

  it('lets a tab go when its grant expired, was dropped, or the tab closed', () => {
    const t = setup();
    t.setNow(NOW + 3_600_001);
    expect(t.fenced()).toEqual({});
    t.setNow(NOW);

    t.live.delete(GRANT_ID);
    expect(t.fenced()).toEqual({});
    t.live.set(GRANT_ID, grant());
    expect(t.fenced()).toEqual({ 7: [ORIGIN] });

    t.s.tabs.markClosed(7);
    expect(t.fenced()).toEqual({});
  });

  it('forgets that a command was acting when the tab is released, closed or its grant dropped', () => {
    const t = setup();
    t.s.tabs.lease(SHARED, true);
    t.s.tabs.releaseGrant(SHARED_GRANT_ID);
    expect(t.s.tabs.isActing(SHARED)).toBe(false);
    t.s.tabs.lease('t1', true);
    t.s.tabs.markClosed(7);
    expect(t.s.tabs.isActing('t1')).toBe(false);
    t.s.tabs.lease('t1', true);
    t.s.tabs.clear();
    expect(t.s.tabs.isActing('t1')).toBe(false);
  });
});
