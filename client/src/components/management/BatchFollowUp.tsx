import { REPORT_STATE_LABELS } from "./contracts.ts";
import type { BatchDeviceDetail, BatchWatchPage, DeviceId } from "./contracts.ts";
import { watchTime } from "./WatchAttempts.tsx";
import { filterWatchItems } from "./batchTriage.ts";

type FollowUpRow = NonNullable<BatchWatchPage["followUp"]>[number];

const reportLabels = {
  ...REPORT_STATE_LABELS,
  suspended: "보고 정지",
  outage: "수집 장애",
} satisfies Record<BatchDeviceDetail["status"], string>;

export function BatchFollowUpSummary({ asOf, items, rows }: {
  readonly asOf: string;
  readonly items: BatchWatchPage["items"];
  readonly rows: ReadonlyMap<DeviceId, FollowUpRow>;
}) {
  const count = filterWatchItems(items, "all", "", true, rows).length;
  return <dl data-testid="batch-follow-up-summary">
    <dt>현재 보고 기준 시각</dt><dd>{watchTime(asOf)}</dd>
    <dt>전체 후속 점검 대상</dt><dd>{count}대</dd>
  </dl>;
}

export function BatchFollowUpRow({ row }: { readonly row?: FollowUpRow }) {
  if (!row) return null;
  return <dl className="rm-batch-follow-up-row" data-testid="batch-follow-up-row">
    <dt>현재 보고 상태</dt><dd>{reportLabels[row.status]}</dd>
    <dt>마지막 수신 순번</dt><dd>{row.lastSequence ?? "—"}</dd>
    <dt>마지막 수신 시각</dt><dd>{row.lastReportAt === null ? "—" : watchTime(row.lastReportAt)}</dd>
  </dl>;
}
