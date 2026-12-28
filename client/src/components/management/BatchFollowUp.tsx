import type { BatchWatchPage, DeviceId } from "./contracts.ts";
import { watchTime } from "./WatchAttempts.tsx";
import { filterWatchItems } from "./batchTriage.ts";
import { statusAdvice, statusLabels } from "./followUpStatus.ts";
import type { CurrentStatus, StatusFilter } from "./followUpStatus.ts";

type FollowUpRow = NonNullable<BatchWatchPage["followUp"]>[number];

const currentStatuses = Object.keys(statusLabels) as CurrentStatus[];

export function CurrentStatusFilter({ counts, value, onChange }: {
  readonly counts: ReadonlyMap<CurrentStatus, number>;
  readonly value: StatusFilter;
  readonly onChange: (value: StatusFilter) => void;
}) {
  const total = currentStatuses.reduce((sum, status) => sum + (counts.get(status) ?? 0), 0);
  return <label>현재 보고 상태
    <select data-testid="batch-current-status" value={value}
      onChange={event => onChange(event.currentTarget.value as StatusFilter)}>
      <option value="all">전체 ({total}대)</option>
      {currentStatuses.map(status => <option key={status} value={status}>
        {statusLabels[status]} ({counts.get(status) ?? 0}대)
      </option>)}
    </select>
  </label>;
}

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
    <dt>현재 보고 상태</dt><dd>{statusLabels[row.status]}</dd>
    <dt>마지막 수신 순번</dt><dd>{row.lastSequence ?? "—"}</dd>
    <dt>마지막 수신 시각</dt><dd>{row.lastReportAt === null ? "—" : watchTime(row.lastReportAt)}</dd>
    <dt>현재 상태 안내</dt><dd data-testid="batch-current-advice">
      {statusAdvice(row.status)}
      {(row.status === "outage" || row.status === "suspended") && " 마지막 수신 정보는 과거 기록입니다."}
    </dd>
  </dl>;
}
