# Agent access (MCP server)

ShapeUp3d ships a small [MCP](https://modelcontextprotocol.io) server, the **`shapeup3d-mcp`** package
(`packages/mcp/`), so AI agents (Claude Code, Claude Desktop, other MCP clients) can see the model you have
open in the browser: what you selected, screenshots, printability. With your permission they can also
make edits. Every edit is one undo step you can take back with Ctrl+Z.

A browser page can't be an MCP server, so the server always runs on **your** computer and the page
connects to it over a loopback WebSocket (`ws://127.0.0.1:5180`). There are two ways to use it:

- **Local use (dev)**: you run the app from this repo (`npm run dev`); agent sessions in the repo start the
  server by themselves and the page connects with no code.
- **Hosted app + local bridge**: the app is served from a website (e.g. your VPS); each user runs the bridge
  on their own machine with one command and pairs the page with a short code.

## Local use (dev)

1. Once, after pulling: `npm install` in the repo folder. The server's two packages
   (`@modelcontextprotocol/sdk`, `ws`) are root dev dependencies.
2. Start the dev server: `npm run dev`, and open http://localhost:5173 (or http://127.0.0.1:5173).
3. Start an agent session in this repo (or a worktree of it). Claude Code reads `.mcp.json` and starts
   `node mcp/server.mjs`, which runs the package source from `packages/mcp/src`. `.claude/settings.json`
   pre-approves the `shapeup3d` server. If it asks anyway, approve "shapeup3d" once. `/mcp` shows it as
   connected.
4. In the app, open the **Agent** menu and pick **Agent access: Read only** or **Read + edit**. The status
   bar shows `Agent: read · waiting` until an agent session's server is running, then
   `Agent: read · connected` (green) or `Agent: edit · connected` (orange). The pill flashes on each call.
5. Ask the agent, for example: *"Use the shapeup3d tools: what have I selected? Take an iso screenshot."*
   or *"Draw a 40 × 30 × 15 mm block at the origin and subtract a 12 mm hole through its centre."*

No pairing code is needed here: the dev server hands the page the bridge's token (see *Auth* below).
You can still use **Connect to local agent** in dev, e.g. to try the pairing flow.

## Hosted app + local bridge

What a user of the hosted app does (needs Node.js 20 or newer):

1. **Add the bridge to the agent, once.**
   - Claude Code: `claude mcp add shapeup3d -- npx -y shapeup3d-mcp`
   - Claude Desktop: add this to `claude_desktop_config.json` (Settings > Developer > Edit Config) and
     restart it:
     ```json
     {
       "mcpServers": {
         "shapeup3d": { "command": "npx", "args": ["-y", "shapeup3d-mcp"] }
       }
     }
     ```
   - Any other MCP client: a **stdio** server with command `npx` and arguments `-y shapeup3d-mcp`.
2. **Start an agent session** and ask it *"What is the ShapeUp3d pairing code?"* (it calls `pairing_info`).
   The code is also printed on the bridge's stderr (`Pairing code: K7M2-Q9XA`), and `get_status` includes
   it while no page is connected. Without an agent, `npx shapeup3d-mcp` in a terminal shows it too.
3. **In ShapeUp3d: Agent > Connect to local agent.** Enter the port (default 5180) and the code, pick
   *Read only* or *Read + edit*, and press **Connect**. The status line turns green:
   *Connected to the agent bridge on port 5180 (shapeup3d-mcp 1.0.0)*.

The code is needed once per page and bridge session. After pairing, the page keeps a session id **in
memory only** so it can reconnect if the connection drops. Reloading the page, or restarting the agent
(the bridge makes a new code at every start), means entering the code again. The port is remembered in
localStorage; the code never is. **Disconnect** (or **Stop agent**) drops the connection, forgets the
pairing and switches access off. The Agent log and the access modes work as in local use.

Bridge options: `--port <n>` (env `SHAPEUP3D_BRIDGE_PORT`), `--allow-origin <url>` (repeatable or
comma-separated; env `SHAPEUP_ORIGINS`, older alias `SHAPEUP3D_ORIGINS`), `--out-dir <dir>` (where
`export_stl` with `save: true` writes; default `./shapeup3d-out`), `--version`, `--help`.

### Pairing

- The bridge makes an 8-character [Crockford base32](https://www.crockford.com/base32.html) code at each
  start (40 bits, shown as `XXXX-XXXX`; no I, L, O or U). Typing is forgiving: case, spaces and dashes are
  ignored and I/L/O are read as 1/1/0.
- **Five wrong codes lock pairing for 60 s** (even the right code is refused while locked). Only pages from
  an allowed origin get to try at all.
- **One page at a time.** A new pairing (or a dev-token connection) replaces the connected page: it is told
  *"Another ShapeUp3d window took over"*, and its session id stops working.
- The code goes only from the bridge to you and from the page to `127.0.0.1`. It is never sent to the
  website or stored.

### Origin allowlist

Browser connections must carry an `Origin` header on the bridge's allowlist; everything else is refused,
with a line in the bridge's log and a plain message in the page (*"This page's address (…) is not allowed
by the bridge"*). The allowlist is:

- the official hosted origin(s): `HOSTED_ORIGINS` in `packages/mcp/src/origins.mjs`. Until the app is
  deployed this is a placeholder, `https://<your-vps-host>`, which is ignored;
- the dev server: `http://localhost:5173` and `http://127.0.0.1:5173`;
- every `--allow-origin` / `SHAPEUP_ORIGINS` value.

Origins are compared exactly as browsers send them: scheme, host and port must all match (`https://x` and
`https://x:443` are the same; `http://x`, `https://x:8443` or `https://sub.x` are not). Case doesn't matter,
a trailing slash or path in `--allow-origin` is dropped, and a missing or `null` Origin (sandboxed frames,
`file://`) is never allowed for pages.

### Hosting

The VPS needs nothing special: serve `dist/` as static files **over HTTPS** (the Caddy setup in PLAN.md).
No accounts, no relay, no WebSocket endpoint on the server. For pages from it to be accepted:

1. Put its origin (e.g. `https://shapeup.example.org`, no path) in `HOSTED_ORIGINS` in
   `packages/mcp/src/origins.mjs`, bump the package's minor version, and publish the package
   (`npm run pack:mcp` checks the tarball; `cd packages/mcp && npm publish` publishes it, which runs the
   build first). Until then, users can pass `--allow-origin https://shapeup.example.org` themselves.
2. Production builds include Agent access by default (Off until the user switches it on; the bridge code is
   a lazy chunk of ~33 kB that loads only then). `VITE_AGENT_BRIDGE=0 npm run build` leaves it out.

A self-hosted copy on another address works the same way with `--allow-origin <its origin>`.

### Browser support

The hosted page (https) connects to `ws://127.0.0.1:<port>`. Browsers treat `127.0.0.1` as a potentially
trustworthy address, so this isn't blocked as mixed content in:

- **Edge**: tested (headless Edge, page on another local origin, see *Tests*).
- **Chrome**: same engine as Edge; expected to work, not tested here. Recent Chrome/Edge versions may ask
  *"…wants to access other apps and services on this device"* (Local Network Access) for a public site
  connecting to loopback: allow it. Not tested here (the test page was itself on localhost).
- **Firefox**: allows `ws://127.0.0.1` from https pages (localhost counts as secure since Firefox 84).
  Not tested here.
- **Safari**: may block it as mixed content. Not tested here. The page then says the browser blocked the
  connection; use Chrome, Edge or Firefox, or run ShapeUp3d locally (`npm run dev`, Local use above).

## Design

```
Claude Code ──stdio──▶ shapeup3d-mcp (MCP server + bridge hub) ──ws://127.0.0.1:5180──▶ ShapeUp3d page
 (agent session)                                         ▲                    (src/agent)
Claude Code ──stdio──▶ shapeup3d-mcp (port taken → relays via the hub) ─┘
 (another session)
```

- **`packages/mcp/`**: the `shapeup3d-mcp` package. `src/cli.mjs` (options, stderr output, `main`),
  `src/server.mjs` (stdio MCP server on the official SDK, pinned; lists the tools from `src/catalog.mjs`
  plus its own `pairing_info`, forwards every other call over the bridge; its only other work is writing a
  saved STL), `src/bridge.mjs` (the WebSocket hub/relay), `src/pairing.mjs`, `src/origins.mjs`,
  `src/protocol.mjs`. `npm run build:mcp` bundles it with Vite/Rolldown into one file,
  `dist/shapeup3d-mcp.mjs` (~340 kB, no runtime dependencies; the tarball is ~100 kB).
  `npm run pack:mcp` builds and packs it. The repo's `.mcp.json` runs `mcp/server.mjs`, a thin wrapper that
  runs the same source with the repo's `node_modules` and keeps saving STLs to `out/`.
- **Bridge**: a WebSocket server on **127.0.0.1** (and **::1** when available) only, port **5180**. The first
  MCP process owns the port (the *hub*). Later ones, from other agent sessions, find it taken and connect to
  the hub as *relays*, so several sessions share the one open app. If the hub exits, a relay takes the port
  over and the page reconnects (a hosted page needs the new hub's code). Calls from all sessions run one at
  a time in the page.
- **The page** (`src/agent/`): `AgentAccess.ts` (menu, indicator, log, Connect dialog; always loaded)
  lazy-loads `client.ts` + `protocol.ts` + `handlers.ts` only when access is switched on. `client.ts`
  connects to `ws://127.0.0.1:<port>`; the address is fixed in code, only the port comes from the user or
  the dev server.
- **Handlers** (`src/agent/handlers.ts`) work on `Model` and `Selection` only, plus an optional view for
  screenshots and the camera. So they run in Node tests without a browser. Every model change goes
  through `model.transact('Agent: <tool>', …)` (scope `all` for booleans and group fillets) and reports
  new ids, counts, `mesh.validate()` problems and watertightness.
- **Protocol**: JSON messages `hello` / `welcome` / `bye` / `call` / `result`. The page sends its `protocol`
  number in `hello`, the bridge answers with its own (and its version) in `welcome`, and either side
  refuses a mismatch with a plain message: *reload the page* or *run npx shapeup3d-mcp@latest*. The
  package's major version is the protocol number (a test checks), and `PROTOCOL` in
  `src/agent/protocol.ts` must match `packages/mcp/src/protocol.mjs` (a test checks that too).

### Auth and safety

- **Loopback only**: the bridge listens on 127.0.0.1 / ::1, and the `Host` header must be loopback (stops
  DNS rebinding). The page only ever connects to `127.0.0.1`.
- **Origin**: pages must come from an allowed origin (above). Relays (other MCP processes) must have no
  Origin, so a browser can't pose as one.
- **Proof**: a page must also send one of: the pairing code (hosted), the session id from its last pairing
  (reconnects), or the dev token. **Dev token**: each hub start makes a random 192-bit token and writes it,
  with the pairing code, to `%TEMP%/shapeup3d-agent-bridge-<port>.json` (removed on exit; relays read it
  too). The Vite dev server serves the token to the page at `/__shapeup3d/agent-bridge`
  (`mcp/vite-plugin.mjs`, dev only, refused when `Sec-Fetch-Site` isn't same-origin). A random website can
  neither pass the Origin check nor read the token or the code.
- **Access modes**: Off (default; no bridge code is even loaded), Read only (the read tools), Read + edit
  (all tools). Edit tools in Read only get a clear refusal. The page enforces this, not the server.
- **Limits**: 20 calls/s and 600/min; 5 wrong pairing codes → 60 s lockout. Call messages are capped at
  512 KB, tool arguments at 256 KB, bridge messages at 24 MB, saved STLs at 16 MB, screenshots at 1280 px
  wide, `get_geometry` pages at 2000 faces, and the summary tree at 500 nodes. Calls time out after 90 s.
  A connection must say hello within 5 s.
- **No eval**: there is no "run script" tool. Agents can only call the fixed handlers.
- **Files**: the page reads and writes no files. `export_stl` with `save: true` makes the MCP server write
  `<out-dir>/<name>.stl` (`out/` in the repo, gitignored; `./shapeup3d-out` for the package; the name is
  reduced to letters, digits, `-` and `_`). Nothing else is written apart from the token file.
- **What the website sees**: nothing. The hosted page talks only to `127.0.0.1`; the model, the code and
  the agent's calls never go to the server that served the page.

### Future work, and why not now

- **A relay on the VPS** (page and agent both connect out to the server, as a remote MCP): would work for
  cloud agents with no local install, but the server would carry users' models and need accounts, tokens
  and rate limits. That breaks the "static files only, nothing stored" design, so not in v1.
- **WebMCP** (pages exposing tools to the browser's own agent): an emerging, experimental browser API that
  only reaches agents running inside the browser, not Claude Code or Claude Desktop. Worth revisiting when
  it ships in browsers.

## Tools

Units are mm (areas mm², volumes mm³); angles are degrees; Z is up. Ids are entity ids of the **current
edit context**, as in the app: the top level, or the group that is open. Use `edit_context` to open a
group; ids inside it are its own. Ids stay stable within a session, through undo and redo too.

| Tool | Mode | What it does |
| --- | --- | --- |
| `get_status` | read | version, connected, access mode, file name, unsaved, units, edit context, undo/redo names, active tool |
| `pairing_info` | (bridge) | the pairing code and port to enter in the app, the allowed origins, lockout, whether a page is connected; answered by the MCP server itself |
| `get_model_summary` | read | counts; group/component tree (id, name, kind, transform, material, world bounds, watertight, volume); guides; `materials` in use |
| `get_selection` | read | selected faces (area, normal, centroid, material), edges (length, endpoints), groups (material, bounds, solid); counts |
| `get_geometry` | read | paged vertices + faces (material, vertex-id loops) of the context or a group, world mm; `inherited_material`; `truncated`/`next_offset` |
| `list_palette` | read | the 32 colours (id, name, hex), finishes, how material ids are formed |
| `list_outliner` | read | the group/component tree with `path`, names, copy counts, hidden/locked, open |
| `measure` | read | distance/angle between points, vertices, edges, faces (or the two selected things) |
| `screenshot` | read | PNG of the viewport, optionally from a standard view zoomed to extents/selection; camera restored after |
| `get_printability` | read | per-part watertight/volume; optional wall-thickness and overhang (best of 6 orientations) |
| `export_stl` | read | triangle count, bounds, volume, printable; `save: true` writes `out/<name>.stl` |
| `select` | edit | set/add/remove/all/none (not an undo step) |
| `edit_context` | edit | enter a group, exit, back to top |
| `draw_rectangle`, `draw_circle`, `draw_line`, `draw_arc` | edit | the core drawing ops with typed coordinates (planes xy/xz/yz or a face) |
| `push_pull` | edit | a face by a distance along its normal |
| `move`, `rotate`, `scale`, `mirror`, `flip` | edit | targets by id, or the selection; move/rotate/mirror can copy; `move` takes `vector`, or `from` + `to` points (world mm) to align a feature of the targets onto another point |
| `make_group`, `explode` | edit | groups and components |
| `boolean` | edit | union, subtract, intersect, trim, split, outer_shell on watertight groups |
| `fillet` | edit | fillet or chamfer edges, a face's edges, or a whole group |
| `follow_me` | edit | sweep a profile along edges, a face outline, or revolve about an axis |
| `add_thread` | edit | ISO metric thread in a round hole (internal) or on a boss/rod (external): size `M10` / `M10x1.25`, hand, clearance (default 0.2), length, start, chamfer, runout |
| `erase` | edit | faces, edges, groups |
| `copy_selection` | read | copy targets (or the selection) to the app's clipboard, the one Ctrl+V uses; not an undo step |
| `cut_selection` | edit | copy, then erase the originals (one undo step); locked groups are refused |
| `paste` | edit | paste the app's clipboard in place, moved by `offset`, or with its low corner `at` a point; `unique` gives component copies their own definition |
| `paint` | edit | colour faces and groups/components (or the selection) with a palette colour and finish, or clear it |
| `rename` | edit | rename a definition (every copy) or name one instance (`target: "instance"`) |
| `make_unique` | edit | give one component copy its own definition |
| `set_visibility` | edit | show/hide and lock/unlock groups/components |
| `set_view` | edit | the user's camera: standard view, projection, zoom |
| `undo`, `redo` | edit | the app's own history |

Edit results include `message`, `changed`, `undo_name`, `created` (new face/edge/group ids), `new_faces`
(id, normal, area), `removed` counts, `counts`, `valid` (plus `problems`), the context's `watertight` and
`volume`, and `new_groups` with their solid status. Bad requests (unknown ids, bad coordinates, a boolean
on a non-solid) come back as plain error text, and the model is unchanged.

The outliner tools address nested groups by `path`, the instance ids from the top level down as
`list_outliner` returns them (ids are only unique within one group), or by `group_id` in the current edit
context. `rename`, `make_unique` and `set_visibility` work on locked items; any other edit that would move,
erase, paint, explode or change the geometry of a locked group/component is refused with a plain message
(`... is locked. Unlock it (set_visibility locked: false) ...`), and `edit_context` won't open one. Hidden
groups are left out of drawing, snapping, `export_stl` and printability, but `list_outliner` and
`get_model_summary` still list them (`hidden: true`).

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

The Connect dialog shows the reason for the last refusal and a hint; *Setup and troubleshooting* in it
repeats the steps.

- **"Nothing answers on port 5180"** (hosted) or **the pill stays `waiting`** (dev): the bridge isn't
  running. Start an agent session that has it (check `/mcp` in Claude Code), or run `npx -y shapeup3d-mcp`
  in a terminal. In dev, hover the pill for the reason; "No agent bridge is running" means no token file
  was found.
- **"Wrong pairing code"**: each bridge start makes a new code; ask the agent for the current one
  (`pairing_info`). After 5 wrong codes, wait 60 s.
- **"This page's address (…) is not allowed"**: the page's origin isn't on the allowlist. Add
  `--allow-origin <origin>` to the bridge command in the agent's MCP config (e.g.
  `claude mcp add shapeup3d -- npx -y shapeup3d-mcp --allow-origin https://my-host.example`) and restart
  the session; or update the package once the official origin is in it.
- **"…older than…" / protocol mismatch**: reload the page, or update the bridge
  (`npx -y shapeup3d-mcp@latest`; npx may cache an old copy, so `@latest` matters).
- **"This browser blocked the connection"**: see *Browser support*; use Chrome, Edge or Firefox, or run
  ShapeUp3d locally.
- **"This page was unpaired"**: another tab paired, or the bridge restarted. Enter the current code.
- **`/mcp` shows shapeup3d failed** (dev): run `npm install` in the repo (the stderr log says
  "Missing packages"). Or port 5180 is used by something else: use another port (`--port`, or
  `SHAPEUP3D_BRIDGE_PORT` for both the MCP server (`.mcp.json` `env`) and the dev server), and enter the same
  port in the dialog.
- **Agent says not connected**: Agent access is Off, the page is closed, or (dev) a different dev-server
  origin is in use (e.g. another port). Add it with `SHAPEUP_ORIGINS`.
- **"Another ShapeUp3d window took over"**: only one browser tab can be connected. The newest wins, and
  the older one shows `other window` until you pick an access mode in it again (or pair it again).
- **Edits refused**: switch Agent access to Read + edit.
- **Several agent sessions**: fine. One hosts the bridge and the others relay through it. If the hosting
  session ends, another takes over within a few seconds; a dev page reconnects by itself, a hosted page
  needs the new code.

## Tests

- `src/agent/handlers.test.ts`: every read tool on a sample model; every edit tool against a headless
  `Model` (expected change, `mesh.validate()`, one undo step named `Agent: <tool>`); access gating; plain
  errors for bad ids and arguments; refused booleans on non-solids; rate limiting; painting faces, groups and
  the selection, clearing, unknown colours, `list_palette`, and materials in the read tools.
- `src/agent/protocol.test.ts`: message decode/encode, size caps, access checks, page and package agree on
  the protocol, mismatch messages.
- `packages/mcp/test/pairing.test.ts`: code format and generation, typed-code normalisation, the 5-try
  lockout and its expiry, origin normalisation and the allowlist (allowed, blocked, missing/`null`, case,
  default ports, other ports and schemes, subdomains, default + extra origins, bad `--allow-origin`
  values), protocol mismatch messages, package version = protocol, CLI options.
- `packages/mcp/test/bridge.test.ts`: a real MCP client and server in-process, a bridge on a test port, and
  a fake page connecting like the real one and running the real handlers. It covers catalog/handler
  parity, `pairing_info`, wrong token, disallowed origins (with the reason), non-loopback Host, protocol
  mismatch, wrong/right codes, session reconnects, a new pairing replacing the old page and invalidating
  its session, the lockout over the wire, message limits, draw → push/pull → group → subtract → saved STL
  → undo, Read-only refusal, a second MCP process relaying (and seeing the hub's code), and a newer window
  replacing the old one. It is skipped with a warning if `npm install` hasn't run.
- `packages/mcp/test/hosted-e2e.mjs` (not in the suite; recipe at the top of the file): installs the
  packed tarball into a scratch folder and starts it from there with `--allow-origin http://localhost:5201`,
  serves the production build on 5201 as the "hosted" origin, and drives headless Edge: a wrong code is
  refused, the right one (typed in lower case) pairs, the code isn't stored but the port is,
  `get_status` / `get_model_summary` / `draw_rectangle` work over MCP, the dev server's page on 5199 (not
  allowed) is refused even with the right code, and Stop agent disconnects. 18/18 passed.
- Browser end to end, local flow (headless Edge, not in the suite; the recipe is in CLAUDE.md): the dev page
  on 5199 connects to a bridge on 5192 with the dev token, then get_status → draw_rectangle + push_pull →
  get_selection → boolean subtract → a PNG screenshot → undo, the indicator and Agent log, Read-only
  refusal via the menu, and Stop agent.
