import type { GroupHealth } from "./contracts.ts";

export function groupAttention(reports: GroupHealth["reports"]): number {
  return (
    reports.suspended +
    reports.outage +
    reports.pending +
    reports.never +
    reports.delayed +
    reports.longUnreported
  );
}
