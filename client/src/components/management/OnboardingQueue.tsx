import { useId, useState } from "react";
import type {
  DeviceId, EnrollmentExceptionCommand, InventoryError, ManagementSession, OnboardingAge, OnboardingCollection, OnboardingItem,
  OnboardingException, OnboardingPage, OnboardingReview, OnboardingStage,
} from "./contracts.ts";
import { EnrollmentReviewPanel } from "./EnrollmentReviewPanel.tsx";
import { EnrollmentExceptionPanel } from "./EnrollmentExceptionPanel.tsx";
import { EnrollmentCodeSummaryPanel } from "./EnrollmentCodeSummaryPanel.tsx";
import { PlannedAudit } from "./PlannedAudit.tsx";
import { RegistryRecheck } from "./RegistryRecheck.tsx";
import {
  OnboardingExceptionCounts, OnboardingExceptionRow, OnboardingExceptionSelect, OnboardingOwnershipSelect,
  OnboardingReasonSelect,
} from "./OnboardingExceptions.tsx";
import {
  allowsOnboardingOwnership, canManageEnrollmentException, canReviewEnrollment, supportsOnboardingException,
  supportsOnboardingOwnership, supportsOnboardingReason, supportsOnboardingReview,
  useOnboardingQueue,
} from "./useOnboardingQueue.ts";
import { useImeForm } from "./useImeForm.ts";
import type { OnboardingReader } from "./useOnboardingQueue.ts";
import "./onboarding.css";

const STAGE_LABELS: Record<OnboardingStage, string> = {
  planned: "설치 예정",
  awaiting: "첫 보고 대기",
  suspended: "보고 정지",
};
const STAGES: readonly OnboardingStage[] = ["planned", "awaiting", "suspended"];
const COLLECTIONS: readonly OnboardingCollection[] = ["all", "outage", "unflagged"];
const COLLECTION_LABELS: Record<OnboardingCollection, string> = {
  all: "전체",
  outage: "장애 지정",
  unflagged: "장애 미지정",
};
const AGES: readonly OnboardingAge[] = ["all", "day", "unknown"];
const AGE_LABELS: Record<OnboardingAge, string> = {
  all: "전체",
  day: "24시간 이상",
  unknown: "시각 근거 미확인",
};
const REVIEWS: readonly OnboardingReview[] = ["all", "missing", "pending", "approved", "revoked"];
const REVIEW_LABELS: Record<OnboardingReview, string> = {
  all: "전체",
  missing: "후보 미설정",
  pending: "사전 승인 대기",
  approved: "사전 승인됨",
  revoked: "철회됨",
};
const EVENT_LABELS: Record<NonNullable<OnboardingItem["since"]>["kind"], string> = {
  registered: "등록",
  moved: "이동",
  replaced: "교체",
  reactivated: "재활성",
};

const seoulTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "long", timeStyle: "short", hourCycle: "h23", timeZone: "Asia/Seoul",
});

function OnboardingTime({ value }: { readonly value: string }) {
  return <time className="onboarding-time" dateTime={value}>{seoulTime.format(new Date(value))} KST</time>;
}

export function OnboardingAgeSummary({ asOf }: { readonly asOf: string }) {
  return (
    <div className="onboarding-age-summary">
      <p>서버 기준 시각 <OnboardingTime value={asOf} /></p>
      <p>현재 등록 이력의 이벤트 시각부터 계산합니다. 24시간은 조회 기준입니다.</p>
      <p>이 경과 시간만으로 연결 장애나 등록 실패를 판단할 수 없으며, 보고 정지 시간도 차감하지 않습니다.</p>
    </div>
  );
}

export function OnboardingWait({ since, asOf }: {
  readonly since: OnboardingItem["since"];
  readonly asOf: string;
}) {
  const minutes = since ? Math.floor((Date.parse(asOf) - Date.parse(since.recordedAt)) / 60_000) : NaN;
  if (!since || !Number.isFinite(minutes) || minutes < 0) {
    return <div data-testid="onboarding-wait">시각 근거 미확인</div>;
  }
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return (
    <div data-testid="onboarding-wait">
      현재 {EVENT_LABELS[since.kind]} 시각 <OnboardingTime value={since.recordedAt} />
      <div className="onboarding-elapsed">경과 <span>{days}일</span> <span>{hours}시간</span> <span>{minutes % 60}분</span></div>
    </div>
  );
}

export function OnboardingCountSummary({ page }: { readonly page: OnboardingPage | null }) {
  const counts = page?.counts;
  if (!counts) return null;
  return (
    <div className="onboarding-counts" data-testid="onboarding-counts">
      <p>검색어·사업장 기준 집계입니다. 단계·수집 장애·경과 시간·사전 승인 상태 조건 적용 전 전체 대수입니다.</p>
      <p>장애 미지정은 정상 작동을 보증하지 않습니다.</p>
      <ul className="onboarding-rows">
        {STAGES.map(stage => (
          <li key={stage} className="onboarding-row">
            <strong>{STAGE_LABELS[stage]}</strong>
            <div>{COLLECTION_LABELS.outage} {counts[stage].outage}대 · {COLLECTION_LABELS.unflagged} {counts[stage].unflagged}대</div>
          </li>
        ))}
      </ul>
    </div>
  );
}

interface OnboardingQueueProps {
  readonly inventory: OnboardingReader;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
  readonly onAssetAccessError?: (error: InventoryError) => void;
}

type OnboardingSelection =
  | { id: DeviceId; kind: "review" | "exception" }
  | { id: DeviceId; siteId: OnboardingItem["siteId"]; kind: "audit" | "registry" };

function OnboardingList({ inventory, session, onAccessError, onAssetAccessError, reviewSupported, exceptionSupported, reasonSupported, ownershipSupported }: OnboardingQueueProps & {
  readonly reviewSupported: boolean;
  readonly exceptionSupported: boolean;
  readonly reasonSupported: boolean;
  readonly ownershipSupported: boolean;
}) {
  const imeForm = useImeForm();
  const [selection, setSelection] = useState<OnboardingSelection | null>(null);
  const reviewContent = useId();
  const exceptionContent = useId();
  const [q, setQuery] = useState("");
  const [site, setSite] = useState("");
  const [stage, setStage] = useState<OnboardingStage | null>(null);
  const [collection, setCollection] = useState<OnboardingCollection>("all");
  const [age, setAge] = useState<OnboardingAge>("all");
  const [review, setReview] = useState<OnboardingReview>("all");
  const [exception, setException] = useState<OnboardingException | "">("");
  const [reason, setReason] = useState<NonNullable<EnrollmentExceptionCommand["reason"]> | "">("");
  const [ownership, setOwnership] = useState<NonNullable<OnboardingPage["ownership"]> | "">("");
  const { page, failure, filters, pageNumber, apply, reset, first, previous, next, discard, discarded } =
    useOnboardingQueue(inventory, session, onAccessError);
  const sites = new Map(session.scope.sites.map(option => [option.id, option.label.trim() || option.id]));
  const activeAge = stage === "awaiting" ? age : undefined;
  const activeReview = stage === "planned" && reviewSupported ? review : undefined;
  const showException = stage === "planned" && exceptionSupported;
  const activeException = showException ? exception || undefined : undefined;
  const showReason = reasonSupported && activeException !== undefined && activeException !== "none";
  const activeReason = showReason ? reason || undefined : undefined;
  const showOwnership = ownershipSupported && allowsOnboardingOwnership(activeException);
  const activeOwnership = showOwnership ? ownership || undefined : undefined;
  const dirty = discarded || q !== filters.q || (site || null) !== filters.site || stage !== filters.stage ||
    collection !== filters.collection || activeAge !== filters.age || activeReview !== filters.review ||
    activeException !== filters.exception || activeReason !== filters.reason || activeOwnership !== filters.ownership;
  const expired = failure?.code === "cursor-expired";
  const showLookups = selection === null || selection.kind === "audit" || selection.kind === "registry";

  function changeOwnership(value: typeof ownership) {
    if (value === ownership) return;
    setSelection(null);
    setOwnership(value);
    discard();
  }

  return (
    <div className="onboarding-list">
      <form className="onboarding-filters" {...imeForm} onSubmit={event => {
        event.preventDefault();
        setSelection(null);
        apply({
          q, site: site || null, stage, collection,
          ...(activeAge === undefined ? {} : { age: activeAge }),
          ...(activeReview === undefined ? {} : { review: activeReview }),
          ...(activeException === undefined ? {} : { exception: activeException }),
          ...(activeReason === undefined ? {} : { reason: activeReason }),
          ...(activeOwnership === undefined ? {} : { ownership: activeOwnership }),
        });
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
            const nextStage = STAGES.find(option => option === value) ?? null;
            setStage(nextStage);
            if (nextStage !== "awaiting") setAge("all");
            if (nextStage !== "planned") {
              setReview("all");
              setException("");
              setReason("");
              changeOwnership("");
            }
          }} data-testid="onboarding-stage">
            <option value="">전체 단계</option>
            {STAGES.map(value => <option key={value} value={value}>{STAGE_LABELS[value]}</option>)}
          </select>
        </label>
        <label>
          수집 장애
          <select value={collection} onChange={event => {
            setSelection(null);
            const value = event.currentTarget.value;
            setCollection(COLLECTIONS.find(option => option === value) ?? "all");
          }} data-testid="onboarding-collection">
            {COLLECTIONS.map(value => <option key={value} value={value}>{COLLECTION_LABELS[value]}</option>)}
          </select>
        </label>
        {stage === "awaiting" && <label>
          경과 시간
          <select value={age} onChange={event => {
            setSelection(null);
            const value = event.currentTarget.value;
            setAge(AGES.find(option => option === value) ?? "all");
          }} data-testid="onboarding-age">
            {AGES.map(value => <option key={value} value={value}>{AGE_LABELS[value]}</option>)}
          </select>
        </label>}
        {activeReview !== undefined && <label>
          사전 승인 상태
          <select value={review} onChange={event => {
            setSelection(null);
            const value = event.currentTarget.value;
            setReview(REVIEWS.find(option => option === value) ?? "all");
          }} data-testid="onboarding-review">
            {REVIEWS.map(value => <option key={value} value={value}>{REVIEW_LABELS[value]}</option>)}
          </select>
        </label>}
        {showException && <OnboardingExceptionSelect value={exception} onChange={value => {
          setSelection(null);
          setException(value);
          if (value === "" || value === "none") setReason("");
          if (!allowsOnboardingOwnership(value)) changeOwnership("");
        }} />}
        {showReason && <OnboardingReasonSelect value={reason} onChange={value => {
          setSelection(null);
          setReason(value);
        }} />}
        {showOwnership && <OnboardingOwnershipSelect value={ownership} onChange={changeOwnership} />}
        <div className="onboarding-actions">
          <button className="org-button" type="submit" data-testid="onboarding-apply">적용</button>
          <button className="org-button" type="button" data-testid="onboarding-reset" onClick={() => {
            setSelection(null);
            setQuery("");
            setSite("");
            setStage(null);
            setCollection("all");
            setAge("all");
            setReview("all");
            setException("");
            setReason("");
            setOwnership("");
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

      <OnboardingCountSummary page={dirty ? null : page} />
      {!dirty && filters.exception !== undefined && page?.exceptionCounts &&
        <OnboardingExceptionCounts counts={page.exceptionCounts} reason={filters.reason} ownership={filters.ownership} />}
      {!dirty && filters.age !== undefined && page?.asOf && <OnboardingAgeSummary asOf={page.asOf} />}
      {!dirty && filters.review !== undefined && page && (
        <p className="onboarding-review-note">상세에서 상태를 변경한 뒤 목록을 갱신하려면 적용을 다시 눌러 주세요.</p>
      )}
      {!dirty && !failure && !selection && page && filters.stage === "planned" &&
        filters.review !== undefined && reviewSupported && session.enrollmentCodeSupported === true &&
        session.enrollmentCodeSummarySupported === true && inventory.enrollmentCodeSummary &&
        page.items.some(row => row.stage === "planned" && row.generation === null && row.reviewState === "approved") &&
        <EnrollmentCodeSummaryPanel inventory={inventory} session={session} page={page} onAccessError={onAccessError} />}

      {!dirty && page && page.items.length > 0 && (
        <ul className="onboarding-rows">
          {page.items.map(row => {
            const reviewOpen = selection?.id === row.id && selection.kind === "review";
            const exceptionOpen = selection?.id === row.id && selection.kind === "exception";
            const auditOpen = selection?.kind === "audit" && selection.id === row.id && selection.siteId === row.siteId;
            const registryOpen = selection?.kind === "registry" && selection.id === row.id && selection.siteId === row.siteId;
            return (
              <li key={row.id} className="onboarding-row" data-testid="onboarding-row">
                <strong>{row.name}</strong>
                <div>기기 ID {row.id}</div>
                <div>사업장 {sites.get(row.siteId)}</div>
                <div>목록 조회 당시 · {STAGE_LABELS[row.stage]} · {row.generation === null ? "미등록" : `등록 ${row.generation}세대`}</div>
                <div>{COLLECTION_LABELS[row.collectionOutage ? "outage" : "unflagged"]}</div>
                {row.stage === "awaiting" && filters.age !== undefined && page.asOf &&
                  <OnboardingWait since={row.since} asOf={page.asOf} />}
                {row.reviewState !== undefined && (
                  <div data-testid="onboarding-review-state">조회 당시 사전 승인 상태 · {REVIEW_LABELS[row.reviewState]}</div>
                )}
                {filters.exception !== undefined && row.exception !== undefined &&
                  <OnboardingExceptionRow exception={row.exception} />}
                {showLookups && <PlannedAudit
                  inventory={inventory} session={session} onAccessError={onAccessError} row={row}
                  open={auditOpen}
                  onToggle={() => setSelection(auditOpen ? null : { id: row.id, siteId: row.siteId, kind: "audit" })} />}
                {showLookups && onAssetAccessError && <RegistryRecheck
                  inventory={inventory} session={session} onAccessError={onAssetAccessError} row={row}
                  open={registryOpen}
                  onToggle={() => setSelection(registryOpen ? null : { id: row.id, siteId: row.siteId, kind: "registry" })} />}
                {row.reviewState !== "missing" && canReviewEnrollment(inventory, session, row) && <>
                  <button type="button" className="org-button" data-testid="enrollment-toggle"
                    aria-expanded={reviewOpen} aria-controls={reviewContent + row.id}
                    onClick={() => setSelection(reviewOpen ? null : { id: row.id, kind: "review" })}>
                    공개키 사전 승인 {reviewOpen ? "접기" : "펼치기"}
                  </button>
                  <div id={reviewContent + row.id} hidden={!reviewOpen}>
                    {reviewOpen && <EnrollmentReviewPanel
                      key={JSON.stringify([session.organization.id, session.principal.id, session.scopeRevision, row.siteId])}
                      inventory={inventory} session={session} row={row} onAccessError={onAccessError} />}
                  </div>
                </>}
                {canManageEnrollmentException(inventory, session, row) && <>
                  <button type="button" className="org-button" data-testid="enrollment-exception-toggle"
                    aria-expanded={exceptionOpen} aria-controls={exceptionContent + row.id}
                    onClick={() => setSelection(exceptionOpen ? null : { id: row.id, kind: "exception" })}>
                    등록 예외 {exceptionOpen ? "접기" : "펼치기"}
                  </button>
                  <div id={exceptionContent + row.id} hidden={!exceptionOpen}>
                    {exceptionOpen && <EnrollmentExceptionPanel
                      key={JSON.stringify([session.organization.id, session.principal.id, session.scopeRevision, row.siteId])}
                      inventory={inventory} session={session} row={row} onAccessError={onAccessError} />}
                  </div>
                </>}
                {row.stage === "suspended" &&
                  <div>목록 조회 당시 보고가 정지된 상태였습니다. 보고를 재개할 때까지 보고를 수신할 수 없습니다.</div>}
              </li>
            );
          })}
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
  const reviewSupported = supportsOnboardingReview(props.inventory, props.session);
  const exceptionSupported = supportsOnboardingException(props.session);
  const reasonSupported = supportsOnboardingReason(props.session);
  const ownershipSupported = supportsOnboardingOwnership(props.session);
  const { organization, principal, scopeRevision } = props.session;
  return (
    <section className="org-card onboarding-queue" aria-label="등록·첫 보고 대기">
      <button className="org-button" type="button" data-testid="onboarding-toggle"
        aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
        등록·첫 보고 대기
      </button>
      <div id={id} hidden={!open}>
        {open && <OnboardingList
          key={JSON.stringify([organization.id, principal.id, scopeRevision, reviewSupported, exceptionSupported, reasonSupported, ownershipSupported])} {...props}
          reviewSupported={reviewSupported} exceptionSupported={exceptionSupported} reasonSupported={reasonSupported}
          ownershipSupported={ownershipSupported} />}
      </div>
    </section>
  );
}
