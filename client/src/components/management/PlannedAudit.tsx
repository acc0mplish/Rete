import { useId } from "react";
import type { InventoryError, ManagementSession, OnboardingItem } from "./contracts.ts";
import { ApprovalList } from "./DeviceApprovalHistory.tsx";
import { canReadPlannedAudit } from "./plannedAuditAccess.ts";
import type { EnrollmentAuditReader } from "./useEnrollmentAudit.ts";

interface PlannedAuditProps {
  readonly inventory: EnrollmentAuditReader;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
  readonly row: OnboardingItem;
  readonly open: boolean;
  readonly onToggle: () => void;
}

export function PlannedAudit({ inventory, session, onAccessError, row, open, onToggle }: PlannedAuditProps) {
  const panelId = useId();
  if (!canReadPlannedAudit(inventory, session, row)) return null;

  return (
    <>
      <button className="org-button" type="button" data-testid="planned-audit-toggle"
        aria-expanded={open} aria-controls={panelId} onClick={onToggle}>
        기기 사전 승인 내역
      </button>
      <div id={panelId} hidden={!open} data-testid={open ? "planned-audit-panel" : undefined}>
        {open && (
          <ApprovalList
            key={JSON.stringify([row.id, row.siteId, session.organization.id, session.principal.id, session.scopeRevision])}
            id={row.id} siteId={row.siteId} inventory={inventory} session={session} onAccessError={onAccessError}
          />
        )}
      </div>
    </>
  );
}
