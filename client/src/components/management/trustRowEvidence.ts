import { timestamp } from "../../../management/batchValidation.ts";
import type { TrustRolloutStatus } from "./trustRolloutTypes.ts";

const NEXT_CHECK: Readonly<Record<TrustRolloutStatus, string>> = {
  target: "새 키 실제 사용 여부를 독립적으로 확인하세요.",
  previous: "기기의 새 키 배포 상태를 확인하세요.",
  unexpected: "기기가 승인된 조직 등록 경로를 사용했는지 확인하세요.",
  unreported: "기기에서 보고가 전송됐는지 확인하세요.",
  stale: "마지막 수신 이후 보고 지연 원인을 확인하세요.",
  suspended: "보고 정지 사유와 재개 조건을 확인하세요.",
  outage: "서버 수집 장애의 복구 상태를 확인하세요.",
};

const seoulTime = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function trustRowAction(status: TrustRolloutStatus): string {
  return NEXT_CHECK[status];
}

export function trustKst(iso: string): string {
  const instant = timestamp(iso);
  return Number.isFinite(instant) ? `${seoulTime.format(instant)} KST` : "시각 확인 불가";
}
