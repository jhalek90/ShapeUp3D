export const HOSTED_ORIGINS: string[];
export const DEV_ORIGINS: string[];
export function normalizeOrigin(value: unknown): string | null;
export function splitOrigins(value: unknown): string[];
export function buildAllowlist(extra?: string[], options?: { defaults?: string[] }): { origins: string[]; invalid: string[] };
export function isOriginAllowed(origin: unknown, allowlist: string[]): boolean;
