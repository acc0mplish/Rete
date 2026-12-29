const BAD_HOST_CHAR = /[\s\u0000-\u001f\u007f-\u009f]/;

export function hasRelayUrlParts(address: string): boolean {
  return /[/\\@?#]/.test(address);
}

/** Relay address host:port: use port 1–65535, no whitespace in the host, and bracket IPv6 ([2001:db8::1]:7383). */
export function validServer(value: string): boolean {
  const s = value.trim();
  const i = s.lastIndexOf(":");
  if (i <= 0) return false;
  const host = s.slice(0, i);
  const port = s.slice(i + 1);
  if (!/^\d+$/.test(port)) return false;
  const n = Number(port);
  if (n < 1 || n > 65535) return false;
  if (BAD_HOST_CHAR.test(host) || hasRelayUrlParts(host)) return false;
  if (!host.startsWith("[")) return !/[:\[\]]/.test(host);
  if (!host.endsWith("]")) return false;

  const literal = host.slice(1, -1);
  if (!literal || /[\[\]]/.test(literal)) return false;
  const scope = literal.indexOf("%");
  if (scope === literal.length - 1) return false;
  const ip = scope === -1 ? literal : literal.slice(0, scope);
  // The URL parser validates IPv6 literals but does not accept zone identifiers.
  try {
    new URL(`http://[${ip}]`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize a certificate pin to 64 lowercase hex digits. Blank input returns "".
 * Invalid input returns null.
 */
export function normalizeFingerprint(value: string): string | null {
  // Match Rust's is_ascii_whitespace, which excludes vertical tab.
  const unspaced = value.replace(/[ \t\n\f\r]/g, "");
  if (unspaced === "") return "";
  if (/[^0-9a-fA-F:]/.test(unspaced)) return null;
  const hex = unspaced.replace(/:/g, "").toLowerCase();
  return hex.length === 64 ? hex : null;
}
