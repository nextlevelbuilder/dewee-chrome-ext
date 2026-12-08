# ADR-005: Declarative recipes, drift candidates and the opt-in workflow recorder

- **Status:** Proposed. Implemented in the same change. Every shape on the wire is this extension's proposal until the Gateway ships [dewee#3765](https://github.com/nextlevelbuilder/dewee/issues/3765); nothing here runs against a Gateway that has not agreed to it.
- **Date:** 2026-12-08
- **Issue:** [#53](https://github.com/nextlevelbuilder/dewee-chrome-ext/issues/53)
- **Related:** [connected-browser-relay-contract.md](../connected-browser-relay-contract.md#recipes-proposed), [browser-control-threat-model.md](../browser-control-threat-model.md#recipes-and-the-workflow-recorder), dewee#3765 (browser self-learning), dewee#3764 (relay contract 2), #36 (postconditions), #85 (`select` and `extract` primitives)

## 1. Problem

A task an agent has done before on a site ("open the invoices page, filter by month, export") still costs one model turn and one relay round trip per click. dewee#3765 turns such a task into a **recipe**: a short, versioned list of declarative steps the Gateway stores and replays. The extension's part is to

1. run a recipe's steps in one command, without a model in the loop, under every check a single action already passes;
2. say precisely why a step could not find its target (**drift**), so the Gateway can heal the recipe;
3. let a person record a recipe by doing the task once (**recorder**), without the extension ever keeping what they typed.

dewee#3765 names the pieces (`recipe_run`, the Semantic Locator `{ role, name, exact?, landmark?, nth? }`, `recipe_drift` with at most 15 redacted same-role candidates, a draft/verified life cycle) but fixes no JSON. Relay contract 2's `select` and `extract` primitives (#85) are not merged.

## 2. Options

| Question | Options | Chosen |
|---|---|---|
| How a step finds its element | (a) CSS/XPath selectors; (b) refs from a snapshot the Gateway asks for first; (c) a semantic locator matched against the outline both adapters already build | (c). Selectors are page internals a recipe would leak and a page could aim at anything; refs need the round trips recipes exist to remove. |
| How a step acts | (a) a second implementation of click/type inside a recipe runner; (b) each step becomes the single action it names and goes through the existing executor path | (b). One code path means one set of checks: grant, Pause/Stop, origin, generation, sensitive fields, the hit test, the navigation fence. |
| What a failed run answers | (a) an error envelope; (b) an `ok: true` report with per-step status | (b). The error envelope is `{ code, message }` with fixed text only; drift candidates are page text and must not ride in it. A report also keeps what did run. |
| Where the recorder runs | (a) service worker session; (b) side panel memory, over a port to the tab | (b). Recorded steps then die with the panel, never touch `chrome.storage` and never pass through the worker. |
| `select` / `extract` steps | (a) re-implement #85 here; (b) refuse until #85 lands; (c) serve what needs no new page operation | (c). `extract` returns the located control's role, name and printed state, which the outline already holds redacted. `select` needs #85's page operation, so a recipe with a `select` step is refused whole with `unsupported_capability` before anything runs. |

## 3. Decision

### 3.1 Negotiation

`browser.device.attach` offers `recipe_contract: 1`, after `relay_contract`, with the same unknown-field retry. A Gateway that does not know the field never gets recipe support, and a `recipe_run` on a connection that did not negotiate it answers `unsupported_capability`. Dropping the field is allowed on Dewee Cloud too: no Gateway in service knows it.

### 3.2 The command

`recipe_run` (class `interact`) carries `tab`, `recipe_id`, `recipe_version`, `origin`, `name?`, `steps` (1 to 30), `params?` and `postconditions?`. Steps are an allowlist: `navigate`, `click`, `type`, `select`, `press`, `wait`, `extract`. There is no script, selector or free-form action.

- A recipe holds **no input values**. A `type` step names a parameter (`param`); a `navigate` URL may hold `{{param}}` placeholders, filled URL-encoded. `params` binds them for one run and is never stored. A missing parameter is `invalid_params` before anything runs. Secrets are not parameters: a step that resolves to a password, payment or one-time-code field is refused as always.
- The recipe names one exact `origin`, which must be in the grant. Every step except `navigate` runs only while the tab shows that origin, and every page operation of the run is told that one origin, not the whole grant. A `navigate` must stay on it after its placeholders are filled.

### 3.3 The Semantic Locator

`{ role, name, exact?, landmark?, nth? }` is matched against the interactive outline of the page as it is now (`collectItems` in the Standard adapter, `collectAxItems` in the debugger adapter), by one pure resolver (`src/browser/recipes/locator.ts`) both use.

- `name` matches case-insensitively as a substring; with `exact: true` it must equal the control's name.
- `landmark` narrows to controls inside a landmark, written as the outline prints it: `form` or `form "Sign in"`.
- `nth` (0-based) picks among several matches, and must name one that exists.
- Exactly one control must be left. None: drift `not_found`. Several without a valid `nth`: drift `ambiguous`. The one found is disabled: `element_not_interactable`. It is a sensitive field: `sensitive_field`. Covered by something else: `element_not_interactable` from the hit test of the action. The extension never picks "the closest".

Resolution is one new page operation, `locateControl`, that hands back an ordinary ref of the tab's current generation. Refs stay bound to the adapter that issued them. The debugger adapter needs no new CDP method for it.

### 3.4 Drift

A drift report names the step, the reason and up to 15 candidates `{ role, name, landmark, hint, disabled }`: for `not_found` the controls with the locator's role, for `ambiguous` the matches. Sensitive fields are never candidates; no candidate carries a value; names are cut to 120 characters. Candidates are page text: the grant must hold `browser.read`, and the Gateway must treat them as untrusted data, exactly like snapshot text.

### 3.5 The Recipe Receipt

A recipe with any step that writes (`click`, `type`, `select`, `press`) shows **one** card in the side panel before the first step runs: the agent, the recipe's name, its origin and every step in plain text, with a clipped preview of each bound parameter. It is denied, never approved, when no panel is open, the panel closes, the person presses Pause or Stop, the grant ends, or the tab leaves the recipe's origin while the card waits.

Approving it covers only what it showed. A step whose resolved element has exactly the name the card showed for it proceeds without a second card; an element that needs confirmation under the existing rule (risk.ts) and was **not** shown by that name still gets its own per-action card, and so does every `press Enter` (its target is whatever has focus then, which the card cannot show).

### 3.6 The result

`recipe_run` answers `ok: true` once it started running steps: `status` (`completed`, `drift`, `failed`), `completed_count`, `stopped_reason`, `effect_unknown`, and one entry per step that ran: `step_index`, `action`, `status`, `elapsed_ms`, `postcondition_verdict`, plus `code` on a failure and `extracted` for an `extract`. The vocabulary follows #78's batch proposal.

Whether a failure may have changed the page is tracked **per step**: a drift at step 3 after two steps that typed is reported as drift with `completed_count: 2`, not as `outcome_unknown`. A step that fails after its own input went out sets `effect_unknown`. A run cut short by Pause, Stop, a revoke or the deadline answers with the error envelope as every command does, `outcome_unknown` once any step had an effect.

Postconditions belong to #36. The field is accepted (bounded) and every step reports `postcondition_verdict: "skipped"`: the extension verifies nothing it has no verifier for, and never says `pass`.

### 3.7 The recorder

Off by default (`workflowRecorder`), and shown only when the server lists a recipe version. The person presses **Record** in the side panel for the tab in front, on its exact origin, after Chrome's own site-access prompt for that origin.

- A bundled isolated-world script (`recorder-runtime.js`) listens for the person's own (trusted) events in the top frame: a click on a control, a change of a checkbox, radio or `<select>`, and leaving or submitting a text field they typed in.
- It records `{ action: "click", locator }`, `{ action: "select", locator, param }` and `{ action: "type", locator, param, submit? }`. It never reads `.value`, text content of an editable, a key other than "was it Enter", or the option that was chosen. The sensitive-field guard (`isSensitiveToRead`) is asked before anything else about the element; a sensitive field, and anything inside one, is not recorded at all, not even as a step without a locator.
- A control whose accessible name would be its own content (a combobox built from a `div` that shows the chosen value, an unlabeled editable) is skipped and counted, so a value never becomes a locator name.
- Steps go over a port the side panel opened to that tab. They live in the panel's memory only. Recording stops when the person presses Stop, the tab closes or leaves the origin, or the panel closes. It also ends, and its steps are dropped, when the recorder is turned off or is no longer offered, or another workspace is chosen: the recording belongs to the workspace it was started in. A same-origin navigation continues the recording in the new document.
- **Review**: the person sees every step as text, deletes steps, names the parameters and gives the recipe a name and a `/shortcut`. Only then does **Save** send it to the Gateway as a draft. Nothing is stored locally, before or after.

### 3.8 Shortcuts

Typing `/` in the composer lists the workspace's recipes whose origin is the origin of the tab in front. The list is asked for whole and filtered in the panel, so the site the person is on is never sent to ask for it. Choosing one writes `/<shortcut>` into the draft; the person sends it, and the Gateway decides what runs. The extension never starts a recipe by itself.

### 3.9 Gateway routes (proposed)

`GET /workspaces/{id}/browser/recipes` (the workspace's whole list, no query string) and `POST /workspaces/{id}/browser/recipes` (a draft), advertised by `browser_recipe_versions: [1]` on the agents response, the way `page_context_versions` advertises page context. Without it the recorder and the `/` list are not shown and no request is made.

## 4. Consequences

- A recipe cannot do anything a sequence of single commands could not; it removes round trips, not checks. Per-step cost is one outline walk for `locate`.
- This change is `Refs #53`, not `Closes`: `select` steps wait for #85, postcondition verdicts for #36, and the 70 % time saving in the issue's acceptance list can only be measured against a real Gateway.
- The recorder is one more opt-in exception to "the side panel never reads the active page" (AGENTS.md). What it reads is which control the person used, never what they entered.

## 5. Rollback

Remove `recipe_contract` from attach: every Gateway then sees a v2 extension, and `recipe_run` is refused as an unknown action. The recorder is a preference; turning it off removes the UI and nothing is left in storage to clean.
