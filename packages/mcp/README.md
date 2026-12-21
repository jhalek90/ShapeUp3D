# shapeup3d-mcp

Lets AI agents (Claude Code, Claude Desktop, any MCP client) see and edit the model you have open in
[ShapeUp3d](https://github.com/jhalek90/ShapeUp3D), the browser 3D modeler for 3D printing. It runs on
your computer as an MCP server and talks to the ShapeUp3d page over a loopback WebSocket
(`ws://127.0.0.1:5180`). Your model never leaves your computer; the site hosting ShapeUp3d sees nothing.

## Setup

1. Add it to your agent: `claude mcp add shapeup3d -- npx -y shapeup3d-mcp` (other clients: below).
2. Start an agent session and ask it: *"What is the ShapeUp3d pairing code?"*
3. In ShapeUp3d: **Agent > Connect to local agent**, enter the code, pick Read only or Read + edit, **Connect**.

Then ask the agent things like *"What have I selected? Take an iso screenshot."* or *"Draw a 40 × 30 × 15 mm
block and subtract a 12 mm hole through its centre."* Every edit is one undo step (Ctrl+Z).

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "shapeup3d": { "command": "npx", "args": ["-y", "shapeup3d-mcp"] }
  }
}
```

**Any other MCP client**: a stdio server, command `npx`, arguments `-y shapeup3d-mcp`. Needs Node.js 20 or
newer. The pairing code is also printed on stderr when it starts, and the `pairing_info` tool returns it.

## Options

| Option | Env | Default | |
| --- | --- | --- | --- |
| `--port <n>` | `SHAPEUP3D_BRIDGE_PORT` | `5180` | Loopback port the page connects to (set the same in the dialog). |
| `--allow-origin <url>` | `SHAPEUP_ORIGINS` | | Also accept pages from this origin, e.g. a self-hosted copy. Repeatable or comma-separated. |
| `--out-dir <dir>` | | `./shapeup3d-out` | Where `export_stl` with `save: true` writes STL files. |

## Security

- Listens on loopback only (127.0.0.1 and ::1). Host headers must be loopback (no DNS rebinding).
- Pages must come from an allowed origin: the official ShapeUp3d site, the local dev server
  (`http://localhost:5173`, `http://127.0.0.1:5173`) and any `--allow-origin`. Others are refused and logged.
- A page must also enter the pairing code: 8 characters, new at every start, never stored or sent to any
  server. Five wrong codes lock pairing for 60 s. One page at a time; a new pairing replaces the old one.
- In the app, Agent access is Off by default; Read only refuses every edit tool. **Stop agent** disconnects.
- Messages are size-capped and calls rate-limited (20/s, 600/min). There is no tool that runs code.

## Versions

The major version is the page/bridge protocol. If they differ, the app says what to do: reload the page,
or run `npx shapeup3d-mcp@latest`.

Licence: MIT. Full docs: [docs/mcp.md](https://github.com/jhalek90/ShapeUp3D/blob/main/docs/mcp.md).
