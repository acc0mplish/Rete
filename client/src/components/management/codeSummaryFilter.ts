import type { EnrollmentCodeSummary } from "./contracts.ts";

export type CodeFilter = "all" | EnrollmentCodeSummary["items"][number]["state"];

export function filterCodeSummary(
  items: EnrollmentCodeSummary["items"],
  filter: CodeFilter,
): { counts: Record<CodeFilter, number>; rows: EnrollmentCodeSummary["items"] } {
  const counts: Record<CodeFilter, number> = {
    all: items.length,
    none: 0,
    pending: 0,
    consumed: 0,
    elapsed: 0,
    inactive: 0,
    unavailable: 0,
  };
  const rows: EnrollmentCodeSummary["items"][number][] = [];

  for (const item of items) {
    counts[item.state] += 1;
    if (filter === "all" || item.state === filter) {
      rows.push(item);
    }
  }

  return { counts, rows };
}
