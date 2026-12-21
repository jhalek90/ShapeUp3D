#!/usr/bin/env node
// ShapeUp3d MCP server: stdio MCP for Claude Code (and other MCP clients), forwarding
// tool calls over the loopback bridge (bridge.mjs) to the running app. See docs/mcp.md.
//
// Environment: SHAPEUP3D_BRIDGE_PORT (default 5180), SHAPEUP3D_ORIGINS (comma-separated
// page origins allowed to connect; default the dev server on 5173).

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { TOOLS } from './catalog.mjs';

// The SDK and ws are root devDependencies (worktrees reach them through the linked
// node_modules). Say plainly what to do if they aren't installed yet.
let Server, StdioServerTransport, CallToolRequestSchema, ListToolsRequestSchema, createBridge, DEFAULT_ORIGINS, DEFAULT_PORT;
try {
  ({ Server } = await import('@modelcontextprotocol/sdk/server/index.js'));
  ({ StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js'));
  ({ CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js'));
  ({ createBridge, DEFAULT_ORIGINS, DEFAULT_PORT } = await import('./bridge.mjs'));
} catch (err) {
  if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
  process.stderr.write(`[shapeup3d] Missing packages (${err.message.split('\n')[0]}). Run "npm install" in the ShapeUp3d repo folder, then restart the agent session.\n`);
  process.exit(1);
}

export const SERVER_VERSION = '0.1.0';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Largest text result handed to the agent (get_geometry pages keep well under it). */
const MAX_TEXT = 400_000;

/** A safe file name for out/: letters, digits, - and _ only. */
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
  const outDir = options.outDir ?? join(REPO_ROOT, 'out');
  const server = new Server(
    { name: 'shapeup3d', version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        'Tools for the ShapeUp3d 3D modeler the user has open in their browser. Units are millimetres, Z is up. Call get_status first; if it says not connected, ask the user to set Agent access in the app. Edit tools need "Read + edit" and each is one undo step the user can Ctrl+Z. Entity ids belong to the current edit context.',
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.access === 'edit' ? `${t.description} (Needs Agent access "Read + edit".)` : t.description,
      inputSchema: t.inputSchema,
      annotations: { readOnlyHint: t.access === 'read' },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = req.params.arguments ?? {};
    if (!TOOLS.some((t) => t.name === name)) return { content: [text(`Unknown tool ${name}.`)], isError: true };
    const r = await bridge.call(name, args);
    if (!r.ok) {
      if (name === 'get_status' && r.notConnected) {
        return { content: [text({ connected: false, bridge: bridge.role, port: bridge.port, message: r.error })] };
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

async function main() {
  const port = Number(process.env.SHAPEUP3D_BRIDGE_PORT) || DEFAULT_PORT;
  const origins = process.env.SHAPEUP3D_ORIGINS ? process.env.SHAPEUP3D_ORIGINS.split(',').map((s) => s.trim()) : DEFAULT_ORIGINS;
  const bridge = createBridge({ port, origins, log: (m) => process.stderr.write(`[shapeup3d] ${m}\n`) });
  const server = createMcpServer(bridge);
  await server.connect(new StdioServerTransport());
  const shutdown = async () => {
    await bridge.close();
    process.exit(0);
  };
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main();
