import { createContext, useContext, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import type { DeviceSnapshot, ScopedDeviceRow } from "../../../../management/scopedDevices/model.ts";
import type { ManagementSession } from "../contracts.ts";
import { useReportReview, type ReportTarget } from "./useReportReview.ts";
import "./reportControls.css";

const ReportContext = createContext<{ session: ManagementSession; onEnded: () => void } | null>(null);

export function ReportProvider({ session, onEnded, children }: {
  session: ManagementSession; onEnded: () => void; children: ReactNode;
}) {
  return <ReportContext.Provider value={{ session, onEnded }}>{children}</ReportContext.Provider>;
}

const labels = {
  en: {
    review: "Review reporting", conflict: "Reporting state changed. Review again.",
    failed: "Could not check reporting. Review again.", missing: "Device is unavailable. Reload devices.",
    unknown: "Reporting change could not be confirmed. Reload devices manually before trying again.",
    inspecting: "Checking reporting…", saving: "Changing reporting…",
    suspend: "Pause reporting", resume: "Resume reporting",
    suspended: "Reporting paused", active: "Reporting enabled", generation: "Registration generation",
    effect: "Status reports only. Network connection, remote service and device power stay unchanged.",
    confirm: { suspend: "Confirm reporting pause", resume: "Confirm reporting resumption" }, cancel: "Cancel",
  },
  ko: {
    review: "보고 상태 확인", conflict: "보고 상태가 변경되었습니다. 다시 확인하세요.",
    failed: "보고 상태를 확인하지 못했습니다. 다시 확인하세요.", missing: "기기를 볼 수 없습니다. 다시 불러오세요.",
    unknown: "보고 변경 결과를 확인하지 못했습니다. 기기를 직접 다시 불러온 뒤 진행하세요.",
    inspecting: "보고 상태를 확인하는 중입니다.", saving: "보고 상태를 변경하는 중입니다.",
    suspend: "보고 일시정지", resume: "보고 재개",
    suspended: "보고 일시정지", active: "보고 사용 중", generation: "등록 세대",
    effect: "상태 보고에만 적용됩니다. 네트워크 연결, 원격 서비스, 기기 전원은 그대로 유지됩니다.",
    confirm: { suspend: "보고 일시정지 확인", resume: "보고 재개 확인" }, cancel: "취소",
  },
} as const;

type Language = keyof typeof labels;

function Review({ target, device, language, conflict }: {
  target: ReportTarget; device: ScopedDeviceRow; language: Language; conflict: boolean;
}) {
  const { state, inspect, select, confirm, cancel } = useReportReview(target);
  const description = useId();
  const panel = useId();
  const confirmation = useRef<HTMLDivElement>(null);
  const copy = labels[language];
  const prior = state.kind === "ready" || state.kind === "confirm" ? state.prior : null;
  const action = prior?.suspended ? "resume" : "suspend";
  const open = state.kind !== "closed";
  const status = state.kind === "unknown" || state.kind === "failed" ||
    state.kind === "missing" || state.kind === "inspecting" || state.kind === "saving" ? copy[state.kind] : "";

  useLayoutEffect(() => {
    if (state.kind === "confirm") confirmation.current?.focus({ preventScroll: true });
  }, [state.kind]);

  if (state.kind === "ended") return null;

  return <div className="org-report-controls">
    <div className="org-report-controls__actions">
      <button type="button" className="org-button" data-testid="report-review" aria-expanded={open}
        aria-controls={open ? panel : undefined} onClick={inspect}
        disabled={state.kind !== "closed" && state.kind !== "failed"}>
        {copy.review}
      </button>
    </div>
    {conflict && <p role={open ? undefined : "status"}>{copy.conflict}</p>}
    {open && <div id={panel} className="org-report-controls__body">
      {(prior || status) && <p role="status" aria-live="polite" aria-atomic="true">
        {prior && <span data-testid="report-state" data-suspended={prior.suspended ? "true" : "false"}>
          {prior.suspended ? copy.suspended : copy.active} · {copy.generation} {prior.generation}
        </span>}
        {status}
      </p>}
      {prior && <div ref={confirmation} tabIndex={-1} id={description} className="org-report-controls__context">
        <p><strong>{copy[action]} · {device.name} ({device.id})</strong></p>
        <p>{copy.effect}</p>
      </div>}
      {(state.kind === "ready" || state.kind === "confirm" || state.kind === "inspecting") &&
        <div className="org-report-controls__actions">
          {prior && <button type="button" className="org-button" disabled={state.kind !== "ready"}
            data-testid={`report-${action}`} aria-describedby={description} onClick={select}>{copy[action]}</button>}
          <button type="button" className="org-button" data-testid="report-cancel" onClick={cancel}>
            {copy.cancel}
          </button>
        </div>}
      {state.kind === "confirm" && <button type="button" className="org-button org-report-controls__confirm"
        data-testid="report-confirm" aria-describedby={description} onClick={confirm}>{copy.confirm[action]}</button>}
    </div>}
  </div>;
}

export function ReportControls({ session, snapshot, device, language, isCurrent, conflict, onVerified, onRefresh }: {
  session: ManagementSession; snapshot: DeviceSnapshot; device: ScopedDeviceRow; language: Language;
  isCurrent: () => boolean; conflict: boolean; onRefresh: ReportTarget["onRefresh"];
  onVerified: ReportTarget["onVerified"];
}) {
  const provider = useContext(ReportContext);
  if (!provider || provider.session !== session || !device.report ||
      snapshot.organizationId !== session.organization.id || snapshot.principalId !== session.principal.id ||
      snapshot.scopeRevision !== session.scopeRevision || !/^[a-f0-9]{32}$/.test(snapshot.scopeRevision)) return null;
  const { organizationId, scopeRevision } = snapshot;
  return <Review key={JSON.stringify([organizationId, scopeRevision, device.id, device.name,
    device.siteId, device.groupId, snapshot.checkedAt, snapshot.directorySyncedAt])}
    target={{ binding: { organizationId, deviceId: device.id, scopeRevision },
      detailSuspended: device.report.state === "suspended", isCurrent, onVerified, onRefresh,
      onEnded: provider.onEnded }}
    device={device} language={language} conflict={conflict} />;
}
