import { useId } from "react";
import type { RetirementReview } from "../../../management/retirementReview.ts";
import "./retirementTimeline.css";

const copy = {
  ko: {
    heading: "확인된 설치본 상태 이력",
    unknown: "확인된 상태 이력 없음",
    registry: "등록부 퇴역",
    pending: "현장 확인 대기 중입니다.",
    limits: "현재 실물 상태와 접근 가능 여부는 미확인입니다.",
    states: {
      installed: "현장 확인 기록", paused: "관리 정지", lost: "분실 기록",
      "awaiting-physical-check": "회수 대기", disposed: "폐기 기록",
      unmanaged: "관리 해제", removed: "제거 기록", retired: "퇴역 기록",
    },
  },
  en: {
    heading: "Confirmed installation history",
    unknown: "No confirmed status history",
    registry: "Registry retirement",
    pending: "Awaiting on-site verification.",
    limits: "Current physical condition and access availability are unknown.",
    states: {
      installed: "On-site verification recorded", paused: "Management paused", lost: "Reported lost",
      "awaiting-physical-check": "Pending recovery", disposed: "Disposal recorded",
      unmanaged: "Unmanaged", removed: "Removal recorded", retired: "Retirement recorded",
    },
  },
} as const;

export function RetirementTimeline({ review, language }: {
  readonly review: RetirementReview;
  readonly language: keyof typeof copy;
}) {
  const heading = useId();
  const labels = copy[language];
  return (
    <section className="retirement-timeline" data-testid="retirement-timeline" lang={language} aria-labelledby={heading}>
      <strong id={heading}>{labels.heading}</strong>
      {review.kind === "unknown" && <p>{labels.unknown}</p>}
      {review.kind === "registry" && (
        <ol>
          <li><span>{labels.registry}</span>
            <time dateTime={review.retiredAt}>{review.retiredAt.replace("T", " ").replace("Z", " UTC")}</time>
          </li>
        </ol>
      )}
      {review.kind === "fixture" && (
        <>
          <ol>{review.entries.map(entry => <li key={entry.revision}>{labels.states[entry.state]}</li>)}</ol>
          {review.entries[0]?.state === "awaiting-physical-check" && <p>{labels.pending}</p>}
        </>
      )}
      <p>{labels.limits}</p>
    </section>
  );
}
