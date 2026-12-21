import { defineConfig } from 'vitest/config';
import { agentBridgePlugin } from './mcp/vite-plugin.mjs';

export default defineConfig({
  // Dev only: lets the page fetch the agent bridge's token (see docs/mcp.md).
  plugins: [agentBridgePlugin()],
  build: { target: 'es2022', sourcemap: true, chunkSizeWarningLimit: 1000 },
  test: { include: ['src/**/*.test.ts', 'mcp/**/*.test.ts', 'packages/*/test/**/*.test.ts'] },
});
