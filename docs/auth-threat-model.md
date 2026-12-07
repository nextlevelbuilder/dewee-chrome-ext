# Authentication threat model

Scope: how the extension proves who the person is to Dewee, and how those credentials are kept.

## Assets

| Asset | Where it lives | Lifetime |
|---|---|---|
| Cloud access token (opaque, audience `dewee-extension`) | `storage.session`, or `storage.local` if "remember" | 15 min |
| Cloud refresh token (rotating, family revocation on reuse) | same as access token | server-defined |
| Self-hosted personal API key (`operator.read` + `operator.write`, owner-bound) | same rule | until revoked in Dewee |
| PKCE verifier and `state` | memory of the background worker during one flow | one flow |

The Dewee gateway master token is never accepted as an extension credential, and the UI asks for a personal key only.

## Threats and controls

| Threat | Control |
|---|---|
| Authorization code interception | PKCE S256; exact redirect URI `https://<extension-id>.chromiumapp.org/oauth2`; codes single-use, 60 s expiry. |
| CSRF / mix-up on the OAuth redirect | Random `state` compared in constant time; redirect origin and path checked before reading `code`. |
| Refresh token replay | Rotation on every refresh; a reused token revokes the family. The background runs renewals single flight so the extension itself never replays a rotated token. |
| Token theft from disk | Default storage is `storage.session` (memory, cleared when the browser closes). "Remember" is opt-in and its hint explains the trade-off. |
| Stolen token used from a web page | Routes accept bearer tokens only, never cookies; CORS reflects only configured `chrome-extension://` origins and never sends `Access-Control-Allow-Credentials`. |
| Token sent to the wrong host | Each profile has one origin; requests use `credentials: 'omit'`, `redirect: 'error'`; host permission is granted per origin. HTTPS is required except for loopback development. |
| Origin with embedded credentials (`https://user:pass@host`) | Rejected by `checkOrigin`. |
| Wrong workspace or tenant | Every call names the workspace; Dewee enforces membership and returns 404 for non-members. The client never falls back to another workspace or profile. |
| Expired or revoked credential | 401 → one renew (Cloud) → on failure the credential is cleared and the panel asks to reconnect that same profile. |
| Sign-out leaves a live token | Sign-out calls revoke (best effort) and clears both storage areas. Removing a profile also drops its host permission when no other profile uses the origin. |
| Messages from other extensions or pages | The background accepts messages only from its own extension id and validates them with Zod. It answers auth requests only from its own extension pages (a content script shares the id but has a web URL), which hold the `Authorization` value in memory for the request. A network failure while renewing keeps the credential; only a 401 signs the profile out. |
| A web page abusing the "Ask Dewee" script | The script runs only when the person turns the feature on and grants site access. The script is registered only after `storage.local` (remembered credentials) is limited to extension pages. A message from it (a tab sender, top frame, non-extension URL) goes only to the selection handler: one schema-checked `ask.selection` that opens the panel and leaves a quoted draft in `storage.session`, never sent automatically. It never reaches the auth handlers or a credential. The page sees only a closed shadow-root button, which ignores clicks made by page script. Once the feature is off, a page that still has the script cannot open the panel. The script can also read `ask.actions.list`: the enabled quick actions for that page's host as menu data only (name, icon, triggers, output, parameter choices). Prompt templates, policy conditions, decision questions and site filters are not in it, the request carries no page data, and with the feature off the answer is empty. |
| A web page abusing Ask Dewee quick actions | The page script holds no credential and makes no request to Dewee. It asks the service worker over the `ask-quick-action` port, which is accepted only from the top frame of a web page tab while the feature is on and site access is granted, checks every message against a strict schema with size limits, and allows 12 runs a minute and 3 at once per tab. The worker looks the action up in its own registry by id (a page cannot supply a prompt template), builds the request with the stored credential and streams back only schema-checked events: text, a verdict, a guard result or an error code. No token, header or server address is in them. A run starts only from a real click, key press or right-click-menu choice (`isTrusted`); the menu, result and badge live in closed shadow roots the page cannot read or press. Page text is sent as data in a marked block the agent is told not to obey, and the page's own copies of the markers are defused. The answer is rendered only through `renderMarkdown` (marked, then DOMPurify): no script, no event handler, no image or other remote load, links limited to `http(s)` and `mailto:`, opened in a new tab by the person. A result never changes a text field by itself unless the action says so, the field is unchanged and not sensitive, and the server's guard answered "clean"; a server without quick actions never answers, so the result is always previewed first. Each write keeps an undo step. On a server with quick actions the request is the stateless `quick/run`: the instruction and the page content travel in separate fields, the reply is read frame by frame against a strict schema (a frame outside it is dropped), a policy's percentage is computed in the extension from the model's answers, and server-side text, ids and paths in the frames never reach the page. A memory save the server's guard flagged is not written until the person presses "Continue anyway" in the closed shadow root; a click made by page script does not count. On a server without quick actions (a 404), an action that only produces text is sent as one chat message for the agent the person last used and says so in the result; actions that need a decision or a memory write report that they are unavailable and send nothing. |
| A web page abusing the right-click entry | The entry exists only while the feature is on. Choosing it sends the tab's top frame `ask.openAtContextTarget` or `ask.runAtContextTarget` with an action id; the page script acts only on an element the person right-clicked within the last minute, and never on a sensitive field. A page cannot open the entry, choose it or send those messages. |
| An imported quick-action file | Import reads a file the person picks, refuses it above the size limit before parsing, and accepts only the `dewee.quick-actions` version 1 format. Every action goes through the same strict schema as one made in Settings, so unknown keys, code, HTML and over-long text are refused, and an action never holds a credential. Imported actions are data: they can only select one of the fixed execution kinds. Export is built from schema-parsed actions only. |
| Page secrets carried into a draft | Selections inside inputs, text areas and editable regions, or made while one has focus, are ignored. The address drops its fragment, user info and query values whose names look like credentials. The draft is plain text the person reads and edits before sending. |
| Remote code | Strict CSP (`script-src 'self'`), no `eval`, no remote scripts. |

## Residual risks

- Malware with access to the Chrome profile can read `storage.session` while the browser runs. Tokens are short-lived and revocable.
- "Remember" keeps the credential on disk in the Chrome profile; the person accepts this when they tick it.
- "Ask Dewee" needs read access to every https page while it is on. Turning it off removes the script, but Chrome keeps the site access until the person removes it in the extension settings, because removing it could also drop gateway origins covered by the same grant.
- Self-hosted operators must allowlist the extension origin (`GOCLAW_ALLOWED_ORIGINS`) and keep API keys scoped.
