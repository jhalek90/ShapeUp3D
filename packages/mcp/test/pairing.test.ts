import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../src/cli.mjs';
import { buildAllowlist, DEV_ORIGINS, HOSTED_ORIGINS, isOriginAllowed, normalizeOrigin, splitOrigins } from '../src/origins.mjs';
import { ALPHABET, CODE_LENGTH, formatCode, generateCode, normalizeCode, PairingGuard } from '../src/pairing.mjs';
import { PROTOCOL, VERSION, protocolMismatchMessage } from '../src/protocol.mjs';

// Unit tests for the package's pure parts: pairing codes and lockout, the origin
// allowlist, the protocol check, and the CLI options. The bridge itself is in bridge.test.ts.

describe('pairing codes', () => {
  it('are 8 Crockford base32 characters, different each start', () => {
    const codes = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const c = generateCode();
      expect(c).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
      codes.add(c);
    }
    expect(codes.size).toBe(200);
    expect(ALPHABET).toHaveLength(32);
    expect(ALPHABET).not.toMatch(/[ILOU]/);
    expect(CODE_LENGTH).toBe(8);
  });

  it('show as ABCD-EFGH and accept what people type', () => {
    expect(formatCode('ABCD2345')).toBe('ABCD-2345');
    expect(normalizeCode('abcd-2345')).toBe('ABCD2345');
    expect(normalizeCode(' ab cd 23 45 ')).toBe('ABCD2345');
    expect(normalizeCode('0O1I-L0o1')).toBe('00111001'); // look-alikes mapped
    expect(normalizeCode('ABCD-234')).toBeNull(); // too short
    expect(normalizeCode('ABCD-2345U')).toBeNull();
    expect(normalizeCode('ABCU2345')).toBeNull(); // U isn't in the alphabet
    expect(normalizeCode(12345678)).toBeNull();
    expect(normalizeCode(undefined)).toBeNull();
  });
});

describe('PairingGuard', () => {
  const make = () => {
    let now = 1_000_000;
    const guard = new PairingGuard({ code: 'K7M2Q9XA', now: () => now });
    return { guard, advance: (ms: number) => (now += ms) };
  };

  it('accepts the code, in any typed form', () => {
    const { guard } = make();
    expect(guard.attempt('K7M2-Q9XA')).toEqual({ ok: true });
    expect(guard.attempt('k7m2q9xa')).toEqual({ ok: true });
    expect(guard.display).toBe('K7M2-Q9XA');
  });

  it('locks for 60 s after 5 wrong codes, refusing even the right one', () => {
    const { guard, advance } = make();
    for (let left = 4; left >= 1; left--) expect(guard.attempt('AAAA-AAAA')).toEqual({ ok: false, reason: 'bad_code', attemptsLeft: left });
    expect(guard.attempt('nonsense')).toEqual({ ok: false, reason: 'locked', retryInMs: 60_000 });
    expect(guard.attempt('K7M2-Q9XA')).toMatchObject({ ok: false, reason: 'locked' });
    advance(59_000);
    expect(guard.attempt('K7M2-Q9XA')).toMatchObject({ ok: false, reason: 'locked', retryInMs: 1000 });
    advance(1000);
    expect(guard.attempt('K7M2-Q9XA')).toEqual({ ok: true });
    // The counter starts afresh after the lock.
    expect(guard.attempt('AAAA-AAAA')).toMatchObject({ attemptsLeft: 4 });
  });

  it('a right code resets the failure count', () => {
    const { guard } = make();
    for (let i = 0; i < 4; i++) guard.attempt('AAAA-AAAA');
    expect(guard.attempt('K7M2Q9XA').ok).toBe(true);
    expect(guard.attempt('AAAA-AAAA')).toMatchObject({ attemptsLeft: 4 });
  });
});

describe('origin allowlist', () => {
  it('normalises origins like browsers send them', () => {
    expect(normalizeOrigin('HTTP://LocalHost:5201/')).toBe('http://localhost:5201');
    expect(normalizeOrigin('https://my-host.example:443')).toBe('https://my-host.example');
    expect(normalizeOrigin('https://my-host.example:8443/app/')).toBe('https://my-host.example:8443');
    expect(normalizeOrigin('http://[::1]:5173')).toBe('http://[::1]:5173');
    expect(normalizeOrigin('null')).toBeNull();
    expect(normalizeOrigin('')).toBeNull();
    expect(normalizeOrigin(undefined)).toBeNull();
    expect(normalizeOrigin('file:///C:/app/index.html')).toBeNull();
    expect(normalizeOrigin('chrome-extension://abc')).toBeNull();
    expect(normalizeOrigin('https://user:pw@my-host.example')).toBeNull();
    expect(normalizeOrigin('https://<your-vps-host>')).toBeNull();
  });

  it('defaults to the hosted origin(s) and the dev server; the placeholder is ignored', () => {
    const { origins, invalid } = buildAllowlist();
    expect(origins).toEqual(expect.arrayContaining(DEV_ORIGINS));
    expect(new Set(origins)).toEqual(new Set([...HOSTED_ORIGINS.map(normalizeOrigin).filter(Boolean), ...DEV_ORIGINS]));
    expect(invalid).toEqual([]);
    expect(buildAllowlist([], { defaults: ['https://shape.example', ...DEV_ORIGINS] }).origins).toContain('https://shape.example');
  });

  it('adds extra origins and reports bad ones', () => {
    const { origins, invalid } = buildAllowlist(['http://localhost:5201', 'HTTPS://Friend.Example/', 'not a url', 'ftp://x.example']);
    expect(origins).toContain('http://localhost:5201');
    expect(origins).toContain('https://friend.example');
    expect(invalid).toEqual(['not a url', 'ftp://x.example']);
    expect(splitOrigins(' a, b ,,c ')).toEqual(['a', 'b', 'c']);
    expect(splitOrigins(undefined)).toEqual([]);
  });

  it('allows exact origins only: scheme, host and port must match', () => {
    const list = buildAllowlist(['https://shape.example', 'http://localhost:5201']).origins;
    expect(isOriginAllowed('http://localhost:5173', list)).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:5173', list)).toBe(true);
    expect(isOriginAllowed('http://LOCALHOST:5201', list)).toBe(true);
    expect(isOriginAllowed('https://shape.example', list)).toBe(true);
    expect(isOriginAllowed('https://shape.example:443', list)).toBe(true);
    expect(isOriginAllowed('http://shape.example', list)).toBe(false); // scheme
    expect(isOriginAllowed('https://shape.example:8443', list)).toBe(false); // port
    expect(isOriginAllowed('http://localhost:5174', list)).toBe(false);
    expect(isOriginAllowed('http://localhost:5199', list)).toBe(false);
    expect(isOriginAllowed('https://evil.shape.example', list)).toBe(false); // subdomain
    expect(isOriginAllowed('https://shape.example.evil.example', list)).toBe(false);
    expect(isOriginAllowed(undefined, list)).toBe(false); // missing
    expect(isOriginAllowed('null', list)).toBe(false); // sandboxed iframe, file://
  });
});

describe('protocol', () => {
  it('matches the package major version', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.version).toBe(VERSION);
    expect(Number(VERSION.split('.')[0])).toBe(PROTOCOL);
    expect(pkg.name).toBe('shapeup3d-mcp');
    expect(pkg.bin['shapeup3d-mcp']).toBe('dist/shapeup3d-mcp.mjs');
  });

  it('explains a mismatch in plain words', () => {
    expect(protocolMismatchMessage(PROTOCOL)).toBeNull();
    expect(protocolMismatchMessage(2, 1)).toMatch(/run npx shapeup3d-mcp@latest/);
    expect(protocolMismatchMessage(1, 2)).toMatch(/Reload the page/);
    expect(protocolMismatchMessage(1, 2)).toMatch(/npx shapeup3d-mcp@1/);
    expect(protocolMismatchMessage(undefined, 1)).toMatch(/Reload the page/);
  });
});

describe('CLI options', () => {
  it('reads the port and extra origins from flags and the environment', () => {
    expect(parseArgs([], {})).toMatchObject({ port: 5180, extraOrigins: [] });
    expect(parseArgs(['--port', '5193', '--allow-origin', 'http://localhost:5201', '--allow-origin=https://a.example,https://b.example'], {})).toMatchObject({
      port: 5193,
      extraOrigins: ['http://localhost:5201', 'https://a.example', 'https://b.example'],
    });
    expect(parseArgs([], { SHAPEUP_ORIGINS: 'https://x.example', SHAPEUP3D_BRIDGE_PORT: '5300' })).toMatchObject({ port: 5300, extraOrigins: ['https://x.example'] });
    expect(parseArgs(['--out-dir', 'stl']).outDir).toBe('stl');
  });

  it('refuses bad options', () => {
    expect(() => parseArgs(['--port', '80'], {})).toThrow(/1024/);
    expect(() => parseArgs(['--allow-origin'], {})).toThrow(/needs a value/);
    expect(() => parseArgs(['--frobnicate'], {})).toThrow(/Unknown option/);
  });
});
