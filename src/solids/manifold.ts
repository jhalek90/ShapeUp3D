import type { ManifoldToplevel } from 'manifold-3d';

// Lazy loader for the Manifold geometry kernel (WASM, Apache-2.0). Nothing is
// fetched until a solid tool is first used, so startup size and time don't grow.
// The .wasm file is bundled as a local asset by Vite (no CDN), so it works offline.

export type { ManifoldToplevel };

let loading: Promise<ManifoldToplevel> | null = null;

/** Loads (once) and returns the Manifold module. */
export function loadManifold(): Promise<ManifoldToplevel> {
  loading ??= (async () => {
    const inBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';
    const [{ default: Module }, wasm] = await Promise.all([
      import('manifold-3d'),
      // In the browser the .wasm is a hashed asset next to the app; Node (tests) finds it beside manifold.js.
      inBrowser ? import('manifold-3d/manifold.wasm?url') : Promise.resolve(null),
    ]);
    const api = await Module(wasm ? { locateFile: () => wasm.default } : undefined);
    api.setup();
    return api;
  })();
  // A failed load (e.g. offline before the asset was ever cached) may be retried.
  loading.catch(() => (loading = null));
  return loading;
}

/** True once the module has been requested (whether or not it finished loading). */
export function manifoldRequested(): boolean {
  return loading !== null;
}
