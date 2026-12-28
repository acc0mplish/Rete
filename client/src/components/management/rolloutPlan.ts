import { validBulkPreflightItem } from "../../../management/bulkPreflight.ts";
import { validTimestamp } from "../../../management/groupHealth.ts";
import type { BulkPreflightPage, DeviceOs } from "./contracts.ts";
import { rolloutReason, type RolloutReason } from "./rolloutCandidates.ts";

export type RolloutDevice = { id: string; generation: number; version: string; index: number };

export type RolloutPlan = {
  asOf: string;
  total: number;
  excluded: { id: string; generation: number; reason: RolloutReason; index: number }[];
  groups: { os: DeviceOs; arch: string; target: string; stages: RolloutDevice[][] }[];
};

export function rolloutPlan(page: BulkPreflightPage): RolloutPlan | null {
  const { asOf, items } = page;
  if (!validTimestamp(asOf) || !Array.isArray(items) || items.length < 1 || items.length > 120) return null;
  const asOfMillis = Date.parse(asOf);
  const seen = new Set<string>();
  for (const item of items) {
    if (!validBulkPreflightItem(item, asOfMillis, true) || seen.has(item.id)) return null;
    seen.add(item.id);
  }

  const excluded: RolloutPlan["excluded"] = [];
  const groups = new Map<string, { os: DeviceOs; arch: string; target: string; devices: RolloutDevice[] }>();
  for (const [index, item] of page.items.entries()) {
    const { id, generation, os, preflight, versionEvidence } = item;
    const reason = rolloutReason(item);
    if (reason !== null) {
      excluded.push({ id, generation, reason, index });
      continue;
    }

    if (!preflight || !versionEvidence?.version || !versionEvidence.target) return null;
    const { arch } = preflight;
    const { target, version } = versionEvidence;
    const key = JSON.stringify([os, arch, target]);
    let group = groups.get(key);
    if (!group) {
      group = { os, arch, target, devices: [] };
      groups.set(key, group);
    }
    group.devices.push({ id, generation, version, index });
  }

  return {
    asOf,
    total: items.length,
    excluded,
    groups: Array.from(groups.values(), ({ os, arch, target, devices }) => ({
      os,
      arch,
      target,
      stages: [devices.slice(0, 5), devices.slice(5, 25), devices.slice(25, 65), devices.slice(65)]
        .filter(stage => stage.length > 0),
    })),
  };
}
