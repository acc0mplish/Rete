import { useId } from "react";
import type { ReportWatchAttempt } from "./contracts.ts";

const labels: Record<ReportWatchAttempt["state"], string> = {
  leased: "점유됨",
  started: "점유 시작 응답 발급됨",
  expired: "점유 만료",
  closed: "점유 종료",
  checking: "결과 미확인",
  received: "동일 순번 보고 수락됨",
};

const evidenceLimits: Partial<Record<ReportWatchAttempt["state"], string>> = {
  started: "서버가 시작 응답을 발급한 기록입니다. 설치본 실행 여부나 성공 여부는 확인할 수 없습니다.",
  expired: "서버의 점유 기한이 지났습니다. 설치본 실행 여부나 성공 여부는 확인할 수 없습니다.",
  closed: "서버의 점유가 종료되었습니다. 설치본 실행 여부나 성공 여부는 확인할 수 없습니다.",
};

const timestamps = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul",
});

export function watchTime(value: string) {
  return <time dateTime={value}>{timestamps.format(new Date(value))} (KST)</time>;
}

export function hasReachedAttemptLimit(attempts: readonly ReportWatchAttempt[]) {
  const latest = attempts.at(-1);
  return latest?.attempt === 3 && latest.state === "expired";
}

export function WatchAttempts({ attempts, asOf }: {
  readonly attempts: readonly ReportWatchAttempt[];
  readonly asOf: string;
}) {
  const heading = useId();
  return <section className="rm-watch-attempts" data-testid="watch-attempts" aria-labelledby={heading}>
    <h3 id={heading}>설치본 시도</h3>
    <p>조회 기준 시각 {watchTime(asOf)}</p>
    {attempts.length === 0 ? <>
      <p>설치본 시도 없음</p>
      <p>서버에 이 작업의 설치본 시도 기록이 없습니다. 실행 여부는 현장 설치본의 저널에서 확인하고, 예정 보고 순번이 있으면 함께 대조해 주세요.</p>
    </> :
      <ul className="rm-watch-attempts-list">
        {attempts.map(attempt => <li key={attempt.attempt} data-testid="watch-attempt">
          <strong>시도 {attempt.attempt} · {labels[attempt.state]}</strong>
          <dl>
            <dt>예정 보고 순번</dt><dd>{attempt.sequence}</dd>
            <dt>점유 시각</dt><dd>{watchTime(attempt.claimedAt)}</dd>
            <dt>시작 시각</dt><dd>{attempt.startedAt === null ? "기록 없음" : watchTime(attempt.startedAt)}</dd>
            <dt>점유 기한</dt><dd>{watchTime(attempt.expiresAt)}</dd>
          </dl>
          {evidenceLimits[attempt.state] && <p>{evidenceLimits[attempt.state]} 현장 설치본의 저널을 예정 보고 순번과 대조해 주세요.</p>}
          {attempt.state === "checking" && <>
            <p>원작업의 정기 보고가 수신되었더라도 이 시도의 결과는 미확인 상태입니다.</p>
            <p>현장 설치본의 저널과 보고 순번을 대조해 주세요. 작업을 다시 실행하지 마세요.</p>
          </>}
        </li>)}
      </ul>}
    {hasReachedAttemptLimit(attempts) && <p data-testid="watch-attempt-limit">
      같은 확인 작업의 점유 3회 한도에 도달했습니다. 현장 설치본의 저널과 예정 보고 순번을 수동으로 대조해 주세요.
    </p>}
  </section>;
}
