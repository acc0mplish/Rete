import type { PolicyAction, PolicyPreviewItem } from "./contracts.ts";
import { localDenialGap, localProjection, ruleSources } from "./policyRuleSources.ts";
import type { RuleSource, SourceFilter } from "./policyRuleSources.ts";

const sourceLabels: Readonly<Record<RuleSource, string>> = {
  organization: "조직",
  group: "그룹",
  device: "기기",
};

const localSourceLabels = { ...sourceLabels, local: "로컬" };

const projectionLabels: Readonly<Record<PolicyAction | "unknown", string>> = {
  deny: "거부",
  approval_required: "승인 필요",
  allow: "허용",
  unknown: "미확인",
};

const filterLabels: Readonly<Record<SourceFilter, string>> = {
  all: "전체",
  ...sourceLabels,
  multiple: "여러 출처",
  localDeny: "로컬 거부 차이",
};

export function PolicyRuleSourceFields({ item, viewOnly = false }: {
  readonly item: PolicyPreviewItem;
  readonly viewOnly?: boolean;
}) {
  return <>
    <dt>결정 출처</dt>
    <dd data-testid="policy-sources">
      {ruleSources(item).map((source) => sourceLabels[source]).join(" · ")}
    </dd>
    {!viewOnly && <PolicyLocalSourceFields item={item} />}
  </>;
}

function PolicyLocalSourceFields({ item }: { readonly item: PolicyPreviewItem }) {
  const projection = localProjection(item);

  return <>
    {localDenialGap(item) && <>
      <dt>로컬 거부 차이</dt>
      <dd data-testid="policy-local-gap">
        기기가 로컬 거부를 보고했습니다. 초안 예상값은 {item.proposed === "allow" ? "허용" : "승인 필요"}입니다.
      </dd>
    </>}
    <dt>로컬 반영 예상값</dt>
    <dd data-testid="policy-local-projection">{projectionLabels[projection?.action ?? "unknown"]}</dd>
    {projection && <>
      <dt>로컬 반영 결정 출처</dt>
      <dd data-testid="policy-local-sources">
        {projection.sources.map((source) => localSourceLabels[source]).join(" · ")}
      </dd>
    </>}
  </>;
}

export function PolicySourceFilter({ items, viewOnly = false, value, onChange }: {
  readonly items: readonly PolicyPreviewItem[];
  readonly viewOnly?: boolean;
  readonly value: SourceFilter;
  readonly onChange: (value: SourceFilter) => void;
}) {
  return <>
    <p>초안은 거부, 승인 필요, 허용 순으로 우선하며, 여러 출처가 함께 예상값을 결정할 수 있습니다.</p>
    {!viewOnly && <PolicyLocalSourceSummary items={items} />}
    <label className="rm-policy-results-filter">
      결정 출처 필터
      <select data-testid="policy-source-filter" value={value} onChange={(event) =>
        onChange(event.currentTarget.value as SourceFilter)
      }>
        {Object.entries(filterLabels).filter(([option]) => !viewOnly || option !== "localDeny").map(([option, label]) =>
          <option key={option} value={option}>{label}</option>
        )}
      </select>
    </label>
  </>;
}

function PolicyLocalSourceSummary({ items }: { readonly items: readonly PolicyPreviewItem[] }) {
  const localGapCount = items.filter(localDenialGap).length;
  const projectionCounts = { deny: 0, approval_required: 0, allow: 0, unknown: 0 };
  for (const item of items) {
    projectionCounts[localProjection(item)?.action ?? "unknown"]++;
  }

  return <>
    <p>
      전체에서 로컬 거부 차이 {localGapCount}대.
      기기 보고와 초안을 대조한 결과이며, 실제 집행 여부, 실행 가능 여부, 차이의 원인은 확인할 수 없습니다.
    </p>
    <p data-testid="policy-local-summary">
      전체 로컬 반영 예상값 {Object.entries(projectionCounts).map(([action, count]) =>
        `${projectionLabels[action as keyof typeof projectionLabels]} ${count}대`,
      ).join(" · ")}.
    </p>
    <p>보고된 로컬 설정이 유지된다고 가정합니다. 실제 정책 집행 여부와 기기 권한 상태는 판단할 수 없습니다.</p>
  </>;
}
