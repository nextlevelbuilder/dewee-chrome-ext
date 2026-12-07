/**
 * The composer's text, restored from and saved to the conversation's draft (see
 * `chat/composer-drafts.ts`). Switching conversation saves the text under the conversation it was
 * typed in and loads the other one's. When a new chat receives its session key the text stays in
 * the box and moves to the new key, since it is the same conversation.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { readDraft, writeDraft } from '@/chat/composer-drafts';

const SAVE_DELAY_MS = 250;

export interface ComposerDraft {
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  /** Empties the box and removes the stored draft at once (the message was sent). */
  clear(): void;
}

/**
 * `draftKey` undefined keeps the text in memory only. `continuesFrom` is the key this conversation
 * had before it received its session (the new chat of the same profile, workspace and agent). The
 * text stays in the box only when the key changes from exactly that one, so coming back to the
 * conversation later from any other one is an ordinary switch.
 */
export function useComposerDraft(draftKey: string | undefined, continuesFrom?: string): ComposerDraft {
  const [text, setText] = useState('');
  const current = useRef({ key: draftKey, text: '', saved: '' });
  // A switch to another conversation empties the box in the same render; the effect below still
  // sees the old text in the ref and saves it under the conversation it was typed in.
  const [shownKey, setShownKey] = useState(draftKey);
  if (shownKey !== draftKey) {
    setShownKey(draftKey);
    if (continuesFrom === undefined || shownKey !== continuesFrom) setText('');
  }
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const { key, text: value, saved } = current.current;
    if (!key || value === saved) return;
    current.current.saved = value;
    void writeDraft(key, value);
  }, []);

  // A conversation switch: save under the old key, then load the new one.
  useEffect(() => {
    const previous = current.current.key;
    if (previous === draftKey) return;
    if (continuesFrom !== undefined && previous === continuesFrom) {
      const value = current.current.text;
      if (previous) void writeDraft(previous, '');
      current.current = { key: draftKey, text: value, saved: '' };
      flush();
      return;
    }
    flush();
    current.current = { key: draftKey, text: '', saved: '' };
  }, [draftKey, continuesFrom, flush]);

  // After the switch effect, so that one still reads the text of the previous conversation.
  useEffect(() => {
    current.current.text = text;
  }, [text]);

  // Load the stored draft; text typed before it arrives wins.
  useEffect(() => {
    if (!draftKey) return;
    let live = true;
    void readDraft(draftKey).then((stored) => {
      if (!live || !stored || current.current.key !== draftKey) return;
      setText((typed) => {
        if (typed) return typed;
        current.current.saved = stored;
        return stored;
      });
    });
    return () => {
      live = false;
    };
  }, [draftKey]);

  // Save shortly after the last keystroke, and at once when the panel is hidden or closed.
  useEffect(() => {
    if (!current.current.key || text === current.current.saved) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, SAVE_DELAY_MS);
  }, [text, flush]);
  useEffect(() => {
    const onHide = () => flush();
    window.addEventListener('pagehide', onHide);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      document.removeEventListener('visibilitychange', onHide);
      flush();
    };
  }, [flush]);

  const clear = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    setText('');
    const { key } = current.current;
    current.current.text = '';
    current.current.saved = '';
    if (key) void writeDraft(key, '');
  }, []);

  return { text, setText, clear };
}
