import { tailDraftAddress } from "./private-relay.ts";

export const defaultTailscalePort = "7383";

export function tailscalePortForDraft(address: string): string {
  const draft = address.trim();
  const separator = draft.lastIndexOf(":");
  const host = draft.slice(0, separator);
  const port = draft.slice(separator + 1);
  if (separator <= 0 || (host.includes(":") && !/^\[.+\]$/.test(host))) return defaultTailscalePort;
  return validPort(port) ? port : defaultTailscalePort;
}

function validPort(port: string): boolean {
  return port.length > 0 && !/[^0-9]/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

export function tailscaleDraftAddress(host: string, port: string): string | null {
  if (!validPort(port)) return null;
  const normalized = String(Number(port));
  const address = tailDraftAddress(host, normalized);
  if (address === null) return null;
  const preserved = address.slice(0, -normalized.length) + port;
  return preserved.length <= 512 ? preserved : null;
}
