// Bundles the package into one self-contained file (dist/shapeup3d-mcp.mjs), so
// `npx shapeup3d-mcp` installs no dependencies. Run from the repo: `npm run build:mcp`
// (or `npm run build` in this folder); vite comes from the repo's devDependencies.
import { builtinModules } from 'node:module';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root,
  logLevel: 'warn',
  build: {
    ssr: 'src/bin.mjs',
    outDir: 'dist',
    emptyOutDir: true,
    target: 'node20',
    minify: true,
    sourcemap: false,
    rolldownOptions: {
      // ws loads these native speed-ups only if installed; never bundle them.
      external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`), 'bufferutil', 'utf-8-validate'],
      output: { entryFileNames: 'shapeup3d-mcp.mjs', format: 'es', codeSplitting: false },
    },
  },
  ssr: { noExternal: true, target: 'node' },
});
