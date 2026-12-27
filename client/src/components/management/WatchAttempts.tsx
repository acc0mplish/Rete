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

const timestamps = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul",
});

export function watchTime(value: string) {
  return <time dateTime={value}>{timestamps.format(new Date(value))} (KST)</time>;
}

export function WatchAttempts({ attempts, asOf }: {
  readonly attempts: readonly ReportWatchAttempt[];
  readonly asOf: string;
}) {
  const heading = useId();
  return <section className="rm-watch-attempts" data-testid="watch-attempts" aria-labelledby={heading}>
    <h3 id={heading}>설치본 시도</h3>
    <p>조회 기준 시각 {watchTime(asOf)}</p>
    {attempts.length === 0 ? <p>설치본 시도 없음</p> :
      <ul className="rm-watch-attempts-list">
        {attempts.map(attempt => <li key={attempt.attempt} data-testid="watch-attempt">
          <strong>시도 {attempt.attempt} · {labels[attempt.state]}</strong>
          <dl>
            <dt>예정 보고 순번</dt><dd>{attempt.sequence}</dd>
            <dt>점유 시각</dt><dd>{watchTime(attempt.claimedAt)}</dd>
            <dt>시작 시각</dt><dd>{attempt.startedAt === null ? "기록 없음" : watchTime(attempt.startedAt)}</dd>
            <dt>점유 기한</dt><dd>{watchTime(attempt.expiresAt)}</dd>
          </dl>
          {attempt.state === "checking" &&
            <p>현장 설치본의 저널과 보고 순번을 대조해 주세요. 작업을 다시 실행하지 마세요.</p>}
        </li>)}
      </ul>}
  </section>;
}
