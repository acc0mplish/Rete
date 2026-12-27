import { useId } from "react";
import { VERSION_SOURCE_LABELS } from "./activeFilters.ts";
import type { ClientFilters, ClientPage, VersionSource } from "./contracts.ts";

const numbers = new Intl.NumberFormat("ko-KR");
const sources = ["desktop", "other", "unreported"] as const satisfies readonly VersionSource[];

export function VersionSourceFilter({ value, counts, onChange }: {
  readonly value: ClientFilters["versionSource"];
  readonly counts: NonNullable<ClientPage["versionSourceCounts"]>;
  readonly onChange: (source: VersionSource | null) => void;
}) {
  const hintId = useId();
  return (
    <>
      <select aria-label="버전 근거" aria-describedby={hintId} data-testid="version-source-filter" value={value ?? ""}
        onChange={event => {
          const selected = event.currentTarget.value;
          onChange(sources.find(source => source === selected) ?? null);
        }}>
        <option value="">전체 버전 근거 ({numbers.format(counts.desktop + counts.other + counts.unreported)}대)</option>
        {sources.map(source => (
          <option key={source} value={source}>{VERSION_SOURCE_LABELS[source]} ({numbers.format(counts[source])}대)</option>
        ))}
      </select>
      <span id={hintId} className="rm-list-secondary rm-list-version-source-hint">
        보고된 데스크톱 빌드 파일은 실제 설치를 증명하지 않습니다.
      </span>
    </>
  );
}
