import { useId, useLayoutEffect, useRef, useState } from "react";
import { validPolicyEvidence } from "../../../management/policyEvidence.ts";
import { compareSupportRecheck, supportBinding } from "../../../management/supportRecheck.ts";
import type { DeviceRecord } from "./contracts.ts";
import "./supportRecheck.css";

type Recheck =
  | { kind: "pending"; baseline: DeviceRecord; invalidated: boolean; started: boolean }
  | { kind: "complete"; device: DeviceRecord; result:
    ReturnType<typeof compareSupportRecheck> | { kind: "context-changed" } };

export function SupportRecheck({ device, refreshing, onRefresh }: {
  device: DeviceRecord;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const headingId = useId();
  const [check, setCheck] = useState<Recheck | null>(null);
  const requested = useRef(false);
  const binding = supportBinding(device);

  if (check?.kind === "pending") {
    const baseline = check.baseline;
    if (refreshing) {
      const changed = device !== baseline && (binding !== supportBinding(baseline) ||
        device.reportControl?.revision !== baseline.reportControl?.revision ||
        device.reportControl?.suspended !== baseline.reportControl?.suspended ||
        device.reportSuspended !== baseline.reportSuspended ||
        device.reportState !== baseline.reportState ||
        device.lastReportAt !== baseline.lastReportAt ||
        device.collectionOutage?.lastConfirmedAt !== baseline.collectionOutage?.lastConfirmedAt ||
        // Completed reads mask withdrawn policy. In flight, remember even temporary loss.
        Object.hasOwn(device, "policyEvidence") !== Object.hasOwn(baseline, "policyEvidence") ||
        !validPolicyEvidence(device, true) || !validPolicyEvidence(baseline, true) ||
        compareSupportRecheck(baseline, device).kind !== "checked");
      if (!check.started || changed && !check.invalidated) {
        setCheck({ ...check, started: true, invalidated: check.invalidated || changed });
      }
    } else if (device !== baseline || check.started) {
      setCheck({
        kind: "complete", device,
        result: check.invalidated ? { kind: "context-changed" } : compareSupportRecheck(baseline, device),
      });
    }
  }
  if (check?.kind === "complete" && (refreshing || device !== check.device)) setCheck(null);

  const pending = check?.kind === "pending";
  useLayoutEffect(() => {
    if (!pending) requested.current = false;
  }, [pending]);

  const result = check?.kind === "complete" && !refreshing && device === check.device ? check.result : null;
  const changes = result?.kind === "checked" ? result.fields.filter(field => field.before !== field.after) : [];

  return (
    <section className="mgmt-detail__section mgmt-support-recheck" aria-labelledby={headingId}>
      <h3 id={headingId}>지원 전 상태 재확인</h3>
      <button type="button" className="mgmt-detail__retry" data-testid="support-recheck"
        disabled={pending || refreshing || binding === null} onClick={() => {
          if (requested.current || pending || refreshing || binding === null) return;
          requested.current = true;
          setCheck({ kind: "pending", baseline: device, invalidated: false, started: false });
          onRefresh();
        }}>최신 기기 상태 조회</button>
      {binding === null && !refreshing && <p>등록 세대를 확인할 수 없습니다. 상세를 새로고침하거나 조직 관리자에게 등록 상태를 확인하세요.</p>}
      <div className="mgmt-support-recheck__status" role="status" data-testid="support-recheck-result">
        {pending && <p>같은 등록의 최신 상태를 확인하는 중입니다.</p>}
        {result?.kind === "binding-changed" && <p>
          기기, 사업장 또는 등록 세대가 달라졌거나 확인되지 않습니다. 등록 상태를 확인한 뒤 현재 상세에서 다시 조회하세요.
        </p>}
        {result?.kind === "context-changed" && <p>
          조회 중 기기 또는 보고 상태가 바뀌었습니다. 현재 상세에서 다시 조회하세요.
        </p>}
        {result?.kind === "report-regressed" && <p>
          이전 조회보다 오래된 보고이거나 수신 기록이 사라졌습니다. 최신 수신 기록을 확인한 뒤 다시 조회하세요.
        </p>}
        {result?.kind === "report-conflict" && <p>
          보고 수신 기록이나 같은 보고의 상태가 일치하지 않습니다. 조직 관리자에게 수집 상태를 확인하고 새 보고로 다시 조회하세요.
        </p>}
        {result?.kind === "checked" && <>
          <p><strong>현장 확인 필요</strong></p>
          <p>현재 잠금, 접속 정책, 현장 승인 상태는 기기 보고에서 확인할 수 없습니다.</p>
          <p className="mgmt-detail__muted">
            {changes.length ? "이전 조회와 달라진 항목이 있습니다." : "이전 조회와 상태 항목이 같습니다."}
            {" "}마지막 보고 수신 {result.receivedAt
              ? <time dateTime={result.receivedAt}>{result.receivedAt}</time>
              : "기록 없음"}
          </p>
          <dl className="mgmt-detail__fields">
            {result.fields.map(field => (
              <div className="mgmt-detail__capability" key={field.label}>
                <dt>{field.label}</dt>
                <dd>{field.before !== field.after && <small className="mgmt-detail__timestamp">이전 {field.before}</small>}
                  {field.after}</dd>
              </div>
            ))}
          </dl>
          {result.steps.length > 0 && <ul>{result.steps.map(step => <li key={step}>{step}</li>)}</ul>}
        </>}
      </div>
    </section>
  );
}
