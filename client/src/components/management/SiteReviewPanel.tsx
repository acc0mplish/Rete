import { useId, useLayoutEffect, useRef } from "react";
import type { Option, SiteReviewAccess } from "./contracts.ts";
import { reviewStageLabel } from "./reviewStageLabel.ts";
import { useSiteReview } from "./useSiteReview.ts";
import type { SiteReviewState } from "./useSiteReview.ts";
import "./siteReview.css";
import "./reviewHistory.css";

const numbers = new Intl.NumberFormat("ko-KR");
const timestamps = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", dateStyle: "medium", timeStyle: "short",
});

function ReviewTime({ value }: { readonly value: string }) {
  return <time dateTime={value} title={value}>{timestamps.format(new Date(value))} (KST)</time>;
}

export function SiteReviewContent({ state, onAcknowledge, onClaim, onReload }: {
  readonly state: SiteReviewState;
  readonly onAcknowledge: () => void;
  readonly onClaim: () => void;
  readonly onReload: () => void;
}) {
  if (state.kind === "loading" || state.kind === "saving") {
    return <p role="status">{state.kind === "loading" ? "사업장 전체 진단을 조회 중입니다." : "진단 상태를 저장 중입니다."}</p>;
  }
  if (state.kind === "error") {
    if (state.status === 401 || state.status === 403) return null;
    const message = state.status === 409 ? "진단 상태가 변경되었습니다."
      : state.status === 404 ? "현재 사업장 전체 진단을 찾을 수 없습니다."
      : "진단 상태를 확인하지 못했습니다.";
    return <>
      <p role="alert">{message} 다시 조회해 주세요.</p>
      <button type="button" data-testid="reload-site-review" onClick={onReload}>다시 조회</button>
    </>;
  }
  const { review } = state;
  const { history } = review;
  return <>
    <p role="status">{review.cause === "collection-outage" ? "수집 장애" : "보고 지연"} · 영향 기기 {numbers.format(review.affected)}대</p>
    <dl>
      <dt>확인자</dt><dd>{review.acknowledgedBy ?? "미확인"}{review.acknowledgedAt && <> · <ReviewTime value={review.acknowledgedAt} /></>}</dd>
      <dt>담당자</dt><dd>{review.owner ?? "미지정"}{review.claimedAt && <> · <ReviewTime value={review.claimedAt} /></>}</dd>
    </dl>
    {history === null && <p>공유 관측 기록 없음</p>}
    {history && (
      <div className="rm-review-history" data-testid="review-history">
        <p>최근 공유 관측 이력</p>
        <dl>
          <dt>{reviewStageLabel("observedAt")}</dt>
          <dd><ReviewTime value={history.observedAt} /></dd>
          {history.reviewAt !== null && <>
            <dt>{reviewStageLabel("reviewAt")}</dt>
            <dd><ReviewTime value={history.reviewAt} /></dd>
          </>}
          {history.priorityAt !== null && <>
            <dt>{reviewStageLabel("priorityAt")}</dt>
            <dd><ReviewTime value={history.priorityAt} /></dd>
          </>}
        </dl>
      </div>
    )}
    {review.acknowledgedBy === null && (
      <button type="button" data-testid="acknowledge-site" onClick={onAcknowledge}>진단 확인</button>
    )}
    {review.acknowledgedBy !== null && review.owner === null && (
      <button type="button" data-testid="claim-site" onClick={onClaim}>담당 인수</button>
    )}
  </>;
}

export function SiteReviewPanel({ site, id, access }: {
  readonly site: Option;
  readonly id: string;
  readonly access: SiteReviewAccess;
}) {
  const { state, reload, submit } = useSiteReview(site.id, access);
  const panel = useRef<HTMLElement>(null);
  const heading = useId();
  useLayoutEffect(() => { panel.current?.focus(); }, []);
  function act(action: () => void) {
    panel.current?.focus();
    action();
  }
  return (
    <section className="rm-site-review" data-testid="site-review" id={id} ref={panel} tabIndex={-1}
      aria-labelledby={heading}>
      <h3 id={heading}>{site.label} 전체 진단</h3>
      <p>검색 조건과 무관한 사업장 전체 집계입니다.</p>
      <SiteReviewContent state={state} onReload={() => act(reload)}
        onAcknowledge={() => act(() => submit("acknowledge"))}
        onClaim={() => act(() => submit("claim"))} />
    </section>
  );
}
