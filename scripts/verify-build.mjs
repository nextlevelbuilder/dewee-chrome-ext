// Checks what a build actually contains, after `pnpm build`, `pnpm build:advanced` or
// `pnpm zip:store`: the permissions and key in the manifest (the request-rules permission for the
// navigation fence and nothing wider), that the debugger code is in the
// Advanced bundle and nowhere in the others, and that the isolated page scripts are bundled files.
// Usage: node scripts/verify-build.mjs <standard|advanced|store> [...]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const builds = {
  standard: { dir: '.output/chrome-mv3', debuggerCode: false, key: true },
  advanced: { dir: '.output-advanced/chrome-mv3', debuggerCode: true, key: true },
  store: { dir: '.output-store/chrome-mv3', debuggerCode: false, key: false },
};
const pinned = JSON.parse(readFileSync('extension-public-key.json', 'utf8')).key;
// Permissions no build may carry: each would let the extension see or change more than it needs.
const FORBIDDEN_PERMISSIONS = ['declarativeNetRequestWithHostAccess', 'declarativeNetRequestFeedback', 'webRequest', 'webRequestBlocking', 'webNavigation', 'tabs', 'history', 'cookies'];
// What only the debugger adapter contains: the API itself and two methods of its fixed CDP list.
const DEBUGGER_MARKERS = ['chrome.debugger', 'Accessibility.getFullAXTree', 'Page.captureScreenshot'];
const PAGE_SCRIPTS = ['page-runtime.js', 'webmcp-runtime.js', 'page-context-runtime.js', 'overlay-runtime.js', 'recorder-runtime.js'];
// The page scripts run in every page an agent uses: no schema library, no extension-page code.
const PAGE_SCRIPT_MAX_BYTES = 64 * 1024;

function verify(name) {
  const build = builds[name];
  const problems = [];
  const expect = (ok, problem) => ok || problems.push(problem);
  if (!existsSync(join(build.dir, 'manifest.json'))) return [`${build.dir} is not built`];
  const manifest = JSON.parse(readFileSync(join(build.dir, 'manifest.json'), 'utf8'));
  const permissions = manifest.permissions ?? [];

  expect(permissions.includes('debugger') === build.debuggerCode, `the manifest ${build.debuggerCode ? 'lacks' : 'has'} the debugger permission`);
  // The navigation fence on agent tabs (src/browser/navigation-fence.ts): session rules only, no rule files.
  expect(permissions.includes('declarativeNetRequest'), 'the manifest lacks the declarativeNetRequest permission');
  expect(manifest.declarative_net_request === undefined, 'the manifest ships static request rules');
  for (const permission of FORBIDDEN_PERMISSIONS) expect(![...permissions, ...(manifest.optional_permissions ?? [])].includes(permission), `the manifest asks for ${permission}`);
  expect(build.key ? manifest.key === pinned : manifest.key === undefined, build.key ? 'the manifest key is not the pinned key' : 'the manifest has a key');
  expect(!JSON.stringify(manifest).includes('<all_urls>'), 'the manifest asks for <all_urls>');
  expect(manifest.host_permissions === undefined, 'the manifest has required host permissions');
  expect(manifest.web_accessible_resources === undefined, 'the manifest exposes web accessible resources');
  expect(manifest.content_scripts === undefined, 'the manifest declares content scripts');

  const scripts = readdirSync(build.dir, { recursive: true }).map(String).filter((file) => file.endsWith('.js'));
  const withDebugger = scripts.filter((file) => DEBUGGER_MARKERS.some((marker) => readFileSync(join(build.dir, file), 'utf8').includes(marker)));
  if (build.debuggerCode) {
    const background = readFileSync(join(build.dir, 'background.js'), 'utf8');
    for (const marker of DEBUGGER_MARKERS) expect(background.includes(marker), `background.js lacks the debugger adapter (${marker})`);
    expect(withDebugger.every((file) => file === 'background.js'), `debugger code outside the service worker: ${withDebugger.join(', ')}`);
  } else {
    expect(withDebugger.length === 0, `debugger code in ${withDebugger.join(', ')}`);
  }

  for (const file of PAGE_SCRIPTS) {
    if (!scripts.includes(file)) {
      problems.push(`${file} is missing`);
      continue;
    }
    const source = readFileSync(join(build.dir, file), 'utf8');
    expect(source.length <= PAGE_SCRIPT_MAX_BYTES, `${file} is ${source.length} bytes (limit ${PAGE_SCRIPT_MAX_BYTES})`);
    expect(!/\bZod|_zod\b/.test(source), `${file} bundles the schema library`);
    expect(!/\beval\(|new Function\(/.test(source), `${file} evaluates code`);
  }
  return problems;
}

const names = process.argv.slice(2);
if (names.length === 0 || names.some((name) => !builds[name])) {
  console.error(`Usage: node scripts/verify-build.mjs <${Object.keys(builds).join('|')}> [...]`);
  process.exit(1);
}
let failed = false;
for (const name of names) {
  const problems = verify(name);
  if (problems.length === 0) console.warn(`${name}: ok (${builds[name].dir})`);
  else {
    failed = true;
    console.error(`${name}: ${problems.length} problem(s) in ${builds[name].dir}\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
  }
}
if (failed) process.exit(1);
