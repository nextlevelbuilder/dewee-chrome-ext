/** Conversation transcript: sanitized Markdown, tool activity, inline cards and error recovery. */
import { isPageContextReason } from '@/protocol/page-context';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage, ChatState, ToolActivity } from '@/chat/chat-state';
import { looseCards } from '@/chat/chat-state';
import { formatBytes, mediaLink, mediaName } from '@/chat/media';
import { formatToolText } from '@/chat/tool-detail';
import { ActionCard } from '@/credentials/ActionCard';
import type { RespondFn } from '@/credentials/respond-types';
import { chatErrorText, hasMessage, useI18n } from '@/shared/i18n';
import { BrandMark, IconArrowDown } from '@/shared/icons';
import { renderMarkdown } from '@/shared/markdown';
import type { MediaItem } from '@/protocol/chat-events';
import type { UiActionCard } from '@/protocol/ui-action';
import { useThrottledText } from './use-throttled-text';

/** Closer than this to the end, the transcript follows new content. */
export const NEAR_BOTTOM_PX = 80;

const Markdown = memo(function Markdown({ text }: { text: string }) {
  // Sanitized by DOMPurify in renderMarkdown; agent HTML never reaches the DOM unsanitized.
  return <div className="markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />;
});

/** Optional detail the user turned on in Settings. */
export interface ChatDisplay {
  reasoning: boolean;
  toolDetails: boolean;
}

function DetailBlock({ label, text, error }: { label: string; text?: string; error?: boolean }) {
  if (!text) return null;
  return (
    <div className="detail-block">
      <span className="detail-label">{label}</span>
      {/* Plain text only: tool and model output never render as HTML. */}
      <pre className={error ? 'detail-text detail-error' : 'detail-text'}>{text}</pre>
    </div>
  );
}

function ToolItem({ tool, details }: { tool: ToolActivity; details: boolean }) {
  const { t } = useI18n();
  const label = (
    <>
      <span className="tool-dot" aria-hidden="true" />
      {t(tool.state === 'running' ? 'chat.tool.running' : tool.state === 'error' ? 'chat.tool.error' : 'chat.tool.done', { name: tool.name })}
      {tool.viaAgent ? <span className="muted"> · {t('chat.viaAgent', { agent: tool.viaAgent })}</span> : null}
    </>
  );
  const hasDetail = details && Boolean(tool.input || tool.output || tool.error);
  return (
    <li className={`tool tool-${tool.state}${hasDetail ? ' tool-expandable' : ''}`}>
      {hasDetail ? (
        <details className="tool-detail">
          <summary>{label}</summary>
          <DetailBlock label={t('chat.tool.input')} text={tool.input} />
          <DetailBlock label={t('chat.tool.output')} text={tool.output} />
          <DetailBlock label={t('chat.tool.errorDetail')} text={tool.error} error />
        </details>
      ) : (
        label
      )}
    </li>
  );
}

/** What a failed message can do next: send again, reload the conversation or show the conversation list. */
interface Recovery {
  onRetry(message: ChatMessage): void;
  onReload(): void;
  onShowSessions(): void;
}

function MessageError({ message, onRetry, onReload, onShowSessions }: { message: ChatMessage } & Recovery) {
  const { t } = useI18n();
  const error = message.error;
  if (!error) return null;
  const recoveryKey = error.action ? `recovery.${error.action}` : '';
  const text = hasMessage(recoveryKey) ? t(recoveryKey) : chatErrorText(t, error);
  return (
    <div className="notice notice-error message-error" role="alert">
      <span>{text}</span>
      {message.retryText || message.retryContinuation ? (
        <button type="button" className="btn small" onClick={() => onRetry(message)}>
          {t(message.retryContinuation ? 'chat.continue' : isPageContextReason(error.code) ? 'pageContext.sendWithout' : 'chat.retryMessage')}
        </button>
      ) : message.recover === 'reload' ? (
        <button type="button" className="btn small" onClick={onReload}>
          {t('chat.reloadConversation')}
        </button>
      ) : message.recover === 'sessions' ? (
        <button type="button" className="btn small" onClick={onShowSessions}>
          {t('chat.showConversations')}
        </button>
      ) : null}
    </div>
  );
}

/** Files a reply produced: name, type and size as text. Nothing is fetched or previewed. */
function MediaList({ media, filesOrigin }: { media: MediaItem[]; filesOrigin?: string }) {
  const { t } = useI18n();
  return (
    <ul className="media-list" aria-label={t('chat.media.title')} data-testid="message-media">
      {media.map((item, index) => {
        const name = mediaName(item) || t('chat.media.file');
        const href = mediaLink(item, filesOrigin);
        const meta = [item.contentType, formatBytes(item.size)].filter(Boolean).join(' · ');
        return (
          <li key={`${index}-${name}`} className="media-item">
            <span className="media-name truncate">{name}</span>
            {meta ? <span className="muted small media-meta">{meta}</span> : null}
            {href ? (
              <a className="link small" href={href} target="_blank" rel="noopener noreferrer nofollow" download aria-label={t('chat.media.downloadNamed', { name })}>
                {t('chat.media.download')}
              </a>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function MessageItem({
  message,
  text,
  cards,
  respond,
  deweeUrl,
  display,
  filesOrigin,
  ...recovery
}: {
  message: ChatMessage;
  /** The reply text to render: the message's content, or its throttled copy while it streams. */
  text: string;
  cards: UiActionCard[];
  respond: RespondFn;
  deweeUrl?: string;
  display: ChatDisplay;
  filesOrigin?: string;
} & Recovery) {
  const { t } = useI18n();
  const own = cards.filter((c) => message.cardIds?.includes(c.id));
  const reasoning = useMemo(() => (display.reasoning ? formatToolText(message.thinking) : undefined), [display.reasoning, message.thinking]);
  return (
    <li className={`message message-${message.role}`} aria-busy={message.streaming || undefined}>
      {message.tools?.length ? (
        <ul className="tool-list" aria-label="tools">
          {message.tools.map((tool) => (
            <ToolItem key={tool.id} tool={tool} details={display.toolDetails} />
          ))}
        </ul>
      ) : null}
      {display.reasoning && reasoning ? (
        <details className="reasoning">
          <summary>{message.streaming && !message.content ? `${t('chat.thinking')}…` : t('chat.reasoning')}</summary>
          <pre className="detail-text">{reasoning}</pre>
        </details>
      ) : message.thinking && message.streaming && !message.content ? (
        <p className="muted small thinking">{t('chat.thinking')}…</p>
      ) : null}
      {message.streaming && message.activity ? (
        <p className="muted small thinking" role="status" data-testid="message-activity">
          {t(`chat.activity.${message.activity}`)}…
        </p>
      ) : null}
      {message.role === 'assistant' ? (
        text ? (
          <Markdown text={text} />
        ) : message.streaming ? (
          <span className="typing" role="img" aria-label={t('app.loading')}>
            <span />
            <span />
            <span />
          </span>
        ) : null
      ) : (
        <p className="plain">{message.content}</p>
      )}
      {message.page ? (
        <p className="muted small page-attached" title={message.page.title}>
          {t('pageContext.sentWith', { host: message.page.host })}
        </p>
      ) : null}
      {own.map((card) => (
        <ActionCard key={card.id} card={card} respond={respond} deweeUrl={deweeUrl} />
      ))}
      {message.media?.length ? <MediaList media={message.media} filesOrigin={filesOrigin} /> : null}
      {message.stopped ? (
        <p className="muted small" data-testid={message.stoppedBeforeReply ? 'message-stopped-turn' : undefined}>
          {t(message.stoppedBeforeReply ? 'chat.stoppedBeforeReply' : 'chat.stopped')}
        </p>
      ) : null}
      <MessageError message={message} {...recovery} />
    </li>
  );
}

export function MessageList({
  state,
  agentName,
  respond,
  deweeUrl,
  onRetry,
  onLoadOlder,
  onReload,
  onShowSessions,
  display = { reasoning: false, toolDetails: false },
  filesOrigin,
}: {
  state: ChatState;
  agentName: string;
  respond: RespondFn;
  deweeUrl?: string;
  display?: ChatDisplay;
  /** Origin whose signed file route may be linked for a reply's files (a self-hosted Gateway); none means text only. */
  filesOrigin?: string;
  onLoadOlder(): void;
} & Recovery) {
  const { t } = useI18n();
  const endRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  // "Send again", "Continue" and "Reload" remove their own button, so focus moves to the
  // conversation instead of falling back to the page.
  const retry = (message: ChatMessage) => {
    logRef.current?.focus();
    onRetry(message);
  };
  const reload = () => {
    logRef.current?.focus();
    onReload();
  };
  const last = state.messages.at(-1);
  const lastText = useThrottledText(last?.content ?? '', Boolean(last?.streaming), last?.id);

  // The transcript follows new content only while the person is at its end. Once they scroll up to
  // read, it stays put and a button offers the way back.
  const pinned = useRef(true);
  const [unseen, setUnseen] = useState(false);
  const toEnd = useCallback(() => {
    pinned.current = true;
    setUnseen(false);
    endRef.current?.scrollIntoView({ block: 'end' });
  }, []);
  useEffect(() => {
    const scroller = logRef.current?.parentElement;
    if (!scroller) return;
    const onScroll = () => {
      const near = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR_BOTTOM_PX;
      pinned.current = near;
      if (near) setUnseen(false);
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, []);

  const count = state.messages.length;
  const lastUserId = state.messages.findLast((m) => m.role === 'user')?.id;
  const seen = useRef<{ count: number; lastUserId?: string }>({ count: 0 });
  useEffect(() => {
    const before = seen.current;
    seen.current = { count, lastUserId };
    // A conversation that just loaded, and a message the person just sent, always show their end.
    const own = lastUserId !== before.lastUserId && Boolean(lastUserId?.startsWith('local-'));
    if (before.count === 0 || own || pinned.current) toEnd();
    else setUnseen(true);
  }, [count, lastUserId, lastText.length, last?.streaming, last?.tools?.length, state.cards.length, toEnd]);

  const loose = looseCards(state);
  return (
    <div ref={logRef} tabIndex={-1} className="messages" role="log" aria-live="polite" aria-relevant="additions text">
      {state.hiddenBefore > 0 ? (
        <button type="button" className="btn btn-ghost small older" onClick={onLoadOlder}>
          {t('chat.olderMessages')}
        </button>
      ) : null}
      {state.phase === 'loading' ? (
        <div className="stack">
          <div className="skeleton" style={{ height: 40 }} />
          <div className="skeleton" style={{ height: 64 }} />
        </div>
      ) : null}
      {state.loadError ? (
        <p className="notice notice-error" role="alert">
          {t('chat.historyFailed')}{' '}
          <button type="button" className="link" onClick={reload}>
            {t('app.retry')}
          </button>
        </p>
      ) : null}
      {state.phase !== 'loading' && state.messages.length === 0 && loose.length === 0 && !state.loadError ? (
        <div className="empty-state">
          <BrandMark size={56} />
          <p className="empty-title">{t('chat.empty', { agent: agentName })}</p>
        </div>
      ) : null}
      <ul className="message-list">
        {state.messages.slice(state.hiddenBefore).map((message) => (
          <MessageItem
            key={message.id}
            message={message}
            text={message === last ? lastText : message.content}
            cards={state.cards}
            respond={respond}
            deweeUrl={deweeUrl}
            display={display}
            filesOrigin={filesOrigin}
            onRetry={retry}
            onReload={reload}
            onShowSessions={onShowSessions}
          />
        ))}
      </ul>
      {loose.map((card) => (
        <ActionCard key={card.id} card={card} respond={respond} deweeUrl={deweeUrl} />
      ))}
      {state.phase === 'reconciling' ? (
        <p className="notice" role="status">
          {state.offline ? t('chat.offlineWaiting') : t('chat.reconciling')}
        </p>
      ) : null}
      {unseen ? (
        <button type="button" className="btn small new-messages" onClick={toEnd} data-testid="new-messages">
          <IconArrowDown size={14} /> {t('chat.newMessages')}
        </button>
      ) : null}
      <div ref={endRef} />
    </div>
  );
}
