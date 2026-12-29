import { useState } from "react";
import type { DeviceRow, PolicyAction, PolicyPreview, PolicyPreviewItem } from "./contracts.ts";
import { PolicyRuleSourceFields, PolicySourceFilter } from "./PolicyRuleSources.tsx";
import { matchesRuleSource, policyImpact, type PolicyImpact, type SourceFilter } from "./policyRuleSources.ts";
import "./policyPreviewResults.css";

const actionLabels: Readonly<Record<PolicyAction, string>> = {
  deny: "거부",
  approval_required: "승인 필요",
  allow: "허용",
};

function groupLabelKey(row: DeviceRow) {
  return JSON.stringify([row.site.label, row.group?.label]);
}

const impactLabels = {
  stricter: "제한 강화",
  looser: "제한 완화",
  unchanged: "동일",
  unverified: "미확인",
} as const satisfies Record<PolicyImpact, string>;

const filterLabels = {
  all: "전체",
  different: "차이",
  same: "일치",
  unknown: "미확인",
  conflict: "규칙 충돌",
  stricter: `로컬 반영 후 ${impactLabels.stricter}`,
  looser: `로컬 반영 후 ${impactLabels.looser}`,
  unchanged: `로컬 반영 후 ${impactLabels.unchanged}`,
  unverified: `로컬 반영 후 ${impactLabels.unverified}`,
} as const;

type ResultFilter = keyof typeof filterLabels;

function comparison(item: PolicyPreviewItem) {
  if (!item.observation) return "unknown";
  return item.proposed === item.effective ? "same" : "different";
}

export function filterPolicyResultRows(
  rows: readonly DeviceRow[],
  items: readonly PolicyPreviewItem[],
  filter: ResultFilter,
) {
  return rows.map((row, index) => ({ row, item: items[index] })).filter(({ item }) => {
    switch (filter) {
      case "all": return true;
      case "conflict": return item.conflict;
      case "different":
      case "same":
      case "unknown": return filter === comparison(item);
      default: return filter === policyImpact(item);
    }
  });
}

export function PolicyPreviewResults({ preview, rows }: {
  readonly preview: PolicyPreview;
  readonly rows: readonly DeviceRow[];
}) {
  const [selection, setSelection] = useState<{
    preview: PolicyPreview;
    filter: ResultFilter;
    sourceFilter: SourceFilter;
  }>({
    preview, filter: "all", sourceFilter: "all",
  });
  const filter = selection.preview === preview ? selection.filter : "all";
  const sourceFilter = selection.preview === preview ? selection.sourceFilter : "all";
  if (selection.preview !== preview) setSelection({ preview, filter, sourceFilter });

  const { items } = preview;
  const viewOnly = preview.module === "session.view-only";
  const compare = !viewOnly || items.some((item) => item.observation !== undefined);
  if (rows.length !== items.length || rows.some((row, index) =>
    row.id !== items[index].id || (row.group?.id ?? null) !== items[index].groupId
  )) {
    return <p role="status">현재 선택과 미리보기 결과가 일치하지 않습니다. 다시 조회해 주세요.</p>;
  }

  const counts: Record<PolicyAction, number> = { deny: 0, approval_required: 0, allow: 0 };
  let conflicts = 0;
  const comparisons = { same: 0, different: 0, unknown: 0 };
  const impacts: Record<PolicyImpact, number> = { stricter: 0, looser: 0, unchanged: 0, unverified: 0 };
  for (const item of items) {
    counts[item.proposed]++;
    if (item.conflict) conflicts++;
    if (compare) {
      comparisons[comparison(item)]++;
      impacts[policyImpact(item)]++;
    }
  }

  const sitesByGroupLabel = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.group) continue;
    const key = groupLabelKey(row);
    const sites = sitesByGroupLabel.get(key) ?? new Set<string>();
    sites.add(row.site.id);
    sitesByGroupLabel.set(key, sites);
  }

  const visibleRows = filterPolicyResultRows(rows, items, filter).filter(({ item }) =>
    matchesRuleSource(item, sourceFilter)
  );

  return <section className="rm-policy-results" aria-label="정책 미리보기 결과" data-testid="policy-results">
    <h4>정책 미리보기 결과</h4>
    {viewOnly && <p data-testid="policy-view-only-scope">
      보기 전용 세션 요청 초안은 현장 잠금 설정을 변경하지 않습니다.
      초안의 거부는 원격 입력 허용이나 보기 전용 강제 해제를 뜻하지 않습니다.
      기기 보고는 실제 정책 집행 여부를 증명하지 않으며, 보고가 없는 행은 로컬 설정, 유효값, 실제 적용 여부가 미확인입니다.
    </p>}
    <p>정책 초안은 저장·발행되지 않습니다.</p>
    <p role="status">
      전체 {items.length}대 · 거부 {counts.deny}대 · 승인 필요 {counts.approval_required}대 · 허용 {counts.allow}대 · 충돌 {conflicts}대
    </p>
    {compare && <>
      <p aria-label="초안 비교 요약">
        초안 대비 일치 {comparisons.same}대 · 차이 {comparisons.different}대 · 미확인 {comparisons.unknown}대
      </p>
      {comparisons.same + comparisons.different > 0 && <p>기기 보고 기준으로 대조합니다. 실제 적용 여부와 인증 여부는 확인할 수 없습니다.</p>}
      <p data-testid="policy-impact-summary" aria-label="로컬 반영 후 예상 영향 요약">
        로컬 반영 후 {impactLabels.stricter} {impacts.stricter}대 · {impactLabels.looser} {impacts.looser}대 · {impactLabels.unchanged} {impacts.unchanged}대 · {impactLabels.unverified} {impacts.unverified}대
      </p>
      <p>기존 로컬 설정을 유지한다고 가정해 마지막 기기 보고 유효값과 비교합니다. 실제 적용 여부는 확인할 수 없습니다.</p>
    </>}
    <label className="rm-policy-results-filter">
      {compare ? "초안·로컬 반영 결과 필터" : "초안 결과 필터"}
      <select data-testid="policy-result-filter" value={filter} onChange={(event) =>
        setSelection({ preview, filter: event.currentTarget.value as ResultFilter, sourceFilter })
      }>
        {Object.entries(filterLabels).filter(([value]) => compare || value === "all" || value === "conflict").map(([value, label]) =>
          <option key={value} value={value}>{label}</option>
        )}
      </select>
    </label>
    <PolicySourceFilter items={items} viewOnly={!compare} value={sourceFilter} onChange={(sourceFilter) =>
      setSelection({ preview, filter, sourceFilter })
    } />
    <p aria-live="polite">
      필터 결과 {visibleRows.length}대{visibleRows.length === 0 && " · 표시할 기기가 없습니다."}
    </p>
    {visibleRows.length > 0 && <ul className="rm-policy-results-list">
      {visibleRows.map(({ row, item }) => {
        const duplicateLabel = (sitesByGroupLabel.get(groupLabelKey(row))?.size ?? 0) > 1;
        const siteLabel = duplicateLabel ? `${row.site.label} (${row.site.id})` : row.site.label;
        return <li key={item.id} className="rm-policy-results-row" data-testid="policy-row">
          <dl>
            <dt>기기 ID</dt><dd>{item.id}</dd>
            <dt>등록 세대</dt><dd>{item.generation}</dd>
            <dt>사업장</dt><dd>{siteLabel}</dd>
            <dt>그룹</dt><dd>{row.group ? `${siteLabel} / ${row.group.label}` : "미지정"}</dd>
            <dt>조직 규칙</dt><dd>{actionLabels[item.organization]}</dd>
            <dt>그룹 규칙</dt><dd>{item.group === null ? "없음" : actionLabels[item.group]}</dd>
            <dt>기기 규칙</dt><dd>{item.device === null ? "없음" : actionLabels[item.device]}</dd>
            <dt>예상값</dt><dd data-testid="policy-proposed"><strong>{actionLabels[item.proposed]}</strong></dd>
            <dt>충돌</dt><dd>{item.conflict ? "있음" : "없음"}</dd>
            <PolicyRuleSourceFields item={item} viewOnly={!compare} />
            {compare && <><dt>기기 보고 유효값 대비</dt><dd data-testid="policy-impact">{impactLabels[policyImpact(item)]}</dd></>}
            {!item.observation && <>
              <dt>로컬 정책</dt><dd>미확인</dd>
              <dt>실제 적용</dt><dd>미확인</dd>
            </>}
          </dl>
          {compare && item.observation && <dl className="rm-policy-observation" data-testid="policy-observation">
            <dt>기기 보고 로컬 정책</dt><dd>{item.local === "unknown" ? "미확인" : actionLabels[item.local]}</dd>
            <dt>기기 보고 유효값</dt><dd>{item.effective === "unknown" ? "미확인" : actionLabels[item.effective]}</dd>
            <dt>정책 버전</dt><dd>{item.observation.version}</dd>
            <dt>서버 수신 시각</dt><dd><time dateTime={item.observation.receivedAt}>{item.observation.receivedAt}</time></dd>
            <dt>초안 대비</dt><dd data-testid="policy-comparison">{filterLabels[comparison(item)]}</dd>
          </dl>}
        </li>;
      })}
    </ul>}
  </section>;
}
