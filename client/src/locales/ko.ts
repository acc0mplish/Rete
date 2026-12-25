// Korean strings for M0-25 module-boundary UI. Keys mirror moduleStrings in en.ts.
// Chinese removal is a separate track; new strings are en source plus ko only.
import type { ModuleMsgKey } from "./en.ts";

export const koModuleStrings: Record<ModuleMsgKey, string> = {
  "module.surface.title": "모듈",
  "module.surface.unavailable": "이 모듈은 아직 이 빌드에 대화형 UI가 없습니다.",
  "module.ui_branding.title": "브랜딩 테마",
  "module.ui_branding.description":
    "유료 상품(ui.branding)입니다. 사용자 지정 로고, 제품 이름, 색상, 테마 묶음을 바꿉니다. 모듈이 꺼져 있어도 표시됩니다.",
  "module.ui_branding.entitlement.valid":
    "브랜딩 토큰이 유효합니다. 사용자 지정 브랜딩 테마를 사용합니다.",
  "module.ui_branding.entitlement.absent":
    "유효한 브랜딩 토큰이 없어 기본 테마를 사용합니다.",
  "module.ui_branding.entitlement.expired":
    "브랜딩 토큰이 만료되어 기본 테마를 사용합니다.",
  "module.paid.badge": "유료",

  "reason.not_included.label": "이 빌드에 포함되지 않음",
  "reason.not_included.action": "이 기능은 이 버전에 포함되어 있지 않습니다.",
  "reason.disabled_local.label": "이 기기에서 꺼짐",
  "reason.disabled_local.action": "설정에서 이 모듈을 켜세요.",
  "reason.dependency_unavailable.label": "필요한 모듈을 사용할 수 없음",
  "reason.dependency_unavailable.action": "먼저 의존 모듈을 켜거나 설치하세요.",
  "reason.policy_denied.label": "정책으로 금지됨",
  "reason.policy_denied.action": "관리자 정책을 확인하세요.",
  "reason.approval_denied.label": "호스트 승인이 거부됨",
  "reason.approval_denied.action": "호스트 사용자의 승인이 거부되었거나 시간이 초과되었습니다. 잠시 후 다시 시도하세요.",
  "reason.entitlement_required.label": "유료 상품 권한 필요",
  "reason.entitlement_required.action": "유효한 ui.branding 상품 토큰이 없어 기본 테마를 사용합니다.",
  "reason.entitlement_expired.label": "유료 상품 권한 만료",
  "reason.entitlement_expired.action": "ui.branding 상품 토큰이 만료되었습니다. 갱신하세요.",
  "reason.peer_unsupported.label": "상대가 지원하지 않음",
  "reason.peer_unsupported.action": "상대 기기의 앱을 업데이트하세요.",
  "reason.platform_unavailable.label": "이 플랫폼에서 사용할 수 없음",
  "reason.platform_unavailable.action": "OS 권한이나 드라이버를 확인하세요.",
  "reason.module_busy.label": "모듈 사용 중",
  "reason.module_busy.action": "다른 사용자가 사용 중입니다. 기다리거나 다시 시도하세요.",
  "reason.session_mode_forbidden.label": "현재 세션 모드에서 금지됨",
  "reason.session_mode_forbidden.action": "이 세션 모드에서는 사용할 수 없습니다.",
  "reason.quota_exceeded.label": "할당량 초과",
  "reason.quota_exceeded.action": "예약된 사유 코드이며 현재는 발생하지 않습니다.",
  "reason.audit_unavailable.label": "감사 기록을 사용할 수 없음",
  "reason.audit_unavailable.action": "감사 저장 공간과 권한을 복구하세요.",
  "reason.temporarily_unavailable.label": "일시적으로 사용할 수 없음",
  "reason.temporarily_unavailable.action": "다시 시도하세요.",

  // P8 app-info attribution display (about page)
  "about.attribution": "제작사 고지",
  "about.manufacturer": "제조사",
  "about.mitCopyright": "MIT 저작권",
  "about.license": "라이선스",
  "about.mitLicenseNotice": "MIT 라이선스 고지",
  "about.identifiers": "앱 식별자",
  "about.identifier.bundleId": "데스크톱 번들 ID",
  "about.identifier.applicationId": "Android 애플리케이션 ID",
  "about.identifier.dataPath": "데이터 디렉터리",
  "about.identifier.serviceIdentifier": "서비스 식별자",
  "about.identifier.virtualDeviceIdentifier": "가상 디스플레이 식별자",
  "about.brandId": "브랜드 ID",
  "about.defaultServer": "기본 서버",
};
