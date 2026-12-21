// ShapeUp3d MCP server: stdio MCP for Claude Code (and other MCP clients), forwarding
// tool calls over the loopback bridge (bridge.mjs) to the ShapeUp3d page. Its own work:
// the pairing_info tool, and writing <out>/<name>.stl for export_stl with save: true.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { TOOLS } from './catalog.mjs';
import { PACKAGE_NAME, VERSION } from './protocol.mjs';

export const SERVER_VERSION = VERSION;
/** Largest text result handed to the agent (get_geometry pages keep well under it). */
const MAX_TEXT = 400_000;

/** Tools the MCP server answers itself (not forwarded to the page). */
export const LOCAL_TOOLS = [
  {
    name: 'pairing_info',
    access: 'read',
    description:
      "The pairing code and port the user types into ShapeUp3d (Agent > Connect to local agent) to connect a hosted page to this bridge, the page origins it accepts, and whether a page is connected. Tell the user the code when they ask how to connect, or when get_status says not connected. The local dev server connects without a code.",
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
];

/** A safe file name for the out folder: letters, digits, - and _ only. */
export function safeFileName(name) {
  const base = String(name ?? 'model')
    .replace(/\.stl$/i, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return base || 'model';
}

function text(value) {
  let s = typeof value === 'string' ? value : JSON.stringify(value, null, JSON.stringify(value).length < 20_000 ? 1 : 0);
  if (s.length > MAX_TEXT) s = s.slice(0, MAX_TEXT) + '\n…(cut off: ask for less, e.g. a smaller get_geometry page)';
  return { type: 'text', text: s };
}

/** Builds the MCP server around a bridge (exported so tests can run it in-process). */
export function createMcpServer(bridge, options = {}) {
  const outDir = options.outDir ?? join(process.cwd(), 'shapeup3d-out');
  const server = new Server(
    { name: 'shapeup3d', version: SERVER_VERSION },
    {
      capabilities: { tools: {}, logging: {} },
      instructions:
        'Tools for the ShapeUp3d 3D modeler the user has open in their browser. Units are millimetres, Z is up. Call get_status first; if it says not connected, tell the user how to connect (for the hosted app: Agent > Connect to local agent with the pairing code from pairing_info). Edit tools need "Read + edit" and each is one undo step the user can Ctrl+Z. Entity ids belong to the current edit context.',
    },
  );

  // Clients that show server logs get the pairing code there too.
  server.oninitialized = () => {
    const p = bridge.pairingInfo?.();
    if (p?.code) {
      void server
        .sendLoggingMessage({ level: 'notice', logger: PACKAGE_NAME, data: `ShapeUp3d pairing code: ${p.code} (port ${p.port}). Enter it in ShapeUp3d: Agent > Connect to local agent.` })
        .catch(() => {});
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...TOOLS, ...LOCAL_TOOLS].map((t) => ({
      name: t.name,
      description: t.access === 'edit' ? `${t.description} (Needs Agent access "Read + edit".)` : t.description,
      inputSchema: t.inputSchema,
      annotations: { readOnlyHint: t.access === 'read' },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = req.params.arguments ?? {};
    if (name === 'pairing_info') return { content: [text({ ...bridge.pairingInfo(), how: 'In ShapeUp3d: Agent > Connect to local agent, enter the port and this code, pick an access mode, Connect.' })] };
    if (!TOOLS.some((t) => t.name === name)) return { content: [text(`Unknown tool ${name}.`)], isError: true };
    const r = await bridge.call(name, args);
    if (!r.ok) {
      if (name === 'get_status' && r.notConnected) {
        const p = bridge.pairingInfo?.();
        return { content: [text({ connected: false, bridge: bridge.role, port: bridge.port, pairing_code: p?.code ?? null, message: r.error })] };
      }
      return { content: [text(r.error ?? 'Failed.')], isError: true };
    }
    let data = r.data;
    if (name === 'export_stl' && data && typeof data.stl_base64 === 'string') {
      const { stl_base64, ...rest } = data;
      const file = join(outDir, `${safeFileName(args.file_name)}.stl`);
      try {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(file, Buffer.from(stl_base64, 'base64'));
        data = { ...rest, saved: file };
      } catch (err) {
        return { content: [text(`Couldn't write ${file}: ${err.message}`)], isError: true };
      }
    }
    const content = [];
    if (data !== undefined) content.push(text(data));
    if (r.image) content.push({ type: 'image', data: r.image.base64, mimeType: r.image.mime ?? 'image/png' });
    if (content.length === 0) content.push(text('Done.'));
    return { content };
  });

  return server;
}
