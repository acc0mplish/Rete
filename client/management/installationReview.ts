import type { AssetRecord } from "../src/components/management/contracts.ts";

const installationLabels = {
  missing: "확인 가능한 기록 없음",
  planned: "설치 예정",
  active: "활성 등록",
  retired: "퇴역",
} satisfies Record<AssetRecord["kind"] | "missing", string>;

export function reviewInstallation(record: AssetRecord | null, asOf: string, expected: number | null) {
  const generation = record?.kind === "active" || record?.kind === "retired" ? record.generation : null;
  const comparison = generation === null ? "비교 불가" : generation === expected ? "일치" : "불일치";
  const warnings: string[] = [];
  const actions: string[] = [];

  if (expected !== null && generation !== null && generation !== expected) {
    actions.push("작업 요청의 기대 세대와 등록부의 세대를 대조하세요. 대상이 확인될 때까지 작업을 보류하세요.");
  }

  if (!record) {
    actions.push("설치본 ID와 조회 가능한 사업장 범위를 확인한 뒤 다시 조회하세요.");
  } else if (record.kind === "planned") {
    actions.push("설치 담당자에게 등록 진행 상황을 확인한 뒤 다시 조회하세요.");
  } else if (record.kind === "retired") {
    actions.push("등록 담당자에게 퇴역 사유와 현재 작업 대상 ID를 확인하세요.");
    if (Date.parse(record.retiredAt) > Date.parse(asOf)) {
      actions.push("등록부의 퇴역 시각을 확인한 뒤 다시 조회하세요.");
    }
  } else {
    if (record.suspended) {
      warnings.push("보고 정지");
      actions.push("보고 정지 사유와 재개 절차를 등록 담당자에게 확인하세요.");
    }
    if (record.collectionOutage) {
      warnings.push("사업장 보고 수집 장애");
      actions.push("사업장 담당자에게 수집 복구 여부를 확인한 뒤 다시 조회하세요.");
    }
    if (record.lastReportAt === null && !record.suspended) {
      actions.push("설치 담당자에게 보고 설정을 확인하고 첫 수신 이후 다시 조회하세요.");
    }
    if (Date.parse(record.recordedAt) > Date.parse(asOf) ||
        (record.lastReportAt !== null && Date.parse(record.lastReportAt) > Date.parse(asOf))) {
      actions.push("등록부와 보고 수집의 시각을 확인한 뒤 다시 조회하세요.");
    }
    if (actions.length === 0) {
      actions.push("작업 전 등록 담당자에게 대상 ID, 세대, 작업 허용 여부를 확인하세요.");
    }
  }

  return {
    installation: installationLabels[record?.kind ?? "missing"],
    generation,
    comparison: expected === null ? null : comparison,
    warnings,
    actions,
  };
}
