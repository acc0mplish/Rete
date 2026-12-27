import type { DeviceRow, PolicyAction, PolicyPreview } from "./contracts.ts";
import "./policyPreviewResults.css";

const actionLabels: Readonly<Record<PolicyAction, string>> = {
  deny: "거부",
  approval_required: "승인 필요",
  allow: "허용",
};

function groupLabelKey(row: DeviceRow) {
  return JSON.stringify([row.site.label, row.group?.label]);
}

export function PolicyPreviewResults({ preview, rows }: {
  readonly preview: PolicyPreview;
  readonly rows: readonly DeviceRow[];
}) {
  const { items } = preview;
  if (rows.length !== items.length || rows.some((row, index) =>
    row.id !== items[index].id || (row.group?.id ?? null) !== items[index].groupId
  )) {
    return <p role="status">현재 선택과 미리보기 결과가 일치하지 않습니다. 다시 조회해 주세요.</p>;
  }

  const counts: Record<PolicyAction, number> = { deny: 0, approval_required: 0, allow: 0 };
  let conflicts = 0;
  let matches = 0;
  let differences = 0;
  for (const item of items) {
    counts[item.proposed]++;
    if (item.conflict) conflicts++;
    if (item.observation) {
      if (item.proposed === item.effective) matches++;
      else differences++;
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

  return <section className="rm-policy-results" aria-label="정책 미리보기 결과" data-testid="policy-results">
    <h4>정책 미리보기 결과</h4>
    <p>정책 초안은 저장·발행되지 않습니다.</p>
    <p role="status">
      전체 {items.length}대 · 거부 {counts.deny}대 · 승인 필요 {counts.approval_required}대 · 허용 {counts.allow}대 · 충돌 {conflicts}대
    </p>
    <p aria-label="초안 비교 요약">
      초안 대비 일치 {matches}대 · 차이 {differences}대 · 미확인 {items.length - matches - differences}대
    </p>
    {matches + differences > 0 && <p>기기 보고 기준으로 대조합니다. 실제 적용 여부와 인증 여부는 확인할 수 없습니다.</p>}
    <ul className="rm-policy-results-list">
      {rows.map((row, index) => {
        const item = items[index];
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
            {!item.observation && <>
              <dt>로컬 정책</dt><dd>미확인</dd>
              <dt>실제 적용</dt><dd>미확인</dd>
            </>}
          </dl>
          {item.observation && <dl className="rm-policy-observation" data-testid="policy-observation">
            <dt>기기 보고 로컬 정책</dt><dd>{item.local === "unknown" ? "미확인" : actionLabels[item.local]}</dd>
            <dt>기기 보고 유효값</dt><dd>{item.effective === "unknown" ? "미확인" : actionLabels[item.effective]}</dd>
            <dt>정책 버전</dt><dd>{item.observation.version}</dd>
            <dt>서버 수신 시각</dt><dd><time dateTime={item.observation.receivedAt}>{item.observation.receivedAt}</time></dd>
            <dt>초안 대비</dt><dd data-testid="policy-comparison">{item.proposed === item.effective ? "일치" : "차이"}</dd>
          </dl>}
        </li>;
      })}
    </ul>
  </section>;
}
