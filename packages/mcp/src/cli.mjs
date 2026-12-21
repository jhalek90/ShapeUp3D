#!/usr/bin/env node
// shapeup3d-mcp: the command agents start (npx shapeup3d-mcp). Parses options, starts the
// bridge and the stdio MCP server, and prints the pairing code on stderr (stdout is the
// MCP channel). See README.md.

import { resolve } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_PORT, createBridge } from './bridge.mjs';
import { buildAllowlist, splitOrigins } from './origins.mjs';
import { PairingGuard } from './pairing.mjs';
import { PACKAGE_NAME, PROTOCOL, VERSION } from './protocol.mjs';
import { createMcpServer } from './server.mjs';

export const USAGE = `${PACKAGE_NAME} ${VERSION}: lets AI agents (MCP clients) see and edit the model open in ShapeUp3d.

Usage: npx ${PACKAGE_NAME} [options]     (started by your agent from its MCP config)

Options:
  --port <n>            Bridge port on 127.0.0.1 (default ${DEFAULT_PORT}; env SHAPEUP3D_BRIDGE_PORT)
  --allow-origin <url>  Also accept pages from this origin, e.g. https://my-host.example
                        (repeatable or comma-separated; env SHAPEUP_ORIGINS)
  --out-dir <dir>       Where export_stl with save: true writes (default ./shapeup3d-out)
  --version             Print the version and exit
  --help                Show this help

In ShapeUp3d: Agent > Connect to local agent, enter the port and the pairing code
printed below (your agent can also tell you: ask it for the ShapeUp3d pairing code).`;

/** Parses argv (without node and the script); throws Error with a usage hint on bad input. */
export function parseArgs(argv, env = process.env) {
  const opts = { port: Number(env.SHAPEUP3D_BRIDGE_PORT) || DEFAULT_PORT, extraOrigins: [], outDir: null, help: false, version: false };
  opts.extraOrigins.push(...splitOrigins(env.SHAPEUP_ORIGINS), ...splitOrigins(env.SHAPEUP3D_ORIGINS));
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value.`);
      return v;
    };
    if (flag === '--port') {
      const p = Number(value());
      if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error('--port must be a number from 1024 to 65535.');
      opts.port = p;
    } else if (flag === '--allow-origin') opts.extraOrigins.push(...splitOrigins(value()));
    else if (flag === '--out-dir') opts.outDir = value();
    else if (flag === '--help' || flag === '-h') opts.help = true;
    else if (flag === '--version' || flag === '-v') opts.version = true;
    else throw new Error(`Unknown option ${a}.`);
  }
  return opts;
}

/** Runs the server. `defaults.outDir` lets the repo's dev entry keep writing to out/. */
export async function main(argv = process.argv.slice(2), defaults = {}) {
  const err = (m) => process.stderr.write(`[${PACKAGE_NAME}] ${m}\n`);
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err(`${e.message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (opts.help) {
    process.stderr.write(`${USAGE}\n`);
    return;
  }
  if (opts.version) {
    process.stdout.write(`${VERSION} (protocol ${PROTOCOL})\n`);
    return;
  }
  const { origins, invalid } = buildAllowlist(opts.extraOrigins);
  for (const o of invalid) err(`Ignoring --allow-origin ${JSON.stringify(o)}: not an http(s) origin like https://my-host.example`);
  const pairing = new PairingGuard();
  const bridge = createBridge({ port: opts.port, origins, pairing, log: err });
  const server = createMcpServer(bridge, { outDir: resolve(opts.outDir ?? defaults.outDir ?? 'shapeup3d-out') });
  await server.connect(new StdioServerTransport());
  await bridge.ready;
  if (bridge.role === 'hub') {
    err(`Pairing code: ${pairing.display}  (port ${opts.port}; in ShapeUp3d: Agent > Connect to local agent)`);
    err(`Pages allowed from: ${origins.join(', ')}`);
  } else if (bridge.role === 'relay') {
    const p = bridge.pairingInfo();
    err(`Another ${PACKAGE_NAME} already runs on port ${opts.port}; sharing it. Pairing code: ${p.code ?? '(see the first one)'}`);
  }
  const shutdown = async () => {
    await bridge.close();
    process.exit(0);
  };
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
