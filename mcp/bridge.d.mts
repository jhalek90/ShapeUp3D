export const DEFAULT_PORT: number;
export const DEFAULT_ORIGINS: string[];
export function tokenFilePath(port: number): string;
export function readTokenFile(port: number): { port: number; token: string; pid: number } | null;
export interface Bridge {
  ready: Promise<void>;
  port: number;
  readonly role: 'hub' | 'relay' | 'starting' | 'closed';
  readonly appConnected: boolean;
  call(tool: string, args?: Record<string, unknown>): Promise<{ ok: boolean; data?: unknown; image?: { base64: string; mime: string }; error?: string }>;
  close(): Promise<void>;
}
export function createBridge(options?: { port?: number; origins?: string[]; log?: (m: string) => void; timeoutMs?: number }): Bridge;
