import { timestamp } from "../../../management/batchValidation.ts";
import type { TrustRolloutPage, TrustRolloutRow } from "./trustRolloutTypes.ts";

export interface TrustReportComparison {
  readonly before: TrustRolloutRow;
  readonly after: TrustRolloutRow;
  readonly newReport: boolean;
}

function exactDeviceRow(page: TrustRolloutPage): TrustRolloutRow | undefined {
  if (!page.device || page.status !== undefined || page.offset !== 0 ||
      page.matched !== 1 || page.items.length !== 1) return undefined;
  const [row] = page.items;
  return row?.id === page.device ? row : undefined;
}

export function compareTrustReports(
  before: TrustRolloutPage, after: TrustRolloutPage,
): TrustReportComparison | null {
  if (before.scopeRevision !== after.scopeRevision ||
      before.revision === null || before.revision !== after.revision ||
      before.device !== after.device) return null;

  const beforeRow = exactDeviceRow(before);
  const afterRow = exactDeviceRow(after);
  if (!beforeRow || !afterRow ||
      beforeRow.site !== afterRow.site || beforeRow.generation !== afterRow.generation ||
      !(timestamp(after.asOf) > timestamp(before.asOf))) return null;

  let newReport = false;
  if (beforeRow.receivedAt !== null && afterRow.receivedAt !== null) {
    const beforeReceived = timestamp(beforeRow.receivedAt);
    const afterReceived = timestamp(afterRow.receivedAt);
    if (!(afterReceived >= beforeReceived)) return null;
    newReport = afterReceived > beforeReceived;
  }

  return { before: beforeRow, after: afterRow, newReport };
}
