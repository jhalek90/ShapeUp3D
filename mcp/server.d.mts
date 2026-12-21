import type { Bridge } from './bridge.mjs';
export const SERVER_VERSION: string;
export function safeFileName(name: unknown): string;
export function createMcpServer(bridge: Bridge, options?: { outDir?: string }): { connect(transport: unknown): Promise<void> };
