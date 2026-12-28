import { OS_LABELS } from "./contracts.ts";
import type { DesktopHistoryEntry, RecentReport } from "./contracts.ts";
import "./desktopHistory.css";

const receivedTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium", timeStyle: "medium", hourCycle: "h23", timeZone: "Asia/Seoul",
});

function exclusionLabel(excluded: boolean): string {
  return excluded ? "설정됨" : "설정 안 됨";
}

export function DesktopHistory({ history, reports }: {
  history: readonly DesktopHistoryEntry[];
  reports: readonly RecentReport[];
}) {
  return (
    <details className="mgmt-detail__section mgmt-desktop-history" data-testid="desktop-history">
      <summary>데스크톱 빌드 보고 이력</summary>
      <p className="mgmt-detail__muted">
        현재 등록에 대해 서버가 수락한 최근 보고 최대 20건의 빌드 근거입니다.
        설치 성공, 실행 권한, 실제 기능 포함 및 사용 가능 여부는 확인할 수 없습니다.
      </p>
      {history.length === 0 ? (
        <p className="mgmt-detail__muted">수락된 보고가 없습니다.</p>
      ) : (
        <ol className="mgmt-detail__reports" role="list">
          {history.map(({ sequence, build }, index) => {
            const report = reports[index];
            const olderReport = reports[index + 1];
            const olderEntry = history[index + 1];
            const previous = build && report && olderReport && olderEntry
              && report.sequence === sequence && olderReport.sequence === olderEntry.sequence
              && report.os === olderReport.os ? olderEntry.build : null;
            const receivedAt = report?.sequence === sequence ? report.receivedAt : null;
            const instant = receivedAt === null ? NaN : Date.parse(receivedAt);

            return (
              <li key={sequence} data-testid="desktop-history-row">
                <dl className="mgmt-detail__fields">
                  <dt>순번</dt><dd>{sequence}</dd>
                  <dt>서버 수신 시각</dt>
                  <dd>{receivedAt !== null && Number.isFinite(instant)
                    ? <time dateTime={receivedAt}>{receivedTime.format(instant)} KST</time>
                    : "미확인"}</dd>
                  {build ? (
                    <>
                      <dt>대상 OS</dt><dd>{OS_LABELS[build.os]}</dd>
                      <dt>빌드 버전</dt>
                      <dd>{previous && previous.version !== build.version
                        ? <>변경 · {previous.version} → {build.version}</> : build.version}</dd>
                      <dt>빌드 프로필</dt>
                      <dd>{previous && previous.profile !== build.profile
                        ? <>변경 · {previous.profile} → {build.profile}</> : build.profile}</dd>
                      <dt>터미널 제외</dt>
                      <dd>{previous && previous.terminalExcluded !== build.terminalExcluded
                        ? <>변경 · {exclusionLabel(previous.terminalExcluded)} → {exclusionLabel(build.terminalExcluded)}</>
                        : exclusionLabel(build.terminalExcluded)}</dd>
                      <dt>마이크 제외</dt>
                      <dd>{previous && previous.microphoneExcluded !== build.microphoneExcluded
                        ? <>변경 · {exclusionLabel(previous.microphoneExcluded)} → {exclusionLabel(build.microphoneExcluded)}</>
                        : exclusionLabel(build.microphoneExcluded)}</dd>
                    </>
                  ) : (
                    <><dt>빌드 근거</dt><dd>미확인 (미수집 또는 미제공)</dd></>
                  )}
                </dl>
              </li>
            );
          })}
        </ol>
      )}
    </details>
  );
}
