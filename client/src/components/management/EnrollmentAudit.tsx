import { useId, useState } from "react";
import type { EnrollmentAuditAction, EnrollmentAuditItem, InventoryError, ManagementSession } from "./contracts.ts";
import {
  EMPTY_AUDIT_FILTERS, useEnrollmentAudit,
  type EnrollmentAuditFilters, type EnrollmentAuditReader,
} from "./useEnrollmentAudit.ts";
import { readRecovery } from "./readRecovery.ts";
import { useImeForm } from "./useImeForm.ts";
import "./onboarding.css";
import "./enrollmentAudit.css";

const ACTION_LABELS: Record<EnrollmentAuditAction, string> = {
  approve: "승인",
  revoke: "철회",
  invalidate: "무효화",
};
const ACTIONS: readonly EnrollmentAuditAction[] = ["approve", "revoke", "invalidate"];

interface EnrollmentAuditProps {
  readonly inventory: EnrollmentAuditReader;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
}

export function EnrollmentAuditRow({ row, site }: { row: EnrollmentAuditItem; site: string }) {
  return (
    <li className="onboarding-row" data-testid="enrollment-audit-row">
      <strong>{ACTION_LABELS[row.action]}</strong>
      <div>기기 ID {row.id}</div>
      <div>사업장 {site}</div>
      <div>주체 {row.action === "invalidate" ? "시스템" : `관리자 ID ${row.actor}`}</div>
      <time dateTime={row.recordedAt}>{row.recordedAt}</time>
      <div>지문 끝 12자리 <code>{row.fingerprintSuffix}</code></div>
    </li>
  );
}

function EnrollmentAuditList({ inventory, session, onAccessError }: EnrollmentAuditProps) {
  const imeForm = useImeForm();
  const [draft, setDraft] = useState(EMPTY_AUDIT_FILTERS);
  const [editing, setEditing] = useState(false);
  const { page, failure, apply, previous, next, pageNumber, first } =
    useEnrollmentAudit(inventory, session, onAccessError, editing);

  const sites = new Map(session.scope.sites.map(({ id, label }) => [id, label.trim() ? `${label.trim()} (${id})` : id]));
  const expired = failure?.code === "cursor-expired";
  const invalid = failure?.code === "invalid-query";

  function edit(changes: Partial<EnrollmentAuditFilters>) {
    setDraft(current => ({ ...current, ...changes }));
    setEditing(true);
  }
  function submit(filters: EnrollmentAuditFilters) {
    setDraft(filters);
    setEditing(false);
    apply(filters);
  }

  return (
    <div className="onboarding-list enrollment-audit-list">
      <p>지문은 끝 12자리만 표시합니다. 이 화면에서 원문 지문을 대조할 수 없습니다.</p>
      <form className="onboarding-filters" {...imeForm} onSubmit={event => { event.preventDefault(); submit(draft); }}>
        <label>
          기기 ID (완전 일치)
          <input type="search" value={draft.device} onChange={event => edit({ device: event.target.value })}
            maxLength={64} pattern={"[A-Za-z0-9_\\-]{1,64}"} data-testid="enrollment-audit-device" />
        </label>
        <label>
          사업장
          <select value={draft.site ?? ""} onChange={event => edit({ site: event.target.value || null })}
            data-testid="enrollment-audit-site">
            <option value="">전체 사업장</option>
            {Array.from(sites, ([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label>
          동작
          <select value={draft.action ?? ""} onChange={event => {
            const value = event.currentTarget.value;
            edit({ action: ACTIONS.find(action => action === value) ?? null });
          }} data-testid="enrollment-audit-action">
            <option value="">전체 동작</option>
            {ACTIONS.map(action => <option key={action} value={action}>{ACTION_LABELS[action]}</option>)}
          </select>
        </label>
        <div className="onboarding-actions">
          <button className="org-button" type="submit" data-testid="enrollment-audit-apply">적용</button>
          <button className="org-button" type="button" data-testid="enrollment-audit-reset"
            onClick={() => submit(EMPTY_AUDIT_FILTERS)}>초기화</button>
        </div>
      </form>

      {editing ? <p role="status">변경한 조건을 적용해 주세요.</p> : failure ? (
        <div role="alert">
          <p>{expired ? "이력 페이지가 만료되었습니다." : invalid
            ? "조회 조건을 확인해 주세요." : "사전 승인 변경 이력을 조회할 수 없습니다."}</p>
          <p>{readRecovery(failure.code, expired)}</p>
          {!invalid && <button className="org-button" type="button"
            data-testid={expired ? "enrollment-audit-first" : undefined} onClick={first}>
            {expired ? "첫 페이지로 돌아가기" : "다시 시도"}
          </button>}
        </div>
      ) : (
        <p role="status">
          {page ? `총 ${page.total}건 · ${pageNumber}페이지` : "사전 승인 변경 이력을 불러오는 중입니다."}
          {page?.total === 0 && " · 조건에 맞는 이력이 없습니다."}
        </p>
      )}

      {page && page.items.length > 0 && (
        <ul className="onboarding-rows">
          {page.items.map(row => <EnrollmentAuditRow key={row.eventId} row={row} site={sites.get(row.siteId) ?? row.siteId} />)}
        </ul>
      )}

      <nav className="onboarding-actions" aria-label="사전 승인 변경 이력 페이지">
        <button type="button" className="org-button" data-testid="enrollment-audit-prev"
          aria-disabled={!page || pageNumber === 1} onClick={previous}>이전</button>
        <button type="button" className="org-button" data-testid="enrollment-audit-next"
          aria-disabled={!page?.nextCursor} onClick={next}>다음</button>
      </nav>
    </div>
  );
}

export function EnrollmentAudit(props: EnrollmentAuditProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { inventory, session } = props;
  if (session.enrollmentAuditSupported !== true || session.principal.role !== "admin" ||
      !session.permissions.organization || !inventory.listEnrollmentAudit) return null;

  return (
    <section className="org-card onboarding-queue" aria-label="사전 승인 변경 이력">
      <button className="org-button" type="button" data-testid="enrollment-audit-toggle"
        aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
        사전 승인 변경 이력
      </button>
      <div id={id} hidden={!open}>
        {open && <EnrollmentAuditList {...props} />}
      </div>
    </section>
  );
}
