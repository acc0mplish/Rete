const restoreCopy = {
  activeSession: {
    en: "Another session is active. The current layout was kept.",
    ko: "다른 세션이 활성 상태여서 현재 화면 배치를 유지했습니다.",
  },
  staleOwnership: {
    en: "Display ownership changed. The current layout was kept.",
    ko: "화면 소유권이 변경되어 현재 화면 배치를 유지했습니다.",
  },
  layoutChanged: {
    en: "The current display layout could not be verified. The current layout was kept.",
    ko: "현재 화면 배치를 확인할 수 없어 그대로 유지했습니다.",
  },
  driverMissing: {
    en: "The virtual display driver is unavailable. The current layout was kept.",
    ko: "가상 디스플레이 드라이버를 사용할 수 없어 현재 화면 배치를 유지했습니다.",
  },
} as const;

export type VirtualRestoreReason = keyof typeof restoreCopy;

export function virtualRestoreMessage(reason: VirtualRestoreReason, lang: "en" | "ko") {
  return restoreCopy[reason][lang];
}
