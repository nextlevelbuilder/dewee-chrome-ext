# Changelog

## 0.1.0 — unreleased

First MVP of the Dewee Chrome extension.

- Side panel chat with Dewee agents: streaming, stop, retry, sessions, history paging, new chat, and reconcile after a lost stream without re-sending.
- Two connection modes: Dewee Cloud (OAuth Authorization Code + PKCE) and self-hosted Gateway (personal scoped API key).
- Workspace picker and searchable agent picker with Super Agent pinned first.
- Cards: secure credentials form for `secret_request`, `oauth_request`, choice, command preview, progress; other kinds shown read-only.
- Pending-card badge, English and Vietnamese, light/dark/system theme, keyboard shortcuts (Alt+Shift+D, Alt+N, /, Esc).
- Credentials kept in `storage.session` by default; opt-in "remember".

### Added

- Connected browser: action checks (off by default). A workflow can state what should be true after a click, typing, a key, a navigation or a WebMCP call; the extension reads the page and reports whether the action ran and whether its effect was confirmed, as two separate facts, without sending page content. Set per connection or workspace in the browser drawer: Off, Check and report, or Check and make the agent look again; one screenshot can be allowed for cases the page cannot settle (Advanced mode only). Needs a Gateway that supports it; with any other Gateway nothing changes. See `docs/qgp-browser-postconditions.md`.
- Browser control: recipes. An agent can run a saved workflow as one command: each step finds its control by role and name on the page as it is, you see every step on one card before a recipe that clicks or types starts, and a control that is gone or ambiguous stops the run with a report instead of a guess. Passwords, payment and one-time-code fields are never typed into. Dormant until the Dewee server supports recipes ([dewee#3765](https://github.com/nextlevelbuilder/dewee/issues/3765)); recipe `select` steps are not run yet (the `select` action itself is). See [docs/adr/adr-005-declarative-recipes-and-workflow-recorder.md](docs/adr/adr-005-declarative-recipes-and-workflow-recorder.md).
- "Workflow recorder" (off by default, Settings): record the buttons, links and fields you use on one site, review the steps, and save them as a draft recipe with a `/shortcut`. It records which control you used, never what you typed or chose, skips password, payment and one-time-code fields, and stores nothing until you save. Recipes for the site in front are listed when you type `/` in the chat box.
- Chat: the transcript follows a reply only while you are at its end (within 80px). Scroll up to read and it stays put; a "New messages" button brings you back.
- Chat: unsent text is kept per profile, workspace, agent and conversation in `storage.session`, restored when the panel reopens, and removed when the message is sent or the profile is signed out. The credential form is never part of it.
- Chat: a streaming reply is rendered at most every 50 ms; a status line shows what the agent is busy with (`reasoning.activity`); files a reply produced are listed by name, type and size (a download link only for a self-hosted Gateway's own signed file route, never an inline preview).
- Chat: a turn stopped before the agent replied shows a translated note. It is recognized by `injected_kind: "stopped_turn"` in history, never by the message text.
- Conversations: filter the list by title and load older conversations beyond the first 50.
- Browser control: the header icon is there for self-hosted profiles too, and the drawer turns browser control on (and off) in one click for both kinds of profile.
- Browser control: "Add current page" in the allow form; "+1 hour" for a grant; the line of a tab an agent uses brings that tab to the front; a "Share with the agent" chip next to the composer; one status line per agent when several work at once.
- Browser control: more ways for an agent to use a page, on a Dewee server that speaks relay contract 2 ([dewee#3764](https://github.com/nextlevelbuilder/dewee/issues/3764)): choose an option of a dropdown (`select`, asking you first when the option reads as risky), hover, go back, forward or reload its own tab, read one element as text, a table, its links or one attribute (`extract`, secrets always `[redacted]`), scroll a panel or sideways, wait for text, an address, an element or a quiet page, and a few safe key combinations (Shift+Tab, Shift+Enter, Shift+arrows, select all in a text field). A failed step says why: covered (and by what kind of thing), disabled, not shown, or a sign-in or CAPTCHA only you can pass, with a hint of what to try next. Works in Standard and Advanced mode; with an older server nothing changes.
- Browser control: when an agent reaches a step only you can do (a password, payment or code field, or a sign-in or CAPTCHA the relay reports as `human_step_required` on contract 2), a "Your turn" card offers "Open tab" and "I'm done — Continue".
- Dewee Cloud: the drawer shows the device, the access you gave and, in the Advanced build, the Advanced mode section.
- "Attach the page you are viewing" (off by default): the side panel can send the visible text of the page you chose with a message, so the agent can answer about it. You see and can remove what is attached before sending; form fields, typed text, passwords, hidden content, frames and other tabs are never read, and nothing is stored. It stays dormant until the Dewee server accepts page content on the Extension API ([dewee#3853](https://github.com/nextlevelbuilder/dewee/issues/3853)). See [docs/page-context-threat-model.md](docs/page-context-threat-model.md).

- Ask Dewee quick actions run on the server's stateless `quick/run` when it has one: text actions stream into the page without leaving a conversation, Slop Detect and other plain-language policies ask all their conditions in one System One call and show the percentage, the verdict and each condition on the post, and Memorize saves to memory with a confirmation. A prompt-injection warning from the server keeps a result in Preview, and a flagged memory save waits for "Continue anyway". On a server without it, text actions still go out as a chat message and the others say that quick actions are not available. The backend is not released yet ([dewee#3769](https://github.com/nextlevelbuilder/dewee/issues/3769), [dewee#3770](https://github.com/nextlevelbuilder/dewee/issues/3770)).

### Changed

- Permissions: both builds now ask for `declarativeNetRequest` at install (Chrome shows "Block content on any page"; on update Chrome disables the extension until you accept it). It is used only for the tab-scoped rules described under Fixed. See `docs/adr/adr-004-block-off-grant-navigation.md`.
- Connected browser: in a tab an agent opened, a sign-in redirect to another site and embedded frames from other sites (video, maps, CAPTCHA, payment) no longer load unless that site is in the grant. Add the site, or pause the agent and do the step yourself.
- Connected browser: actions return sooner. Clicks no longer wait a fixed 250 ms before and 300 ms after, `type` without `submit` no longer waits 300 ms, and navigation waits on the tab's load status instead of polling. A click is one page call instead of four, the person-input watcher is installed once per document, and Advanced mode reads the DOM and the accessibility tree together. On the local benchmark (`pnpm bench:browser`) the median click went from 575 ms to 73 ms on Standard and from 617 ms to 96 ms on Advanced.
- Connected browser: `type` in Advanced mode now returns `value` and `submitted` like the Standard path.
- Connected browser: plain navigation links such as "Blog posts" no longer ask for a confirmation; buttons, and links that name deleting, paying or removing access, still do.
- The side panel asks the service worker for the request credential once for requests made together instead of once per request. The value stays in panel memory for 300 ms and is dropped on any failure and before a renewal after a 401.
- The front tab is re-read only when it navigates, finishes loading or another tab comes forward, not on every title or icon change of any tab.

### Fixed

- Connected browser, Advanced mode: keys now reach a background tab whose page holds an `about:blank` or `srcdoc` frame (an editor's iframe, an empty ad slot) instead of being refused with `origin_not_granted`. Such a frame counts as part of the granted page only when Chrome returned its document, it is not sandboxed into another origin, its `src` names no page and every frame above it is granted; cross-site and out-of-process frames still refuse the key.
- Connected browser, Advanced mode: a page's own root element is no longer taken for a frame. In a real background tab this refused every key while nothing showed focus, and blacked out the whole page in screenshots.
- Connected browser (security): a redirect, link or form on an allowed site could send page data to a site outside the grant, because the address was only checked after the tab had loaded. While an agent may act in a tab, Chrome now blocks every page and frame load outside the grant before the request is sent. Agent tabs are opened blank and navigated only once the block is in place; a command that cannot get its tab protected is refused.
- Connected browser: a command runs only after the Gateway confirmed its ack. A command the Gateway already failed as not run (`device_unresponsive`, `device_offline`) can no longer run late and repeat a side effect when the agent retries; a cancel while the ack is pending stops it before it runs.
