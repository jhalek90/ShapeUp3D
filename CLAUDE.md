# ShapeUp3d — notes for working on this repo

Browser-based 3D modeler in the spirit of SketchUp Make 2017, for designing 3D-print
parts. TypeScript + Vite + Three.js, MIT. Everything runs client-side; the server only
serves static files. **Roadmap, milestone status and design decisions: [PLAN.md](PLAN.md).**

## Commands

```bash
npm run dev        # dev server (http://localhost:5173)
npm test           # vitest (unit tests, Node)
npm run typecheck  # tsc --noEmit
npm run build      # typecheck + production build into dist/
```

Run `npx tsc --noEmit`, `npx vitest run` and `npm run build` before calling anything done.

## Architecture (where things live)

- `src/core/` — geometry, **no three.js imports** (keeps it testable in Node).
  - `Mesh.ts` vertices/edges/faces (+ curves, guides, instances), invariants, `validate()`.
  - `Model.ts` root mesh + group/component definitions, edit context (`active`,
    `enter`/`exit`), `transact` (undo snapshots, per-mesh JSON caching), live previews.
  - `ops.ts` drawing: segment insertion, per-plane face rebuild (`rebuildPlane`), erase/merge.
  - `pushpull.ts`, `transform.ts` (move/rotate/scale/copy of vertices), `curves.ts`
    (circle/arc/polygon/offset), `groups.ts`, `scene.ts` (world-space snap geometry),
    `stl.ts` / `importMesh.ts` / `solid.ts` (STL I/O, watertight checks), `inspect.ts`
    (Solid Inspector checks and fixes), `intersect.ts` (face/face intersection, Intersect Faces),
    `followme.ts` (Follow Me sections: mitred sweeps, revolve).
  - `affine.ts` = the `Transform` class (named so it doesn't collide with `transform.ts`).
- `src/solids/` — Manifold bridge (lazy-loaded WASM) and solid tools (booleans, Trim, Split,
  Outer Shell, Follow Me merging in `sweep.ts`); no three.js. Results are
  rebuilt via `core/importMesh.ts`.
- `src/inference/InferenceEngine.ts` — snapping (endpoints, midpoints, edges, faces, axes,
  intersections, guides, locks).
- `src/tools/` — one class per tool; `ToolManager`, shared `locks.ts`, `targets.ts`.
- `src/viewport/` — camera controller, renderer, 2D overlay, input routing.
- `src/app/` — `App` wiring, `Selection`, `DocumentController` (files/autosave), `StlController`.
- `src/io/` — `.su3d` document format (versioned JSON), file pickers, IndexedDB autosave.

## Conventions

- Model units are millimetres everywhere; `TOL = 0.001 mm`. Units only affect display/input.
- Every model change goes through `model.transact(name, (activeMesh, model) => …)`.
  Operations that touch meshes other than the active one must pass `{ scope: 'all' }`
  (the JSON cache and snap-geometry cache depend on this).
- Geometry ops get unit tests, including invariant checks (`mesh.validate()`),
  watertightness and signed volume (catches face-orientation bugs). Prefer adding a
  regression test that fails without the fix.
- Comments explain *why*; match the existing density. Plain, user-readable status text.

## Gotchas

- **Windows, case-insensitive filesystem**: never create a file differing from an existing
  one only by case (`Transform.ts` once overwrote `transform.ts`).
- Python edit scripts on Windows write CRLF; git normalizes to LF (`.gitattributes`).
- Browsers reserve Ctrl+T / Ctrl+N, so Select None is Ctrl+Shift+A and New is menu-only.
- Never commit the VPS IP or any secrets; scan staged diffs before committing.

## Browser testing (headless)

Unit tests can't catch interaction bugs, so features are also driven in a real browser:
`npm install playwright-core` in a scratch folder (not the repo), launch
`chromium.launch({ channel: 'chrome', headless: true, args: ['--use-angle=swiftshader'] })`
(never `msedge`: Windows keeps every headless Edge tab as a dead Alt-Tab entry)
against `npx vite --port 5199`, and script mouse/keyboard. In dev builds `window.app` is
the `App` instance (camera, model, tools, selection) for inspecting state. Native file
dialogs can't be clicked headlessly: stub `window.showSaveFilePicker` /
`showOpenFilePicker` to exercise the real save/open code. Pitfalls seen: clicks snapping
to unintended geometry in zoomed-out views (draw in Top view with typed values), test
points that coincide with midpoints, and software-rendering slowness inflating timings.

## Deploy (not done yet)

Static files: `npm run build`, copy `dist/` to the VPS, serve with Caddy (see PLAN.md).
Ask the user before touching the server.

## Project notes

- `manifold-3d` is pinned (exact version) and must only be imported dynamically via
  `src/solids/manifold.ts` so the WASM stays out of the startup bundle; booleans run
  Manifold with precision = TOL relative to the model size (see PLAN M9a).
- Solid-tool shortcuts: U Union, B Subtract, I Intersect; Trim/Split/Outer Shell have none (SketchUp has no defaults for these). Follow Me is W (also no SketchUp default).
- `buildFromTriangles` (STL import path) can fail on collinear outline points and on some re-triangulated annuli: feed it clean triangles (Follow Me drops straight-through points first) and check results with `analyzeMesh` on the mesh itself, not on a re-import of its triangles.
- Long status hints must stay short-ish; `#status-hint` has `min-width: 0` so it ellipsizes instead of widening the page (a wide page shifts every click in headless tests).
- In tests, change an instance's transform inside `model.transact`, or `model.toJSON()` returns stale cached JSON.
- Fillet/Chamfer (`solids/fillet.ts`) are Manifold cut/fill prisms per edge plus ball corners, not local mesh edits; shortcuts K / Shift+K. `model.showPreview(fn, { scope: 'all' })` is needed when a preview changes a definition mesh (else undo/preview restore skips it).
- Vite dev: browser scripts can `await import('/src/core/…ts')` to build test geometry with the app's own modules.
- Mirrored (negative-determinant) instance transforms are allowed: anything that turns a placed mesh into triangles must reverse the winding when `t.isMirroring()` (renderer, `modelTriangles`, booleans, wall checks); loose faces are re-wound in `transformVertices` / `Mesh.applyTransform`. Mirror is `Shift+M`, Arc 3pt `Shift+A`, Flip Along `Alt(+Shift)+X/Y/Z`.
- Tools that call `model.showPreview(fn)` must call `model.beginPreview()` first, or the preview silently does nothing.
- Print helpers (Print menu, `app/PrintController.ts`): Offset Faces sign follows the face normal (negative widens a hole); Offset Solid/Shell use Manifold Minkowski, which is slow on big meshes (~12 s at 8k triangles). Nothing print-related is stored in `.su3d`.
- Agent access (MCP, docs/mcp.md): the server is the `shapeup3d-mcp` package in `packages/mcp/` (`.mcp.json` runs it via `mcp/server.mjs`); `@modelcontextprotocol/sdk` and `ws` are root devDependencies on purpose (bundled into the package, so it has no runtime deps), so worktree agents reach them through the linked `node_modules`; a new agent tool needs an entry in `packages/mcp/src/catalog.mjs` and `src/agent/handlers.ts` (a test checks they match). Test bridges must use ports other than 5180 (`--port` / `SHAPEUP3D_BRIDGE_PORT`, `--allow-origin` / `SHAPEUP_ORIGINS` for the page's origin). A protocol change bumps `PROTOCOL` in both `packages/mcp/src/protocol.mjs` and `src/agent/protocol.ts` and the package's major version. Never `npm publish` without the user's go; `HOSTED_ORIGINS` (origins.mjs) is a placeholder until the deploy.
- Threads (`solids/thread.ts`, `J`, agent `add_thread`): hole/boss recognition rejects helical strips by wall area, so a threaded hole is not re-detected; Manifold output trimmed across a dense grid can contain needle slivers that `buildFromTriangles` drops as degenerate (cracks): run it through `withoutSlivers` first. Thread clearance is per part (external shrinks, internal grows), so a bolt/nut pair's radial gap is the sum of both; check a fit by intersecting a phase-matched nut copy with the bolt (empty = no interference).
- Headless tests from a worktree: its `node_modules` is a link to the main folder, so Vite refuses to serve `manifold.wasm` (fs.allow); run `npx vite --port 5199` with a scratch config that sets `server.fs.allow: ['D:/projects']` and a `cacheDir` outside `node_modules` (else it re-optimizes the main folder's `.vite` deps under the user's 5173 server).
- Camera moves go through `CameraController.orbit/pan/zoomAt`, which keep the model on screen (`guarded()`, needs `setModelBounds`, set every frame by App); pivot choice lives in `viewport/pivot.ts`. `lookAt`/`setPose` bypass the limits (for restoring views). See docs/camera.md.
- Colours: anything that rebuilds geometry from triangles must pass colours through (`capturePaint` → `paintTriangles` → `buildFromTriangles(..., paint)`), and anything that re-creates faces must copy `face.material` (copyGeometry, rebuildPlane covers do). Plain lowercase letters in `MEASUREMENT_START` (x) can't be shortcuts; Paint Bucket is Shift+B.
- Locked instances are enforced centrally: `Model.transact` throws `LockedError` (model restored) if any locked instance or its geometry changed; pass `{ allowLocked: true }` only for rename/hide/lock/Make Unique. `Model.traverse` skips hidden instances (except on the edit path) unless `{ includeHidden: true }`, so new whole-model walks get "hidden = not there" for free.
- Tests: vitest's timeout can't interrupt synchronous code, so a runaway loop freezes the run. A failed `toBe`/`toEqual` on model objects used to do that (exponential deep comparison of the cyclic graph); `src/testSetup.ts` now compares Mesh/Vertex/Edge/Face/Model by identity, so add any new cyclic class there and compare `toJSON()` for contents. Split randomized tests so each stays well under 1 s idle, and never hard-code a port in `npm test` (overlapping runs from other worktrees clash).
- Face triangulation (earcut) breaks when a hole's vertex is collinear with an outer-loop edge (e.g. a 48-gon pin ring with a vertex at z=4 on a face whose outline has a short edge at z=4): it emits a zero-area bridge, so booleans refuse the group as "not a clean solid" and STL export gets bad edges while `get_printability` still says watertight. Workaround: explode, draw two lines outline→hole→outline to split the face, regroup (and redo it after every boolean on that part, which rebuilds the holed face); or rotate the ring half a segment up front.
- 3MF (`io/threemf.ts`): colours go in an `m:colorgroup` by default because Bambu Studio's importer ignores `basematerials`; a parallel unreferenced `basematerials` keeps names/finish for our own import. Exports skip instances whose optional `hidden` flag is true (`isHidden` in `StlController`): hide features should use that field name.
- Section colouring: paint a cutter's faces before a boolean (Trim/Subtract) and the new cut faces inherit that colour. Boolean results come back as plain groups (a component is lost): explode and re-make the component (explode bakes the instance colour into the faces).
- Copy/Paste (`core/clipboard.ts`, `app/ClipboardController.ts`, `tools/PasteTool.ts`): Ctrl+C/X/V must NOT be `preventDefault`ed, the browser's copy/paste events carry the system clipboard (custom MIME + `ShapeUp3d clipboard v1` text). Clipboard text is untrusted: extend `checkPayload` (caps, schema, Mesh.validate) when the payload grows. Components share definitions only within one `model.documentId`. In headless Edge, `grantPermissions(['clipboard-read','clipboard-write'])` makes the real shortcuts work.
- Theme: UI colours only through the CSS variables at the top of `ui/styles.css` (both `light` and `dark` blocks; `ui/theme.test.ts` checks AA contrast and that both define the same names); 3D-view/overlay colours through `view` in `viewport/viewTheme.ts`, never hex literals (model/paint and inference marker colours excepted). Shift+D is the theme shortcut.
- Move keeps the moving selection out of snapping with `inference.exclude(movingExclusion(...))` around each `infer` (a `SnapExclusion` = active mesh copy minus moving vertices + skipped instance owners); the engine can't tell when one is stale, so always reset it with `exclude(null)`. Built before `beginPreview` (ids/positions of the originals); not used while copying, so a copy can snap to its original.
