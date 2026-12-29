import { validServer } from "./server-config.ts";

export const symptoms = [
  "unknown", "offline", "signedOut", "dns", "timeout", "trust", "direct", "udpBlocked",
  "management", "relayAuth", "version", "policy",
] as const;
export type Symptom = (typeof symptoms)[number];

export function symptomFrom(value: string): Symptom {
  return symptoms.find((symptom) => symptom === value) ?? "unknown";
}

export const overlayPaths = ["unknown", "direct", "peerRelay", "derp"] as const;
export type OverlayPath = (typeof overlayPaths)[number];

export function overlayPathFrom(value: string): OverlayPath {
  return overlayPaths.find((path) => path === value) ?? "unknown";
}

export function relayPort(address: string): number | null {
  const value = address.trim();
  if (!validServer(value)) return null;

  const separator = value.lastIndexOf(":");
  const host = value.slice(0, separator);
  const port = Number(value.slice(separator + 1));

  if (host.startsWith("[")) {
    if (!/^\[[0-9a-f:.]+\]$/i.test(host)) return null;
    try {
      new URL(`http://${host}`);
      return port;
    } catch {
      return null;
    }
  }

  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  const labels = name.split(".");
  if (labels.every((label) => /^(?:[0-9]+|0x[0-9a-f]*)$/i.test(label))) {
    const canonical = host === name && labels.length === 4 && labels.every(
      (label) => /^(?:0|[1-9][0-9]{0,2})$/.test(label) && Number(label) <= 255,
    );
    return canonical ? port : null;
  }

  const validName = name.length <= 253 && labels.every(
    (label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label),
  );
  return validName ? port : null;
}

function comparisonHost(address: string): string {
  const host = address.slice(0, address.lastIndexOf(":"));
  return host.startsWith("[") ? new URL(`http://${host}`).hostname : host.toLowerCase();
}

export function compareRelayAddress(
  saved: string,
  entered: string,
): "invalid" | "same" | "host" | "port" | "both" {
  if (/\s/.test(saved) || /\s/.test(entered)) return "invalid";

  const savedPort = relayPort(saved);
  const enteredPort = relayPort(entered);
  if (savedPort === null || enteredPort === null) return "invalid";

  const sameHost = comparisonHost(saved) === comparisonHost(entered);
  if (savedPort === enteredPort) return sameHost ? "same" : "host";
  return sameHost ? "port" : "both";
}

export function relayAddressKind(address: string): "name" | "ipv4" | "ipv6" | null {
  if (relayPort(address) === null) return null;

  const value = address.trim();
  if (value.startsWith("[")) return "ipv6";

  const host = value.slice(0, value.lastIndexOf(":"));
  return /^[0-9]+(?:\.[0-9]+){3}$/.test(host) ? "ipv4" : "name";
}

export function tailDraftAddress(host: string, port: string): string | null {
  if (/\s/.test(host) || /\s/.test(port) || !/^[1-9][0-9]{0,4}$/.test(port)) return null;

  if (host.includes(":")) {
    const ipv6 = host.startsWith("[") ? host : `[${host}]`;
    const address = `${ipv6}:${port}`;
    return relayAddressKind(address) === "ipv6" ? address : null;
  }

  const address = `${host}:${port}`;
  return relayPort(address) === null ? null : address;
}
