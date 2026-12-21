import type { PairingGuard } from './pairing.mjs';
export const DEFAULT_PORT: number;
export const MAX_MESSAGE_BYTES: number;
export const MAX_ARGS_BYTES: number;
export const CLOSE: { replaced: number; noHello: number; refused: number; protocol: number; locked: number };
export function notConnectedMessage(port: number, code?: string | null): string;
export function tokenFilePath(port: number): string;
export function readTokenFile(port: number): { port: number; token: string; code?: string; pid: number; origins?: string[] } | null;
export function decode(data: unknown): ({ t: string } & Record<string, unknown>) | null;
export function encode(msg: unknown): string;
export function argsWithinLimit(args: unknown): boolean;
export function isLoopbackHost(host: string | undefined, port: number): boolean;
export interface PairingInfo {
  code: string | null;
  port: number;
  role: string;
  allowed_origins: string[];
  locked_for_seconds: number;
  connected: boolean | null;
  page_origin: string | null;
}
export interface Bridge {
  ready: Promise<void>;
  port: number;
  origins: string[];
  readonly role: 'hub' | 'relay' | 'starting' | 'closed';
  readonly appConnected: boolean;
  pairingInfo(): PairingInfo;
  call(tool: string, args?: Record<string, unknown>): Promise<{ ok: boolean; data?: unknown; image?: { base64: string; mime: string }; error?: string }>;
  close(): Promise<void>;
}
export function createBridge(options?: { port?: number; origins?: string[]; pairing?: PairingGuard; log?: (m: string) => void; timeoutMs?: number; ipv6?: boolean }): Bridge;
