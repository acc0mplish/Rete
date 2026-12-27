import { useId, useState } from "react";
import { OS_LABELS } from "./contracts.ts";
import { PreflightTime } from "./PreflightVersions.tsx";
import type { FollowupRow, RolloutFollowup } from "./rolloutFollowup.ts";
import "./rolloutRows.css";
import "./rolloutFollowup.css";

const PAGE_SIZE = 10;
const OUTCOMES = {
  met: "목표 충족",
  below: "목표 미달",
  waiting: "새 보고 대기",
  unverified: "확인 불가",
  changed: "기준 변경",
} satisfies Record<FollowupRow["outcome"], string>;

type Outcome = keyof typeof OUTCOMES;
const outcomes = Object.keys(OUTCOMES) as Outcome[];

function outcomeCounts(rows: readonly FollowupRow[]) {
  const counts = { met: 0, below: 0, waiting: 0, unverified: 0, changed: 0 };
  for (const { outcome } of rows) counts[outcome]++;
  return outcomes.map(outcome => `${OUTCOMES[outcome]} ${counts[outcome]}대`).join(" · ");
}

function stageLabel(stage: number) {
  return stage === 0 ? "시험군" : `후속 ${stage}단계`;
}

export function RolloutFollowupView({ result }: { result: RolloutFollowup }) {
  const heading = useId();
  const [filter, setFilter] = useState<"all" | Outcome>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const search = query.trim().toLowerCase();
  const matched = result.rows.filter(row =>
    (filter === "all" || row.outcome === filter) && row.id.toLowerCase().includes(search),
  );
  const visible = matched.slice(0, limit);
  const stages = new Map<string, FollowupRow[]>();
  for (const row of result.rows) {
    const key = JSON.stringify([row.os, row.arch, row.target, row.stage]);
    const stage = stages.get(key);
    if (stage) stage.push(row);
    else stages.set(key, [row]);
  }

  return <section className="rm-rollout-followup rm-rollout-rows" aria-labelledby={heading}
    data-testid="rollout-followup">
    <h4 id={heading}>후속 보고 대조</h4>
    <p>최초 조회 <PreflightTime value={result.baselineAt} localized /></p>
    <p>후속 확인 <PreflightTime value={result.asOf} localized /></p>
    <p>최초 후보 {result.rows.length}대 · 최초 제외 {result.excluded}대</p>
    <p>{outcomeCounts(result.rows)}</p>
    <p>목표 충족은 데스크톱 빌드 보고 기준입니다. 업데이트 성공이나 확대 승인을 뜻하지 않습니다.</p>
    {stages.size > 0 && <ul className="rm-rollout-rows__list" aria-label="최초 그룹과 단계별 결과">
      {Array.from(stages, ([key, rows]) => {
        const { os, arch, target, stage } = rows[0];
        return <li key={key} data-testid="rollout-followup-stage">
          <p>{OS_LABELS[os]} · 보고 도구 {arch} · 목표 {target}</p>
          <p>{stageLabel(stage)} · 최초 {rows.length}대</p>
          <p>{outcomeCounts(rows)}</p>
        </li>;
      })}
    </ul>}
    <div className="rm-rollout-rows__controls">
      <label>후속 결과
        <select data-testid="rollout-followup-filter" value={filter} onChange={event => {
          setFilter(event.currentTarget.value as "all" | Outcome);
          setLimit(PAGE_SIZE);
        }}>
          <option value="all">전체</option>
          {outcomes.map(outcome => <option key={outcome} value={outcome}>{OUTCOMES[outcome]}</option>)}
        </select>
      </label>
      <label>기기 ID 검색
        <input type="search" autoComplete="off" data-testid="rollout-followup-search" value={query}
          onChange={event => {
            setQuery(event.currentTarget.value);
            setLimit(PAGE_SIZE);
          }} />
      </label>
    </div>
    <p role="status" aria-atomic="true">일치 {matched.length}대 · 표시 {visible.length}대
      {matched.length === 0 && " · 조건에 맞는 기기가 없습니다."}
    </p>
    {visible.length > 0 && <ul className="rm-rollout-rows__list" aria-label="후속 보고 기기">
      {visible.map(row => <li key={row.id} data-testid="rollout-followup-row" data-device-id={row.id}>
        <dl>
          <dt>기기 ID</dt><dd><code>{row.id}</code></dd>
          <dt>기준 등록 세대</dt><dd>{row.generation}</dd>
          <dt>운영체제</dt><dd>{OS_LABELS[row.os]}</dd>
          <dt>보고 도구 아키텍처</dt><dd>{row.arch}</dd>
          <dt>단계</dt><dd>{stageLabel(row.stage)}</dd>
          <dt>목표 버전</dt><dd>{row.target}</dd>
          <dt>후속 결과</dt><dd>{OUTCOMES[row.outcome]}</dd>
          <dt>이전 버전</dt><dd>{row.before}</dd>
          <dt>이후 버전</dt><dd>{row.after ?? "확인 불가"}</dd>
          <dt>서버 수신 시각</dt><dd>{row.receivedAt
            ? <PreflightTime value={row.receivedAt} localized />
            : "확인 불가"}</dd>
        </dl>
      </li>)}
    </ul>}
    {visible.length < matched.length && <button type="button" data-testid="rollout-followup-more"
      onClick={() => setLimit(value => value + PAGE_SIZE)}>더 보기</button>}
  </section>;
}
