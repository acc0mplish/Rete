import type { AssetRecord } from "./contracts.ts";

export type ReceiptKind = "received" | "waiting" | "unknown" | "inactive";

export function receiptKind(record: AssetRecord | null): ReceiptKind {
  if (record?.kind !== "active") return "inactive";

  const { firstReceipt, lastReportAt } = record;
  if (firstReceipt) return "received";
  if (firstReceipt === null && lastReportAt === null) return "waiting";
  return "unknown";
}

export function AssetFirstReceipt({ record }: { record: AssetRecord | null }) {
  if (record?.kind !== "active") return null;

  const { firstReceipt, lastReportAt } = record;
  if (firstReceipt === undefined) return null;

  return (
    <>
      <dt>현재 결속의 첫 수신</dt>
      <dd data-testid="asset-batch-first">
        {firstReceipt === null ? (
          receiptKind(record) === "waiting" ? "첫 보고 대기" : "첫 수신 근거 없음"
        ) : (
          <>
            순번 {firstReceipt.sequence} ·{" "}
            <time dateTime={firstReceipt.receivedAt}>
              {firstReceipt.receivedAt.replace("T", " ").replace("Z", " UTC")}
            </time>
            {lastReportAt !== null && Date.parse(firstReceipt.receivedAt) > Date.parse(lastReportAt) && (
              <p className="org-notice org-notice--warn">첫 수신 시각이 마지막 보고 수신 시각보다 늦습니다.</p>
            )}
          </>
        )}
      </dd>
    </>
  );
}
