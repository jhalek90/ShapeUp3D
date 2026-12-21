# Agent access (MCP server)

ShapeUp3d ships a small [MCP](https://modelcontextprotocol.io) server so coding agents (Claude Code and
other MCP clients) working in this repo can see the model you have open in the browser: what you
selected, screenshots, printability. With your permission they can also make edits. Every edit is one
undo step you can take back with Ctrl+Z.

## How to use it

1. Once, after pulling this change: `npm install` in the repo folder. The server's two packages
   (`@modelcontextprotocol/sdk`, `ws`) are dev dependencies.
2. Start the dev server: `npm run dev`, and open http://localhost:5173 (or http://127.0.0.1:5173).
3. Start an agent session in this repo (or a worktree of it). Claude Code reads `.mcp.json` and starts
   `node mcp/server.mjs`. `.claude/settings.json` pre-approves the `shapeup3d` server, so it doesn't
   ask. If it asks anyway (older settings), approve "shapeup3d" once. `/mcp` shows it as connected.
4. In the app, open the **Agent** menu and pick **Agent access: Read only** or **Read + edit**. The status
   bar shows `Agent: read · waiting` until an agent session's server is running, then
   `Agent: read · connected` (green) or `Agent: edit · connected` (orange). The pill flashes on each call.
5. Ask the agent, for example: *"Use the shapeup3d tools: what have I selected? Take an iso screenshot."*
   or *"Draw a 40 × 30 × 15 mm block at the origin and subtract a 12 mm hole through its centre."*

Click the pill (or Agent → Agent Log…) for the **Agent log**: the last 50 calls with time, tool,
ok/error and the result message. **Stop agent** (in the log, or Agent → Stop Agent) disconnects the
bridge and switches access off. The setting is remembered per browser (localStorage). The default is Off.

## Design

```
Claude Code ──stdio──▶ node mcp/server.mjs ──ws://127.0.0.1:5180──▶ browser page (src/agent)
 (agent session)        MCP server + bridge hub          ▲             handlers on Model/Selection
Claude Code ──stdio──▶ node mcp/server.mjs ──relay──────┘
 (another session)      (port taken → relays via the hub)
```

- **`mcp/server.mjs`**: stdio MCP server (official `@modelcontextprotocol/sdk`, pinned). Lists the tools
  from `mcp/catalog.mjs` (names, descriptions, JSON schemas) and forwards each call over the bridge.
  It runs nothing itself, except writing a saved STL into `out/`.
- **`mcp/bridge.mjs`**: a WebSocket server on **127.0.0.1 only**, port **5180** (`SHAPEUP3D_BRIDGE_PORT`).
  The first MCP process owns the port (the *hub*). Later ones, from other agent sessions, find it taken
  and connect to the hub as *relays*, so several sessions share the one open app. If the hub exits, a relay
  takes the port over and the page reconnects. Calls from all sessions run one at a time in the page.
- **The page** (`src/agent/`): `AgentAccess.ts` (menu, indicator, log; always loaded, ~3 KB) lazy-loads
  `client.ts` + `protocol.ts` + `handlers.ts` only when access is switched on. `client.ts` fetches the
  bridge port and token from the dev server and connects to `ws://127.0.0.1:<port>`. The address is
  fixed in code: the page never connects anywhere else. It reconnects every 3 s while an agent session
  comes and goes.
- **Handlers** (`src/agent/handlers.ts`) work on `Model` and `Selection` only, plus an optional view for
  screenshots and the camera. So they run in Node tests without a browser. Every model change goes
  through `model.transact('Agent: <tool>', …)` (scope `all` for booleans and group fillets) and reports
  new ids, counts, `mesh.validate()` problems and watertightness.

### Auth and safety

- **Token**: each hub start makes a random 192-bit token and writes it to
  `%TEMP%/shapeup3d-agent-bridge-<port>.json` (removed on exit). The Vite dev server serves it to the page
  at `/__shapeup3d/agent-bridge` (`mcp/vite-plugin.mjs`, dev only, refused when `Sec-Fetch-Site` isn't
  same-origin). Every bridge connection must send the token first.
- **Origin**: browser connections must come from an allowed origin: the dev server's, by default
  `http://localhost:5173` and `http://127.0.0.1:5173` (`SHAPEUP3D_ORIGINS`, comma-separated). Relays must
  have no Origin, so they can't be a browser. The `Host` header must be loopback (stops DNS rebinding).
  A random web page can neither read the token nor pass the Origin check.
- **Access modes**: Off (default; no bridge code is even loaded), Read only (the read tools), Read + edit
  (all tools). Edit tools in Read only get a clear refusal. The page enforces this, not the server.
- **Limits**: 20 calls/s and 600/min. Call messages are capped at 512 KB, tool arguments at 256 KB,
  bridge messages at 24 MB, saved STLs at 16 MB, screenshots at 1280 px wide, `get_geometry` pages at 2000
  faces, and the summary tree at 500 nodes. Calls time out after 90 s.
- **No eval**: there is no "run script" tool. Agents can only call the fixed handlers.
- **Files**: the page reads and writes no files. `export_stl` with `save: true` makes the MCP server write
  `out/<name>.stl` in the repo (gitignored; the name is reduced to letters, digits, `-` and `_`). Nothing
  else is written apart from the token file. There are no network calls beyond loopback.
- **Production builds** (`npm run build`) leave the Agent menu out entirely, unless built with
  `VITE_AGENT_BRIDGE=1`. Even then the token endpoint only exists on the dev server.

## Tools

Units are mm (areas mm², volumes mm³); angles are degrees; Z is up. Ids are entity ids of the **current
edit context**, as in the app: the top level, or the group that is open. Use `edit_context` to open a
group; ids inside it are its own. Ids stay stable within a session, through undo and redo too.

| Tool | Mode | What it does |
| --- | --- | --- |
| `get_status` | read | version, connected, access mode, file name, unsaved, units, edit context, undo/redo names, active tool |
| `get_model_summary` | read | counts; group/component tree (id, name, kind, transform, material, world bounds, watertight, volume); guides; `materials` in use |
| `get_selection` | read | selected faces (area, normal, centroid, material), edges (length, endpoints), groups (material, bounds, solid); counts |
| `get_geometry` | read | paged vertices + faces (material, vertex-id loops) of the context or a group, world mm; `inherited_material`; `truncated`/`next_offset` |
| `list_palette` | read | the 32 colours (id, name, hex), finishes, how material ids are formed |
| `measure` | read | distance/angle between points, vertices, edges, faces (or the two selected things) |
| `screenshot` | read | PNG of the viewport, optionally from a standard view zoomed to extents/selection; camera restored after |
| `get_printability` | read | per-part watertight/volume; optional wall-thickness and overhang (best of 6 orientations) |
| `export_stl` | read | triangle count, bounds, volume, printable; `save: true` writes `out/<name>.stl` |
| `select` | edit | set/add/remove/all/none (not an undo step) |
| `edit_context` | edit | enter a group, exit, back to top |
| `draw_rectangle`, `draw_circle`, `draw_line`, `draw_arc` | edit | the core drawing ops with typed coordinates (planes xy/xz/yz or a face) |
| `push_pull` | edit | a face by a distance along its normal |
| `move`, `rotate`, `scale`, `mirror`, `flip` | edit | targets by id, or the selection; move/rotate/mirror can copy |
| `make_group`, `explode` | edit | groups and components |
| `boolean` | edit | union, subtract, intersect, trim, split, outer_shell on watertight groups |
| `fillet` | edit | fillet or chamfer edges, a face's edges, or a whole group |
| `follow_me` | edit | sweep a profile along edges, a face outline, or revolve about an axis |
| `add_thread` | edit | ISO metric thread in a round hole (internal) or on a boss/rod (external): size `M10` / `M10x1.25`, hand, clearance (default 0.2), length, start, chamfer, runout |
| `erase` | edit | faces, edges, groups |
| `paint` | edit | colour faces and groups/components (or the selection) with a palette colour and finish, or clear it |
| `set_view` | edit | the user's camera: standard view, projection, zoom |
| `undo`, `redo` | edit | the app's own history |

Edit results include `message`, `changed`, `undo_name`, `created` (new face/edge/group ids), `new_faces`
(id, normal, area), `removed` counts, `counts`, `valid` (plus `problems`), the context's `watertight` and
`volume`, and `new_groups` with their solid status. Bad requests (unknown ids, bad coordinates, a boolean
on a non-solid) come back as plain error text, and the model is unchanged.

`add_thread` picks the wall from `faces` (any wall face), `edges` (a rim edge: the thread starts at that end),
else the selection, else the only round hole/boss in the context. Its undo step is `Agent: Thread M10x1.5`,
and it returns `thread` (label, kind, hand, clearance, finished `major`/`minor`, length, turns, triangles)
and `volume_change`. Example: `{ "size": "M10", "clearance": 0.2, "chamfer": 0.75 }` threads a 10 mm
through-hole as M10x1.5 internal with a lead-in countersink.

**Colours.** A material id is a palette colour id for matte (`"red"`) or `"<id>:satin"` (`"red:satin"`);
`null` is no material (the default white/blue-grey look). `paint` takes `targets` (`{ faces, groups }`, or
`"selection"`, the default), `color` (a name or id such as `"Sky Blue"`/`"sky-blue"`, a material id, or `"default"`
to clear) and optional `finish` (`matte`/`satin`); it returns `material` and `painted: { faces, groups }` as one undo
step `Agent: paint`. Which colour a face shows: its own material wins, else the innermost painted group/component
around it, else the default. Painting a group/component from outside sets the instance's material (copies can
differ); painting faces inside a component colours every copy. Edges have no colour. In `get_geometry`, faces with
`material: null` show `inherited_material`. STL export ignores colours.

**Gotcha:** faces drawn on the ground plane face **down** (as in SketchUp), so pulling one up is a
negative `push_pull` distance. Check `new_faces[].normal`.

**Not in v1:** opening or saving files, importing STL, Offset Solid/Shell/Offset Faces, Solid Inspector
fixes, Intersect Faces, the Tape Measure/Protractor guides, component Make Unique, and any arbitrary
script execution.

## Troubleshooting

- **The pill stays `waiting`**: no agent session has started the MCP server. Start one in this repo
  (check `/mcp` in Claude Code). Hover the pill for the reason. "No agent bridge is running" means no
  token file was found.
- **`/mcp` shows shapeup3d failed**: run `npm install` in the repo (the stderr log says
  "Missing packages"). Or port 5180 is used by something else: set `SHAPEUP3D_BRIDGE_PORT` for both the
  MCP server (`.mcp.json` `env`) and the dev server.
- **Agent says not connected**: Agent access is Off, the page is closed, or a different dev-server origin
  is in use (e.g. a different port). Add it to `SHAPEUP3D_ORIGINS`.
- **"Another ShapeUp3d window took over"**: only one browser tab can be connected. The newest wins, and
  the older one shows `other window` until you pick an access mode in it again.
- **Edits refused**: switch Agent access to Read + edit.
- **Several agent sessions**: fine. One hosts the bridge and the others relay through it. If the hosting
  session ends, another takes over within a few seconds and the page reconnects.

## Tests

- `src/agent/handlers.test.ts`: every read tool on a sample model; every edit tool against a headless
  `Model` (expected change, `mesh.validate()`, one undo step named `Agent: <tool>`); access gating; plain
  errors for bad ids and arguments; refused booleans on non-solids; rate limiting; painting faces, groups and
  the selection, clearing, unknown colours, `list_palette`, and materials in the read tools.
- `src/agent/protocol.test.ts`: message decode/encode, size caps, access checks.
- `mcp/bridge.test.ts`: a real MCP client and server in-process, a bridge on a test port, and a fake app
  connecting like the page (Origin + token) and running the real handlers. It covers catalog/handler
  parity, wrong token, foreign origin and wrong roles refused, draw → push/pull → group → subtract →
  saved STL → undo, Read-only refusal, a second MCP process relaying, and a newer window replacing the
  old one. It is skipped with a warning if `npm install` hasn't run.
- Browser end to end (headless Edge, not in the suite; the recipe is in CLAUDE.md): the page on 5199
  connects to a bridge on 5192, then get_status → draw_rectangle + push_pull → get_selection → boolean
  subtract → a PNG screenshot → undo, the indicator and Agent log, Read-only refusal via the menu, and
  Stop agent.
