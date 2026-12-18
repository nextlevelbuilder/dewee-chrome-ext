# Connected browser relay contract (v1, with the v2 and visual additions)

The wire contract between the Dewee Gateway and the Dewee Chrome Extension for the
connected browser: Dewee agents drive tabs in a person's own Chrome through the
extension. The design decisions and threat model are in
[adr-026-connected-browser.md](https://github.com/nextlevelbuilder/dewee/blob/dev/docs/adr/adr-026-connected-browser.md). This file is the
contract both repositories build against; change it in both places together.

**How this copy relates to the Gateway's.** The Gateway keeps contract 1 in
[`docs/connected-browser-relay-contract.md`](https://github.com/nextlevelbuilder/dewee/blob/dev/docs/connected-browser-relay-contract.md).
This file is a full copy of it, last compared line by line at Dewee `44c75bf`; the contract 1
declarations it is checked against are vendored from the commit in
`tests/contract-fixtures/connected-browser-relay-v1/SOURCE.json`. It stays a full copy rather than
a link because it also carries what has no Gateway text yet: relay contract 2, visual contract 1,
action checks and recipes, which the extension implements behind negotiated attach fields. Where
it says more than the Gateway's copy about contract 1, the addition describes what this extension
does (the ack order, how `open` loads its first page, how refs stay valid), never a looser rule.

Two relay extensions on top of relay contract 2, structured observations (`observe`) and
micro-batches (`batch`), are proposed by the extension and negotiated per attach
(`observation_contract`, `batch_contract`, sent before `visual_contract` and dropped with
`relay_contract`); they are described in
[structured-observation-and-batching.md](structured-observation-and-batching.md) and change
nothing here. A Gateway that does not know them never sees them in use.

## Principles

- The extension is an executor, never an agent. It runs a fixed set of semantic
  actions bundled in the extension. It never runs JavaScript, CDP methods or
  selectors that arrive over the wire as code.
- Identity comes only from the authenticated WebSocket connection: an
  owner-bound personal API key (self-hosted) or a short-lived `browser.relay`
  key minted for a Dewee Cloud user (see below), whose owner is the principal. A
  device id, tenant id or user id sent by the client is a lookup key, never proof.
- Enrolling a device grants nothing. A **grant** is created only from the
  device's own authenticated connection after the person approves it in the
  extension. The Gateway enforces the grant before dispatch; the extension
  enforces it again (plus Chrome host permissions) before execution.
- No silent fallback. `browser` with `target: "connected"` never runs on the
  managed (server) browser, and the managed default never reaches a person's
  Chrome.
- Side effects are never replayed. A command whose result is lost after it may
  have run returns `outcome_unknown`; the agent must re-snapshot.

## Transport

The extension's service worker opens `wss://<gateway-origin>/ws` (or `ws://` for
loopback) and sends the standard first frame:

```json
{"type":"req","id":"1","method":"connect","params":{"token":"<personal API key>","client":"dewee-chrome-ext","version":"<ext version>"}}
```

Only API keys with `operator.write` that are bound to one user by credential may
use the `browser.*` relay methods.

Dewee Cloud users get a relay key instead: the Cloud BFF calls the Gateway's signed
provisioning route `POST /internal/v1/provision/workspace-browser/relay-key` and hands
the extension the raw key, which it sends as `token`. That key carries only the
`browser.relay` scope, is bound to the same user id Cloud chat runs use, and
expires within 10 minutes (the extension reconnects with a fresh key; at most 3
live relay keys per person, older ones are revoked on mint). It reaches the
`browser.device.*`, `browser.grant.*`, `browser.command.ack`,
`browser.command.result` and `browser.control.state` methods only: every other
method is refused with `UNAUTHORIZED`, the socket receives no Gateway bus
events, and every HTTP route treats the key as unauthenticated. On the extension side the key
comes in a workspace ticket from the BFF (`ws_url` and key, see
[api-contract.md](api-contract.md#cloud-browser-routes)), is fetched before every socket and
renewed a minute before it expires, and lives only in service-worker memory: never in storage,
panel state or logs.

The gateway master token, unbound keys,
pairing-code connections and customer principals are refused with
`UNAUTHORIZED` (the Gateway protocol's code for a caller that is not allowed).
One server-side exception names no new extension behavior: a Workspace MCP call
(`/mcp/workspace`, scope `customer.browser.manage`) reaches
`browser.device.list|rename|revoke` and `browser.grant.list|revoke` for the user
its verified credential binds, with the same owner boundary and payloads. It never reaches
enrolment, attachment, grant creation, heartbeat or the command channel.
When the tenant has not enabled the feature, `browser.device.enroll`,
`browser.device.attach`, `browser.device.heartbeat` and `browser.grant.create`
return `FAILED_PRECONDITION`; listing, renaming and revoking devices and grants,
`browser.control.state` and command ack/result stay available so access can
always be seen and removed. Bad params are `INVALID_REQUEST`, another user's
device or grant is `NOT_FOUND`, and limits are `RESOURCE_EXHAUSTED`.

Frame size: the Gateway reads frames of at most 512 KB until
`browser.device.attach` succeeds on the socket, then at most 2.2 MB (room for a
1.5 MB screenshot as base64). The limit returns to 512 KB when a new `connect`
or a new `browser.device.attach` starts on the same socket; the attach handler
raises it again on success, or restores it on refusal only when the same
authenticated owner and socket still hold a live attached device in the hub
(detached, unattached, or wrong-owner sockets stay at 512 KB).

Keepalive: the extension sends `browser.device.heartbeat` every 20 s (this also
keeps the MV3 worker alive, Chrome 116+). A device is offline 45 s after its last
heartbeat or when its socket closes. Reconnect uses exponential backoff
1 s → 30 s with jitter.

## Methods (extension → Gateway)

All params are strict objects; unknown fields are rejected.

The extension sends `shared_tab_contract:1` and `webmcp_contract:1` on every attach, then the newer
fields in this order: `relay_contract:2`, `recipe_contract:1`, `qgp_contract:1` (only while the
person has action checks on), `observation_contract:2` and `batch_contract:1` (only while the person
has them on) and `visual_contract:1` (only in an attach that announces `advanced`). A Gateway decodes
the params strictly and names the first field it does not know, so the oldest unknown field is the
one it refuses. A legacy self-hosted Gateway that returns `INVALID_REQUEST` with exactly
`params must be an object with only the documented fields: json: unknown field "webmcp_contract"`
gets a retry with `shared_tab_contract:1` only, and one that names `shared_tab_contract` a retry with
no contract field at all, for its existing agent-owned browser support: a Gateway that does not know
an older field knows none of the newer ones either. Cloud connections and other errors never use
this retry. The newer fields are dropped by name on self-hosted and Cloud connections alike, as
[Relay contract 2](#relay-contract-2), [Recipes](#recipes-proposed),
[Action checks](#action-checks-qgp-contract-1-proposed), [Visual contract 1](#visual-contract-1) and
[structured-observation-and-batching.md](structured-observation-and-batching.md) describe. A current
Gateway still requires `shared_tab_contract:1` before dispatching shared-tab commands and
`webmcp_contract:1` before dispatching WebMCP commands (`unsupported_capability` otherwise).

| Method | Params | Result |
|---|---|---|
| `browser.device.enroll` | `{name, platform, capabilities:["standard"] \| ["standard","advanced"]}` | `{device_id}` (server-generated, random) |
| `browser.device.attach` | `{device_id, capabilities, shared_tab_contract?:1, webmcp_contract?:1, relay_contract?:2, recipe_contract?:1, qgp_contract?:1, observation_contract?:2, batch_contract?:1, visual_contract?:1}` | `{device_id, grants:[Grant], relay_contract?, recipe_contract?, qgp_contract?, observation_contract?, batch_contract?}`. Binds this socket as the device's live connection. The extension enrolls with what its build can do and sends on every attach what is usable now (`advanced` only while the person has Advanced mode on); it re-attaches on the same socket when that changes. `shared_tab_contract:1` announces exact shared-tab and current-origin enforcement before side effects; `webmcp_contract:1` announces isolated-world WebMCP support (`webmcp_discover` / `webmcp_invoke`). Refused (`NOT_FOUND`) unless the device belongs to the authenticated principal and tenant and is not revoked. A newer attach replaces an older socket. |
| `browser.device.heartbeat` | `{device_id}` | `{}` |
| `browser.device.list` | `{}` | `{devices:[Device]}` (the principal's devices in this tenant) |
| `browser.device.rename` | `{device_id, name}` | `{device}` |
| `browser.device.revoke` | `{device_id}` | `{}`; revokes its grants, cancels in-flight commands, closes its socket. |
| `browser.grant.create` | `{device_id, agent_ids:[uuid,...], origins:["https://example.com",...], capabilities:["browser.read"] \| ["browser.read","browser.control"], ttl_seconds, tab?}` | `{grant}`. With `tab` (a device tab handle, `[A-Za-z0-9_-]{1,32}`) the grant is a **shared-tab grant**: exactly one origin, `ttl_seconds` at most 3600. |
| `browser.grant.list` | `{device_id}` | `{grants:[Grant]}` |
| `browser.grant.revoke` | `{grant_id}` | `{}`; in-flight commands under it are cancelled. |
| `browser.command.ack` | `{command_id}` | `{}`; the extension accepted the command. It starts executing only after this response; an error response (`NOT_FOUND` once the Gateway already finished the command) means it must not run. |
| `browser.command.result` | `{command_id, ok:true, result}` or `{command_id, ok:false, error:{code, message}}` | `{}` |
| `browser.control.state` | `{device_id, state:"active" \| "paused" \| "stopped"}` | `{}`; local Pause/Stop. Both `paused` and `stopped` cancel in-flight commands (the extension cancels them locally and may send no result). While not `active` the Gateway refuses new commands with `device_paused`. The state survives a re-attach (Gateway memory); the extension still re-sends it after attach, which also covers a Gateway restart. |

Limits: `ttl_seconds` 60–28800 (default 3600); ≤ 20 origins and ≤ 20 agents per
grant; origins are exact canonical `scheme://host[:port]`: lowercase, https (or
http only for loopback), no default port, path, trailing slash or wildcard, no
repeats. Internationalized hosts are sent in punycode (`xn--...`, the form
`URL.origin` gives). Hosts are converted the way Chrome does (non-strict
UTS #46), so `_` and `--` inside a label are accepted (`foo_bar.example.com`,
`r3---sn-x.googlevideo.com`); every label must be non-empty and use only
`a-z`, `0-9`, `_` and `-` after conversion, and an `xn--` label must decode to
an internationalized label. A host containing a hidden or default-ignorable
character (soft hyphen, zero-width characters, variation selectors), a trailing
dot or more than 253 characters is refused.
A non-canonical origin is refused (`INVALID_REQUEST`), never rewritten. The extension
sends only origins that `URL.origin` gives back unchanged, so it never sends a host
the Gateway would refuse as non-canonical.

Shared-tab grants: the person shares one existing tab with an agent ("Let the agent use this
tab"). Commands on that tab run under the grant whoever opened it; the grant authorizes no other
tab (any other tab is `tab_not_owned`, even on the same origin), never opens a
new tab (`open` is `tab_not_owned`), and navigation off its one origin is
`origin_not_granted`. Commands under a shared-tab grant carry `grant_tab` and
`grant_origin` (below), and every one of them, `tabs` included, carries
`params.tab` equal to `grant_tab`. The extension must:

- refuse a command whose `params.tab` differs from `grant_tab`, and a command whose `grant_tab`
  does not match the grant's own `tab` (a `grant_tab` under an origin grant included);
- answer `tabs` under a shared-tab grant with only that tab;
- check that the tab's current origin equals `grant_origin` **before** performing
  any action (`snapshot`, `click`, `type`, `press`, `scroll`, `navigate` and every
  other), and otherwise refuse with `origin_not_allowed` without acting. The
  Gateway also withholds results from other origins, but that check runs only
  after the action.

The extension also refuses `close` on a shared tab (`tab_not_owned`): the tab stays open for the
person.

The Gateway revalidates the live key, tenant and owner membership before connect,
relay requests, maintenance sweeps and every server-pushed command. Cloud relay
keys also require a fresh signed CCP authorization of their exact key, user and
tenant against an issued ledger row and an active, browser-consented OAuth family.
No positive authorization is cached. Missing configuration or an unreachable CCP
refuses dispatch. Revoking the family denies subsequent commands even when physical
Gateway key revocation must be retried. Personal self-hosted keys use the same live
Gateway authority checks without CCP introspection.

Shared tab handles are generated by the extension: random and unguessable (`s_` plus 22
base64url characters), unique per device and never reused, and never a Chrome
`tabId` (those restart after a browser restart). The extension revokes the grant
when the shared tab closes, and also on Stop, navigation to another origin, sign-out and a
profile or workspace switch. The Gateway stores the handle as given and does not
bind it to a device connection, so handle uniqueness is the extension's duty.
A call without a tab (`tabs`) runs under an origin grant when the agent holds
one. Origin grants (no `tab`) behave as before.

Rate caps (per device, Gateway memory): at most 120 commands per minute with a
burst of 30; a command over the cap fails with `busy` before anything is sent to
the device. At most 30 `browser.device.attach` calls per minute with a burst of
10; an attach over the cap is refused with `RESOURCE_EXHAUSTED` and the device's
current socket stays attached. One device reaching a cap does not affect another.
At most 10 devices per user and 20 active grants per device.
`browser.grant.create` is accepted only from the device's own attached socket,
and fails (`NOT_FOUND`) once the device is revoked. Every `agent_ids` entry must
be an agent of the person's tenant that the person owns, or the tenant's default
agent: unknown agents are `INVALID_REQUEST`, agents shared by another person are
`UNAUTHORIZED`. Device names are at most 100 bytes and may not contain Unicode
control or format characters (line breaks, bidi overrides, zero-width
characters).

Object shapes (every field always present unless marked optional):

```json
Grant  {"id":"<uuid>", "device_id":"<uuid>", "agent_ids":["<uuid>"],
        "origins":["https://example.com"], "capabilities":["browser.read"],
        "created_at":"<RFC3339>", "expires_at":"<RFC3339>", "tab?":"<handle>"}
Device {"id":"<uuid>", "name":"...", "platform":"...", "capabilities":["standard"],
        "created_at":"<RFC3339>", "last_seen_at?":"<RFC3339>", "online":true,
        "state?":"active|paused|stopped"}
```

`grant.create` returns exactly the requested origins, in request order.
`attach`, `grant.create` and `grant.list` return active grants only. The
extension ignores a grant without `device_id` or whose origins differ from what
the person approved.

## Event (Gateway → extension)

```json
{"type":"event","event":"browser.command","payload":{
  "command_id":"<uuid>", "device_id":"<uuid>", "grant_id":"<uuid>",
  "agent_id":"<uuid>", "agent_name":"Super Agent", "channel":"telegram",
  "action":"snapshot", "params":{...}, "class":"read",
  "deadline":"2026-10-14T15:00:00Z", "grant_tab?":"<handle>",
  "grant_origin?":"https://example.com"
}}
```

`grant_tab` and `grant_origin` (the shared-tab grant's single origin) are present only when the
command runs under a shared-tab grant.

Events `browser.command.cancel` `{command_id}` and `browser.grant.revoked`
`{grant_id}` and `browser.device.revoked` `{device_id}` are also sent.

The extension must `ack` within 5 s or the Gateway fails the command with
`device_unresponsive` (safe: not executed); a socket that drops before the ack
fails it with `device_offline`. To keep "not executed" true, the extension never
starts work before the Gateway answered its `ack`. A rejected ack, a closed
socket or a request timeout means the command does not run: after `NOT_FOUND`
no result is sent, after any other failure the extension sends a best-effort
`cancelled` result. A cancel that arrives while the ack is pending stops the
command before it runs. After `ack`, a missing result by the deadline yields
`outcome_unknown` for `interact` actions and `timeout` for reads.
The extension does not queue results across reconnects: when the socket drops
after `ack`, the Gateway reports `outcome_unknown` (interact) or `cancelled`
(read) and never re-sends the command. `agent_name` is the agent's display
name, sanitized (Unicode control and format characters, variation selectors,
default-ignorable and blank-rendering characters removed, whitespace collapsed,
at most 100 bytes), falling back to the agent key when nothing displayable is
left. The extension shows it as plain text only.
Command deadlines default to 30 s and are capped at 120 s.

## Actions

`tab` is an opaque tab handle issued by the extension (`t1`, `t2`, ... for tabs an agent
opened; `s_...` for a shared tab, see above), scoped to the device session. Raw `chrome.tabs` ids
never leave the extension. Only tabs opened under the grant ("owned tabs") and, under a shared-tab
grant, the one shared tab can be driven; `tabs` lists only those. The Gateway also binds each tab
handle to the grant whose `open` returned it (kept across reconnects until `close` or device
revocation) and sends later commands on that tab under that grant only; a tab no grant opened is
`tab_not_owned`. Tab ownership is grant-scoped rather than per-agent: any agent
listed on a tab's grant may drive it. The Gateway's rules also cover a tab whose `open` returned
`about:blank` (bound provisionally until its first `navigate` pins it to a grant); this extension
never returns `about:blank` from `open` (see below), so its tabs are bound to the opening grant
from the start.

| Action | Class | Params | Result |
|---|---|---|---|
| `tabs` | read | `{}` | `{tabs:[{tab, url, title, active}]}` |
| `open` | interact | `{url}` | `{tab, url, title}` |
| `navigate` | interact | `{tab, url}` | `{tab, url, title}` |
| `snapshot` | read | `{tab, max_chars?}` (default 20000, max 60000) | `{tab, url, title, generation, text}` |
| `click` | interact | `{tab, ref, generation}` | `{tab, url, title}` |
| `type` | interact | `{tab, ref, generation, text, submit?}` | `{tab, url, title, value?, submitted?}`: `value` is the field text afterwards (at most 2000 chars), `submitted` whether a form submit was requested (a synthetic Enter in a rich editor is not one). Both engines return them; either may be absent when the extension cannot tell (a sensitive or unreadable field, or in Advanced mode a form field that kept its text), and an absent `submitted` means unknown, not `false` |
| `press` | interact | `{tab, key}` (Enter, Tab, Escape, ArrowUp/Down/Left/Right, Backspace, PageUp/PageDown, Home, End) | `{tab}` |
| `scroll` | read | `{tab, direction:"up"\|"down", amount?:"page"\|"half"}` | `{tab}` |
| `wait` | read | `{tab, ms}` (≤ 10000) or `{tab, text}` (appears within 10 s) | `{tab}` |
| `close` | interact | `{tab}` | `{}` |
| `screenshot` | read | `{tab}` — **advanced capability only** | `{tab, url, mime:"image/jpeg", data_base64}` (≤ 1.5 MB); with `visual_contract: 1` also `capture?` (see [Visual contract 1](#visual-contract-1)) |
| `resolve_visual` | read | `{tab, capture_id, box:{left, top, right, bottom}}` — **advanced capability and `visual_contract: 1` only** | `{tab, url, title, generation, capture_id, resolved:true, ref, role, name}` or `{tab, url, title, generation, capture_id, resolved:false, refusal, resnapshot}` |
| `webmcp_discover` | read | `{tab}` — requires `webmcp_contract: 1` & Gateway dark flag `webmcp_connected_consumer` | `{tab, url, title, generation, available, tools:[{name, description, input_schema, output_schema?, schema_hash, annotations}]}` |
| `webmcp_invoke` | interact | `{tab, tool, schema_hash, generation, arguments}` — requires `webmcp_contract: 1` & Gateway dark flag `webmcp_connected_consumer` | `{tab, url, title, output, is_error?}` |

Every `url` (requested and after navigation/redirect) must match a grant origin
after Chrome/WHATWG host canonicalization (the Gateway also canonicalizes IPv4 shorthand such as
`127.1`, `0x7f.0.0.1`, `0177.0.0.1` and `2130706433` to `127.0.0.1`); otherwise
`origin_not_granted`. `url` is required in the `open`, `navigate`,
`snapshot`, `click`, `type`, `screenshot`, `webmcp_discover` and `webmcp_invoke` results; the Gateway withholds a
result without it (`internal`). Only `http:` and `https:` pages are driven. Every
other scheme (`chrome://`, `chrome-extension://`, `file:`, `data:`, `javascript:`,
every `about:` page including `about:blank`), a URL with credentials, and the
Chrome Web Store (`chromewebstore.google.com`, `chrome.google.com/webstore`) are
always refused (`restricted_page`). The Gateway's own list is the same except that it accepts
`about:blank` as the page of a tab being opened; the extension is stricter. For `open`, the extension
creates the tab blank, waits until Chrome holds the rules that keep that tab inside the grant, and
only then navigates it to the granted URL; the blank page is never read or driven (`about:blank` is always refused) and is never a
command's result, and a
tab that cannot be protected is closed (`internal`). While an agent may act in a tab, Chrome blocks
every document load (top frame and frames) outside the grant before the request is sent, so a
redirect that leaves the grant never reaches the other site; the command still answers
`origin_not_granted`. A `click`, a `type` with `submit` or (Advanced adapter) a `press` of Enter that would open a
new tab or window (a link or form whose target is `_blank`, `<base target>`, or a name no frame
inside the acting document carries and that is provably same-origin with it; any SVG link; an SVG `<use>` that may clone a link; a form the parser may have tied a control to),
or that would follow a link whose `ping` lists a URL outside the grant,
is refused with `origin_not_granted` before any input, wherever it points (Advanced adapter: a click can also be refused once the pointer has moved onto the element and before any press, when a hover style put such a link under it; the pointer has already moved, so that result is `outcome_unknown`): the
new tab would not be the agent's and could not be fenced. To load that page, use `open` with its
address. See [ADR-004](adr/adr-004-block-off-grant-navigation.md).

WebMCP actions run strictly in the top-level document's default **isolated content-script world**
(`chrome.scripting.executeScript` with `frameIds: [0]`, after `lockLocalStorage()`; the bundled
`webmcp-runtime.js` file plus a fixed dispatcher that passes data only) — never via
`chrome.debugger`, `world: "MAIN"`, or `Runtime.evaluate`. `webmcp_discover` inspects
`document.modelContext.getTools()` (Chrome 152+) and returns at most 64 sanitized tools with
canonical SHA-256 `schema_hash` digests; the Gateway binds opaque handles (`wmcp_...`) to
`(tenant, user, agent, device, tab, generation, origin, schema_hash)`. Every `webmcp_invoke` requires explicit
per-action side-panel user confirmation (denied if no panel is open), re-verifies grant, origin,
host permission, `generation`, and live canonical `schema_hash` after confirmation immediately
before invoking `document.modelContext.executeTool`, reports `outcome_unknown` on post-dispatch
loss without replay, and redacts sensitive output keys.

Snapshot text is a compact accessibility outline, one element per line:
`[e12] button "Sign in"`, `[e13] textbox "Email" value=""`. Refs are valid only
for the `generation` they came from; a navigation or reload bumps it and stale refs
fail with `stale_ref`. Each ref also remembers the element it named (role, name, whether it takes text, whether it is a sensitive field, and the origin of its frame): a
ref whose element was replaced by a different one fails with `stale_ref` on its own, and the
generation is bumped only when more than 60% of the elements the last snapshot named are gone, so a
feed or chat that keeps adding content elsewhere no longer invalidates every ref. In Standard mode a ref exists, and its element is remembered, only from the moment a
snapshot prints its line: an element that a snapshot read but did not print (`read` or `outline`
mode, off screen with `viewport_only`, cut for `max_chars`) gets no ref, and one that already has a
ref keeps the element it was last printed with, so the ref still fails with `stale_ref` if the page
put something else there. Text on the page that spells out a ref changes nothing.
In Advanced mode a
ref is bound to the browser's own node id, so it cannot move to another element; there is no
fingerprint to compare there. Password fields, hidden inputs and
`autocomplete="cc-*|one-time-code"` values are never included (`value=[redacted]`).
The same holds for a password, payment or one-time-code field built without an
`<input>` (a `contenteditable` element or `role="textbox"`), recognised by its
label: it is one `value=[redacted]` line and its text is not included.
`type` into a password, payment or one-time-code field is refused
(`sensitive_field`) in v1.

## Error codes

`permission_denied`, `device_offline`, `device_paused`, `device_unresponsive`,
`no_grant`, `grant_expired`, `grant_revoked`, `origin_not_granted`, `origin_not_allowed`
(reported by the device: a shared tab no longer shows its grant's origin), `capability_not_granted`,
`unsupported_capability`, `restricted_page`, `tab_not_owned`, `tab_closed`,
`stale_ref`, `element_not_found`, `element_not_interactable`, `sensitive_field`,
`approval_denied`, `invalid_params`, `timeout`, `outcome_unknown`, `cancelled`,
`busy` (another command holds the tab's single-writer lease), `debugger_unavailable`
(advanced only), `internal`.

The list is checked against the Gateway's declarations: `tests/contract-fixtures/connected-browser-relay-v1`
(see [development.md](development.md#contract-sync)).

## Relay contract 2

Additions for cheaper and more precise page reads. They are negotiated, so a contract 1 Gateway
sees no difference. The Gateway freezes the contract as a JSON Schema with examples
(`internal/browserrelay/testdata`); the extension's tests run against the copy vendored into
`tests/contract-fixtures/connected-browser-relay-v2` (see [development.md](development.md#contract-sync)).

**Negotiation.** The extension sends `relay_contract: 2` as the last field of
`browser.device.attach` (followed only by `recipe_contract`, by `qgp_contract` while the person has action checks on,
by `observation_contract` and `batch_contract` while the person has them on, and by `visual_contract` while Advanced
mode is on; see below). A Gateway that accepts the field agrees to contract 2; it may also answer
with `relay_contract` in the result, and the extension then uses that version (never above 2). A
Gateway that refuses the field with `INVALID_REQUEST` and
`params must be an object with only the documented fields: json: unknown field "relay_contract"`
gets one retry without it, on self-hosted and Cloud connections alike, and nothing below applies.
The fields that build on contract 2 (`recipe_contract`, `observation_contract`, `batch_contract`,
`visual_contract`) are left out of that retry too; `qgp_contract` is kept.
The negotiation is repeated on every reconnect. A command that carries a contract 2 parameter on a
connection that settled on contract 1 fails with `unsupported_capability`; it is never half-served.

**Snapshot.** `snapshot` takes three more optional params: `{tab, max_chars?, mode?, scope?, viewport_only?}`.
Without any of them the result is the v1 outline, byte for byte.

| `mode` | Text |
|---|---|
| `interactive` | Landmarks, headings and the elements that can be used, with their state (`expanded`, `collapsed`, `selected`, `required`, `disabled`, `checked`, `value=`) and links with their `href`, nested by landmark, in page order |
| `delta` | Only what changed since the last snapshot of this tab and generation (see below) |
| `outline` | The headings, each with the length of the text under it (`heading "Pricing" level=2 ~840 chars`); site chrome (header, navigation, footer, aside) is not counted |
| `read` | The text of the page's one article, else of its main content, else of everything but site chrome; headings start with `#`, one paragraph per block |
| `full` | Everything, nested by landmark |

- `scope` is a ref from a snapshot of the tab's current generation; only that element and what is
  inside it is read. It has no `generation` of its own: a ref from an older generation is
  `stale_ref`, an unknown one `element_not_found`. Landmarks get refs (`[e1] main`,
  `[e4] nav "Primary"`) so they can be used as a scope. A landmark ref names a region, never a
  control: it is accepted as a `scope` and by `extract`, `scroll` and `wait` `until`, and `click`,
  `type`, `select` or `hover` on one fails with `element_not_interactable` before any input.
  `interactive` leaves out a landmark that holds nothing to use (a region with only a table or text
  gets no line there); `full` keeps it, so take a `full` snapshot to reach such a region.
- `viewport_only: true` keeps only what is on screen now.
- When the text does not fit `max_chars`, whole lines are left out in this order: site chrome off
  screen, the rest of the page off screen, the main content off screen, site chrome on screen,
  content on screen, and an open dialog last. Landmark lines stay while something inside them is
  shown, and the last line says how many lines were left out.
- The result adds `mode` (the mode the text is in) and, for a delta that could not be served,
  `delta_fallback: true`.

**Delta format.** One line per change, in the outline's own notation:

```
url: https://shop.example.test/cart
title: "Cart"
modal: opened "Remove item?"
+ [e9] dialog "Remove item?" modal
+ [e10] button "Remove"
~ [e2] button "Checkout" disabled
- [e5] link "Imprint" href="/imprint"
```

`+` is new, `~` changed (the whole new line), `-` gone; `url:` and `title:` appear when they
changed, `modal: opened "<name>"` or `modal: closed` when a dialog came or went. Nothing changed is
the single line `(no changes)`. When there is no earlier snapshot to compare with (a new document
or generation), or the delta would be longer than 70% of the interactive outline, the interactive
outline is returned instead with `mode: "interactive"` and `delta_fallback: true`.

A delta is compared with what earlier snapshots of the generation printed, line by line, not with
what they merely read. A change that a snapshot left out (`viewport_only`, lines cut for
`max_chars`, a delta line that was cut) is reported by the next delta that covers it. `read` and
`outline` print no refs and leave the comparison untouched.

**Disambiguation hints.** When two or more controls in a snapshot share a role and name, each gets
a `hint="..."` (at most 60 characters) built from what tells them apart: its icon (`icon:trash`),
its description, its id (`id:save-top`) or the row, list item or card it sits in (`in:Invoice 1042`).
A control with no name at all always gets one, and keeps its icon in it. Hints are read from the page and are
untrusted text like every other part of a snapshot.

**Inline snapshot.** `open`, `navigate`, `click`, `type` and `press` take
`return_snapshot: "none" | "delta" | "interactive"` (absent means `none`). After the action has
settled the result then also carries `{generation, snapshot_text, snapshot_mode, delta_fallback?}`,
with `snapshot_mode` `delta` or `interactive` and at most 20000 characters of text, so the agent
does not need a second round trip. `press` returns `url` and `title` next to it, so the Gateway can
check the page is granted. The four fields come together or not at all: they are left out, and the
action still succeeds, when the grant has no `browser.read`, control was paused meanwhile, the page
left the grant's origins or the read failed. The agent then takes an ordinary `snapshot`.

**WebMCP hint.** When contract 2 and `webmcp_contract: 1` are both negotiated, `open` and
`navigate` results carry `webmcp_available: true | false` (left out when it could not be read): whether the page offers
`document.modelContext`. It is read in the isolated world like every other WebMCP check, and is a
hint only; `webmcp_discover` stays the source of truth.

### Contract 2 action primitives

Contract 2 also adds four actions, more `scroll`, `wait` and `press` params, four error codes and
error details. All of them exist only on a connection that settled on contract 2: a contract 1
connection refuses each with `unsupported_capability` before anything touches the page, and never
sees the new codes or details. No capability is added; the actions run in Standard mode (page
script) and in Advanced mode (the debugger adapter, with the same fixed CDP method list).

| Action | Class | Params | Result |
|---|---|---|---|
| `select` | interact | `{tab, ref, generation, value? \| label?, return_snapshot?}` (exactly one of `value`, `label`) | `{tab, url, title, value?}` (+ the inline snapshot fields): `value` is the label of the option now selected |
| `hover` | interact | `{tab, ref, generation, return_snapshot?}` | `{tab, url, title}` and the inline snapshot when asked |
| `history` | interact | `{tab, op:"back"\|"forward"\|"reload", return_snapshot?}` | `{tab, url, title}` and the inline snapshot when asked |
| `extract` | read | `{tab, ref, generation, kind:"text"\|"table"\|"links"\|"attr", attr?, max_chars?}` (`attr` with `kind:"attr"` only; `max_chars` default 20000, max 60000) | `{tab, url, title, generation, kind, text? \| rows? \| links? \| value?, truncated}` |

- **`select`** chooses one option of a native `<select>` or an ARIA listbox/combobox, matching
  `value` exactly, else `label` exactly, then `label` whatever the case. A missing option is
  `element_not_found` and a disabled one `element_disabled`; nothing changes. A dropdown that is a sensitive field is
  `sensitive_field`. An option whose label (or the dropdown's name) reads as a high-risk action asks
  the person in the side panel first, like `click`; in Advanced mode no key is sent when the
  keyboard would pass such an option on the way.
- **`hover`** moves the pointer over the element and presses nothing. A disabled element may be
  hovered; a covered one is refused.
- **`history`** goes back, forward or reloads the agent's own tab. A step with nowhere to go is
  `invalid_params`. The landing page is checked against the grant like any navigation
  (`origin_not_granted`), and the generation is bumped. On a landing page outside the grant the
  extension steps the tab back the other way before answering. Back and forward on a shared tab
  are refused with `origin_not_allowed`.
- **`extract`** reads one element without the rest of the page: its visible text (one line per
  block), the table it is or sits in, or the first shown table a landmark's region holds, as rows of cells (at most 200 rows,
  50 cells, 300 characters a cell), its visible `http(s)` links resolved (at most 200), or one
  allowlisted attribute (`href`, `title`, `aria-label`, `alt`, `placeholder`, `role`; an address only
  when it is `http(s)`; an attribute the element lacks, or another address, comes back without `value`). Hidden content, scripts and frames inside the element are left
  out, and every sensitive field reads `[redacted]`, whichever kind is asked. A `table` request where
  there is no table is `element_not_found`.
- **`scroll`** takes `{tab, ref?, generation?, direction:"up"|"down"|"left"|"right"|"into_view",
  amount?}`. With a `ref` it scrolls the nearest scrollable container around that element (or the
  region a landmark ref names) instead of the window; `into_view` brings the element into view and
  needs a ref. `ref` and `generation` go together.
- **`wait`** takes `{tab, until, ..., timeout_ms?}`: `until: "text" | "text_gone"` with `text`,
  `until: "url_contains"` with `url_substring`, `until: "ref_visible" | "ref_gone"` with `ref` and
  `generation`, or `until: "dom_idle"` with `idle_ms?` (100 to 2000; no DOM change for that long,
  500 ms by default). The page watches for it itself; it ends with `timeout` after `timeout_ms`
  (1 to 10000, 10 s by default). Text the
  snapshot hides (sensitive values, hidden content) never satisfies `text`, so a wait cannot probe
  for it. `url_contains` checks the tab's address against the grant on every poll.
- **`press`** takes `modifiers?: ("Shift"|"Control"|"Alt"|"Meta")[]` and the key `a`. Only these
  combinations pass: `Shift` with Tab, Enter or an arrow key, and `Control` or `Meta` with `a`
  (select all, only in an editable field that is not sensitive). `Alt`, two modifiers and every
  browser shortcut cannot be written and are `invalid_params`.

**Error codes.** On a contract 2 connection four codes refine `element_not_interactable`;
a contract 1 connection still gets `element_not_interactable` for each:

| Code | Meaning | `details` |
|---|---|---|
| `element_obscured` | Something covers the element where the press would land | `obscured_by_role`: `dialog`, `banner`, `menu`, `tooltip` or `overlay` |
| `element_disabled` | The element is disabled | |
| `element_not_visible` | The element is not shown | |
| `human_step_required` | A step only the person can do is in the way | `reason`: `login_required`, `captcha_detected`, `mfa_required` or `payment_form` |

**Error details.** On a contract 2 connection an error may carry
`details: {obscured_by_role?, reason?, next_step?}`. `next_step` is one of `snapshot` (after
`stale_ref`, `element_not_found` and `outcome_unknown`), `dismiss_overlay` (`element_obscured`),
`scroll_into_view` (`element_not_visible`), `wait_and_retry` (`element_disabled`) and `ask_person`
(`sensitive_field`, `human_step_required`). Every value is a fixed word from these lists, so nothing
read from the page travels in `details`. A contract 1 connection gets no `details`. A contract 2
Gateway released before it knew `next_step` refuses such a result with `INVALID_REQUEST`; the
extension then sends the same result once more without `next_step` (and without `details` when
nothing else is left in it), and logs a second refusal without retrying again.

The additions are checked against
`tests/contract-fixtures/connected-browser-relay-v2/action-primitives.json`, written by hand from
`nextlevelbuilder/dewee#3764` until the Gateway exports it.

## Visual contract 1

Lets a vision model that looked at a screenshot say which element it means, without a coordinate
ever being clicked. A screenshot reports the geometry of its own capture, and `resolve_visual`
turns a box drawn on that capture into a ref the snapshot already handed out; the agent then uses
the ordinary `click` or `type` with that ref. Both are negotiated, so a Gateway that does not
know them sees no difference. The Gateway side is `nextlevelbuilder/dewee#1364`; until it ships,
the extension's tests run against `tests/contract-fixtures/connected-browser-visual-v1`, written by
hand from that issue.

**Negotiation.** The extension sends `visual_contract: 1` as the last field of
`browser.device.attach`, after `relay_contract`, `recipe_contract`, (when action checks are on) `qgp_contract` and (when
the person has them on) `observation_contract` and `batch_contract`, and only in an attach that announces the
`advanced` capability (the Advanced build with the person's opt-in on). A Gateway that accepts the
field agrees to the contract. A Gateway that refuses it with `INVALID_REQUEST` and
`params must be an object with only the documented fields: json: unknown field "visual_contract"`
gets one retry without it, on self-hosted and Cloud connections alike. A Gateway that names
`relay_contract` instead gets its retry without `visual_contract` as well, and so does a
self-hosted Gateway that names an older field (see [Methods](#methods-extension--gateway)): the
field builds on relay contract 2, so a Gateway that does not know an older one does not know it
either. `qgp_contract` is negotiated on its own and is kept when `visual_contract` is dropped. The
negotiation is repeated on every attach; turning Advanced mode off re-attaches without the field.
On a connection without the contract a screenshot result is exactly the contract 1 one (the capture
is not even measured) and `resolve_visual` fails with `unsupported_capability`.

**Capture.** `screenshot` takes the same params. Its result gains `capture`:

| Field | Meaning |
|---|---|
| `id` | UUID naming this capture in `resolve_visual`. Random per screenshot |
| `digest` | SHA-256 of the JPEG bytes in `data_base64`, hex |
| `captured_at` | RFC 3339 time |
| `grant_id`, `generation`, `origin` | What the capture is bound to: the grant it was taken under, the snapshot generation its refs belong to, and the origin of the page in the picture |
| `source` | `{width, height}` of the image Chrome captured, in pixels |
| `image` | `{width, height}` of the JPEG that is sent, in pixels |
| `scale` | `{x, y}`: `image / source`. 1, or less when the image was downscaled to fit 1.5 MB |
| `viewport` | `{width, height}` of the visible viewport in CSS pixels |
| `scroll` | `{x, y}`: how far the page was scrolled, in CSS pixels |
| `pixel_ratio` | `{x, y}`: captured pixels per CSS pixel (screen density times browser zoom), measured for this capture |
| `page_scale?`, `zoom?` | Pinch zoom and browser zoom of the tab, when Chrome reported them. A capture has geometry only at `page_scale` 1 |
| `masks` | `[{x, y, width, height}]`: the blacked-out rectangles in pixels of `image` (at most 1024). Positions only; nothing says what a mask hides |
| `refs?` | `[{ref, box}]`: where the elements with a ref of `generation` are, `box` as fractions of the image (at most 400) |

A point of the image maps back to the page as: image pixel = fraction × `image`; captured pixel =
image pixel / `scale`; CSS pixel of the viewport = captured pixel / `pixel_ratio`; page coordinate
= CSS pixel + `scroll`. All four have their origin at the top left of the visible viewport.

Everything in `capture` is measured, never assumed. The pixel ratio comes from the viewport Chrome
reports in device pixels, cross-checked against the captured image (which may also show a
scrollbar). When it cannot be shown, when the page is pinch-zoomed, when the generation moved
while the picture was taken, or when there are more masks than the list holds, the result has no
`capture` and is the contract 1 result; `resolve_visual` then has nothing to resolve against.
`refs` lists only elements that take input (no landmarks), in frames the grant covers, that are
at least partly on screen (the box is clipped to the viewport), and never a sensitive field or
anything else a mask covers. It is left out when the page has more refs than are measured, so a
missing box is never taken for a missing element. The boxes are measured between the two layout
measurements that the screenshot already requires to agree.

The capture is still viewport-only and the image is still never stored. The extension keeps, per
tab and in memory only, the measurements of the latest capture (sizes, viewport, pixel ratio,
masks; not the image, its digest or the ref boxes) so it can check a later `resolve_visual`. They
are good for 60 seconds, and are dropped when the tab navigates, reloads or closes, when its grant
ends, on Pause and Stop, when the connection drops, and when the device is forgotten. A restarted service worker knows no capture.

**Resolving a box.** `resolve_visual` takes `{tab, capture_id, box}`; `box` is
`{left, top, right, bottom}` as fractions of the image (0 to 1, `left < right`, `top < bottom`).
Anything else, extra fields included, is `invalid_params`. The box is a hint from outside and is
treated as untrusted:

1. The capture must be the tab's latest one, with this `capture_id`, taken under the same grant
   and agent, for the tab's current generation and origin, and not older than 60 seconds.
2. The box must not touch a mask.
3. It is converted to CSS pixels with the numbers measured for that capture, and the viewport must
   be the one the capture showed (same size, scroll position, pinch zoom and browser zoom).
4. It is compared with the boxes, measured now, of the elements that have a ref of that generation
   (the same set as `refs`). It names an element only when their intersection over union is at
   least 0.5 and at least 0.2 above every other element's. There is no "closest" answer.
5. That element must still exist, be enabled and be no sensitive field, and a pointer at the
   centre of the element itself (not of the box) must reach it, without scrolling.
6. Grant, Pause/Stop, tab ownership, origin and the capture binding are checked again before the
   answer is given.

The answer is the existing ref with the element's `role` (at most 64 characters) and `name` (at
most 200), or `resolved: false` with one `refusal`:

| `refusal` | Meaning | `resnapshot` |
|---|---|---|
| `stale_capture` | The capture is unknown, replaced, too old, or the page is no longer what it showed (navigated, scrolled, resized, zoomed, new generation, refs from the Standard engine) | `true` |
| `no_target` | No element with a ref is where the box is | `true` |
| `ambiguous` | The box fits more than one element, or the page has more refs than are measured | `false` |
| `covered` | Something else is in front of the element, or its centre is off screen | `false` |
| `not_interactable` | The element is disabled or hidden | `false` |
| `masked` | The box touches a blacked-out area, or the element is a sensitive field | `false` |

`resnapshot: true` means a new `snapshot` and `screenshot` may help. A refusal is a normal
result (`ok: true`), not an error; grant, policy and transport failures use the existing error
codes. `resolve_visual` is read-class: it never clicks, types, scrolls, focuses or creates a ref,
and it sends the page no input. The `click` or `type` that follows is an ordinary command with
`{ref, generation}` and passes every check a command passes (grant, generation, origin,
sensitive-field refusal, approval for a high-risk target). There is no action that takes a point
or a box as its target.

A Gateway may also match a model's box against `refs` itself and send no `resolve_visual` at
all; `refs` is there for that. `resolve_visual` adds what only the device can see at that
moment: that the page did not move since the capture, and that the element is enabled and not
covered.

The visual contract adds one action. It adds no error code, press key, capability or debugger
method: it uses `DOM.getContentQuads`, `DOM.getNodeForLocation` and `Page.getLayoutMetrics`,
which the screenshot and click paths already use.

## Action checks (QGP contract 1, proposed)

Optional postconditions on an action, off unless the person turned them on in the extension, and
negotiated separately from the relay contract. The full description is
[qgp-browser-postconditions.md](qgp-browser-postconditions.md); the Gateway side
(`nextlevelbuilder/dewee#1553`) has no wire definition yet, so this is the extension's proposal
(`tests/contract-fixtures/qgp-browser-v1-proposed`). In short:

- **Attach.** `qgp_contract: 1`, sent after `relay_contract` and `recipe_contract` (and before `visual_contract`) only while action checks are on. A
  Gateway that refuses it with `... unknown field "qgp_contract"` gets a retry without that one
  field; `relay_contract` and the others are kept. Dropping `relay_contract` likewise keeps
  `qgp_contract`.
- **Command.** A `qgp` field beside the envelope of `browser.command` on `click`, `type`, `press`,
  `navigate` and `webmcp_invoke` (checks to run after the action), on `snapshot` (a read-only look
  at an earlier command, `qgp.subject.command_id`) and on `screenshot` (the one screenshot a report
  offered, `qgp.visual_ref`). The envelope, params and results of contract 1 and 2 are unchanged.
- **Result.** A `qgp` report beside `result` or `error` in `browser.command.result`: how the action
  ended (`execution`) and what the checks found (`verdict`), as two separate fields, metadata only.
  `ok` keeps its meaning.
- **Refusals.** `qgp` on a connection that did not negotiate it: `unsupported_capability`. A `qgp`
  the extension cannot validate strictly, or on another action: `invalid_params`. Both before the
  ack; nothing runs. No error code is added.

## Recipes (proposed)

**Proposed, not served yet.** [dewee#3765](https://github.com/nextlevelbuilder/dewee/issues/3765)
names the pieces (`recipe_run`, the Semantic Locator, `recipe_drift`) but fixes no JSON. What follows
is what this extension implements, with golden fixtures in
`tests/contract-fixtures/browser-recipes-proposed/contract.json`; the reasons are in
[ADR-005](adr/adr-005-declarative-recipes-and-workflow-recorder.md). The Gateway decides which
recipe runs and when; the extension only runs the steps it is sent.

**Negotiation.** `browser.device.attach` carries `recipe_contract: 1` right after
`relay_contract` (before `qgp_contract` and `visual_contract`, when those are sent). A Gateway that knows it echoes `recipe_contract: 1` in the attach result. One
that does not refuses the attach by name (`... unknown field "recipe_contract"`), and the extension
attaches again without it, keeping `relay_contract: 2`. A refusal that names `relay_contract` drops
both fields. On a connection that did not negotiate `recipe_contract: 1`, `recipe_run` answers
`unsupported_capability` and nothing runs.

**Command.** `recipe_run`, class `interact`, capability `browser.control`:

```json
{ "tab": "t1", "recipe_id": "rcp_export_invoices", "recipe_version": 3,
  "origin": "https://shop.example.test", "name": "Export invoices",
  "steps": [
    { "action": "navigate", "url": "https://shop.example.test/invoices?month={{month}}" },
    { "action": "type", "locator": { "role": "searchbox", "name": "Search invoices" }, "param": "query" },
    { "action": "click", "locator": { "role": "button", "name": "Filter", "exact": true, "landmark": "form \"Invoices\"" } },
    { "action": "wait", "text": "Results" },
    { "action": "extract", "locator": { "role": "link", "name": "Download", "nth": 0 } }
  ],
  "params": { "month": "2026-11", "query": "acme" } }
```

- `steps`: 1 to 30, from the allowlist `navigate`, `click`, `type` (`submit?`), `select`, `press`
  (`key`, the `press` keys), `wait` (`ms` or `text`) and `extract`. Unknown step fields are refused
  (`invalid_params`). `select` steps are accepted by the schema but a recipe that holds one is
  refused whole with `unsupported_capability` before anything runs, until the recipe runner
  supports `select` steps.
- `origin`: one exact origin, which must be in the grant (`origin_not_granted` otherwise). Every
  step except `navigate` runs only while the tab shows it; a `navigate` must stay on it.
- `params`: values for one run, at most 30. A `type` step names its value by `param`; a `navigate`
  URL may hold `{{param}}` placeholders, filled URL-encoded. A missing value is `invalid_params`
  before anything runs. The extension never stores or logs `params`. A password, payment or
  one-time-code field is never typed into, whatever the parameter is called.
- `postconditions` and a step's `postcondition` are accepted and not verified.

**Semantic Locator.** `{ role, name, exact?, landmark?, nth? }`, matched against the interactive
outline of the page as it is when the step runs. `name` is a case-insensitive substring, or the
whole name with `exact: true`; `landmark` is a landmark as the outline prints it (`form` or
`form "Sign in"`); `nth` is 0-based among the matches. Exactly one control must be left: the
extension never picks the closest.

**Recipe Receipt.** A recipe with a `click`, `type`, `select` or `press` step shows the person one
card before its first step: the agent, the recipe's name and origin, and every step as text, with
the start of each value (none for a parameter named like a credential). It is denied
(`approval_denied`) when no panel is open, the panel closes or the person says no, and taken down
with the run's own error when Pause or Stop is pressed, the grant ends or the tab leaves the site.
It covers only what it showed: a step whose control has another name than the card showed and
needs confirmation under the [approval rule](#approval) gets its own card, and so does every
`press` of `Enter`. A recipe with only `navigate`, `wait` and `extract` steps shows no card.

**Result.** Once steps start, the command answers `ok: true` with a report:

```json
{ "tab": "t1", "url": "https://shop.example.test/invoices", "title": "Invoices",
  "recipe_id": "rcp_export_invoices", "recipe_version": 3,
  "status": "drift", "completed_count": 2, "stopped_reason": "recipe_drift",
  "steps": [
    { "step_index": 0, "action": "navigate", "status": "ok", "elapsed_ms": 412, "postcondition_verdict": "skipped" },
    { "step_index": 1, "action": "type", "status": "ok", "elapsed_ms": 38, "postcondition_verdict": "skipped" },
    { "step_index": 2, "action": "click", "status": "drift", "elapsed_ms": 9, "postcondition_verdict": "skipped" }
  ],
  "drift": { "step_index": 2, "reason": "not_found", "role": "button",
    "candidates": [ { "role": "button", "name": "Apply filter", "landmark": "form \"Invoices\"", "hint": "", "disabled": false } ] } }
```

- `status`: `completed`, `drift` or `failed`. `stopped_reason` is `recipe_drift` or the error code
  of the step that failed; `steps[].code` repeats it for that step. An `extract` step adds
  `extracted: { role, name, state }`: what the outline prints for the control, never a field value.
- `effect_unknown: true` is set only when the step that failed may have changed the page. Drift,
  a refusal (`sensitive_field`, `element_not_interactable`, `approval_denied`, ...) and a failed
  `wait` leave it out, however many earlier steps ran.
- `drift.reason` is `not_found` or `ambiguous`. `candidates` holds at most 15 controls: those with
  the locator's role, or the matches when it is ambiguous. No candidate is a sensitive field or
  carries a value; names are cut to 120 characters and hints to 80. They are text from the page:
  treat them as untrusted data like snapshot text. A grant without `browser.read` gets an empty list.
- `postcondition_verdict` is always `skipped`. The extension never reports `pass`.
- The error envelope is used, as for every command, when the recipe could not start (`invalid_params`,
  `origin_not_granted`, `unsupported_capability`, `capability_not_granted`, `approval_denied`) or
  the run itself was ended (Pause, Stop, a revoke, the deadline, the tab closing): `outcome_unknown`
  once any step had an effect.
  It is also used when the tab's address cannot be reported at the end (the tab left the grant's
  origins, or Chrome site access is gone): the report is dropped, with that error, or
  `outcome_unknown` once any step had an effect.
- The command's `deadline` covers the whole run, including the time the person takes to read the
  receipt. The Gateway should set it accordingly; a receipt still waiting at the deadline is taken
  down and nothing runs.

The recipe contract adds no error code, press key or capability.

## Agent tool surface

The existing `browser` tool gains an optional `target` parameter:
`"managed"` (default, unchanged behaviour) or `"connected"`. With `connected` it
accepts only the actions above (`act` kinds map to click/type/press/wait; a
scroll is an `act` with `request.direction` and no kind, so the managed `kind`
enum stays unchanged; the Gateway should offer the contract 2 actions only on a contract 2 connection), plus an optional `device` name/id when the principal has
more than one online device. `evaluate`, `console`, cookies and raw CDP are never
available on `connected`. Connected browsing is off unless the tenant enables it
with the builtin tool setting `browser` → `{"connected": true}` (feature flag),
either via `PUT /v1/tools/builtin/browser/tenant-config` or
`printf '{"connected":true}\n' | dewee --tenant <tenant> tools builtin config set browser --settings-file -`
(shallow-merges top-level keys by default; `dewee tools builtin config get|reset browser` inspects or removes the override).
On a Gateway without the managed browser the tool is connected-only: offered only
to agents of tenants with the flag on, its schema lists only connected actions,
and a call without `target:"connected"` returns "managed browser not enabled".

The tool runs only for runs bound to the person by the credential that started
them (direct chat over an owner-bound API key or an authenticated session). Runs
from chat channels are refused (`permission_denied`) until verified account
linking exists. A command still running when its grant expires is cancelled
(`grant_expired`); a revoked grant reports `grant_revoked`, also for a command in
flight (an acknowledged interact command reports `outcome_unknown` in both cases).
`screenshot` is refused (`permission_denied`) before the device is asked when the
run's workspace is shared with other people, because the image is stored as a
file in that workspace.

The Gateway also checks every result: content from a page outside the grant is
withheld (`origin_not_granted`), the `tabs` list hides the title and URL of tabs
on ungranted origins, and page content is wrapped as untrusted external content
before the agent sees it. For `navigate` the Gateway checks the target URL; the
extension also requires the current page to be granted.

## Approval

- Grants are approved only in the extension UI by the device owner.
- `interact` actions whose target looks like submit/publish/delete/payment
  (`type` with `submit:true`, or `click` on an element whose name matches the
  extension's high-risk list) need a per-action local confirmation; denial or
  closing the panel returns `approval_denied`. The extension applies this; the
  Gateway forwards `class` so UIs can show it.

## Evals

The release gates for this contract (out-of-grant blocking, no duplicate irreversible action,
redaction, command success, reconnect time) are checked by the Gateway's eval harness described in
[browser-use-evals.md](https://github.com/nextlevelbuilder/dewee/blob/dev/docs/browser-use-evals.md).
