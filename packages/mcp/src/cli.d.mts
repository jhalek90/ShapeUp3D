export const USAGE: string;
export function parseArgs(argv: string[], env?: Record<string, string | undefined>): { port: number; extraOrigins: string[]; outDir: string | null; help: boolean; version: boolean };
export function main(argv?: string[], defaults?: { outDir?: string }): Promise<void>;
