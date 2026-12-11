// Vendors the contracts this extension shares with the Dewee Gateway from a local checkout of
// nextlevelbuilder/dewee into tests/contract-fixtures, and records the source commit of each.
//
//   ui-action  `dewee.ui-action.v1`: the golden JSON Schema and examples, copied as they are.
//   relay      Connected Browser Relay v1: error codes, actions, press keys, capabilities and
//              limits. Dewee keeps these as Go declarations, not as a fixture file, so they are
//              read out of the Go source; anything the reader cannot resolve stops the sync.
//   relay-v2   Connected Browser Relay v2: the golden JSON Schema and examples, copied as they are.
//   page-context  Page Context Attachment v1: the envelope versions, limits, formats and refusal
//              reasons from the Go source, and the example envelope from the contract document.
//
// Usage: node scripts/sync-dewee-contract.mjs [<path-to-dewee-checkout>] [--contract ui-action|relay|relay-v2|page-context] [--check]
//   --contract  only that contract (default: all)
//   --check     write nothing; exit 1 when a vendored fixture differs from the checkout
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const REPO = 'nextlevelbuilder/dewee';
const args = process.argv.slice(2);
const check = args.includes('--check');
const contractAt = args.indexOf('--contract');
const only = contractAt === -1 ? null : args[contractAt + 1];
const positional = args.filter((arg, index) => !arg.startsWith('--') && (contractAt === -1 || index !== contractAt + 1));
const dewee = resolve(positional[0] ?? '../dewee');

/** Text as git stores it, whatever the checkout's line endings are. */
const read = (path) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

// ---- ui-action -----------------------------------------------------------------------------

function uiActionFiles() {
  const source = join(dewee, 'internal/setup/uiaction/testdata');
  const files = { 'schema.json': read(join(source, 'ui-action.v1.schema.golden.json')) };
  for (const name of readdirSync(join(source, 'examples')).sort()) files[`examples/${name}`] = read(join(source, 'examples', name));
  return files;
}

// ---- relay ---------------------------------------------------------------------------------

const RELAY_SOURCES = ['internal/browserrelay/errors.go', 'internal/browserrelay/policy.go'];

/** Every `Name = "text"` and `Name = 12 * 34` constant of a Go file. */
function goConstants(source) {
  const constants = new Map();
  for (const [, name, text, number] of source.matchAll(/^\s*([A-Za-z_]\w*)\s*=\s*(?:"([^"]*)"|(\d[\d_]*(?:\s*\*\s*\d[\d_]*)*))\s*(?:\/\/.*)?$/gm)) {
    constants.set(name, text !== undefined ? text : number.split('*').reduce((product, factor) => product * Number(factor.replace(/_/g, '')), 1));
  }
  return constants;
}

/** The text between `opening` and the first line that is just `closing`. */
function block(source, opening, closing, what) {
  const start = source.indexOf(opening);
  const end = start === -1 ? -1 : source.indexOf(`\n${closing}\n`, start);
  if (end === -1) throw new Error(`relay contract: cannot find ${what} in the Dewee source`);
  return source.slice(start + opening.length, end);
}

function relayContract() {
  const errors = read(join(dewee, RELAY_SOURCES[0]));
  const policy = read(join(dewee, RELAY_SOURCES[1]));
  const constants = new Map([...goConstants(errors), ...goConstants(policy)]);
  const constant = (name) => {
    if (!constants.has(name)) throw new Error(`relay contract: cannot resolve the Go constant ${name}`);
    return constants.get(name);
  };
  const names = (text) => [...text.matchAll(/^\s*([A-Za-z_]\w*)\s*=/gm)].map((match) => match[1]);

  const declaredCodes = names(block(errors, '// Contract error codes returned to the agent and recorded on receipts.\nconst (', ')', 'the contract error codes')).map(constant);
  const managementCodes = names(block(errors, '// error codes (NOT_FOUND, RESOURCE_EXHAUSTED, FAILED_PRECONDITION).\nconst (', ')', 'the management codes')).map(constant);
  // The codes a device may report: contract 1's, then the ones contract 2 adds. Together they must be
  // the declared list: a code missing from either side is a contract change.
  const codesOf = (name, what) => [...block(errors, `var ${name} = map[string]bool{`, '}', what).matchAll(/([A-Za-z_]\w*):\s*true/g)].map((match) => constant(match[1]));
  const reportable = codesOf('v1ContractCodes', 'the contract 1 reportable codes');
  const v2Only = codesOf('v2OnlyContractCodes', 'the contract 2 reportable codes');
  if (declaredCodes.length === 0 || [...declaredCodes].sort().join() !== [...reportable, ...v2Only].sort().join()) throw new Error('relay contract: the contract error codes and the reportable codes differ');

  const actions = {};
  const rows = block(policy, 'var actions = map[string]actionSpec{', '}', 'the action table').split('\n').filter((line) => line.trim() && !line.trim().startsWith('//'));
  for (const row of rows) {
    const match = /^\s*(?:"([^"]+)"|([A-Za-z_]\w*)):\s*\{(.*)\},$/.exec(row);
    if (!match) throw new Error(`relay contract: cannot read the action row ${row.trim()}`);
    const fields = Object.fromEntries(match[3].split(',').map((field) => field.split(':').map((part) => part.trim())));
    const known = ['class', 'capability', 'advanced', 'needsTab', 'hasURL', 'v2Only'];
    const unknown = Object.keys(fields).filter((field) => !known.includes(field));
    if (unknown.length) throw new Error(`relay contract: unknown action field ${unknown.join(', ')}`);
    // Contract 2 actions are in the contract 2 fixture (the Gateway's golden schema), not here.
    if (fields.v2Only === 'true') continue;
    actions[match[1] ?? constant(match[2])] = {
      class: constant(fields.class),
      capability: constant(fields.capability),
      advanced: fields.advanced === 'true',
      needs_tab: fields.needsTab === 'true',
      has_url: fields.hasURL === 'true',
    };
  }
  // Declared alone or inside a `var (...)` block, on one line or several.
  const pressList = /\bpressKeys\s*=\s*\[\]string\{([^}]*)\}/.exec(policy);
  if (!pressList) throw new Error('relay contract: cannot find the press keys in the Dewee source');
  const pressKeys = [...pressList[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  if (Object.keys(actions).length === 0 || pressKeys.length === 0) throw new Error('relay contract: the action table or the press keys are empty');

  return {
    error_codes: reportable,
    management_codes: managementCodes,
    actions,
    press_keys: pressKeys,
    grant_capabilities: [constant('CapabilityRead'), constant('CapabilityControl')],
    device_capabilities: [constant('DeviceCapabilityStandard'), constant('DeviceCapabilityAdvanced')],
    limits: {
      grant_max_origins: constant('MaxGrantOrigins'),
      grant_max_agents: constant('MaxGrantAgents'),
      grant_ttl_min_seconds: constant('MinGrantTTLSeconds'),
      grant_ttl_max_seconds: constant('MaxGrantTTLSeconds'),
      grant_ttl_default_seconds: constant('DefaultGrantTTL'),
      shared_tab_ttl_max_seconds: constant('MaxTabGrantTTL'),
      snapshot_default_chars: constant('DefaultSnapshotSize'),
      snapshot_max_chars: constant('MaxSnapshotSize'),
      wait_max_ms: constant('MaxWaitMS'),
      type_max_chars: constant('maxTypeTextLen'),
      screenshot_max_bytes: constant('MaxScreenshotBytes'),
    },
  };
}

// ---- relay contract 2 ---------------------------------------------------------------------

/** Connected Browser Relay v2: the Gateway's frozen JSON Schema and examples, copied as they are. */
function relayV2Files() {
  const source = join(dewee, 'internal/browserrelay/testdata');
  const files = { 'schema.json': read(join(source, 'browser-relay.v2.schema.golden.json')) };
  for (const name of readdirSync(join(source, 'examples')).sort()) files[`examples/${name}`] = read(join(source, 'examples', name));
  return files;
}

// ---- page-context --------------------------------------------------------------------------

const PAGE_CONTEXT_SOURCES = ['internal/pagecontext/pagecontext.go', 'docs/page-context-contract.md'];

function pageContextContract() {
  const go = read(join(dewee, PAGE_CONTEXT_SOURCES[0]));
  const doc = read(join(dewee, PAGE_CONTEXT_SOURCES[1]));
  const constants = goConstants(go);
  const constant = (name) => {
    if (!constants.has(name)) throw new Error(`page-context contract: cannot resolve the Go constant ${name}`);
    return constants.get(name);
  };
  const version = /^const Version1 = (\d+)$/m.exec(go);
  const supported = /^var SupportedVersions = \[\]int\{Version1\}$/m.test(go);
  if (!version || !supported) throw new Error('page-context contract: cannot read the supported versions');
  const example = /^## 2\. Envelope \(version 1\)\n\n```json\n([\s\S]*?)\n```$/m.exec(doc);
  if (!example) throw new Error('page-context contract: cannot find the example envelope in the contract document');
  return {
    versions: [Number(version[1])],
    limits: {
      encoded_bytes: constant('MaxEncodedBytes'),
      url_bytes: constant('MaxURLBytes'),
      title_chars: constant('MaxTitleChars'),
      description_chars: constant('MaxDescriptionChar'),
      selection_chars: constant('MaxSelectionChars'),
      content_chars: constant('MaxContentChars'),
    },
    content_formats: [constant('FormatText'), constant('FormatMarkdown')],
    reasons: [constant('ReasonInvalid'), constant('ReasonUnsupported')],
    example: JSON.parse(example[1]),
  };
}

// ---- sync or check -------------------------------------------------------------------------

const contracts = {
  'ui-action': { target: 'tests/contract-fixtures/ui-action-v1', files: uiActionFiles },
  relay: {
    target: 'tests/contract-fixtures/connected-browser-relay-v1',
    files: () => ({ 'contract.json': `${JSON.stringify(relayContract(), null, 2)}\n` }),
    source: { files: RELAY_SOURCES },
  },
  'relay-v2': { target: 'tests/contract-fixtures/connected-browser-relay-v2', files: relayV2Files },
  'page-context': {
    target: 'tests/contract-fixtures/page-context-v1',
    files: () => ({ 'contract.json': `${JSON.stringify(pageContextContract(), null, 2)}\n` }),
    source: { files: PAGE_CONTEXT_SOURCES },
  },
};
if (only !== null && !contracts[only]) {
  console.error(`Unknown contract "${only}". Use one of: ${Object.keys(contracts).join(', ')}.`);
  process.exit(1);
}

const commit = execFileSync('git', ['-C', dewee, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
let drift = 0;
for (const [name, contract] of Object.entries(contracts)) {
  if (only !== null && only !== name) continue;
  const target = resolve(contract.target);
  const files = contract.files();
  if (check) {
    const vendored = existsSync(target) ? readdirSync(target, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()) : [];
    const have = new Map(vendored.map((entry) => [join(entry.parentPath, entry.name).slice(target.length + 1).replace(/\\/g, '/'), read(join(entry.parentPath, entry.name))]));
    have.delete('SOURCE.json');
    const changed = [...new Set([...Object.keys(files), ...have.keys()])].filter((path) => files[path] !== have.get(path)).sort();
    const pinned = existsSync(join(target, 'SOURCE.json')) ? JSON.parse(read(join(target, 'SOURCE.json'))).commit : 'never synced';
    if (changed.length) console.error(`${name}: differs from Dewee ${commit} (vendored from ${pinned}):\n${changed.map((path) => `  ${path}`).join('\n')}`);
    else console.warn(`${name}: matches Dewee ${commit}`);
    drift += changed.length;
    continue;
  }
  rmSync(target, { recursive: true, force: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), content);
  }
  writeFileSync(join(target, 'SOURCE.json'), `${JSON.stringify({ repo: REPO, commit, ...contract.source }, null, 2)}\n`);
  console.warn(`synced the ${name} contract from ${commit}`);
}
if (drift) process.exit(1);
