import type { TailscaleResult } from "./api.ts";

type Peer = Extract<TailscaleResult, { status: "ok" }>["peers"][number];
// Keep this bound in sync with the desktop status parser.
const maxPeers = 100;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function magicDns(value: string): string | null {
  if (value.length > 254 || /[^a-z0-9.-]/i.test(value)) return null;
  const name = value.toLowerCase().replace(/\.$/, "");
  const labels = name.split(".");
  if (name.length > 253 || labels.length < 4 || !name.endsWith(".ts.net")) return null;
  return labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? name : null;
}

function tailscaleIpv4(value: string): string | null {
  if (value.length > 15 || /[^0-9.]/.test(value)) return null;
  const octets = value.split(".");
  if (octets.length !== 4 || !octets.every((octet) =>
    /^(?:0|[1-9][0-9]{0,2})$/.test(octet) && Number(octet) <= 255)) return null;
  return octets[0] === "100" && Number(octets[1]) >= 64 && Number(octets[1]) <= 127 ? value : null;
}

function tailscaleIpv6(value: string): string | null {
  if (value.length > 39 || /[^0-9a-f:]/i.test(value)) return null;
  try {
    const ip = new URL(`http://[${value}]`).hostname.slice(1, -1);
    return ip.startsWith("fd7a:115c:a1e0:") ? ip : null;
  } catch {
    return null;
  }
}

function sanitizePeer(value: unknown): Peer | null {
  const peer = record(value);
  if (!peer) return null;
  const { dnsName, ipv4, ipv6 } = peer;
  const dns = typeof dnsName === "string" ? magicDns(dnsName) : null;
  const v4 = typeof ipv4 === "string" ? tailscaleIpv4(ipv4) : null;
  const v6 = typeof ipv6 === "string" ? tailscaleIpv6(ipv6) : null;
  if ((dnsName !== null && dns === null) || (ipv4 !== null && v4 === null) ||
      (ipv6 !== null && v6 === null) || !(dns || v4 || v6)) return null;
  return { dnsName: dns, ipv4: v4, ipv6: v6 };
}

export function sanitizeTailscaleResult(value: unknown): TailscaleResult {
  const result = record(value);
  switch (result?.status) {
    case "unavailable":
    case "signedOut":
    case "timeout":
    case "busy":
      return { status: result.status };
    case "ok": {
      if (!Array.isArray(result.peers) || result.peers.length > maxPeers ||
          typeof result.truncated !== "boolean") return { status: "invalid" };
      const peers: Peer[] = [];
      for (const value of result.peers) {
        const peer = sanitizePeer(value);
        if (!peer) return { status: "invalid" };
        peers.push(peer);
      }
      return { status: "ok", peers, truncated: result.truncated };
    }
    default:
      return { status: "invalid" };
  }
}
