// Which web pages may connect to the bridge: an allowlist of exact origins
// (scheme + host + port). Everything else is refused before any code is checked.

/**
 * The official hosted app's origin(s). Placeholder until the app is deployed: replace it
 * with the real address (https only), e.g. 'https://shapeup.example.org', and publish a
 * new package version. Entries that aren't valid origins (like this placeholder) are
 * ignored, so the default allowlist is just the local dev server until then.
 */
export const HOSTED_ORIGINS = ['https://<your-vps-host>'];

/** The local dev server (npm run dev), both spellings of loopback. */
export const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

/**
 * The canonical form of an origin, as browsers send it: lowercase scheme and host,
 * default ports dropped (https://x:443 -> https://x), no path or trailing slash.
 * Null for anything that isn't an http(s) origin (including the literal "null").
 */
export function normalizeOrigin(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s === 'null') return null;
  let url;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  return url.origin;
}

/** Splits "a, b,c" (env vars, repeated --allow-origin values) into a list. */
export function splitOrigins(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * The allowlist: the hosted origin(s) and the dev server, plus `extra` (from
 * --allow-origin / SHAPEUP_ORIGINS). Returns the valid origins and the rejected inputs.
 */
export function buildAllowlist(extra = [], { defaults = [...HOSTED_ORIGINS, ...DEV_ORIGINS] } = {}) {
  const origins = new Set();
  const invalid = [];
  for (const o of defaults) {
    const n = normalizeOrigin(o);
    if (n) origins.add(n);
  }
  for (const o of extra) {
    const n = normalizeOrigin(o);
    if (n) origins.add(n);
    else invalid.push(o);
  }
  return { origins: [...origins], invalid };
}

/** Whether a browser's Origin header is on the list. Missing or "null" origins never are. */
export function isOriginAllowed(origin, allowlist) {
  const n = normalizeOrigin(origin);
  if (!n) return false;
  for (const a of allowlist) if (a === n) return true;
  return false;
}
