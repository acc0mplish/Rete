import { useId, useState } from "react";
import type { DeviceId, DeviceRecord, InventoryError, LoadState, ManagementSession } from "./contracts.ts";
import { EnrollmentAuditRow } from "./EnrollmentAudit.tsx";
import { readRecovery } from "./readRecovery.ts";
import { EMPTY_AUDIT_FILTERS, useEnrollmentAudit, type EnrollmentAuditReader } from "./useEnrollmentAudit.ts";
import "./deviceApprovalHistory.css";

interface ApprovalReaderProps {
  readonly id: DeviceId;
  readonly inventory: EnrollmentAuditReader;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
}

export function ApprovalList({ id, inventory, session, onAccessError, siteId }: ApprovalReaderProps & {
  readonly siteId?: string;
}) {
  const { page, failure, previous, next, pageNumber, first } = useEnrollmentAudit(
    inventory, session, onAccessError, false, { ...EMPTY_AUDIT_FILTERS, device: id, site: siteId ?? null },
  );
  const sites = new Map(session.scope.sites.map(({ id, label }) => [id, label.trim() ? `${label.trim()} (${id})` : id]));
  const expired = failure?.code === "cursor-expired";
  const planned = siteId !== undefined;

  return (
    <div className="onboarding-list device-approval-list">
      {planned ? (
        <p>기기 ID와 현재 사업장으로 조회한 이력입니다. 기록에는 설치 세대가 없어 현재 후보, 승인 효력, 등록 완료를 확인할 수 없습니다.</p>
      ) : (
        <p>기기 ID로 조회한 이력입니다. 승인 기록에는 설치 세대가 없어 어느 세대에 해당하는지 확인할 수 없습니다.</p>
      )}
      <p>지문은 끝 12자리만 표시합니다.</p>
      {failure ? (
        <div role="alert">
          <p>{expired ? "이력 페이지가 만료되었습니다." : "기기 사전 승인 내역을 조회할 수 없습니다."}</p>
          <p>{readRecovery(failure.code, expired, false)}</p>
          <button className="org-button" type="button" onClick={first}>
            {expired ? "첫 페이지로 돌아가기" : "다시 시도"}
          </button>
        </div>
      ) : (
        <p role="status">
          {page ? `총 ${page.total}건 · ${pageNumber}페이지` : "기기 사전 승인 내역을 불러오는 중입니다."}
          {page?.total === 0 && " · 조회 가능한 승인 내역이 없습니다."}
        </p>
      )}
      {page && page.items.length > 0 && (
        <ul className="onboarding-rows">
          {page.items.map(row => <EnrollmentAuditRow key={row.eventId} row={row} site={sites.get(row.siteId) ?? row.siteId} />)}
        </ul>
      )}
      <nav className="onboarding-actions" aria-label="기기 사전 승인 내역 페이지">
        <button className="org-button" type="button" data-testid={planned ? "planned-audit-prev" : "device-approval-prev"}
          aria-disabled={!page || pageNumber === 1} onClick={previous}>이전</button>
        <button className="org-button" type="button" data-testid={planned ? "planned-audit-next" : "device-approval-next"}
          aria-disabled={!page?.nextCursor} onClick={next}>다음</button>
      </nav>
    </div>
  );
}

function ApprovalDisclosure(props: ApprovalReaderProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <section className="org-card onboarding-queue" aria-label="기기 사전 승인 내역">
      <button className="org-button" type="button" data-testid="device-approval-toggle"
        aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(value => !value)}>
        기기 사전 승인 내역
      </button>
      <div id={panelId} hidden={!open}>{open && <ApprovalList {...props} />}</div>
    </section>
  );
}

export function DeviceApprovalHistory({ detail, checking, ...props }: ApprovalReaderProps & {
  readonly detail: LoadState<DeviceRecord>;
  readonly checking: boolean;
}) {
  const { id, inventory, session } = props;
  if (checking || detail.kind !== "ready" || detail.refreshing || detail.data.id !== id ||
      !detail.data.enrollment || session.principal.role !== "admin" || !session.permissions.organization ||
      session.enrollmentAuditSupported !== true || !inventory.listEnrollmentAudit ||
      !session.scope.sites.some(site => site.id === detail.data.site.id)) return null;

  return <ApprovalDisclosure key={JSON.stringify([id, detail.data.enrollment.generation])} {...props} />;
}
