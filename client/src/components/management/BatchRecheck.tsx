import type { DeviceId } from "./contracts.ts";
import type { RecheckRow } from "./batchRecheck.ts";
import { recheckLabel } from "./recheckLabel.ts";
import { watchTime } from "./WatchAttempts.tsx";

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
  return <div className="rm-batch-recheck">
    <p>후속 보고가 확인되지 않은 만료·중단·취소 기기 중 재대조할 대상을 선택하세요.
      기존 작업을 다시 조회하며 보고 확인을 재실행하지 않습니다.</p>
    <button type="button" data-testid="batch-recheck-run" disabled={count === 0} onClick={onCheck}>
      선택한 기기 {count}대 재대조
    </button>
    {results !== null && <div data-testid="batch-recheck-results" role="status">
      <p>재대조 기준 시각 {watchTime(asOf)}</p>
      <ul>
        {results.map(({ id, changed }) => <li key={id}>{id} · {recheckLabel(changed)}</li>)}
      </ul>
    </div>}
  </div>;
}
