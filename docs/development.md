# Development

## Requirements

- Node 22+, pnpm 10 (`corepack enable`).
- Chrome 116+ (side panel API).
- For end-to-end work: a Dewee Gateway (self-hosted mode) or a CCP app (Cloud mode). See [api-contract.md](api-contract.md).

## Setup

```bash
pnpm install
cp .env.example .env   # optional; only build-time, non-secret values
pnpm dev               # opens Chrome with the extension and hot reload
```

`.env` keys (all optional):

| Key | Purpose |
|---|---|
| `WXT_DEWEE_CLOUD_ORIGIN` | Cloud origin baked into the build. Default `https://app.dewee.sh`. |
| `E2E_GATEWAY_URL`, `E2E_GATEWAY_API_KEY`, `E2E_WORKSPACE_ID` | Used only by the live Playwright scenarios. Never baked into the build. |
| `E2E_OWNER_ID`, `E2E_GATEWAY_ADMIN_TOKEN` | Live tests only, on a local test gateway: mint and revoke a throwaway key, set and delete a credential-request policy. |
| `E2E_GATEWAY_LOG`, `E2E_DB_TOOL`, `E2E_DB_DSN` | Optional live credential checks: the secret is absent from the Gateway log and stored encrypted. |
| `E2E_DEWEE_CLI` (or `DEWEE_BIN`) | Optional path of the `dewee` CLI for the live connected browser checks: device and grant lists, cleanup of earlier test devices, and traces. |
| `E2E_CLOUD_ORIGIN`, `E2E_CLOUD_EMAIL`, `E2E_CLOUD_PASSWORD` | Live Cloud scenario only, against a local Dewee app. Test values; never a real account. |
| `E2E_ALLOW_REMOTE` | The live specs skip when `E2E_GATEWAY_URL` or `E2E_CLOUD_ORIGIN` is not loopback (`localhost`, `127.0.0.1`, `[::1]`). Set to `1` only to target a remote throwaway test stack on purpose. |

The unpacked extension id is pinned by the public key in `extension-public-key.json`: `poicgajeapmbcilfbeobdfedibiffbbm`. Register this redirect URI with the CCP OAuth client: `https://poicgajeapmbcilfbeobdfedibiffbbm.chromiumapp.org/oauth2`.

## Local gateway for self-hosted mode

1. Start the Dewee Gateway with `GOCLAW_ALLOWED_ORIGINS=chrome-extension://poicgajeapmbcilfbeobdfedibiffbbm` so the extension origin passes CORS.
2. In Dewee, create a personal API key bound to your user with scopes `operator.read` and `operator.write`. Do not use the gateway master token.
3. In the extension, choose **Self-hosted**, enter `http://localhost:<port>` (HTTP is accepted only for loopback) and the key.

## Quality gates

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
pnpm test:advanced   # the same unit tests, run as the Advanced build
pnpm build:advanced  # Advanced profile into .output-advanced/chrome-mv3
pnpm verify:build standard advanced   # after both builds: checks what each one contains
pnpm test:e2e     # builds both profiles into .output-e2e*/, then Playwright loads them
pnpm zip          # .output/dewee-chrome-ext-<version>-chrome.zip (keeps the pinned key, for sideloading)
pnpm zip:advanced # .output-advanced/… Advanced sideload zip (keeps the pinned key)
pnpm zip:store    # .output-store/… without `key`, for the Chrome Web Store (Standard only)
```

The Chrome Web Store rejects a manifest that carries `key` and assigns its own extension ID. Register that store ID's `chromiumapp.org` redirect URI and `chrome-extension://` origin next to the unpacked ones.

### Build profiles

`DEWEE_PROFILE` picks the profile at build time (`src/shared/build-profile.ts`): `standard` (default) or `advanced`. Advanced adds the `debugger` permission, names the extension "Dewee (Advanced)" and compiles in the CDP adapter (`src/browser/adapters/cdp/`); Standard bundles leave it out (`__DEWEE_ADVANCED__` is `false`, so the bundler drops it). Unit tests run once per profile: `pnpm test` as Standard and `pnpm test:advanced` as Advanced (`vitest.config.ts` defines `__DEWEE_ADVANCED__` from `DEWEE_PROFILE`), so a session built with defaults is tested both without and with the debugger adapter. Both profiles share the pinned sideload key, so they have the same extension ID and only one of them can be installed in a Chrome profile at a time; remove one before loading the other, or use a development key (below). Advanced has no Chrome Web Store listing yet: `DEWEE_STORE=1` with the Advanced profile fails the build on purpose.

`pnpm verify:build <standard|advanced|store>` (`scripts/verify-build.mjs`) reads a finished build: Standard and store builds have no `debugger` permission and no debugger code in any script, Advanced has both and only in the service worker; sideload builds carry the pinned key and the store build none; every build has `declarativeNetRequest` and none has a static rule file, `declarativeNetRequestWithHostAccess`, `declarativeNetRequestFeedback`, `webRequest`, `webNavigation`, `tabs`, `history` or `cookies`; no build has required host permissions, `<all_urls>`, manifest content scripts or web accessible resources; and `page-runtime.js` and `webmcp-runtime.js` (the scripts injected into agent tabs) are present, small, and free of the schema library. CI runs it for all three.

#### Development key for the unpacked Advanced build

To load the unpacked Advanced build next to Standard in the same Chrome profile, give it your own extension ID. This is opt-in and for development only:

```bash
# Your own public key, base64 DER, as {"key": "..."} in extension-advanced-dev-key.json (git-ignored).
node -e "const k=require('node:crypto').generateKeyPairSync('rsa',{modulusLength:2048}).publicKey.export({type:'spki',format:'der'}).toString('base64');require('node:fs').writeFileSync('extension-advanced-dev-key.json',JSON.stringify({key:k},null,2)+'\n')"
DEWEE_ADVANCED_DEV_KEY=1 pnpm build:advanced   # load .output-advanced/chrome-mv3 unpacked
```

- Only the public key is written; nothing secret is created or kept, and the file is never committed.
- The flag works only with `DEWEE_PROFILE=advanced` and only for an unpacked build. It fails the build for Standard, for a store build and without the file, and `wxt zip` refuses to run with it, so a zip always carries the pinned key. Without the flag the file is ignored.
- The build has a different extension ID (shown on `chrome://extensions`). Allow `chrome-extension://<that id>` in your local Gateway's `GOCLAW_ALLOWED_ORIGINS`; Cloud sign-in needs `https://<that id>.chromiumapp.org/oauth2` registered as a redirect URI, so use a self-hosted profile unless you registered it. `pnpm verify:build advanced` reports such a build as not carrying the pinned key, which is correct: it is not a release.

Chrome Web Store review notes for a future Advanced listing (`debugger` is a sensitive permission and needs a justification and in-depth review):

- Single purpose: the connected browser drives only tabs the agent opened, on sites the person allowed, after the person turned on Advanced mode in the side panel; Chrome's debugging bar shows while attached.
- Justification: the accessibility tree gives agents a more faithful page outline than DOM heuristics, `Input.dispatch*` produces the input sites expect, and `Page.captureScreenshot` gives the agent a viewport image; none of this is possible with `scripting` alone.
- Limits to state: fixed CDP method whitelist (no `Runtime.evaluate`, network, storage or cookies), tab targets only, attached only during a command, nothing stored.
- Policies: [Use of permissions](https://developer.chrome.com/docs/webstore/program-policies/permissions), [Privacy fields and permission justification](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy), [Limited use of user data](https://developer.chrome.com/docs/webstore/program-policies/limited-use), [`chrome.debugger`](https://developer.chrome.com/docs/extensions/reference/api/debugger).

### Chrome Web Store review notes for `declarativeNetRequest`

Both builds ask for `declarativeNetRequest` at install (Chrome shows "Block content on any page"; an update disables the extension until the person accepts it). The decision and its limits are [ADR-004](adr/adr-004-block-off-grant-navigation.md).

- Single purpose: while an AI agent the person allowed is using a tab, that tab may load pages, and send link pings and beacons, only to the sites the person granted, so a redirect, link or form cannot send page data to another site.
- Justification: only a blocking rule stops the request before it is sent. The rules are session rules scoped to the tab ids the agent controls; there is no static rule file, nothing is blocked in any other tab, and no request is read, redirected or modified.
- Why not `declarativeNetRequestWithHostAccess`: it applies only to hosts the extension has access to, and the site to block is one the person never granted.
- Policies: [Use of permissions](https://developer.chrome.com/docs/webstore/program-policies/permissions), [`chrome.declarativeNetRequest`](https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest).

### Connected browser end-to-end

`tests/e2e/browser-control.spec.ts` needs no Dewee Gateway. Each test starts two loopback servers on random ports: `tests/e2e/support/browser-relay.ts` plays the Gateway (the `/ws` relay with `connect`, `browser.device.*`, `browser.grant.*` and the `browser.command` events, plus the small `/v1/extension` HTTP API the panel needs to sign in), and a page server serves a test shop page with a password field, a hidden input and a "Delete account" button. The person's side (enroll, allow, approve, Stop, revoke) runs through the real side panel; the relay sends commands and records acks, results and control states.

```bash
pnpm test:e2e -- tests/e2e/browser-control.spec.ts
```

Both servers close in `afterEach`. The relay's API key is a fixed test value, not a secret.

`tests/e2e/browser-control-advanced.spec.ts` runs the same setup on the Advanced build (`test.use({ buildProfile: 'advanced' })` in `tests/e2e/fixtures.ts`): the opt-in, AX snapshot redaction, click and type, the JPEG screenshot, same-site and cross-site frames, attach and detach as Chrome reports them, revoke and opt-in off mid-action, and a debugger conflict. The conflict is simulated by attaching `chrome.debugger` to the agent tab from the service worker first; Chrome allows one client per extension per tab, so the adapter's attach fails as it does when DevTools holds the tab (real DevTools cannot be opened from Playwright).

```bash
pnpm build:e2e:advanced
pnpm exec playwright test tests/e2e/browser-control-advanced.spec.ts
pnpm bench:browser   # Standard vs Advanced latency, and single commands vs observation + micro-batch (DEWEE_BENCH_ROUNDS, default 20; writes test-results/bench-browser/adaptive.{json,md})
```

`tests/e2e/browser-qgp.spec.ts` (Standard) and `tests/e2e/browser-qgp-advanced.spec.ts` (Advanced, debugger on) run the same action-check suite, `tests/e2e/support/qgp-suite.ts`. The relay stand-in accepts `qgp_contract` only with `new BrowserRelay({ qgpContract: 1 })` and otherwise refuses it as today's Gateway does; the page server's `/checks` page has a button that saves, one that saves late, one that fails to save, one that only prints "Saved", one that does nothing, one that removes an element, and a link. See [qgp-browser-postconditions.md](qgp-browser-postconditions.md).

```bash
pnpm exec playwright test tests/e2e/browser-qgp.spec.ts tests/e2e/browser-qgp-advanced.spec.ts
pnpm bench:qgp       # confirmed and wrongly confirmed effects, check latency, report size (DEWEE_BENCH_ROUNDS, default 10)
```

### Live end-to-end

The `tests/e2e/live-*.spec.ts` specs drive the built extension against a real local Dewee Gateway: connect, agents, chat, stop, key revocation, reopening the panel, reconciling a lost response (`live-selfhosted`), stream resilience (`live-resilience`), credential cards and admin policy (`live-credentials`), the connected browser driven by the agent's `browser` tool with the workspace feature flag, grants, approval, revoke and Stop (`live-connected-browser`), and Cloud sign-in through a local Dewee app (`live-cloud`). Each is skipped unless its environment is set (shell or `.env`). The model is the deterministic stub `tests/e2e/support/stub-llm.mjs`; `tests/e2e/support/setup-live-gateway.mjs` creates the tenant, agents and personal key and writes them to `.env`. Steps: [tests/e2e/support/live-gateway.md](../tests/e2e/support/live-gateway.md).

```bash
pnpm build:e2e
npx playwright test tests/e2e/live-   # all live specs; screenshots in test-results/live/
```

CI (`.github/workflows/ci.yml`) runs the same gates for both profiles (unit tests, builds, `verify:build`, the three zips) and uploads the Standard and Advanced sideload zips and the Playwright report. Tagging `v*` runs `.github/workflows/release.yml`, which attaches the zip to a GitHub release.

## Contract sync

`scripts/sync-dewee-contract.mjs` vendors the contracts shared with the Gateway from a local checkout of `nextlevelbuilder/dewee` into `tests/contract-fixtures`, each with a `SOURCE.json` naming the Dewee commit. Contract tests fail when the extension drifts from what was vendored.

| Contract | Fixture | From Dewee | Test |
|---|---|---|---|
| `ui-action` (`dewee.ui-action.v1`) | `ui-action-v1/` (golden JSON Schema, examples) | `internal/setup/uiaction/testdata`, copied as it is | `tests/unit/protocol/ui-action.contract.test.ts` |
| `page-context` (Page Context Attachment v1) | `page-context-v1/contract.json` (versions, limits, content formats, refusal reasons, the example envelope) | `internal/pagecontext/pagecontext.go` and the example in `docs/page-context-contract.md`; the script stops when it cannot resolve one | `tests/unit/protocol/page-context.test.ts` |
| Connected Browser Relay contract 2 (proposed, [dewee#3764](https://github.com/nextlevelbuilder/dewee/issues/3764)) | `connected-browser-relay-v2/action-primitives.json` (attach negotiation, added actions with class, example commands and results, refused commands, error codes and details) | Nothing yet: the Gateway does not serve it, so the file is written by hand from the issue and `SOURCE.json` says so. The sync script does not touch it; replace it with the Gateway's export when one exists | `tests/unit/browser/relay-v2-primitives.contract.test.ts` |
| `relay` (Connected Browser Relay v1) | `connected-browser-relay-v1/contract.json` (error codes, actions with class, capability and Advanced flag, press keys, capabilities, limits) | `internal/browserrelay/errors.go` and `policy.go`. Dewee has no fixture file for the relay, so the script reads the Go declarations and stops when it cannot resolve one | `tests/unit/browser/relay.contract.test.ts` |
| `relay` additions (Connected Browser Relay v2) | `connected-browser-relay-v2/contract.json` (attach negotiation, snapshot modes, new params and result fields, limits, example commands and results) | Written by hand from the contract in `nextlevelbuilder/dewee#3764`, which is not merged yet. The sync script does not touch it; replace it with the Gateway's golden fixtures when they exist | `tests/unit/browser/relay-v2.contract.test.ts` |
| `relay` additions (Connected Browser visual contract 1) | `connected-browser-visual-v1/contract.json` (attach negotiation, the capture fields, refusals, limits, example commands and results) | Written by hand from `nextlevelbuilder/dewee#1364` and `nextlevelbuilder/dewee-chrome-ext#29`; the Gateway side is not merged yet. The sync script does not touch it; replace it with the Gateway's golden fixtures when they exist | `tests/unit/browser/visual.contract.test.ts` |

| Action checks (QGP for browser actions, contract 1) | `qgp-browser-v1-proposed/contract.json` and `PROPOSAL.json` (attach field, check kinds, verdicts, reasons, limits, example commands and reports) | Written by hand: `nextlevelbuilder/dewee#1553` has no wire definition yet, so this is the extension's proposal. The sync script does not touch it; replace it with a vendored fixture when the Gateway has one | `tests/unit/browser/qgp-contract.test.ts` |

```bash
node scripts/sync-dewee-contract.mjs ../dewee --check              # report drift, write nothing (exit 1 on drift)
node scripts/sync-dewee-contract.mjs ../dewee --contract relay     # vendor one contract
node scripts/sync-dewee-contract.mjs ../dewee                      # vendor all
```

Sync one contract at a time when the other would bring changes the extension does not implement yet. CI does not run `--check`: it needs a Dewee checkout.

## Conventions

- Strict TypeScript, Zod at every trust boundary, React function components.
- kebab-case for modules, PascalCase for components.
- No secrets in storage, messages, logs or URLs (see [credential-threat-model.md](credential-threat-model.md)).
- Follow the issue label workflow in [AGENTS.md](../AGENTS.md).

## Decision record

**ADR-001: panel calls the API directly; background owns OAuth renewal.** Streaming through the service worker would add a hop per frame and a second token holder. Renewal must be single flight across pages because refresh tokens rotate, so it lives in the background. The worker hands the current `Authorization` value only to this extension's own pages (sender id checked); card secrets never cross runtime messaging.

**ADR-002: credentials in `storage.session` by default.** Memory-only storage limits exposure; "remember" (opt-in, with a hint) uses `storage.local` for people who accept the trade-off.

**ADR-003: one versioned Extension API for both modes.** Self-hosted `/v1/extension` and Cloud `/api/extension/v1` share paths and bodies so there is one client and one set of schemas.

**ADR-004: off-grant navigations in agent tabs are blocked by Chrome, before the request.** Checking where a tab landed is too late: an open redirect on a granted site has already sent the data. Tab-scoped `declarativeNetRequest` session rules block `main_frame`, `sub_frame` and `ping` requests outside the grant while an agent may act in a tab. The price is one install-time permission with a warning ("Block content on any page"), which needs the owner's sign-off before a release. A click, submit or Enter that would open a new tab or window from an agent tab is refused before any input (`origin_not_granted`), since the new tab could not be fenced; no permission is added for it. Full record: [adr/adr-004-block-off-grant-navigation.md](adr/adr-004-block-off-grant-navigation.md).

**ADR-005: recipes run as the single actions they name; the recorder reports controls, never values.** A recipe step is resolved by a semantic locator against the outline both adapters already build and then goes through the executor like any command, pinned to one origin and shown once as a receipt. The workflow recorder is opt-in, keeps its steps in side panel memory and saves only a reviewed draft. Full text: [adr/adr-005-declarative-recipes-and-workflow-recorder.md](adr/adr-005-declarative-recipes-and-workflow-recorder.md).
