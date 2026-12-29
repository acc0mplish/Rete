export type WatermarkLanguage = "en" | "ko";

const statuses = {
  inactive: ["Watermark preview is off.", "워터마크 미리보기가 꺼져 있습니다."],
  ready: ["The synthetic preview is ready.", "합성 미리보기가 준비되었습니다."],
  applied: ["The trace number was applied to the synthetic frame.", "합성 프레임에 추적 번호를 표시했습니다."],
  unknownPolicy: ["Watermark policy could not be verified.", "워터마크 정책을 확인할 수 없습니다."],
  runtimeOptInRequired: ["The policy requires explicitly enabling the preview.", "정책에 따라 미리보기를 명시적으로 켜야 합니다."],
  entitlementRequired: ["This session has no verified watermark entitlement.", "이 세션의 워터마크 사용 자격을 확인할 수 없습니다."],
  untrustedSource: ["The frame source could not be verified.", "프레임 출처를 확인할 수 없습니다."],
  unsupportedSource: ["The frame source is unsupported.", "이 프레임 출처는 지원되지 않습니다."],
  hostCapabilityUnavailable: ["Host watermark support is unavailable.", "호스트 워터마크 지원을 사용할 수 없습니다."],
  viewerCapabilityUnavailable: ["Viewer watermark support is unavailable.", "뷰어 워터마크 지원을 사용할 수 없습니다."],
  unsupportedFormat: ["The preview requires a synthetic BGRA frame.", "미리보기에는 합성 BGRA 프레임이 필요합니다."],
  hardwareOnly: ["Hardware-only surfaces are unsupported.", "하드웨어 전용 표면은 지원되지 않습니다."],
  captureProtectionUnavailable: ["Required OS capture protection is unavailable.", "정책에서 요구하는 OS 캡처 보호를 사용할 수 없습니다."],
  missingApproval: ["An approved trace number for this organization is required.", "이 조직에서 승인한 추적 번호가 필요합니다."],
  invalidLayout: ["The frame has an invalid size, row stride, or buffer length.", "프레임 크기, 행 간격 또는 버퍼 길이가 올바르지 않습니다."],
  insufficientSpace: ["The frame lacks room to repeat the trace number.", "추적 번호를 반복 표시할 공간이 부족합니다."],
  nonOpaqueTile: ["The trace number needs opaque areas of the frame.", "추적 번호를 표시하려면 프레임에 불투명한 영역이 필요합니다."],
} as const;

export type WatermarkStatusCode = keyof typeof statuses;

const refusal = [
  "Viewer overlays, frames without a required watermark, and OS permission changes are refused.",
  "시청자 측 오버레이, 필수 워터마크가 빠진 프레임, OS 권한 변경은 허용되지 않습니다.",
] as const;

export function watermarkStatusText(status: WatermarkStatusCode, language: WatermarkLanguage) {
  const index = language === "ko" ? 1 : 0;
  const blocked = status !== "inactive" && status !== "ready" && status !== "applied";
  return {
    message: statuses[status][index],
    refusal: blocked ? refusal[index] : undefined,
  };
}
