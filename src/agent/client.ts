import { BRIDGE_INFO_PATH } from './bridgeInfo';
import type { AccessMode, AgentHost } from './handlers';
import { decodeMessage, Dispatcher, encodeMessage, PROTOCOL, type LogEntry } from './protocol';

// The page's bridge connection (loaded only once Agent access is switched on). It asks
// the dev server for the MCP server's port and token, connects to ws://127.0.0.1:<port>
// (loopback only, never anywhere else) and answers tool calls until stopped,
// reconnecting while an agent session comes and goes.

export type BridgeState = 'waiting' | 'connecting' | 'connected' | 'replaced';

const RETRY_MS = 3000;

export class BridgeClient {
  private ws: WebSocket | null = null;
  private timer: number | undefined;
  private stopped = false;
  readonly dispatcher: Dispatcher;

  constructor(
    host: AgentHost,
    mode: () => AccessMode,
    private readonly onState: (state: BridgeState, detail: string) => void,
    onLog: (entry: LogEntry) => void,
  ) {
    this.dispatcher = new Dispatcher(host, mode);
    this.dispatcher.onLog = onLog;
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.ws?.close(1000, 'Agent access switched off');
    this.ws = null;
  }

  private retry(): void {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = window.setTimeout(() => void this.connect(), RETRY_MS);
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.ws) return;
    let info: { port?: unknown; token?: unknown; error?: unknown };
    try {
      const res = await fetch(BRIDGE_INFO_PATH, { cache: 'no-store' });
      info = await res.json();
    } catch {
      info = { error: 'Agent access needs the ShapeUp3d dev server (npm run dev).' };
    }
    if (this.stopped) return;
    const port = Number(info.port);
    if (typeof info.token !== 'string' || !Number.isInteger(port) || port < 1024 || port > 65535) {
      this.onState('waiting', typeof info.error === 'string' ? info.error : 'Waiting for an agent session to start the MCP server.');
      this.retry();
      return;
    }
    this.onState('connecting', `Connecting to the agent bridge on port ${port}…`);
    // Loopback only: the address is fixed here, the dev server only supplies the port.
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    this.ws = ws;
    let welcomed = false;
    ws.onopen = () => ws.send(encodeMessage({ t: 'hello', role: 'app', token: info.token as string, protocol: PROTOCOL, app: { name: 'ShapeUp3d' } }));
    ws.onmessage = (ev) => {
      const msg = decodeMessage(ev.data);
      if (!msg) return;
      if (msg.t === 'welcome') {
        welcomed = true;
        this.onState('connected', 'An agent session is connected.');
      } else if (msg.t === 'bye') {
        if (msg.reason.startsWith('Another')) {
          this.stopped = true;
          this.onState('replaced', msg.reason);
        }
      } else if (msg.t === 'call') {
        void this.dispatcher.handle(msg).then((r) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(encodeMessage(r));
        });
      }
    };
    ws.onclose = () => {
      if (this.ws === ws) this.ws = null;
      if (this.stopped) return;
      this.onState('waiting', welcomed ? 'The agent session ended; waiting for another.' : 'Waiting for an agent session to start the MCP server.');
      this.retry();
    };
    ws.onerror = () => {};
  }
}
