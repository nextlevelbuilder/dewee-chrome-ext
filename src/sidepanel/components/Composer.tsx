/** Message composer. Enter sends, Shift+Enter adds a line, Escape stops a running reply. */
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { DRAFT_MAX_CHARS } from '@/chat/composer-drafts';
import { useI18n } from '@/shared/i18n';
import { IconArrowUp, IconStop } from '@/shared/icons';
import { useComposerDraft } from '../use-composer-draft';

/** Tallest the box grows before it scrolls, in pixels. */
const MAX_HEIGHT = 200;

export const Composer = forwardRef<
  HTMLTextAreaElement,
  {
    agentName: string;
    busy: boolean;
    disabled?: boolean;
    /** Text to put in the box once per id (an "Ask Dewee" quote); never sent without the person pressing Send. */
    draft?: { id: string; text: string } | null;
    /** Called once the draft is in the box, so a remounted composer does not add it again. */
    onDraftTaken?(id: string): void;
    /** Where the unsent text is kept for this conversation; absent keeps it in memory only. */
    draftKey?: string;
    /** The key this conversation had as a new chat: text typed under it stays in the box when the session key arrives. */
    draftContinuesFrom?: string;
    /** False when the send was refused locally and nothing left; the text is then kept. */
    onSend(text: string): boolean | void;
    onStop(): void;
    /** Quick actions shown above the box (for example sharing the front tab). */
    tools?: React.ReactNode;
    /** The message box got focus (the person is about to write). */
    onFocus?(): void;
    /** Recipes of the site in front, offered while the text is a lone `/word`. Choosing one only writes it into the box. */
    shortcuts?: ReadonlyArray<{ shortcut: string; name: string }>;
  }
>(
  function Composer({ agentName, busy, disabled, draft, onDraftTaken, draftKey, draftContinuesFrom, onSend, onStop, tools, onFocus, shortcuts }, ref) {
    const { t } = useI18n();
    const { text, setText, clear } = useComposerDraft(draftKey, draftContinuesFrom);
    // A new draft goes above whatever is already typed, so nothing the person wrote is lost.
    const [draftId, setDraftId] = useState<string>();
    if (draft && draft.id !== draftId) {
      setDraftId(draft.id);
      setText((current) => (current.trim() ? `${draft.text}${current}` : draft.text));
    }
    const inputRef = useRef<HTMLTextAreaElement>(null);
    useImperativeHandle(ref, () => inputRef.current as HTMLTextAreaElement);

    // Grow with the content, up to MAX_HEIGHT; shrink back when the text is sent or cleared.
    useLayoutEffect(() => {
      const el = inputRef.current;
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
    }, [text]);

    // Put the caret after the quote so the person can type the question straight away.
    useLayoutEffect(() => {
      const el = inputRef.current;
      if (!draftId) return;
      onDraftTaken?.(draftId);
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
      el.scrollTop = el.scrollHeight;
      // Only a new draft id should run this.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [draftId]);

    // Send and Stop are different buttons, and the box is disabled while a conversation loads; both
    // drop focus to the page. Put it back in the box once it can take focus again.
    const locked = busy || Boolean(disabled);
    const wasState = useRef({ busy, locked });
    useEffect(() => {
      const prev = wasState.current;
      wasState.current = { busy, locked };
      const changed = prev.busy !== busy || (prev.locked && !locked);
      if (changed && !disabled && document.activeElement === document.body) inputRef.current?.focus({ preventScroll: true });
    }, [busy, locked, disabled]);

    const typed = /^\/([a-z0-9-]*)$/.exec(text);
    const offered = typed && shortcuts ? shortcuts.filter((entry) => entry.shortcut.startsWith(typed[1] ?? '')).slice(0, 8) : [];

    function submit() {
      const value = text.trim();
      if (!value || busy || disabled) return;
      if (onSend(value) === false) return;
      clear();
    }

    return (
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        {tools}
        {offered.length ? (
          <ul className="composer-shortcuts" aria-label={t('recipes.shortcuts')} data-testid="recipe-shortcuts">
            {offered.map((entry) => (
              <li key={entry.shortcut}>
                <button
                  type="button"
                  className="composer-shortcut"
                  onClick={() => {
                    // Written into the box only: the person still presses Send.
                    setText(`/${entry.shortcut} `);
                    inputRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <code>/{entry.shortcut}</code>
                  <span className="muted small truncate">{entry.name}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="composer-box">
          <textarea
            ref={inputRef}
            className="composer-input"
            rows={1}
            maxLength={DRAFT_MAX_CHARS}
            value={text}
            disabled={disabled}
            placeholder={t('chat.placeholder', { agent: agentName })}
            aria-label={t('chat.placeholder', { agent: agentName })}
            aria-describedby="composer-hint"
            onChange={(event) => setText(event.target.value)}
            onFocus={onFocus}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                submit();
              } else if (event.key === 'Escape' && busy) {
                event.preventDefault();
                onStop();
              }
            }}
          />
          {busy ? (
            <button type="button" className="composer-action stop" aria-label={t('chat.stop')} title={`${t('chat.stop')} (Esc)`} onClick={onStop}>
              <IconStop size={14} />
            </button>
          ) : (
            <button type="submit" className="composer-action" aria-label={t('chat.send')} title={t('chat.send')} disabled={disabled || !text.trim()}>
              <IconArrowUp size={16} />
            </button>
          )}
        </div>
        <span id="composer-hint" className="composer-hint">
          {t('chat.composerHint')}
        </span>
      </form>
    );
  },
);
