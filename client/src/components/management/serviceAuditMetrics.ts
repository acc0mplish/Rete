import type { ServiceAuditSummary, ServiceAuditSummaryItem } from "./contracts.ts";

export type AuditFilter = "all" | "ok" | "errors" | "denied" | "invalidQuery" | "cursorExpired";

export function serviceAuditMetrics(
  items: ServiceAuditSummary["items"],
  action: "all" | ServiceAuditSummaryItem["action"],
  filter: AuditFilter,
) {
  const rows: ServiceAuditSummaryItem[] = [];
  const includeEmptyRows = action === "all" && filter === "all";
  let total = 0n;
  let ok = 0n;
  let errors = 0n;
  let matched = 0n;

  for (const row of items) {
    if (action !== "all" && row.action !== action) continue;

    const rowOk = BigInt(row.ok);
    const denied = BigInt(row.denied);
    const invalidQuery = BigInt(row.invalidQuery);
    const cursorExpired = BigInt(row.cursorExpired);
    const rowErrors = denied + invalidQuery + cursorExpired;
    const rowTotal = rowOk + rowErrors;
    const rowMatched = {
      all: rowTotal,
      ok: rowOk,
      errors: rowErrors,
      denied,
      invalidQuery,
      cursorExpired,
    }[filter];

    total += rowTotal;
    ok += rowOk;
    errors += rowErrors;
    matched += rowMatched;
    if (includeEmptyRows || rowMatched > 0n) rows.push(row);
  }

  return { rows, total, ok, errors, matched };
}
