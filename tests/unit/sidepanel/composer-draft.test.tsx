import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { draftKey } from '../../../src/chat/composer-drafts';
import { Composer } from '../../../src/sidepanel/components/Composer';

const scope = { profileId: 'p1', workspaceId: 'ws_1', agentKey: 'super-agent' };
const NEW_CHAT = draftKey(scope);
const S1 = draftKey({ ...scope, sessionKey: 's1' });
const S2 = draftKey({ ...scope, sessionKey: 's2' });

const stored = async (key: string) => (await fakeBrowser.storage.session.get(key))[key];
const input = () => screen.getByRole('textbox') as HTMLTextAreaElement;

function renderComposer(key: string | undefined, onSend: (text: string) => boolean | void = () => true) {
  const props = { agentName: 'Super Agent', busy: false, onSend, onStop: vi.fn() };
  const view = render(<Composer {...props} draftKey={key} />);
  return { ...view, switchTo: (next: string | undefined, continuesFrom?: string) => view.rerender(<Composer {...props} draftKey={next} draftContinuesFrom={continuesFrom} />) };
}

describe('Composer draft persistence', () => {
  it('restores the unsent text when the panel opens again', async () => {
    const first = renderComposer(S1);
    fireEvent.change(input(), { target: { value: 'half a question' } });
    // Closing the panel flushes at once, without waiting for the save delay.
    first.unmount();
    await waitFor(async () => expect(await stored(S1)).toBe('half a question'));

    renderComposer(S1);
    await waitFor(() => expect(input().value).toBe('half a question'));
  });

  it('saves shortly after typing stops', async () => {
    renderComposer(S1);
    fireEvent.change(input(), { target: { value: 'typed' } });
    expect(await stored(S1)).toBeUndefined();
    await waitFor(async () => expect(await stored(S1)).toBe('typed'), { timeout: 2000 });
  });

  it('keeps each conversation its own text', async () => {
    await fakeBrowser.storage.session.set({ [S2]: 'for the second' });
    const view = renderComposer(S1);
    fireEvent.change(input(), { target: { value: 'for the first' } });

    view.switchTo(S2);
    expect(input().value).toBe('');
    await waitFor(() => expect(input().value).toBe('for the second'));
    expect(await stored(S1)).toBe('for the first');

    view.switchTo(S1);
    await waitFor(() => expect(input().value).toBe('for the first'));
    expect(await stored(S2)).toBe('for the second');
  });

  it('keeps the text in the box when a new chat receives its session key, and moves the stored draft', async () => {
    const view = renderComposer(NEW_CHAT);
    fireEvent.change(input(), { target: { value: 'a follow-up while it answers' } });
    view.switchTo(S1, NEW_CHAT);
    expect(input().value).toBe('a follow-up while it answers');
    await waitFor(async () => expect(await stored(S1)).toBe('a follow-up while it answers'));
    expect(await stored(NEW_CHAT)).toBeUndefined();
  });

  it('carries nothing into that conversation when the person comes back to it from another one', async () => {
    const OTHER_AGENT = draftKey({ ...scope, agentKey: 'helper' });
    const view = renderComposer(NEW_CHAT);
    // The new chat got its session; from now on the shell keeps naming the key it continued from.
    view.switchTo(S1, NEW_CHAT);
    view.switchTo(OTHER_AGENT);
    fireEvent.change(input(), { target: { value: 'for the other agent' } });

    view.switchTo(S1, NEW_CHAT);
    expect(input().value).toBe('');
    await waitFor(async () => expect(await stored(OTHER_AGENT)).toBe('for the other agent'));
    expect(await stored(S1)).toBeUndefined();

    view.switchTo(OTHER_AGENT);
    await waitFor(() => expect(input().value).toBe('for the other agent'));
  });

  it('removes the draft once the message is sent, and keeps it when the send is refused', async () => {
    await fakeBrowser.storage.session.set({ [S1]: 'ready to send' });
    const onSend = vi.fn<(text: string) => boolean>(() => false);
    renderComposer(S1, onSend);
    await waitFor(() => expect(input().value).toBe('ready to send'));

    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(onSend).toHaveBeenCalledWith('ready to send');
    expect(input().value).toBe('ready to send');
    expect(await stored(S1)).toBe('ready to send');

    onSend.mockReturnValue(true);
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(input().value).toBe('');
    await waitFor(async () => expect(await stored(S1)).toBeUndefined());
  });

  it('does not let a stored draft overwrite text typed before it loaded', async () => {
    await fakeBrowser.storage.session.set({ [S1]: 'older draft' });
    renderComposer(S1);
    fireEvent.change(input(), { target: { value: 'typed first' } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(input().value).toBe('typed first');
  });

  it('writes nothing without a draft key', async () => {
    const view = renderComposer(undefined);
    fireEvent.change(input(), { target: { value: 'memory only' } });
    view.unmount();
    expect(await fakeBrowser.storage.session.get(null)).toEqual({});
  });
});
