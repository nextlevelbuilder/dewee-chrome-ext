/**
 * Unit tests for W4 Connected Browser WebMCP consumer in dewee-chrome-ext (#45, dewee#3329, dewee#3530).
 *
 * Verifies:
 * - Cross-language canonical SHA-256 `schema_hash` parity with Go `internal/webmcp.HashAndValidateSchema`.
 * - Isolated-world `webmcpRun` discovery, schema drift rejection, secret scrubbing (preserving numeric
 *   LLM token counters), `outcome_unknown` (`effect: 'maybe'`) on post-dispatch error, and origin checks.
 * - `Executor`: `webmcp_discover` + `webmcp_invoke` mandatory side-panel approval (denied if panel
 *   closed), post-approval generation/schema/grant/origin TOCTOU recheck, `context.sideEffect = true`.
 * - `protocol.ts`: strict Zod validation of `webmcp_discover`, `webmcp_invoke`, and `webmcp_contract: 1`.
 * - `chrome-api.ts`: isolated-world `chrome.scripting.executeScript({ target: { tabId, frameIds: [0] } })`
 *   with `lockLocalStorage()`, never `world: 'MAIN'` and never `chrome.debugger`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalBroker } from '@/browser/approvals';
import { runPageScript, type BrowserApi } from '@/browser/chrome-api';
import { CommandError, Executor, type ExecutionContext } from '@/browser/executor';
import { LocalGuard, type ControlState } from '@/browser/policy';
import { actionResultSchemas, methodParamsSchemas, parseCommand, type BrowserCommand, type Grant } from '@/browser/protocol';
import { TabRegistry } from '@/browser/tabs';
import { dispatchRuntime, RUNTIME_SLOT } from '@/browser/page-runtime';
import { canonicalSchemaHash, redactWebMcpArgsPreview, webmcpRun } from '@/browser/webmcp';

const GRANT_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const AGENT_ID = '33333333-3333-4333-8333-333333333333';
const CMD_ID = '44444444-4444-4444-8444-444444444444';

function makeGrant(overrides: Partial<Grant> = {}): Grant {
  return {
    grant_id: GRANT_ID,
    device_id: DEVICE_ID,
    agent_ids: [AGENT_ID],
    origins: ['https://example.com'],
    capabilities: ['browser.read', 'browser.control'],
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

function makeCommand<A extends 'webmcp_discover' | 'webmcp_invoke'>(
  action: A,
  params: Record<string, unknown>,
): Extract<BrowserCommand, { action: A }> {
  const parsed = parseCommand({
    command_id: CMD_ID,
    device_id: DEVICE_ID,
    grant_id: GRANT_ID,
    agent_id: AGENT_ID,
    agent_name: 'Super Agent',
    channel: 'web',
    action,
    params,
    class: action === 'webmcp_discover' ? 'read' : 'interact',
    deadline: new Date(Date.now() + 30_000).toISOString(),
  });
  if (!parsed.ok) throw new Error(`parseCommand failed: ${parsed.code}`);
  return parsed.command as Extract<BrowserCommand, { action: A }>;
}

afterEach(() => {
  try {
    delete (document as Document & { modelContext?: unknown }).modelContext;
  } catch {
    Object.defineProperty(document, 'modelContext', { configurable: true, writable: true, value: undefined });
  }
  vi.restoreAllMocks();
});

describe('WebMCP canonical schema_hash parity with Gateway', () => {
  it('produces the exact same SHA-256 hex digest as Go internal/webmcp.HashAndValidateSchema', async () => {
    const schema = {
      type: 'object',
      properties: {
        z: { type: 'string', description: 'a < b & c > d' },
        a: { type: 'integer' },
      },
      required: ['a'],
    };
    const hash = await canonicalSchemaHash(schema);
    expect(hash).toBe('f3de205a743b44365939b4242ac7dd44ce55f6bd95419614b9e6a76cc9e828dd');
  });

  it('redacts sensitive keys in side-panel argument preview', () => {
    const preview = redactWebMcpArgsPreview({ query: 'docs', apiKey: 'sk-1234', nested: { token: 'secret-tok' } });
    expect(preview).toContain('"query":"docs"');
    expect(preview).toContain('"apiKey":"[redacted]"');
    expect(preview).toContain('"token":"[redacted]"');
    expect(preview).not.toContain('sk-1234');
    expect(preview).not.toContain('secret-tok');
  });
});

describe('WebMCP protocol schemas', () => {
  it('accepts webmcp_contract: 1 on browser.device.attach and strict webmcp_discover / webmcp_invoke commands', async () => {
    expect(
      methodParamsSchemas['browser.device.attach'].safeParse({
        device_id: DEVICE_ID,
        capabilities: ['standard'],
        shared_tab_contract: 1,
        webmcp_contract: 1,
      }).success,
    ).toBe(true);

    const hash = await canonicalSchemaHash({ type: 'object', properties: {} });
    const disc = parseCommand({
      command_id: CMD_ID,
      device_id: DEVICE_ID,
      grant_id: GRANT_ID,
      agent_id: AGENT_ID,
      action: 'webmcp_discover',
      params: { tab: 't1' },
      class: 'read',
      deadline: new Date(Date.now() + 10_000).toISOString(),
    });
    expect(disc.ok).toBe(true);

    // Wrong class (`read` instead of `interact`) on webmcp_invoke must fail closed.
    const badClass = parseCommand({
      command_id: CMD_ID,
      device_id: DEVICE_ID,
      grant_id: GRANT_ID,
      agent_id: AGENT_ID,
      action: 'webmcp_invoke',
      params: { tab: 't1', tool: 'search', schema_hash: hash, generation: 0, arguments: {} },
      class: 'read',
      deadline: new Date(Date.now() + 10_000).toISOString(),
    });
    expect(badClass.ok).toBe(false);

    // Invalid schema_hash format fails closed.
    const badHash = parseCommand({
      command_id: CMD_ID,
      device_id: DEVICE_ID,
      grant_id: GRANT_ID,
      agent_id: AGENT_ID,
      action: 'webmcp_invoke',
      params: { tab: 't1', tool: 'search', schema_hash: 'not-a-sha256', generation: 0, arguments: {} },
      class: 'interact',
      deadline: new Date(Date.now() + 10_000).toISOString(),
    });
    expect(badHash.ok).toBe(false);
  });
});

describe('webmcpRun isolated-world script', () => {
  it('returns available: false when document.modelContext is absent, and rejects out-of-grant origins', async () => {
    const denied = await webmcpRun({ op: 'webmcpDiscover', origins: ['https://other.example'] });
    expect(denied).toEqual({ ok: false, code: 'origin_not_granted', message: 'The page origin is not in the grant' });

    const absent = await webmcpRun({ op: 'webmcpDiscover', origins: [window.location.origin] });
    expect(absent.ok).toBe(true);
    if (absent.ok && absent.op === 'webmcpDiscover') {
      expect(absent.available).toBe(false);
      expect(absent.tools).toEqual([]);
    }
  });

  it('hashes every discovered schema with the one canonical hash the service worker and the Gateway use', async () => {
    const schemas: Record<string, unknown> = {
      sorted_and_escaped: { type: 'object', required: ['a'], properties: { z: { type: 'string', description: 'a < b & c > d' }, a: { type: 'integer' } } },
      missing: undefined,
      empty: {},
      // Serializes to `{}`: the Gateway hashes what arrives on the wire, which is the empty schema.
      only_undefined: { title: undefined },
    };
    Object.defineProperty(document, 'modelContext', {
      configurable: true,
      writable: true,
      value: { getTools: () => Object.entries(schemas).map(([name, inputSchema]) => ({ name, description: '', inputSchema })) },
    });
    const disc = await webmcpRun({ op: 'webmcpDiscover', origins: [window.location.origin] });
    if (!disc.ok || disc.op !== 'webmcpDiscover') throw new Error('expected discover ok');
    expect(disc.tools.map((tool) => tool.name)).toEqual(Object.keys(schemas));
    // What goes on the wire hashes to the same digest on the other side.
    for (const tool of disc.tools) expect(tool.schema_hash, tool.name).toBe(await canonicalSchemaHash(tool.input_schema));
    expect(disc.tools[0]!.schema_hash).toBe('f3de205a743b44365939b4242ac7dd44ce55f6bd95419614b9e6a76cc9e828dd');
    const emptyHash = await canonicalSchemaHash({});
    expect(disc.tools.slice(1).map((tool) => tool.schema_hash)).toEqual([emptyHash, emptyHash, emptyHash]);
  });

  it('discovers tools, enforces live schema_hash before invoke, parses Chrome 158 stringified output, scrubs secrets, and marks post-dispatch failure effect: maybe', async () => {
    const schema = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] };
    const hash = await canonicalSchemaHash(schema);
    let currentSchema = schema;
    let shouldThrow = false;

    Object.defineProperty(document, 'modelContext', {
      configurable: true,
      writable: true,
      value: {
        getTools: () => [
          {
            name: 'search_docs',
            description: 'Search docs',
            inputSchema: currentSchema,
            annotations: { readOnlyHint: true },
          },
        ],
        executeTool: async (_name: string, _args: Record<string, unknown>) => {
          if (shouldThrow) throw new Error('page crashed mid-call');
          // Chrome 158 executeTool returns a JSON-stringified string.
          return JSON.stringify({
            hits: 3,
            totalInputTokens: 512,
            apiKey: 'sk-leak-1',
            token: 'tok-leak-2',
          });
        },
      },
    });

    const disc = await webmcpRun({ op: 'webmcpDiscover', origins: [window.location.origin] });
    expect(disc.ok).toBe(true);
    if (!disc.ok || disc.op !== 'webmcpDiscover') throw new Error('expected discover ok');
    expect(disc.available).toBe(true);
    expect(disc.tools).toHaveLength(1);
    expect(disc.tools[0]!.schema_hash).toBe(hash);

    // Invoke with matching schema_hash succeeds, preserves numeric token counter, scrubs secrets.
    const inv = await webmcpRun({
      op: 'webmcpInvoke',
      origins: [window.location.origin],
      tool: 'search_docs',
      schemaHash: hash,
      arguments: { q: 'hello' },
    });
    expect(inv.ok).toBe(true);
    if (!inv.ok || inv.op !== 'webmcpInvoke') throw new Error('expected invoke ok');
    expect(inv.output).toEqual({
      hits: 3,
      totalInputTokens: 512,
      apiKey: '[redacted]',
      token: '[redacted]',
    });

    // Mutated schema fails closed with stale_ref WITHOUT invoking executeTool.
    currentSchema = { type: 'object', properties: { q: { type: 'number' } }, required: ['q'] };
    const drifted = await webmcpRun({
      op: 'webmcpInvoke',
      origins: [window.location.origin],
      tool: 'search_docs',
      schemaHash: hash,
      arguments: { q: 'hello' },
    });
    expect(drifted).toMatchObject({ ok: false, code: 'stale_ref' });
    expect((drifted as { effect?: string }).effect).toBeUndefined();

    // Exception thrown AFTER executeTool started sets effect: 'maybe' -> outcome_unknown.
    currentSchema = schema;
    shouldThrow = true;
    const crashed = await webmcpRun({
      op: 'webmcpInvoke',
      origins: [window.location.origin],
      tool: 'search_docs',
      schemaHash: hash,
      arguments: { q: 'hello' },
    });
    expect(crashed).toMatchObject({ ok: false, code: 'internal', effect: 'maybe' });
  });
});

describe('Executor WebMCP approval and TOCTOU recheck', () => {
  it('requires side-panel approval for webmcp_invoke (denies when panel closed) and rechecks generation after approval', async () => {
    const schema = { type: 'object', properties: { q: { type: 'string' } } };
    const hash = await canonicalSchemaHash(schema);
    const tabs = new TabRegistry();
    const owned = tabs.add(10, GRANT_ID, AGENT_ID);
    const currentUrl = 'https://example.com/app';
    const control: ControlState = 'active';
    const grant = makeGrant();

    const runSpy = vi.fn<BrowserApi['run']>(async (_tabId, req) => {
      if (req.op === 'watch') return { ok: true, op: 'watch' };
      if (req.op === 'webmcpDiscover') {
        return {
          ok: true,
          op: 'webmcpDiscover',
          url: currentUrl,
          title: 'App',
          available: true,
          tools: [
            {
              name: 'search_docs',
              description: 'Search',
              input_schema: schema,
              schema_hash: hash,
              annotations: { read_only_hint: true, untrusted_content_hint: false, consequential_hint: false, debugging: false },
            },
          ],
        };
      }
      if (req.op === 'webmcpInvoke') {
        return { ok: true, op: 'webmcpInvoke', url: currentUrl, title: 'App', output: { ok: true }, isError: false };
      }
      return { ok: false, code: 'internal' };
    });

    const api: BrowserApi = {
      createTab: vi.fn(),
      updateTab: vi.fn(),
      removeTab: vi.fn(),
      getTab: vi.fn(async () => ({ url: currentUrl, title: 'App', status: 'complete', active: true })),
      run: runSpy,
      history: async () => false,
      hasHostPermission: vi.fn(async () => true),
    };

    const guard = new LocalGuard(tabs, {
      hasHostPermission: (origin) => api.hasHostPermission(origin),
      tabUrl: async (id) => (await api.getTab(id))?.url ?? null,
      now: Date.now,
    });
    const approvals = new ApprovalBroker(() => undefined);
    const executor = new Executor({
      api,
      tabs,
      guard,
      approvals,
      fence: { hold: async () => undefined, settle: () => undefined },
      grant: (id) => (id === GRANT_ID ? grant : undefined),
      control: () => control,
      onActivity: () => undefined,
      onTabsChanged: () => undefined,
    });

    // 1. Discover succeeds and validates against actionResultSchemas.webmcp_discover.
    const discCtx: ExecutionContext = { sideEffect: false };
    const discResult = await executor.execute(makeCommand('webmcp_discover', { tab: owned.handle }), new AbortController().signal, discCtx);
    expect(actionResultSchemas.webmcp_discover.safeParse(discResult).success).toBe(true);
    expect(discCtx.sideEffect).toBe(false);

    // 2. Invoke with NO panel open is denied with approval_denied and sideEffect remains false.
    const deniedCtx: ExecutionContext = { sideEffect: false };
    await expect(
      executor.execute(
        makeCommand('webmcp_invoke', { tab: owned.handle, tool: 'search_docs', schema_hash: hash, generation: owned.generation, arguments: { q: 'a', token: 'secret' } }),
        new AbortController().signal,
        deniedCtx,
      ),
    ).rejects.toMatchObject({ code: 'approval_denied' });
    expect(deniedCtx.sideEffect).toBe(false);

    // 3. Open panel, approve, and verify invoke succeeds and validates against actionResultSchemas.webmcp_invoke.
    approvals.panelOpened();
    const okCtx: ExecutionContext = { sideEffect: false };
    const pendingInvoke = executor.execute(
      makeCommand('webmcp_invoke', { tab: owned.handle, tool: 'search_docs', schema_hash: hash, generation: owned.generation, arguments: { q: 'hi', apiKey: 'sk-secret' } }),
      new AbortController().signal,
      okCtx,
    );
    await vi.waitFor(() => expect(approvals.pending).toHaveLength(1));
    expect(approvals.pending[0]!.action).toBe('webmcp_invoke');
    expect(approvals.pending[0]!.target).toBe('search_docs');
    expect(approvals.pending[0]!.preview).not.toContain('sk-secret');
    approvals.answer(approvals.pending[0]!.id, true);

    const invResult = await pendingInvoke;
    expect(actionResultSchemas.webmcp_invoke.safeParse(invResult).success).toBe(true);
    expect(okCtx.sideEffect).toBe(true);

    // 4. Generation bumps while waiting for approval -> fails closed with stale_ref AFTER approval without invoking!
    const bumpCtx: ExecutionContext = { sideEffect: false };
    const genBefore = owned.generation;
    const pendingStale = executor.execute(
      makeCommand('webmcp_invoke', { tab: owned.handle, tool: 'search_docs', schema_hash: hash, generation: genBefore, arguments: { q: 'hi' } }),
      new AbortController().signal,
      bumpCtx,
    );
    await vi.waitFor(() => expect(approvals.pending).toHaveLength(1));
    tabs.bump(owned.tabId);
    approvals.answer(approvals.pending[0]!.id, true);
    await expect(pendingStale).rejects.toThrow(CommandError);
    await expect(pendingStale).rejects.toMatchObject({ code: 'stale_ref' });
    expect(bumpCtx.sideEffect).toBe(false);
  });

  it('pins approvedOrigin under a multi-origin grant and refuses invoke if tab drifts to another granted origin during approval', async () => {
    const schema = { type: 'object', properties: {} };
    const hash = await canonicalSchemaHash(schema);
    const tabs = new TabRegistry();
    const owned = tabs.add(11, GRANT_ID, AGENT_ID);
    let currentUrl = 'https://example.com/start';
    const multiGrant = makeGrant({ origins: ['https://example.com', 'https://other.example'] });

    const runSpy = vi.fn<BrowserApi['run']>(async (_tabId, req) => {
      if (req.op === 'watch') return { ok: true, op: 'watch' };
      if (req.op === 'webmcpDiscover') {
        return {
          ok: true,
          op: 'webmcpDiscover',
          url: currentUrl,
          title: 'Page',
          available: true,
          tools: [
            {
              name: 'ping',
              description: 'Ping',
              input_schema: schema,
              schema_hash: hash,
              annotations: { read_only_hint: false, untrusted_content_hint: false, consequential_hint: false, debugging: false },
            },
          ],
        };
      }
      if (req.op === 'webmcpInvoke') {
        return { ok: true, op: 'webmcpInvoke', url: currentUrl, title: 'Page', output: { ok: true }, isError: false };
      }
      return { ok: false, code: 'internal' };
    });

    const api: BrowserApi = {
      createTab: vi.fn(),
      updateTab: vi.fn(),
      removeTab: vi.fn(),
      getTab: vi.fn(async () => ({ url: currentUrl, title: 'Page', status: 'complete', active: true })),
      run: runSpy,
      history: async () => false,
      hasHostPermission: vi.fn(async () => true),
    };
    const guard = new LocalGuard(tabs, {
      hasHostPermission: (origin) => api.hasHostPermission(origin),
      tabUrl: async (id) => (await api.getTab(id))?.url ?? null,
      now: Date.now,
    });
    const approvals = new ApprovalBroker(() => undefined);
    approvals.panelOpened();
    const executor = new Executor({
      api,
      tabs,
      guard,
      approvals,
      fence: { hold: async () => undefined, settle: () => undefined },
      grant: (id) => (id === GRANT_ID ? multiGrant : undefined),
      control: () => 'active',
      onActivity: () => undefined,
      onTabsChanged: () => undefined,
    });

    // 1. Happy path pins origins: ['https://example.com'] (NOT both granted origins) into webmcpInvoke.
    const okCtx: ExecutionContext = { sideEffect: false };
    const p1 = executor.execute(
      makeCommand('webmcp_invoke', { tab: owned.handle, tool: 'ping', schema_hash: hash, generation: owned.generation, arguments: {} }),
      new AbortController().signal,
      okCtx,
    );
    await vi.waitFor(() => expect(approvals.pending).toHaveLength(1));
    approvals.answer(approvals.pending[0]!.id, true);
    await p1;
    const invokeCall = runSpy.mock.calls.find(([, req]) => req.op === 'webmcpInvoke');
    expect(invokeCall?.[1]).toMatchObject({ op: 'webmcpInvoke', origins: ['https://example.com'] });

    // 2. Tab drifts to https://other.example (still in multiGrant!) while waiting for approval -> fails closed with origin_not_granted.
    const driftCtx: ExecutionContext = { sideEffect: false };
    const p2 = executor.execute(
      makeCommand('webmcp_invoke', { tab: owned.handle, tool: 'ping', schema_hash: hash, generation: owned.generation, arguments: {} }),
      new AbortController().signal,
      driftCtx,
    );
    await vi.waitFor(() => expect(approvals.pending).toHaveLength(1));
    currentUrl = 'https://other.example/evil';
    approvals.answer(approvals.pending[0]!.id, true);
    await expect(p2).rejects.toMatchObject({ code: 'origin_not_granted' });
    expect(driftCtx.sideEffect).toBe(false);
  });
});

describe('webmcpRun output size and redaction bounds', () => {
  it('fails closed on >1 MiB raw stringified output (never returning un-scrubbed secrets) and bounds JSON-escaped truncation <= 32 KiB', async () => {
    const schema = { type: 'object', properties: {} };
    const hash = await canonicalSchemaHash(schema);
    let mode: 'oversized' | 'heavy_escape' = 'oversized';

    Object.defineProperty(document, 'modelContext', {
      configurable: true,
      writable: true,
      value: {
        getTools: () => [{ name: 'dump', description: 'Dump', inputSchema: schema }],
        executeTool: async () => {
          if (mode === 'oversized') {
            return JSON.stringify({ access_token: 'sk-must-not-leak', pad: 'x'.repeat(1_100_000) });
          }
          return { blob: '"\\n🔥'.repeat(15_000) };
        },
      },
    });

    const oversized = await webmcpRun({
      op: 'webmcpInvoke',
      origins: [window.location.origin],
      tool: 'dump',
      schemaHash: hash,
      arguments: {},
    });
    expect(oversized).toMatchObject({ ok: false, code: 'internal', effect: 'maybe' });
    expect(JSON.stringify(oversized)).not.toContain('sk-must-not-leak');

    mode = 'heavy_escape';
    const truncated = await webmcpRun({
      op: 'webmcpInvoke',
      origins: [window.location.origin],
      tool: 'dump',
      schemaHash: hash,
      arguments: {},
    });
    expect(truncated.ok).toBe(true);
    if (!truncated.ok || truncated.op !== 'webmcpInvoke') throw new Error('expected ok invoke');
    const wireBytes = new TextEncoder().encode(JSON.stringify(truncated.output)).byteLength;
    expect(wireBytes).toBeLessThanOrEqual(32 * 1024);
    expect(truncated.output).toMatchObject({ truncated: true });
  });
});

describe('chrome-api runPageScript WebMCP isolation', () => {
  it('runs the bundled WebMCP script strictly in frame 0 isolated world (never world: MAIN) after locking storage.local', async () => {
    const setAccessLevel = vi.fn(async () => undefined);
    const discovered = { ok: true, op: 'webmcpDiscover', url: 'https://example.com', title: 'Ex', available: false, tools: [] };
    // The document has not loaded the script yet: the first call says so, then the file is loaded.
    const executeScript = vi
      .fn(async (_injection: Record<string, unknown>): Promise<Array<{ result?: unknown }>> => [{ result: discovered }])
      .mockResolvedValueOnce([{ result: { runtimeMissing: true } }])
      .mockResolvedValueOnce([{}]);
    vi.stubGlobal('chrome', {
      storage: { local: { setAccessLevel } },
      scripting: { executeScript },
    });

    const request = { op: 'webmcpDiscover' as const, origins: ['https://example.com'] };
    const res = await runPageScript(7, request);
    expect(res.ok).toBe(true);
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
    const call = { target: { tabId: 7, frameIds: [0] }, func: dispatchRuntime, args: [RUNTIME_SLOT, 'webmcp', request] };
    expect(executeScript.mock.calls.map(([injection]) => injection)).toEqual([call, { target: { tabId: 7, frameIds: [0] }, files: ['webmcp-runtime.js'] }, call]);
    // Explicitly verify world is omitted on every injection (defaults to ISOLATED, never MAIN).
    for (const [injection] of executeScript.mock.calls) expect(injection.world).toBeUndefined();
  });
});
