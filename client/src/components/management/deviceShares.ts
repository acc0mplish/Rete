import type { TeamBookPage } from "./contracts.ts";

export type DeviceShareFilter = { query: string; soon: boolean };

const dueWindowMs = 15 * 60 * 1000;

function isDue(remaining: number): boolean {
  return remaining > 0 && remaining <= dueWindowMs;
}

export function isShareDue(expiresAt: string, asOf: string): boolean {
  return isDue(Date.parse(expiresAt) - Date.parse(asOf));
}

export function filterDeviceShares(
  rows: TeamBookPage["items"],
  asOf: string,
  filter: DeviceShareFilter,
): { items: TeamBookPage["items"]; expiring: number } {
  const query = filter.query.trim().toLowerCase();
  const snapshotTime = Date.parse(asOf);
  const matches: { row: TeamBookPage["items"][number]; remaining: number }[] = [];
  let expiring = 0;

  for (const row of rows) {
    const remaining = Date.parse(row.expiresAt) - snapshotTime;
    if (!(remaining > 0)) continue;

    const due = isDue(remaining);
    if (due) expiring++;
    if (filter.soon && !due) continue;
    if (!row.teamId.toLowerCase().includes(query) && !row.teamLabel.toLowerCase().includes(query)) continue;
    matches.push({ row, remaining });
  }

  matches.sort((a, b) => {
    if (a.remaining !== b.remaining) return a.remaining - b.remaining;
    if (a.row.teamId < b.row.teamId) return -1;
    if (a.row.teamId > b.row.teamId) return 1;
    return 0;
  });
  return { items: matches.map(({ row }) => row), expiring };
}
