// The loopback WebSocket bridge between MCP server processes and the ShapeUp3d page.
//
// One MCP process (the hub) listens on 127.0.0.1:<port> (and [::1]:<port> when the
// machine has IPv6). The page connects to it as role 'app' when the user switches Agent
// access on. Further MCP processes (other agent sessions) find the port taken and
// connect to the hub as role 'relay'; the hub forwards their calls to the app, so
// several sessions share the one open app. If the hub exits, a relay takes the port
// over and the page reconnects (a hosted page needs the new hub's pairing code).
//
// Who may connect:
// - Host header must be loopback (stops DNS rebinding).
// - Browser connections (role 'app') must come from an allowlisted Origin (origins.mjs)
//   and prove themselves with one of: the session's pairing code (hosted pages; typed by
//   the user, rate limited), the session id handed out at the last pairing (reconnects
//   of that same page), or the hub's random token (the repo's dev server hands it to
//   pages it serves). One page at a time: a new pairing replaces the old page.
// - Relays must send the token (read from a per-user temp file) and no Origin.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { buildAllowlist, isOriginAllowed } from './origins.mjs';
import { PairingGuard, formatCode } from './pairing.mjs';
import { PACKAGE_NAME, PROTOCOL, VERSION, protocolMismatchMessage } from './protocol.mjs';

export const DEFAULT_PORT = 5180;
/** Largest message either way (a 1280 px screenshot or a big STL fits comfortably). */
export const MAX_MESSAGE_BYTES = 24 * 1024 * 1024;
/** Largest tool arguments an agent may send. */
export const MAX_ARGS_BYTES = 256 * 1024;
export const CALL_TIMEOUT_MS = 90_000;
const HELLO_TIMEOUT_MS = 5_000;

/** Close codes the page turns into plain messages. */
export const CLOSE = { replaced: 4000, noHello: 4001, refused: 4003, protocol: 4004, locked: 4029 };

/** What the agent is told when no page is connected (includes the pairing code to pass on). */
export function notConnectedMessage(port, code) {
  const pair = code
    ? ` For the hosted app: in ShapeUp3d choose Agent > Connect to local agent, enter port ${port} and pairing code ${formatCode(code)}, and pick an access mode.`
    : '';
  return `ShapeUp3d is not connected. Ask the user to open ShapeUp3d and switch Agent access to "Read only" or "Read + edit" (Agent menu).${pair} Local dev: the dev server (npm run dev) connects by itself.`;
}

/** Where the hub publishes its token (and pairing code) for relays and the dev server. */
export function tokenFilePath(port) {
  return join(tmpdir(), `shapeup3d-agent-bridge-${port}.json`);
}

export function readTokenFile(port) {
  try {
    const info = JSON.parse(readFileSync(tokenFilePath(port), 'utf8'));
    return typeof info.token === 'string' ? info : null;
  } catch {
    return null;
  }
}

/** Parses one message; null if it is too big or isn't a JSON object with a string `t`. */
export function decode(data) {
  const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
  if (text.length > MAX_MESSAGE_BYTES) return null;
  try {
    const msg = JSON.parse(text);
    return msg && typeof msg === 'object' && !Array.isArray(msg) && typeof msg.t === 'string' ? msg : null;
  } catch {
    return null;
  }
}

export function encode(msg) {
  return JSON.stringify(msg);
}

/** Whether tool arguments are small enough to forward. */
export function argsWithinLimit(args) {
  try {
    return Buffer.byteLength(JSON.stringify(args ?? {})) <= MAX_ARGS_BYTES;
  } catch {
    return false;
  }
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function isLoopbackHost(host, port) {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

/**
 * Starts the bridge: hub if the port is free, otherwise relay to the hub that has it.
 * `call(tool, args)` resolves { ok, data?, image?, error? }.
 * Options: port, origins (allowlist; default buildAllowlist()), pairing (a PairingGuard;
 * default a fresh one), log, timeoutMs, ipv6 (default true).
 */
export function createBridge(options = {}) {
  const port = options.port ?? DEFAULT_PORT;
  const origins = options.origins ?? buildAllowlist().origins;
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
  const guard = options.pairing ?? new PairingGuard();

  let role = 'starting'; // 'hub' | 'relay' | 'starting' | 'closed'
  let token = null;
  let session = null; // the paired page's session id (hosted pages reconnect with it)
  const servers = [];
  let wss = null;
  let app = null; // { ws, info, origin }
  const relays = new Set();
  let upstream = null; // relay: socket to the hub
  let nextId = 1;
  const pending = new Map(); // id -> { resolve, timer }
  let retryTimer = null;
  const listeners = new Set();
  const changed = () => listeners.forEach((fn) => fn());

  function settle(id, result) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    p.resolve(result);
  }

  function failAll(error) {
    for (const id of [...pending.keys()]) settle(id, { ok: false, error });
  }

  function track(send) {
    return new Promise((resolve) => {
      const id = nextId++;
      const timer = setTimeout(() => settle(id, { ok: false, error: 'ShapeUp3d did not answer in time.' }), timeoutMs);
      pending.set(id, { resolve, timer });
      send(id);
    });
  }

  // ---- Hub --------------------------------------------------------------------------------

  function hubCall(tool, args) {
    if (!app) return Promise.resolve({ ok: false, error: notConnectedMessage(port, guard.code), notConnected: true });
    const ws = app.ws;
    return track((id) => ws.send(encode({ t: 'call', id, tool, args })));
  }

  function listen(host) {
    return new Promise((resolve, reject) => {
      const http = createServer((_req, res) => {
        res.writeHead(426, { 'Content-Type': 'text/plain' });
        res.end('ShapeUp3d agent bridge: WebSocket only.\n');
      });
      http.once('error', reject);
      http.listen(port, host, () => {
        http.off('error', reject);
        http.on('error', (err) => log(`bridge error: ${err.message}`));
        http.on('upgrade', (req, socket, head) => {
          if (!isLoopbackHost(req.headers.host, port)) {
            log(`bridge: refused a connection with host ${JSON.stringify(req.headers.host ?? '')} (not loopback)`);
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req));
        });
        resolve(http);
      });
    });
  }

  async function startHub() {
    wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
    try {
      servers.push(await listen('127.0.0.1'));
    } catch (err) {
      wss.close();
      wss = null;
      throw err;
    }
    // IPv6 loopback too, best effort (machines without IPv6, or the port taken there).
    if (options.ipv6 !== false) {
      try {
        servers.push(await listen('::1'));
      } catch {
        /* IPv4 loopback is enough: the page connects to 127.0.0.1 */
      }
    }
    role = 'hub';
    token = randomBytes(24).toString('hex');
    const file = tokenFilePath(port);
    writeFileSync(file, JSON.stringify({ port, token, code: guard.code, pid: process.pid, version: VERSION, protocol: PROTOCOL, origins }));
    try {
      chmodSync(file, 0o600);
    } catch {
      /* best effort on Windows */
    }
    log(`bridge: listening on ws://127.0.0.1:${port} (hub, ${PACKAGE_NAME} ${VERSION}, protocol ${PROTOCOL})`);
    changed();
  }

  function refuse(ws, code, reason, closeCode = CLOSE.refused) {
    ws.send(encode({ t: 'bye', code, reason }));
    ws.close(closeCode, code);
  }

  function onConnection(ws, req) {
    const origin = req.headers.origin;
    if (origin !== undefined && !isOriginAllowed(origin, origins)) {
      log(`bridge: refused page from ${origin} (not on the allowlist; start the bridge with --allow-origin ${origin} to allow it)`);
      refuse(ws, 'origin', `This page's address (${origin}) is not allowed by the bridge. If you trust it, restart the bridge with --allow-origin ${origin}.`);
      return;
    }
    let who = null;
    const helloTimer = setTimeout(() => ws.close(CLOSE.noHello, 'No hello'), HELLO_TIMEOUT_MS);
    ws.on('message', (data) => {
      const msg = decode(data);
      if (!msg) return;
      if (!who) {
        clearTimeout(helloTimer);
        who = hello(ws, msg, origin);
        return;
      }
      if (who === 'app' && msg.t === 'result') settle(msg.id, { ok: !!msg.ok, data: msg.data, image: msg.image, error: msg.error });
      else if (who === 'relay' && msg.t === 'call') {
        void hubCall(msg.tool, msg.args).then((r) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(encode({ t: 'result', id: msg.id, ...r }));
        });
      } else if (who === 'relay' && msg.t === 'status') {
        ws.send(encode({ t: 'status', id: msg.id, app: app ? app.info : null }));
      }
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (who === 'app' && app?.ws === ws) {
        app = null;
        failAll('ShapeUp3d disconnected (Agent access was switched off, the page closed or Stop agent was pressed).');
        log('bridge: app disconnected');
        changed();
      }
      if (who === 'relay') relays.delete(ws);
    });
    ws.on('error', () => {});
  }

  /** Checks the first message; returns the connection's role, or null (and closes) if refused. */
  function hello(ws, msg, origin) {
    if (msg.t !== 'hello') {
      refuse(ws, 'hello', 'Expected hello.');
      return null;
    }
    const mismatch = protocolMismatchMessage(msg.protocol);
    if (mismatch) {
      log(`bridge: refused a ${msg.role === 'relay' ? 'relay' : 'page'} speaking protocol ${msg.protocol}`);
      refuse(ws, 'protocol', mismatch, CLOSE.protocol);
      return null;
    }
    if (msg.role === 'relay') {
      if (origin !== undefined || !sameSecret(msg.token, token)) {
        refuse(ws, 'token', 'Bad token.');
        return null;
      }
      relays.add(ws);
      log('bridge: relay connected');
      ws.send(encode({ t: 'welcome', protocol: PROTOCOL, version: VERSION, role: 'relay' }));
      return 'relay';
    }
    if (msg.role !== 'app' || origin === undefined) {
      refuse(ws, 'role', 'Bad role.');
      return null;
    }
    let how = null;
    if (msg.token !== undefined) {
      if (sameSecret(msg.token, token)) how = 'token';
      else {
        refuse(ws, 'token', 'The dev-server token is out of date; reload the page.');
        return null;
      }
    } else if (msg.session !== undefined) {
      if (session && sameSecret(msg.session, session)) how = 'session';
      else {
        refuse(ws, 'session', 'This page was unpaired (another page paired, or the bridge restarted). Enter the pairing code again.');
        return null;
      }
    } else {
      const r = guard.attempt(msg.code);
      if (!r.ok) {
        const secs = Math.ceil((r.retryInMs ?? 0) / 1000);
        log(r.reason === 'locked' ? `bridge: wrong pairing code from ${origin}; pairing locked for ${secs} s` : `bridge: wrong pairing code from ${origin} (${r.attemptsLeft} tries left before a lockout)`);
        if (r.reason === 'locked') refuse(ws, 'locked', `Too many wrong pairing codes. Try again in ${secs} s.`, CLOSE.locked);
        else refuse(ws, 'bad_code', `Wrong pairing code (${r.attemptsLeft} ${r.attemptsLeft === 1 ? 'try' : 'tries'} left before a 60 s lockout). Ask your agent for the code (pairing_info) or check the bridge's output.`);
        return null;
      }
      how = 'code';
    }
    if (app) {
      app.ws.send(encode({ t: 'bye', code: 'replaced', reason: 'Another ShapeUp3d window took over agent access.' }));
      app.ws.close(CLOSE.replaced, 'Replaced');
    }
    // A pairing (or a token connection) starts a new page session; the old page's session
    // id stops working. A session reconnect keeps its id.
    if (how !== 'session') session = how === 'code' ? randomBytes(16).toString('hex') : null;
    app = { ws, info: typeof msg.app === 'object' && msg.app ? msg.app : {}, origin };
    log(`bridge: app connected (${origin}, ${how === 'code' ? 'paired with the code' : how})`);
    ws.send(encode({ t: 'welcome', protocol: PROTOCOL, version: VERSION, role: 'app', ...(how !== 'token' ? { session } : {}) }));
    changed();
    return 'app';
  }

  // ---- Relay ------------------------------------------------------------------------------

  function startRelay() {
    return new Promise((resolve, reject) => {
      const info = readTokenFile(port);
      if (!info) return reject(new Error('The bridge port is taken but no ShapeUp3d token file was found.'));
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { maxPayload: MAX_MESSAGE_BYTES });
      let welcomed = false;
      let refusal = null;
      ws.on('open', () => ws.send(encode({ t: 'hello', role: 'relay', token: info.token, protocol: PROTOCOL })));
      ws.on('message', (data) => {
        const msg = decode(data);
        if (!msg) return;
        if (msg.t === 'welcome') {
          welcomed = true;
          upstream = ws;
          role = 'relay';
          log(`bridge: relaying through the hub on port ${port}`);
          changed();
          resolve();
        } else if (msg.t === 'bye') refusal = String(msg.reason ?? '');
        else if (msg.t === 'result') settle(msg.id, { ok: !!msg.ok, data: msg.data, image: msg.image, error: msg.error, notConnected: msg.notConnected });
        else if (msg.t === 'status') settle(msg.id, { ok: true, data: { app: msg.app } });
      });
      ws.on('error', (err) => {
        if (!welcomed) reject(err);
      });
      ws.on('close', () => {
        if (!welcomed) return reject(new Error(`The bridge hub refused the connection${refusal ? `: ${refusal}` : '.'}`));
        if (upstream === ws) upstream = null;
        failAll('The bridge hub went away; reconnecting.');
        if (role !== 'closed') {
          role = 'starting';
          changed();
          scheduleStart(200);
        }
      });
    });
  }

  function relayCall(tool, args) {
    const ws = upstream;
    if (!ws) return Promise.resolve({ ok: false, error: 'The agent bridge is still starting; try again in a moment.' });
    return track((id) => ws.send(encode({ t: 'call', id, tool, args })));
  }

  // ---- Start / retry ----------------------------------------------------------------------

  async function start() {
    if (role === 'closed') return;
    try {
      await startHub();
      return;
    } catch (err) {
      if (err.code !== 'EADDRINUSE') {
        log(`bridge: can't listen on ${port}: ${err.message}`);
        scheduleStart(5000);
        return;
      }
    }
    try {
      await startRelay();
    } catch (err) {
      log(`bridge: ${err.message} Retrying.`);
      scheduleStart(2000);
    }
  }

  function scheduleStart(ms) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => void start(), ms);
  }

  const ready = start();

  return {
    ready,
    port,
    origins,
    get role() {
      return role;
    },
    /** True when this process can reach a connected app (hub only; relays ask the hub). */
    get appConnected() {
      return role === 'hub' && !!app;
    },
    get appInfo() {
      return app?.info ?? null;
    },
    /**
     * The pairing code the user types into the page: this hub's, or (for a relay) the
     * hub's from the token file.
     */
    pairingInfo() {
      const code = role === 'relay' ? readTokenFile(port)?.code : guard.code;
      return {
        code: typeof code === 'string' ? formatCode(code) : null,
        port,
        role,
        allowed_origins: role === 'relay' ? (readTokenFile(port)?.origins ?? origins) : origins,
        locked_for_seconds: role === 'hub' ? Math.ceil(guard.lockedFor() / 1000) : 0,
        connected: role === 'hub' ? !!app : null,
        page_origin: app?.origin ?? null,
      };
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    call(tool, args = {}) {
      if (!argsWithinLimit(args)) return Promise.resolve({ ok: false, error: 'Arguments too large.' });
      if (role === 'hub') return hubCall(tool, args);
      if (role === 'relay') return relayCall(tool, args);
      return Promise.resolve({ ok: false, error: 'The agent bridge is still starting; try again in a moment.' });
    },
    async close() {
      role = 'closed';
      clearTimeout(retryTimer);
      failAll('The MCP server is shutting down.');
      upstream?.close();
      if (wss) {
        for (const c of wss.clients) c.terminate();
        await new Promise((r) => wss.close(() => r()));
        await Promise.all(servers.map((s) => new Promise((r) => s.close(() => r()))));
        const info = readTokenFile(port);
        if (info?.token === token) rmSync(tokenFilePath(port), { force: true });
      }
    },
  };
}
