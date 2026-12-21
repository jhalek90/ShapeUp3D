#!/usr/bin/env node
// Repo dev entry for the ShapeUp3d MCP server (.mcp.json starts this). The code lives in
// packages/mcp (the shapeup3d-mcp package); this runs its source with the repo's
// node_modules and keeps saved STLs in the repo's out/ folder. See docs/mcp.md.

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The SDK and ws are root devDependencies (worktrees reach them through the linked
// node_modules). Say plainly what to do if they aren't installed yet.
let main;
try {
  ({ main } = await import('../packages/mcp/src/cli.mjs'));
} catch (err) {
  if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
  process.stderr.write(`[shapeup3d] Missing packages (${err.message.split('\n')[0]}). Run "npm install" in the ShapeUp3d repo folder, then restart the agent session.\n`);
  process.exit(1);
}
await main(process.argv.slice(2), { outDir: join(REPO_ROOT, 'out') });
