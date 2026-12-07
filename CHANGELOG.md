# Changelog

## 0.1.0 — unreleased

First MVP of the Dewee Chrome extension.

- Side panel chat with Dewee agents: streaming, stop, retry, sessions, history paging, new chat, and reconcile after a lost stream without re-sending.
- Two connection modes: Dewee Cloud (OAuth Authorization Code + PKCE) and self-hosted Gateway (personal scoped API key).
- Workspace picker and searchable agent picker with Super Agent pinned first.
- Cards: secure credentials form for `secret_request`, `oauth_request`, choice, command preview, progress; other kinds shown read-only.
- Pending-card badge, English and Vietnamese, light/dark/system theme, keyboard shortcuts (Alt+Shift+D, Alt+N, /, Esc).
- Credentials kept in `storage.session` by default; opt-in "remember".

### Changed

- Connected browser: actions return sooner. Clicks no longer wait a fixed 250 ms before and 300 ms after, `type` without `submit` no longer waits 300 ms, and navigation waits on the tab's load status instead of polling. A click is one page call instead of four, the person-input watcher is installed once per document, and Advanced mode reads the DOM and the accessibility tree together. On the local benchmark (`pnpm bench:browser`) the median click went from 575 ms to 73 ms on Standard and from 617 ms to 96 ms on Advanced.
- Connected browser: `type` in Advanced mode now returns `value` and `submitted` like the Standard path.
- Connected browser: plain navigation links such as "Blog posts" no longer ask for a confirmation; buttons, and links that name deleting, paying or removing access, still do.

### Fixed

- Connected browser: a command runs only after the Gateway confirmed its ack. A command the Gateway already failed as not run (`device_unresponsive`, `device_offline`) can no longer run late and repeat a side effect when the agent retries; a cancel while the ack is pending stops it before it runs.
