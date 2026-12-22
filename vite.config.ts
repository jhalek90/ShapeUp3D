import { defineConfig } from 'vitest/config';
import { agentBridgePlugin } from './mcp/vite-plugin.mjs';

export default defineConfig({
  // Dev only: lets the page fetch the agent bridge's token (see docs/mcp.md).
  plugins: [agentBridgePlugin()],
  build: { target: 'es2022', sourcemap: true, chunkSizeWarningLimit: 1000 },
  test: {
    include: ['src/**/*.test.ts', 'mcp/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
    // Keeps failed comparisons of model objects from freezing the run (see the file).
    setupFiles: ['src/testSetup.ts'],
    // A mesh printed to vitest's default depth (20) is megabytes of the same few vertices.
    diff: { maxDepth: 6 },
  },
});
