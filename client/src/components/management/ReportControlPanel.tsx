import { useId, useLayoutEffect, useRef, useState } from "react";
import type { Inventory, InventoryError, ReportControl, ReportControlAction, ScopeRevision } from "./contracts.ts";
import { matchesReportControlReceipt } from "./reportControlReceipt.ts";
import "./reportControl.css";

const labels = { suspend: "관리 보고 정지", resume: "관리 보고 재개" };
const timestamps = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul",
});

export function ReportControlPanel({ control, inventory, scopeRevision, actorId, onAccessError, onReload, onSubmit }: {
  readonly control: ReportControl;
  readonly inventory: Pick<Inventory, "controlReport">;
  readonly scopeRevision: ScopeRevision;
  readonly actorId: string;
  readonly onAccessError: (error: InventoryError) => void;
  readonly onReload: () => void;
  readonly onSubmit?: () => void;
}) {
  const [state, setState] = useState<"idle" | "confirming" | "pending" | "unconfirmed">("idle");
  const request = useRef<AbortController | null>(null);
  const heading = useId();
  const action: ReportControlAction = control.suspended ? "resume" : "suspend";

  useLayoutEffect(() => () => { request.current?.abort(); }, []);

  async function submit() {
    if (state !== "confirming" || request.current || !inventory.controlReport) return;
    const controller = new AbortController();
    request.current = controller;
    setState("pending");
    onSubmit?.();
    const result = await inventory.controlReport(control.id, { action, revision: control.revision },
      { scopeRevision, signal: controller.signal }).catch(() => null);

    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
      return;
    }
    if (controller.signal.aborted) return;
    if (result?.ok && matchesReportControlReceipt(control, result.data, actorId)) onReload();
    else setState("unconfirmed");
  }

  return (
    <section className="rm-report-control" data-testid="report-control" aria-labelledby={heading}>
      <h3 id={heading}>관리 보고 수락 제어</h3>
      <p>기기 <code>{control.id}</code> · 등록 세대 {control.generation}</p>
      <p>마지막 조회 상태 · {control.suspended ? "정지" : "수락 중"}</p>
      <p>현재 등록 세대의 관리 상태 보고 수락만 제어합니다. 원격 접속과 네트워크는 차단하지 않습니다.</p>
      <div className="rm-report-control-impact" data-testid="control-impact">
        {action === "suspend" ? (
          <p>정지하면 대기 중인 보고 확인이 중단되고, 보고 수락과 새 점유 요청이 거부됩니다.</p>
        ) : (
          <p>재개해도 기존 작업은 자동으로 재시도되지 않습니다. 현장 회수 기록은 별도로 확인하세요.</p>
        )}
      </div>
      {state === "idle" && (
        <button type="button" data-testid={`request-${action}`} onClick={() => setState("confirming")}>
          {labels[action]}
        </button>
      )}
      {state === "confirming" && <>
        <p role="status">
          기기 {control.id}(등록 세대 {control.generation})의 관리 보고 수락을 {action === "suspend" ? "정지할까요?" : "재개할까요?"}
          {" "}기기 등록은 유지됩니다.
        </p>
        <div className="rm-report-control-actions">
          <button type="button" data-testid="confirm-control" onClick={() => void submit()}>확인</button>
          <button type="button" data-testid="cancel-control" onClick={() => setState("idle")}>취소</button>
        </div>
      </>}
      {state === "pending" && <p role="status">관리 보고 제어를 처리하는 중입니다.</p>}
      {state === "unconfirmed" && <>
        <p role="alert">요청 결과를 확인하지 못했습니다. 다시 조회해 결과를 확인하세요.</p>
        <button type="button" data-testid="reload-control" onClick={onReload}>다시 조회</button>
      </>}
      <h4>관리 보고 제어 이력 · 이 사업장 배정 이후</h4>
      {control.events.length ? <ol>
        {control.events.map(({ action, actor, recordedAt }, index) => (
          <li key={index}>
            {labels[action]} · {actor} · <time dateTime={recordedAt}>{timestamps.format(new Date(recordedAt))} (KST)</time>
          </li>
        ))}
      </ol> : <p>이 사업장에 배정된 이후의 제어 이력이 없습니다.</p>}
    </section>
  );
}
