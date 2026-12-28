import { useId } from "react";
import type { AssetReadRow } from "./assetBatchRead.ts";
import { assetHealthCounts, healthLabels, type AssetHealth } from "./assetHealth.ts";
import "./assetEvidence.css";

const healthStates = [
  "normal", "delayed", "long-unreported", "never-reported",
  "suspended", "outage", "pending", "inactive",
] as const satisfies readonly AssetHealth[];
const healthOptions = ["all", ...healthStates] as const;

export function AssetHealthFilters({ rows, sites, site, health, onSite, onHealth }: {
  readonly rows: readonly AssetReadRow[];
  readonly sites: readonly { id: string; label: string }[];
  readonly site: string;
  readonly health: AssetHealth | "all";
  readonly onSite: (value: string) => void;
  readonly onHealth: (value: AssetHealth | "all") => void;
}) {
  const summaryId = useId();
  const presentSites = new Set(rows.map(row => row.record?.siteId));
  const counts = assetHealthCounts(rows, site);

  return (
    <div className="rm-asset-evidence">
      <label>사업장
        <select data-testid="asset-batch-site" value={site} aria-describedby={summaryId}
          onChange={change => onSite(change.currentTarget.value)}>
          <option value="">전체</option>
          {sites.filter(option => presentSites.has(option.id)).map(option => (
            <option key={option.id} value={option.id}>{option.label} ({option.id})</option>
          ))}
        </select>
      </label>
      <label>최근 보고 상태
        <select data-testid="asset-batch-health" value={health} aria-describedby={summaryId}
          onChange={change => {
            const value = change.currentTarget.value;
            const option = healthOptions.find(option => option === value);
            if (option !== undefined) onHealth(option);
          }}>
          {healthOptions.map(option => (
            <option key={option} value={option}>{option === "all" ? "전체" : healthLabels[option]}</option>
          ))}
        </select>
      </label>
      <p id={summaryId} role="status" data-testid="asset-batch-health-summary">
        사업장 기준 집계 (다른 필터 제외) · {healthStates.map(state => `${healthLabels[state]} ${counts[state]}건`).join(" · ")}
        <br />
        행별 조회 기준 시각이 달라 한 번의 대조에 여러 시각이 포함될 수 있습니다.
        보고 정지는 수집 장애보다 우선합니다. 이 집계로 수집 장애 복구 여부를 판단할 수 없습니다.
      </p>
    </div>
  );
}
