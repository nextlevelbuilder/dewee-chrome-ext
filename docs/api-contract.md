# Dewee Extension API contract (v1)

The extension talks to Dewee through one versioned HTTP contract, served in two places:

| Mode | Base URL | Credential | Served by |
|---|---|---|---|
| Self-hosted | `{gatewayOrigin}/v1/extension` | Personal API key, owner-bound and tenant-bound, scopes `operator.read` + `operator.write` | Dewee Gateway (Go) |
| Dewee Cloud | `{cloudOrigin}/api/extension/v1` | OAuth access token from the Extension OAuth client (Authorization Code + PKCE) | CCP app (`apps/dewee-app`), which calls the Gateway through the existing signed provisioning routes |

Both bases expose the same paths, bodies and stream frames, so the extension has one typed client (`src/api/dewee-client.ts`) with two auth adapters. The Gateway stays authoritative for agents, sessions, runs, UI actions, RBAC and the encrypted credential store; the extension never decides permissions.

Source of truth for this contract: this file plus the Zod schemas in `src/protocol/`. Backend changes live in `nextlevelbuilder/dewee` (see "Backend status" at the end of this file).

## Conventions

Connected-browser attachments send `shared_tab_contract:1`, including reconnects
and capability changes. This promises exact shared-tab and current-origin checks
before execution; a Gateway refuses shared-tab commands from older attachments.
For legacy self-hosted Gateways only, the extension retries once without the
field when the Gateway returns the exact unsupported-field refusal. Cloud
connections and all other errors never use this compatibility retry.

Attachments also send `relay_contract:2`. A Gateway that accepts the field agrees to contract 2
(a lower `relay_contract` in its attach result wins); one that refuses the field by name gets one
retry without it and the socket stays on contract 1. Contract 2 actions, parameters, error codes
and error details are used only on a contract 2 socket; on a contract 1 socket such a command fails
with `unsupported_capability`. See
[connected-browser-relay-contract.md](connected-browser-relay-contract.md#contract-2-action-primitives).

- JSON bodies use `snake_case`. Requests carry `Authorization: Bearer <token>` and `Content-Type: application/json`. Cookies are never used or accepted by these routes.
- Errors use one envelope and an HTTP status:

  ```json
  { "error": { "code": "forbidden", "message": "Human-readable text", "retry_after_seconds": 30, "details": {} } }
  ```

  | Status | `code` examples | Client behavior |
  |---|---|---|
  | 400 | `invalid_request` | Show message; do not retry. |
  | 401 | `unauthenticated`, `token_expired`, `token_revoked` | Cloud: one refresh attempt, then sign out. Self-hosted: mark profile as needing a new key. Never fall back to another profile or workspace. |
  | 403 | `forbidden`, `owner_binding_required`, `scope_required`, `setup_human_actor_required`, `membership_suspended` | Show the reason; keep the session; no retry. |
  | 404 | `not_found` (also for a workspace the caller is not a member of) | Show "not found or no access". |
  | 409 | `action_closed`, `action_in_progress`, `response_conflict`, `rotate_required`, `run_in_progress`, `continuation_sent`, `continuation_in_progress`, `conflict` | Reload the action or run state from the server. Clients treat any 409 this way, including codes not listed. |
  | 429 | `rate_limited` | Wait `retry_after_seconds` (or `Retry-After`). |
  | 5xx | `runtime_unavailable` | Backoff and retry reads; never replay a chat send or action respond automatically. |

- The Gateway rate limits every route except `chat/abort` per API key, so a run can always be stopped. Reads (`me`, `workspaces`, `agents`, `sessions`, `sessions/{key}/status`, `chat/history`, `actions`) share one bucket; `chat/stream`, `actions/{id}/respond` and `quick/run` each have their own.
  - A refused write (`chat/stream`, `actions/{id}/respond`, `quick/run`) shows the wait time and leaves retry to the person. The client never sends a write again by itself.
  - A refused read is sent again by the client, because a read changes nothing and opening the panel sends several at once (profile, workspaces, agents, sessions, history, run status, pending actions). Refused reads are retried one at a time, each one hint (`retry_after_seconds` or `Retry-After`, 1 s without one) after the previous, since a drained bucket refills one request per hint. One read is retried at most twice, and never when its turn would come more than 10 s later; the 429 is then surfaced as before (the conversation shows "Could not load this conversation" with "Retry"). Cloud's `browser/status` read follows the same rule.
- A workspace `viewer` can read (status, agents, sessions, history, actions) but gets 403 `forbidden` on stream, abort and respond, whatever the key's scopes. A run uses the lower of the tenant role and the key's role.
- Error messages never echo submitted values.
- `Cache-Control: no-store` on every response.
- CORS: only exact `chrome-extension://<id>` origins configured by the operator are reflected; `Access-Control-Allow-Credentials` is never sent.

## Endpoints

### `GET /me`

```json
{ "user": { "id": "u_123", "email": "a@b.c", "display_name": "An" },
  "auth": { "mode": "api_key", "scopes": ["operator.read", "operator.write"], "expires_at": null } }
```

`mode` is `api_key` (self-hosted) or `oauth` (Cloud).

### `GET /workspaces`

```json
{ "workspaces": [ { "id": "ws_1", "name": "Acme", "role": "owner", "status": "active" } ] }
```

- Cloud: every workspace where the user has a membership. `status` is `active`, `suspended` or `not_ready`; the panel lists the others but only opens `active` ones.
- Self-hosted: exactly one entry, the key's tenant (`id` = tenant UUID).
- `role` is `owner`, `admin`, `member` (Cloud) or `owner`, `admin`, `operator`, `viewer` (Gateway). The UI only uses it for hints; the server enforces.

All paths below are under `/workspaces/{workspace_id}`. A workspace the caller cannot access returns 404.

### `GET /workspaces/{id}/agents`

```json
{ "agents": [ { "key": "super-agent", "id": "uuid", "name": "Super Agent", "status": "active", "model": "gpt-5", "provider": "openai", "is_super": true } ],
  "super_agent_key": "super-agent" }
```

Only active agents the caller may chat with. `is_super` is true for `agent_key == "super-agent"` or the workspace's onboarding Super Agent id. The client pins it first.

**Proposed, not served yet ([dewee#3853](https://github.com/nextlevelbuilder/dewee/issues/3853)):** a top-level `page_context_versions: [1]` lists the Page Context Attachment envelope versions this workspace accepts on `chat/stream`. The client reads it leniently: absent, empty or malformed means none, and then it reads no page and sends no `page_context`.

**Proposed, not served yet ([dewee#3765](https://github.com/nextlevelbuilder/dewee/issues/3765)):** a top-level `browser_recipe_versions: [1]` lists the browser recipe contract versions this workspace serves. Read the same way: absent, empty or malformed means none, and then the client shows no workflow recorder, lists no recipes and calls neither recipes route.

### `GET /workspaces/{id}/browser/recipes` (proposed)

```json
{ "recipes": [ { "id": "rcp_export_invoices", "name": "Export invoices", "shortcut": "export-invoices", "origin": "https://shop.example.test", "status": "verified" } ] }
```

The recipes of the workspace the caller may use. No query string: the client asks for the whole list and filters it by the origin of the tab in front, so the site a person is on is not sent to ask. `shortcut` is `[a-z0-9][a-z0-9-]{0,31}`; `origin` is one exact origin; `status` is the Gateway's word and is shown as it is. An entry the client cannot read is dropped; the first 200 are kept. Choosing one in the composer writes `/<shortcut> ` into the draft; the person sends it and the Gateway decides what runs.

### `POST /workspaces/{id}/browser/recipes` (proposed)

Saves a recorded workflow as a draft. Sent once, never retried by the client.

```json
{ "recipe_contract": 1, "name": "Export invoices", "shortcut": "export-invoices", "origin": "https://shop.example.test",
  "steps": [
    { "action": "click", "locator": { "role": "link", "name": "Invoices", "exact": true } },
    { "action": "select", "locator": { "role": "combobox", "name": "Month", "exact": true }, "param": "month" },
    { "action": "type", "locator": { "role": "searchbox", "name": "Search invoices", "exact": true }, "param": "query", "submit": true }
  ] }
```

Response: `{ "recipe": { "id": "rcp_export_invoices", "status": "draft" } }`. Steps are `click`, `type` and `select` only, 1 to 30, each with a Semantic Locator ([relay contract](connected-browser-relay-contract.md#recipes-proposed)). A draft never carries a value: a field is a parameter name (`[a-z][a-z0-9_]{0,39}`). The Gateway should validate it the same way, own the draft/verified life cycle, and treat locator names as untrusted page text.

### `GET /workspaces/{id}/sessions?agent_key=&limit=20&offset=0`

```json
{ "sessions": [ { "key": "agent:super-agent:app:direct:u_123-1a2b3c4d", "agent_key": "super-agent", "title": "…", "updated_at": "2026-10-11T10:00:00Z", "message_count": 12 } ],
  "total": 1, "limit": 20, "offset": 0 }
```

Only the caller's own `app` channel sessions. `limit` is 1–50. The panel reads 50 at a time and asks for the next page with `offset` ("Show more") while `total` says there are more; an empty page ends the list. The title filter in the panel narrows what is already loaded and sends nothing.

### `POST /workspaces/{id}/chat/history`

Request `{ "session_key": "…", "cursor": "…", "limit": 50 }` (cursor and limit optional).

```json
{ "session_key": "…", "cursor": "…", "next_cursor": "…", "reset": false,
  "messages": [ { "id": "m1", "role": "user", "content": "Hi", "created_at": "…" },
                { "id": "m2", "role": "assistant", "content": "Hello", "created_at": "…" } ] }
```

History is a follow log. `cursor` is a message position (`0` = oldest, default `0`), `limit` is 1–200 (default 50), and `next_cursor` is the position after the last message returned. A page shorter than `limit` means the end. `reset: true` means the cursor is past the end, and `next_cursor` is then the log length; a client that was following reads again. The cursor is at most 9 digits. The panel first asks with a cursor past the end to learn the length, follows only the newest 1,000 messages, and reveals them 50 at a time.

Roles are `user`, `assistant` or `tool`; ids are `m<position>`. System messages and Gateway setup-turn markers are never returned, and tool output is redacted. Turns the server wrote itself are returned only with `injected: true` (below). A session that does not belong to the caller returns 404.

A message carries `injected: true` when the server, not the model or the person, wrote it. Since [dewee#1045](https://github.com/nextlevelbuilder/dewee/pull/1045) a run stopped before replying stores an injected assistant turn with the marker content `[Stopped before replying]`. The panel shows an injected assistant turn as an empty reply labelled "Stopped", like a live Stop, and never shows the marker text; it drops any other injected message, and never counts an injected user turn as one the person sent.

`injected_kind` (optional string) names what an injected message stands for. The panel matches on it and never on `content`: `"stopped_turn"` on an assistant message renders the translated note "Stopped before replying". An injected message with a kind the panel does not know is dropped. A message without `injected` renders as before whatever its text says, so until the history route sends `injected: true` with `injected_kind: "stopped_turn"` for that turn, a marker that arrives as plain assistant text is shown as text.

### `POST /workspaces/{id}/chat/stream`

Request:

```json
{ "agent_key": "super-agent", "message": "Hello", "session_key": "optional", "setup_action_id": "optional uuid" }
```

- `session_key` absent starts a new server-generated session; the key is returned in `chat.started`.
- `setup_action_id` sends the Gateway-composed continuation of a resolved card instead of `message` (which must then be empty). The client never writes the continuation text itself.
- A `message` starting with `[[dewee:` is rejected (400).
- **Proposed, not served yet ([dewee#3853](https://github.com/nextlevelbuilder/dewee/issues/3853)):** `page_context`, optional, is the Page Context Attachment v1 envelope (`docs/page-context-contract.md` in Dewee; vendored in `tests/contract-fixtures/page-context-v1`): what the panel captured from the page the person is viewing, for this one run. Valid only with `message`, never with `setup_action_id`. The client sends it only when the agents response listed version 1, so today's servers, which refuse unknown body fields, never see it. An envelope the server refuses returns 400 with `error.details.reason` `page_context_invalid` or `page_context_unsupported` before any run starts; the client shows the error and offers "Send without the page", and never resends by itself. Limits: 64 KiB encoded; `url` 2048 bytes; `title` 300, `description` 1000, `selection` 2000 and `content.text` 12000 code points; unknown fields are refused. The client sets `source: "browser_active_tab"` and `trust_level: "untrusted"`; the runtime assigns both itself. See [page-context-threat-model.md](page-context-threat-model.md).

```json
{ "agent_key": "super-agent", "message": "What does this cost?", "session_key": "optional",
  "page_context": { "version": 1, "url": "https://shop.example/products/blue-mug", "title": "Blue mug", "captured_at": "2026-11-08T07:00:00.000Z",
    "content": { "format": "markdown", "text": "# Blue mug\n\nPrice: 12 USD", "truncated": false },
    "source": "browser_active_tab", "trust_level": "untrusted" } }
```

Response: `text/event-stream`, one frame per event, terminated by `message.completed`, `chat.error` or `chat.stopped`:

| Event | Data |
|---|---|
| `chat.started` | `{ "run_id", "session_key", "agent_key" }` |
| `message.delta` / `thinking.delta` | `{ "delta" }` |
| `tool.call.started` | `{ "tool_call": { "id", "name", "arguments", "via_agent"? } }` |
| `tool.call.completed` / `tool.call.error` | `{ "tool_call": { "id", "name", "result_summary", "error"?, "via_agent"? }, "ui_action"?: <dewee.ui-action.v1 envelope> }` |
| `reasoning.activity` | `{ "phase", "details" }` |
| `message.completed` | `{ "message": { "role": "assistant", "content", "created_at" }, "usage"?, "media"? }` |
| `chat.error` | `{ "code", "message", "recovery_action", "retry_after_seconds"? }` |
| `chat.stopped` | `{}` |

`reasoning.activity` drives a one-line status under the streaming reply. The panel shows its own translated text for the phases it knows (`tool_slow`, `injected_message`) and a generic "Working" for any other; `phase` and `details` are never rendered. `media` items are `{ "path", "content_type"?, "size"? }`. The panel lists at most 20 per reply as plain text (file name, type, size) and never loads or previews one. A download link is offered only for a self-hosted profile when `path` resolves to the Gateway's own origin under `/v1/files/` (the signed, short-lived file route); on Dewee Cloud, and for any other path, the entry stays text.

These are exactly the frames the Gateway already emits for CCP (`internal/http/provisioning_chat_stream.go`). `ui_action` is present only after the Gateway re-validated the card; the client validates again (`src/protocol/ui-action.ts`).

### `POST /workspaces/{id}/chat/abort`

Request `{ "session_key": "…", "run_id": "optional", "agent_key": "optional" }` → `{ "aborted": true }`.

### `POST /workspaces/{id}/quick/run`

**Specified, not on Dewee `dev` yet** ([dewee#3769](https://github.com/nextlevelbuilder/dewee/issues/3769) for the Gateway, [dewee#3770](https://github.com/nextlevelbuilder/dewee/issues/3770) for the Cloud BFF; see "Backend status"). One stateless Ask Dewee quick action over content the person chose on a web page. No session is created and nothing is written to chat history. The client is `DeweeClient.quickRun()`; the schemas are in `src/protocol/quick-run.ts` and the golden request bodies and streams in `tests/contract-fixtures/quick-run-v1`.

Request (strict JSON, at most 256 KiB, unknown keys refused with 400 `invalid_request`):

```json
{ "mode": "quick_generate | decision | memorize",
  "instruction": "the person's own prompt",
  "system_hint": "optional",
  "model_tier": "fast | balanced",
  "agent_key": "optional",
  "context": {
    "selection": "…", "surrounding": "…",
    "input": { "value": "…", "label": "…", "placeholder": "…" },
    "element_summary": "…",
    "media_urls": ["https://…"],
    "page": { "title": "…", "url": "https://…" } },
  "decision_questions": { "r1": { "type": "noul", "instructions": "…", "criteria": { "true": "…", "false": "…" } } },
  "confirmed_injection_override": true }
```

| Field | Limit | Sent for |
|---|---|---|
| `mode` | required | every request |
| `instruction` | 4000 characters | `quick_generate` (required); `memorize` (the person's note, optional). Never holds page text. |
| `system_hint` | 1000 characters | `quick_generate`, optional |
| `model_tier` | `fast` or `balanced` | `quick_generate` only; refused for `decision` |
| `agent_key` | agent key | `quick_generate` and `memorize`: the agent the person last used in the workspace, or the action's own. Absent: the workspace's Super Agent. Not sent for `decision`. |
| `context.selection` / `.surrounding` / `.element_summary` | 8000 / 2000 / 8000 characters | whatever the action is set to use; always an object, possibly empty |
| `context.input.value` / `.label` / `.placeholder` | 8000 / 200 / 200 characters | |
| `context.media_urls` | 20 http(s) URLs of at most 2048 bytes | passed as text; the server never fetches them |
| `context.page.title` / `.url` | 300 characters / http(s) URL of at most 2048 bytes | read from the tab by the service worker, never taken from the page script; the address goes without its fragment and credential-like query values |
| `decision_questions` | 1 to 16 questions, ids `r1`… and `overall` for a policy | `decision` only, and required there |
| `confirmed_injection_override` | `true` or absent | `memorize` only, and only after the person pressed "Continue anyway" on the guard's warning |
| `history` | at most 10 `{ "role", "content" }` turns, 60000 characters in all | `quick_generate` only: a follow-up typed in the result card ([dewee#4770](https://github.com/nextlevelbuilder/dewee/pull/4770)). Oldest first, alternating `user` (≤ 4000) and `assistant` (≤ 24000), ending with `assistant`; the first `user` turn is the action's own instruction and `instruction` is the new question. The page `context` is sent again and goes to the model once. Never sent over the chat fallback. Nothing is stored |

A decision question is `{ "type", "instructions", "criteria" }` with `instructions` of at most 500 characters: `noul` takes `{ "true": "…", "false": "…" }`; `score` takes an ordered list of 2 to 10 level descriptions; `choice` takes a map of option key to description, and the extension sends its options under the keys `o1`, `o2`, … in the order the person wrote them. A plain-language policy (such as the built-in **Slop Detect**) is compiled by `compilePolicyToQuestions()` into one `noul` per condition (at most 15) plus one `score` question `overall`, and all of them go out in **one** request: at most 16 questions per batch.

Response: `text/event-stream` with `Cache-Control: no-store`, terminated by `message.completed`, `quick.decision`, `quick.memorized`, `quick.stopped` or `quick.error`:

| Event | Data | Notes |
|---|---|---|
| `quick.started` | `{ "mode", "request_id", "agent_key"?, "trace_id"? }` | `run_id` is read in place of `request_id`, and `model` when present. |
| `quick.guard` | `{ "status": "clean" \| "suspicious" \| "malicious" \| "skipped", "confidence"?, "enforced"?, "reason"?, "confirmation_required" }` | The System One prompt-injection screen of the page content. `skipped`: the guard is off or could not answer (it fails open). |
| `message.delta` | `{ "delta" }` | `quick_generate` |
| `message.completed` | `{ "message": { "role": "assistant", "content", "created_at" }, "usage"?, "truncated"? }` | `quick_generate`. A bare `{ "text" }` is read too. `truncated: true`: the answer stopped at the output budget; the card says so. |
| `quick.decision` | `{ "answers": { "<id>": { "type", "value", "confidence"?, "probabilities"?, "legend"? } }, "confidence"?, "model"?, "usage"?, "unanswered"? }` | `decision`. `value` is the probability of yes (0 to 1) for `noul`, the chosen option key for `choice`, and the position on the rubric counted from 0 for `score`. The per-type names `probability`, `option` and `score` are read as well. |
| `quick.memorized` | `{ "id", "agent_key", "path" }` | `memorize` |
| `quick.stopped` | `{ "reason"?, "message"? }` | `reason: "injection_confirmation_required"` follows a `quick.guard` with `confirmation_required: true`: nothing was written. |
| `quick.error` | `{ "code", "message", "reason"?, "cause"?, "retry_after_seconds"? }` | See the codes below. |

How the client reads the stream:

- Frames are checked with Zod: strictly on the fields the extension acts on, leniently on extra keys. An unknown event, a payload that is not JSON, or one outside the documented shape is **dropped**; the run continues with the next frame. A `quick.guard` without a valid `status` and `confirmation_required` is dropped, and a run with no guard result is treated as flagged (no automatic replace).
- A `quick.decision` with more than 16 answers is dropped. One answer that is malformed or out of range (a probability outside 0 to 1, a score that is not a number) is counted as unanswered; the others are kept. An id missing from `answers` is unanswered.
- The verdict of a policy is computed in the extension by `evaluatePolicyVerdict()` from the probabilities and the overall score. The model's answers are never shown as a percentage it wrote itself. Hand-written `decision` questions are listed with their answers as text.
- A terminal frame that does not belong to the mode that was asked (for example `quick.decision` after a `quick_generate`) and a stream that ends without a terminal frame both end the run as a failure.
- The request is a write: the client never sends it again by itself, except the one retry after a 401 with a renewed credential, before any response was read. Stop aborts the request; there is no session to stop on the server.
- No frame's `message`, `reason`, `path`, `id`, `trace_id` or `agent_key` is passed to the web page. The page script gets a result (text, a verdict or "saved"), the guard status, or an error code it has its own words for.

Errors:

| Where | Code | What the person sees |
|---|---|---|
| HTTP 404, with or without an error envelope | (any) | The server has no quick actions: an older Gateway, or the `extension_quick_actions` feature flag is off for the gateway or the tenant (the flag answers exactly like an unmounted route). `quickRun()` throws `quick_run_unavailable`. See the fallback below. |
| HTTP 400 | `invalid_request` | "The action could not be completed." |
| HTTP 401 / 403 / 429 | `unauthenticated`, `forbidden` (a viewer, a suspended member), `rate_limited` | Signed out / not allowed / too many requests. Quick actions have their own rate-limit bucket. |
| `quick.error` | `decision_unavailable` | "Decisions are not turned on for this workspace." System One is off for the workspace, has no egress consent, or could not answer (`reason`: `mode_off`, `no_egress_consent`, `breaker_open`, `request_failed`, …). No verdict is shown. |
| `quick.error` | `model_failed` | "The action could not be completed."; with `cause: "provider_rate_limited"` it is shown as a rate limit with `retry_after_seconds`. |
| `quick.error` | `memory_failed`, `rate_limited`, `forbidden`, any other | A failure, a rate limit or a refusal, by code; an unknown code is a failure. |

**Injection guard.** `quick.guard` is passed to the page as a status. For a text result, anything but `clean` keeps the result in Preview: an action set to replace text automatically does not, and a warning is shown for `suspicious` and `malicious`. For `memorize`, `confirmation_required: true` means the server stopped before writing; the page shows the warning with "Continue anyway", and only a click the person made (`isTrusted`) sends the action again with `confirmed_injection_override: true`.

**Capability and fallback.** There is no capability field: the first request is the probe. On a 404 the client remembers, in memory only and for 60 seconds per profile and workspace, that the server has no quick actions.

- `quick_generate` is then sent as one `chat/stream` message for the agent the person last used (`src/protocol/quick-chat-fallback.ts`: the instruction first, the page content in a marked `<untrusted_page_context>` block). The result says that it was sent as a chat message, because that leaves a conversation in the side panel. While the 404 is remembered, generate actions skip the probe.
- `decision` (a policy or hand-written questions) and `memorize` have no other route. They report that quick actions are not available on the server, show no verdict and save nothing. They ask the server every time, so they work as soon as the flag is turned on.
- Only a 404 answered before any stream falls back. A refusal, a rate limit, a network failure or a stream that broke after it started is reported and never retried another way, so one action is never run twice.

### `GET /workspaces/{id}/sessions/{session_key}/status`

`{ "running": true, "run_id": "…" }`. Used after the panel reopens or the service worker restarts, to reconcile instead of re-sending.

### `GET /workspaces/{id}/actions?session_key=&status=pending`

`{ "actions": [ <dewee.ui-action.v1 envelope> ] }`. Reloads cards that were emitted while the panel was closed.

### `POST /workspaces/{id}/actions/{action_id}/respond`

Request (only these keys):

```json
{ "response": { "fields": { "name": "openai-prod" } }, "secret": { "api_key": "<typed by the person>" } }
```

- `secret` is accepted only for `secret_request` cards and only for declared `secret` fields (1–8 keys, each ≤ 16 KiB). `response` is ≤ 8 KiB.
- The caller must be a person (Gateway human-actor gate) with owner/admin on the workspace (Cloud) or owner/admin tenant role (self-hosted); otherwise 403 `setup_human_actor_required` or `forbidden`.

Response:

```json
{ "action": <envelope with new status>, "replayed": false,
  "result": { "target_type": "provider", "name": "openai", "connected": true, "credential_ref": "cred:v1:provider:<id>" },
  "continuation": { "session_key": "…", "agent_key": "super-agent", "setup_action_id": "<action id>" } }
```

The response never contains the secret. When `continuation` is present the client starts `chat/stream` with `setup_action_id`. The Gateway delivers a continuation at most once, so a client may resend a pending one, by hand or automatically, when it cannot tell whether the first one arrived: it is not a user message and cannot start a second run. A continuation counts as delivered only on `message.completed`, a 409 `continuation_sent` or a `chat.error` `setup_result_delivered`. `chat.started` is not proof: it is emitted before the first model call, and if the run fails before the result is saved (provider error, rate limit, exhausted credit) the Gateway releases the send lease, so the continuation can be sent again. The outcomes that settle a continuation (backend change [dewee#1047](https://github.com/nextlevelbuilder/dewee/issues/1047), implemented in [dewee#1022](https://github.com/nextlevelbuilder/dewee/pull/1022)):

| Code | Meaning | Panel |
|---|---|---|
| `continuation_sent` (409) | The continuation was delivered. | Drops the item silently (no error bubble) and reloads the conversation. |
| `setup_result_delivered` (`chat.error`, `recovery_action` `continue_in_chat`) | The continuation reached the agent's session, but the run then failed. It must not be resent. | Drops the item, shows the error's message and lets the person continue in the chat. |
| `continuation_in_progress` (409) | Another request holds a live send lease (renewed every 2.5 min, stale after 10 min). It may still fail and release, so delivery is not confirmed. The response carries a `Retry-After` header and `error.retry_after_seconds` (currently 5). | Keeps the item and sends it again after the server's hint (5 s without one), then 15 s, 30 s and every 60 s, while its session is shown and idle, for about 11 min after the first such answer; then shows "Continue". |

A 400, 404 or 410, or a 403 other than `scope_required` / `owner_binding_required`, means the card or continuation is invalid, gone or not allowed: the panel drops the item, says once that the card's result could not be delivered so the person should ask the agent again in chat (`continuation_refused`), and logs a `console.warn` with the status and code only. A 403 `scope_required` or `owner_binding_required` is a key problem the person can fix, so the item is kept, held, with "Continue" and the key error. Anything else is not proof of delivery: any other `chat.error`, a stream that closes early or drops after the response, Stop, or any other refusal, including an unknown 409 code. The panel keeps the item, held, and shows "Continue"; a held item is not sent automatically again.

## Cloud authentication (Extension OAuth client)

Public client `dewee-chrome-extension`, Authorization Code + PKCE S256, launched with `chrome.identity.launchWebAuthFlow`.

1. `GET {cloudOrigin}/oauth/extension/authorize?response_type=code&client_id=dewee-chrome-extension&redirect_uri=https://<extension-id>.chromiumapp.org/oauth2&code_challenge=<S256>&code_challenge_method=S256&state=<random>&scope=chat%20workspaces%20actions%20browser` (`browser` is what the connected browser's `enable` and `ticket` routes need; the person approves it on the consent screen)
   - Signs the person in with the existing web login if needed, shows a consent screen, then redirects to `redirect_uri?code=…&state=…`.
   - `redirect_uri` must exactly match an allowlisted URI (env `DEWEE_EXTENSION_REDIRECT_URIS`).
2. `POST /api/extension/v1/auth/exchange` `{ "grant_type": "authorization_code", "code", "code_verifier", "redirect_uri", "client_id" }`
   → `{ "access_token", "token_type": "Bearer", "expires_in": 900, "refresh_token", "refresh_expires_in", "scope" }`. Codes are single-use and expire after 60 s.
3. `POST /api/extension/v1/auth/refresh` `{ "refresh_token", "client_id" }` → same shape with a rotated refresh token. Reusing a rotated refresh token revokes the whole token family (replay detection).
4. `POST /api/extension/v1/auth/revoke` `{ "token" }` → `{ "revoked": true }`. Revokes the family.

Tokens are opaque, stored hashed, bound to user, client and audience `dewee-extension`. They are not web sessions and are never accepted by cookie routes; Google/GitHub tokens are never used as Dewee bearers.

## Generic agent credential requests

Agents without `setup_operator` may emit only `secret_request` / `oauth_request` cards through the `credential_request` tool, and only when a workspace owner/admin granted the agent a policy:

```json
{ "enabled": true, "targets": [ { "type": "provider", "provider_type": "openai", "modes": ["create", "update"] } ] }
```

The card uses the same `dewee.ui-action.v1` envelope, store, appliers, human-actor gate and continuation as setup cards. Holding the capability never allows reading, approving or submitting a credential. Policy is managed through the Gateway HTTP API, WS RPC and the `dewee agents credential-policy` CLI, by tenant owners/admins only.

Tool-issued cards expire after one hour. The Gateway re-checks the agent's current policy when the person responds; a revoked or narrowed policy cancels the card and the respond call returns `409` with the card's usual error `code` plus `error.details.reason: "credential_policy_revoked"` (dewee#1019). The panel maps that reason to its localized `error.credential_policy_revoked` message; any other or malformed `details` keeps the envelope's own `code`. Like every 409 on respond, the panel reloads the card (now cancelled) and shows the reason. Repeat requests for the same target in a session return the existing open card, and open cards are capped per conversation and per agent.

## Connected browser relay (WebSocket)

Only while the person turns on "Connected browser" (Settings, or *Turn on browser use* in the panel). Self-hosted: the service worker opens `wss://<gateway-origin>/ws` (`ws://` for loopback) and authenticates with the profile's personal API key in the `connect` frame; the gateway master token is never used. Dewee Cloud: see [Cloud browser routes](#cloud-browser-routes) for the relay ticket the worker connects with. The full frame, method, action and error contract is [connected-browser-relay-contract.md](connected-browser-relay-contract.md); the Zod schemas that enforce it are in `src/browser/protocol.ts`.

What the extension adds on its side of the contract:

- Only grants created from this browser are used. The extension remembers the `grant_id` returned by its own `browser.grant.create`; grants from `attach`, `browser.grant.list` or events with any other id, with a `device_id` other than this device's, or with an origin that is not an exact `scheme://host[:port]`, are ignored. A created grant whose origins, agents or capabilities differ from what the person approved is refused (`invalid_response`) and withdrawn with `browser.grant.revoke`. `browser.enroll` and `browser.grant.create` are sent only after `browser.device.attach` has completed on the current socket (`device_offline` until then). The Gateway must therefore return `device_id` on every Grant.
- Every command is checked again locally before it runs: grant present, not expired or revoked, agent in the grant, capability, exact origin of both the tab's current page and any requested URL, restricted pages (every `about:` page included, so `open about:blank` is refused), owned tab, Chrome host permission for that exact host, and local Pause/Stop.
- `ack` is sent after validation, and no work starts until the Gateway has answered it. A rejected ack means the command never runs: after `NOT_FOUND` (the Gateway already failed the command) no result is sent, after a closed socket or a request timeout a best-effort `cancelled` result is sent; a cancel, Pause/Stop, revocation or deadline that lands while the ack is pending also stops it before it runs (then a result with that code is sent). Once the ack is confirmed, exactly one `browser.command.result` follows. A command id is never executed twice while the service worker lives; after a worker restart this relies on the Gateway not resending a dispatched command. Results are not queued across a reconnect; commands in flight when the socket drops are cancelled locally, and the Gateway's deadline rules apply. A command runs for at most 120 s locally, whatever its deadline.
- `type` with `submit`, `press` with `Enter`, and clicks on high-risk elements wait for the person's "Allow once" in the side panel and fail with `approval_denied` otherwise; if the element changed while the person decided, they fail with `stale_ref`.
- `type` is refused (`sensitive_field`) for password, PIN, payment-card and one-time-code fields, detected by input type, `autocomplete` (`cc-*`, `one-time-code`, `current-password`, `new-password`) and name/id hints; the snapshot redacts their values. An editable element that is not a form control (`contenteditable`, or `role` `textbox`, `searchbox`, `combobox` or `spinbutton`) is also refused and redacted when its `aria-label`, placeholder, title, `data-*` attributes, `aria-labelledby` text, `<label>` or the label of the nearest group or fieldset carries the same password, payment or one-time-code words; its text is never written, as a value or as a name. `screenshot` answers `unsupported_capability` in the Standard build and while Advanced mode is off; in the Advanced build with Advanced mode on it returns a viewport JPEG of at most 1.5 MiB, or `debugger_unavailable` when another debugger holds the tab.
- Grants and devices are read by `grant_id` / `device_id`, also accepting `id`, since v1 does not pin the object shape beyond those fields.
- A command whose grant is revoked while it runs, or that arrives for a revoked grant, fails with `grant_revoked`. Page results (`open`, `navigate`, `snapshot`, `click`, `type`, `screenshot`) always carry the page `url`; a result without a valid one is reported as `internal`, or as `outcome_unknown` after an interaction (the action may have run). A refresh (`attach`, `browser.grant.list`) that no longer lists a grant cancels its in-flight commands, approvals included, with `grant_revoked`.
- The person's last Pause/Stop/Resume is kept per profile and device in `storage.local` and re-sent after every `attach` (`browser.control.state`), so a Chrome restart, a profile switch or a Gateway restart cannot lift a Pause. `active` is re-sent only when the person's last choice was Resume; with no stored choice nothing is sent and the Gateway keeps its state. A stored choice that cannot be read leaves the panel paused locally and sends nothing (see [browser-control-threat-model.md](browser-control-threat-model.md)).
- The panel explains Gateway refusals: `FAILED_PRECONDITION` (connected browsing off for the workspace; the reconnect backoff keeps retrying), `NOT_FOUND` on `grant.create` (the device was removed elsewhere; it is forgotten so the person can register again), `UNAUTHORIZED` on `grant.create` (only the person's own agents and the default agent can be allowed, or the API key lacks the permission). Device names with control or format characters, line or paragraph separators (U+2028/U+2029), or over 100 UTF-8 bytes, and origins with a trailing dot, a host over 253 characters or a non-punycode host, are refused before anything is sent. The grant form is the one place that converts: a site typed with an international host (`https://bücher.example`) becomes the punycode origin `URL.origin` gives (`https://xn--bcher-kva.example`), and the form shows what was typed next to the origin it will allow before the person clicks Allow. Only a host with a punycode label is converted; full-width spellings of an ASCII host or an IP address, a path, query, fragment, wildcard, default port, trailing dot or non-loopback `http` is still refused.
- Shared-tab grants: `browser.grant.create` with `tab` (the local handle), one origin, `ttl_seconds` 3600, read and act, for the agent of the current chat. Commands under it carry `grant_tab`; the extension refuses (`tab_not_owned`) a command whose `grant_tab` differs from its grant's `tab`, any other tab, `open` and `close`. Before any action under it (`tabs` included, which lists only the shared tab) the shared tab must show the granted origin right now, and `grant_origin` (when sent) must name it; otherwise `origin_not_allowed`. Shared-tab handles are random (`s_` + 128 random bits), never derived from Chrome tab ids or reused; shares do not survive a worker restart (dropped locally, grants revoked after the next attach), and a share ended while the socket was down is revoked after the next attach. The share ends locally and is revoked on the Gateway on Stop, tab close, navigation to another origin (a URL Chrome hides counts), expiry, Stop of the device, sign-out and profile switch.

### Cloud browser routes

Behind the `/api/extension/v1` guard chain. `status` and `enable` act on the workspace the side panel chats in (the remembered selection); `ticket` is asked for the workspace the relay session was started for, which is that same workspace until the person switches, at which point the session is stopped and started again.

| Route | Result | Errors |
|---|---|---|
| `GET /workspaces/{id}/browser/status` (scope `workspaces`) | `{connected, can_enable}` | |
| `POST /workspaces/{id}/browser/enable` `{}` (scope `browser`) | `{connected:true}` | 403 `admin_required` for members |
| `POST /workspaces/{id}/browser/ticket` `{}` (scope `browser`, chat.use) | `{key, expires_at, ws_url}` | 409 `browser_disabled`, 403 (no chat.use, `membership_suspended`), 404 `not_found` (not a member any more, or the workspace's runtime is missing: the BFF sends the same code for both), 429 and 503 `runtime_unavailable` (retried) |

The ticket is fetched by the service worker before every socket and renewed before it expires: a minute before `expires_at`, but never earlier than half the ticket's lifetime or 30 seconds after it was issued. A running command delays the renewal until about 10 seconds before `expires_at`, and the socket is replaced only by a ticket that expires later; `ws_url` must be `wss://` (`ws://` only on loopback). The key is sent only as `token` in the `connect` frame and is never stored, put in panel state or logged. The extension requests the `browser` OAuth scope at sign-in; a session without it is asked to sign in again from the browser-use step.

Ticket rules in the extension (`src/browser/session/cloud-ticket.ts`, `src/browser/cloud-relay.ts`):

- One ticket request at a time per relay session: a renewal and the reconnect of a dropped socket share the request in flight, and a dropped socket cancels its pending renewal.
- A ticket that a renewal fetched but that waited past its own renewal time for a socket is thrown away and a new one is asked for, so an expired key is never presented.
- A ticket is asked for, and used, only while the person the session was started for is still the one signed in to the profile (`identity_changed` otherwise; the session restarts for the new person).
- An `expires_at` more than 24 hours ahead is not a relay ticket: the answer is dropped and asked for again with backoff. An `expires_at` that already looks past is tolerated (clock skew) and renewed after 30 seconds.
- 401 after the one token refresh, 403 and 409 `browser_disabled` stop the reconnect loop and show what to do: sign in again or ask an admin. `membership_suspended` is retried only after a workspace switch or a new sign-in. 429, 5xx and network errors are retried with the transport's jittered backoff (1 s to 30 s).
- A 404 is not final on its own. The BFF keeps only its contract codes, so a runtime 404 behind the ticket route (the workspace's runtime is not provisioned yet, or it has no browser config or relay-key route) arrives as the same 404 `not_found` as a lost membership; `runtime_not_found` never reaches the extension. After a ticket 404 the worker reads `GET /workspaces` for the same person: only when that list was read whole (fewer than the 100 workspaces the BFF answers at most) and no longer has the workspace does the relay stop (`workspace_unavailable` in the panel: pick another workspace; retried only after a workspace switch or a new sign-in). While the workspace is still listed, or the list could not be read, the ticket is asked for again with the same backoff and the panel shows no blocker. A 401 on that read ends the session like any other 401.

**Who the records belong to.** The person is identified by `user.id` of `GET /me`, read by the service worker at sign-in and kept with the credential (not a secret; it ends with the sign-in; a session stored before it was kept gets it through one token renewal, tried again at most every 5 minutes while `/me` cannot be read). What the connected browser keeps for a Cloud profile is keyed by profile, person and workspace: `browserDevice:`, `browserGrants:`, `browserControl:` (and `browserTabs:`, `browserDebugger:` in `storage.session`) under `<profile>:<person>:<workspace>`, and the policy acceptance under `browserPolicy:<profile>:<person>`. A workspace switch, another person signing in, or a sign-out stops the session (shared tabs revoked, socket closed, commands cancelled, approvals denied, owned tabs and grants forgotten) and nothing kept for one person or workspace is read for another: the next person accepts the policy and registers the browser themselves, and a Pause or Stop comes back only for the person and workspace it was set in. While the person cannot be confirmed (`identity_unavailable`, for example offline at start) no ticket is asked for and nothing stored is used. Records an earlier version kept under the profile id alone are moved once to the person signed in and the workspace selected at that moment.

## Backend status

Not on Dewee yet: browser recipes. The `recipe_contract` attach field and `recipe_run` action of the relay, the `browser_recipe_versions` capability and the two `browser/recipes` routes above are this extension's proposal for [dewee#3765](https://github.com/nextlevelbuilder/dewee/issues/3765), which fixes no wire shape yet. Until a Gateway negotiates them the extension behaves exactly as before.

Already on Dewee `dev`: runtime SSE frames including `ui_action`, the UI action store with respond, appliers, human-actor gate and continuation, `GET /v1/auth/token/status`, and owner-bound API keys.

The pull requests below, which the extension depends on, are all merged into Dewee `dev`.

Not on Dewee yet: `page_context` on the Extension API `chat/stream` (Gateway and Cloud BFF) and the `page_context_versions` capability, tracked in [dewee#3853](https://github.com/nextlevelbuilder/dewee/issues/3853). The runtime contract itself is merged ([dewee#2228](https://github.com/nextlevelbuilder/dewee/issues/2228)) but is reachable only over the Gateway WebSocket and the public webchat ingress, which this extension does not use for chat. Until #3853 lands, "Attach the page you are viewing" stays dormant: the panel says the server does not accept page content, reads no tab and sends the same request body as before.

Not on Dewee yet: `POST /workspaces/{id}/quick/run`. The Gateway route, the `extension_quick_actions` feature flag and the `extension_quick_guard` / `extension_quick_decision` System One consumers are tracked in [dewee#3769](https://github.com/nextlevelbuilder/dewee/issues/3769); the Cloud BFF route and the signed relay behind it in [dewee#3770](https://github.com/nextlevelbuilder/dewee/issues/3770). Both are open. The extension is written against the contract in those issues and the frames of the Gateway branch recorded in `tests/contract-fixtures/quick-run-v1/SOURCE.json`; the fixtures must be refreshed when the backend merges. Until then every server answers 404 for the route, so text-producing quick actions go out as a chat message and decision and memory actions report that they are unavailable (see the endpoint above). Three points of that branch differ from the issue and from what the extension sends, and are open with the backend: it accepts at most 5 questions per decision where the issue and the built-in Slop Detect policy (8 questions) need up to 16; it accepts only lowercase question ids of at most 48 characters; and it requires at least one `choice` or `score` question in a batch.

| Capability | Pull request (merged) | Notes |
|---|---|---|
| Workspace chat runtime: deltas, run registration for status/abort, busy guard, one terminal frame, serialized SSE writes | [dewee#1021](https://github.com/nextlevelbuilder/dewee/pull/1021) | Closes #991 and #1001 |
| Gateway `/v1/extension/*` for personal API keys (streaming, abort, status, actions, CORS), tenant-scoped run lookups, a separate respond rate limit, `continuation_in_progress` vs `continuation_sent` | [dewee#1022](https://github.com/nextlevelbuilder/dewee/pull/1022) | Closes #956, #1036 and #1047 |
| `credential_request` capability for non-setup agents, the kept `credential_policy_revoked` reason, and policy writes refused without a human actor | [dewee#1019](https://github.com/nextlevelbuilder/dewee/pull/1019) | Closes #958 and #1035 |
| First-turn session visible to its owner during the run; a stopped run keeps the user turn in history, followed by an injected `[Stopped before replying]` marker | [dewee#1045](https://github.com/nextlevelbuilder/dewee/pull/1045) | Closes #1033 and #1034 |
| Extension OAuth client (PKCE, rotation, revoke) and CCP BFF `/api/extension/v1/*` | [dewee#1014](https://github.com/nextlevelbuilder/dewee/pull/1014) | Closes #957 |
| Own-session filter in the Gateway for the BFF sessions list | [dewee#1015](https://github.com/nextlevelbuilder/dewee/pull/1015) | Closes #992 |
| 160 KiB respond body cap on the browser route | [dewee#1011](https://github.com/nextlevelbuilder/dewee/pull/1011) | Closes #993 |
| Tenant-scoped run lookups for status and abort | [dewee#1010](https://github.com/nextlevelbuilder/dewee/pull/1010) | Closes #1000 |
| Key the router session-run index by tenant | [dewee#1028](https://github.com/nextlevelbuilder/dewee/pull/1028) | Closes #1008 |
| Scope run-ID abort, scheduler session queues and activity by tenant | [dewee#1031](https://github.com/nextlevelbuilder/dewee/pull/1031) | Closes #1029 |
| Scope the heartbeat busy check and throttle estimate by tenant; clear only the finishing run's activity | [dewee#1040](https://github.com/nextlevelbuilder/dewee/pull/1040) | Closes #1032 |
