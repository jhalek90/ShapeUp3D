import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { Selection } from '../../../src/app/Selection';
import { Model } from '../../../src/core/Model';
import { BRIDGE_INFO_PATH as APP_INFO_PATH } from '../../../src/agent/bridgeInfo';
import { HANDLERS, type AccessMode } from '../../../src/agent/handlers';
import { decodeMessage, Dispatcher, encodeMessage, RateLimiter } from '../../../src/agent/protocol';
import { BRIDGE_INFO_PATH } from '../../../mcp/vite-plugin.mjs';
import { TOOLS } from '../src/catalog.mjs';
import { PairingGuard } from '../src/pairing.mjs';
import { PROTOCOL } from '../src/protocol.mjs';

// The MCP server and bridge end to end, without a browser: a real MCP client talks to
// the server in-process; the server's bridge listens on a loopback test port; a fake
// "app" connects like the page does (Origin header, token) and answers with the real
// handlers on a headless model.

// The SDK and ws are root devDependencies: in a checkout where `npm install` hasn't
// run since they were added, skip (and say so) instead of failing everything.
const hasDeps = await Promise.all([import('ws'), import('@modelcontextprotocol/sdk/client/index.js')]).then(
  () => true,
  () => false,
);
if (!hasDeps) console.warn('Skipping the MCP bridge tests: run "npm install" to get @modelcontextprotocol/sdk and ws.');
type BridgeModule = typeof import('../src/bridge.mjs');
type ServerModule = typeof import('../src/server.mjs');
let WS: typeof import('ws').WebSocket;
let bridgeMod: BridgeModule;
let serverMod: ServerModule;
const readTokenFile = (port: number) => bridgeMod.readTokenFile(port);
const tokenFilePath = (port: number) => bridgeMod.tokenFilePath(port);
const createBridge: BridgeModule['createBridge'] = (o) => bridgeMod.createBridge(o);
const safeFileName = (n: unknown) => serverMod.safeFileName(n);

// Picked by the OS in beforeAll. A fixed port breaks when two test runs overlap (several
// worktrees, or the user's own run): the second bridge finds it taken and quietly joins
// the first run's bridge as a relay.
let PORT = 0;
const ORIGIN = 'http://localhost:5199';
const CODE = 'K7M2Q9XA';
const outDir = mkdtempSync(join(tmpdir(), 'shapeup3d-mcp-test-'));

type Bridge = ReturnType<BridgeModule['createBridge']>;
let bridge: Bridge;
let client: Client;
const model = new Model();
let mode: AccessMode = 'edit';

interface AppConn {
  ws: WebSocket;
  welcomed: boolean;
  welcome?: Record<string, unknown>;
  bye?: { code?: string; reason?: string };
  closeCode?: number;
}

/**
 * Connects a fake page like src/agent/client.ts does. By default it uses the dev token;
 * pass `code` (hosted pairing) or `session` instead.
 */
function connectApp(opts: { origin?: string; token?: string; code?: string; session?: string; role?: string; protocol?: number; port?: number; host?: string } = {}): Promise<AppConn> {
  return new Promise((resolve) => {
    const port = opts.port ?? PORT;
    const headers = opts.host ? { headers: { host: opts.host } } : {};
    const origin = opts.origin === undefined ? { origin: ORIGIN } : opts.origin ? { origin: opts.origin } : {};
    const ws = new WS(`ws://127.0.0.1:${port}`, { ...origin, ...headers });
    const dispatcher = new Dispatcher({ model, selection: new Selection(model) }, () => mode, new RateLimiter(1e6, 1e6));
    const conn: AppConn = { ws, welcomed: false };
    const auth = opts.code !== undefined ? { code: opts.code } : opts.session !== undefined ? { session: opts.session } : { token: opts.token ?? readTokenFile(port)?.token };
    ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', role: opts.role ?? 'app', protocol: opts.protocol ?? PROTOCOL, ...auth })));
    ws.on('message', (data) => {
      const raw = JSON.parse(String(data));
      if (raw.t === 'welcome') {
        conn.welcomed = true;
        conn.welcome = raw;
        resolve(conn);
      } else if (raw.t === 'bye') conn.bye = raw;
      else {
        const msg = decodeMessage(String(data));
        if (msg?.t === 'call') void dispatcher.handle(msg).then((r) => ws.send(encodeMessage(r)));
      }
    });
    ws.on('close', (code) => {
      conn.closeCode = code;
      resolve(conn);
    });
    ws.on('error', () => resolve(conn));
  });
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool({ name, arguments: args })) as { content: { type: string; text?: string; data?: string }[]; isError?: boolean };
  const text = r.content.find((c) => c.type === 'text')?.text ?? '';
  let data: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { ...r, data };
}

/** A port that is free right now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

/** Starts a bridge as the hub of its own port (tries again if something else grabs the port first). */
async function startHub(pairing: PairingGuard): Promise<Bridge> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const b = bridgeMod.createBridge({ port: await freePort(), origins: [ORIGIN], pairing });
    await b.ready;
    if (b.role === 'hub') return b;
    await b.close();
  }
  throw new Error('Could not start a test bridge as hub on a free port');
}

beforeAll(async () => {
  if (!hasDeps) return;
  WS = (await import('ws')).WebSocket;
  bridgeMod = await import('../src/bridge.mjs');
  serverMod = await import('../src/server.mjs');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  bridge = await startHub(new PairingGuard({ code: CODE }));
  PORT = bridge.port;
  const server = serverMod.createMcpServer(bridge, { outDir });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
});

afterAll(async () => {
  if (!hasDeps) return;
  await client.close();
  await bridge.close();
  rmSync(outDir, { recursive: true, force: true });
});

describe.skipIf(!hasDeps)('catalog', () => {
  it('lists exactly the tools the app implements, with the same access', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...Object.keys(HANDLERS), ...serverMod.LOCAL_TOOLS.map((t) => t.name)].sort());
    for (const t of TOOLS) {
      expect(HANDLERS[t.name]!.access, t.name).toBe(t.access);
      expect(t.inputSchema).toMatchObject({ type: 'object' });
      expect(t.description.length, t.name).toBeGreaterThan(20);
    }
    expect(tools.find((t) => t.name === 'get_status')!.annotations?.readOnlyHint).toBe(true);
  });

  it('the page and the dev-server plugin agree on the token path', () => {
    expect(APP_INFO_PATH).toBe(BRIDGE_INFO_PATH);
  });

  it('sanitises export file names', () => {
    expect(safeFileName('../../etc/passwd')).toBe('etc_passwd');
    expect(safeFileName('Part 1.stl')).toBe('Part_1');
    expect(safeFileName(undefined)).toBe('model');
    expect(safeFileName('..')).toBe('model');
  });
});

describe.skipIf(!hasDeps)('bridge', () => {
  it('reports not connected before the app joins', async () => {
    expect(bridge.role).toBe('hub');
    const r = await call('get_status');
    expect(r.isError).toBeFalsy();
    expect(r.data).toMatchObject({ connected: false, pairing_code: 'K7M2-Q9XA' });
    expect(r.data.message).toMatch(/Connect to local agent/);
    const e = await call('get_model_summary');
    expect(e.isError).toBe(true);
    expect(e.data).toMatch(/not connected/);
  });

  it('writes a token file only the owner can use', () => {
    const info = JSON.parse(readFileSync(tokenFilePath(PORT), 'utf8'));
    expect(info.token).toMatch(/^[0-9a-f]{48}$/);
    expect(info.port).toBe(PORT);
    expect(info.code).toBe(CODE);
  });

  it('pairing_info tells the agent the code, port and allowed origins', async () => {
    const r = await call('pairing_info');
    expect(r.isError).toBeFalsy();
    expect(r.data).toMatchObject({ code: 'K7M2-Q9XA', port: PORT, role: 'hub', allowed_origins: [ORIGIN], connected: false });
  });

  it('refuses a wrong token, a foreign origin, and an app without a browser origin', async () => {
    expect((await connectApp({ token: 'nope' })).welcomed).toBe(false);
    expect((await connectApp({ origin: 'https://evil.example' })).welcomed).toBe(false);
    expect((await connectApp({ origin: '' })).welcomed).toBe(false); // role app but no Origin
    expect((await connectApp({ role: 'relay' })).welcomed).toBe(false); // relay from a browser
    expect(bridge.appConnected).toBe(false);
  });

  it('refuses disallowed origins with a reason, before any code is checked', async () => {
    const r = await connectApp({ origin: 'http://localhost:5201', code: CODE });
    expect(r.welcomed).toBe(false);
    expect(r.bye).toMatchObject({ code: 'origin' });
    expect(r.bye?.reason).toMatch(/--allow-origin http:\/\/localhost:5201/);
    expect(r.closeCode).toBe(4003);
    expect((await connectApp({ origin: 'null', code: CODE })).bye).toMatchObject({ code: 'origin' });
    // Same host, different port or scheme: a different origin.
    expect((await connectApp({ origin: 'http://localhost:5198', code: CODE })).welcomed).toBe(false);
    expect((await connectApp({ origin: 'https://localhost:5199', code: CODE })).welcomed).toBe(false);
    // Case doesn't matter, as in browsers.
    const upper = await connectApp({ origin: 'http://LOCALHOST:5199', code: CODE });
    expect(upper.welcomed).toBe(true);
    upper.ws.close();
  });

  it('refuses a non-loopback Host header (DNS rebinding)', async () => {
    const r = await connectApp({ host: `evil.example:${PORT}`, code: CODE });
    expect(r.welcomed).toBe(false);
  });

  it('refuses a page speaking another protocol, saying what to update', async () => {
    const r = await connectApp({ code: CODE, protocol: PROTOCOL + 1 });
    expect(r.welcomed).toBe(false);
    expect(r.bye).toMatchObject({ code: 'protocol' });
    expect(r.bye?.reason).toMatch(/npx shapeup3d-mcp@latest/);
    expect(r.closeCode).toBe(4004);
  });

  it('pairs a page with the code; one page at a time; a new pairing replaces the old', async () => {
    const wrong = await connectApp({ code: 'AAAA-AAAA' });
    expect(wrong.welcomed).toBe(false);
    expect(wrong.bye).toMatchObject({ code: 'bad_code' });
    expect(wrong.bye?.reason).toMatch(/4 tries left/);

    const first = await connectApp({ code: 'k7m2-q9xa' });
    expect(first.welcomed).toBe(true);
    const session = first.welcome!.session as string;
    expect(session).toMatch(/^[0-9a-f]{32}$/);
    expect(first.welcome).toMatchObject({ protocol: PROTOCOL, role: 'app' });
    expect((await call('get_status')).data.connected).toBe(true);
    expect((await call('pairing_info')).data).toMatchObject({ connected: true, page_origin: ORIGIN });

    // The same page reconnects with its session id (no code needed).
    first.ws.close();
    await vi.waitFor(() => expect(bridge.appConnected).toBe(false));
    const again = await connectApp({ session });
    expect(again.welcomed).toBe(true);
    expect(again.welcome!.session).toBe(session);

    // Another page pairs: the first is told and dropped, and its session stops working.
    const replaced = new Promise<string>((r) => again.ws.on('message', (d) => r(String(d))));
    const second = await connectApp({ code: CODE });
    expect(second.welcomed).toBe(true);
    expect(JSON.parse(await replaced)).toMatchObject({ t: 'bye', code: 'replaced' });
    expect(second.welcome!.session).not.toBe(session);
    const stale = await connectApp({ session });
    expect(stale.welcomed).toBe(false);
    expect(stale.bye).toMatchObject({ code: 'session' });
    expect(bridge.appConnected).toBe(true); // the stale attempt didn't drop the paired page
    expect((await call('get_model_summary')).isError).toBeFalsy();
    second.ws.close();
    await vi.waitFor(() => expect(bridge.appConnected).toBe(false));
  });

  it('locks pairing after 5 wrong codes', async () => {
    // The test moves the clock itself, so a slow machine can't outlast the lockout.
    let now = 0;
    const guard = new PairingGuard({ code: CODE, lockMs: 300, now: () => now });
    const b = await startHub(guard);
    const { port } = b;
    try {
      for (let i = 0; i < 4; i++) expect((await connectApp({ port, code: 'AAAA-AAAA' })).bye).toMatchObject({ code: 'bad_code' });
      const locked = await connectApp({ port, code: 'AAAA-AAAA' });
      expect(locked.bye).toMatchObject({ code: 'locked' });
      expect(locked.closeCode).toBe(4029);
      expect((await connectApp({ port, code: CODE })).bye).toMatchObject({ code: 'locked' }); // even the right code
      now += 301;
      const ok = await connectApp({ port, code: CODE });
      expect(ok.welcomed).toBe(true);
      ok.ws.close();
    } finally {
      await b.close();
    }
  });

  it('keeps the message limits', async () => {
    expect(bridgeMod.argsWithinLimit({ a: 'x'.repeat(1000) })).toBe(true);
    expect(bridgeMod.argsWithinLimit({ a: 'x'.repeat(bridgeMod.MAX_ARGS_BYTES) })).toBe(false);
    const big = await call('draw_line', { points: [[0, 0, 0]], pad: 'x'.repeat(bridgeMod.MAX_ARGS_BYTES) });
    expect(big.isError).toBe(true);
    expect(big.data).toMatch(/too large/);
    expect(bridgeMod.decode('[1,2]')).toBeNull();
    expect(bridgeMod.decode('{"t":1}')).toBeNull();
    expect(bridgeMod.decode('not json')).toBeNull();
    expect(bridgeMod.decode('{"t":"hello"}')).toEqual({ t: 'hello' });
    expect(bridgeMod.MAX_MESSAGE_BYTES).toBe(24 * 1024 * 1024);
  });

  it('drives the model end to end: draw, push/pull, select, boolean, undo', async () => {
    const app = await connectApp();
    expect(app.welcomed).toBe(true);
    expect(bridge.appConnected).toBe(true);

    const st = await call('get_status');
    expect(st.data).toMatchObject({ connected: true, access: 'read + edit' });
    expect((await call('get_model_summary')).data.total.faces).toBe(0);

    const rect = await call('draw_rectangle', { corner: [0, 0, 0], width: 20, height: 20 });
    expect(rect.data).toMatchObject({ undo_name: 'Agent: draw_rectangle', valid: true });
    const up = rect.data.new_faces[0].normal[2] > 0 ? 1 : -1;
    const pp = await call('push_pull', { face: rect.data.created.faces[0], distance: 10 * up });
    expect(pp.data.context).toMatchObject({ watertight: true });
    await call('select', { mode: 'all' });
    const box = (await call('make_group', { name: 'Box' })).data.group_id;
    const sel = await call('get_selection');
    expect(sel.data.groups[0]).toMatchObject({ id: box, name: 'Box', watertight: true });

    const c = await call('draw_circle', { center: [10, 10, -1], radius: 4 });
    const dir = c.data.new_faces[0].normal[2] > 0 ? 1 : -1;
    await call('push_pull', { face: c.data.created.faces[0], distance: 12 * dir });
    await call('select', { mode: 'all' });
    await call('select', { mode: 'remove', groups: [box] });
    const cyl = (await call('make_group', {})).data.group_id;
    const sub = await call('boolean', { op: 'subtract', groups: [box, cyl] });
    expect(sub.isError).toBeFalsy();
    expect(sub.data.new_groups[0]).toMatchObject({ watertight: true });
    expect(sub.data.volume).toBeLessThan(4000);
    expect(sub.data.volume).toBeGreaterThan(3400);

    const saved = await call('export_stl', { save: true, file_name: 'agent test' });
    expect(saved.data.saved).toBe(join(outDir, 'agent_test.stl'));
    expect(readFileSync(saved.data.saved).length).toBe(84 + 50 * saved.data.triangles);
    expect(saved.data.stl_base64).toBeUndefined();

    const undo = await call('undo');
    expect(undo.data.undone).toBe('Agent: boolean');
    expect((await call('get_model_summary')).data.groups).toHaveLength(2);

    mode = 'read';
    const refused = await call('draw_line', { points: [[0, 0, 0], [1, 0, 0]] });
    expect(refused.isError).toBe(true);
    expect(refused.data).toMatch(/Read only/);
    mode = 'edit';

    // A second MCP process finds the port taken and relays through the first.
    const second = createBridge({ port: PORT, origins: [ORIGIN] });
    await second.ready;
    expect(second.role).toBe('relay');
    expect(second.pairingInfo().code).toBe('K7M2-Q9XA'); // the hub's code, from the token file
    const viaRelay = await second.call('get_status', {});
    expect(viaRelay.ok).toBe(true);
    expect((viaRelay.data as { connected: boolean }).connected).toBe(true);
    await second.close();

    app.ws.close();
    await vi.waitFor(() => expect(bridge.appConnected).toBe(false));
    expect((await call('get_status')).data.connected).toBe(false);
  });

  it('a newer app window replaces the older one', async () => {
    const first = await connectApp();
    const bye = new Promise<string>((r) => first.ws.on('message', (d) => r(String(d))));
    const second = await connectApp();
    expect(second.welcomed).toBe(true);
    expect(JSON.parse(await bye)).toMatchObject({ t: 'bye' });
    expect((await call('get_status')).data.connected).toBe(true);
    second.ws.close();
  });
});
