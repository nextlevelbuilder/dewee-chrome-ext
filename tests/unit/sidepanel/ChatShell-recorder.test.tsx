import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import type { DeweeClient } from '../../../src/api/dewee-client';
import { ChatShell } from '../../../src/sidepanel/ChatShell';
import type { RecorderEvents } from '../../../src/sidepanel/recipes/recorder-session';
import { defaultSettings, type Profile, type Settings } from '../../../src/shared/settings';

const ORIGIN = 'https://shop.example.test';

/** Stands in for the tab's page script and port: the chat only starts it, feeds on it and stops it. */
const { FakeSession, sessions } = vi.hoisted(() => {
  class FakeSession {
    stopped = false;
    constructor(
      readonly tabId: number,
      readonly origin: string,
      readonly events: RecorderEvents,
    ) {
      sessions.push(this);
    }
    start = async () => true;
    stop() {
      if (this.stopped) return;
      this.stopped = true;
      this.events.ended('stopped');
    }
  }
  const sessions: FakeSession[] = [];
  return { FakeSession, sessions };
});
type FakeSession = InstanceType<typeof FakeSession>;

const fake = {
  workspaces: vi.fn(async () => [
    { id: 'ws_1', name: 'One', status: 'active' },
    { id: 'ws_2', name: 'Two', status: 'active' },
  ]),
  agents: vi.fn(async () => ({ agents: [{ key: 'super-agent', name: 'Super Agent', status: 'active', is_super: true }], browser_recipe_versions: [1] })),
  sessions: vi.fn(async () => ({ sessions: [] })),
  history: vi.fn(async () => ({ messages: [], reset: false })),
  status: vi.fn(async () => ({ running: false })),
  actions: vi.fn(async () => []),
  browserRecipes: vi.fn(async () => []),
  saveRecipeDraft: vi.fn(async () => ({ id: 'r_1', status: 'draft' })),
};

vi.mock('../../../src/api/client-factory', () => ({
  createClient: () => fake as unknown as DeweeClient,
  pageAuthAdapter: () => ({}),
}));
vi.mock('../../../src/protocol/messages', () => ({ callBackground: vi.fn(async () => ({ ok: true })) }));
vi.mock('../../../src/sidepanel/components/MessageList', () => ({ MessageList: () => null }));
vi.mock('../../../src/sidepanel/recipes/recorder-session', () => ({ RecorderSession: FakeSession }));

const profile: Profile = { id: 'p_1', name: 'Gateway', kind: 'gateway', origin: 'https://gw.example.com', remember: false };

function Shell() {
  const base = defaultSettings();
  const [settings, setSettings] = useState<Settings>({
    ...base,
    prefs: { ...base.prefs, workflowRecorder: true },
    profiles: [profile],
    activeProfileId: profile.id,
    selections: { [profile.id]: { workspaceId: 'ws_1', workspaces: {} } },
  });
  const update = async (next: (s: Settings) => Settings) => {
    const updated = next(settings);
    setSettings(updated);
    return updated;
  };
  // The Options page writes the preference; the open panel sees the change through its settings.
  const toggleRecorder = () => setSettings((s) => ({ ...s, prefs: { ...s.prefs, workflowRecorder: !s.prefs.workflowRecorder } }));
  return (
    <>
      <button type="button" data-testid="toggle-recorder-pref" onClick={toggleRecorder} />
      <ChatShell profile={profile} settings={settings} update={update} onAuthError={vi.fn()} />
    </>
  );
}

const recorder = () => screen.getByTestId('recorder');

/** Presses Record on the front tab and records one click, as far as the bar showing it. */
async function record(): Promise<FakeSession> {
  render(<Shell />);
  const button = await screen.findByRole('button', { name: 'Record a workflow on shop.example.test' });
  // The render that showed the button finishes its effects before a person can press it; without
  // this the press can land in between on a busy machine, and the recording is ended at once.
  await act(async () => {});
  fireEvent.click(button);
  await waitFor(() => expect(recorder().dataset.state).toBe('recording'));
  const session = sessions.at(-1)!;
  act(() => session.events.step({ action: 'click', locator: { role: 'link', name: 'Invoices', exact: true } }));
  expect(within(recorder()).getByRole('status').textContent).toContain('Recording on shop.example.test: 1 ');
  return session;
}

describe('ChatShell workflow recorder', () => {
  beforeEach(() => {
    sessions.length = 0;
    fake.saveRecipeDraft.mockClear();
    vi.spyOn(fakeBrowser.tabs, 'query').mockResolvedValue([{ id: 7, url: `${ORIGIN}/cart` }] as never);
    fakeBrowser.permissions.request = vi.fn(async () => true) as unknown as typeof fakeBrowser.permissions.request;
  });

  it('ends the recording when the recorder is turned off in the settings, where its Stop button goes away', async () => {
    const session = await record();
    fireEvent.click(screen.getByTestId('toggle-recorder-pref'));
    expect(screen.queryByTestId('recorder')).toBeNull();
    expect(session.stopped).toBe(true);

    // Turned on again, it starts from nothing: the earlier steps are not waiting for review.
    fireEvent.click(screen.getByTestId('toggle-recorder-pref'));
    expect(recorder().dataset.state).toBe('idle');
    expect(sessions).toHaveLength(1);
  });

  it('ends the recording when another workspace is chosen, and offers none of its steps there', async () => {
    const session = await record();
    fireEvent.change(screen.getByTestId('workspace-select'), { target: { value: 'ws_2' } });
    await waitFor(() => expect((screen.getByTestId('workspace-select') as HTMLSelectElement).value).toBe('ws_2'));
    expect(session.stopped).toBe(true);

    // The other workspace serves recipes too: its bar offers a new recording, not the old one's review.
    await waitFor(() => expect(recorder().dataset.state).toBe('idle'));
    expect(screen.queryAllByTestId('recorder-step')).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Save draft' })).toBeNull();
    expect(fake.saveRecipeDraft).not.toHaveBeenCalled();
  });
});
