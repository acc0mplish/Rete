import type { QualitySettings } from "./api";
import { resolveQuality } from "./connection-profile";

export type ManagedQuality = { server: string; quality: QualitySettings };

declare const __RETE_MANAGED_QUALITY__: ManagedQuality | null;

function hasExactKeys<K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function validServer(server: string): boolean {
  const match = /^([A-Za-z0-9.-]{1,253}):([1-9][0-9]{0,4})$/.exec(server);
  if (!match || Number(match[2]) > 65535) return false;

  const host = match[1];
  const labels = host.split(".");
  if (/^[0-9.]+$/.test(host)) {
    return labels.length === 4 && labels.every((label) =>
      /^(0|[1-9][0-9]{0,2})$/.test(label) && Number(label) <= 255);
  }
  return labels.every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}

export function parseManagedQuality(raw: string | undefined): ManagedQuality | null {
  if (raw === undefined) return null;

  const invalid = () => new Error("Invalid RETE_MANAGED_QUALITY configuration");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (!hasExactKeys(value, ["server", "quality"]) ||
      typeof value.server !== "string" || !validServer(value.server) ||
      !hasExactKeys(value.quality, ["fps", "bitrateKbps", "maxShort", "adaptive", "codec"])) {
    throw invalid();
  }

  const policy = value.quality as QualitySettings;
  const resolved = resolveQuality({
    fallback: policy,
    decoders: ["h264", "h265", "av1", "riv"],
    policy,
    useSaved: false,
  });
  if (!resolved) throw invalid();
  return { server: value.server, quality: resolved.quality };
}

export function managedQuality(server: string): QualitySettings | null {
  const policy = typeof __RETE_MANAGED_QUALITY__ === "undefined" ? null : __RETE_MANAGED_QUALITY__;
  return policy && policy.server === server ? { ...policy.quality } : null;
}
