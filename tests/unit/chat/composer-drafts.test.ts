import { fakeBrowser } from 'wxt/testing/fake-browser';
import { clearCredential, writeCredential } from '../../../src/auth/credential-store';
import { clearProfileDrafts, DRAFT_MAX_CHARS, draftKey, readDraft, writeDraft } from '../../../src/chat/composer-drafts';

const scope = { profileId: 'p1', workspaceId: 'ws_1', agentKey: 'super-agent', sessionKey: 's1' };
const sessionKeys = async () => Object.keys(await fakeBrowser.storage.session.get(null));

describe('draftKey', () => {
  it('is distinct per profile, workspace, agent and session', () => {
    const keys = [
      draftKey(scope),
      draftKey({ ...scope, profileId: 'p2' }),
      draftKey({ ...scope, workspaceId: 'ws_2' }),
      draftKey({ ...scope, agentKey: 'helper' }),
      draftKey({ ...scope, sessionKey: 's2' }),
      draftKey({ ...scope, sessionKey: undefined }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('keeps a separator inside one part from reaching the next', () => {
    expect(draftKey({ ...scope, workspaceId: 'a:b', agentKey: 'c' })).not.toBe(draftKey({ ...scope, workspaceId: 'a', agentKey: 'b:c' }));
  });
});

describe('composer drafts', () => {
  it('keeps the text in session storage only', async () => {
    const key = draftKey(scope);
    await writeDraft(key, 'half a question');
    expect(await readDraft(key)).toBe('half a question');
    expect((await fakeBrowser.storage.session.get(key))[key]).toBe('half a question');
    expect(await fakeBrowser.storage.local.get(null)).toEqual({});
    expect(await fakeBrowser.storage.sync.get(null)).toEqual({});
  });

  it('removes the key when the text is empty or only spaces', async () => {
    const key = draftKey(scope);
    await writeDraft(key, 'text');
    await writeDraft(key, '   \n');
    expect(await sessionKeys()).toEqual([]);
    expect(await readDraft(key)).toBe('');
  });

  it('bounds what is stored and ignores a stored value that is not text', async () => {
    const key = draftKey(scope);
    await writeDraft(key, 'x'.repeat(DRAFT_MAX_CHARS + 10));
    expect(await readDraft(key)).toHaveLength(DRAFT_MAX_CHARS);
    await fakeBrowser.storage.session.set({ [key]: { text: 'not a string' } });
    expect(await readDraft(key)).toBe('');
  });

  it('removes every draft of one profile and leaves the others', async () => {
    await writeDraft(draftKey(scope), 'one');
    await writeDraft(draftKey({ ...scope, sessionKey: undefined }), 'two');
    const other = draftKey({ ...scope, profileId: 'p10' });
    await writeDraft(other, 'kept');
    await clearProfileDrafts('p1');
    expect(await sessionKeys()).toEqual([other]);
  });

  it('is cleared with the profile credential (sign-out, a rejected key, a removed profile)', async () => {
    await writeCredential('p1', { kind: 'api_key', apiKey: 'test-api-key' }, false);
    await writeDraft(draftKey(scope), 'unsent');
    await clearCredential('p1');
    expect(await sessionKeys()).toEqual([]);
  });
});
