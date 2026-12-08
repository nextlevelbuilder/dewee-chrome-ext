# Action checks: browser postconditions (QGP contract 1)

A connected-browser action that ran is not an action that worked. `ok: true` on a `click` says the
click was delivered; it does not say the order was saved. Action checks let a workflow state what
should be true after an action (a postcondition), have the extension look at the page, and get a
verdict back next to the action's result.

This is the extension's side of the Quality Gate Protocol (QGP) for browser actions
([nextlevelbuilder/dewee#1553](https://github.com/nextlevelbuilder/dewee/issues/1553)).

**Status.** The Gateway has no wire definition for this yet. Everything below is what this
extension implements and proposes as the wire shape; the machine-readable form is
`tests/contract-fixtures/qgp-browser-v1-proposed/contract.json`, written by hand. The extension
sends none of it unless the person turned action checks on **and** the Gateway accepted
`qgp_contract` at attach, so a Gateway in service today sees no change.

Code: `src/browser/qgp/` (`contract.ts` schemas, `evaluate.ts` verdicts, `policy.ts` the person's
settings, `verifier.ts` the bounded read loop, `observe.ts` what an adapter reports).

## What the person sets

Browser drawer, **Action checks**. Off by default. Three separate things, never one switch:

| Axis | Values | Meaning |
|---|---|---|
| Activation | off, on | Whether checks are offered to the Gateway at all. |
| Enforcement | `observe`, `enforce` | `observe` reports. `enforce` also makes every ref the agent holds stale after a check that did not pass, so its next click or typing needs a fresh snapshot (the existing `stale_ref`). |
| Strategy | `dom`, `dom_then_visual` | `dom` reads the page only. `dom_then_visual` is the person's consent to **one** screenshot when the page cannot settle a check. |

The drawer has one control for activation and enforcement (Off, Check and report, Check and make
the agent look again) and one for the screenshot (Never, Allow one screenshot of the tab).

Levels, widest first: built-in default (everything off), this connection (the profile), this
workspace, the workflow (one command). A level states a value or inherits. An explicit Off is a
value: it is stored and stays off through updates and through a wider level being turned on. The
workflow can only ask for less (`enforcement: "observe"`, `visual: "never"`); a command, a page or a
project can never turn checks on, raise `observe` to `enforce`, or consent to a screenshot. The
drawer shows the effective result and which level decided it.

Preferences are stored with the profile's other selections in `chrome.storage.local`
(`selections[profile].qgp`, `selections[profile].workspaces[id].qgp`): two enum values each, nothing else.

Turning checks on or off attaches again (the socket is renewed) so the Gateway learns it. **Off is
the kill switch:** from that moment a command that carries `qgp` is refused with
`unsupported_capability` before the ack and nothing runs; commands without `qgp` go on exactly as before.

None of this touches a local guard. Off, observe and enforce run the same grant, origin, approval,
redaction, navigation-fence and Pause/Stop checks.

## Negotiation and fallback

`browser.device.attach` carries `qgp_contract: 1` after `relay_contract`, only while the person has
checks on. A Gateway that accepts the field agrees to contract 1 (it may echo `qgp_contract: 1`;
another number means it did not agree).

A Gateway that does not know the field refuses the attach in its strict decoder's words
(`... unknown field "qgp_contract"`). The extension then attaches again without that one field and
keeps everything else it negotiated, relay contract 2 included; this also holds on Cloud. The
drawer says "This server does not offer action checks yet. Agents work as before; nothing is
checked." A command that carries `qgp` on a connection that did not negotiate it is refused with
`unsupported_capability` before the ack.

## Asking for checks

`qgp` is a field **beside** the relay envelope of `browser.command`. The extension takes it off
before validating the envelope, so relay contract 1 and 2 are unchanged: no action, param, result
field or error code is added.

```json
{
  "command_id": "…", "action": "click", "params": { "tab": "t1", "ref": "e12", "generation": 4 },
  "qgp": {
    "contract": 1,
    "generation": 4,
    "settle_ms": 1500,
    "checks": [
      { "id": "button-used", "kind": "target", "ref": "e12", "state": "disabled" },
      { "id": "said-saved", "kind": "text", "text": "Saved", "present": true, "required": false }
    ],
    "enforcement": "observe",
    "visual": "if_inconclusive"
  }
}
```

Accepted on `click`, `type`, `press`, `navigate` and `webmcp_invoke`. On any other action, or with
an unknown check kind, field, value or contract number, the whole command is refused with
`invalid_params` before the ack, in every mode. The error message says which rule was broken and
where the field did not fit (schema field names and positions only, never what the command carried). Limits: 8 checks, `settle_ms` 0–5000 (default 1500),
text 200 characters, value 500, path 512.

| Kind | Arguments | Evidence |
|---|---|---|
| `url` | `origin`, `path`, `path_prefix`, `changed` (at least one) | `url` |
| `target` | `ref`, `state`: present, absent, visible, hidden, enabled, disabled, checked, unchecked, expanded, collapsed | `dom_state` |
| `value` | `ref`, exactly one of `equals`, `contains` | `dom_state` |
| `changed` | optional `scope` ref | `dom_state` |
| `text` | `text`, `present`, optional `scope` ref | `page_text` |
| `receipt` | none; what a WebMCP tool itself returned (`is_error`) | `app_receipt` |

A check never carries a selector, a script or an instruction. Checks that name a ref need
`generation`, the snapshot generation those refs came from. `required: false` reports a check
without letting it decide the verdict.

## The report

The report is the field `qgp` beside `result` or `error` in `browser.command.result`.

```json
{
  "command_id": "…", "ok": true, "result": { "tab": "t1", "url": "…", "title": "…" },
  "qgp": {
    "contract": 1,
    "subject": { "command_id": "…", "device_id": "…", "grant_id": "…", "agent_id": "…", "action": "click", "class": "interact", "tab": "t1", "origin": "https://shop.example", "generation_before": 4, "generation_after": 4 },
    "execution": "succeeded",
    "verdict": "pass",
    "reason": "all_required_passed",
    "enforcement": "observe",
    "strategy": "dom",
    "evidence_level": "state",
    "checks": [{ "id": "button-used", "kind": "target", "status": "pass", "reason": "matched", "evidence": "dom_state" }],
    "samples": 1,
    "elapsed_ms": 12,
    "visual": { "status": "not_requested" },
    "next": "none",
    "observed_at": "…", "expires_at": "…"
  }
}
```

- **Two facts, never one.** `execution` (`succeeded`, `failed`, `outcome_unknown`, `not_run`) is what
  happened to the action. `verdict` (`pass`, `fail`, `inconclusive`, `skipped`) is what the checks
  found. Neither is derived from the other, and `ok` keeps its meaning: the action ran. The
  timeline in the drawer shows both ("ran" and "effect not confirmed").
- **No stronger than its evidence.** A check passes only on something observed. What could not be
  looked at is `inconclusive` or `skipped`, never a pass or a fail. An unknown ref, or one from a
  generation the page left, proves nothing about its element, in either direction; an element
  counts as gone only if it was there before the action in the same generation.
- **Text alone does not certify a change.** When an `interact` action, or a read-only look at an
  earlier command (reconcile), is backed only by passing `text` checks, the verdict is
  `inconclusive` / `text_only_evidence`: a page can print "Saved" without saving.
- **Secret fields are never compared.** A `value` check on a password, card or one-time-code field
  is `skipped` / `sensitive_field` before its value is read, and so is a `text` or `changed` check
  whose `scope` is such a field or sits inside one: nothing is searched or hashed there, so no
  check can be used to guess a secret.
- **Metadata only.** A report holds enum words, ids the Gateway already knows, counts, times and
  the granted origin. No page text, field value, element name, path or image. It is validated
  against its strict schema before sending; a report that does not fit is dropped, not sent.
- `next`: `none` after a pass, `human_review` after a fail, `reconcile_read_only` after anything
  unclear. It is never "retry".
- `expires_at` is 60 s after `observed_at`: after that the report says nothing about the page.

## How checking runs

1. Before the action, the page is read once for what `changed` checks compare with and which refs exist.
2. The action runs exactly as without checks.
3. The page is read again. If the required checks do not pass yet, it is read every 250 ms (or
   slower) until they do or `settle_ms` is up: at most 12 reads per command, and never later than
   1.5 s before the command's deadline, so the action's own result is always reported.

Checking only reads. It sends no input, never repeats the action and never acts again to find out.
It uses the adapter the action used: the page script on the Standard build; on the Advanced build
with the debugger on, text and digests still come from the page script and the state of debugger
refs from the accessibility tree and the document, with CDP methods already on the fixed allowlist
(no new method). No screenshot is taken and no model is called.

Before every read the grant, expiry, Pause/Stop, the tab, the page's origin and the person's own use
of the tab are checked again. Any of them ends checking. When the event did not cancel the command
itself (for example the page left the grant's origins), the action's result is reported with
verdict `skipped`, the reason (`origin_not_granted`, `grant_expired`, `tab_closed`, …) and no
per-check results: a look that was cut short judged nothing.

**Interrupted while checking.** When the command itself is cancelled (Pause, Stop, revoke, the
person using the tab, a cancel from the Gateway, the deadline) after the action ran but before the checks finished, the result is
`outcome_unknown` with a report of `execution: "outcome_unknown"`, `verdict: "inconclusive"`,
`next: "reconcile_read_only"`. The action is not claimed, not repeated and not resumed.

**At most once.** A command is acked, run and reported once per `command_id`, with or without
`qgp`. A second delivery, a lost result or a refused ack never runs the action again.

**Nothing is kept.** No pending check, page content or report is stored. After a service worker
restart there is nothing to resume: the Gateway sees the command's timeout and reconciles.

## Looking again (reconcile)

After `outcome_unknown`, or any verdict that is not a pass, the Gateway can ask for a read-only
look: a `snapshot` command with `qgp.subject.command_id` naming the earlier command and the checks
to answer. No input is sent. The checks are evaluated before the snapshot is taken (the snapshot
begins a new generation, which would make their refs stale), `execution` is `not_run`,
`subject.reconciles` names the earlier command, and no screenshot is offered. The verdict follows
the same rules as the action's own: passing `text` checks alone are `inconclusive` /
`text_only_evidence`. A look again has no "before" and no receipt, so what can pass it is the
state of an element, the value of a field, or the origin or path of the address.

## One screenshot (visual escalation)

Only when all of these hold: the verdict is `inconclusive`; the command asked with
`visual: "if_inconclusive"`; the person chose "Allow one screenshot of the tab"; the Advanced build
is installed with the debugger turned on. Then the report carries
`visual: { status: "available", ref: { generation, layout, expires_at } }`. Otherwise it says
`unavailable` with `consent_missing`, `advanced_unavailable` or `page_unreadable`. Nothing is
captured at this point.

To use it the Gateway sends the ordinary `screenshot` command with
`qgp: { contract: 1, subject: { command_id }, visual_ref: { generation, layout } }`. It is served
once, within 60 s, only for the command the ref was issued for, and only while the page is still
the one that was checked (same generation, scroll position and viewport). Anything else is
`stale_ref`, and a refused attempt uses the ref up. The screenshot itself is the existing one:
viewport only, never stored, the presence indicator hidden, subject to the grant and the same local
checks, and it never falls back to another path. The ref lives in memory only.

The extension does not look at the image and calls no model. Whether a vision model then judges it
is the Gateway's decision and cost.

## Rollback

- A person: set Action checks to Off for the connection or the workspace. Immediate.
- An operator: stop sending `qgp` and stop accepting `qgp_contract` at attach. Extensions fall back
  on their next attach; no extension update is needed.
- This release: with the default (off) the attach request, every command and every result are
  byte-for-byte what they were before.

## Tests and benchmark

- Unit: `tests/unit/browser/qgp-*.test.ts`, `session-qgp.test.ts`, and the postcondition sections of
  `cdp-adapter.test.ts` and `engine-router.test.ts`. The fixture is checked against the schemas in
  `qgp-contract.test.ts`.
- End to end, both builds: `tests/e2e/browser-qgp.spec.ts` and `browser-qgp-advanced.spec.ts` run
  `tests/e2e/support/qgp-suite.ts` against the loopback relay stand-in and the `/checks` page (a
  real save, a late save, a save that fails, a page that only says "Saved", a button that does
  nothing, a removed element, a link).
- `pnpm bench:qgp` (`DEWEE_BENCH_ROUNDS`, default 10) prints, per adapter: effects that happened and
  were confirmed, effects that did not happen and were confirmed anyway, the latency of a click
  with and without a check, and the report size. On the fixture page a run of 10 rounds confirmed
  50 of 50 real effects and 0 of 40 absent ones on both adapters, added no measurable time to a
  click (within a few milliseconds either way of a click without checks, about 80–90 ms), confirmed
  an effect that arrives after 700 ms in about 820–850 ms, took no screenshot, and produced reports
  of about 760 bytes. These are figures for one fixture
  page on one machine, not a claim about workflows.

## Not in the extension

The Gateway side is not implemented: issuing checks, the workflow and tenant policy levels, storing
and tracing reports, deciding whether to ask for a screenshot and judging it. Shared Go and
TypeScript golden fixtures and a Gateway-to-extension end-to-end test wait for
nextlevelbuilder/dewee#1553.
