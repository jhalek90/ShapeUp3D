export const ALPHABET: string;
export const CODE_LENGTH: number;
export const MAX_FAILURES: number;
export const LOCK_MS: number;
export function generateCode(random?: (n: number) => Uint8Array): string;
export function formatCode(code: string): string;
export function normalizeCode(input: unknown): string | null;
export type PairingResult = { ok: true } | { ok: false; reason: 'locked' | 'bad_code'; retryInMs?: number; attemptsLeft?: number };
export class PairingGuard {
  constructor(options?: { code?: string; maxFailures?: number; lockMs?: number; now?: () => number });
  readonly code: string;
  readonly display: string;
  lockedFor(): number;
  attempt(input: unknown): PairingResult;
}
