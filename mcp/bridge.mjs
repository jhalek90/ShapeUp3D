// The loopback WebSocket bridge between MCP server processes and the running app.
//
// One MCP process (the hub) listens on 127.0.0.1:<port>. The browser page connects to
// it as role 'app' when the user switches Agent access on. Further MCP processes (other
// agent sessions) find the port taken and connect to the hub as role 'relay'; the hub
// forwards their calls to the app, so several sessions share the one open app. If the
// hub exits, a relay takes the port over and the page reconnects to it.
//
// Auth: every connection must send the hub's random token (written to a temp file the
// dev server hands to the page); browser connections must come from an allowed origin
// (the dev server's), relays from no browser at all. Host headers must be loopback, so
// DNS rebinding can't reach it either.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

export const DEFAULT_PORT = 5180;
export const DEFAULT_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];
/** Largest message either way (a 1280 px screenshot or a big STL fits comfortably). */
export const MAX_MESSAGE_BYTES = 24 * 1024 * 1024;
/** Largest tool arguments an agent may send. */
export const MAX_ARGS_BYTES = 256 * 1024;
export const CALL_TIMEOUT_MS = 90_000;
const HELLO_TIMEOUT_MS = 5_000;
const PROTOCOL = 1;

export const NOT_CONNECTED =
  'ShapeUp3d is not connected. Ask the user to start the dev server (npm run dev), open the app and set Agent access to "Read only" or "Read + edit" (Agent menu).';

/** Where the hub publishes its token for the dev server (per port, in the OS temp folder). */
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

/** Parses one message; null if it isn't a JSON object with a string `t`. */
export function decode(data) {
  const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
  if (text.length > MAX_MESSAGE_BYTES) return null;
  try {
    const msg = JSON.parse(text);
    return msg && typeof msg === 'object' && typeof msg.t === 'string' ? msg : null;
  } catch {
    return null;
  }
}

export function encode(msg) {
  return JSON.stringify(msg);
}

function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function isLoopbackHost(host, port) {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

/**
 * Starts the bridge: hub if the port is free, otherwise relay to the hub that has it.
 * `call(tool, args)` resolves { ok, data?, image?, error? }.
 */
export function createBridge(options = {}) {
  const port = options.port ?? DEFAULT_PORT;
  const host = '127.0.0.1';
  const origins = new Set(options.origins ?? DEFAULT_ORIGINS);
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? CALL_TIMEOUT_MS;

  let role = 'starting'; // 'hub' | 'relay' | 'starting' | 'closed'
  let token = null;
  let wss = null;
  let app = null; // { ws, info }
  const relays = new Set();
  let upstream = null; // relay: socket to the hub
  let nextId = 1;
  const pending = new Map(); // id → { resolve, timer }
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
    if (!app) return Promise.resolve({ ok: false, error: NOT_CONNECTED, notConnected: true });
    const ws = app.ws;
    return track((id) => ws.send(encode({ t: 'call', id, tool, args })));
  }

  function startHub() {
    return new Promise((resolve, reject) => {
      const server = new WebSocketServer({
        host,
        port,
        maxPayload: MAX_MESSAGE_BYTES,
        verifyClient: (info, done) => {
          const origin = info.origin || info.req.headers.origin;
          if (!isLoopbackHost(info.req.headers.host, port)) return done(false, 403, 'Forbidden host');
          if (origin && !origins.has(origin)) return done(false, 403, 'Forbidden origin');
          done(true);
        },
      });
      server.once('error', reject);
      server.once('listening', () => {
        server.off('error', reject);
        server.on('error', (err) => log(`bridge error: ${err.message}`));
        wss = server;
        role = 'hub';
        token = randomBytes(24).toString('hex');
        const file = tokenFilePath(port);
        writeFileSync(file, JSON.stringify({ port, token, pid: process.pid, origins: [...origins] }));
        try {
          chmodSync(file, 0o600);
        } catch {
          /* best effort on Windows */
        }
        server.on('connection', onConnection);
        log(`bridge: listening on ws://${host}:${port} (hub)`);
        changed();
        resolve();
      });
    });
  }

  function onConnection(ws, req) {
    const origin = req.headers.origin;
    let who = null;
    const helloTimer = setTimeout(() => ws.close(4001, 'No hello'), HELLO_TIMEOUT_MS);
    ws.on('message', (data) => {
      const msg = decode(data);
      if (!msg) return;
      if (!who) {
        if (msg.t !== 'hello' || !sameToken(msg.token, token)) {
          ws.send(encode({ t: 'bye', reason: 'bad token' }));
          ws.close(4003, 'Bad token');
          return;
        }
        clearTimeout(helloTimer);
        if (msg.role === 'app' && origin) {
          who = 'app';
          if (app) {
            app.ws.send(encode({ t: 'bye', reason: 'Another ShapeUp3d window took over agent access.' }));
            app.ws.close(4000, 'Replaced');
          }
          app = { ws, info: msg.app ?? {} };
          log(`bridge: app connected (${origin})`);
          changed();
        } else if (msg.role === 'relay' && !origin) {
          who = 'relay';
          relays.add(ws);
          log('bridge: relay connected');
        } else {
          ws.close(4003, 'Bad role');
          return;
        }
        ws.send(encode({ t: 'welcome', protocol: PROTOCOL, role: who }));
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

  // ---- Relay ------------------------------------------------------------------------------

  function startRelay() {
    return new Promise((resolve, reject) => {
      const info = readTokenFile(port);
      if (!info) return reject(new Error('The bridge port is taken but no ShapeUp3d token file was found.'));
      const ws = new WebSocket(`ws://${host}:${port}`, { maxPayload: MAX_MESSAGE_BYTES });
      let welcomed = false;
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
        } else if (msg.t === 'result') settle(msg.id, { ok: !!msg.ok, data: msg.data, image: msg.image, error: msg.error, notConnected: msg.notConnected });
        else if (msg.t === 'status') settle(msg.id, { ok: true, data: { app: msg.app } });
      });
      ws.on('error', (err) => {
        if (!welcomed) reject(err);
      });
      ws.on('close', () => {
        if (!welcomed) return reject(new Error('The bridge hub refused the connection.'));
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
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    call(tool, args = {}) {
      if (Buffer.byteLength(JSON.stringify(args)) > MAX_ARGS_BYTES) return Promise.resolve({ ok: false, error: 'Arguments too large.' });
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
        const info = readTokenFile(port);
        if (info?.token === token) rmSync(tokenFilePath(port), { force: true });
      }
    },
  };
}
