// Dev-server endpoint that hands the page the bridge port and token, so the user never
// copies a secret around. Same-origin only (the browser's Sec-Fetch-Site header), dev
// server only (apply: 'serve'): production builds have no token to fetch.

import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const BRIDGE_INFO_PATH = '/__shapeup3d/agent-bridge';

export function agentBridgePlugin() {
  const port = Number(process.env.SHAPEUP3D_BRIDGE_PORT) || 5180;
  return {
    name: 'shapeup3d-agent-bridge',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(BRIDGE_INFO_PATH, (req, res) => {
        const site = req.headers['sec-fetch-site'];
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        if (site && site !== 'same-origin') {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: 'Forbidden' }));
          return;
        }
        try {
          const info = JSON.parse(readFileSync(join(tmpdir(), `shapeup3d-agent-bridge-${port}.json`), 'utf8'));
          res.end(JSON.stringify({ port, token: info.token }));
        } catch {
          res.statusCode = 404;
          res.end(JSON.stringify({ port, error: 'No agent bridge is running. Start an agent session in this project (it starts the ShapeUp3d MCP server).' }));
        }
      });
    },
  };
}
