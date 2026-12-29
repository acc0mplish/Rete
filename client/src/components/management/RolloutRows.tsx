import { useId, useState } from "react";
import { OS_LABELS } from "./contracts.ts";
import type { RolloutReason } from "./rolloutCandidates.ts";
import type { RolloutPlan } from "./rolloutPlan.ts";
import "./rolloutRows.css";

const PAGE_SIZE = 10;
const FILTERS = {
  all: "전체",
  pilot: "시험군",
  later: "후속",
  excluded: "제외",
};
export const REASONS = {
  suspended: "보고 정지",
  outage: "수집 장애",
  never: "첫 보고 대기",
  stale: "보고 지연",
  missing: "점검 누락",
  insufficient: "공간 부족",
  unknown: "공간 미확인",
  platform: "플랫폼 점검 항목 미충족",
  architecture: "보고 도구 아키텍처 미확인 또는 미지원",
  target: "목표 버전 미설정",
  met: "목표 버전 충족",
  source: "데스크톱 빌드 보고 근거 부족",
  evidence: "점검 또는 버전 근거 불충분",
} satisfies Record<RolloutReason, string>;

type Filter = keyof typeof FILTERS;

export function RolloutRows({ plan }: { plan: RolloutPlan }) {
  const heading = useId();
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const search = query.trim().toLowerCase();
  const rows = [
    ...plan.groups.flatMap(({ os, arch, target, stages }) =>
      stages.flatMap((devices, stage) => devices.map(device => ({
        ...device, os, arch, target, stage, kind: stage === 0 ? "pilot" as const : "later" as const,
      }))),
    ),
    ...plan.excluded.map(device => ({ ...device, kind: "excluded" as const })),
  ].sort((left, right) => left.index - right.index).filter(row =>
    (filter === "all" || row.kind === filter) && row.id.toLowerCase().includes(search),
  );
  const visible = rows.slice(0, limit);

  return <section className="rm-rollout-rows" aria-labelledby={heading}>
    <h4 id={heading}>시험군 검토 대상</h4>
    <p>후보 기기의 버전은 데스크톱 빌드 보고 기준입니다.</p>
    <div className="rm-rollout-rows__controls">
      <label>대상 구분
        <select data-testid="rollout-filter" value={filter} onChange={event => {
          setFilter(event.currentTarget.value as Filter);
          setLimit(PAGE_SIZE);
        }}>
          {Object.entries(FILTERS).map(([value, label]) =>
            <option key={value} value={value}>{label}</option>,
          )}
        </select>
      </label>
      <label>기기 ID 검색
        <input type="search" data-testid="rollout-search" value={query} onChange={event => {
          setQuery(event.currentTarget.value);
          setLimit(PAGE_SIZE);
        }} />
      </label>
    </div>
    <p role="status" aria-atomic="true">전체 {plan.total}대 · 일치 {rows.length}대 · 표시 {visible.length}대</p>
    {visible.length > 0 && <ul className="rm-rollout-rows__list">
      {visible.map(row => <li key={row.id} data-testid="rollout-row" data-device-id={row.id}>
        <dl>
          <dt>기기 ID</dt><dd><code>{row.id}</code></dd>
          <dt>등록 세대</dt><dd>{row.generation}</dd>
          {row.kind === "excluded" ? <>
            <dt>제외 사유</dt><dd>{REASONS[row.reason]}</dd>
          </> : <>
            <dt>운영체제</dt><dd>{OS_LABELS[row.os]}</dd>
            <dt>보고 도구 아키텍처</dt><dd>{row.arch}</dd>
            <dt>보고 버전</dt><dd>{row.version}</dd>
            <dt>목표 버전</dt><dd>{row.target}</dd>
            <dt>단계</dt><dd>{row.kind === "pilot" ? "시험군" : `후속 ${row.stage}단계`}</dd>
          </>}
        </dl>
      </li>)}
    </ul>}
    {visible.length < rows.length && <button type="button" data-testid="rollout-more"
      onClick={() => setLimit(value => value + PAGE_SIZE)}>더 보기</button>}
  </section>;
}
