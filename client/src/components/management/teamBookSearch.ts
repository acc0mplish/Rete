import type { Option, TeamBookPage } from "./contracts";
import { countVisibleTeams } from "./shareMultiplicity.ts";

export type ShareRows = TeamBookPage["items"];
export type ShareFilters = {
  query: string;
  team: string;
  site: string;
  soon: boolean;
  coverage?: "single" | "multiple";
};

const soonMs = 15 * 60 * 1000;

export function searchShares(rows: ShareRows, asOf: string, filters: ShareFilters): {
  items: ShareRows;
  devices: number;
  expiring: number;
  teams: readonly Option[];
  sites: readonly string[];
} {
  const query = filters.query.trim().toLowerCase();
  const snapshotTime = Date.parse(asOf);
  const coverage = filters.coverage;
  const visibleTeams = coverage ? countVisibleTeams(rows) : undefined;
  const teams = new Map<string, Option>();
  const sites = new Set<string>();
  const devices = new Set<string>();
  const matches: { row: ShareRows[number]; expiry: number }[] = [];
  let expiring = 0;

  for (const row of rows) {
    if (!teams.has(row.teamId)) teams.set(row.teamId, { id: row.teamId, label: row.teamLabel });
    sites.add(row.siteId);

    if (visibleTeams) {
      const count = visibleTeams(row);
      if (coverage === "single" ? count !== 1 : count < 2) continue;
    }
    if (filters.team !== "" && row.teamId !== filters.team) continue;
    if (filters.site !== "" && row.siteId !== filters.site) continue;
    if (query !== "" && !row.id.toLowerCase().includes(query)) continue;

    const expiry = Date.parse(row.expiresAt);
    const remaining = expiry - snapshotTime;
    const soon = remaining > 0 && remaining <= soonMs;
    if (filters.soon && !soon) continue;

    matches.push({ row, expiry });
    devices.add(row.id);
    if (soon) expiring++;
  }

  return {
    items: matches.sort((a, b) => a.expiry - b.expiry).map(({ row }) => row),
    devices: devices.size,
    expiring,
    teams: [...teams.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    sites: [...sites].sort(),
  };
}
