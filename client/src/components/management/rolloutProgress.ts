import { validVersion } from "../../../management/desktopBuild.ts";
import type { FollowupRow } from "./rolloutFollowup.ts";

export type RolloutProgress = "lower" | "same" | "higher" | "unknown";

function splitVersion(version: string): [string[], string[]] {
  const [precedence] = version.split("+", 1);
  const start = precedence.indexOf("-");
  if (start === -1) return [precedence.split("."), []];
  return [precedence.slice(0, start).split("."), precedence.slice(start + 1).split(".")];
}

function compareIdentifiers(left: string[], right: string[]): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const a = left[index];
    const b = right[index];
    if (a === b) continue;
    const aNumeric = /^[0-9]+$/.test(a);
    const bNumeric = /^[0-9]+$/.test(b);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    if (aNumeric && a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : 1;
  }
  return left.length - right.length;
}

function compareVersions(left: string, right: string): number {
  const [leftCore, leftPrerelease] = splitVersion(left);
  const [rightCore, rightPrerelease] = splitVersion(right);
  const coreOrder = compareIdentifiers(leftCore, rightCore);
  if (coreOrder !== 0) return coreOrder;
  if (leftPrerelease.length === 0 || rightPrerelease.length === 0) {
    return rightPrerelease.length - leftPrerelease.length;
  }
  return compareIdentifiers(leftPrerelease, rightPrerelease);
}

export function rolloutProgress(row: FollowupRow): RolloutProgress | null {
  if (row.outcome !== "below") return null;
  if (!validVersion(row.before) || !validVersion(row.after)) return "unknown";
  const order = compareVersions(row.after, row.before);
  if (order < 0) return "lower";
  return order > 0 ? "higher" : "same";
}
