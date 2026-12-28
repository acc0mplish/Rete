import { AssetLookupResult } from "./AssetLookup.tsx";
import type { AssetLookup, OnboardingItem } from "./contracts.ts";
import { compareRegistry } from "./registryRecheck.ts";

const COMPARISON_LABELS = {
  same: "단계·세대 일치",
  changed: "등록 상태 변경",
  unknown: "대조 불가",
} as const;

export function RegistryRecheckResult({ row, data }: {
  readonly row: OnboardingItem;
  readonly data: AssetLookup;
}) {
  const comparison = compareRegistry(row, data);
  if (comparison === "invalid") {
    return <p role="alert">설치본 기록을 불러오지 못했습니다. 다시 조회해 주세요.</p>;
  }

  return (
    <>
      <div className="org-notice" data-testid="registry-comparison">
        <strong>{COMPARISON_LABELS[comparison]}</strong>
        <p>새 조회는 기존 목록을 갱신하지 않으며 등록 권한을 부여하지 않습니다.</p>
        {comparison === "changed" && <p>현재 목록을 확인하려면 목록을 다시 적용해 주세요.</p>}
      </div>
      <AssetLookupResult data={data} expected={row.generation} />
    </>
  );
}
