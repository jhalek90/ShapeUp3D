import { AgentError, HANDLERS, type AccessMode, type AgentHost } from './handlers';

// The page's side of the bridge protocol (packages/mcp/src/bridge.mjs is the other side):
// JSON text messages, { t: 'hello' | 'welcome' | 'bye' | 'call' | 'result', ... }. Calls
// are checked here before any handler runs: size, access mode, rate.

/** Must equal PROTOCOL in packages/mcp/src/protocol.mjs (a test checks). */
export const PROTOCOL = 1;
/** Largest call message the page accepts. */
export const MAX_CALL_BYTES = 512 * 1024;
/** Most calls per second and per minute (all agents together). */
export const RATE_PER_SECOND = 20;
export const RATE_PER_MINUTE = 600;
export const LOG_SIZE = 50;

export interface CallMessage {
  t: 'call';
  id: number;
  tool: string;
  args: Record<string, unknown>;
}

export type IncomingMessage =
  | CallMessage
  | { t: 'welcome'; protocol: number; version: string; session?: string }
  | { t: 'bye'; code: string; reason: string };

export interface HelloMessage {
  t: 'hello';
  role: 'app';
  protocol: number;
  app: Record<string, unknown>;
  /** One of: the dev server's token, the user's pairing code, or the session from a pairing. */
  token?: string;
  code?: string;
  session?: string;
}

/** What to tell the user if the bridge speaks another protocol; null if it matches. */
export function protocolMismatch(bridgeProtocol: number): string | null {
  if (bridgeProtocol === PROTOCOL) return null;
  return bridgeProtocol < PROTOCOL || !Number.isFinite(bridgeProtocol)
    ? `Your shapeup3d-mcp bridge is older than this page (protocol ${bridgeProtocol} vs ${PROTOCOL}). Update it: run npx shapeup3d-mcp@latest, then restart your agent session.`
    : `This page is older than your shapeup3d-mcp bridge (protocol ${PROTOCOL} vs ${bridgeProtocol}). Reload the page to update it.`;
}

export interface ResultMessage {
  t: 'result';
  id: number;
  ok: boolean;
  data?: unknown;
  image?: { base64: string; mime: string };
  error?: string;
}

/** Parses a message from the bridge; null if it is too big or malformed. */
export function decodeMessage(text: unknown): IncomingMessage | null {
  if (typeof text !== 'string' || text.length > MAX_CALL_BYTES) return null;
  let msg: unknown;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  if (m.t === 'call') {
    if (typeof m.id !== 'number' || typeof m.tool !== 'string') return null;
    const args = m.args ?? {};
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return null;
    return { t: 'call', id: m.id, tool: m.tool, args: args as Record<string, unknown> };
  }
  if (m.t === 'welcome') {
    return { t: 'welcome', protocol: Number(m.protocol), version: typeof m.version === 'string' ? m.version.slice(0, 32) : '', ...(typeof m.session === 'string' ? { session: m.session } : {}) };
  }
  if (m.t === 'bye') return { t: 'bye', code: typeof m.code === 'string' ? m.code : '', reason: String(m.reason ?? '').slice(0, 500) };
  return null;
}

export function encodeMessage(msg: ResultMessage | HelloMessage): string {
  return JSON.stringify(msg);
}

/** Sliding-window limiter: at most `perSecond` in any second and `perMinute` in any minute. */
export class RateLimiter {
  private times: number[] = [];
  constructor(
    private readonly perSecond = RATE_PER_SECOND,
    private readonly perMinute = RATE_PER_MINUTE,
  ) {}

  allow(now = Date.now()): boolean {
    this.times = this.times.filter((t) => now - t < 60_000);
    const lastSecond = this.times.filter((t) => now - t < 1000).length;
    if (lastSecond >= this.perSecond || this.times.length >= this.perMinute) return false;
    this.times.push(now);
    return true;
  }
}

export interface LogEntry {
  time: number;
  tool: string;
  ok: boolean;
  /** The result's message or the error. */
  text: string;
  ms: number;
}

/** Whether `mode` allows `tool`; an error message if not. */
export function checkAccess(tool: string, mode: AccessMode): string | null {
  const h = HANDLERS[tool];
  if (!h) return `Unknown tool ${tool}.`;
  if (mode === 'off') return 'Agent access is off in ShapeUp3d.';
  if (h.access === 'edit' && mode !== 'edit') return `${tool} changes the model, but Agent access is "Read only". Ask the user to switch it to "Read + edit" (Agent menu).`;
  return null;
}

/**
 * Runs calls one at a time (an edit never interleaves with another), after the
 * access, rate and size checks, and keeps the last 50 in a log for the Agent log panel.
 */
export class Dispatcher {
  readonly log: LogEntry[] = [];
  onLog: (entry: LogEntry) => void = () => {};
  private queue: Promise<unknown> = Promise.resolve();
  private readonly limiter: RateLimiter;

  constructor(
    private readonly host: AgentHost,
    private readonly mode: () => AccessMode,
    limiter?: RateLimiter,
  ) {
    this.limiter = limiter ?? new RateLimiter();
  }

  handle(call: CallMessage): Promise<ResultMessage> {
    const run = this.queue.then(() => this.run(call));
    this.queue = run.catch(() => {});
    return run;
  }

  private async run(call: CallMessage): Promise<ResultMessage> {
    const t0 = performance.now();
    let result: ResultMessage;
    const refused = checkAccess(call.tool, this.mode()) ?? (this.limiter.allow() ? null : 'Too many calls: slow down (at most 20 a second, 600 a minute).');
    if (refused) result = { t: 'result', id: call.id, ok: false, error: refused };
    else {
      try {
        const r = await HANDLERS[call.tool]!.run(this.host, call.args, { mode: this.mode() });
        result = { t: 'result', id: call.id, ok: true, data: r.data, ...(r.image ? { image: r.image } : {}) };
      } catch (err) {
        const message = err instanceof AgentError ? err.message : `${call.tool} failed: ${(err as Error)?.message ?? String(err)}`;
        if (!(err instanceof AgentError)) console.warn('Agent tool failed', err);
        result = { t: 'result', id: call.id, ok: false, error: message };
      }
    }
    const data = result.data as { message?: unknown } | undefined;
    const entry: LogEntry = {
      time: Date.now(),
      tool: call.tool,
      ok: result.ok,
      text: result.ok ? (typeof data?.message === 'string' ? data.message : 'OK') : (result.error ?? 'Failed'),
      ms: Math.round(performance.now() - t0),
    };
    this.log.push(entry);
    if (this.log.length > LOG_SIZE) this.log.shift();
    this.onLog(entry);
    return result;
  }
}
