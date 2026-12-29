import { useId, useState } from "react";
import type { DeviceRecord } from "./contracts.ts";
import { checkInvalidation, checkSnapshot, compareChecks } from "./preflightCompare.ts";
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

type InvalidationReason = NonNullable<ReturnType<typeof checkInvalidation>>;

const recoveryMessages: Record<InvalidationReason, { title: string; check: string }> = {
  missing: { title: "최신 점검 근거 부족", check: "기기에서 점검 보고가 수집되고 있는지 확인하세요." },
  binding: { title: "등록 또는 보고 설정 변경", check: "기기 등록 상태, 소속 사업장, 관리 보고 설정을 확인하세요." },
  platform: { title: "운영체제 대조 불가", check: "현장 기기의 운영체제와 최신 보고의 점검 항목을 확인하세요." },
  sequence: { title: "보고 순번 역전", check: "기기의 보고 기록과 재등록 여부를 확인하세요." },
  clock: { title: "수신 시각 역전", check: "관리 화면의 보고 수신 기록과 서버 시각을 확인하세요." },
  conflict: { title: "동일 순번의 보고 내용 불일치", check: "보고 기록의 수신 시각, 버전, 점검 내용을 확인하세요." },
};

const reconfirmFields = new Set(["install", "service", "tray", "session", "screen", "capture", "input"]);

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
  const [baseline, setBaseline] = useState<CheckSnapshot | InvalidationReason | null>(null);
  const current = refreshing ? null : checkSnapshot(device);
  const saved = typeof baseline === "string" ? null : baseline;
  const result = saved && !refreshing ? compareChecks(saved, current) : null;
  const reason = saved && result?.kind === "invalid" ? checkInvalidation(saved, current) : null;
  if (reason !== null) setBaseline(reason);

  const invalidReason = typeof baseline === "string" ? baseline : reason;
  const recovery = invalidReason === null ? null : recoveryMessages[invalidReason];
  if (!saved && !current && !recovery) return null;

  const state = recovery ? "invalid" : result?.kind;
  const reconfirm = result?.kind === "changed" && result.changes.some(({ field }) => reconfirmFields.has(field));
  return (
    <section className="mgmt-detail__section mgmt-preflight-compare" aria-labelledby={headingId}>
      <h3 id={headingId}>현장 조치 전후 점검 대조</h3>
      {!saved && !recovery && <p className="mgmt-detail__muted">현재 보고를 기준으로 설정하고 조치 후 다시 조회하세요.</p>}
      {!refreshing && state && (
        <div data-testid="preflight-comparison" data-state={state}>
          <p role="status" className="mgmt-detail__muted">{messages[state]}</p>
          {recovery && (
            <p className="mgmt-preflight-compare__recovery" data-testid="preflight-recovery">
              <strong>{recovery.title}.</strong> {recovery.check} 다시 대조하려면 현재 유효한 보고를 새 기준으로 설정하세요.
            </p>
          )}
          {!recovery && saved && current && (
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
          {reconfirm && (
            <p className="mgmt-preflight-compare__recovery" data-testid="preflight-reconfirm">
              접속 직전 현장에서 잠금 상태, 권한, 정책을 다시 확인하세요. 임의로 잠금을 해제하지 마세요.
            </p>
          )}
        </div>
      )}
      {(current || (saved && !recovery)) && (
        <p className="mgmt-detail__muted">상세를 닫거나 세션을 다시 확인하면 기준이 해제됩니다. 화면을 보는 동안 1분마다 세션을 확인합니다.</p>
      )}
      <div className="mgmt-preflight-compare__actions">
        {saved && !recovery ? (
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
