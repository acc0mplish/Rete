import { useId, useState } from "react";
import type { DeviceId, InventoryError, ManagementSession, OnboardingStage } from "./contracts.ts";
import { EnrollmentReviewPanel } from "./EnrollmentReviewPanel.tsx";
import { canReviewEnrollment, useOnboardingQueue } from "./useOnboardingQueue.ts";
import type { OnboardingReader } from "./useOnboardingQueue.ts";
import "./onboarding.css";

const STAGE_LABELS: Record<OnboardingStage, string> = {
  planned: "설치 예정",
  awaiting: "첫 보고 대기",
  suspended: "보고 정지",
};
const STAGES: readonly OnboardingStage[] = ["planned", "awaiting", "suspended"];

interface OnboardingQueueProps {
  readonly inventory: OnboardingReader;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
}

function OnboardingList({ inventory, session, onAccessError }: OnboardingQueueProps) {
  const [selection, setSelection] = useState<DeviceId | null>(null);
  const reviewContent = useId();
  const [q, setQuery] = useState("");
  const [site, setSite] = useState("");
  const [stage, setStage] = useState<OnboardingStage | null>(null);
  const { page, failure, filters, pageNumber, apply, reset, first, previous, next } =
    useOnboardingQueue(inventory, session, onAccessError);
  const sites = new Map(session.scope.sites.map(option => [option.id, option.label.trim() || option.id]));
  const dirty = q !== filters.q || (site || null) !== filters.site || stage !== filters.stage;
  const expired = failure?.code === "cursor-expired";

  return (
    <div className="onboarding-list">
      <form className="onboarding-filters" onSubmit={event => {
        event.preventDefault();
        setSelection(null);
        apply({ q, site: site || null, stage });
      }}>
        <label>
          기기 ID
          <input type="search" value={q} onChange={event => { setSelection(null); setQuery(event.target.value); }}
            maxLength={64} pattern={"[A-Za-z0-9_\\-]{1,64}"} title="영문, 숫자, 밑줄, 하이픈을 사용할 수 있습니다."
            data-testid="onboarding-search" />
        </label>
        <label>
          사업장
          <select value={site} onChange={event => { setSelection(null); setSite(event.target.value); }} data-testid="onboarding-site">
            <option value="">전체 사업장</option>
            {Array.from(sites, ([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label>
          단계
          <select value={stage ?? ""} onChange={event => {
            setSelection(null);
            const value = event.currentTarget.value;
            setStage(STAGES.find(option => option === value) ?? null);
          }} data-testid="onboarding-stage">
            <option value="">전체 단계</option>
            {STAGES.map(value => <option key={value} value={value}>{STAGE_LABELS[value]}</option>)}
          </select>
        </label>
        <div className="onboarding-actions">
          <button className="org-button" type="submit" data-testid="onboarding-apply">적용</button>
          <button className="org-button" type="button" data-testid="onboarding-reset" onClick={() => {
            setSelection(null);
            setQuery("");
            setSite("");
            setStage(null);
            reset();
          }}>초기화</button>
        </div>
      </form>

      {dirty ? <p role="status">변경한 조건을 적용해 주세요.</p> : failure ? (
        <div role="alert">
          <p>{expired ? "목록 페이지가 만료되었습니다." : "등록·첫 보고 대기 목록을 조회할 수 없습니다."}</p>
          <button className="org-button" type="button" data-testid={expired ? "onboarding-first" : undefined}
            onClick={() => { setSelection(null); first(); }}>
            {expired ? "첫 페이지로 돌아가기" : "다시 시도"}
          </button>
        </div>
      ) : (
        <p role="status">
          {page ? `총 ${page.total}대 · ${pageNumber}페이지` : "등록·첫 보고 대기 목록을 불러오는 중입니다."}
          {page?.items.length === 0 && " · 조건에 맞는 기기가 없습니다."}
        </p>
      )}

      {!dirty && page && page.items.length > 0 && (
        <ul className="onboarding-rows">
          {page.items.map(row => (
            <li key={row.id} className="onboarding-row" data-testid="onboarding-row">
              <strong>{row.name}</strong>
              <div>기기 ID {row.id}</div>
              <div>사업장 {sites.get(row.siteId)}</div>
              <div>{STAGE_LABELS[row.stage]} · {row.generation === null ? "미등록" : `등록 ${row.generation}세대`}</div>
              <div>수집 장애 {row.collectionOutage ? "있음" : "없음"}</div>
              {canReviewEnrollment(inventory, session, row) && <>
                <button type="button" className="org-button" data-testid="enrollment-toggle"
                  aria-expanded={selection === row.id} aria-controls={reviewContent + row.id}
                  onClick={() => setSelection(selection === row.id ? null : row.id)}>
                  공개키 사전 승인 {selection === row.id ? "접기" : "펼치기"}
                </button>
                <div id={reviewContent + row.id} hidden={selection !== row.id}>
                  {selection === row.id && <EnrollmentReviewPanel
                    key={JSON.stringify([session.organization.id, session.principal.id, session.scopeRevision, row.siteId])}
                    inventory={inventory} session={session} row={row} onAccessError={onAccessError} />}
                </div>
              </>}
              {row.stage === "suspended" && <div>보고를 재개할 때까지 보고를 수신할 수 없습니다.</div>}
            </li>
          ))}
        </ul>
      )}

      <nav className="onboarding-actions" aria-label="등록·첫 보고 대기 페이지">
        <button type="button" className="org-button" data-testid="onboarding-prev"
          aria-disabled={dirty || !page || pageNumber === 1} onClick={() => { if (!dirty && page && pageNumber > 1) { setSelection(null); previous(); } }}>이전</button>
        <button type="button" className="org-button" data-testid="onboarding-next"
          aria-disabled={dirty || !page?.nextCursor} onClick={() => { if (!dirty && page?.nextCursor) { setSelection(null); next(); } }}>다음</button>
      </nav>
    </div>
  );
}

export function OnboardingQueue(props: OnboardingQueueProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!props.inventory.listOnboarding || props.session.principal.role !== "admin" ||
      !props.session.permissions.organization) return null;
  return (
    <section className="org-card onboarding-queue" aria-label="등록·첫 보고 대기">
      <button className="org-button" type="button" data-testid="onboarding-toggle"
        aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
        등록·첫 보고 대기
      </button>
      <div id={id} hidden={!open}>
        {open && <OnboardingList {...props} />}
      </div>
    </section>
  );
}
