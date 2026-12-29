import type { DeviceId } from "./contracts.ts";
import type { RecheckField, RecheckRow } from "./batchRecheck.ts";
import { statusLabels } from "./followUpStatus.ts";
import { recheckLabel } from "./recheckLabel.ts";
import { watchTime } from "./WatchAttempts.tsx";

const fieldLabels = {
  state: "원작업 상태",
  finishedAt: "원작업 종료 시각",
  sequence: "원작업 보고 순번",
  status: "현재 보고 상태",
  lastReportAt: "최근 보고 시각",
  lastSequence: "최근 보고 순번",
} satisfies Record<RecheckField, string>;

export function RecheckChoice({ id, checked, onToggle }: {
  id: DeviceId;
  checked: boolean;
  onToggle: () => void;
}) {
  return <label>
    <input type="checkbox" data-testid="batch-recheck-choice" aria-label={`${id} 재대조 대상 선택`}
      checked={checked} onChange={onToggle} />
    선택
  </label>;
}

export function RecheckBar({ count, onCheck, results, asOf }: {
  count: number;
  onCheck: () => void;
  results: readonly RecheckRow[] | null;
  asOf: string;
}) {
  const changedCount = results?.filter(row => row.changed).length ?? 0;
  return <div className="rm-batch-recheck">
    <p>후속 보고가 확인되지 않은 만료·중단·취소 기기 중 재대조할 대상을 선택하세요.
      기존 작업을 다시 조회하며 보고 확인을 재실행하지 않습니다.</p>
    <button type="button" data-testid="batch-recheck-run" disabled={count === 0} onClick={onCheck}>
      선택한 기기 {count}대 재대조
    </button>
    {results !== null && <div data-testid="batch-recheck-results" role="status">
      <p>재대조 기준 시각 {watchTime(asOf)}</p>
      <p data-testid="batch-recheck-summary">
        선택 {results.length}대 · 근거 변경 {changedCount}대 · 근거 동일 {results.length - changedCount}대
        {changedCount > 0 && " · 선택 묶음 재시도 보류"}
      </p>
      <ul>
        {results.map(({ id, changed, beforeStatus, afterStatus, fields }) => (
          <li key={id} data-testid="batch-recheck-item">
            <div>{id} · {recheckLabel(changed)}</div>
            <div>이전 {statusLabels[beforeStatus]} → 현재 {statusLabels[afterStatus]}</div>
            {fields.length > 0 && <div>변경 항목 {fields.map(field => fieldLabels[field]).join(", ")}</div>}
            {afterStatus === "outage" && <div>사업장 수집 경로 먼저 확인</div>}
          </li>
        ))}
      </ul>
    </div>}
  </div>;
}
