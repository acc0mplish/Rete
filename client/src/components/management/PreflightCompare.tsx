import { useId, useState } from "react";
import type { DeviceRecord } from "./contracts.ts";
import { checkSnapshot, compareChecks } from "./preflightCompare.ts";
import type { CheckSnapshot } from "./preflightCompare.ts";
import "./preflightCompare.css";

const fieldLabels: Readonly<Record<string, string>> = {
  arch: "보고 도구 아키텍처",
  requiredMiB: "요구 공간",
  space: "설치 공간",
  install: "설치 범위",
  service: "Windows 서비스",
  tray: "트레이",
  screen: "화면 기록",
  capture: "화면 캡처",
};

const messages = {
  invalid: "기준 보고와 대조할 수 없어 기준을 해제했습니다.",
  waiting: "기준 이후 수락된 새 보고를 기다리는 중입니다.",
  same: "새 보고에서 달라진 점검 항목이 없습니다.",
  changed: "새 보고에서 달라진 점검 항목입니다.",
};

function reportFieldLabel(field: string, preflight: CheckSnapshot["preflight"]) {
  if (field === "session") return "install" in preflight ? "사용자 로그인" : "그래픽 세션";
  if (field === "input") return "screen" in preflight ? "손쉬운 사용" : "입력 제어";
  return fieldLabels[field] ?? field;
}

function ReportReference({ snapshot }: { snapshot: CheckSnapshot }) {
  const { receivedAt } = snapshot.preflight;
  return (
    <>
      <time dateTime={receivedAt}>{receivedAt.slice(0, -1).replace("T", " ")} UTC</time>
      <span className="mgmt-detail__timestamp">보고 순번 {snapshot.sequence}</span>
    </>
  );
}

export function PreflightCompare({ device, refreshing, onRefresh }: {
  device: DeviceRecord;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const headingId = useId();
  const [baseline, setBaseline] = useState<CheckSnapshot | "invalid" | null>(null);
  const current = refreshing ? null : checkSnapshot(device);
  const saved = baseline === "invalid" ? null : baseline;
  const result = saved && !refreshing ? compareChecks(saved, current) : null;
  const invalid = baseline === "invalid" || result?.kind === "invalid";

  if (result?.kind === "invalid") setBaseline("invalid");
  if (!saved && !current && !invalid) return null;

  const state = invalid ? "invalid" : result?.kind;
  return (
    <section className="mgmt-detail__section mgmt-preflight-compare" aria-labelledby={headingId}>
      <h3 id={headingId}>현장 조치 전후 점검 대조</h3>
      {!saved && !invalid && <p className="mgmt-detail__muted">현재 보고를 기준으로 설정하고 조치 후 다시 조회하세요.</p>}
      {!refreshing && state && (
        <div data-testid="preflight-comparison" data-state={state}>
          <p role="status" className="mgmt-detail__muted">{messages[state]}</p>
          {!invalid && saved && current && (
            <dl className="mgmt-detail__fields">
              <dt>기준 보고 수신</dt><dd><ReportReference snapshot={saved} /></dd>
              <dt>최신 보고 수신</dt><dd><ReportReference snapshot={current} /></dd>
            </dl>
          )}
          {result?.kind === "changed" && saved && (
            <ul className="mgmt-preflight-compare__changes">
              {result.changes.map(({ field, before, after }) => (
                <li key={field} data-testid="preflight-change" data-field={field}>
                  <strong>{reportFieldLabel(field, saved.preflight)}</strong>
                  <dl className="mgmt-detail__fields">
                    <dt>기준</dt><dd>{before}</dd>
                    <dt>최신</dt><dd>{after}</dd>
                  </dl>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {(current || (saved && !invalid)) && (
        <p className="mgmt-detail__muted">상세를 닫거나 세션을 다시 확인하면 기준이 해제됩니다. 화면을 보는 동안 1분마다 세션을 확인합니다.</p>
      )}
      <div className="mgmt-preflight-compare__actions">
        {saved && !invalid ? (
          <>
            <button type="button" className="mgmt-detail__retry" data-testid="preflight-recheck"
              disabled={refreshing} onClick={onRefresh}>최신 보고 다시 조회</button>
            <button type="button" className="mgmt-detail__retry" data-testid="preflight-clear"
              disabled={refreshing} onClick={() => setBaseline(null)}>기준 해제</button>
          </>
        ) : current && (
          <button type="button" className="mgmt-detail__retry" data-testid="preflight-baseline"
            onClick={() => setBaseline(current)}>현재 보고를 기준으로 설정</button>
        )}
      </div>
    </section>
  );
}
