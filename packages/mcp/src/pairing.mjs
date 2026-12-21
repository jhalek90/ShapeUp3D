// Pairing codes: how a hosted page (which can't read local files) proves the user wants
// it connected. The bridge makes a short code at start, shows it to the user (stderr,
// the pairing_info tool, get_status while not connected), and the user types it into
// the page once. Wrong codes are rate limited: 5 failures lock pairing for 60 s.
//
// 8 Crockford base32 characters = 40 bits. At 5 guesses a minute, guessing takes on
// average about 200,000 years, and only pages from an allowed origin can guess at all.

import { randomBytes, timingSafeEqual } from 'node:crypto';

/** Crockford base32: no I, L, O or U, so the code is easy to read aloud and type. */
export const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_LENGTH = 8;
export const MAX_FAILURES = 5;
export const LOCK_MS = 60_000;

/** A fresh random code, CODE_LENGTH characters from ALPHABET (unbiased: 32 divides 256). */
export function generateCode(random = randomBytes) {
  const bytes = random(CODE_LENGTH);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[bytes[i] % 32];
  return code;
}

/** The code as shown to people: ABCD-EFGH. */
export function formatCode(code) {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/**
 * What the user typed, in canonical form: case and separators (spaces, dashes) ignored,
 * and the look-alikes Crockford allows mapped (I, L -> 1; O -> 0). Null if it can't be
 * a code.
 */
export function normalizeCode(input) {
  if (typeof input !== 'string' || input.length > 64) return null;
  const s = input
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
  if (s.length !== CODE_LENGTH) return null;
  for (const ch of s) if (!ALPHABET.includes(ch)) return null;
  return s;
}

/**
 * Checks pairing attempts against the session's code, with the lockout. `now` is
 * injectable for tests.
 */
export class PairingGuard {
  constructor({ code = generateCode(), maxFailures = MAX_FAILURES, lockMs = LOCK_MS, now = () => Date.now() } = {}) {
    this.code = code;
    this.maxFailures = maxFailures;
    this.lockMs = lockMs;
    this.now = now;
    this.failures = 0;
    this.lockedUntil = 0;
  }

  get display() {
    return formatCode(this.code);
  }

  /** Milliseconds left of a lockout, 0 if not locked. */
  lockedFor() {
    return Math.max(0, this.lockedUntil - this.now());
  }

  /**
   * { ok: true } for the right code; otherwise { ok: false, reason: 'locked' | 'bad_code',
   * retryInMs?, attemptsLeft? }. While locked even the right code is refused.
   */
  attempt(input) {
    const locked = this.lockedFor();
    if (locked > 0) return { ok: false, reason: 'locked', retryInMs: locked };
    const given = normalizeCode(input);
    if (given && timingSafeEqual(Buffer.from(given), Buffer.from(this.code))) {
      this.failures = 0;
      return { ok: true };
    }
    this.failures++;
    if (this.failures >= this.maxFailures) {
      this.failures = 0;
      this.lockedUntil = this.now() + this.lockMs;
      return { ok: false, reason: 'locked', retryInMs: this.lockMs };
    }
    return { ok: false, reason: 'bad_code', attemptsLeft: this.maxFailures - this.failures };
  }
}
