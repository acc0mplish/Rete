import { useId, useLayoutEffect, useRef, useState } from "react";
import type { FieldRecovery, FieldRecoveryCommand, Inventory, InventoryError, ReportControl, ScopeRevision } from "./contracts.ts";
import { recoveryStates } from "./recoveryStates.ts";
import "./fieldRecovery.css";

const labels = { request: "현장 회수 대기 기록", confirm: "실물 회수 확인" };
const timestamps = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul",
});

type Action = FieldRecoveryCommand["action"];
type View =
  | { kind: "closed" | "loading" | "reload" }
  | { kind: "ready"; recovery: FieldRecovery; confirmation: Action | null; submitting: boolean };

export function FieldRecoveryPanel({ control, inventory, scopeRevision, actorId, onAccessError, onReload }: {
  readonly control: ReportControl;
  readonly inventory: Pick<Inventory, "fieldRecovery">;
  readonly scopeRevision: ScopeRevision;
  readonly actorId: string;
  readonly onAccessError: (error: InventoryError) => void;
  readonly onReload: () => void;
}) {
  const heading = useId();
  const content = useId();
  const [view, setView] = useState<View>({ kind: "closed" });
  const active = useRef<AbortController | null>(null);

  useLayoutEffect(() => () => { active.current?.abort(); }, []);

  async function load(command: FieldRecoveryCommand | null) {
    if (active.current || !inventory.fieldRecovery) return;
    const controller = new AbortController();
    active.current = controller;
    try {
      const result = await inventory.fieldRecovery(control.id, command, { scopeRevision, signal: controller.signal });
      if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
        onAccessError(result.error);
      }
      if (controller.signal.aborted) return;
      if (!result.ok) {
        setView({ kind: "reload" });
        return;
      }
      const recovery = result.data;
      const finalEvent = recovery.events.at(-1);
      if (recovery.scopeRevision !== scopeRevision || recovery.id !== control.id ||
          recovery.generation !== control.generation || recovery.controlRevision !== control.revision ||
          (command && (recovery.revision === command.revision ||
            recovery.state !== (command.action === "request" ? "pending" : "confirmed") ||
            finalEvent?.action !== command.action || finalEvent.actorId !== actorId))) {
        setView({ kind: "reload" });
        return;
      }
      setView({ kind: "ready", recovery, confirmation: null, submitting: false });
    } catch {
      if (!controller.signal.aborted) setView({ kind: "reload" });
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  function toggle() {
    if (view.kind === "closed") {
      if (active.current) return;
      setView({ kind: "loading" });
      void load(null);
    } else if (view.kind !== "reload") {
      active.current?.abort();
      active.current = null;
      setView({ kind: view.kind === "ready" && view.submitting ? "reload" : "closed" });
    }
  }

  function commit() {
    if (view.kind !== "ready" || !view.confirmation || view.submitting || active.current) return;
    setView({ ...view, submitting: true });
    void load({ action: view.confirmation, revision: view.recovery.revision, controlRevision: control.revision });
  }

  const nextAction = view.kind !== "ready" || view.recovery.state === "confirmed" ? null
    : view.recovery.state === "none" ? "request" : "confirm";

  return (
    <section className="rm-field-recovery" aria-labelledby={heading}>
      <h3 id={heading}>현장 회수 기록</h3>
      {view.kind !== "reload" && (
        <button type="button" className="org-button" data-testid="field-recovery-toggle"
          aria-expanded={view.kind !== "closed"} aria-controls={content} onClick={toggle}>
          {view.kind === "closed" ? "현장 회수 기록 조회" : "현장 회수 기록 접기"}
        </button>
      )}
      <div id={content} hidden={view.kind === "closed"}>
        <p>기기 <code>{control.id}</code> · 등록 세대 {control.generation}</p>
        <p>관리 보고 정지 상태에서도 원격 접속이 가능할 수 있습니다.</p>
        <p>현장 회수 기록은 관리자 기록만 남깁니다. 기기 명령·삭제·퇴역·권한 변경·보고 재개는 수행하지 않습니다.</p>
        {view.kind === "loading" && <p role="status">현장 회수 기록을 조회하는 중입니다.</p>}
        {view.kind === "reload" && <>
          <p role="alert">현장 회수 상태를 확인하지 못했습니다. 기기 상세를 다시 불러와 기록을 확인하세요.</p>
          <button type="button" className="org-button" data-testid="field-recovery-reload" onClick={onReload}>
            기기 상세 새로고침
          </button>
        </>}
        {view.kind === "ready" && <>
          <p data-testid="field-recovery-state" role="status">{recoveryStates[view.recovery.state]}</p>
          {view.recovery.events.length > 0 && <ol>
            {view.recovery.events.map(event => (
              <li key={event.action} data-testid="field-recovery-event">
                {labels[event.action]} · {event.actorId === null ? "비공개" : `관리자 ${event.actorId}`} ·{" "}
                <time dateTime={event.recordedAt}>{timestamps.format(new Date(event.recordedAt))} (KST)</time>
              </li>
            ))}
          </ol>}
          {!view.confirmation && nextAction && (
            <button type="button" className="org-button" data-testid={`field-recovery-${nextAction}`}
              onClick={() => setView({ ...view, confirmation: nextAction })}>
              {labels[nextAction]}
            </button>
          )}
          {view.confirmation && !view.submitting && <>
            <p role="status">
              기기 {control.id}(등록 세대 {control.generation})의{" "}
              {view.confirmation === "request" ? "현장 회수 대기를 기록할까요?" : "실물 회수를 완료했나요?"}
            </p>
            <button type="button" className="org-button" data-testid="field-recovery-commit" onClick={commit}>
              {labels[view.confirmation]} 저장
            </button>
            <button type="button" className="org-button" data-testid="field-recovery-cancel"
              onClick={() => setView({ ...view, confirmation: null })}>취소</button>
          </>}
          {view.submitting && <p role="status">현장 회수 기록을 저장하는 중입니다.</p>}
        </>}
      </div>
    </section>
  );
}
