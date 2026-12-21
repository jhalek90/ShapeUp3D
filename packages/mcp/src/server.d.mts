import type { Bridge } from './bridge.mjs';
import type { ToolSpec } from './catalog.mjs';
export const SERVER_VERSION: string;
export const LOCAL_TOOLS: ToolSpec[];
export function safeFileName(name: unknown): string;
export function createMcpServer(bridge: Bridge, options?: { outDir?: string }): { connect(transport: unknown): Promise<void> };
