# Structured observation and micro-batching (proposed relay extensions)

Status: **proposed by this extension, not yet implemented by the Dewee Gateway.** It is the Chrome
extension's side of [dewee#1672](https://github.com/nextlevelbuilder/dewee/issues/1672) and
[dewee#3764](https://github.com/nextlevelbuilder/dewee/issues/3764). The names and shapes below are
a proposal until the Gateway declares them; the golden examples live in
[`tests/contract-fixtures/relay-extensions-proposed/`](../tests/contract-fixtures/relay-extensions-proposed/contract.json)
and are meant to be replaced by a fixture vendored from the Gateway
(`scripts/sync-dewee-contract.mjs`), as for the [relay contract](connected-browser-relay-contract.md).

Both extensions sit on top of [relay contract 2](connected-browser-relay-contract.md#relay-contract-2), which they do not change.
They are off by default, and a Gateway or Dewee Cloud that does not know them keeps working exactly
as before.

## Decision

1. Two independent extensions, each negotiated by its own attach field:
   `observation_contract: 2` (the `observe` action) and `batch_contract: 1` (the `batch` action).
   They are offered only together with `relay_contract: 2` and are dropped with it: a Gateway
   without contract 2 gets neither. Steps inside a batch may use contract 2 parameters only when
   contract 2 was negotiated, exactly as single commands.
2. The extension stays a constrained executor. It runs no model, holds no provider credential, and
   takes no selector, XPath, script, CDP method, coordinate or raw tab id from the wire. The
   Gateway owns planning, model choice and budgets.
3. A batch is one `browser.command`. Every step runs through the code and the checks of the single
   action it names; batching adds nothing a single command could not do, and removes no check.
4. The person turns it on (Settings → Connected browser → "Faster agent steps (experimental)").
   Turning it off is the rollback: one step, effective at once.

## Negotiation

`browser.device.attach` params gain two optional fields, sent only while the switch is on, after
`relay_contract`, `recipe_contract` and `qgp_contract` and before `visual_contract` (which stays last):

```json
{ "device_id": "…", "capabilities": ["standard"], "shared_tab_contract": 1, "webmcp_contract": 1, "relay_contract": 2, "recipe_contract": 1, "observation_contract": 2, "batch_contract": 1 }
```

- A server that knows a field and accepts the attach has negotiated that extension for this socket.
  It may echo the field in the attach result; an echo of another version means it did not agree,
  and the extension treats that extension as not negotiated.
- A server that does not know a field refuses the whole attach (the Gateway's strict decoder answers
  `INVALID_REQUEST` … `unknown field "observation_contract"`). The extension repeats the attach
  without the field the refusal names and keeps the others. A refusal of `relay_contract` drops
  both extensions with it. This holds for a self-hosted Gateway and for Dewee Cloud.
- Nothing is remembered across sockets: every connection negotiates again.
- The extension refuses `observe` and `batch` with `unsupported_capability` (no ack, nothing run)
  whenever the extension is not negotiated on the current socket **or** the switch is off. A batch
  never carries an `observe` step. The check runs when the command arrives, so the switch works as
  a kill switch even on a live connection; flipping it also reconnects, which stops running commands.

| Extension | Gateway / Cloud | Switch | Result |
|---|---|---|---|
| this version | knows both | on | `observe` and `batch` available |
| this version | knows one | on | that one available; the other is refused |
| this version | knows neither (today) | on | attach falls back to what it negotiates today |
| this version | any | off (default) | attach and behaviour identical to before |
| older version | knows both | – | never sends the fields; Gateway must not send `observe`/`batch` (it would get `invalid_params`) |

## `observe` (class `read`, capability `browser.read`)

Params: `{ "tab": "t1", "max_elements": 150 }` (`max_elements` optional, 1–300, default 150).

Result (`structured_observation_v2`):

```json
{
  "schema": "structured_observation_v2",
  "binding": { "device_id": "…", "grant_id": "…", "agent_id": "…", "tab": "t1" },
  "tab": "t1",
  "url": "https://shop.example.test/login",
  "origin": "https://shop.example.test",
  "title": "Sign in",
  "generation": 4,
  "engine": "standard",
  "state_hash": "<64 hex>",
  "elements": [
    { "ref": "e1", "role": "textbox", "name": "Email", "visible": true, "enabled": true, "editable": true, "sensitive": false, "value": "ada@example.com", "group": "Sign in" },
    { "ref": "e2", "role": "textbox", "name": "Password", "visible": true, "enabled": true, "editable": true, "sensitive": true, "group": "Sign in", "hints": ["password"] },
    { "ref": "e4", "role": "button", "name": "Sign in", "visible": true, "enabled": true, "editable": false, "sensitive": false, "hints": ["high_risk"] }
  ],
  "truncated": false,
  "frames": 0
}
```

- **Same refs as the text snapshot.** The elements are collected in the walk that writes the
  outline, so `ref`, `generation` and the owning engine are the ones `snapshot` hands out for the
  same document, on both engines. `click`/`type` take `ref` + `generation` exactly as today; a ref
  from another generation or engine is `stale_ref`. There is no other way to name an element.
- **Only listed refs bind.** A ref the walk handed out but the observation left out (beyond
  `max_elements`, or not a control) is refused until a snapshot or observation shows it, as for
  the text outline. The extension's own indicator (its Pause and Stop) is never listed, although
  the Advanced engine's accessibility tree sees into its closed shadow root.
- **Redacted like the outline, on both engines.** A password, PIN, payment or one-time-code field,
  including one built from `contenteditable`/`role="textbox"` elements, has `sensitive: true` and
  never a `value` or `checked` (the result schema refuses one that has). Hidden elements, hidden
  inputs, closed-shadow secrets and cross-origin frames are not listed. On the Advanced engine a
  field the DOM read does not know is treated as sensitive and high-risk.
- **Bounded.** At most 300 elements; names 160, values 200 and group headings 80 characters; at
  most 8 granted same-origin frames, 4 deep. `truncated: true` says the page holds more.
- `group` is the nearest heading before the element; `frame` the 1-based index of the same-origin
  frame it sits in; `hints` are `password` and `high_risk` (a click on it will ask the person).
- `state_hash` is SHA-256 over the schema name, engine, URL, title, `truncated` and the elements
  without their refs. Equal hashes mean nothing observable changed. It is a hint for the Gateway:
  the extension never reads it back, and every action re-checks the live grant, origin, generation
  and element whatever the hash says.
- Page content is untrusted data. Nothing of an observation is stored or logged by the extension.

## `batch` (class derived, see below)

Params:

```json
{ "tab": "t1", "steps": [
  { "action": "type", "params": { "tab": "t1", "ref": "e1", "generation": 4, "text": "ada@example.com" } },
  { "action": "wait", "params": { "tab": "t1", "ms": 200 } },
  { "action": "snapshot", "params": { "tab": "t1" } }
] }
```

- Step actions: `snapshot`, `scroll`, `wait`, `click`, `type`, `press`, `select`, `hover`,
  `extract`. This is the one canonical set, identical to the Gateway's `batchAllowedActions`
  (nextlevelbuilder/dewee#4518): the steps both executors can run. `observe` is not a step because
  the Gateway has no structured-observation action to build or read; `select`, `hover` and
  `extract` are relay contract 2 actions, which every batch connection has. Each step's `params` is
  exactly the params of that action alone (without `return_snapshot`) and is validated against it
  before anything runs. Never in a batch: `open`, `navigate`, `history`, `close`, `tabs`,
  `screenshot`, `observe`, the WebMCP actions, recipes and `batch` itself.
- One tab per batch (every step's `tab` equals the batch's). 1–8 steps, named by their
  place in the list (`index`, from 0), at most 2 page reads, steps at most 64 KiB serialized, receipts at most
  384 KiB. The command's `deadline` and the local 2-minute cap cover the whole batch.
- The envelope `class` must be `interact` when any step sends input (`click`, `type`, `press`) and
  `read` otherwise; the grant then needs `browser.control` or `browser.read` accordingly. A read
  step inside an `interact` batch is still only a read.

Result:

```json
{ "tab": "t1",
  "steps": [
    { "index": 0, "action": "type", "ok": true, "result": { "tab": "t1", "url": "…", "title": "…", "value": "ada@example.com" } },
    { "index": 1, "action": "click", "ok": false, "error_code": "stale_ref" }
  ],
  "completed_count": 1, "stopped_reason": "stale_ref", "effect_unknown": false }
```

- `steps` holds one receipt per step that was started, in order: `completed_count` successful ones,
  then at most one failed one. Nothing runs after a failure and no step is retried. A successful
  receipt's `result` is the v1 result of that action.
- `stopped_reason` is the failed step's `error_code`. Absent when every step ran. A failed
  receipt carries `error_details` only for `element_obscured` and `human_step_required`.
- `effect_unknown: true` means the failed step may have changed the page (input had gone out, or
  the step ended `outcome_unknown`): reconcile with a read before doing anything else.
- The report names no page: read the tab afterwards to see where it is.
- A step that fails for a reason of its own (stale ref, sensitive field, denied confirmation,
  element gone, off-grant page, …) ends the batch with `ok: true` and this report, so the Gateway
  learns which steps ran.
- What ends any command ends the batch as a command, with no report, as recipes do: Pause/Stop
  (`device_paused`), a cancel or the deadline, a grant that is gone, expired,
  revoked or lacks the capability, a closed tab or one no longer this agent's. If an earlier step
  had sent input, the command fails `outcome_unknown` instead, so the Gateway reconciles.
- A batch refused before its first step (invalid, not negotiated, no grant, tab not owned, busy,
  off-grant page) answers `ok: false` like any command.

### What a batch cannot do

- **Skip a check.** Before every step the extension checks again: Pause/Stop, the grant (present,
  not revoked, not expired, this agent, the capability the step needs), the shared-tab origin,
  tab ownership, the tab's current URL against the grant and Chrome's site access, and that the
  person is not using the tab. Then the step runs through the single-action code: generation,
  element lookup, sensitive-field refusal and the off-grant check after a click or submit.
- **Skip a confirmation.** A risky click, a `submit` and Enter ask the person at that step, each
  time; an approval is never carried to the next step. Without an open side panel they are denied,
  as for a single command.
- **Run twice.** Dedup, ack-before-execute and at-most-once are per `command_id`, as in v1. A
  reconnect or a restarted service worker never replays a batch or continues one halfway.
- **Hold the tab or the debugger longer.** One lease and, on the Advanced engine, one debugger
  session for the command, released when it ends, is cancelled or its grant goes.

## Budgets

| Limit | Value |
|---|---|
| Elements per observation | 150 default, 300 max |
| Element name / value / group | 160 / 200 / 80 characters |
| Frames per observation | 8, at most 4 deep |
| Steps per batch | 8 |
| Page reads per batch | 2 |
| Batch params / receipts | 64 KiB / 384 KiB |
| Time | the command `deadline`, capped at 2 minutes locally |

## Traces

The extension sends no telemetry. What a Gateway trace needs is in the results, without page text:
`schema`, `engine`, the number of `elements`, `truncated`, the batch length, `completed_count`,
`stopped_reason` and `effect_unknown`.

## Benchmark

`pnpm bench:browser` runs the same look-act-look workflow as single commands and as an observation
plus one batch, 30 rounds per arm on both engines, and writes
`test-results/bench-browser/adaptive.{json,md}` with relay command counts, p50/p90/p95 and read
sizes (debugger attach/detach is derived from the command count, not measured). It uses a loopback relay, so it measures the extension only: real round trips, Gateway
policy and model time are not in it.

## Rollback

Turn the switch off (or ship with it off, the default). The extension then sends the attach it
always sent and refuses `observe` and `batch`. The Gateway side should gate sending them on the
attach fields it accepted for that socket.

## Open points for the Gateway

- Vendor these shapes into `internal/browserrelay` and its contract fixture, or change them there
  and re-sync; until then this document and the fixture are a proposal.
- The Gateway accepts `batch_contract` and echoes what it settled on (`batch_contract: 1`, or `0`
  when relay contract 2 was not negotiated); it sends `batch` only to a socket that negotiated it
  (nextlevelbuilder/dewee#4518).
- Authorizing a batch once (by its derived class and every step's action) while the extension
  re-checks each step.
- Action checks ([QGP](qgp-browser-postconditions.md)), recipes and visual targets are separate
  extensions; a batch step carries no `qgp` block and no visual target.
