import type { SiteDiagnostic } from "../src/components/management/contracts.ts";

export const incidentCauseLabels = {
  "collection-outage": "수집 장애",
  "report-delay": "보고 지연",
} as const;

export type IncidentCause = keyof typeof incidentCauseLabels;
export type IncidentFilter = "all" | IncidentCause;
export const incidentCauses = ["collection-outage", "report-delay"] as const satisfies readonly IncidentCause[];

export interface IncidentGroupSummary {
  readonly cause: IncidentCause;
  readonly sites: number;
  readonly devices: number;
  readonly missingAffected: number;
  readonly confirmedAt: string | null;
  readonly confirmedSites: number;
  readonly unconfirmedSites: number;
  readonly delayed: number | null;
  readonly longUnreported: number | null;
  readonly neverReported: number | null;
  readonly missingDetails: number;
}

export interface IncidentSummaryModel {
  readonly groups: Readonly<Record<IncidentCause, IncidentGroupSummary>>;
  readonly totalSites: number;
  readonly totalDevices: number;
  readonly filter: IncidentFilter;
  readonly filteredSites: number;
  readonly filteredDevices: number;
}

type MutableGroup = {
  sites: number;
  devices: number;
  missingAffected: number;
  confirmedAt: string | null;
  confirmedSites: number;
  unconfirmedSites: number;
  delayed: number;
  longUnreported: number;
  neverReported: number;
  missingDetails: number;
};

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
}

function emptyGroup(): MutableGroup {
  return {
    sites: 0, devices: 0, missingAffected: 0, confirmedAt: null,
    confirmedSites: 0, unconfirmedSites: 0,
    delayed: 0, longUnreported: 0, neverReported: 0, missingDetails: 0,
  };
}

function finalGroup(cause: IncidentCause, group: MutableGroup): IncidentGroupSummary {
  const completeDetails = cause === "report-delay" && group.missingDetails === 0;
  return {
    cause,
    sites: group.sites,
    devices: group.devices,
    missingAffected: group.missingAffected,
    confirmedAt: group.confirmedAt,
    confirmedSites: group.confirmedSites,
    unconfirmedSites: group.unconfirmedSites,
    delayed: completeDetails ? group.delayed : null,
    longUnreported: completeDetails ? group.longUnreported : null,
    neverReported: completeDetails ? group.neverReported : null,
    missingDetails: group.missingDetails,
  };
}

export function summarizeIncidentGroups(
  entries: readonly SiteDiagnostic[],
  filter: IncidentFilter = "all",
): IncidentSummaryModel {
  const mutable: Record<IncidentCause, MutableGroup> = {
    "collection-outage": emptyGroup(),
    "report-delay": emptyGroup(),
  };

  for (const entry of entries) {
    const cause = entry.cause;
    if (cause !== "collection-outage" && cause !== "report-delay") continue;
    const group = mutable[cause];
    group.sites += 1;
    if (validCount(entry.affected)) group.devices += entry.affected;
    else group.missingAffected += 1;

    if (entry.cause === "collection-outage") {
      if (validTimestamp(entry.lastConfirmedAt)) {
        group.confirmedSites += 1;
        if (group.confirmedAt === null || Date.parse(entry.lastConfirmedAt) > Date.parse(group.confirmedAt)) {
          group.confirmedAt = entry.lastConfirmedAt;
        }
      } else {
        group.unconfirmedSites += 1;
      }
      continue;
    }

    if (validCount(entry.delayed) && validCount(entry.longUnreported) && validCount(entry.neverReported)) {
      group.delayed += entry.delayed;
      group.longUnreported += entry.longUnreported;
      group.neverReported += entry.neverReported;
    } else {
      group.missingDetails += 1;
    }
  }

  const groups: Record<IncidentCause, IncidentGroupSummary> = {
    "collection-outage": finalGroup("collection-outage", mutable["collection-outage"]),
    "report-delay": finalGroup("report-delay", mutable["report-delay"]),
  };
  const totalSites = groups["collection-outage"].sites + groups["report-delay"].sites;
  const totalDevices = groups["collection-outage"].devices + groups["report-delay"].devices;
  const active: IncidentFilter = filter === "collection-outage" || filter === "report-delay" ? filter : "all";

  return {
    groups,
    totalSites,
    totalDevices,
    filter: active,
    filteredSites: active === "all" ? totalSites : groups[active].sites,
    filteredDevices: active === "all" ? totalDevices : groups[active].devices,
  };
}
