import type { CollectionOutage, DeviceRecord, DeviceRow } from "./contracts.ts";

const reportContext: Record<DeviceRow["reportState"], string> = {
  pending: "판정 보류 중입니다. 마지막 보고 기준입니다.",
  delayed: "보고 지연 중입니다. 마지막 보고 기준입니다.",
  "long-unreported": "장기 미보고 상태입니다. 마지막 보고 기준입니다.",
  "never-reported": "미보고 상태로 표시됩니다. 기능 정보는 마지막 보고 기준입니다.",
  normal: "마지막 보고 기준입니다. 현재 기능 사용 가능 여부는 확인할 수 없습니다.",
};

export function featureContext(row: DeviceRow, outage: CollectionOutage | null): string {
  if (row.lastReportAt === null) return "수신 기록 없음";
  if (row.reportSuspended === true) return "보고 정지 중입니다. 마지막 보고 기준입니다.";
  if (outage?.site.id === row.site.id) return "사업장 수집 장애 중입니다. 마지막 보고 기준입니다.";
  return reportContext[row.reportState];
}

export function controllerHost(device: DeviceRecord): boolean {
  const { lastReportAt, profile, capabilities } = device;
  if (!lastReportAt || profile.kind !== "observed" || profile.value !== "controller"
    || profile.observedAt !== lastReportAt) return false;

  const hosts = capabilities.filter(capability => capability.id === "core.host");
  const [host] = hosts;
  return hosts.length === 1 && host !== undefined
    && host.available.kind === "observed" && host.available.value === false
    && host.reportedStatus === "not-applicable" && host.available.observedAt === lastReportAt;
}
