# ShapeUp3d — Project Plan

A free, open-source, browser-based 3D modeler in the spirit of SketchUp Make 2017,
focused on designing parts for 3D printing.

> Not affiliated with or endorsed by Trimble or SketchUp. SketchUp is a trademark of Trimble Inc.

## Goals

- Feel like SketchUp: edges + faces, inference snapping, push/pull, type-exact dimensions.
- Produce clean, watertight STL output for 3D printing.
- 100% client-side. The server only serves static files — no accounts, no stored data.
- MIT licensed, open to contributions.

## Non-goals (for now)

- `.skp` import/export
- Accounts, cloud storage, sharing
- Plugin/extension API
- Touch/tablet input (mouse + keyboard only)
- Rendering/materials beyond simple colors

---

## Tech stack

| Concern | Choice |
|---|---|
| Language / build | TypeScript, Vite |
| Rendering | Three.js (WebGL) |
| Geometry core | Custom edge/face model (see below) — no framework dependency |
| Booleans | [Manifold](https://github.com/elalish/manifold) (WASM, Apache-2.0) |
| Tests | Vitest — the geometry core and unit parsing are heavily tested |
| UI | Plain TypeScript + CSS (no framework until it's clearly needed) |
| Hosting | Caddy serving `dist/` on the VPS |

## Architecture

```
src/
  core/        Geometry model: vertices, edges, faces, loops, groups, components.
               Pure TS, no Three.js imports. Fully unit-tested.
  ops/         Modeling operations on the core: split, merge, push/pull, follow-me,
               offset, transform. Each op is an undoable command.
  inference/   Snapping engine: points, edges, faces, axes, parallel/perpendicular,
               guides, "from point" tracking.
  tools/       One file per tool (Line, Rectangle, PushPull, ...). Tools consume
               mouse/keyboard events + inference, and emit ops.
  viewport/    Three.js scene, camera control, rendering the model, picking.
  io/          Native file format, STL import/export, later OBJ/3MF.
  solids/      Manifold bridge: booleans, watertight check.
  units/       Unit formatting and Measurements-box parsing.
  ui/          Toolbar, status bar, Measurements box, panels, dialogs.
```

**Rule:** `core/`, `ops/`, `units/` never import Three.js. That keeps the
geometry logic testable in Node and independent of rendering.

### Geometry data model

SketchUp allows non-manifold geometry (an edge shared by 3+ faces, loose edges),
so a strict half-edge structure doesn't fit. We use an edge-centric model:

- **Vertex** — id, position (mm, float64)
- **Edge** — id, two vertices, flags (`soft`, `smooth`, `hidden`), list of faces using it
- **Face** — id, plane, one outer loop + zero or more inner loops (holes);
  each loop is an ordered list of (edge, reversed?) uses
- **Group / ComponentInstance** — transform + reference to its own isolated entity
  collection (geometry inside a group doesn't stick to outside geometry)
- **ComponentDefinition** — shared geometry for all instances
- **Guide** — guide lines and guide points (from Tape Measure / Protractor)

Core behaviors (the "SketchUp magic"):
- Closing a coplanar loop of edges creates a face automatically.
- Drawing an edge across a face splits the face.
- Edges intersecting edges split each other at the crossing point.
- Erasing an edge between two coplanar faces merges them; erasing a face's
  bounding edge removes that face.
- Vertices within **tolerance (0.001 mm)** weld together.

### Units

- Internal unit: **millimetres**, always.
- Display units (per model): mm, cm, m, inches (decimal/fractional), feet+inches.
- The Measurements box accepts any unit regardless of setting: `25`, `25mm`,
  `2.5cm`, `1.5m`, `1"`, `3'6"`, `3' 6 1/2"`. Bare numbers use the model unit.
- Also accepts multi-values (`30,20` for rectangles) and array syntax for
  Move/Copy (`x5`, `*5`, `/5`).

### Undo / redo

Every op is a command applied to the model inside a transaction. The first
version can snapshot-diff the affected entities; it's optimized later if needed.

### Files & storage (browser-only)

- **Native format:** `.su3d` — JSON (zipped later if size matters), versioned schema.
- **Open/Save:** File System Access API where available (Chrome/Edge, requires
  HTTPS or localhost); otherwise upload/download fallback.
  On the bare IP over plain HTTP, the fallback is used — that's fine.
- **Autosave:** IndexedDB, for crash recovery only.

### STL

- **Export:** binary STL (ASCII option), whole model or selection, unit scale
  chosen on export. Runs a watertight/manifold check first and warns with
  highlighted problem edges.
- **Import:** binary + ASCII. Ask source unit (default mm). Weld vertices, then
  merge coplanar adjacent triangles into real faces so imported parts are
  editable (push/pull a face of an imported cube). Curved regions stay faceted
  with soft/smooth edges. Imported into a group.

---

## Keyboard shortcuts (SketchUp defaults)

| Key | Tool | Key | Tool |
|---|---|---|---|
| Space | Select | P | Push/Pull |
| L | Line | M | Move (click from, click to) |
| R | Rectangle | Q | Rotate |
| C | Circle | S | Scale |
| A | Arc | F | Offset |
| E | Eraser | T | Tape Measure |
| O | Orbit | H | Pan |
| Z | Zoom | Shift+Z | Zoom extents |
| Shift+F | Zoom selection (F is Offset) | Home | Iso view of the whole model |
| G | Make group/component | Ctrl+Z / Ctrl+Y | Undo / Redo |
| U / B / I | Union / Subtract / Intersect | W | Follow Me (no SketchUp default) |
| Shift+M | Mirror (no SketchUp default) | Shift+A | Arc 3pt |
| Alt+X / Y / Z | Flip Along red / green / blue | Alt+Shift+X / Y / Z | Flip Along the group's own axes |
| K / Shift+K | Fillet / Chamfer (no SketchUp default) | J | Thread (no SketchUp default) |
| Ctrl+C / Ctrl+X | Copy / Cut | Ctrl+V / Ctrl+Shift+V | Paste (on the cursor) / Paste in Place |
| Shift+D | Theme: Dark → Light → Auto (no SketchUp default) | | |

Mouse: middle-drag orbit, Shift+middle-drag pan, wheel zooms toward cursor,
Alt+middle-click / double-click the wheel sets the pivot (see docs/camera.md).
Arrow keys lock inference axes (→ red, ← green, ↑ blue, ↓ parallel/perpendicular);
Shift holds the current inference lock.

---

## Milestones

Each milestone ends with something usable in the browser.

### M0 — Scaffold ✅
Repo, MIT license, Vite + TS + Three.js, Vitest, viewport with Z-up infinite
axes, ground grid, temporary camera controls, units module + parser (tested),
Measurements box wired to the parser. Deploy instructions.

### M1 — Viewport & tool framework ✅
- SketchUp-style camera (`viewport/CameraController.ts`, unit-tested): orbit around
  the point under the cursor with a level horizon, pan that keeps the grabbed point
  under the cursor, zoom toward the cursor, double-click wheel to center, Zoom
  Extents, standard views (animated), perspective ⇄ parallel, dynamic near/far.
- Tool framework (`tools/`): Tool interface, ToolManager, input routing (middle
  mouse + wheel always navigate; left/right go to the tool), shortcuts,
  status-bar hints, Measurements box.
- Tools: Select (placeholder), Orbit (O), Pan (H), Zoom (Z; Shift+drag or typed
  value sets field of view, e.g. `35` or `50mm`).
- Camera menu: standard views, projection, Zoom Extents.
- Reworked later so the part is never lost: see "Camera navigation" under M10.

### M2 — Geometry core ✅
- `core/Mesh.ts`: vertices/edges/faces with welding (0.001 mm), invariants and a
  `validate()` checker; `core/Model.ts`: transactions + snapshot undo/redo.
- `core/ops.ts`: segment insertion (welding, splitting at crossings, collinear
  overlap merging), automatic faces per plane via `core/planar.ts` (region finding
  with holes), face splitting, coplanar merge on erase, vertex healing, consistent
  face orientation (ground faces face down; closed shells face outward).
- Rendering (`viewport/ModelRenderer.ts`): front/back face colours, edges.
- Tested incl. a randomized 150-line stress test that checks every invariant.
- Perf note: ~13 ms/op average on a 2,500-face single plane; add a spatial index
  if real models get slow.

### M3 — Inference + first drawing tools ✅
- `inference/InferenceEngine.ts` (tested): endpoint, midpoint, origin, on-edge,
  red/green/blue axis from the start point, on-face, on world axis, free point;
  hides geometry behind faces; line and plane locks.
- Arrow-key axis locks, Shift locks the current inference.
- 2D overlay for rubber bands, markers and tooltips.
- **Line** (chains, ends on closing a face, typed lengths, click-drag-release) and
  **Rectangle** (on faces or axis planes, typed "w, h").
- Edit menu + Ctrl+Z / Ctrl+Y.
- Intersection inference: edge × edge and edge through face (black ✕).
- Locked lines (arrows / Shift) stop exactly where they meet a hovered edge or face.
- Parallel/perpendicular (magenta) inference and "From Point" tracking came with the
  mirror task (see M10 → Mirror and drawing gaps).

### M4 — Core editing ✅
- **Select**: click / double-click (neighbours) / triple-click (connected),
  window (left→right) and crossing (right→left) boxes, Ctrl add, Shift toggle,
  Ctrl+Shift remove, Esc clears, Ctrl+A / Ctrl+T, Delete erases.
- **Eraser**: click or drag over edges; Shift hides, Ctrl softens, Ctrl+Shift unsoftens.
- **Push/Pull** (`core/pushpull.ts`, tested with signed-volume checks): extrude free
  faces, stretch boxes, pockets, bosses, notches, faces with holes; Ctrl keeps the
  original face; typed distance; re-type right after to change it; double-click repeats.
- **Move/Copy** (Ctrl tap toggles copy), arrays `x5` / `/5`; from/to alignment: click 1 snaps the from point on
  the part, click 2 the to point, move = to − from exactly; the moving geometry is left out of snapping
  (`InferenceEngine.exclude` with a `SnapExclusion`, not while copying); typed `25`, `10,20,5`, `[x,y,z]`; **Rotate** with
  protractor on face/axis plane, 15° snapping, typed angle, radial arrays.
- Live previews while dragging (`Model.beginPreview/showPreview/endPreview`).
- Moved geometry stretches neighbours, welds onto vertices it lands on, and
  non-planar faces fold into soft-edged triangles.
- Pushing a face down onto the far side of a solid punches a hole through (both
  for a fresh pocket and for deepening an existing one). While dragging, the face
  snaps into the plane of any parallel face in line with it ("On Face").
- After every push/pull a tidy pass joins vertices that landed on edges (no
  T-junctions), re-derives the faces of the planes involved (a face split by a slot
  becomes two faces) and removes edges left bounding nothing. Side faces only partly
  overlapping a neighbour cut just the overlap. Checked by a randomized test of
  hundreds of push/pull sequences (valid, watertight, no T-junctions).
- Drawing never auto-fills a region whose edges all already border two faces
  (e.g. the mouth of a through-hole), which would make non-manifold geometry.
- Known limits: moved/copied geometry doesn't split edges it crosses; pushing a face
  *past* the far side doesn't intersect it; drawing a shape across the mouth of a
  hole fills the part inside the shape (as SketchUp does).

### M5 — Curves & offset ✅
- Curves: edges of a circle/arc/polygon share a curve id (`core/Mesh.ts`), so they
  select and erase as one; circles/arcs remember their center for "Center" inference.
  Curves follow moves/rotations/copies and are dropped to plain edges when distorted.
- **Circle** (C, 24 sides) and **Polygon** (6 sides): on the face under the center or
  the ground; arrows stand it on an axis; type sides before clicking (or "Ns").
- **Arc** (A, 2-point with bulge): typed bulge or radius ("25r"), half-circle snap,
  "Ns" segments.
- **Offset** (F): offsets a face's loops in or out (mitred corners), circles stay
  circles; double-click repeats.
- Push/Pull of circles/arcs makes soft, smooth side edges; the renderer shades across
  smooth edges so cylinders and round holes look round.
- 3-point arc, Pie and tangent-arc inference came later (M10 → Mirror and drawing gaps).
- Not yet: offset of selected edges (only faces).

### M6a — Files, measuring, scale ✅
- **Files**: native `.su3d` (versioned JSON: geometry, guides, units, camera),
  validated on open. File menu: New, Open (Ctrl+O), Save (Ctrl+S, writes back to the
  same file where the browser allows), Save As (Ctrl+Shift+S). Title shows the file
  name and • for unsaved changes.
- **Autosave**: every change is kept in the browser (IndexedDB) and restored on
  reload; nothing leaves the browser.
- **Guides** (part of the model, undoable, saved): dashed infinite lines and points,
  snappable ("On Guide", "Guide Point", intersections with edges/guides). Eraser
  erases them; Edit → Delete Guides.
- **Tape Measure** (T): measure; from an edge makes a parallel guide line, from a
  point a guide point; typed distances; Ctrl = measure only.
- **Protractor**: guide line at an angle (15° snapping, typed angle).
- **Scale** (S): bounding-box grips (corner uniform, edge 2-axis, face 1-axis),
  typed factor / per-axis factors / size ("50mm"), Ctrl = about center. Circles stay
  circles under uniform scale.
- Shortcut change: Select None is Ctrl+Shift+A (browsers reserve Ctrl+T / Ctrl+N).

### M6b — Groups & components ✅
- Model = root mesh + definitions; groups/components are instances (affine
  transform + definition). Groups are unique; component copies share their
  definition (editing one updates all, live).
- Make Group (Ctrl+G), Make Component (G), Explode, Close Group (Esc). Double-click
  a group to edit it: its geometry moves into world coordinates while open, so all
  tools work unchanged; everything outside is drawn faded. Clicking outside closes it.
- Move/Rotate/Scale/Copy/arrays and Eraser/Delete work on groups as wholes; the
  Select tool picks groups (blue bounding box), including in window/crossing boxes.
- Snapping sees all geometry (everything outside the open group is copied into a
  world-space snap mesh), so you can align to other groups.
- File format v2 (definitions + instances); v1 files still open. Undo works across
  entering/leaving groups. Saved files always have groups closed; unused
  definitions are dropped.
- Fix: axes pointing at the viewer (blue in Top view) no longer capture the cursor.
- Mirrored placements (negative determinant) came with the Mirror tool (M10).
- Outliner, component naming and Make Unique came later (M10, below).

### M7 — STL import/export ✅
- **Export** (File → Export STL…, Ctrl+E): binary or ASCII, mm or inches, whole
  model or selection; groups/components placed correctly. A printability report per
  part (watertight ✓ with volume, or open edges / tangled edges / reversed faces),
  "Fix reversed faces" (makes each shell consistent and outward), and "Show
  problems" (open edges outlined in red).
- **Import** (File → Import STL…): binary/ASCII, asks the file's units, imports into
  a group. Welds points, merges coplanar triangles into real faces (a cube is 6
  faces; holes stay holes), softens edges between facets under 20°. A 40k-triangle
  STL imports in ~1 s.
- **Performance** for big parts: the model caches each mesh's serialized form so
  undo/previews only reload what changed; snapping caches world copies of
  everything outside the edited group per epoch (5 ms instead of 230 ms after an
  edit) and skips parts far from the cursor; ~10 ms per hover over a 20k-face part.
- 3MF export came in M10. Open-edge repair came in M9b (Solid Inspector).

### M8 — Follow Me ✅
- **Follow Me** (`W`; SketchUp has no default key; toolbar + Tools menu; `core/followme.ts` geometry,
  `solids/sweep.ts` merging, `tools/FollowMeTool.ts`): click the profile face, then the path. One edge
  picks its whole curve (circle/arc) or the unambiguous chain of loose edges it starts; Alt+click a face
  follows its outer loop; Shift+click a straight edge revolves around it (typed angle `90`, segments `12s`,
  default 360° / 24; re-typing right after redoes it). Pre-selected path (edges, or one face = its
  outline) then click the profile. Live preview while hovering (cached per candidate). Ctrl tap: Auto /
  Add / Cut. One undo step; works in an open group (active mesh, world coordinates).
- Geometry: one cross-section per path vertex. Open path: starts at the end nearest the profile, the
  first section is the profile itself, each next one is carried along the segment onto the mitre plane
  (bisector) at the next vertex; the end cap lies in the profile's plane turned as the path turned (one
  straight edge = a plain extrusion). Closed path: starts at the vertex nearest the profile; the profile is
  slid onto that vertex's mitre plane along the path edge it crosses most squarely (a chamfer profile at a
  box corner keeps its size). Revolve = the profile rotated in equal steps. Sections are joined into
  triangles and rebuilt with `buildFromTriangles` (welded, coplanar merged); edges along curved path
  parts or curved profile parts are soft + smooth. Straight-through points are dropped first.
- Refused with a plain message (nothing changes): profile lying along the path, path doubling back,
  profile too big for a bend (a section point would move backwards = the sweep folds over), revolve
  profile crossing the axis or lying flat around it, results that don't rebuild as a clean solid.
- Merging (Manifold, `booleanMeshTriangles`): a profile that is a face of a closed solid merges when the
  sweep leaves the solid and cuts when it goes in (probe just past the profile); the cutter then starts
  0.05 mm outside the face so no skin is left. A loose profile whose sweep overlaps closed solids in the
  same context merges with them, or cuts them when the profile itself starts inside one (a groove). Solid
  meshes touched are rebuilt from triangles (curve ids lost, soft edges kept). The profile is used up; the
  path's loose edges stay; a loose face bounded only by the path (the disc of a drawn circle) is used up.
- Tests (`solids/sweep.test.ts`): box, mitred L (= area × centre-line), torus (Pappus on the polygons),
  washer by circle path and by axis, cylinder, cone, partial revolve, tube (profile with a hole), boss
  merge, pocket cut, cylinder groove cut / ring add, box chamfer by face outline, free sweep beside a
  solid, undo, open group, STL round trip, 300 random sweeps/revolves, 40 random bosses/pockets/grooves.
  Browser-checked: rectangle + Circle-tool path → ring (STL volume = analytic), Alt+click chamfer + undo.
- Not yet: variable-section sweeps (scaling along the path), twist, sweeping several faces at once,
  helix sweeps (threads have their own tool, see M10 Threads), drag-along-the-path partial sweeps (SketchUp's drag mode; here the whole chain is used),
  keeping curve ids on caps, profile edges that are split by other geometry while drawing (the profile
  is whatever face the drawing made). Loose path edges that end up lying on the result's faces stay
  loose lines there; they don't split those faces.

### M9 — Solid tools ✅
**Part 1 (M9a) ✅ — Manifold + Union / Subtract / Intersect**
- `manifold-3d` 4.0.0 (Apache-2.0, pinned, the only new dependency; licence in NOTICE and
  served at `/licenses/`). `src/solids/manifold.ts` loads it with a dynamic import on first
  use: startup bundle +10 kB (+3 kB gzip, our own tool code); the kernel is a separate
  47 kB JS chunk (15 kB gzip) + 602 kB WASM (229 kB gzip), fetched from the app's own
  assets (works offline, no CDN).
- Bridge (`src/solids/booleans.ts`, no three.js): each body's faces (nested groups
  included) are triangulated in world space and passed to Manifold in double precision
  (`Mesh64`); the result comes back through the STL-import path (`buildFromTriangles`:
  weld, merge coplanar triangles into faces, soften facet edges under 20°). Curves stay
  faceted (no curve info on results).
- Precision: Manifold runs with precision = TOL (0.001 mm) relative to the model's size, so
  near-coplanar faces and slivers thinner than the weld tolerance collapse in the kernel
  instead of producing degenerate faces when welded here. A result that still doesn't
  rebuild as a clean solid is refused and nothing changes.
- Tools: Union (U), Subtract (B), Intersect (I) in the Tools menu: click the first body,
  then the second; Subtract = second cut from the first. Union/Intersect act at once on a
  selection of 2+ groups. Result = new group named after the first operand; originals
  removed unless Keep Originals (Ctrl tap / Tools menu). One undo step (`scope: 'all'`).
- Non-solid inputs are refused with a message naming the part and its problem (open edges,
  edges shared by 3+ faces, reversed faces) and a "Show problems" button; nothing is
  repaired automatically.
- Tested (Node + Manifold WASM): through-hole, coplanar through-hole, blind pocket,
  face-touching union, coplanar-top union, 24-sided crossing cylinders (union = A+B−I,
  subtract = A−I), hollow (nested shells), nested groups, sub-TOL slivers, empty
  intersect, keep originals + undo, refusal, inside an open group, STL round trip.
  Browser-checked: box − cylinder via clicks, STL volume exact.
- Colours (added later, see M10 Colours): result faces keep their operand's colour; a painted
  cutter colours the walls it cuts, an unpainted one leaves them in the target's colour. Otherwise results
  only inherit the first operand's name; a component operand's result is a plain group; edges shared by 4 faces (two
  bodies touching along an edge inside one group) are refused by Manifold; no toolbar
  buttons (the toolbar already wraps at 1280 px).
- The build prints one expected warning: `manifold.js` imports `node:module` for its Node
  code path, which Vite stubs out for the browser (not used there).

**Part 2 (M9b) ✅ — Solid Inspector, Intersect Faces, Trim / Split / Outer Shell**
- **Solid Inspector** (Tools menu; `core/inspect.ts`, UI in `app/InspectorController.ts`):
  per selected group/component (nested groups listed separately), or the open group, it
  reports open edges traced into holes (flat or not), edges shared by 3/5… faces (tangled),
  by 4/6… faces (two bodies touching along an edge), reversed faces, internal faces (all
  edges shared by 3+ faces), stray faces (fins on a solid, loose sheets inside/next to it),
  loose edges, tiny faces (area ≤ TOL² or thinner than TOL), vertex pairs closer than the
  weld distance (default 0.01 mm, editable) and self-intersecting face pairs. Safe fixes,
  each one undo step (`scope: 'all'`): close flat holes (nested flat loops become a face
  with holes, facing outward), fix reversed faces (M7's `orientFaces`), delete loose edges /
  internal / stray faces, weld near vertices (faces bent off their plane are split into
  triangles with soft diagonals), and Fix all (in that order, orienting before closing
  holes); it then says what's left ("Not fixed: …"). Fixes on a component change all copies.
  Show problems marks them in colour. The body itself is never called stray: without a
  closed part, the largest piece is the body.
- **Printability:** a solid gets a thinnest-wall estimate (rays from each triangle's centre
  straight inward to where they leave the material; flagged under 0.8 mm). Skipped above
  20k triangles. Thin spots between sample points can be missed.
- **Intersect Faces** (Edit menu; `core/intersect.ts`): face/face intersection in world
  space (plane–plane line clipped against both polygons, holes included, outlines counted
  as inside so a box standing on a plate imprints its footprint), then edges inserted with
  `insertSegment` (splits crossed edges, so no T-junctions) and only the planes of existing
  faces rebuilt (no new faces in empty regions: a cut loop round a body gets no
  cross-section face). With Model = selection against everything, With Selection = only
  selected things with each other, With Context = selection against the loose geometry
  around it. Edges go into the current context (like SketchUp) and into the selected
  groups (so both sides can be split); unselected groups are only cutters.
- **Trim, Split, Outer Shell** (Tools menu, no default shortcuts; `solidOperation` in
  `solids/booleans.ts`): Trim = second − first, the first (cutter) stays; Split = A − B,
  B − A and A ∩ B as three groups (empty ones skipped); Outer Shell = union keeping only
  outward shells not enclosed by another (drops voids and bodies inside them; works on one
  group too). Union/Intersect/Outer Shell act on a selection at once, Split on exactly two.
- Tests: inspector detection + each fix before/after (`validate()`, watertight, volume),
  Intersect Faces (both groups cut, plate footprint, context vs model, open group, undo,
  no T-junctions), Trim/Split/Outer Shell volumes, and a seeded random stress of 80 box /
  cylinder pairs × 6 operations (all valid, watertight, union = A + B − I etc.) plus 12
  successive drillings. Browser-checked: inspector + fix all + undo, Intersect with Model,
  Trim by clicking, Split and Outer Shell on selections.
- Limits: coplanar overlapping faces aren't intersected; Intersect Faces on a component
  edits its definition (all copies); holes that aren't flat (or whose outline branches) are
  reported, not filled; self-intersections are reported, not fixed (Intersect Faces +
  delete, or Outer Shell); weld doesn't close gaps between a vertex and an edge (T-gaps);
  the wall estimate is per-sample; results still have no colours/materials.

### M10 — Polish
- Dimensions and text labels, tags (layers). Outliner ✅ (see below).
- Face styles: shaded, X-ray, hidden line, back-edges.
- 3MF export/import with colours ✅ (see below). OBJ export not yet.
- Fillet/chamfer helpers ✅ (see below).
- Print helpers ✅ (see below).
- Threads ✅ (see below).

#### Fillet and Chamfer ✅
- **Fillet** (`K`) and **Chamfer** (`Shift+K`) (no SketchUp defaults; toolbar + Tools menu;
  `solids/fillet.ts`, `tools/EdgeTreatmentTool.ts`). Targets: hovered edge / face (its sharp edges) /
  group (all its sharp edges of its definition), or the selection (edges, faces' edges, groups) applied
  with Enter or a typed value. Typed size with the units parser, `Ns` segments for fillets (default 8),
  live preview (cached per target and value), re-typing right after redoes it. One undo step (scope all
  when a group's definition is changed); works in an open group.
- Geometry (Manifold, lazy WASM as for M9): each edge between planar faces F1/F2 gets a prism whose
  section is the setback triangle (chamfer: distance d along both faces) or the region between the edge
  and a circular arc tangent to both faces (fillet: setback r/tan(α/2), any angle α). Convex edges:
  the prism is subtracted; concave edges: added. Prisms reach 0.05 mm (or size/4) past the faces so no
  skin is left. Each prism ends on the plane of the face the edge runs into (projected along the edge,
  plus the lead into air when cutting / into material when adding, exact otherwise, so a fillet into a
  wall stops flat against it); if that face only glances off (< 30° across, e.g. the first facet of an
  earlier fillet) it stops square at the vertex. Several picked edges at a vertex: prisms overlap, so
  chamfers meet in a **mitre** (bevel faces run on until they meet) and fillets meet like mitred
  mouldings. Exactly three filleted edges at a three-face corner (all convex or all concave) also get the
  **rolling-ball corner**: (corner block − hull of a spherical triangle patch whose sides match the edge
  arcs), cut or added. Result rebuilt via `buildFromTriangles`; rounding edges (along the fillet axes
  and on the balls) are made soft + smooth, edges along previously soft edges stay soft.
- Size check before anything runs: every face next to a picked edge is inset by the setbacks (picked
  edges) and checked that no inset edge turns over and no inset edges cross; refused with the largest
  size that fits (bisection). Manifold guarantees a closed solid, so too-large sizes can't produce
  self-intersections; the check is about sensible geometry.
- Tests (`solids/fillet.test.ts`): single 90° edge chamfer (0.5·d²·L) and fillet ((1−π/4)·r²·L on the
  polygon), non-90° prism edge, concave L edge (fillet + chamfer), fillet into a wall, two edges at a
  corner (mitre: −d³/3 overlap), top-face chain, all 12 box edges chamfered (abc − 2d²(a+b+c) + 6d³) and
  filleted (rounded-box formula), pocket with concave ball corners (half a rounded box), cylinder rim
  (Pappus on the mitred polygon), an edge ending where a fillet starts, size refusal with max, free/open
  edges, undo/redo, selected group and open group, STL export volume, 60 random prisms/picks.
  Browser-checked: drawn box, hover/click fillet, type `4mm, 12s` to redo, chamfer, too-large message,
  STL export volume = model volume, all 12 edges with ball corners.
- Not yet: **variable radius** fillets, **face blends** (fillets between curved surfaces / setback
  blends where fillets of different sizes meet), corner patches where 4+ edges or mixed convex/concave
  edges meet (they meet as the prisms intersect), chamfer corner caps (mitre only), different distances
  on the two faces, edges between curved (soft) surfaces as one curve (each facet edge is its own
  prism), keeping curve ids / colours on the rebuilt solid. Checks don't look for the rounding hitting
  other features of the part away from the two faces (Manifold keeps it a valid solid, but it may cut
  into them). A component's definition changes for all its copies.

#### Mirror and drawing gaps ✅
- **Mirror** (`Shift+M`, `tools/MirrorTool.ts`, `core/mirror.ts`): mirrors the selection (loose geometry
  in the edit context, groups, components) in a plane: a hovered face's plane, an axis plane through the
  origin (→ ← ↑), or three points. Copy by default, Ctrl tap = in place; live preview; typed offset of the
  plane along its normal (re-typing right after redoes it). `Transform.mirror` (det −1).
- **Flip Along** (Edit menu, `Alt+X/Y/Z`; `Alt+Shift+…` = the group's own axes through its own box
  centre): in place through the centre of the selection's bounding box.
- Orientation: loose faces moved as a whole are re-wound whenever the map turns their normal inside out
  (`transformVertices`: mirrors and negative Scale factors, now allowed when typed); `Mesh.applyTransform`
  reverses loops for mirroring transforms (entering/leaving a mirrored group, so push/pull etc. inside work).
  Mirrored instances keep a negative-determinant transform; the renderer, STL export (`modelTriangles`),
  booleans and wall checks reverse triangles for them; snapping copies and explode use mirrored normals.
  `.su3d` stores the 12 numbers unchanged, so no format bump. A mirror *copy* of loose geometry removes
  coincident opposite faces on the mirror plane and merges coplanar faces across the seam, so a half part
  mirrored about its cut face becomes one closed solid.
- **Arc 3pt** (`Shift+A`): start, point on arc, end (`arcThroughPoints`); `25r` fixes the radius (circle
  through the first two points on the cursor's side), `Ns` segments; stores the centre (Center inference).
  **Pie** (toolbar): centre, start (radius), swing (15° snaps, typed degrees); arc + radii → sector face.
  **Tangent arc**: the 2-point Arc started at the free end of a single edge snaps its bulge to the tangent
  arc (`tangentBulge`); Arc 3pt started there snaps its end onto the circle through the first two points
  that leaves the start tangent (`tangentCircleCenter`, only when it runs on forward). Both use
  `endTangent` (an arc's true tangent from its stored centre, else the edge's direction).
- **Line tangent**: a line started where an arc ends (free end, or where it meets other edges) gets a
  cyan *Tangent to Arc* inference forward along the arc's tangent (`curveTangents`): exact from a stored
  centre, otherwise fitted for curves with no centre (imported STL rims, curves distorted by a scale): a
  chain v→w→x→y of visible edges turning gently (≤ 36°), evenly (within 1.5×), one way and in one plane,
  not carrying on through v, gives the tangent of the circle through its last three points (same tier as magenta, `↓`/Shift lock it); when that tangent is an
  axis, the axis inference adds "Tangent to Arc". Snap copies of groups now keep curve ids, so this and
  centre inference work on arcs inside groups.
- **Inference**: the engine remembers the last edge hovered and the last two points hovered. With a start
  point it offers lines parallel to that edge and perpendicular to it (in the edge's faces' planes and the
  drawing plane), magenta, after points / edges / axes and before faces; `↓` (or Shift) locks it. "From
  Point": dotted axis lines through tracked points (over a face only those in its plane), and an axis from
  the start stops where it lines up with a tracked point. Hidden-behind-face rule applies to all of them.
- Tests: `core/mirror.test.ts` (box, L-prism, half part joined, cylinder centres, negative scale, undo/redo,
  component STL volume + binary round trip, nested group/explode, editing inside a mirrored group,
  Flip Along world/own, `.su3d` round trip), `solids/mirror.test.ts` (half faucet ring + mirror copy +
  Union = one watertight solid of twice the volume; Subtract with a mirrored tool), curves (3-point arc,
  typed radius centre, pie face, tangent bulge), inference (parallel, perpendicular, priorities, hidden,
  ↓ lock, From Point incl. over faces and hidden points). Browser-checked: half ring → Mirror (→) → Union →
  STL export volume exact; magenta parallel/perpendicular, From Point, 3-point arc + Center inference.
- Not yet: mirrored copies don't intersect geometry they overlap (only exact seam faces cancel);
  perpendicular offers only the edge's face planes and the drawing plane (not every direction); the
  reference edge / tracked points are taken immediately on hover (no pause needed) and kept until
  replaced; fitted (imported) curves need at least 3 segments and an even turn, so an arc of 2 segments
  or one with uneven facets gives no tangent, and an ellipse gives the local circle's tangent; arc tools
  use tangents only at free ends; Flip Along on several groups with "own axes" flips each about its own centre.

#### Print helpers ✅
- **Print menu** (`app/PrintController.ts`): Offset Faces (tool), Offset Solid…, Shell / Hollow…, Wall
  Thickness Check…, Overhang Check…, Clear Print Overlays. Settings last for the session only; nothing is
  written to the `.su3d` format (unchanged, so old and new files open in both). Check overlays
  (`viewport/PrintOverlay.ts`, red thin walls / orange overhangs, plus a line at the thinnest wall) clear
  when the model changes.
- **Offset Faces** (`core/offsetFaces.ts`, `tools/OffsetFacesTool.ts`): each corner of the moved faces is
  solved so every moved face's plane shifts by d while every neighbouring face keeps its plane (smallest
  move satisfying n·x = d / 0, rows orthogonalized; disagreeing rows = refused, e.g. a cone tip or half a
  split flat face). No new faces, face ids kept, circle curve info refitted (a bore keeps its center and
  gets the new radius). Hover picks a face plus everything joined across soft edges. Sign follows the face
  normal (push/pull convention): negative widens a hole. Refuses edges turning over, faces flipping,
  corners meeting, corners moving > 20·d.
- **Offset Solid / Shell** (`solids/printOffset.ts`, Manifold): grow = Minkowski sum with a ball,
  shrink = Minkowski difference (true offsets: faces move by d, grown convex edges/corners rounded with
  radius d, shrunk convex corners stay sharp). Ball faceting ≤ 0.01 mm (or 2% of d), 8..32 segments.
  Shell = body − (body shrunk by the wall), optional drain hole straight down under the void's floor.
  Results are new groups (original removed unless kept), checked watertight + valid. Refused: not a
  solid, d = 0, shrinking to nothing, wall ≥ half the smallest bounding-box size.
  Speed: Manifold's Minkowski on non-convex parts runs per triangle: ~0.1 s for a box, ~0.8 s for a
  plate with a 48-segment bore, ~12 s for an 8k-triangle part; the status bar says how long it took.
- **Wall thickness** (`core/printChecks.ts`): triangles split into patches about the threshold across
  (coarser if over 120k samples); from each patch center a ray goes straight in (against the normal) to
  the first face it leaves through (BVH, flat arrays). ~0.3 s for a 46k-triangle part (68k rays, Node).
- **Overhangs**: overhang angle = asin(−n·up); faces beyond the limit need support unless flat on the
  bed (within ~1° of flat at the lowest level). Ranking of the six axis orientations: least support area,
  ties (within 1% of the surface) by most bed area; also counts separate flat faces on the bed.
- Tests: `solids/printOffset.test.ts` (box grow vs Steiner formula, exact box shrink, 24-gon cylinder vs
  Steiner from its own edges/dihedrals, plate bore widening by shrinking, refusals, undo/redo, shell =
  outer − inner exactly, cylinder shell + drain hole, drain hole under a U-shaped void, too-thick wall),
  `core/offsetFaces.test.ts` (box top, bore widened exactly with refitted radius, refusals, undo/redo),
  `core/printChecks.test.ts` (plate, tube, 46k-triangle timing, box/bridge/pyramids, Γ-shape best
  orientation). Browser-checked (headless, plate with a bore + a bridge): Offset Faces −0.5 then retyped
  −0.8, wall check flags the 1.24 mm web red, overhang check shades the span underside (288 mm²) and
  suggests flipping it, Offset Solid +0.2, Shell 1.5 mm with drain hole (watertight), refusal, undo.
- Not yet: **support generation**, **tolerance compensation by feature type** (e.g. holes +x, pegs −y
  automatically), sharp (mitred) outward offsets, offsetting faces of a group without opening it,
  orientations other than the six axes (or rotating the part for you), wall check in a Web Worker,
  bridging-aware overhangs (short bridges flagged like any overhang), heat-map colours by thickness.
  The wall check measures straight through along the normal only (a thin fin seen edge-on reads as
  thick), and the drain hole only goes straight down (−Z).

#### Threads ✅
- **Thread** (`J`, no SketchUp default; toolbar + Tools menu, **Tools → Thread Options…** for a form;
  `solids/thread.ts`, `tools/ThreadTool.ts`, agent tool `add_thread`). Real helical ISO metric threads:
  presets M3–M24 coarse (ISO 261 pitches) plus M10 fine (1.25 / 1 / 0.75) and custom diameter × pitch;
  right-hand default, left-hand option. Pick a round hole's wall or rim edge (or a round boss/rod for an
  external thread): hover + click, or select + Enter. The axis, diameter, depth and which ends are open
  are recognised from the faceted wall (smooth patch of faces bending < 35°, normals square to one axis,
  Kåsa circle fit, all the way round, band fully covered). The size defaults to the preset matching the
  hole/boss; typed options: `8` (M8 coarse), `10x1.25`, `0.15c` (clearance), `12L` / `full` (length), `0.5ch` (lead-in
  chamfer), `1ro` (runout), `lh` / `rh`, `48s` (segments per turn). One undo step `Thread M10x1.5`.
- Profile (ISO 68-1 basic, 60°): internal major D, minor D1 = D − 1.0825·P (crest flat P/4, root flat
  P/8); external major d, minor d3 = d − 1.2269·P (crest flat P/8, root radius H/6 in 8 segments).
  **Print clearance** (default 0.2 mm radial) moves the whole profile outward for internal threads and
  inward for external ones, so a printed bolt and nut both made here fit (M10: hole 10.4 / 8.776, bolt
  9.6 / 7.760).
- Geometry: the threaded surface is a height field r(u), u = z − h·P·θ/2π, meshed on a helical grid
  (32 columns per turn × one row per profile corner), faded to a plain cylinder a few pitches past both
  ends and closed by cones to the axis, then trimmed flat by Manifold. Internal: the hole is filled over
  the thread length (so a too-wide hole is re-bored) and the threaded cutter subtracted, plus a 45°
  countersink for the lead-in; external: the boss is cut away over the length and the threaded rod
  (chamfered at the tip) added. Thread ends: through ends run 1 pitch into air; an end inside the
  material stops flat (or fades out over the runout). Kernel needle slivers where the flat ends cut the
  grid are removed by splitting their neighbour (`withoutSlivers`) before `buildFromTriangles`. M10×1.5
  over 20 mm: ~3.9k triangles, ~0.2 s in Node.
- Refused with a reason: not a full round straight wall, start at a closed end (blind floor / shoulder),
  length > depth, shorter than 2 pitches, wall under 0.8 mm around the internal thread (Manifold probe),
  core under 1 mm, chamfers over half the length.
- Tests (`solids/thread.test.ts`): ISO diameters and profile (flat widths, 60° flanks, root arc tangent),
  presets and typed input, hole/boss recognition (through/blind/boss, rim edge end), M10 and M6 internal
  and M10 external volume vs π·mean(r²)·L (N-gon corrected, < 0.5 %), STL round trip, printed bolt ∩ nut
  = 0 with 0.2 clearance and > 0 for an oversize or left-hand bolt, left = mirror volume, partial length
  with chamfer + runout (rest of the bore untouched), blind hole, refusals, undo/redo, `add_thread`
  (result, args, access gating).
- Not yet: cosmetic threads (a label only, no geometry), tapered (pipe) threads, inch/UNC presets,
  multi-start threads, threads on holes inside closed groups without opening them, tolerance classes
  (6H/6g) beyond the single clearance value.

#### Agent access (MCP) ✅
- `mcp/server.mjs` (stdio MCP, SDK pinned) + `mcp/bridge.mjs` (WebSocket on 127.0.0.1:5180; first
  process is the hub, later ones relay through it; token file in the OS temp folder handed to the page
  by a dev-only Vite middleware; Origin and loopback Host checks). The page side `src/agent/`
  is lazy-loaded once Agent access is on (Off / Read only / Read + edit, localStorage, default Off).
  29 tools from `mcp/catalog.mjs`, handlers on Model/Selection, each edit one `Agent: <tool>` undo step.
  (Moved to `packages/mcp/` for the hosted app, below.) See docs/mcp.md.
- Not yet: file open/save, STL import, print helpers, Solid Inspector fixes, Intersect Faces and guides
  for agents; per-session identity in the Agent log; screenshots including the 2D overlay.

#### Agent access for the hosted app ✅
- The MCP server is the standalone package `shapeup3d-mcp` (`packages/mcp/`, MIT, node >= 20), bundled
  to one file with no runtime dependencies (`npm run pack:mcp`; ~100 kB tarball). Not published yet.
  The repo's `.mcp.json` runs the same source via `mcp/server.mjs`.
- Hosted pages pair instead of reading the token file: an 8-char Crockford code per bridge start (stderr,
  `pairing_info` tool, `get_status`), typed into **Agent > Connect to local agent** (port remembered,
  code never); 5 wrong codes lock for 60 s; one page at a time. Origin allowlist: `HOSTED_ORIGINS`
  (placeholder until deploy) + the dev server + `--allow-origin` / `SHAPEUP_ORIGINS`. Protocol number in
  hello/welcome = package major version; mismatches say what to update.
- Production builds now include Agent access (lazy chunk, Off by default; `VITE_AGENT_BRIDGE=0` drops it).
- To do at deploy: set `HOSTED_ORIGINS`, publish the package. Not tested: Chrome/Firefox/Safari from a
  real https origin (Edge tested from another local origin). Future: a VPS relay or WebMCP (docs/mcp.md).

#### Camera navigation ✅
- Problem (measured, docs/camera.md): pivots on far ground (up to 50 × the focus distance) or
  empty space flung the part off screen, zoom toward the horizon put it behind the camera, far
  grab points made pans overshoot, and a drifting focus distance broke later views and near clipping.
- `viewport/pivot.ts` (pure): Orbit Around Auto / Selection / Cursor / Model Centre
  (localStorage). Pivots are always on the model and on screen when possible, and locked per drag.
  Alt+middle-click / double-click the wheel sets a pivot. Zoom goes to the cursor's geometry, else
  the rule's point. Pan grabs near-model points only.
- `CameraController`: fixed orbit speed per pixel; zoom-out limit 40 × model radius (eased); pan
  keeps 48 px of the model's box on screen (resistance); `guarded()` backstop for every move;
  `lostReason()` (offscreen / behind / far / tiny / clipped) drives a non-blocking "Press Shift+Z"
  hint; the focus distance follows zooms; near plane never past the model; standard views turn
  around the selection/model and frame it if needed; Home = framed iso.
- `Navigator.ts` (pivot marker, status text, hint), `ViewCube.ts` (click a face / drag to orbit,
  X/Y/Z triad; hit-tested by InputRouter so it only takes clicks on the cube).
- Tests: every pivot rule, limits, lost reasons, clipping 5 mm to 5 m, cube faces, randomized
  orbit/zoom/pan stress test (3 sizes × 3 rules × 2 projections × 400 steps); headless browser check.
- Not yet: orbit damping, touchpad gestures, clicking the cube's edges/corners for in-between views.

### Release
- Name: ShapeUp3d ✅. README with screenshots, contribution guide, GitHub repo,
  CI (tests + build), deploy.

---

#### Colours (Paint Bucket) ✅
- Data (`core/materials.ts`, `core/paint.ts`): a material = palette colour × finish, id `red` (matte) or
  `red:satin`; 32 filament-like colours. `Face.material` (front side only; the back keeps the back colour,
  no "paint both sides" yet) and `Instance.material`; null/unset = default look. Edges have no colour.
- Rules (SketchUp's): a face's own colour wins, else the innermost painted instance around it, else default.
  Clicking a group/component from outside sets the instance colour (copies of a component can differ);
  inside, faces are painted, and component copies share them. Explode moves the instance colour onto the
  unpainted faces; Make Group/Component, copies, Move/Rotate/Scale/Mirror keep colours.
- Through edits: splits keep the colour on both parts (`rebuildPlane` covers carry it); push/pull caps and
  sides take the pushed face's; Eraser merges take the larger face's; push/pull's automatic coplanar merges
  only join same-colour faces. Kernel results (booleans, Fillet/Chamfer, Thread, Follow Me merge, Offset
  Solid, Shell) go through `core/paintTransfer.ts`: each result triangle takes the colour of the source face
  it lies on, `buildFromTriangles` only merges same-colour triangles, and new faces (roundings, thread flanks,
  offset walls) take the neighbour they share most edge with, else the body's main colour. Geometric
  matching instead of Manifold faceIDs: one mechanism for every kernel tool, and it costs nothing when
  nothing is painted.
- File format 3: an optional material id at the end of face and instance rows; v1/v2 files open unchanged;
  unknown ids load as default with a status-bar warning.
- Renderer: per-vertex colours (no extra draw calls per colour), triangles sorted into a matte (Lambert)
  and a satin (Phong, soft highlight) draw group. Selected faces get blue/white stripes so selection reads on
  every colour. 40k-triangle sphere (swiftshader, headless): buffer rebuild 104 ms vs 72 ms before, frame
  time unchanged (~0.2 ms, noise level).
- Tool: `Shift+B` (B is Subtract; plain X starts a Measurements array count). Colours panel with 32
  swatches, Matte/Satin, Clear, Pick (eyedropper; also Alt+click), Paint Selection, used-colours legend.
  Hover tints the target with the current colour.
- Agent: `paint`, `list_palette`; materials in `get_selection`, `get_model_summary`, `get_geometry`.
- 3MF prep: `io/materialsForExport.ts` (per-object welded triangles + per-triangle material index +
  basematerials list); mapping and slicer notes in docs/3mf-colours.md.

#### 3MF export / import ✅
- File → Export 3MF… / Import 3MF… (`io/threemf.ts`, `io/zip.ts`, UI in `app/StlController.ts`). Own tiny
  zip writer/reader (stored or `deflate-raw` via the platform's CompressionStream), no dependency.
- One object per top-level group/component, named; a body with nested groups is a components object with
  one mesh object per nested mesh (each closed mesh stays a clean solid). World millimetres, no transforms.
  Triangles are the faces' own welded triangulation (same as the booleans feed Manifold); tests check every
  part is closed and that Manifold accepts it. Hidden instances (an optional `hidden` flag, for the outliner)
  are left out; locked ones are exported. Options: whole model / selection (or the group being edited).
- Colours: default a Materials-extension `m:colorgroup` (Bambu Studio 2.4's importer registers it; it ignores
  basematerials) plus a parallel named `basematerials` group nothing references, so names/finishes survive
  our own import; option "Base materials" points triangles at the named group instead. Unpainted faces get
  "Default" (#F4F4F2) only when something is painted; an unpainted model has no materials.
- Import: one group per build item (nested groups per part), transforms/units/mirroring applied, colours
  exact for our files, nearest swatch otherwise. Component sharing is not recreated.

#### Outliner and components ✅
- **Outliner** (Window → Outliner; `app/OutlinerPanel.ts`, tree logic in `core/outliner.ts`): docked beside the
  view (right by default, ⇄ or the Window menu docks it left; open/side remembered in localStorage, closed by
  default). Tree of groups/components with expand/collapse; the Model row closes open groups. Click selects
  (Ctrl toggles, Shift adds a sibling range); clicking a nested row opens its parent group first, because the
  Selection only holds the edit context's entities. Tree and view share the one Selection, so they stay in sync.
  Double-click opens for editing; **F2** (anywhere) renames inline; eye = hide, padlock = lock; drag a row onto
  another to move it into that group, onto Model to move it out (keeps its world position; refuses cycles).
- Labels as in SketchUp: a group shows its name; a component `instance name <Definition>` with `×N` copies.
  Renaming renames the **definition** (every copy follows); the details strip below the tree also edits the
  instance name, and has Make Unique, Explode, Make Group, Make Component. Edit menu has Make Unique too.
- **Make Unique**: the copy gets a copy of the definition named `Name #2`; on the copy that's open for editing
  the new definition takes over the open (world-coordinate) geometry. Groups are always unique already.
- **Hidden** instances are skipped by `Model.traverse` (drawing, snapping, picking, STL/3MF, printability) unless
  `includeHidden` (Outliner, colour legend) or on the edit path (an open group always shows). Box/Select All skip them.
- **Locked** instances: `Model.transact` compares every locked instance (placement, colour, existence) and its
  geometry, nested definitions included, before and after; a change throws `LockedError` and restores the model
  (previews just don't move it). So every tool, menu and agent edit is covered without per-tool checks; the tool
  manager and a window error handler show the message. Locked groups can't be opened. Rename/hide/lock/Make
  Unique pass `allowLocked`. Editing another copy of a component that has a locked copy is refused too.
- File format 4: instance rows may end with `[material or null, { name, hidden, locked }]` (only when set);
  1–3 open unchanged; malformed attributes are dropped on load.
- Agent: `list_outliner` (read), `rename`, `make_unique`, `set_visibility` (edit); nested items by `path`
  (instance ids from the top). Summary/selection report `instance_name`, `hidden`, `locked`.
- Not yet: Outliner filter/search, keyboard navigation of the tree, multi-row drag, hide/lock of loose
  geometry (tags/layers), SketchUp's "Hide rest of model" while editing.

#### Copy, Cut, Paste ✅
- Edit → Cut (`Ctrl+X`), Copy (`Ctrl+C`), Paste (`Ctrl+V`), Paste in Place (`Ctrl+Shift+V`), Paste as Unique
  (menu only). Core in `core/clipboard.ts`, browser side in `app/ClipboardController.ts`, placement in
  `tools/PasteTool.ts`.
- The payload: loose faces/edges in world coordinates (colours, soft/smooth/hidden flags, curves) plus the
  top-level groups/components and every definition they use, in their own coordinates, with the colour of
  each material id. Groups paste as deep copies; component copies share their definition when pasted into
  the document they came from (a `documentId` on the Model, new on New/Open), unless Paste as Unique. Into
  another document a component becomes a new definition there, and later pastes of the same one reuse it
  (same name and geometry). Unknown material ids map to the nearest swatch by colour.
- Clipboard: in-app, and on the system clipboard through the browser's own copy/paste events
  (`application/x-shapeup3d+json` plus a `text/plain` form starting `ShapeUp3d clipboard v1`), so two tabs
  can exchange geometry and a copy survives a reload. Keyboard shortcuts must not `preventDefault`, or those
  events never fire; the menu uses `execCommand('copy')` and `navigator.clipboard.readText()`. When the
  browser blocks either, the in-app clipboard is used silently; the newer of the two (`time`) wins.
  Pasted text is untrusted: size cap (20 MB), schema check, count caps (vertices/edges/faces/groups/
  definitions, nesting depth 32), coordinate bounds, cycle check, then each mesh is loaded and validated;
  anything off is refused with a status message.
- Paste hangs the content on the cursor by the low corner of its bounds (view centre when the cursor is
  off the view), as a live preview: click or Enter places it, Esc cancels, snapping, arrow-key locks and a
  typed distance work as in Move. Paste in Place is exact. One undo step each ("Paste", "Paste in Place",
  "Cut" = copy + erase; Copy isn't one). The pasted items become the selection, in the context being edited.
- Refused: cutting locked groups (status message), pasting into a locked context, or a shared component into
  itself. Hidden groups are neither copied nor cut, and Delete now skips them too. Nothing new in `.su3d`.
- Agent: `copy_selection` (read; allowed with read-only access), `cut_selection`, `paste` (offset, `at`,
  unique), sharing the app's clipboard; undo steps `Agent: cut_selection` / `Agent: paste`.

#### Dark / Light theme ✅
- Toolbar button at the far right (sun / moon / half-moon, `Shift+D`, also Window → Theme) cycles
  Dark → Light → Auto. Auto (the default) follows the OS `prefers-color-scheme`, live. The choice is in
  localStorage (`shapeup3d.theme`; anything else = Auto) and an inline script in `index.html` sets
  `<html data-theme>` before first paint. Logic in `ui/theme.ts`, button in `ui/ThemeButton.ts`.
- Light is the original look. Small AA tweaks to it: `--muted`, `--toggle-off`, `--warn-border` a touch
  darker, hidden Outliner rows at 66 % opacity (was 45 %).
- UI colours are CSS variables per theme at the top of `ui/styles.css`; no hard-coded UI colours below
  them. The 3D view's colours (background, grid, axes, loose edges, guides, tool ink, highlights,
  tooltip, view cube) are a palette in `viewport/viewTheme.ts` (`view`, read when drawing;
  `onViewPalette` updates three.js materials). Dark: slate gradient sky, lifted axis colours, light loose
  edges (edges bounding faces stay dark), light preview ink with a dark halo so it also reads on faces.
  Model colours (faces, paint, inference marker colours) don't change.
- Screenshots (the agent's `screenshot`) always render with the light view: flat `#f2f3f5` background,
  no overlay or view cube, as before. STL/3MF exports have no colours from the theme.
- Tests: `ui/theme.test.ts` (resolve/persist/fallback, WCAG AA for every text/background variable pair
  and the view palette in both themes); a headless Edge run checked toggle, reload, first paint, live
  OS switch and the screenshot rule.

## Deployment (VPS)

The app is static. Build locally, copy `dist/` to the server, serve with Caddy.

```bash
npm run build
scp -r dist/* user@YOUR_SERVER_IP:/var/www/shapeup3d/
```

Caddy (`/etc/caddy/Caddyfile`), IP-only over HTTP for now:

```
:80 {
    root * /var/www/shapeup3d
    file_server
    encode gzip zstd
    header /assets/* Cache-Control "public, max-age=31536000, immutable"
}
```

When a domain is added, replace `:80` with the domain name and Caddy will
obtain HTTPS certificates automatically (which also enables in-place file saving).

## Testing strategy

- **Unit tests** (Vitest) for `core/`, `ops/`, `units/`, `io/` — geometry
  correctness is the foundation; every op gets tests for normal and edge cases
  (coincident points, collinear edges, faces with holes, tolerance boundaries).
- **Round-trip tests** for file formats (save → load → equal; STL export → import → same volume).
- Manual checklists per milestone for tool feel in the browser.
