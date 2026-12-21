# ShapeUp3d

A free, open-source, browser-based 3D modeler in the spirit of SketchUp Make 2017,
built for designing parts for 3D printing. Runs entirely in your browser — no
accounts, nothing stored on a server.

> Early development. See [PLAN.md](PLAN.md) for the roadmap.

## Development

Requires Node.js 20+.

```bash
npm install
npm run dev        # start dev server at http://localhost:5173
npm test           # run unit tests
npm run build      # typecheck + production build into dist/
```

Background dev server (Windows): `Start-Process cmd -ArgumentList '/c','npm run dev -- --host 127.0.0.1 > dev-server.log 2>&1' -WindowStyle Hidden`; stop it with `Stop-Process -Id (Get-NetTCPConnection -LocalPort 5173 -State Listen).OwningProcess` (`dev-server.log` is gitignored).

## Agent access (MCP)

Coding agents working in this repo (Claude Code reads `.mcp.json`) can see the model you have open in the
dev server: the model, your selection, screenshots and printability. In Read + edit mode they can also
draw, push/pull, run booleans and so on, each as an undo step. Switch it on in the **Agent** menu
(Off / Read only / Read + edit; default Off). The status bar shows when an agent is connected, and the
Agent log lists its calls. Run `npm install` once after pulling.

For a hosted copy of the app, users run the bridge on their own machine instead: add it to the agent
(`claude mcp add shapeup3d -- npx -y shapeup3d-mcp`), ask the agent for the pairing code, and enter it in
**Agent > Connect to local agent**. The model stays on their computer. The package lives in
[packages/mcp](packages/mcp). Details: [docs/mcp.md](docs/mcp.md).

## Controls (so far)

- Middle-drag: orbit. An orange marker shows the pivot and the status bar names it. With
  Camera → Orbit Around: Auto (default) it's the selection's centre, else the part under the
  cursor, else the model centre (never empty space or far ground)
- Shift + middle-drag: pan
- Scroll: zoom toward the part under the cursor (over empty space: toward the model)
- Alt + middle-click: set the pivot there. Double-click the wheel: set it and center the view on it
- `O` Orbit, `H` Pan, `Z` Zoom, `Shift+Z` Zoom Extents, `Shift+F` Zoom Selection,
  `Home` iso view of the whole model, `Space` Select
- View cube (top right): click a face for that view, drag it to orbit
- Zooming out and panning stop before the model leaves the view. If it's lost anyway, a hint
  offers Shift+Z. Details: [docs/camera.md](docs/camera.md)
- Camera menu: standard views, perspective / parallel projection, Orbit Around, Show Pivot Marker
- `L` Line: click points; type a length (e.g. `25`, `3'6"`, `1.5m`) + Enter for exact lines.
  Arrow keys lock an axis (→ red, ← green, ↑ blue); hold Shift to lock the current inference.
  Hover an edge, then draw: a magenta line means *Parallel to Edge* / *Perpendicular to Edge*; `↓` locks it.
  Hover an endpoint, midpoint or centre, then move away: a dotted line along an axis (*From Point*) lines you up
  with it without clicking it. Starting where an arc ends (a loose end, or where it meets a straight edge), a cyan
  line means *Tangent to Arc* (`↓` locks it). This works on imported STL parts too: any chain of short, evenly
  turning edges counts as an arc.
- `R` Rectangle: click two corners, or click one and type `width, height`
- `C` Circle / Polygon: click center, click or type radius. Type a number first to set sides.
- `A` Arc: click start, click end, pull out the bulge (or type it, or a radius like `25r`). Started at the
  free end of an edge it snaps to the arc tangent to that edge (*Tangent to Edge*).
- `Shift+A` Arc 3pt: click the start, a point on the arc, then the end. Type `25r` to fix the radius, `12s` for segments.
  Started at the free end of an edge or arc, the end snaps onto the arc that continues it smoothly (*Tangent to Edge*).
- Pie (toolbar): click the centre, the start of the arc (or type the radius), then swing and click (or type
  the angle, snaps to 15°): an arc plus both radii, filled as a sector face.
- `F` Offset: click a face, move in/out, click or type a distance.
- `P` Push/Pull: click a face, move, click (or type a distance). Ctrl keeps the original face.
  Type a new value right after to change it; double-click a face to repeat.
- `W` Follow Me (toolbar / Tools menu): click the profile face, then the path. Clicking one edge uses its
  whole circle or arc, or the chain of loose edges it starts (corners are mitred). Alt+click a face to follow
  its outline (e.g. chamfer the top of a box with a triangle drawn on its side). Shift+click a straight edge
  to revolve (lathe) around it: type an angle (`90`) and/or segments (`12s`), also right after to change it.
  Or select the path first (edges, or a face for its outline), pick the tool and click the profile. The result
  shows while hovering. A profile drawn on a solid's face adds to it when swept outward and cuts when swept
  inward; a loose profile starting inside a solid cuts a groove. Tap Ctrl to switch Auto / Add / Cut.
- `K` Fillet / `Shift+K` Chamfer (toolbar / Tools menu): round or bevel edges of solids, e.g. for stronger,
  better-printing parts. Hover an edge (just that edge), a face (its edges) or a group (all its sharp edges) to
  see the result, click to apply. Or select edges, faces or groups first, pick the tool and press Enter (or type
  a value, which applies at once). Type the radius/distance (`2`, `2mm`, `0.1"`) and for fillets the segments
  per arc (`12s`, default 8), e.g. `3, 12s`; type again right after to change it. Concave (inside) edges get
  material added, convex edges cut. Where three filleted edges meet at a corner it is rounded like a ball;
  chamfers meet in a mitre. A size too large for the neighbouring faces is refused with the largest that fits.
  Only edges between two faces of a closed solid work (loose and open edges are refused).
- `J` Thread (toolbar / Tools menu): real helical ISO metric threads for 3D printing. Hover the wall or rim
  edge of a round hole (internal thread) or a round boss/rod (external) and click, or select it and press
  Enter. The size defaults to the matching preset (a 10 mm hole → M10x1.5); type `8` (M8), `10x1.25`, `7x1`,
  and options: `0.15c` print clearance (default 0.2 mm, holes get larger and bolts smaller so printed
  parts fit), `12L` length (default full depth), `0.5ch` lead-in chamfer, `1ro` runout, `lh` left-hand.
  Tools → Thread Options… has the same as a form. The status bar shows the finished major/minor diameters.
  Holes shorter than 2 pitches or with less than 0.8 mm of wall around the thread are refused.
- **Print menu** (helpers for 3D printing; results are not saved in the file):
  - Offset Faces: move faces along their normals by a typed distance to tune a fit. Hover a face (a curved
    surface such as a bore is taken whole) and click, or select faces and press Enter. Negative moves faces
    into the part, so `-0.15` widens a hole by 0.15 mm all round; positive adds material. Neighbouring faces
    stretch to follow; type again right after to change it.
  - Offset Solid…: grow (`0.2`) or shrink (`-0.2`) a selected group/component by a print clearance, as a new
    group (optionally keeping the original). Every surface moves by the distance; grown outside corners come out
    slightly rounded.
  - Shell / Hollow…: hollow a selected solid with a typed wall (e.g. `2`), optionally with a drain hole through
    the bottom. Refused when the wall is half the part's smallest size or more.
  - Wall Thickness Check…: shows walls thinner than a threshold in red (presets 0.8 / 1.2 mm for a 0.4 mm
    nozzle with 2 / 3 walls), reports the thinnest wall and where, with Zoom to.
  - Overhang Check…: for a print direction (±X/±Y/±Z up, or the selected face down on the bed) shades faces
    leaning out more than the limit (default 45° from vertical) orange, reports the support and bed areas,
    and ranks the six axis orientations by the support they need.
- `M` Move: moves the selection (or what's under the cursor). Click a point on the part to move *from* (it snaps
  to endpoints, midpoints, edges, faces, centres and axes and stays marked "From: …"), then click the point to move
  it *to*: the part moves by exactly that vector, so two snapped points land on each other (e.g. one cube's corner
  onto another's corner). While moving, the part itself isn't a snap target (a copy may snap to its original).
  With nothing selected, the first click picks what's under the cursor and sets the from point at once.
  After the first click type a distance (`25`, along the cursor direction), a vector (`10,20,5`) or a point for the
  from point to go to (`[10,20,5]`). Arrow keys lock an axis, Esc cancels (the selection stays), one undo step.
  Tap Ctrl to copy; after a copy type `x5` for an array or `/5` to divide. Locked groups refuse to move.
- Edit → Cut / Copy / Paste (`Ctrl+X` / `Ctrl+C` / `Ctrl+V`): Paste hangs the copy on the cursor (snapping,
  arrow-key axis locks and a typed distance work as in Move; click or Enter places it, Esc cancels).
  `Ctrl+Shift+V` pastes in place. Component copies stay copies of the same component (Paste as Unique gives
  them their own); groups are copied whole. Copies go on the system clipboard too, so you can paste into
  another ShapeUp3d tab.
- `Q` Rotate: click center, click reference, click/type angle (snaps to 15°). Arrow keys pick the axis.
- `Space` Select: click, double/triple-click, drag boxes; Ctrl add, Shift toggle. `Delete` erases.
- `E` Eraser: click/drag over edges. Shift hides, Ctrl softens.
- `S` Scale: drag a grip on the selection's box (corners uniform), or type a factor / size like `50mm`.
  A negative factor mirrors (`-1`).
- `Shift+M` Mirror (toolbar / Tools menu): select what to mirror (loose geometry, groups, components), then
  click a face to mirror in its plane, press → ← ↑ for the plane through the origin square to the red / green /
  blue axis (then click), or click three points. The result shows while hovering. Makes a copy; tap Ctrl to
  mirror in place instead. Type a distance to move the plane along its normal (also right after, to redo it).
  A loose half part mirrored about its cut face joins its copy into one solid; mirror groups and Union them.
- Flip Along (Edit menu): `Alt+X` / `Alt+Y` / `Alt+Z` flip the selection along red / green / blue through
  the centre of its box; with `Alt+Shift` a group/component flips along its own axes.
- `Shift+B` Paint Bucket (toolbar / Tools → Colours): pick one of 32 colours, Matte or Satin, in the Colours
  panel, then click a face to paint it, or a group/component to paint the whole thing (double-click it to paint
  single faces inside; `Esc` closes it). Shift = the connected faces of the same colour, Ctrl = every face of that
  colour in the group being edited, Alt+click (or Pick) = pick up a colour, Clear = back to the default.
  Paint Selection paints the selected faces and groups at once. Colours are saved in the file and go into 3MF exports
  (STL export ignores them). `B` stays Subtract; plain `X` starts typing an array count (`x5`).
- `T` Tape Measure: measure; from an edge leaves a parallel guide, from a point a guide point; Ctrl = measure only.
- Protractor (toolbar): click a center and a baseline, then click or type an angle for an angled guide line.
- Groups: select, `Ctrl+G` (group) or `G` (component). Double-click to edit inside, `Esc` or click outside to close. Edit → Explode.
- Theme: the sun / moon button at the right end of the toolbar (or `Shift+D`, or Window → Theme) cycles
  Dark → Light → Auto. Auto follows your system's light/dark setting. The choice is remembered. Screenshots
  taken by an agent always use the light view, whatever the theme.
- Window → Outliner: the tree of groups and components beside the view (⇄ docks it left or right). Click a row
  to select (Ctrl add, Shift range), double-click to edit inside, `F2` to rename (a component's definition, so
  every copy follows), the eye to hide, the padlock to lock (no moving, erasing, painting or editing), and drag a
  row onto a group to move it inside. Below the tree: instance name, copy count, Make Unique (this copy gets
  its own definition, so editing it no longer changes the others), Explode, Make Group / Component.
- Solid tools (Tools menu): `U` Union, `B` Subtract, `I` Intersect. Click the first group/component, then the
  second (Subtract cuts the second out of the first). Union and Intersect also work at once on two or more
  selected groups. The result is a new group named after the first; tap Ctrl (or Tools → Keep Originals) to
  keep the originals. Parts must be watertight; if not, you are told which one and can Show problems.
- Tools → Trim (first click the cutter, then the group it trims; the cutter stays), Split (two groups become
  A − B, B − A and their overlap), Outer Shell (merges the selected groups and drops everything inside:
  voids, internal walls, parts floating in a void). They act at once on a selection, or click the groups.
- Tools → Solid Inspector…: for the selected groups (or the open group) says exactly why each isn't a solid:
  open edges/holes, edges where 3+ faces meet, bodies touching along an edge, reversed, internal and stray
  faces, loose edges, tiny faces, vertices closer than the weld distance, crossing faces. Buttons fix what is
  safe (close flat holes, turn reversed faces, delete loose edges/internal/stray faces, weld near vertices, or
  Fix all), each one undoable step, and it reports what it couldn't fix. A solid also gets a thinnest-wall
  estimate. Show problems marks them in the view (red gaps, blue strays, orange crossings, purple thinnest wall).
- Edit → Intersect Faces with Model / Selection / Context: cuts edges where the selected faces or groups cross
  other faces, so parts can be split along them. Edges go into the current context and the selected groups.
- File → Export STL… (`Ctrl+E`): checks the model is watertight first (and can fix reversed faces). File → Import STL…: brings an STL in as editable faces in a group.
- File → Export 3MF…: one named object per group/component (nested groups as parts), in millimetres, with the
  painted colours (Bambu Studio / OrcaSlicer read the default "colour group"; "base materials" is the named
  3MF core variant). Hidden parts are left out; Selection only is an option. File → Import 3MF… brings 3MF
  objects in as groups, with their colours (exact for files from ShapeUp3d, nearest swatch otherwise).
- File menu: New, Open (`Ctrl+O`), Save (`Ctrl+S`), Save As (`Ctrl+Shift+S`). Work is autosaved in the browser and restored on reload.
- `Ctrl+Z` / `Ctrl+Y` undo / redo, `Ctrl+A` select all, `Ctrl+Shift+A` select none, `Ctrl+C` / `Ctrl+X` /
  `Ctrl+V` copy / cut / paste, `Ctrl+Shift+V` paste in place

## License

[MIT](LICENSE). The solid tools use [Manifold](https://github.com/elalish/manifold) (`manifold-3d`,
Apache-2.0), loaded on first use and bundled locally (no CDN); see [NOTICE](NOTICE).

ShapeUp3d is an independent project, not affiliated with or endorsed by Trimble or SketchUp.
SketchUp is a trademark of Trimble Inc.
