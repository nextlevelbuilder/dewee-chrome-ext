import { useEffect, useRef, useState } from 'react';

/** How often a streaming reply is re-rendered, in milliseconds. */
export const STREAM_RENDER_MS = 50;

/**
 * The text to render for a reply. While it streams, the value moves at most once per
 * `STREAM_RENDER_MS`, so Markdown is not parsed and sanitized again for every delta; once the
 * stream ends the full text is returned at once. `id` names the reply: a new one starts from its
 * own text, never from what the previous reply last showed.
 */
export function useThrottledText(text: string, live: boolean, id?: string): string {
  const [shown, setShown] = useState(text);
  const [shownId, setShownId] = useState(id);
  if (shownId !== id) {
    setShownId(id);
    setShown(text);
  }
  const latest = useRef(text);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    latest.current = text;
    if (!live || timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      setShown(latest.current);
    }, STREAM_RENDER_MS);
  }, [text, live]);

  useEffect(
    () => () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    },
    [live],
  );

  return live ? shown : text;
}
