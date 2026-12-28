import type { PolicyAction, PolicyHistoryEntry, PolicyModule, RecentReport } from "./contracts.ts";
import "./policyHistory.css";

const modules: readonly [PolicyModule, string][] = [
  ["terminal", "터미널"],
  ["clipboard.text-image", "텍스트·이미지 클립보드"],
];

const actionLabels: Record<PolicyAction, string> = {
  allow: "허용",
  approval_required: "승인 필요",
  deny: "거부",
};

const timestampFormat = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium",
  timeStyle: "medium",
  timeZone: "Asia/Seoul",
});

export function PolicyReceiptTime({ receivedAt, instant }: { receivedAt: string; instant: number }) {
  if (!Number.isFinite(instant)) return <>기록 없음</>;
  return <time dateTime={receivedAt}>{timestampFormat.format(instant)} KST</time>;
}

export function PolicyHistory({ history, reports, parseTimestamp }: {
  history: readonly PolicyHistoryEntry[];
  reports: readonly RecentReport[];
  parseTimestamp: (value: string) => number;
}) {
  if (!history.length) return null;

  return (
    <details className="mgmt-detail__section mgmt-policy-history" data-testid="policy-history">
      <summary data-testid="policy-history-toggle">최근 정책 보고 이력</summary>
      <ol className="mgmt-detail__reports" role="list">
        {history.map(({ sequence, observation }, index) => {
          const { receivedAt } = reports[index];
          const instant = parseTimestamp(receivedAt);
          const older = history[index + 1];
          const priorObservation = older && older.sequence === sequence - 1
            && instant >= parseTimestamp(reports[index + 1].receivedAt) ? older.observation : null;

          return (
            <li key={sequence} data-testid="policy-history-row">
              <dl className="mgmt-detail__fields">
                <dt>순번</dt><dd>{sequence}</dd>
                <dt>서버 수신 시각</dt>
                <dd><PolicyReceiptTime receivedAt={receivedAt} instant={instant} /></dd>
              </dl>
              {observation === null ? <p className="mgmt-detail__muted mgmt-detail__policy-module">보고 근거 없음</p>
                : modules.map(([module, label]) => {
                  const entry = observation[module];
                  const prior = priorObservation?.[module];
                  return (
                    <div className="mgmt-detail__policy-module" key={module}>
                      <h4>{label}</h4>
                      {entry ? (
                        <>
                          <dl className="mgmt-detail__fields">
                            <dt>로컬 설정</dt><dd>{actionLabels[entry.local]}</dd>
                            <dt>유효 설정</dt><dd>{actionLabels[entry.effective]}</dd>
                            <dt>정책 버전</dt><dd>{entry.version}</dd>
                          </dl>
                          {prior && entry.version < prior.version && (
                            <p className="mgmt-detail__muted">보고된 정책 버전 하락 ({prior.version} → {entry.version})</p>
                          )}
                          {prior && entry.version === prior.version && entry.effective !== prior.effective && (
                            <p className="mgmt-detail__muted">
                              동일 버전 유효값 변경 ({actionLabels[prior.effective]} → {actionLabels[entry.effective]})
                            </p>
                          )}
                        </>
                      ) : <p className="mgmt-detail__muted">모듈 보고 근거 없음</p>}
                    </div>
                  );
                })}
            </li>
          );
        })}
      </ol>
    </details>
  );
}
