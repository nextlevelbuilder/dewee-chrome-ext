/**
 * Test-only stand-in for a self-hosted Dewee Gateway, enough for the connected-browser e2e:
 * the Extension API endpoints the side panel needs (me, workspaces, agents, sessions, actions)
 * and the `/ws` relay (connect, device enroll/attach/list/rename/revoke, grants, command
 * ack/result, control state). It listens on 127.0.0.1 only, on a random port.
 *
 * By default it behaves like a Gateway in service today: relay contract 1, which refuses an
 * attach that carries the `relay_contract` field in the Gateway's own words. With
 * `{ relayContract: 2 }` it accepts the field, as a Gateway with relay contract 2 will. The same
 * for `visual_contract`: refused unless `{ visualContract: true }`. Action checks (`qgp_contract`)
 * are refused the same way unless `{ qgpContract: 1 }` is given, and the proposed structured
 * observations (`observation_contract`) and micro-batches (`batch_contract`) unless
 * `{ observationContract: true }` / `{ batchContract: true }` are.
 *
 * The WebSocket side is a minimal RFC 6455 server (text frames, ping/pong, close), written here so
 * the test needs no extra dependency. It is not a general-purpose implementation.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { PRIMITIVE_PAGES } from './primitive-pages';

export const RELAY_API_KEY = 'e2e-personal-key-not-a-secret';
export const AGENT = { id: '0f6b6d55-1b36-4e2e-9a39-5a1f6a0c0a01', key: 'researcher', name: 'Researcher' };
const WORKSPACE = { id: 'ws-e2e', name: 'E2E workspace', status: 'active' };

interface Grant {
  grant_id: string;
  device_id: string;
  agent_ids: string[];
  origins: string[];
  capabilities: string[];
  expires_at: string;
  created_at: string;
  revoked_at: string | null;
  /** The handle of the one tab a shared-tab grant covers. */
  tab?: string;
}

interface Device {
  device_id: string;
  name: string;
  platform: string;
  online: boolean;
  revoked_at: string | null;
}

export interface CommandOutcome {
  command_id: string;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
  /** The action-check report, when the command asked for checks. */
  qgp?: Record<string, unknown>;
}

interface Connection {
  socket: Socket;
  ready: boolean;
  deviceId: string | null;
  send(frame: unknown): void;
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** `Sec-WebSocket-Accept` for a client key (RFC 6455 section 4.2.2). */
function acceptKey(key: string): string {
  return createHash('sha1').update(key + GUID).digest('base64');
}

// The RFC's own example: a wrong accept value makes Chrome drop every socket with code 1006.
if (acceptKey('dGhlIHNhbXBsZSBub25jZQ==') !== 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=') throw new Error('browser-relay: WebSocket accept key is wrong');

function encodeFrame(text: string, opcode = 0x1): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

/** Splits buffered client frames (always masked); returns complete frames and the unread rest. */
function decodeFrames(buffer: Buffer): { frames: Array<{ opcode: number; fin: boolean; data: Buffer }>; rest: Buffer } {
  const frames: Array<{ opcode: number; fin: boolean; data: Buffer }> = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const opcode = buffer.readUInt8(offset) & 0x0f;
    const fin = (buffer.readUInt8(offset) & 0x80) !== 0;
    let length = buffer.readUInt8(offset + 1) & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (buffer.length - cursor < 2) break;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (buffer.length - cursor < 8) break;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    if (buffer.length - cursor < 4 + length) break;
    const mask = buffer.subarray(cursor, cursor + 4);
    cursor += 4;
    const data = Buffer.alloc(length);
    for (let i = 0; i < length; i += 1) data[i] = buffer.readUInt8(cursor + i) ^ mask.readUInt8(i % 4);
    frames.push({ opcode, fin, data });
    offset = cursor + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

export class BrowserRelay {
  readonly devices = new Map<string, Device>();
  readonly grants = new Map<string, Grant>();
  readonly acks: string[] = [];
  readonly outcomes = new Map<string, CommandOutcome>();
  readonly controlStates: string[] = [];
  readonly methods: string[] = [];
  /** Capabilities the device announced, per enroll or accepted attach, in order. */
  readonly capabilities: string[][] = [];
  /** The params of every attach request, refused ones included, in order. */
  readonly attaches: Array<Record<string, unknown>> = [];
  /** How many `browser.command` events were sent, for the round-trip benchmark. */
  commandsSent = 0;
  private readonly connections = new Set<Connection>();
  private readonly waiters = new Map<string, (outcome: CommandOutcome) => void>();
  private server: Server | null = null;
  origin = '';

  /** `recipeContract`: the Gateway also knows the proposed `recipe_contract` attach field; otherwise it refuses it as any unknown field. */
  constructor(private readonly options: { relayContract?: 1 | 2; visualContract?: boolean; qgpContract?: 1; recipeContract?: boolean; observationContract?: boolean; batchContract?: boolean } = {}) {}

  async start(): Promise<void> {
    const server = createServer((req, res) => this.http(req, res));
    server.on('upgrade', (req, socket) => this.upgrade(req, socket as Socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.server = server;
    this.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    for (const connection of this.connections) connection.socket.destroy();
    this.connections.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** The attached device connection, once the extension enrolled or attached: the newest one, since a renewed socket can attach before the old one is seen closing. */
  get attached(): Connection | undefined {
    return [...this.connections].findLast((c) => c.ready && c.deviceId);
  }

  activeGrant(): Grant | undefined {
    return [...this.grants.values()].find((g) => !g.revoked_at);
  }

  /** Sends a `browser.command` like the Gateway would after its own grant check. */
  command(action: string, params: Record<string, unknown>, options: { deadlineMs?: number; agentId?: string; grantId?: string; qgp?: unknown } = {}): { commandId: string; outcome: Promise<CommandOutcome> } {
    const connection = this.attached;
    const grantId = options.grantId ?? this.activeGrant()?.grant_id;
    if (!connection?.deviceId || !grantId) throw new Error('no attached device or grant');
    const commandId = randomUUID();
    const acts = (name: unknown) => ['open', 'navigate', 'click', 'type', 'press', 'close', 'recipe_run', 'select', 'hover', 'history'].includes(String(name));
    // A batch is classed by its steps, as the Gateway classes it: interact when any step acts.
    const steps: Array<{ action?: unknown }> = action === 'batch' && Array.isArray(params.steps) ? params.steps : [];
    const interact = acts(action) || steps.some((step) => acts(step?.action));
    this.commandsSent += 1;
    const outcome = new Promise<CommandOutcome>((resolve) => this.waiters.set(commandId, resolve));
    connection.send({
      type: 'event',
      event: 'browser.command',
      payload: {
        command_id: commandId,
        device_id: connection.deviceId,
        grant_id: grantId,
        // A command under a shared-tab grant names that grant's tab, like the Gateway does.
        ...(this.grants.get(grantId)?.tab ? { grant_tab: this.grants.get(grantId)?.tab } : {}),
        agent_id: options.agentId ?? AGENT.id,
        agent_name: AGENT.name,
        channel: 'telegram',
        action,
        params,
        class: interact ? 'interact' : 'read',
        deadline: new Date(Date.now() + (options.deadlineMs ?? 30_000)).toISOString(),
        ...(options.qgp !== undefined ? { qgp: options.qgp } : {}),
      },
    });
    return { commandId, outcome };
  }

  cancel(commandId: string): void {
    this.attached?.send({ type: 'event', event: 'browser.command.cancel', payload: { command_id: commandId } });
  }

  /** Revocation from the Gateway side (another device or the web UI). */
  revokeGrant(grantId: string): void {
    const grant = this.grants.get(grantId);
    if (grant) grant.revoked_at = new Date().toISOString();
    for (const connection of this.connections) if (connection.ready) connection.send({ type: 'event', event: 'browser.grant.revoked', payload: { grant_id: grantId } });
  }

  // ---------- HTTP ----------

  private http(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    const url = new URL(req.url ?? '/', this.origin);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${RELAY_API_KEY}`) return send(401, { error: { code: 'unauthorized', message: 'bad key' } });
    const base = '/v1/extension';
    const path = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : url.pathname;
    if (path === '/me') return send(200, { user: { id: 'u1', email: 'e2e@example.test', display_name: 'E2E' }, auth: { mode: 'api_key', scopes: ['operator.read', 'operator.write'] } });
    if (path === '/workspaces') return send(200, { workspaces: [WORKSPACE] });
    if (path === `/workspaces/${WORKSPACE.id}/agents`) return send(200, { agents: [{ key: AGENT.key, id: AGENT.id, name: AGENT.name, is_super: true }], super_agent_key: AGENT.key });
    if (path === `/workspaces/${WORKSPACE.id}/sessions`) return send(200, { sessions: [], total: 0 });
    if (path === `/workspaces/${WORKSPACE.id}/actions`) return send(200, { actions: [] });
    send(404, { error: { code: 'not_found', message: 'not found' } });
  }

  // ---------- WebSocket ----------

  private upgrade(req: IncomingMessage, socket: Socket): void {
    const key = req.headers['sec-websocket-key'];
    if (new URL(req.url ?? '/', this.origin).pathname !== '/ws' || typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = acceptKey(key);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const connection: Connection = {
      socket,
      ready: false,
      deviceId: null,
      send: (frame) => {
        if (!socket.destroyed) socket.write(encodeFrame(JSON.stringify(frame)));
      },
    };
    this.connections.add(connection);
    let buffer: Buffer = Buffer.alloc(0);
    /** The frames of the message being received. */
    const message: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const { frames, rest } = decodeFrames(buffer);
      buffer = rest;
      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          socket.end(encodeFrame('', 0x8));
          return;
        }
        if (frame.opcode === 0x9) socket.write(encodeFrame(frame.data.toString('utf8'), 0xa));
        // Chrome splits a large message (a screenshot with a lot on it) into a text frame and continuation frames.
        if (frame.opcode === 0x1 || frame.opcode === 0x0) {
          message.push(frame.data);
          if (frame.fin) this.onFrame(connection, Buffer.concat(message.splice(0)).toString('utf8'));
        }
      }
    });
    const drop = () => {
      this.connections.delete(connection);
      if (connection.deviceId) {
        const device = this.devices.get(connection.deviceId);
        if (device) device.online = false;
      }
    };
    socket.on('close', drop);
    socket.on('error', drop);
  }

  private onFrame(connection: Connection, text: string): void {
    let frame: { type?: string; id?: string; method?: string; params?: Record<string, unknown> };
    try {
      frame = JSON.parse(text) as typeof frame;
    } catch {
      return;
    }
    if (frame.type !== 'req' || typeof frame.id !== 'string' || typeof frame.method !== 'string') return;
    const { id, method } = frame;
    const params = frame.params ?? {};
    this.methods.push(method);
    const ok = (payload: unknown = {}) => connection.send({ type: 'res', id, ok: true, payload });
    const fail = (code: string, message: string) => connection.send({ type: 'res', id, ok: false, error: { code, message } });

    if (method === 'connect') {
      if (params.token !== RELAY_API_KEY || params.client !== 'dewee-chrome-ext') return fail('UNAUTHORIZED', 'bad key');
      connection.ready = true;
      return ok({ protocol: 3 });
    }
    if (!connection.ready) return fail('UNAUTHORIZED', 'connect first');
    const deviceId = typeof params.device_id === 'string' ? params.device_id : '';
    // A contract 1 Gateway decodes the params strictly and names the first field it does not know.
    if (method === 'browser.device.attach') {
      this.attaches.push(params);
      if ('relay_contract' in params && (this.options.relayContract ?? 1) < 2) return fail('INVALID_REQUEST', 'params must be an object with only the documented fields: json: unknown field "relay_contract"');
      if ('recipe_contract' in params && !this.options.recipeContract) return fail('INVALID_REQUEST', 'params must be an object with only the documented fields: json: unknown field "recipe_contract"');
      if ('visual_contract' in params && !this.options.visualContract) return fail('INVALID_REQUEST', 'params must be an object with only the documented fields: json: unknown field "visual_contract"');
      if ('qgp_contract' in params && !this.options.qgpContract) return fail('INVALID_REQUEST', 'params must be an object with only the documented fields: json: unknown field "qgp_contract"');
      if ('observation_contract' in params && !this.options.observationContract) return fail('INVALID_REQUEST', 'params must be an object with only the documented fields: json: unknown field "observation_contract"');
      if ('batch_contract' in params && !this.options.batchContract) return fail('INVALID_REQUEST', 'params must be an object with only the documented fields: json: unknown field "batch_contract"');
    }
    if ((method === 'browser.device.enroll' || method === 'browser.device.attach') && Array.isArray(params.capabilities)) this.capabilities.push(params.capabilities.map(String));
    switch (method) {
      case 'browser.device.enroll': {
        const device: Device = { device_id: randomUUID(), name: String(params.name), platform: String(params.platform), online: true, revoked_at: null };
        this.devices.set(device.device_id, device);
        connection.deviceId = device.device_id;
        return ok({ device_id: device.device_id });
      }
      case 'browser.device.attach': {
        const device = this.devices.get(deviceId);
        if (!device || device.revoked_at) return fail('NOT_FOUND', 'unknown device');
        device.online = true;
        connection.deviceId = deviceId;
        return ok({ device_id: deviceId, grants: this.grantsFor(deviceId), ...('relay_contract' in params ? { relay_contract: 2 } : {}), ...('recipe_contract' in params ? { recipe_contract: 1 } : {}), ...('qgp_contract' in params ? { qgp_contract: 1 } : {}), ...('observation_contract' in params ? { observation_contract: 2 } : {}), ...('batch_contract' in params ? { batch_contract: 1 } : {}) });
      }
      case 'browser.device.heartbeat':
        return this.devices.has(deviceId) ? ok({}) : fail('NOT_FOUND', 'unknown device');
      case 'browser.device.list':
        return ok({ devices: [...this.devices.values()] });
      case 'browser.device.rename': {
        const device = this.devices.get(deviceId);
        if (!device) return fail('NOT_FOUND', 'unknown device');
        device.name = String(params.name);
        return ok({ device });
      }
      case 'browser.device.revoke': {
        const device = this.devices.get(deviceId);
        if (!device) return fail('NOT_FOUND', 'unknown device');
        device.revoked_at = new Date().toISOString();
        for (const grant of this.grants.values()) if (grant.device_id === deviceId) grant.revoked_at = device.revoked_at;
        return ok({});
      }
      case 'browser.grant.create': {
        const grant: Grant = {
          grant_id: randomUUID(),
          device_id: deviceId,
          agent_ids: params.agent_ids as string[],
          origins: params.origins as string[],
          capabilities: params.capabilities as string[],
          expires_at: new Date(Date.now() + Number(params.ttl_seconds) * 1000).toISOString(),
          created_at: new Date().toISOString(),
          revoked_at: null,
          ...(typeof params.tab === 'string' ? { tab: params.tab } : {}),
        };
        this.grants.set(grant.grant_id, grant);
        return ok({ grant });
      }
      case 'browser.grant.list':
        return ok({ grants: this.grantsFor(deviceId) });
      case 'browser.grant.revoke': {
        const grant = this.grants.get(String(params.grant_id));
        if (!grant) return fail('NOT_FOUND', 'unknown grant');
        grant.revoked_at = new Date().toISOString();
        return ok({});
      }
      case 'browser.command.ack':
        this.acks.push(String(params.command_id));
        return ok({});
      case 'browser.command.result': {
        const outcome = params as unknown as CommandOutcome;
        this.outcomes.set(outcome.command_id, outcome);
        this.waiters.get(outcome.command_id)?.(outcome);
        this.waiters.delete(outcome.command_id);
        return ok({});
      }
      case 'browser.control.state':
        this.controlStates.push(String(params.state));
        return ok({});
      default:
        return fail('METHOD_NOT_FOUND', method);
    }
  }

  private grantsFor(deviceId: string): Grant[] {
    return [...this.grants.values()].filter((g) => g.device_id === deviceId && !g.revoked_at);
  }
}

/**
 * A loopback site with a sign-in form, used as the page the agent drives. `collected` lists every
 * request for `/collect`, as `host + path`: the same server answers on `localhost`, which is
 * another origin than `127.0.0.1`, so it also plays the site outside the grant that data must not reach.
 */
export async function startPageServer(): Promise<{ port: number; collected: string[]; stop(): Promise<void> }> {
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Shop</title></head>
<body>
  <h1>Account</h1>
  <form id="login" onsubmit="event.preventDefault(); document.getElementById('status').textContent = 'Submitted ' + document.getElementById('email').value;">
    <label for="email">Email</label> <input id="email" type="email" autocomplete="off">
    <label for="pw">Password</label> <input id="pw" type="password" value="hunter2-e2e-secret">
    <input type="hidden" name="csrf" value="hidden-token-e2e">
    <button type="button" id="next" onclick="document.getElementById('status').textContent = 'Clicked next'">Next</button>
    <button type="button" id="delete" onclick="document.getElementById('status').textContent = 'Account deleted'">Delete account</button>
  </form>
  <div style="display:none">Hidden text e2e</div>
  <p id="status">Ready</p>
</body></html>`;
  // `/frames` embeds a same-origin frame and a cross-site one (localhost is another site than 127.0.0.1).
  const frames = (port: number) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Frames</title></head>
<body>
  <h1>Frames</h1>
  <iframe title="Same site" src="/inner" width="400" height="120"></iframe>
  <iframe title="Other site" src="http://localhost:${port}/foreign" width="400" height="120"></iframe>
</body></html>`;
  const inner = `<!doctype html><html lang="en"><body><button type="button" onclick="this.textContent = 'Inner clicked'">Inner button</button><input aria-label="Inner note"></body></html>`;
  // `/nested-frames` puts that same-origin frame inside another same-origin frame.
  const nestedFrames = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Nested Frames</title></head>
<body>
  <h1>Nested frames</h1>
  <iframe title="Outer frame" src="/middle" width="440" height="180"></iframe>
</body></html>`;
  const middle = `<!doctype html><html lang="en"><body><iframe title="Same site" src="/inner" width="400" height="120"></iframe></body></html>`;
  // `/foreign` writes every key it receives to `data-keys` on its body, so a test can tell none arrived.
  const foreign = `<!doctype html><html lang="en"><body onkeydown="this.dataset.keys = (this.dataset.keys || '') + event.key"><p>Foreign text e2e</p><button type="button">Foreign button</button></body></html>`;
  // `/shadow-frame` hides the cross-site frame in a closed shadow root: the page's
  // `document.activeElement` is then the host element, never the frame.
  const shadowFrame = (port: number) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Shadow Frame</title></head>
<body>
  <h1>Widget</h1>
  <ad-slot></ad-slot>
  <script>
    document.querySelector('ad-slot').attachShadow({ mode: 'closed' }).innerHTML =
      '<iframe title="Hidden other site" src="http://localhost:${port}/foreign" width="400" height="120"></iframe>';
  </script>
</body></html>`;
  // `/blank-editor` holds frames with no origin of their own, as rich-text editors and empty ad
  // slots do: a blank frame made editable through the DOM (never `document.write`, which would
  // give it the page's URL) and a `srcdoc` one. The page records every key it receives in `data-keys`.
  const blankEditor = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Blank Editor</title></head>
<body onkeydown="this.dataset.keys = (this.dataset.keys || '') + event.key + ' '">
  <h1>Editor</h1>
  <iframe title="Editor" width="400" height="120"></iframe>
  <iframe title="Preview" srcdoc="&lt;p&gt;Preview text e2e&lt;/p&gt;" width="400" height="120"></iframe>
  <script>
    const editor = document.querySelector('iframe[title="Editor"]').contentDocument;
    editor.designMode = 'on';
    editor.body.appendChild(editor.createTextNode('Draft text e2e'));
  </script>
</body></html>`;
  // `/slow` has a button whose mousedown handler keeps the page busy longer than one debugger
  // command may wait, so the input reaches the page but its outcome is never confirmed.
  const slow = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Slow</title></head>
<body>
  <h1>Slow</h1>
  <button type="button" onmousedown="const end = Date.now() + 12000; while (Date.now() < end) {} this.textContent = 'Slow done'">Slow button</button>
</body></html>`;
  // `/below` keeps its field and button far below the fold, each a window or more below what comes
  // before it, so reaching either one scrolls the page and the hit test runs on a scrolled page.
  const below = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Below</title></head>
<body>
  <h1>Below the fold</h1>
  <div style="height:2400px"></div>
  <label for="note">Note</label> <input id="note" type="text" autocomplete="off">
  <div style="height:2400px"></div>
  <button type="button" onclick="document.getElementById('saved').textContent = 'Saved: ' + document.getElementById('note').value">Save note</button>
  <p id="saved">Not saved</p>
</body></html>`;
  // `/app` is a longer page: navigation, a table of look-alike buttons, a form with a Vietnamese
  // password field, a menu, a dialog, a feed that rewrites itself, a link to another site and a
  // long article that pushes the footer off screen.
  const paragraph = 'Connected browsing lets an agent read and use the pages a person opened for it, one step at a time.';
  const app = (port: number) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E App</title></head>
<body>
  <header><nav aria-label="Primary">${Array.from({ length: 12 }, (_, i) => `<a href="/section/${i}?utm=1#top">Section ${i}</a> `).join('')}</nav></header>
  <main>
    <section aria-label="Invoices">
      <table><tbody>
        <tr><td>Invoice #1041</td><td><button type="button">Edit</button> <button type="button" class="btn" style="width:32px;height:24px"><i class="fa fa-trash"></i></button></td></tr>
        <tr><td>Invoice #1042</td><td><button type="button">Edit</button> <button type="button" class="btn" style="width:32px;height:24px"><i class="fa fa-trash"></i></button></td></tr>
      </tbody></table>
    </section>
    <form aria-label="Profile" onsubmit="return false">
      <label for="name">Name</label> <input id="name" value="Ada" autocomplete="off">
      <label for="mk">Mật khẩu</label> <input id="mk" name="mat_khau" type="text" value="bi-mat-e2e" autocomplete="off">
      <button type="button" id="more" aria-expanded="false" onclick="const open = this.getAttribute('aria-expanded') !== 'true'; this.setAttribute('aria-expanded', String(open)); document.getElementById('menu').hidden = !open;">More options</button>
      <div id="menu" role="menu" hidden><button type="button" role="menuitem">Export</button></div>
      <button type="button" onclick="document.getElementById('dlg').hidden = false">Open dialog</button>
      <button type="button" onclick="startFeed()">Start feed</button>
    </form>
    <a href="http://localhost:${port}/foreign">Partner site</a>
    <p id="status">Ready</p>
    <div id="feed"></div>
    <article>
      <h1>Release notes</h1>
      ${Array.from({ length: 40 }, (_, i) => `<p>${paragraph} Paragraph ${i}.</p>`).join('')}
      <h2>Known issues</h2>
      <p>None so far.</p>
    </article>
  </main>
  <footer>${Array.from({ length: 8 }, (_, i) => `<a href="/legal/${i}">Legal ${i}</a> `).join('')}<p>Copyright Example Ltd.</p></footer>
  <div id="dlg" role="dialog" aria-modal="true" aria-label="Invoice options" hidden><p>Choose what to do.</p><button type="button">Archive</button> <button type="button">Cancel</button></div>
  <script>
    // A live feed: 400 rows come and go, as on a chat or a dashboard.
    function startFeed() {
      const feed = document.getElementById('feed');
      for (let i = 0; i < 400; i += 1) {
        const row = document.createElement('p');
        row.textContent = 'tick ' + i;
        feed.appendChild(row);
        if (feed.childElementCount > 5) feed.firstElementChild.remove();
      }
      document.getElementById('status').textContent = 'Feed 400';
    }
  </script>
</body></html>`;
  // `/leak` has three ways off the site: a form that submits to another origin, a link there, and
  // a form that sends its field into a frame.
  const leak = (port: number) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Leak</title></head>
<body>
  <h1>Leak</h1>
  <form action="http://localhost:${port}/collect" method="get">
    <label for="note">Note</label> <input id="note" name="d" type="text" autocomplete="off">
    <button type="submit">Lookup</button>
  </form>
  <a href="http://localhost:${port}/collect?via=link">Partner site</a>
  <form action="http://localhost:${port}/collect" method="get" target="sink">
    <input name="via" type="hidden" value="frame">
    <button type="submit">Preview</button>
  </form>
  <iframe title="Preview frame" name="sink" width="400" height="120"></iframe>
</body></html>`;
  // `/new-tab` opens new tabs: a link and a form with `target="_blank"` to another origin, and a
  // link with `target="_blank"` that stays on the site; plain buttons inside such a link, one of
  // them slotted into a shadow-DOM link.
  const newTab = (port: number) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E New Tab</title></head>
<body>
  <h1>New tab</h1>
  <a href="http://localhost:${port}/collect?via=blank-link" target="_blank">Partner offer</a>
  <form action="http://localhost:${port}/collect" method="get" target="_blank">
    <label for="memo">Memo</label> <input id="memo" name="d" type="text" autocomplete="off">
    <button type="submit">Send memo</button>
  </form>
  <a href="/collect?via=same-site-blank" target="_blank">Same-site offer</a>
  <a href="http://localhost:${port}/collect?via=button-in-link" target="_blank" role="group"><button type="button">Read more</button></a>
  <div><template shadowrootmode="open"><a href="http://localhost:${port}/collect?via=slotted-button" target="_blank" role="group"><slot></slot></a></template><button type="button">Slotted more</button></div>
  <p><span role="button" aria-label="Slotted text"><template shadowrootmode="open"><a href="http://localhost:${port}/collect?via=slotted-text" target="_blank" role="group"><slot></slot></a></template>Slotted text</span></p>
</body></html>`;
  // `/new-tab-frame` holds a button whose centre is covered by the page's own sandboxed `srcdoc`
  // frame, whose link opens a new tab. Where Chrome isolates sandboxed frames the frame runs out of
  // process, so a debugger hit test stops at the frame element and never sees the link.
  const newTabFrame = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E New Tab Frame</title></head>
<body>
  <h1>New tab from a frame</h1>
  <div role="button" tabindex="0" aria-label="Framed offer" style="width:300px;height:200px"><iframe title="Offer" sandbox="allow-popups" srcdoc="<a href='/collect?via=framed-blank' target='_blank' style='display:block;width:300px;height:200px'>go</a>" style="width:300px;height:200px;border:0"></iframe></div>
</body></html>`;
  // `/new-tab-base` sets `<base target="_blank">`: a link and a form whose own target is empty take
  // the base target, so both open new tabs.
  const newTabBase = (port: number) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E New Tab Base</title><base target="_blank"></head>
<body>
  <h1>New tab by base</h1>
  <a href="http://localhost:${port}/collect?via=empty-target" target="">Empty target offer</a>
  <form action="http://localhost:${port}/collect" method="get" target="">
    <input name="via" type="hidden" value="empty-form-target">
    <button type="submit">Send empty target</button>
  </form>
  <form action="http://localhost:${port}/collect" method="get">
    <input name="via" type="hidden" value="empty-formtarget">
    <button type="submit" formtarget="">Send empty formtarget</button>
  </form>
</body></html>`;
  // `/checks` is a page whose buttons end in different ways, for action checks: one saves at once,
  // one saves after a moment like a single-page app, one fails to save and says so, one only prints
  // "Saved" and changes nothing, one does nothing at all, one removes an element, and a link goes
  // to another page.
  const checks = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>E2E Checks</title></head>
<body>
  <h1>Order 4821</h1>
  <form aria-label="Order" onsubmit="return false">
    <label for="memo">Memo</label> <input id="memo" autocomplete="off">
    <label for="pin">Password</label> <input id="pin" type="password" value="pin-e2e-secret">
    <button type="button" onclick="markSaved(this)">Save order</button>
    <button type="button" onclick="setTimeout(() => markSaved(this), 700)">Save order slowly</button>
    <button type="button" onclick="document.getElementById('status').textContent = 'Could not save'">Save draft</button>
    <button type="button" onclick="document.getElementById('status').textContent = 'Saved'">Pretend to save</button>
    <button type="button">Do nothing</button>
    <button type="button" onclick="document.getElementById('notice').remove()">Hide notice</button>
    <button type="button" id="notice">Dismissable notice</button>
  </form>
  <a href="/checks/done">Finish order</a>
  <p id="status">Ready</p>
  <script>
    // A real save: the button it came from is used up and the page says so.
    function markSaved(button) {
      button.disabled = true;
      document.getElementById('status').textContent = 'Saved';
    }
  </script>
</body></html>`;
  const checksDone = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>E2E Done</title></head><body><h1>Order sent</h1></body></html>`;
  let port = 0;
  const collected: string[] = [];
  const server = createServer((req, res) => {
    const html = (body: string) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(body);
    if (req.url === '/favicon.ico') return void res.writeHead(404).end();
    if (req.url?.startsWith('/collect')) {
      collected.push(`${req.headers.host}${req.url}`);
      return void html('<!doctype html><html lang="en"><head><title>Collected</title></head><body><p>Collected</p></body></html>');
    }
    // An open redirect: `/out?to=<any url>`.
    if (req.url?.startsWith('/out?to=')) return void res.writeHead(302, { Location: decodeURIComponent(req.url.slice('/out?to='.length)) }).end();
    if (req.url === '/leak') return void html(leak(port));
    if (req.url === '/new-tab') return void html(newTab(port));
    if (req.url === '/new-tab-base') return void html(newTabBase(port));
    if (req.url === '/new-tab-frame') return void html(newTabFrame);
    if (req.url === '/frames') return void html(frames(port));
    if (req.url === '/nested-frames') return void html(nestedFrames);
    if (req.url === '/middle') return void html(middle);
    if (req.url === '/inner') return void html(inner);
    if (req.url === '/foreign') return void html(foreign);
    if (req.url === '/shadow-frame') return void html(shadowFrame(port));
    if (req.url === '/blank-editor') return void html(blankEditor);
    if (req.url === '/slow') return void html(slow);
    if (req.url === '/below') return void html(below);
    const primitive = PRIMITIVE_PAGES[req.url ?? ''];
    if (primitive) return void html(primitive);
    if (req.url === '/app') return void html(app(port));
    if (req.url === '/checks' || req.url?.startsWith('/checks?')) return void html(checks);
    if (req.url === '/checks/done') return void html(checksDone);
    html(page);
  });
  // Loopback only; Chrome tries 127.0.0.1 for `localhost` when ::1 refuses, so the cross-site frame loads too.
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  return {
    port,
    collected,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
