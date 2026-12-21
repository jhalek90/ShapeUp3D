import { BRIDGE_INFO_PATH } from './bridgeInfo';
import type { AccessMode, AgentHost } from './handlers';
import { decodeMessage, Dispatcher, encodeMessage, PROTOCOL, protocolMismatch, type HelloMessage, type LogEntry } from './protocol';

// The page's bridge connection (loaded only once Agent access is switched on). It
// connects to ws://127.0.0.1:<port> (loopback only, never anywhere else) and answers
// tool calls until stopped. Two ways in:
// - Pairing (hosted app): the user types the bridge's pairing code once; the bridge
//   answers with a session id, kept in memory only, for reconnects of this page.
// - Dev token (the repo's dev server): the page fetches the bridge's token from the dev
//   server, reconnecting by itself while agent sessions come and go.

export type BridgeState = 'waiting' | 'connecting' | 'connected' | 'replaced' | 'refused' | 'unpaired';

/** Why the bridge refused us (the `code` of its bye message), or why we gave up. */
export type Refusal = 'bad_code' | 'locked' | 'origin' | 'protocol' | 'session' | 'token' | 'blocked' | 'not_running';

export interface Pairing {
  port: number;
  code: string;
}

const RETRY_MS = 3000;

export class BridgeClient {
  private ws: WebSocket | null = null;
  private timer: number | undefined;
  private stopped = false;
  private pairing: Pairing | null = null;
  private session: string | null = null;
  private sessionPort = 0;
  /** The last refusal, for the dialog's troubleshooting hint. */
  refusal: Refusal | null = null;
  /** The bridge's package version once connected. */
  bridgeVersion = '';
  readonly dispatcher: Dispatcher;

  constructor(
    host: AgentHost,
    mode: () => AccessMode,
    private readonly onState: (state: BridgeState, detail: string) => void,
    onLog: (entry: LogEntry) => void,
    /** Whether the dev server's token endpoint exists (dev builds). */
    private readonly devToken = import.meta.env.DEV,
  ) {
    this.dispatcher = new Dispatcher(host, mode);
    this.dispatcher.onLog = onLog;
  }

  /** Whether this page holds a pairing (a code to try or a session to resume). */
  get paired(): boolean {
    return !!(this.pairing || this.session);
  }

  /** Pairs with a code (replacing any earlier pairing) and connects. */
  pair(pairing: Pairing): void {
    this.pairing = pairing;
    this.session = null;
    this.close();
    this.start();
  }

  /** Forgets the pairing (Disconnect / Stop agent). */
  unpair(): void {
    this.pairing = null;
    this.session = null;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.close();
  }

  private close(): void {
    clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000, 'Agent access switched off');
  }

  private retry(): void {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = window.setTimeout(() => void this.connect(), RETRY_MS);
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.ws) return;
    let port: number;
    let auth: Pick<HelloMessage, 'token' | 'code' | 'session'>;
    if (this.session) {
      port = this.sessionPort;
      auth = { session: this.session };
    } else if (this.pairing) {
      port = this.pairing.port;
      auth = { code: this.pairing.code };
    } else if (this.devToken) {
      let info: { port?: unknown; token?: unknown; error?: unknown };
      try {
        const res = await fetch(BRIDGE_INFO_PATH, { cache: 'no-store' });
        info = await res.json();
      } catch {
        info = { error: 'Agent access needs the ShapeUp3d dev server (npm run dev), or pair with a local bridge: Agent > Connect to local agent.' };
      }
      if (this.stopped || this.ws || this.paired) return;
      port = Number(info.port);
      if (typeof info.token !== 'string' || !validPort(port)) {
        this.onState('waiting', typeof info.error === 'string' ? info.error : 'Waiting for an agent session to start the MCP server.');
        this.retry();
        return;
      }
      auth = { token: info.token };
    } else {
      this.onState('unpaired', 'Not paired: choose Agent > Connect to local agent and enter the pairing code your bridge shows.');
      return;
    }
    if (!validPort(port)) {
      this.giveUp('not_running', 'The port must be a number from 1024 to 65535.');
      return;
    }

    this.onState('connecting', `Connecting to the agent bridge on port ${port}…`);
    // Loopback only: the address is fixed here; only the port comes from outside.
    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}`);
    } catch (err) {
      // Some browsers refuse ws:// from an https page outright (mixed content).
      this.giveUp('blocked', `This browser blocked the connection to the local bridge (${(err as Error)?.name ?? 'error'}). Try Chrome, Edge or Firefox, or run ShapeUp3d locally.`);
      return;
    }
    this.ws = ws;
    let welcomed = false;
    let bye: { code: string; reason: string } | null = null;
    ws.onopen = () => ws.send(encodeMessage({ t: 'hello', role: 'app', protocol: PROTOCOL, app: { name: 'ShapeUp3d' }, ...auth }));
    ws.onmessage = (ev) => {
      const msg = decodeMessage(ev.data);
      if (!msg) return;
      if (msg.t === 'welcome') {
        const mismatch = protocolMismatch(msg.protocol);
        if (mismatch) {
          bye = { code: 'protocol', reason: mismatch };
          ws.close(1000, 'Protocol mismatch');
          return;
        }
        welcomed = true;
        this.refusal = null;
        this.bridgeVersion = msg.version;
        if (msg.session) {
          // Paired: keep only the session (in memory) for reconnects; drop the code.
          this.session = msg.session;
          this.sessionPort = port;
          this.pairing = null;
        }
        this.onState('connected', `Connected to the agent bridge on port ${port}${msg.version ? ` (shapeup3d-mcp ${msg.version})` : ''}.`);
      } else if (msg.t === 'bye') bye = { code: msg.code, reason: msg.reason };
      else if (msg.t === 'call') {
        void this.dispatcher.handle(msg).then((r) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(encodeMessage(r));
        });
      }
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (this.stopped || this.ws) return;
      const b = bye as { code: string; reason: string } | null;
      if (b?.code === 'replaced' || b?.reason.startsWith('Another')) {
        this.stopped = true;
        this.onState('replaced', b.reason);
        return;
      }
      if (b && b.code !== 'token') {
        // Refused: retrying the same thing can't help (and wrong codes count toward the lockout).
        if (b.code === 'session' || b.code === 'bad_code' || b.code === 'locked') this.unpair();
        this.giveUp(b.code as Refusal, b.reason);
        return;
      }
      if (welcomed) this.onState('waiting', this.session ? 'The bridge connection dropped; reconnecting…' : 'The agent session ended; waiting for another.');
      else if (this.paired) {
        this.refusal = 'not_running';
        this.onState('waiting', `No agent bridge answers on port ${port}. Start it (npx shapeup3d-mcp, or your agent session); retrying…`);
      } else this.onState('waiting', 'Waiting for an agent session to start the MCP server.');
      this.retry();
    };
    ws.onerror = () => {};
  }

  private giveUp(refusal: Refusal, reason: string): void {
    this.refusal = refusal;
    this.stopped = true;
    this.onState('refused', reason);
  }
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}
