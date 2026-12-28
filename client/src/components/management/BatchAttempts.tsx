import { manualAttemptIds } from "./batchTriage.ts";
import type { BatchWatchPage } from "./contracts.ts";
import { hasReachedAttemptLimit, WatchAttempts, watchTime } from "./WatchAttempts.tsx";

type AttemptRows = NonNullable<BatchWatchPage["attempts"]>;

export function BatchAttemptSummary({ asOf, rows }: { readonly asOf: string; readonly rows: AttemptRows }) {
  const attempted = rows.filter(row => row.attempts.length > 0).length;
  const received = rows.filter(row => row.attempts.some(attempt => attempt.state === "received")).length;
  const checking = rows.filter(row => row.attempts.some(attempt => attempt.state === "checking")).length;
  const excluded = rows.filter(row => row.watchId === null).length;
  const atLimit = rows.filter(row => row.watchId !== null && hasReachedAttemptLimit(row.attempts)).length;
  const manualCount = manualAttemptIds(rows).size;

  return <div className="rm-batch-watch-content" data-testid="batch-attempts-summary">
    <p>설치본 시도 조회 기준 시각 {watchTime(asOf)}</p>
    <dl>
      <dt>시도 발생 기기</dt><dd>{attempted}대</dd>
      <dt>동일 순번 보고 수락</dt><dd>{received}대</dd>
      <dt>결과 미확인</dt><dd>{checking}대</dd>
      <dt>시도 조회 제외</dt><dd>{excluded}대</dd>
    </dl>
    <p data-testid="batch-manual-count">수동 대조 {manualCount}대</p>
    {manualCount > 0 && <p>수동 대조 대상은 현장 설치본의 저널과 예정 보고 순번을 확인해 주세요. 작업을 다시 실행하지 마세요.</p>}
    <p>수신 확인은 정기 보고 수신 여부입니다. 동일 순번 보고 수락은 설치본 시도의 예정 순번과 일치한 경우입니다.</p>
    {checking > 0 && <p>원작업의 정기 보고가 수신되었더라도 결과 미확인 시도는 현장 설치본의 저널과 예정 보고 순번을 대조해 주세요.</p>}
    {atLimit > 0 && <p data-testid="batch-attempt-limit">
      같은 확인 작업의 점유 3회 한도에 도달한 기기 {atLimit}대의 현장 설치본 저널과 예정 보고 순번을 수동으로 대조해 주세요.
    </p>}
  </div>;
}

export function BatchAttemptRow({ asOf, row }: { readonly asOf: string; readonly row?: AttemptRows[number] }) {
  if (!row) return null;
  if (row.watchId === null) return <p>개별 확인 작업이 생성되지 않아 설치본 시도 조회에서 제외됩니다.</p>;
  return <WatchAttempts asOf={asOf} attempts={row.attempts} />;
}
