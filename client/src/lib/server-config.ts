const BAD_HOST_CHAR = /[\s\u0000-\u001f\u007f-\u009f]/;
const TCP443_SCHEME = "tcp443://";
const TCP443_PORT = "443";
const UTF8 = new TextEncoder();

export function hasRelayUrlParts(address: string): boolean {
  const value = address.trimStart();
  const rest = value.startsWith(TCP443_SCHEME) ? value.slice(TCP443_SCHEME.length) : value;
  return /[/\\@?#]/.test(rest);
}

function validHostPort(s: string): boolean {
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

// The helpers below mirror rete-link's valid_stored_relay_address for tcp443://.
const IPV6_GROUP = /^[0-9a-fA-F]{1,4}$/;
const DNS_LABEL = /^[\p{Alphabetic}\p{Number}-]+$/u;
const ZONE_ID = /^[A-Za-z0-9\-._~]+$/;
const PORT_DIGITS = /^[0-9]+$/;

function validRustIpv4(s: string): boolean {
  const parts = s.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return false;
    if (Number(part) > 255) return false;
  }
  return true;
}

function validRustIpv6(s: string): boolean {
  const double = s.indexOf("::");
  if (double !== -1 && s.indexOf("::", double + 2) !== -1) return false;
  const compressed = double !== -1;
  const left = compressed ? s.slice(0, double) : s;
  const right = compressed ? s.slice(double + 2) : null;
  const leftParts = left === "" ? [] : left.split(":");
  const rightParts = right === null || right === "" ? [] : right.split(":");
  let groups = 0;
  const parts = right === null ? leftParts : [...leftParts, ...rightParts];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === "") return false;
    const isLast = i === parts.length - 1;
    const allowV4 = isLast && (!compressed || (right !== "" && i >= leftParts.length));
    if (part.includes(".")) {
      if (!allowV4 || !validRustIpv4(part)) return false;
      groups += 2;
    } else {
      if (!IPV6_GROUP.test(part)) return false;
      groups += 1;
    }
    if (groups > 8) return false;
  }
  return compressed ? groups <= 7 : groups === 8;
}

function validDnsName(host: string): boolean {
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  if (UTF8.encode(name).length > 253) return false;
  return name.split(".").every((label) => {
    const length = UTF8.encode(label).length;
    return length >= 1 && length <= 63 &&
      !label.startsWith("-") && !label.endsWith("-") &&
      DNS_LABEL.test(label);
  });
}

function validStoredRelayAddress(server: string): boolean {
  const i = server.lastIndexOf(":");
  if (i < 0) return false;
  const host = server.slice(0, i);
  const port = server.slice(i + 1);
  if (!PORT_DIGITS.test(port)) return false;
  const portNumber = Number(port);
  if (portNumber < 1 || portNumber > 65535) return false;

  if (host.startsWith("[") && host.endsWith("]")) {
    let ip = host.slice(1, -1);
    const zoneStart = ip.indexOf("%");
    if (zoneStart !== -1) {
      const zone = ip.slice(zoneStart + 1);
      if (zone === "" || !ZONE_ID.test(zone)) return false;
      ip = ip.slice(0, zoneStart);
    }
    return validRustIpv6(ip);
  }
  // Dotted numeric input must be a complete IPv4 literal.
  if (host.includes(".") && /^[0-9.]+$/.test(host)) return validRustIpv4(host);
  return validDnsName(host);
}

/** Explicit lowercase tcp443://host:443 or tcp443://[IPv6]:443 relay address. */
export function isTcp443Address(value: string): boolean {
  const s = value.trim();
  if (!s.startsWith(TCP443_SCHEME)) return false;
  const rest = s.slice(TCP443_SCHEME.length);
  const colon = rest.lastIndexOf(":");
  if (colon < 0 || rest.slice(colon + 1) !== TCP443_PORT) return false;
  return validStoredRelayAddress(rest);
}

/**
 * Relay address host:port: use port 1–65535, no whitespace in the host, and bracket IPv6 ([2001:db8::1]:7383).
 * The explicit lowercase tcp443:// scheme is accepted only for TCP 443 on port 443.
 */
export function validServer(value: string): boolean {
  const s = value.trim();
  return s.startsWith(TCP443_SCHEME) ? isTcp443Address(s) : validHostPort(s);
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

/** tcp443:// addresses require a valid, nonempty, explicit certificate fingerprint. */
export function validRelayPin(server: string, fingerprint: string): boolean {
  const fp = normalizeFingerprint(fingerprint);
  return fp !== null && (!isTcp443Address(server) || fp !== "");
}
