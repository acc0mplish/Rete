import { validVersion } from "./desktopBuild.ts";
import { exactRecord, validTimestamp } from "./groupHealth.ts";

const fields = ["source", "version", "target", "state", "receivedAt"];

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareIdentifiers(left: string[], right: string[]): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const a = left[index];
    const b = right[index];
    const aNumeric = /^[0-9]+$/.test(a);
    const bNumeric = /^[0-9]+$/.test(b);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    if (aNumeric && a.length !== b.length) return a.length - b.length;
    const order = compare(a, b);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

function splitVersion(version: string): [string[], string[]] {
  const [precedence] = version.split("+", 1);
  const start = precedence.indexOf("-");
  if (start === -1) return [precedence.split("."), []];
  return [precedence.slice(0, start).split("."), precedence.slice(start + 1).split(".")];
}

function versionBelow(version: string, target: string): boolean {
  const [core, prerelease] = splitVersion(version);
  const [targetCore, targetPrerelease] = splitVersion(target);
  const order = compareIdentifiers(core, targetCore);
  if (order !== 0) return order < 0;
  if (prerelease.length === 0 || targetPrerelease.length === 0) {
    return prerelease.length > 0;
  }
  return compareIdentifiers(prerelease, targetPrerelease) < 0;
}

export function validPreflightVersion(
  evidence: unknown, os: string, status: string, preflight: unknown, asOf: number,
): boolean {
  if (!exactRecord(evidence, fields)) return false;
  const { source, version, target, state, receivedAt } = evidence;
  const blocked = status === "outage" || status === "suspended";
  if (source === "unreported") {
    return os === "unknown" && (blocked || status === "never") &&
      version === null && target === null && state === "unknown" && receivedAt === null;
  }
  if ((source !== "desktop" && source !== "other") || os === "unknown" || status === "never" ||
      !validVersion(version) || !validTimestamp(receivedAt)) return false;
  if (target === null ? state !== "unconfigured" :
    !validVersion(target) || state !== (versionBelow(version, target) ? "below" : "met")) return false;

  if (blocked) return true;
  const age = asOf - Date.parse(receivedAt);
  const fresh = age >= 0 && age <= 180_000;
  if (status === "stale") return !fresh;
  return fresh && (status === "missing" ||
    (preflight !== null && typeof preflight === "object" &&
      "receivedAt" in preflight && preflight.receivedAt === receivedAt));
}
