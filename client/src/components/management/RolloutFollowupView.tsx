import { useId, useState } from "react";
import { OS_LABELS } from "./contracts.ts";
import { PreflightTime } from "./PreflightVersions.tsx";
import { RolloutActionFilter, RolloutActionRow } from "./RolloutActionFilter.tsx";
import { RolloutConditions } from "./RolloutConditions.tsx";
import { RolloutPilot } from "./RolloutPilot.tsx";
import { RolloutSequence } from "./RolloutSequence.tsx";
import { RolloutStageEvidence, RolloutStageNotice } from "./RolloutStageEvidence.tsx";
import { RolloutStageFilter } from "./RolloutStageFilter.tsx";
import type { StageInstallationEvidence } from "../../../management/rolloutConditions.ts";
import type { RolloutAction } from "./rolloutAction.ts";
import type { FollowupRow, RolloutFollowup } from "./rolloutFollowup.ts";
import { pilotImpact } from "./rolloutPilot.ts";
import { rolloutProgress, type RolloutProgress } from "./rolloutProgress.ts";
import { rolloutSequence } from "./rolloutSequence.ts";
import { stageKey } from "./rolloutStageEvidence.ts";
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
const PROGRESS_LABELS = {
  lower: "버전 하락",
  same: "버전 동일",
  higher: "버전 상승",
  unknown: "비교 불가",
} satisfies Record<RolloutProgress, string>;
const progressOptions = Object.keys(PROGRESS_LABELS) as RolloutProgress[];

function outcomeCounts(rows: readonly FollowupRow[]) {
  const counts = { met: 0, below: 0, waiting: 0, unverified: 0, changed: 0 };
  for (const { outcome } of rows) counts[outcome]++;
  return outcomes.map(outcome => `${OUTCOMES[outcome]} ${counts[outcome]}대`).join(" · ");
}

function stageLabel(stage: number) {
  return stage === 0 ? "시험군" : `후속 ${stage}단계`;
}

export function RolloutFollowupView({ result, installationEvidence }: {
  result: RolloutFollowup;
  installationEvidence?: ReadonlyMap<string, StageInstallationEvidence>;
}) {
  const heading = useId();
  const [stageFilter, setStageFilter] = useState("");
  const [pilotFilter, setPilotFilter] = useState<"all" | "gaps" | "affected">("all");
  const [sequenceFilter, setSequenceFilter] = useState<"all" | "gaps" | "affected">("all");
  const [filter, setFilter] = useState<"all" | Outcome>("all");
  const [progressFilter, setProgressFilter] = useState<"all" | RolloutProgress>("all");
  const [actionFilter, setActionFilter] = useState<"all" | RolloutAction>("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const impact = pilotImpact(result.rows);
  const sequenceImpact = rolloutSequence(result.rows);
  const search = query.trim().toLowerCase();
  const progressCounts = { lower: 0, same: 0, higher: 0, unknown: 0 };
  const matched: { row: FollowupRow; progress: RolloutProgress | null }[] = [];
  const stages = new Map<string, FollowupRow[]>();
  for (const row of result.rows) {
    const key = stageKey(row);
    const progress = rolloutProgress(row);
    if (progress !== null) progressCounts[progress]++;
    if ((stageFilter === "" || stageFilter === key)
      && (impact === null || pilotFilter === "all" || impact[pilotFilter].has(row.id))
      && (sequenceImpact === null || sequenceFilter === "all" || sequenceImpact[sequenceFilter].has(row.id))
      && (filter === "all" || row.outcome === filter)
      && (filter !== "below" || progressFilter === "all" || progress === progressFilter)
      && (filter !== "unverified" || actionFilter === "all" || (row.action ?? "evidence") === actionFilter)
      && row.id.toLowerCase().includes(search)) {
      matched.push({ row, progress });
    }

    const stage = stages.get(key);
    if (stage) stage.push(row);
    else stages.set(key, [row]);
  }
  const visible = matched.slice(0, limit);

  return <section className="rm-rollout-followup rm-rollout-rows" aria-labelledby={heading}
    data-testid="rollout-followup">
    <h4 id={heading}>후속 보고 대조</h4>
    <p>최초 조회 <PreflightTime value={result.baselineAt} localized /></p>
    <p>후속 확인 <PreflightTime value={result.asOf} localized /></p>
    <p>최초 후보 {result.rows.length}대 · 최초 제외 {result.excluded}대</p>
    <p>{outcomeCounts(result.rows)}</p>
    <p data-testid="rollout-progress-summary">
      목표 미달 중 {progressOptions.map(progress => `${PROGRESS_LABELS[progress]} ${progressCounts[progress]}대`).join(" · ")}
    </p>
    <p>목표 미달 기기의 이전·이후 데스크톱 빌드 버전을 SemVer 우선순위로 비교하며 빌드 메타데이터는 제외합니다.</p>
    <p>목표 충족은 데스크톱 빌드 보고 기준입니다. 업데이트 성공이나 확대 승인을 뜻하지 않습니다.</p>
    <RolloutStageNotice />
    {stages.size > 0 && <ul className="rm-rollout-rows__list" aria-label="최초 그룹과 단계별 결과">
      {Array.from(stages, ([key, rows]) => {
        const { os, arch, target, stage } = rows[0];
        return <li key={key} data-testid="rollout-followup-stage">
          <p>{OS_LABELS[os]} · 보고 도구 {arch} · 목표 {target}</p>
          <p>{stageLabel(stage)} · 최초 {rows.length}대</p>
          <p>{outcomeCounts(rows)}</p>
          <RolloutStageEvidence rows={rows} />
          <RolloutConditions rows={rows} baselineAt={result.baselineAt} asOf={result.asOf}
            evidence={installationEvidence?.get(key)} />
        </li>;
      })}
    </ul>}
    <div className="rm-rollout-rows__controls">
      <RolloutStageFilter stages={stages} value={stageFilter} onChange={value => {
        setStageFilter(value);
        setLimit(PAGE_SIZE);
      }} />
      <RolloutPilot impact={impact} value={pilotFilter} onChange={value => {
        setPilotFilter(value);
        setLimit(PAGE_SIZE);
      }} />
      <RolloutSequence impact={sequenceImpact} value={sequenceFilter} onChange={value => {
        setSequenceFilter(value);
        setLimit(PAGE_SIZE);
      }} />
      <label>후속 결과
        <select data-testid="rollout-followup-filter" value={filter} onChange={event => {
          setFilter(event.currentTarget.value as "all" | Outcome);
          setProgressFilter("all");
          setActionFilter("all");
          setLimit(PAGE_SIZE);
        }}>
          <option value="all">전체</option>
          {outcomes.map(outcome => <option key={outcome} value={outcome}>{OUTCOMES[outcome]}</option>)}
        </select>
      </label>
      {filter === "below" && <label>목표 미달 버전 변화
        <select data-testid="rollout-progress-filter" value={progressFilter} onChange={event => {
          setProgressFilter(event.currentTarget.value as "all" | RolloutProgress);
          setLimit(PAGE_SIZE);
        }}>
          <option value="all">전체</option>
          {progressOptions.map(progress =>
            <option key={progress} value={progress}>{PROGRESS_LABELS[progress]}</option>)}
        </select>
      </label>}
      {filter === "unverified" && <RolloutActionFilter rows={result.rows} value={actionFilter} onChange={value => {
        setActionFilter(value);
        setLimit(PAGE_SIZE);
      }} />}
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
      {visible.map(({ row, progress }) => <li key={row.id} data-testid="rollout-followup-row" data-device-id={row.id}>
        <dl>
          <dt>기기 ID</dt><dd><code>{row.id}</code></dd>
          <dt>기준 등록 세대</dt><dd>{row.generation}</dd>
          <dt>운영체제</dt><dd>{OS_LABELS[row.os]}</dd>
          <dt>보고 도구 아키텍처</dt><dd>{row.arch}</dd>
          <dt>단계</dt><dd>{stageLabel(row.stage)}</dd>
          <dt>목표 버전</dt><dd>{row.target}</dd>
          <dt>후속 결과</dt><dd>{OUTCOMES[row.outcome]}</dd>
          {row.outcome === "unverified" && <RolloutActionRow row={row} />}
          {progress !== null && <>
            <dt>버전 변화</dt><dd data-testid="rollout-progress-row">{PROGRESS_LABELS[progress]}</dd>
          </>}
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
