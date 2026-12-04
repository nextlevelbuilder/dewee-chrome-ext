/**
 * Isolated-world WebMCP runner for connected browsers (ADR-036, W4 — dewee#3329, dewee-chrome-ext#45).
 *
 * Security invariants:
 * - Runs via `chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: webmcpRun })`
 *   in the default ISOLATED content-script world (Chrome 158+ exposes `document.modelContext`
 *   natively in isolated worlds). Never uses `chrome.debugger`, `world: "MAIN"`, or `Runtime.evaluate`.
 * - `webmcpRun` is strictly self-contained because `executeScript` serializes its function source.
 * - Re-checks `document.location.origin` against granted `origins` AND re-verifies live canonical
 *   SHA-256 `schema_hash` immediately before calling `document.modelContext.executeTool`.
 * - Never writes tool arguments or outputs to storage or logs; scrubs sensitive keys and bounds
 *   outputs to 32 KiB UTF-8.
 */
import type { BrowserErrorCode } from './protocol';

export interface WebMcpToolAnnotationsWire {
  read_only_hint: boolean;
  untrusted_content_hint: boolean;
  consequential_hint: boolean;
  debugging: boolean;
}

export interface WebMcpDiscoveredToolWire {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  output_schema?: Record<string, unknown>;
  schema_hash: string;
  annotations: WebMcpToolAnnotationsWire;
}

export type WebMcpDriverRequest =
  | { op: 'webmcpDiscover'; origins: string[] }
  | {
      op: 'webmcpInvoke';
      origins: string[];
      tool: string;
      schemaHash: string;
      arguments: Record<string, unknown>;
    };

export type WebMcpDriverResponse =
  | {
      ok: true;
      op: 'webmcpDiscover';
      url: string;
      title: string;
      available: boolean;
      tools: WebMcpDiscoveredToolWire[];
    }
  | {
      ok: true;
      op: 'webmcpInvoke';
      url: string;
      title: string;
      output: unknown;
      isError: boolean;
    }
  | {
      ok: false;
      code: Extract<BrowserErrorCode, 'origin_not_granted' | 'unsupported_capability' | 'stale_ref' | 'internal'>;
      effect?: 'maybe';
      message?: string;
    };

const SENSITIVE_KEY_FRAGMENTS = [
  'password',
  'passwd',
  'secret',
  'token',
  'cookie',
  'authorization',
  'apikey',
  'privatekey',
  'sessionid',
  'creditcard',
  'cardnumber',
  'cvv',
  'cvc',
  'ssn',
  'otp',
  'bearer',
  'credential',
];

function isSensitiveKey(key: string): boolean {
  const norm = key.trim().toLowerCase().replace(/[-_\s]+/g, '');
  return SENSITIVE_KEY_FRAGMENTS.some((frag) => norm.includes(frag));
}

function scrubPreviewValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '…';
  if (Array.isArray(value)) return value.slice(0, 10).map((item) => scrubPreviewValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 20)) {
      out[k] = isSensitiveKey(k) ? '[redacted]' : scrubPreviewValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Redacted single-line preview of WebMCP invoke arguments for the side-panel approval card. */
export function redactWebMcpArgsPreview(args: Record<string, unknown>, maxChars = 160): string {
  const scrubbed = scrubPreviewValue(args);
  let text: string;
  try {
    text = JSON.stringify(scrubbed) ?? '{}';
  } catch {
    text = '{}';
  }
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

/**
 * Canonical JSON serialization matching Go's `internal/webmcp.HashAndValidateSchema`:
 * - empty/missing schema becomes `{"properties":{},"type":"object"}`
 * - object keys recursively sorted lexicographically
 * - `<`, `>`, `&` escaped as `\u003c`, `\u003e`, `\u0026` to match Go's `encoding/json.Marshal`.
 */
export function canonicalSchemaJson(schema: unknown): string {
  const sortValue = (val: unknown, depth: number): unknown => {
    if (depth > 8 || val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map((item) => sortValue(item, depth + 1));
    const entries = Object.entries(val as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sorted: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      sorted[k] = sortValue(v, depth + 1);
    }
    return sorted;
  };
  const isObj = schema !== null && typeof schema === 'object' && !Array.isArray(schema);
  const obj = isObj && Object.keys(schema as Record<string, unknown>).length > 0
    ? (schema as Record<string, unknown>)
    : { properties: {}, type: 'object' };
  const raw = JSON.stringify(sortValue(obj, 0)) ?? '{"properties":{},"type":"object"}';
  return raw.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

/** SHA-256 lowercase hex digest of `canonicalSchemaJson(schema)`, identical to Gateway `HashAndValidateSchema`. */
export async function canonicalSchemaHash(schema: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalSchemaJson(schema));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Self-contained isolated-world runner injected via `chrome.scripting.executeScript({ func: webmcpRun })`.
 * Do NOT reference module-level symbols inside this function!
 */
export async function webmcpRun(request: WebMcpDriverRequest): Promise<WebMcpDriverResponse> {
  const MAX_TOOLS = 64;
  const MAX_NAME_LEN = 128;
  const MAX_DESC_LEN = 1024;
  const MAX_SCHEMA_BYTES = 16 * 1024;
  const MAX_OUTPUT_BYTES = 32 * 1024;
  const MAX_RAW_OUTPUT_BYTES = 1024 * 1024;
  const MAX_DEPTH = 8;
  const SENSITIVE = [
    'password', 'passwd', 'secret', 'token', 'cookie', 'authorization',
    'apikey', 'privatekey', 'sessionid', 'creditcard', 'cardnumber',
    'cvv', 'cvc', 'ssn', 'otp', 'bearer', 'credential',
  ];

  let acted = false;

  const currentOrigin = (): string => {
    try {
      return document.location.origin;
    } catch {
      return 'null';
    }
  };

  if (!request.origins.includes(currentOrigin())) {
    return { ok: false, code: 'origin_not_granted', message: 'The page origin is not in the grant' };
  }

  const encoder = new TextEncoder();

  const truncateUtf8 = (str: string, maxBytes: number): string => {
    const encoded = encoder.encode(str);
    if (encoded.byteLength <= maxBytes) return str;
    let end = Math.max(0, maxBytes);
    while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) end -= 1;
    return new TextDecoder().decode(encoded.slice(0, end));
  };

  const cleanText = (val: unknown, maxBytes: number): string => {
    if (typeof val !== 'string') return '';
    let s = '';
    for (let i = 0; i < val.length; i += 1) {
      const code = val.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) s += ' ';
      else s += val[i];
    }
    return truncateUtf8(s.trim(), maxBytes);
  };

  const sortJson = (val: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH || val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map((item) => sortJson(item, depth + 1));
    const entries = Object.entries(val as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const sorted: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      sorted[k] = sortJson(v, depth + 1);
    }
    return sorted;
  };

  const checkDepth = (val: unknown, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false;
    if (val === null || typeof val !== 'object') return true;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (!checkDepth(item, depth + 1)) return false;
      }
      return true;
    }
    for (const v of Object.values(val as Record<string, unknown>)) {
      if (!checkDepth(v, depth + 1)) return false;
    }
    return true;
  };

  const hashSchema = async (schema: unknown): Promise<{ hash: string; normalized: Record<string, unknown> } | null> => {
    let normalized: Record<string, unknown> = { properties: {}, type: 'object' };
    if (schema && typeof schema === 'object' && !Array.isArray(schema) && Object.keys(schema as Record<string, unknown>).length > 0) {
      if (!checkDepth(schema, 0)) return null;
      let raw: string;
      try {
        raw = JSON.stringify(schema);
      } catch {
        return null;
      }
      if (!raw || encoder.encode(raw).byteLength > MAX_SCHEMA_BYTES) return null;
      try {
        normalized = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
    const canonical = (JSON.stringify(sortJson(normalized, 0)) ?? '{"properties":{},"type":"object"}')
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');
    const digest = await crypto.subtle.digest('SHA-256', encoder.encode(canonical));
    const hash = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    return { hash, normalized };
  };

  const isNumericTokenCounter = (key: string, val: unknown): boolean => {
    if (typeof val !== 'number' || !Number.isFinite(val)) return false;
    const norm = key.trim().toLowerCase().replace(/[-_\s]+/g, '');
    for (const frag of SENSITIVE) {
      if (frag !== 'token' && norm.includes(frag)) return false;
    }
    return norm === 'tokens' || norm.endsWith('tokens') || norm.endsWith('tokencount');
  };

  const scrubOutput = (val: unknown, depth: number): unknown => {
    if (depth > MAX_DEPTH) return '[depth_limit]';
    if (Array.isArray(val)) return val.map((item) => scrubOutput(item, depth + 1));
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        const norm = k.trim().toLowerCase().replace(/[-_\s]+/g, '');
        const sensitive = SENSITIVE.some((frag) => norm.includes(frag));
        out[k] = sensitive && !isNumericTokenCounter(k, v) ? '[redacted]' : scrubOutput(v, depth + 1);
      }
      return out;
    }
    return val;
  };

  const normalizeAnnots = (raw: unknown): WebMcpToolAnnotationsWire => {
    const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return {
      read_only_hint: o.readOnlyHint === true || o.readOnly === true,
      untrusted_content_hint: o.untrustedContentHint === true || o.untrustedContent === true,
      consequential_hint: o.consequentialHint === true || o.consequential === true,
      debugging: o.debugging === true,
    };
  };

  const mc = (document as Document & {
    modelContext?: {
      getTools?: () => unknown;
      executeTool?: (name: string, args: Record<string, unknown>) => unknown;
    };
  }).modelContext;

  const hasModelContext = Boolean(mc && typeof mc === 'object' && typeof mc.getTools === 'function');

  const collectTools = async (): Promise<WebMcpDiscoveredToolWire[]> => {
    if (!hasModelContext || !mc?.getTools) return [];
    const list = await Promise.resolve(mc.getTools());
    if (!Array.isArray(list)) return [];
    const seen = new Set<string>();
    const tools: WebMcpDiscoveredToolWire[] = [];
    for (const item of list) {
      if (tools.length >= MAX_TOOLS) break;
      if (!item || typeof item !== 'object') continue;
      const raw = item as Record<string, unknown>;
      if (typeof raw.name !== 'string') continue;
      const cleanedName = cleanText(raw.name, MAX_NAME_LEN);
      if (!cleanedName || cleanedName !== raw.name || seen.has(cleanedName)) continue;
      seen.add(cleanedName);

      const hashed = await hashSchema(raw.inputSchema);
      if (!hashed) continue;

      let outputSchema: Record<string, unknown> | undefined;
      if (raw.outputSchema && typeof raw.outputSchema === 'object' && !Array.isArray(raw.outputSchema)) {
        const outHashed = await hashSchema(raw.outputSchema);
        if (outHashed) outputSchema = outHashed.normalized;
      }

      tools.push({
        name: cleanedName,
        description: cleanText(raw.description, MAX_DESC_LEN),
        input_schema: hashed.normalized,
        ...(outputSchema ? { output_schema: outputSchema } : {}),
        schema_hash: hashed.hash,
        annotations: normalizeAnnots(raw.annotations),
      });
    }
    return tools;
  };

  if (request.op === 'webmcpDiscover') {
    try {
      if (!hasModelContext) {
        return {
          ok: true,
          op: 'webmcpDiscover',
          url: document.location.href,
          title: document.title ?? '',
          available: false,
          tools: [],
        };
      }
      const tools = await collectTools();
      if (!request.origins.includes(currentOrigin())) {
        return { ok: false, code: 'origin_not_granted', message: 'The page origin changed during discovery' };
      }
      return {
        ok: true,
        op: 'webmcpDiscover',
        url: document.location.href,
        title: document.title ?? '',
        available: true,
        tools,
      };
    } catch {
      return { ok: false, code: 'internal', message: 'WebMCP discovery failed on this page' };
    }
  }

  // webmcpInvoke
  if (!hasModelContext || typeof mc?.executeTool !== 'function') {
    return { ok: false, code: 'unsupported_capability', message: 'This browser does not expose document.modelContext.executeTool' };
  }

  try {
    // Re-verify live tool existence and canonical schema hash immediately before invoking.
    const liveTools = await collectTools();
    const match = liveTools.find((t) => t.name === request.tool);
    if (!match || match.schema_hash !== request.schemaHash) {
      return { ok: false, code: 'stale_ref', message: 'The WebMCP tool changed or unregistered before execution' };
    }
    if (!request.origins.includes(currentOrigin())) {
      return { ok: false, code: 'origin_not_granted', message: 'The page origin changed before execution' };
    }

    acted = true;
    const rawResult = await Promise.resolve(mc.executeTool(request.tool, request.arguments));

    let parsed: unknown = rawResult;
    if (typeof rawResult === 'string') {
      // Fail closed on >1 MiB raw string outputs instead of returning an un-scrubbed string prefix.
      if (encoder.encode(rawResult).byteLength > MAX_RAW_OUTPUT_BYTES) {
        return {
          ok: false,
          code: 'internal',
          effect: 'maybe',
          message: 'WebMCP tool output exceeded size limit',
        };
      }
      try {
        parsed = JSON.parse(rawResult);
      } catch {
        parsed = rawResult;
      }
    }

    let isError = false;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as Record<string, unknown>).isError === true) {
      isError = true;
    }

    const scrubbed = scrubOutput(parsed, 0);
    let bounded: unknown = scrubbed;
    try {
      const serialized = JSON.stringify(scrubbed) ?? 'null';
      if (encoder.encode(serialized).byteLength > MAX_OUTPUT_BYTES) {
        let budget = Math.max(0, MAX_OUTPUT_BYTES - 64);
        let env: { truncated: true; preview: string } = { truncated: true, preview: truncateUtf8(serialized, budget) };
        let envBytes = encoder.encode(JSON.stringify(env)).byteLength;
        while (envBytes > MAX_OUTPUT_BYTES && budget > 0) {
          const excess = envBytes - MAX_OUTPUT_BYTES;
          budget = Math.max(0, budget - Math.max(excess, Math.ceil(budget * 0.1)));
          env = { truncated: true, preview: truncateUtf8(serialized, budget) };
          envBytes = encoder.encode(JSON.stringify(env)).byteLength;
        }
        bounded = env;
      }
    } catch {
      bounded = truncateUtf8(String(scrubbed), MAX_OUTPUT_BYTES);
    }

    return {
      ok: true,
      op: 'webmcpInvoke',
      url: document.location.href,
      title: document.title ?? '',
      output: bounded,
      isError,
    };
  } catch {
    return {
      ok: false,
      code: 'internal',
      ...(acted ? { effect: 'maybe' as const } : {}),
      message: 'WebMCP tool execution failed',
    };
  }
}
