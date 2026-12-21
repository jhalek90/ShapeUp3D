import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { Selection } from '../src/app/Selection';
import { Model } from '../src/core/Model';
import { BRIDGE_INFO_PATH as APP_INFO_PATH } from '../src/agent/bridgeInfo';
import { HANDLERS, type AccessMode } from '../src/agent/handlers';
import { decodeMessage, Dispatcher, encodeMessage, RateLimiter } from '../src/agent/protocol';
import { TOOLS } from './catalog.mjs';
import { BRIDGE_INFO_PATH } from './vite-plugin.mjs';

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
type BridgeModule = typeof import('./bridge.mjs');
type ServerModule = typeof import('./server.mjs');
let WS: typeof import('ws').WebSocket;
let bridgeMod: BridgeModule;
let serverMod: ServerModule;
const readTokenFile = (port: number) => bridgeMod.readTokenFile(port);
const tokenFilePath = (port: number) => bridgeMod.tokenFilePath(port);
const createBridge: BridgeModule['createBridge'] = (o) => bridgeMod.createBridge(o);
const safeFileName = (n: unknown) => serverMod.safeFileName(n);

const PORT = 5191;
const ORIGIN = 'http://localhost:5199';
const outDir = mkdtempSync(join(tmpdir(), 'shapeup3d-mcp-test-'));

type Bridge = ReturnType<BridgeModule['createBridge']>;
let bridge: Bridge;
let client: Client;
const model = new Model();
let mode: AccessMode = 'edit';

function connectApp(opts: { origin?: string; token?: string; role?: string } = {}): Promise<{ ws: WebSocket; welcomed: boolean; closeCode?: number }> {
  return new Promise((resolve) => {
    const ws = new WS(`ws://127.0.0.1:${PORT}`, opts.origin === undefined ? { origin: ORIGIN } : opts.origin ? { origin: opts.origin } : {});
    const dispatcher = new Dispatcher({ model, selection: new Selection(model) }, () => mode, new RateLimiter(1e6, 1e6));
    let welcomed = false;
    ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', role: opts.role ?? 'app', token: opts.token ?? readTokenFile(PORT)?.token, protocol: 1 })));
    ws.on('message', (data) => {
      const msg = decodeMessage(String(data));
      if (msg?.t === 'welcome') {
        welcomed = true;
        resolve({ ws, welcomed });
      } else if (msg?.t === 'call') void dispatcher.handle(msg).then((r) => ws.send(encodeMessage(r)));
    });
    ws.on('close', (code) => resolve({ ws, welcomed, closeCode: code }));
    ws.on('error', () => resolve({ ws, welcomed: false }));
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

beforeAll(async () => {
  if (!hasDeps) return;
  WS = (await import('ws')).WebSocket;
  bridgeMod = await import('./bridge.mjs');
  serverMod = await import('./server.mjs');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  bridge = createBridge({ port: PORT, origins: [ORIGIN] });
  await bridge.ready;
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
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(HANDLERS).sort());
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
    expect(r.data).toMatchObject({ connected: false });
    const e = await call('get_model_summary');
    expect(e.isError).toBe(true);
    expect(e.data).toMatch(/not connected/);
  });

  it('writes a token file only the owner can use', () => {
    const info = JSON.parse(readFileSync(tokenFilePath(PORT), 'utf8'));
    expect(info.token).toMatch(/^[0-9a-f]{48}$/);
    expect(info.port).toBe(PORT);
  });

  it('refuses a wrong token, a foreign origin, and an app without a browser origin', async () => {
    expect((await connectApp({ token: 'nope' })).welcomed).toBe(false);
    expect((await connectApp({ origin: 'https://evil.example' })).welcomed).toBe(false);
    expect((await connectApp({ origin: '' })).welcomed).toBe(false); // role app but no Origin
    expect((await connectApp({ role: 'relay' })).welcomed).toBe(false); // relay from a browser
    expect(bridge.appConnected).toBe(false);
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
    const viaRelay = await second.call('get_status', {});
    expect(viaRelay.ok).toBe(true);
    expect((viaRelay.data as { connected: boolean }).connected).toBe(true);
    await second.close();

    app.ws.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(bridge.appConnected).toBe(false);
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
