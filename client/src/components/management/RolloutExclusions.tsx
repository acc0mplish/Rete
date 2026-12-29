import { useId, useState } from "react";
import { REASONS } from "./RolloutRows.tsx";
import type { ExclusionRow } from "./rolloutExclusions.ts";

const PAGE_SIZE = 10;
const FILTERS = {
  all: "전체",
  candidate: "후보 조건 충족",
  same: "제외 사유 유지",
  different: "제외 사유 변경",
  generation: "등록 세대 변경",
} satisfies Record<"all" | ExclusionRow["kind"], string>;
type Filter = keyof typeof FILTERS;

export function RolloutExclusions({ rows }: { rows: ExclusionRow[] }) {
  const heading = useId();
  const [filter, setFilter] = useState<Filter>("all");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const counts = { all: rows.length, candidate: 0, same: 0, different: 0, generation: 0 };
  for (const row of rows) counts[row.kind]++;
  const matched = filter === "all" ? rows : rows.filter(row => row.kind === filter);
  const visible = matched.slice(0, limit);

  return <section className="rm-rollout-exclusions" aria-labelledby={heading} data-testid="rollout-exclusions">
    <h4 id={heading}>최초 제외 기기 재점검</h4>
    <p>후보 조건을 충족해도 기존 후보에 자동으로 추가하지 않습니다. 재점검 결과는 새 보고, 설치 성공 또는 복구를 보장하지 않습니다.</p>
    <label>재점검 결과
      <select data-testid="rollout-exclusions-filter" value={filter} onChange={event => {
        setFilter(event.currentTarget.value as Filter);
        setLimit(PAGE_SIZE);
      }}>
        {(Object.keys(FILTERS) as Filter[]).map(value =>
          <option key={value} value={value}>{FILTERS[value]} {counts[value]}대</option>,
        )}
      </select>
    </label>
    <p role="status" aria-atomic="true">일치 {matched.length}대 · 표시 {visible.length}대
      {matched.length === 0 && " · 조건에 맞는 기기가 없습니다."}
    </p>
    {visible.length > 0 && <ul aria-label="최초 제외 기기">
      {visible.map(row => <li key={row.id} data-testid="rollout-exclusions-row" data-device-id={row.id}>
        <dl>
          <dt>기기 ID</dt><dd><code>{row.id}</code></dd>
          <dt>기준 등록 세대</dt><dd>{row.generation}</dd>
          <dt>이전 제외 사유</dt><dd>{REASONS[row.before]}</dd>
          <dt>현재 결과</dt><dd>{row.after === null ? FILTERS[row.kind] : REASONS[row.after]}</dd>
        </dl>
      </li>)}
    </ul>}
    {visible.length < matched.length && <button type="button" data-testid="rollout-exclusions-more"
      onClick={() => setLimit(value => value + PAGE_SIZE)}>더 보기</button>}
  </section>;
}
