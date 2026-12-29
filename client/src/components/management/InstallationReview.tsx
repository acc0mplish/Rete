import { AssetEvidence } from "./AssetEvidence.tsx";
import type { AssetLookup } from "./contracts.ts";
import { reviewInstallation } from "../../../management/installationReview.ts";
import { reviewRetirement } from "../../../management/retirementReview.ts";
import { RetirementTimeline } from "./RetirementTimeline.tsx";
import "./installationReview.css";

export function InstallationReview({ data, expected, timelineLanguage = "ko", testRetirementEvidence }: {
  readonly data: AssetLookup;
  readonly expected: number | null;
  readonly timelineLanguage?: "ko" | "en";
  readonly testRetirementEvidence?: unknown;
}) {
  const { record, asOf } = data;
  const review = reviewInstallation(record, asOf, expected);
  const timeline = reviewRetirement(data, expected, testRetirementEvidence);
  return (
    <div className="asset-lookup-result onboarding-row installation-review" data-testid="asset-lookup-result" lang="ko">
      <strong>설치 등록부 · {review.installation}</strong>
      <dl>
        <dt>설치본 ID</dt><dd><bdi className="org-mono">{data.id}</bdi></dd>
        <dt>조회 기준 시각</dt><dd><time dateTime={asOf}>{asOf.replace("T", " ").replace("Z", " UTC")}</time></dd>
        {record && <><dt>사업장 ID</dt><dd><bdi>{record.siteId}</bdi></dd></>}
        {record && record.kind !== "retired" && <><dt>표시 이름</dt><dd><bdi>{record.name}</bdi></dd></>}
        <dt>등록 세대</dt><dd>{review.generation ?? "미확인"}</dd>
        <AssetEvidence record={record} asOf={asOf} lookup />
        {review.comparison !== null && <>
          <dt>기대 세대 대조 ({expected})</dt><dd>{review.comparison}</dd>
        </>}
      </dl>
      {record?.kind === "planned" && <p>설치 예정 자산은 등록 대수에 포함되지 않습니다.</p>}
      {record?.kind === "retired" && <p>퇴역 기록이 보존되어 있습니다.</p>}
      {review.warnings.map(warning => <p key={warning} className="org-notice org-notice--warn">{warning}</p>)}
      <p>실물 상태, 분실·폐기 여부 및 새 작업 허용 여부는 이 조회에서 확인할 수 없습니다.</p>
      {(timeline.kind !== "unknown" || testRetirementEvidence !== undefined) &&
        <RetirementTimeline review={timeline} language={timelineLanguage} />}
      <div>
        <strong>후속 확인</strong>
        <ul>{review.actions.map(action => <li key={action}>{action}</li>)}</ul>
      </div>
    </div>
  );
}
