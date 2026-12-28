import type { ShareRows } from "./teamBookSearch";

export function countVisibleTeams(rows: ShareRows): (row: ShareRows[number]) => number {
  const sites = new Map<string, Map<string, Map<number, Set<string>>>>();

  for (const row of rows) {
    let devices = sites.get(row.siteId);
    if (!devices) sites.set(row.siteId, devices = new Map());

    let generations = devices.get(row.id);
    if (!generations) devices.set(row.id, generations = new Map());

    let teams = generations.get(row.generation);
    if (!teams) generations.set(row.generation, teams = new Set());

    teams.add(row.teamId);
  }

  return (row) => sites.get(row.siteId)?.get(row.id)?.get(row.generation)?.size ?? 0;
}
