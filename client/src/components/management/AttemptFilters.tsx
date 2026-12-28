import { useId } from "react";
import { attemptGenerations, type AttemptKind } from "./attemptEvidence.ts";
import { attemptLabels } from "./attemptLabels.ts";
import type { BatchWatchItem, DeviceId } from "./contracts.ts";
import "./attemptFilters.css";

type AttemptFilterKind = AttemptKind | "all";

const kinds = Object.keys(attemptLabels) as AttemptKind[];

export function AttemptFilters({ items, evidence, kind, generation, onChange }: {
  readonly items: readonly BatchWatchItem[];
  readonly evidence: ReadonlyMap<DeviceId, AttemptKind>;
  readonly kind: AttemptFilterKind;
  readonly generation: number | null;
  readonly onChange: (kind: AttemptFilterKind, generation: number | null) => void;
}) {
  const descriptionId = useId();
  const generations = attemptGenerations(items);
  const kindCounts = new Map<AttemptKind, number>();
  const generationCounts = new Map<number, number>();

  for (const item of items) {
    const itemKind = evidence.get(item.id);
    if (itemKind !== undefined) {
      kindCounts.set(itemKind, (kindCounts.get(itemKind) ?? 0) + 1);
    }
    generationCounts.set(item.generation, (generationCounts.get(item.generation) ?? 0) + 1);
  }

  return <>
    <div className="rm-attempt-filters">
      <label>시도 근거
        <select data-testid="batch-attempt-kind" aria-describedby={descriptionId} value={kind}
          onChange={event => {
            const value = event.currentTarget.value;
            onChange(kinds.find(option => option === value) ?? "all", generation);
          }}>
          <option value="all">전체 ({items.length}대)</option>
          {kinds.map(option => <option key={option} value={option}>
            {attemptLabels[option]} ({kindCounts.get(option) ?? 0}대)
          </option>)}
        </select>
      </label>
      <label>등록 세대
        <select data-testid="batch-attempt-generation" aria-describedby={descriptionId} value={generation ?? "all"}
          onChange={event => {
            const value = event.currentTarget.value;
            onChange(kind, generations.find(option => String(option) === value) ?? null);
          }}>
          <option value="all">전체 ({items.length}대)</option>
          {generations.map(option => <option key={option} value={String(option)}>
            {option}세대 ({generationCounts.get(option) ?? 0}대)
          </option>)}
        </select>
      </label>
    </div>
    <p id={descriptionId}>
      시도 근거는 기기별 최근 시도를 기준으로 합니다. 옵션별 대수는 전체 기기 기준입니다.
      후속 점검만 선택하면 기존 점검 대상과 개별 확인 작업의 최근 시도가 결과 미확인이거나 세 번째 점유 시작 전 만료된 기기를 포함합니다.
      선택한 상태, 검색어, 시도 근거, 등록 세대 조건도 모두 적용됩니다.
    </p>
  </>;
}
