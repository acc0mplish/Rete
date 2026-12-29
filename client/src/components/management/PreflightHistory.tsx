import { Fragment } from "react";
import { OS_LABELS } from "./contracts.ts";
import type { PlatformPreflight, PreflightHistoryEntry, RecentReport } from "./contracts.ts";
import { linuxCaptureLabel } from "./linuxCapturePath.ts";
import { preflightHistoryLabel } from "./preflightHistoryLabel.ts";
import "./preflightHistory.css";

const receivedTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium", timeStyle: "medium", hourCycle: "h23", timeZone: "Asia/Seoul",
});

const statusLabels = {
  enough: "충족",
  insufficient: "부족",
  unknown: "미확인",
  system: "시스템 설치",
  user: "사용자 설치",
  running: "실행 중",
  stopped: "중지됨",
  missing: "서비스 없음",
  "not-applicable": "해당 없음",
  active: "로그인 중",
  "signed-out": "로그인한 사용자 없음",
  granted: "허용됨",
  denied: "허용 안 됨",
  "restart-required": "재실행 필요",
  x11: "X11",
  wayland: "Wayland",
  headless: "그래픽 세션 없음",
  available: "사용 가능으로 보고됨",
  blocked: "차단됨",
  "approval-required": "포털 승인 대기",
};

type Field = readonly [field: string, label: string, value: string];

function checkFields(preflight: PlatformPreflight): Field[] {
  const common: Field[] = [
    ["arch", "보고 도구 아키텍처", preflight.arch === "other" ? "기타" : preflight.arch],
    ["requiredMiB", "요구 공간", `${preflight.requiredMiB} MiB`],
    ["space", "설치 공간", statusLabels[preflight.space]],
  ];
  if ("install" in preflight) {
    return [
      ...common,
      ["install", "설치 범위", statusLabels[preflight.install]],
      ["service", "Windows 서비스", statusLabels[preflight.service]],
      ["tray", "트레이", statusLabels[preflight.tray]],
      ["session", "사용자 로그인", statusLabels[preflight.session]],
    ];
  }
  if ("screen" in preflight) {
    return [
      ...common,
      ["screen", "화면 기록", statusLabels[preflight.screen]],
      ["input", "입력 제어", statusLabels[preflight.input]],
    ];
  }
  return [
    ...common,
    ["session", "그래픽 세션", statusLabels[preflight.session]],
    ["capturePath", "화면 캡처 경로", linuxCaptureLabel(preflight.capturePath)],
    ["capture", "화면 캡처", statusLabels[preflight.capture]],
    ["input", "입력 제어", statusLabels[preflight.input]],
  ];
}

export function PreflightHistory({ history, reports }: {
  history: readonly PreflightHistoryEntry[];
  reports: readonly RecentReport[];
}) {
  return (
    <details className="mgmt-detail__section mgmt-preflight-history" data-testid="preflight-history">
      <summary>{preflightHistoryLabel(history.length)}</summary>
      <p className="mgmt-detail__muted">
        현재 등록에서 서버가 수락한 최근 보고 최대 20건입니다.
        ‘재실행 필요’는 보고에 기록된 값입니다. 이 기록으로 현재 권한을 확인하거나 기능 실행을 보장할 수 없습니다.
      </p>
      {history.length === 0 ? (
        <p className="mgmt-detail__muted">수락된 보고가 없습니다.</p>
      ) : (
        <ol className="mgmt-detail__reports" role="list">
          {history.map(({ sequence, preflight }, index) => {
            const report = reports[index];
            const olderReport = reports[index + 1];
            const olderEntry = history[index + 1];
            const instant = Date.parse(report.receivedAt);
            const olderInstant = olderReport ? Date.parse(olderReport.receivedAt) : NaN;
            const previous = preflight && olderEntry?.preflight && olderReport
              && report.sequence === sequence && olderReport.sequence === olderEntry.sequence
              && olderEntry.sequence === sequence - 1 && olderReport.os === report.os
              && olderInstant <= instant ? olderEntry.preflight : null;
            const previousFields = previous ? checkFields(previous) : [];

            return (
              <li key={sequence} data-testid="preflight-history-row">
                <dl className="mgmt-detail__fields">
                  <dt>순번</dt><dd>{sequence}</dd>
                  <dt>서버 수신 시각</dt>
                  <dd>{Number.isFinite(instant)
                    ? <time dateTime={report.receivedAt}>{receivedTime.format(instant)} KST</time>
                    : "미확인"}</dd>
                  <dt>운영체제</dt><dd>{OS_LABELS[report.os]}</dd>
                  <dt>보고 버전</dt>
                  <dd>{previous && olderReport.version !== report.version
                    ? <>변경 · {olderReport.version} → {report.version}</> : report.version}</dd>
                  {preflight ? checkFields(preflight).map(([field, label, value]) => {
                    const before = previousFields.find(([key]) => key === field)?.[2];
                    return (
                      <Fragment key={field}>
                        <dt>{label}</dt>
                        <dd>{before !== undefined && before !== value ? (
                          <span data-testid="preflight-history-change" data-field={field}>{before} → {value}</span>
                        ) : value}</dd>
                      </Fragment>
                    );
                  }) : <><dt>플랫폼 점검</dt><dd>미수집</dd></>}
                  {!previous && <><dt>이전 보고 대조</dt><dd>비교 불가</dd></>}
                </dl>
              </li>
            );
          })}
        </ol>
      )}
    </details>
  );
}
